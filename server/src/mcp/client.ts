import { db, now } from '../db.js';
import { env, isLoopbackUrl } from '../env.js';
import { newId } from '../lib/ids.js';
import {
  enforceGraphitiMatterWall,
  GRAPHITI_DEFAULT_TIMEOUT_MS,
  GRAPHITI_DEFAULT_URL,
  GRAPHITI_PRESET_SLUG,
  GRAPHITI_READ_ONLY_TOOLS,
} from './graphiti-guard.js';
import {
  computeToolsFingerprintSha256,
  enforceCrmMcpGuard,
  RELATICLE_BD_PRESET_SLUG,
  RELATICLE_READ_ONLY_TOOLS,
  TWENTY_BD_PRESET_SLUG,
  TWENTY_READ_ONLY_TOOLS,
} from './crm-mcp-guard.js';
import { recordAudit } from '../policy/broker.js';
import {
  decryptSecret,
  encryptSecret,
  maskSecret,
  ssrfSafeFetch,
  validateExternalUrl,
} from '../lib/vault.js';
import type { UnifiedToolSpec } from '../runtime/types.js';
import type { McpServerSummary } from '../types.js';
import {
  assertStdioAllowed,
  callStdioMcpTool,
  clampMcpTimeoutMs,
  closeStdioMcpServer,
  closeStdioMcpServers,
  DEFAULT_MCP_TIMEOUT_MS,
  listStdioMcpTools,
  sanitizeStdioArgs,
  sanitizeStdioEnvVars,
  validateStdioCommand,
} from './stdio-client.js';

export {
  clampMcpTimeoutMs,
  closeStdioMcpServer,
  closeStdioMcpServers,
  computeToolsFingerprintSha256,
  GRAPHITI_DEFAULT_TIMEOUT_MS,
  GRAPHITI_DEFAULT_URL,
  GRAPHITI_PRESET_SLUG,
  GRAPHITI_READ_ONLY_TOOLS,
  RELATICLE_BD_PRESET_SLUG,
  RELATICLE_READ_ONLY_TOOLS,
  TWENTY_BD_PRESET_SLUG,
  TWENTY_READ_ONLY_TOOLS,
};

/**
 * Outbound MCP Client (JSON-RPC 2.0) supporting BOTH:
 * - Streamable HTTP (`transport: 'http'`) via `ssrfSafeFetch`
 * - Strictly local single-owner Stdio (`transport: 'stdio'`) via scrubbed-env `stdio-client.ts`
 *
 * Security & Reliability Invariants:
 * - Every remote HTTP call goes through `ssrfSafeFetch` (DNS-pinned, RFC1918/IMDS/302 fail-closed;
 *   loopback permitted only when `ALLOW_LOCAL_MODEL_URLS=1` for local developer MCP servers).
 * - Stdio transport is strictly gated to `env.localOnly`, spawns with `shell: false`, validates an
 *   absolute executable path, and scrubs parent process secrets.
 * - Optional HTTP auth secrets and stdio `envVars` are encrypted at rest with AuthVault AES-256-GCM + distinct AADs.
 * - Configurable per-server `timeoutMs` (`5_000..120_000`, default `20_000`) for slow legal lookups (`case_treatment`, `note_up`).
 * - Explicit per-server `readOnlyTools` allowlist safely handles remote connectors with bogus `destructiveHint: true`
 *   while PolicyBroker keeps `TAINT_EXTERNAL_UNTRUSTED = 3` on ALL MCP tool outputs.
 * - Privilege safeguard (`assertRemoteDraftToolSafe`): blocks whole-draft tools (`verify_authorities`, `build_schedules`)
 *   on remote non-loopback HTTP MCP servers so unredacted client drafts never leave local custody.
 */

const TOOLS_CACHE_TTL_MS = 5 * 60_000;
const MCP_PROTOCOL_VERSION = '2025-03-26';
const MAX_HTTP_OUTPUT_CHARS = 100_000;

export const EXTERNAL_MCP_PREFIX = 'mcp__';

export const REMOTE_WHOLE_DRAFT_TOOLS: ReadonlySet<string> = new Set([
  'verify_authorities',
  'build_schedules',
]);

export const CANLAW_PRESET_SLUG = 'canlaw';
export const CANLAW_DEFAULT_COMMAND = '/mnt/data/projects/canlaw/.venv/bin/canlaw';
export const CANLAW_DEFAULT_ARGS = ['mcp'] as const;
export const CANLAW_DEFAULT_ENV_FILE = '/mnt/data/projects/canlaw/.env';
export const CANLAW_DEFAULT_TIMEOUT_MS = 90_000;
export const CANLAW_READ_ONLY_TOOLS = [
  'verify_citation',
  'verify_authorities',
  'build_schedules',
  'search_case_law',
  'read_case',
  'get_case',
  'note_up',
  'case_treatment',
  'case_citations',
  'get_legislation',
  'search_legislation',
  'recent_decisions',
  'list_courts',
  'api_usage',
] as const;

