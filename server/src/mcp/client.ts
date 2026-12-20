import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import {
  decryptSecret,
  encryptSecret,
  maskSecret,
  ssrfSafeFetch,
  validateExternalUrl,
} from '../lib/vault.js';
import type { UnifiedToolSpec } from '../runtime/types.js';
import type { McpServerSummary } from '../types.js';

/**
 * Outbound Streamable HTTP MCP Client (JSON-RPC 2.0).
 *
 * Security & Reliability Invariants:
 * - Every remote HTTP call goes through `ssrfSafeFetch` (DNS-pinned, RFC1918/IMDS/302 fail-closed;
 *   loopback permitted only when `ALLOW_LOCAL_MODEL_URLS=1` for local developer MCP servers).
 * - Optional auth secrets encrypted at rest with AuthVault AES-256-GCM + per-server AAD.
 * - Supports both JSON and Streamable HTTP `text/event-stream` JSON-RPC responses and `mcp-session-id`.
 * - Deterministic namespacing `mcp__<slug>__<tool>` so PolicyBroker globs, taint=3 fencing,
 *   and per-bot least-privilege scoping work identically across DirectApi and SubscriptionCli runtimes.
 */

const TOOLS_CACHE_TTL_MS = 5 * 60_000;
const MCP_REQUEST_TIMEOUT_MS = 20_000;
const MCP_PROTOCOL_VERSION = '2025-03-26';

export interface CachedMcpTool {
  name: string;
  sanitizedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint?: boolean;
}

export interface McpServerRow {
  id: string;
  user_id: string;
  slug: string;
  name: string;
  url: string;
  auth_mode: 'none' | 'bearer' | 'api_key' | 'header';
  auth_header_name: string;
  key_id: string;
  secret_iv: Buffer | null;
  secret_tag: Buffer | null;
  secret_ct: Buffer | null;
  secret_hint: string | null;
  status: 'active' | 'disabled' | 'error';
  tools_cache_json: string | null;
  tools_cached_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export const EXTERNAL_MCP_PREFIX = 'mcp__';

export function slugifyMcpServer(raw: string): string {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return s || 'mcp';
}

export function sanitizeMcpToolName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'tool';
}

export function formatExternalMcpToolName(serverSlug: string, toolName: string): string {
  return `${EXTERNAL_MCP_PREFIX}${slugifyMcpServer(serverSlug)}__${sanitizeMcpToolName(toolName)}`;
}

export function parseExternalMcpToolName(qualifiedName: string): { serverSlug: string; sanitizedTool: string } | null {
  const lower = qualifiedName.trim().toLowerCase();
  if (!lower.startsWith(EXTERNAL_MCP_PREFIX)) return null;
  const rest = lower.slice(EXTERNAL_MCP_PREFIX.length);
  const sep = rest.indexOf('__');
  if (sep <= 0 || sep >= rest.length - 2) return null;
  return {
    serverSlug: rest.slice(0, sep),
    sanitizedTool: rest.slice(sep + 2),
  };
}

function mcpAad(userId: string, serverId: string, keyId = 'v1'): string {
  return `mcp:${userId}:${serverId}:${keyId}`;
}

function parseToolsCache(json: string | null): CachedMcpTool[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function toMcpServerSummary(row: McpServerRow): McpServerSummary {
  const tools = parseToolsCache(row.tools_cache_json);
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    url: row.url,
    authMode: row.auth_mode,
    authHeaderName: row.auth_header_name,
    secretHint: row.secret_hint ?? null,
    status: row.status,
    toolCount: tools.length,
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      ...(t.readOnlyHint !== undefined ? { readOnlyHint: t.readOnlyHint } : {}),
    })),
    toolsCachedAt: row.tools_cached_at ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function decryptServerAuthHeader(row: McpServerRow): Record<string, string> {
  if (row.auth_mode === 'none' || !row.secret_iv || !row.secret_tag || !row.secret_ct) return {};
  const secret = decryptSecret(
    {
      keyId: row.key_id || 'v1',
      iv: Buffer.from(row.secret_iv),
      tag: Buffer.from(row.secret_tag),
      ciphertext: Buffer.from(row.secret_ct),
    },
    mcpAad(row.user_id, row.id, row.key_id || 'v1'),
  );
  if (!secret) return {};
  if (row.auth_mode === 'bearer') {
    return { Authorization: secret.startsWith('Bearer ') ? secret : `Bearer ${secret}` };
  }
  if (row.auth_mode === 'api_key') {
    return { 'X-API-Key': secret };
  }
  const hdr = (row.auth_header_name || 'Authorization').replace(/[\r\n:]/g, '').trim() || 'Authorization';
  return { [hdr]: secret };
}

/** Parse either a plain JSON-RPC body or an SSE (`text/event-stream`) Streamable HTTP MCP body. */
function parseJsonRpcResponse(text: string, contentType: string, expectedId: number): any {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('Empty response from MCP server');
  if (contentType.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const messages: any[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        messages.push(JSON.parse(data));
      } catch {
        /* ignore non-JSON SSE keepalive */
      }
    }
    const matched = messages.find((m) => m && m.id === expectedId) ?? messages[messages.length - 1];
    if (!matched) throw new Error('No JSON-RPC payload found in MCP SSE response');
    return matched;
  }
  const parsed = JSON.parse(trimmed);
  if (Array.isArray(parsed)) {
    return parsed.find((m) => m && m.id === expectedId) ?? parsed[0];
  }
  return parsed;
}

async function rpcPost(
  url: string,
  authHeaders: Record<string, string>,
  payload: Record<string, unknown>,
  sessionId?: string | null,
): Promise<{ body: any; sessionId: string | null }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...authHeaders,
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;

  const res = await ssrfSafeFetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS),
  });
  const nextSession = res.headers.get('mcp-session-id') ?? sessionId ?? null;
  const ct = (res.headers.get('content-type') ?? '').toLowerCase();
  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`MCP HTTP ${res.status}: ${raw.slice(0, 240)}`);
  }
  if (!raw.trim() && res.status === 202) {
    return { body: null, sessionId: nextSession };
  }
  const body = parseJsonRpcResponse(raw, ct, Number(payload.id ?? 1));
  if (body?.error) {
    throw new Error(`MCP error (${body.error.code ?? 'unknown'}): ${body.error.message ?? JSON.stringify(body.error)}`);
  }
  return { body, sessionId: nextSession };
}

async function initializeMcpSession(
  url: string,
  authHeaders: Record<string, string>,
): Promise<string | null> {
  try {
    const init = await rpcPost(url, authHeaders, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'chief-of-staff', version: '2.1.0' },
      },
    });
    // Send best-effort initialized notification (some stateless servers skip or return 202).
    void ssrfSafeFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...authHeaders,
        ...(init.sessionId ? { 'mcp-session-id': init.sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
    return init.sessionId;
  } catch {
    // Some lightweight stateless Streamable HTTP MCP servers handle tools/list directly without initialize.
    return null;
  }
}

export async function fetchRemoteMcpTools(
  url: string,
  authHeaders: Record<string, string>,
): Promise<CachedMcpTool[]> {
  await validateExternalUrl(url);
  const sessionId = await initializeMcpSession(url, authHeaders);
  const { body } = await rpcPost(
    url,
    authHeaders,
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    sessionId,
  );
  const rawTools: any[] = Array.isArray(body?.result?.tools) ? body.result.tools : [];
  return rawTools
    .filter((t) => t && typeof t.name === 'string' && t.name.trim())
    .slice(0, 100)
    .map((t) => ({
      name: String(t.name).trim(),
      sanitizedName: sanitizeMcpToolName(String(t.name)),
      description: String(t.description ?? '').slice(0, 1200),
      inputSchema:
        t.inputSchema && typeof t.inputSchema === 'object'
          ? (t.inputSchema as Record<string, unknown>)
          : { type: 'object', properties: {} },
      readOnlyHint: typeof t.annotations?.readOnlyHint === 'boolean' ? t.annotations.readOnlyHint : undefined,
    }));
}