export class RemoteDraftToolBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteDraftToolBlockedError';
  }
}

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
  // Additive Legal Workbench columns (008_legal_workbench / ensureLegalColumns) — defensively optional
  transport?: 'http' | 'stdio' | null;
  command?: string | null;
  args_json?: string | null;
  env_iv?: Buffer | null;
  env_tag?: Buffer | null;
  env_ct?: Buffer | null;
  timeout_ms?: number | null;
  read_only_tools_json?: string | null;
  tools_fingerprint_sha256?: string | null;
}

export type ExtendedMcpServerSummary = McpServerSummary & {
  transport: 'http' | 'stdio';
  command: string | null;
  args: string[];
  hasEnvVars: boolean;
  timeoutMs: number;
  readOnlyTools: string[];
  toolsFingerprintSha256?: string | null;
};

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
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64) || 'tool'
  );
}

export function formatExternalMcpToolName(serverSlug: string, toolName: string): string {
  return `${EXTERNAL_MCP_PREFIX}${slugifyMcpServer(serverSlug)}__${sanitizeMcpToolName(toolName)}`;
}

export function parseExternalMcpToolName(
  qualifiedName: string,
): { serverSlug: string; sanitizedTool: string } | null {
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

function mcpEnvAad(userId: string, serverId: string, keyId = 'v1'): string {
  return `mcp_env:${userId}:${serverId}:${keyId}`;
}

function getMcpTableColumns(): Set<string> {
  try {
    const cols = db.prepare('PRAGMA table_info(mcp_servers)').all() as { name: string }[];
    return new Set(cols.map((c) => c.name));
  } catch {
    return new Set();
  }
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

function parseArgsJson(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

export function parseReadOnlyTools(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const norm = sanitizeMcpToolName(item);
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function normalizeReadOnlyTools(tools?: string[] | null): string[] {
  if (!Array.isArray(tools)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of tools.slice(0, 200)) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const norm = sanitizeMcpToolName(item);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

export function isToolInReadOnlyAllowlist(row: McpServerRow, rawOrSanitizedToolName: string): boolean {
  const allow = parseReadOnlyTools(row.read_only_tools_json);
  if (!allow.length) return false;
  const target = sanitizeMcpToolName(rawOrSanitizedToolName);
  return allow.includes(target);
}

/**
 * Privilege safeguard: blocks calling whole-draft tools (`verify_authorities`, `build_schedules`)
 * on remote non-loopback HTTP MCP servers so unredacted privileged client text is never sent
 * across external networks. Local `stdio` and loopback HTTP (`127.0.0.1`/`localhost`) servers are permitted.
 */
export function assertRemoteDraftToolSafe(row: McpServerRow, remoteToolName: string): void {
  const transport = row.transport === 'stdio' ? 'stdio' : 'http';
  if (transport !== 'http') return;
  if (isLoopbackUrl(row.url)) return;
  const normalized = sanitizeMcpToolName(remoteToolName);
  if (REMOTE_WHOLE_DRAFT_TOOLS.has(normalized)) {
    throw new RemoteDraftToolBlockedError(
      `Privilege safeguard blocked "${remoteToolName}" on remote MCP server "${row.name}" (${row.url}): ` +
        `whole-draft tools transmit unredacted client text over external networks. ` +
        `Extract citations locally and call verify_citation with public citation IDs only, or connect the local stdio/loopback CanLaw MCP server.`,
    );
  }
}

export function toMcpServerSummary(row: McpServerRow): ExtendedMcpServerSummary {
  const tools = parseToolsCache(row.tools_cache_json);
  const readOnlyTools = parseReadOnlyTools(row.read_only_tools_json);
  const readOnlySet = new Set(readOnlyTools);
  const transport: 'http' | 'stdio' = row.transport === 'stdio' ? 'stdio' : 'http';
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    url: row.url,
    transport,
    command: row.command ?? null,
    args: parseArgsJson(row.args_json),
    hasEnvVars: Boolean(row.env_iv && row.env_tag && row.env_ct),
    timeoutMs: clampMcpTimeoutMs(row.timeout_ms),
    readOnlyTools,
    authMode: row.auth_mode,
    authHeaderName: row.auth_header_name,
    secretHint: row.secret_hint ?? null,
    status: row.status,
    toolCount: tools.length,
    tools: tools.map((t) => {
      const effectiveReadOnly = readOnlySet.has(t.sanitizedName) ? true : t.readOnlyHint;
      return {
        name: t.name,
        description: t.description,
        ...(effectiveReadOnly !== undefined ? { readOnlyHint: effectiveReadOnly } : {}),
      };
    }),
    toolsCachedAt: row.tools_cached_at ?? null,
    toolsFingerprintSha256: row.tools_fingerprint_sha256 ?? null,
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

function decryptServerEnvVars(row: McpServerRow): Record<string, string> {
  if (!row.env_iv || !row.env_tag || !row.env_ct) return {};
  const plaintext = decryptSecret(
    {
      keyId: row.key_id || 'v1',
      iv: Buffer.from(row.env_iv),
      tag: Buffer.from(row.env_tag),
      ciphertext: Buffer.from(row.env_ct),
    },
    mcpEnvAad(row.user_id, row.id, row.key_id || 'v1'),
  );
  if (!plaintext) return {};
  try {
    const parsed = JSON.parse(plaintext);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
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

function allowPresetLoopback(slug: string | null | undefined, url: string | null | undefined): boolean {
  return Boolean(
    env.localOnly &&
      (slug === GRAPHITI_PRESET_SLUG || slug === RELATICLE_BD_PRESET_SLUG) &&
      url &&
      isLoopbackUrl(url),
  );
}

async function rpcPost(
  url: string,
  authHeaders: Record<string, string>,
  payload: Record<string, unknown>,
  sessionId?: string | null,
  timeoutMs = DEFAULT_MCP_TIMEOUT_MS,
  allowLocal = false,
): Promise<{ body: any; sessionId: string | null }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...authHeaders,
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;

  const res = await ssrfSafeFetch(
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(clampMcpTimeoutMs(timeoutMs)),
    },
    allowLocal ? { allowLocal: true } : undefined,
  );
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
  timeoutMs = DEFAULT_MCP_TIMEOUT_MS,
  allowLocal = false,
): Promise<string | null> {
  try {
    const init = await rpcPost(
      url,
      authHeaders,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'chief-of-staff', version: '2.1.0' },
        },
      },
      null,
      Math.min(clampMcpTimeoutMs(timeoutMs), 30_000),
      allowLocal,
    );
    // Send initialized notification before tools/list or tools/call so FastMCP / stateful Streamable HTTP servers accept requests.
    await ssrfSafeFetch(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...authHeaders,
          ...(init.sessionId ? { 'mcp-session-id': init.sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        signal: AbortSignal.timeout(3_000),
      },
      allowLocal ? { allowLocal: true } : undefined,
    ).catch(() => {});
    return init.sessionId;
  } catch {
    // Some lightweight stateless Streamable HTTP MCP servers handle tools/list directly without initialize.
    return null;
  }
}

export async function fetchRemoteMcpTools(
  url: string,
  authHeaders: Record<string, string>,
  timeoutMs = DEFAULT_MCP_TIMEOUT_MS,
  allowLocal = false,
): Promise<CachedMcpTool[]> {
  await validateExternalUrl(url, allowLocal ? { allowLocal: true } : undefined);
  const effTimeout = clampMcpTimeoutMs(timeoutMs);
  const sessionId = await initializeMcpSession(url, authHeaders, effTimeout, allowLocal);
  const { body } = await rpcPost(
    url,
    authHeaders,
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    sessionId,
    effTimeout,
    allowLocal,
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
  assertRemoteDraftToolSafe(row, remoteToolName);

  const timeoutMs = clampMcpTimeoutMs(row.timeout_ms);
  if (row.transport === 'stdio') {
    if (!row.command) {
      throw new Error(`Stdio MCP server "${row.name}" is missing an executable command.`);
    }
    return callStdioMcpTool(
      {
        serverId: row.id,
        command: row.command,
        args: parseArgsJson(row.args_json),
        envVars: decryptServerEnvVars(row),
        timeoutMs,
      },
      remoteToolName,
      args,
    );
  }

  const allowLocal = allowPresetLoopback(row.slug, row.url);
  await validateExternalUrl(row.url, allowLocal ? { allowLocal: true } : undefined);
  const authHeaders = decryptServerAuthHeader(row);
  const sessionId = await initializeMcpSession(row.url, authHeaders, timeoutMs, allowLocal);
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
    timeoutMs,
    allowLocal,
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
  if (text.length > MAX_HTTP_OUTPUT_CHARS) text = `${text.slice(0, MAX_HTTP_OUTPUT_CHARS)}…(truncated)`;
  return { output: text || '(empty MCP result)', ok: !isError };
}

// ---------- CRUD & Bot Assignment ----------

export function listMcpServers(userId: string): ExtendedMcpServerSummary[] {
  const rows = db
    .prepare('SELECT * FROM mcp_servers WHERE user_id=? ORDER BY created_at DESC')
    .all(userId) as McpServerRow[];
  return rows.map(toMcpServerSummary);
}

export function getMcpServerRow(userId: string, idOrSlug: string): McpServerRow | null {
  return (
    (db
      .prepare('SELECT * FROM mcp_servers WHERE user_id=? AND (id=? OR lower(slug)=lower(?))')
      .get(userId, idOrSlug, idOrSlug) as McpServerRow | undefined) ?? null
  );
}

export async function createMcpServer(
  userId: string,
  input: {
    name: string;
    slug?: string;
    transport?: 'http' | 'stdio';
    url?: string;
    command?: string;
    args?: string[];
    envVars?: Record<string, string>;
    timeoutMs?: number;
    readOnlyTools?: string[];
    authMode?: 'none' | 'bearer' | 'api_key' | 'header';
    authHeaderName?: string;
    secret?: string;
  },
): Promise<ExtendedMcpServerSummary> {
  const transport: 'http' | 'stdio' = input.transport ?? 'http';
  const cleanName = input.name.trim().slice(0, 80);
  if (!cleanName) throw new Error('MCP server name is required');
  const slug = slugifyMcpServer(input.slug || cleanName);
  const existing = db.prepare('SELECT id FROM mcp_servers WHERE user_id=? AND slug=?').get(userId, slug);
  if (existing) throw new Error(`An MCP server with slug "${slug}" already exists.`);

  const cols = getMcpTableColumns();
  const hasStdioCols = cols.has('transport') && cols.has('command');

  let cleanUrl = (input.url ?? '').trim();
  let cleanCommand: string | null = null;
  let cleanArgs: string[] = [];
  let cleanEnvVars: Record<string, string> = {};

  if (transport === 'stdio') {
    if (!hasStdioCols) {
      throw new Error('Database schema is missing stdio MCP columns (apply legal workbench migration first).');
    }
    assertStdioAllowed();
    cleanCommand = validateStdioCommand(input.command ?? '');
    cleanArgs = sanitizeStdioArgs(input.args);
    cleanEnvVars = sanitizeStdioEnvVars(input.envVars);
    cleanUrl = cleanUrl || `stdio://${slug}`;
  } else {
    if (!cleanUrl) throw new Error('MCP server URL is required for HTTP transport.');
    await validateExternalUrl(cleanUrl, allowPresetLoopback(slug, cleanUrl) ? { allowLocal: true } : undefined);
  }

  const id = newId('mcp');
  const authMode = transport === 'stdio' ? 'none' : (input.authMode ?? (input.secret?.trim() ? 'bearer' : 'none'));
  const authHeaderName = (input.authHeaderName ?? 'Authorization').trim().slice(0, 60) || 'Authorization';
  const keyId = 'v1';
  let enc: { iv: Buffer; tag: Buffer; ciphertext: Buffer } | null = null;
  let hint: string | null = null;
  if (authMode !== 'none' && input.secret?.trim()) {
    const blob = encryptSecret(input.secret.trim(), mcpAad(userId, id, keyId), keyId);
    enc = { iv: blob.iv, tag: blob.tag, ciphertext: blob.ciphertext };
    hint = maskSecret(input.secret.trim());
  }

  let envEnc: { iv: Buffer; tag: Buffer; ciphertext: Buffer } | null = null;
  if (transport === 'stdio' && Object.keys(cleanEnvVars).length > 0) {
    const blob = encryptSecret(JSON.stringify(cleanEnvVars), mcpEnvAad(userId, id, keyId), keyId);
    envEnc = { iv: blob.iv, tag: blob.tag, ciphertext: blob.ciphertext };
  }

  const timeoutMs = clampMcpTimeoutMs(input.timeoutMs);
  const readOnlyTools = normalizeReadOnlyTools(input.readOnlyTools);
  const readOnlyToolsJson = JSON.stringify(readOnlyTools);
  const ts = now();

  const insertCols: string[] = [
    'id',
    'user_id',
    'slug',
    'name',
    'url',
    'auth_mode',
    'auth_header_name',
    'key_id',
    'secret_iv',
    'secret_tag',
    'secret_ct',
    'secret_hint',
    'status',
    'created_at',
    'updated_at',
  ];
  const insertVals: unknown[] = [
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
    'active',
    ts,
    ts,
  ];

  const optionalPairs: [string, unknown][] = [
    ['transport', transport],
    ['command', cleanCommand],
    ['args_json', JSON.stringify(transport === 'stdio' ? cleanArgs : [])],
    ['env_iv', envEnc?.iv ?? null],
    ['env_tag', envEnc?.tag ?? null],
    ['env_ct', envEnc?.ciphertext ?? null],
    ['timeout_ms', timeoutMs],
    ['read_only_tools_json', readOnlyToolsJson],
  ];
  for (const [col, val] of optionalPairs) {
    if (cols.has(col)) {
      insertCols.push(col);
      insertVals.push(val);
    }
  }

  db.prepare(
    `INSERT INTO mcp_servers(${insertCols.join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})`,
  ).run(...insertVals);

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
    transport?: 'http' | 'stdio';
    url?: string;
    command?: string;
    args?: string[];
    envVars?: Record<string, string> | null;
    timeoutMs?: number;
    readOnlyTools?: string[];
    authMode?: 'none' | 'bearer' | 'api_key' | 'header';
    authHeaderName?: string;
    secret?: string;
    status?: 'active' | 'disabled';
  },
): Promise<ExtendedMcpServerSummary | null> {
  const cur = db
    .prepare('SELECT * FROM mcp_servers WHERE user_id=? AND id=?')
    .get(userId, id) as McpServerRow | undefined;
  if (!cur) return null;

  const cols = getMcpTableColumns();
  const curTransport: 'http' | 'stdio' = cur.transport === 'stdio' ? 'stdio' : 'http';
  const nextTransport: 'http' | 'stdio' = patch.transport ?? curTransport;

  let nextUrl = patch.url !== undefined ? patch.url.trim() : cur.url;
  let nextCommand = cur.command ?? null;
  let nextArgsJson = cur.args_json ?? '[]';
  let nextEnvIv = cur.env_iv ?? null;
  let nextEnvTag = cur.env_tag ?? null;
  let nextEnvCt = cur.env_ct ?? null;

  if (nextTransport === 'stdio') {
    if (!cols.has('transport') || !cols.has('command')) {
      throw new Error('Database schema is missing stdio MCP columns (apply legal workbench migration first).');
    }
    assertStdioAllowed();
    if (patch.command !== undefined || curTransport !== 'stdio') {
      nextCommand = validateStdioCommand(patch.command ?? cur.command ?? '');
    }
    if (patch.args !== undefined) {
      nextArgsJson = JSON.stringify(sanitizeStdioArgs(patch.args));
    } else if (curTransport !== 'stdio') {
      nextArgsJson = JSON.stringify([]);
    }
    if (patch.envVars !== undefined) {
      if (patch.envVars === null || Object.keys(patch.envVars).length === 0) {
        nextEnvIv = null;
        nextEnvTag = null;
        nextEnvCt = null;
      } else {
        const cleanEnv = sanitizeStdioEnvVars(patch.envVars);
        const keyId = cur.key_id || 'v1';
        const blob = encryptSecret(JSON.stringify(cleanEnv), mcpEnvAad(userId, cur.id, keyId), keyId);
        nextEnvIv = blob.iv;
        nextEnvTag = blob.tag;
        nextEnvCt = blob.ciphertext;
      }
    }
    if (!nextUrl || patch.transport === 'stdio') {
      nextUrl = patch.url?.trim() || `stdio://${cur.slug}`;
    }
  } else {
    if (patch.url !== undefined || curTransport !== 'http') {
      if (!nextUrl) throw new Error('MCP server URL is required for HTTP transport.');
      await validateExternalUrl(nextUrl, allowPresetLoopback(cur.slug, nextUrl) ? { allowLocal: true } : undefined);
    }
    if (curTransport === 'stdio') {
      nextCommand = null;
      nextArgsJson = '[]';
      nextEnvIv = null;
      nextEnvTag = null;
      nextEnvCt = null;
    }
  }

  const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 80) : cur.name;
  const nextAuthMode = nextTransport === 'stdio' ? 'none' : (patch.authMode ?? cur.auth_mode);
  const nextAuthHeader =
    patch.authHeaderName !== undefined ? patch.authHeaderName.trim().slice(0, 60) || 'Authorization' : cur.auth_header_name;
  const nextStatus = patch.status ?? cur.status;
  const nextTimeoutMs = patch.timeoutMs !== undefined ? clampMcpTimeoutMs(patch.timeoutMs) : clampMcpTimeoutMs(cur.timeout_ms);
  const nextReadOnlyToolsJson =
    patch.readOnlyTools !== undefined
      ? JSON.stringify(normalizeReadOnlyTools(patch.readOnlyTools))
      : (cur.read_only_tools_json ?? '[]');

  let iv = cur.secret_iv;
  let tag = cur.secret_tag;
  let ct = cur.secret_ct;
  let hint = cur.secret_hint;
  if (nextAuthMode === 'none') {
    iv = null;
    tag = null;
    ct = null;
    hint = null;
  } else if (patch.secret !== undefined && patch.secret.trim()) {
    const blob = encryptSecret(patch.secret.trim(), mcpAad(userId, cur.id, cur.key_id || 'v1'), cur.key_id || 'v1');
    iv = blob.iv;
    tag = blob.tag;
    ct = blob.ciphertext;
    hint = maskSecret(patch.secret.trim());
  }

  const assignments: string[] = [
    'name=?',
    'url=?',
    'auth_mode=?',
    'auth_header_name=?',
    'secret_iv=?',
    'secret_tag=?',
    'secret_ct=?',
    'secret_hint=?',
    'status=?',
    'updated_at=?',
  ];
  const values: unknown[] = [nextName, nextUrl, nextAuthMode, nextAuthHeader, iv, tag, ct, hint, nextStatus, now()];

  const optionalUpdates: [string, unknown][] = [
    ['transport', nextTransport],
    ['command', nextCommand],
    ['args_json', nextArgsJson],
    ['env_iv', nextEnvIv],
    ['env_tag', nextEnvTag],
    ['env_ct', nextEnvCt],
    ['timeout_ms', nextTimeoutMs],
    ['read_only_tools_json', nextReadOnlyToolsJson],
  ];
  for (const [col, val] of optionalUpdates) {
    if (cols.has(col)) {
      assignments.push(`${col}=?`);
      values.push(val);
    }
  }
  values.push(cur.id, userId);

  db.prepare(`UPDATE mcp_servers SET ${assignments.join(', ')} WHERE id=? AND user_id=?`).run(...values);

  if (
    nextStatus === 'disabled' ||
    nextTransport !== 'stdio' ||
    patch.command !== undefined ||
    patch.args !== undefined ||
    patch.envVars !== undefined
  ) {
    closeStdioMcpServer(cur.id);
  }

  return toMcpServerSummary(db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(cur.id) as McpServerRow);
}

export function deleteMcpServer(userId: string, id: string): boolean {
  const deleted = db.prepare('DELETE FROM mcp_servers WHERE user_id=? AND id=?').run(userId, id).changes > 0;
  if (deleted) closeStdioMcpServer(id);
  return deleted;
}

export async function refreshMcpServerTools(
  userId: string,
  id: string,
): Promise<{ ok: boolean; latencyMs: number; tools: CachedMcpTool[]; error?: string }> {
  const row = db
    .prepare('SELECT * FROM mcp_servers WHERE user_id=? AND id=?')
    .get(userId, id) as McpServerRow | undefined;
  if (!row) throw new Error('MCP server not found');
  const t0 = Date.now();
  const timeoutMs = clampMcpTimeoutMs(row.timeout_ms);
  try {
    let tools: CachedMcpTool[];
    if (row.transport === 'stdio') {
      if (!row.command) throw new Error('Stdio MCP server is missing an executable command.');
      const descriptors = await listStdioMcpTools({
        serverId: row.id,
        command: row.command,
        args: parseArgsJson(row.args_json),
        envVars: decryptServerEnvVars(row),
        timeoutMs,
      });
      tools = descriptors.map((t) => ({
        name: t.name,
        sanitizedName: sanitizeMcpToolName(t.name),
        description: t.description,
        inputSchema: t.inputSchema,
        readOnlyHint: t.readOnlyHint,
      }));
    } else {
      const authHeaders = decryptServerAuthHeader(row);
      tools = await fetchRemoteMcpTools(row.url, authHeaders, timeoutMs, allowPresetLoopback(row.slug, row.url));
    }
    const ts = now();
    const nextFingerprint = computeToolsFingerprintSha256(tools);
    const cols = getMcpTableColumns();
    const hasFingerprintCol = cols.has('tools_fingerprint_sha256');
    if (
      hasFingerprintCol &&
      row.tools_fingerprint_sha256 &&
      row.tools_fingerprint_sha256 !== nextFingerprint
    ) {
      recordAudit({
        userId,
        actor: 'policy',
        action: 'mcp_server:tool_fingerprint_changed',
        detail: {
          serverId: row.id,
          slug: row.slug,
          name: row.name,
          previousFingerprint: row.tools_fingerprint_sha256,
          nextFingerprint,
          toolCount: tools.length,
        },
      });
    }
    if (hasFingerprintCol) {
      db.prepare(
        "UPDATE mcp_servers SET tools_cache_json=?, tools_cached_at=?, tools_fingerprint_sha256=?, last_error=NULL, status=CASE WHEN status='error' THEN 'active' ELSE status END, updated_at=? WHERE id=?",
      ).run(JSON.stringify(tools), ts, nextFingerprint, ts, row.id);
    } else {
      db.prepare(
        "UPDATE mcp_servers SET tools_cache_json=?, tools_cached_at=?, last_error=NULL, status=CASE WHEN status='error' THEN 'active' ELSE status END, updated_at=? WHERE id=?",
      ).run(JSON.stringify(tools), ts, ts, row.id);
    }
    return { ok: true, latencyMs: Date.now() - t0, tools };
  } catch (err: any) {
    const msg = String(err?.message ?? err).slice(0, 400);
    db.prepare(
      "UPDATE mcp_servers SET last_error=?, status=CASE WHEN status='active' THEN 'error' ELSE status END, updated_at=? WHERE id=?",
    ).run(msg, now(), row.id);
    return { ok: false, latencyMs: Date.now() - t0, tools: [], error: msg };
  }
}

export async function installCanlawPreset(
  userId: string,
  opts: {
    command?: string;
    envFile?: string;
    timeoutMs?: number;
    botIds?: string[];
  } = {},
): Promise<{
  server: ExtendedMcpServerSummary;
  created: boolean;
  testResult: { ok: boolean; latencyMs: number; toolCount: number; error?: string };
}> {
  assertStdioAllowed();
  const command = (opts.command?.trim() || process.env.CANLAW_BIN?.trim() || CANLAW_DEFAULT_COMMAND).trim();
  const envFile = (opts.envFile?.trim() || process.env.CANLAW_ENV_FILE?.trim() || CANLAW_DEFAULT_ENV_FILE).trim();
  const timeoutMs = clampMcpTimeoutMs(opts.timeoutMs ?? CANLAW_DEFAULT_TIMEOUT_MS);
  const readOnlyTools = [...CANLAW_READ_ONLY_TOOLS];
  const envVars: Record<string, string> = envFile ? { CANLAW_ENV_FILE: envFile } : {};

  const existing = getMcpServerRow(userId, CANLAW_PRESET_SLUG);
  let server: ExtendedMcpServerSummary;
  let created = false;
  let testResult: { ok: boolean; latencyMs: number; toolCount: number; error?: string };

  if (existing) {
    const updated = await updateMcpServer(userId, existing.id, {
      name: 'CanLaw (CanLII + A2AJ)',
      transport: 'stdio',
      command,
      args: [...CANLAW_DEFAULT_ARGS],
      envVars,
      timeoutMs,
      readOnlyTools,
      status: 'active',
    });
    if (!updated) throw new Error('Failed to update CanLaw MCP server.');
    const refreshed = await refreshMcpServerTools(userId, existing.id);
    server = toMcpServerSummary(db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(existing.id) as McpServerRow);
    testResult = {
      ok: refreshed.ok,
      latencyMs: refreshed.latencyMs,
      toolCount: refreshed.tools.length,
      ...(refreshed.error ? { error: refreshed.error } : {}),
    };
  } else {
    const t0 = Date.now();
    server = await createMcpServer(userId, {
      name: 'CanLaw (CanLII + A2AJ)',
      slug: CANLAW_PRESET_SLUG,
      transport: 'stdio',
      command,
      args: [...CANLAW_DEFAULT_ARGS],
      envVars,
      timeoutMs,
      readOnlyTools,
    });
    created = true;
    testResult = {
      ok: !server.lastError && server.toolCount > 0,
      latencyMs: Date.now() - t0,
      toolCount: server.toolCount,
      ...(server.lastError ? { error: server.lastError } : {}),
    };
  }

  if (Array.isArray(opts.botIds) && opts.botIds.length > 0) {
    for (const botId of opts.botIds) {
      const ownedBot = db
        .prepare('SELECT id FROM bots WHERE id=? AND user_id=?')
        .get(botId, userId) as { id: string } | undefined;
      if (!ownedBot) continue;
      const currentIds = getBotMcpServerIds(ownedBot.id);
      if (!currentIds.includes(server.id)) {
        setBotMcpServerIds(userId, ownedBot.id, [...currentIds, server.id]);
      }
    }
  }

  return { server, created, testResult };
}

/**
 * 1-click Local Graphiti Legal Knowledge Graph MCP Preset (loopback-only Streamable HTTP).
 * Hard server-side Matter Ethical Wall (`enforceGraphitiMatterWall`) locks every tool call
 * to `group_id = matter_<matterId>` / `group_ids = [matter_<matterId>]`.
 */
export async function installGraphitiLegalPreset(
  userId: string,
  opts: {
    url?: string;
    timeoutMs?: number;
    botIds?: string[];
  } = {},
): Promise<{
  server: ExtendedMcpServerSummary;
  created: boolean;
  testResult: { ok: boolean; latencyMs: number; toolCount: number; error?: string };
}> {
  const url = (opts.url?.trim() || process.env.GRAPHITI_MCP_URL?.trim() || GRAPHITI_DEFAULT_URL).trim();
  if (!isLoopbackUrl(url)) {
    throw new Error('Graphiti Legal Knowledge Graph preset strictly requires a loopback URL (127.0.0.1 / localhost).');
  }

  const timeoutMs = clampMcpTimeoutMs(opts.timeoutMs ?? GRAPHITI_DEFAULT_TIMEOUT_MS);
  const readOnlyTools = [...GRAPHITI_READ_ONLY_TOOLS];
  const existing = getMcpServerRow(userId, GRAPHITI_PRESET_SLUG);
  let server: ExtendedMcpServerSummary;
  let created = false;
  let testResult: { ok: boolean; latencyMs: number; toolCount: number; error?: string };

  if (existing) {
    const updated = await updateMcpServer(userId, existing.id, {
      name: 'Graphiti Legal Graph (Matter-Isolated)',
      transport: 'http',
      url,
      timeoutMs,
      readOnlyTools,
      status: 'active',
    });
    if (!updated) throw new Error('Failed to update Graphiti Legal MCP server.');
    const refreshed = await refreshMcpServerTools(userId, existing.id);
    server = toMcpServerSummary(db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(existing.id) as McpServerRow);
    testResult = {
      ok: refreshed.ok,
      latencyMs: refreshed.latencyMs,
      toolCount: refreshed.tools.length,
      ...(refreshed.error ? { error: refreshed.error } : {}),
    };
  } else {
    const t0 = Date.now();
    server = await createMcpServer(userId, {
      name: 'Graphiti Legal Graph (Matter-Isolated)',
      slug: GRAPHITI_PRESET_SLUG,
      transport: 'http',
      url,
      authMode: 'none',
      timeoutMs,
      readOnlyTools,
    });
    created = true;
    testResult = {
      ok: !server.lastError && server.toolCount > 0,
      latencyMs: Date.now() - t0,
      toolCount: server.toolCount,
      ...(server.lastError ? { error: server.lastError } : {}),
    };
  }

  if (Array.isArray(opts.botIds) && opts.botIds.length > 0) {
    for (const botId of opts.botIds) {
      const ownedBot = db
        .prepare('SELECT id FROM bots WHERE id=? AND user_id=?')
        .get(botId, userId) as { id: string } | undefined;
      if (!ownedBot) continue;
      const currentIds = getBotMcpServerIds(ownedBot.id);
      if (!currentIds.includes(server.id)) {
        setBotMcpServerIds(userId, ownedBot.id, [...currentIds, server.id]);
      }
    }
  }

  return { server, created, testResult };
}

/**
 * 1-click External Business-Development CRM MCP Preset (Stage 2 Optional Bridge).
 * - `relaticle` (#1): Self-hosted or cloud Relaticle Streamable HTTP MCP (irrevocable AGPLv3 §7 MCP exception).
 * - `twenty` (#2): Twenty CRM MCP (strictly for non-privileged `standard_cloud` marketing/BD leads).
 * Hard server-side containment (`enforceCrmMcpGuard`) blocks privileged, R. 30.1, Crown disclosure,
 * publication-ban, and By-Law 7.1 KYC payloads from leaving Chief of Staff.
 */
export async function installExternalCrmPreset(
  userId: string,
  opts: {
    preset: 'relaticle' | 'twenty';
    url: string;
    authMode?: 'none' | 'bearer' | 'api_key' | 'header';
    authHeaderName?: string;
    secret?: string;
    timeoutMs?: number;
    botIds?: string[];
  },
): Promise<{
  server: ExtendedMcpServerSummary;
  created: boolean;
  testResult: { ok: boolean; latencyMs: number; toolCount: number; error?: string };
}> {
  const url = opts.url.trim();
  if (!url) throw new Error('External CRM MCP URL is required.');
  const isRelaticle = opts.preset === 'relaticle';
  const slug = isRelaticle ? RELATICLE_BD_PRESET_SLUG : TWENTY_BD_PRESET_SLUG;
  const name = isRelaticle
    ? 'Relaticle BD CRM (Pre-Retention Only)'
    : 'Twenty BD CRM (Standard Cloud Only)';
  const readOnlyTools = isRelaticle ? [...RELATICLE_READ_ONLY_TOOLS] : [...TWENTY_READ_ONLY_TOOLS];
  const timeoutMs = clampMcpTimeoutMs(opts.timeoutMs ?? 25_000);
  const authMode = opts.authMode ?? (opts.secret?.trim() ? 'bearer' : 'none');

  const existing = getMcpServerRow(userId, slug);
  let server: ExtendedMcpServerSummary;
  let created = false;
  let testResult: { ok: boolean; latencyMs: number; toolCount: number; error?: string };

  if (existing) {
    const updated = await updateMcpServer(userId, existing.id, {
      name,
      transport: 'http',
      url,
      authMode,
      ...(opts.authHeaderName ? { authHeaderName: opts.authHeaderName } : {}),
      ...(opts.secret !== undefined ? { secret: opts.secret } : {}),
      timeoutMs,
      readOnlyTools,
      status: 'active',
    });
    if (!updated) throw new Error(`Failed to update ${name}.`);
    const refreshed = await refreshMcpServerTools(userId, existing.id);
    server = toMcpServerSummary(db.prepare('SELECT * FROM mcp_servers WHERE id=?').get(existing.id) as McpServerRow);
    testResult = {
      ok: refreshed.ok,
      latencyMs: refreshed.latencyMs,
      toolCount: refreshed.tools.length,
      ...(refreshed.error ? { error: refreshed.error } : {}),
    };
  } else {
    const t0 = Date.now();
    server = await createMcpServer(userId, {
      name,
      slug,
      transport: 'http',
      url,
      authMode,
      ...(opts.authHeaderName ? { authHeaderName: opts.authHeaderName } : {}),
      ...(opts.secret ? { secret: opts.secret } : {}),
      timeoutMs,
      readOnlyTools,
    });
    created = true;
    testResult = {
      ok: !server.lastError && server.toolCount > 0,
      latencyMs: Date.now() - t0,
      toolCount: server.toolCount,
      ...(server.lastError ? { error: server.lastError } : {}),
    };
  }

  if (Array.isArray(opts.botIds) && opts.botIds.length > 0) {
    for (const botId of opts.botIds) {
      const ownedBot = db
        .prepare('SELECT id FROM bots WHERE id=? AND user_id=?')
        .get(botId, userId) as { id: string } | undefined;
      if (!ownedBot) continue;
      const currentIds = getBotMcpServerIds(ownedBot.id);
      if (!currentIds.includes(server.id)) {
        setBotMcpServerIds(userId, ownedBot.id, [...currentIds, server.id]);
      }
    }
  }

  return { server, created, testResult };
}

export function getBotMcpServerIds(botId: string): string[] {
  return (
    db
      .prepare('SELECT server_id FROM bot_mcp_servers WHERE bot_id=? ORDER BY created_at ASC')
      .all(botId) as { server_id: string }[]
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
  ctx?: { matterId?: string | null; runId?: string | null },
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
  const wall = enforceGraphitiMatterWall({
    server,
    toolName: match.name,
    args: args ?? {},
    matterId: ctx?.matterId ?? null,
    userId,
    botId,
    runId: ctx?.runId ?? null,
  });
  if (!wall.ok) {
    return {
      output: wall.error,
      summary: `${server.name}: blocked by matter ethical wall`,
      ok: false,
    };
  }
  const crmWall = enforceCrmMcpGuard({
    server,
    toolName: match.name,
    args: wall.args,
    matterId: ctx?.matterId ?? null,
    userId,
    botId,
    runId: ctx?.runId ?? null,
  });
  if (!crmWall.ok) {
    return {
      output: crmWall.error,
      summary: `${server.name}: blocked by legal CRM ethical wall`,
      ok: false,
    };
  }
  try {
    const res = await callRemoteMcpTool(server, match.name, crmWall.args);
    return {
      output: res.output,
      summary: res.ok ? `${server.name}: ${match.name}` : `${server.name}: failed`,
      ok: res.ok,
    };
  } catch (err: any) {
    if (err instanceof RemoteDraftToolBlockedError) {
      return {
        output: err.message,
        summary: `${server.name}: blocked by privilege safeguard`,
        ok: false,
      };
    }
    throw err;
  }
}