export async function callRemoteMcpTool(
  row: McpServerRow,
  remoteToolName: string,
  args: Record<string, unknown>,
): Promise<{ output: string; ok: boolean }> {
  await validateExternalUrl(row.url);
  const authHeaders = decryptServerAuthHeader(row);
  const sessionId = await initializeMcpSession(row.url, authHeaders);
  const { body } = await rpcPost(
    row.url,
    authHeaders,
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: remoteToolName, arguments: args ?? {} },
    },
    sessionId,
  );
  const result = body?.result ?? {};
  const isError = Boolean(result.isError);
  let text = '';
  if (Array.isArray(result.content)) {
    text = result.content
      .map((part: any) => {
        if (typeof part?.text === 'string') return part.text;
        return JSON.stringify(part);
      })
      .join('\n');
  } else if (typeof result === 'string') {
    text = result;
  } else {
    text = JSON.stringify(result);
  }
  if (text.length > 60_000) text = `${text.slice(0, 60_000)}…(truncated)`;
  return { output: text || '(empty MCP result)', ok: !isError };
}

// ---------- CRUD & Bot Assignment ----------

export function listMcpServers(userId: string): McpServerSummary[] {
  const rows = db
    .prepare('SELECT * FROM mcp_servers WHERE user_id=? ORDER BY created_at DESC')
    .all(userId) as McpServerRow[];
  return rows.map(toMcpServerSummary);
}

export function getMcpServerRow(userId: string, idOrSlug: string): McpServerRow | null {
  return (
    (db.prepare('SELECT * FROM mcp_servers WHERE user_id=? AND (id=? OR lower(slug)=lower(?))').get(userId, idOrSlug, idOrSlug) as McpServerRow | undefined) ??
    null
  );
}

export async function createMcpServer(
  userId: string,
  input: {
    name: string;
    slug?: string;
    url: string;
    authMode?: 'none' | 'bearer' | 'api_key' | 'header';
    authHeaderName?: string;
    secret?: string;
  },
): Promise<McpServerSummary> {
  const cleanUrl = input.url.trim();
  await validateExternalUrl(cleanUrl);
  const cleanName = input.name.trim().slice(0, 80);
  if (!cleanName) throw new Error('MCP server name is required');
  const slug = slugifyMcpServer(input.slug || cleanName);
  const existing = db.prepare('SELECT id FROM mcp_servers WHERE user_id=? AND slug=?').get(userId, slug);
  if (existing) throw new Error(`An MCP server with slug "${slug}" already exists.`);

  const id = newId('mcp');
  const authMode = input.authMode ?? (input.secret?.trim() ? 'bearer' : 'none');
  const authHeaderName = (input.authHeaderName ?? 'Authorization').trim().slice(0, 60) || 'Authorization';
  const keyId = 'v1';
  let enc: { iv: Buffer; tag: Buffer; ciphertext: Buffer } | null = null;
  let hint: string | null = null;
  if (authMode !== 'none' && input.secret?.trim()) {
    const blob = encryptSecret(input.secret.trim(), mcpAad(userId, id, keyId), keyId);
    enc = { iv: blob.iv, tag: blob.tag, ciphertext: blob.ciphertext };
    hint = maskSecret(input.secret.trim());
  }

  const ts = now();
  db.prepare(
    `INSERT INTO mcp_servers(
       id, user_id, slug, name, url, auth_mode, auth_header_name, key_id,
       secret_iv, secret_tag, secret_ct, secret_hint, status, created_at, updated_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?)`,
  ).run(
    id,
    userId,
    slug,
    cleanName,
    cleanUrl,
    authMode,
    authHeaderName,
    keyId,
    enc?.iv ?? null,
    enc?.tag ?? null,
    enc?.ciphertext ?? null,
    hint,
    ts,
    ts,
  );

  // Best-effort initial tool discovery so the UI shows tool count immediately without blocking creation on offline servers.
  const row = db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(id) as McpServerRow;
  try {
    await refreshMcpServerTools(userId, id);
  } catch {
    /* error recorded on row */
  }
  return toMcpServerSummary((db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(id) as McpServerRow) ?? row);
}

export async function updateMcpServer(
  userId: string,
  id: string,
  patch: {
    name?: string;
    url?: string;
    authMode?: 'none' | 'bearer' | 'api_key' | 'header';
    authHeaderName?: string;
    secret?: string;
    status?: 'active' | 'disabled';
  },
): Promise<McpServerSummary | null> {
  const cur = db.prepare('SELECT * FROM mcp_servers WHERE user_id=? AND id=?').get(userId, id) as McpServerRow | undefined;
  if (!cur) return null;

  const nextUrl = patch.url !== undefined ? patch.url.trim() : cur.url;
  if (patch.url !== undefined) await validateExternalUrl(nextUrl);
  const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 80) : cur.name;
  const nextAuthMode = patch.authMode ?? cur.auth_mode;
  const nextAuthHeader = patch.authHeaderName !== undefined ? patch.authHeaderName.trim().slice(0, 60) || 'Authorization' : cur.auth_header_name;
  const nextStatus = patch.status ?? cur.status;

  let iv = cur.secret_iv;
  let tag = cur.secret_tag;
  let ct = cur.secret_ct;
  let hint = cur.secret_hint;
  if (nextAuthMode === 'none') {
    iv = null; tag = null; ct = null; hint = null;
  } else if (patch.secret !== undefined && patch.secret.trim()) {
    const blob = encryptSecret(patch.secret.trim(), mcpAad(userId, cur.id, cur.key_id || 'v1'), cur.key_id || 'v1');
    iv = blob.iv; tag = blob.tag; ct = blob.ciphertext;
    hint = maskSecret(patch.secret.trim());
  }

  db.prepare(
    `UPDATE mcp_servers
     SET name=?, url=?, auth_mode=?, auth_header_name=?, secret_iv=?, secret_tag=?, secret_ct=?, secret_hint=?, status=?, updated_at=?
     WHERE id=? AND user_id=?`,
  ).run(nextName, nextUrl, nextAuthMode, nextAuthHeader, iv, tag, ct, hint, nextStatus, now(), cur.id, userId);

  return toMcpServerSummary(db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(cur.id) as McpServerRow);
}

export function deleteMcpServer(userId: string, id: string): boolean {
  return db.prepare('DELETE FROM mcp_servers WHERE user_id=? AND id=?').run(userId, id).changes > 0;
}

export async function refreshMcpServerTools(
  userId: string,
  id: string,
): Promise<{ ok: boolean; latencyMs: number; tools: CachedMcpTool[]; error?: string }> {
  const row = db.prepare('SELECT * FROM mcp_servers WHERE user_id=? AND id=?').get(userId, id) as McpServerRow | undefined;
  if (!row) throw new Error('MCP server not found');
  const t0 = Date.now();
  try {
    const authHeaders = decryptServerAuthHeader(row);
    const tools = await fetchRemoteMcpTools(row.url, authHeaders);
    const ts = now();
    db.prepare(
      "UPDATE mcp_servers SET tools_cache_json=?, tools_cached_at=?, last_error=NULL, status=CASE WHEN status='error' THEN 'active' ELSE status END, updated_at=? WHERE id=?",
    ).run(JSON.stringify(tools), ts, ts, row.id);
    return { ok: true, latencyMs: Date.now() - t0, tools };
  } catch (err: any) {
    const msg = String(err?.message ?? err).slice(0, 400);
    db.prepare("UPDATE mcp_servers SET last_error=?, status=CASE WHEN status='active' THEN 'error' ELSE status END, updated_at=? WHERE id=?")
      .run(msg, now(), row.id);
    return { ok: false, latencyMs: Date.now() - t0, tools: [], error: msg };
  }
}

export function getBotMcpServerIds(botId: string): string[] {
  return (
    db.prepare('SELECT server_id FROM bot_mcp_servers WHERE bot_id=? ORDER BY created_at ASC').all(botId) as { server_id: string }[]
  ).map((r) => r.server_id);
}

export function setBotMcpServerIds(userId: string, botId: string, serverIds: string[]): string[] {
  const validRows = serverIds.length
    ? (db
        .prepare(`SELECT id FROM mcp_servers WHERE user_id=? AND id IN (${serverIds.map(() => '?').join(',')})`)
        .all(userId, ...serverIds) as { id: string }[])
    : [];
  const validIds = [...new Set(validRows.map((r) => r.id))];
  const ts = now();
  db.transaction(() => {
    db.prepare('DELETE FROM bot_mcp_servers WHERE bot_id=?').run(botId);
    const ins = db.prepare('INSERT OR IGNORE INTO bot_mcp_servers(bot_id, server_id, created_at) VALUES (?,?,?)');
    for (const sid of validIds) ins.run(botId, sid, ts);
  })();
  return validIds;
}

export function listBotMcpServers(userId: string, botId: string): McpServerRow[] {
  return db
    .prepare(
      `SELECT s.* FROM mcp_servers s
       JOIN bot_mcp_servers bm ON bm.server_id = s.id
       WHERE bm.bot_id=? AND s.user_id=? AND s.status='active'
       ORDER BY s.created_at ASC`,
    )
    .all(botId, userId) as McpServerRow[];
}

/** Build UnifiedToolSpec entries for all active MCP servers assigned to `botId`. */
export async function buildExternalMcpToolsForBot(userId: string, botId: string): Promise<UnifiedToolSpec[]> {
  const servers = listBotMcpServers(userId, botId);
  if (!servers.length) return [];

  const specs: UnifiedToolSpec[] = [];
  const ts = now();
  for (const s of servers) {
    let tools = parseToolsCache(s.tools_cache_json);
    const stale = !s.tools_cached_at || ts - s.tools_cached_at > TOOLS_CACHE_TTL_MS;
    if (!tools.length || stale) {
      const refreshed = await refreshMcpServerTools(userId, s.id).catch(() => null);
      if (refreshed?.ok) tools = refreshed.tools;
    }
    for (const t of tools) {
      specs.push({
        name: formatExternalMcpToolName(s.slug, t.name),
        description: `[MCP: ${s.name}] ${t.description || t.name}`,
        parameters: t.inputSchema,
      });
    }
  }
  return specs;
}

/** Dispatch a namespaced `mcp__<slug>__<tool>` call on behalf of `botId`. */
export async function runExternalMcpTool(
  userId: string,
  botId: string,
  qualifiedName: string,
  args: Record<string, unknown>,
): Promise<{ output: string; summary: string; ok: boolean }> {
  const parsed = parseExternalMcpToolName(qualifiedName);
  if (!parsed) {
    return { output: `Invalid external MCP tool name: ${qualifiedName}`, summary: 'failed', ok: false };
  }
  const assigned = listBotMcpServers(userId, botId);
  const server = assigned.find((s) => s.slug.toLowerCase() === parsed.serverSlug);
  if (!server) {
    return {
      output: `MCP server "${parsed.serverSlug}" is not assigned or active for this bot.`,
      summary: 'failed',
      ok: false,
    };
  }
  let tools = parseToolsCache(server.tools_cache_json);
  let match = tools.find(
    (t) => t.sanitizedName === parsed.sanitizedTool || t.name.toLowerCase() === parsed.sanitizedTool,
  );
  if (!match) {
    const refreshed = await refreshMcpServerTools(userId, server.id).catch(() => null);
    if (refreshed?.ok) {
      tools = refreshed.tools;
      match = tools.find(
        (t) => t.sanitizedName === parsed.sanitizedTool || t.name.toLowerCase() === parsed.sanitizedTool,
      );
    }
  }
  if (!match) {
    return {
      output: `Tool "${parsed.sanitizedTool}" not found on MCP server "${server.name}".`,
      summary: 'failed',
      ok: false,
    };
  }
  const res = await callRemoteMcpTool(server, match.name, args);
  return {
    output: res.output,
    summary: res.ok ? `${server.name}: ${match.name}` : `${server.name}: failed`,
    ok: res.ok,
  };
}
