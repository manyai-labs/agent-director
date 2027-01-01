import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { db, now } from '../db.js';
import { env, isLoopbackUrl } from '../env.js';
import { newId } from '../lib/ids.js';
import { getRuntimeSettingOverride, isInstanceOwner } from '../runtime-settings.js';
import {
  decryptSecret,
  encryptSecret,
  maskSecret,
  ssrfSafeFetch,
  validateExternalUrl,
  vaultAad,
  withRefreshLock,
} from '../lib/vault.js';
import type { ModelOption, ResolvedModelRoute } from '../runtime/types.js';

/**
 * Unified Provider Registry covering:
 * - Anthropic (API key + local Claude Pro/Max CLI subscription)
 * - OpenAI (API key + local ChatGPT Plus/Pro CLI subscription)
 * - Venice AI (API key + live /models + venice_parameters)
 * - MiniMax (API key + MiniMax OAuth on /anthropic/v1)
 * - xAI, Google Gemini, OpenRouter, DeepSeek, Custom OpenAI/Anthropic-compatible endpoints
 */

export type ProviderId =
  | 'anthropic'
  | 'openai'
  | 'venice'
  | 'minimax'
  | 'xai'
  | 'gemini'
  | 'openrouter'
  | 'deepseek'
  | 'custom';

export type AuthMode = 'api_key' | 'oauth' | 'cli_sub';
export type AuthPreference = 'subscription_first' | 'api_key_only' | 'subscription_only';

export interface ProviderCatalogEntry {
  id: ProviderId;
  name: string;
  description: string;
  wireProtocol: 'anthropic' | 'openai-compatible';
  defaultBaseUrl: string;
  authModes: AuthMode[];
  supportsLiveModels: boolean;
  cliTool?: 'claude' | 'codex';
  curatedModels: {
    id: string;
    label: string;
    contextWindow: number;
    pricingInputPerM?: number;
    pricingOutputPerM?: number;
  }[];
}

export const PROVIDER_CATALOG: ProviderCatalogEntry[] = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    description: 'Claude API keys or owner local Claude Pro/Max CLI subscription.',
    wireProtocol: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    authModes: ['api_key', 'cli_sub'],
    supportsLiveModels: true,
    cliTool: 'claude',
    curatedModels: [
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', contextWindow: 200_000, pricingInputPerM: 3, pricingOutputPerM: 15 },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', contextWindow: 200_000, pricingInputPerM: 15, pricingOutputPerM: 75 },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', contextWindow: 200_000, pricingInputPerM: 0.8, pricingOutputPerM: 4 },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    description: 'OpenAI API keys or owner local ChatGPT Plus/Pro Codex CLI subscription.',
    wireProtocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.openai.com/v1',
    authModes: ['api_key', 'cli_sub'],
    supportsLiveModels: true,
    cliTool: 'codex',
    curatedModels: [
      { id: 'gpt-5.4', label: 'GPT-5.4', contextWindow: 400_000, pricingInputPerM: 2.5, pricingOutputPerM: 10 },
      { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', contextWindow: 400_000, pricingInputPerM: 0.4, pricingOutputPerM: 1.6 },
      { id: 'o3', label: 'o3', contextWindow: 200_000, pricingInputPerM: 2, pricingOutputPerM: 8 },
      { id: 'gpt-4.1', label: 'GPT-4.1', contextWindow: 1_000_000, pricingInputPerM: 2, pricingOutputPerM: 8 },
    ],
  },
  {
    id: 'venice',
    name: 'Venice AI',
    description: 'Private zero-data-retention (ZDR) OpenAI-compatible inference with live model catalog & web search.',
    wireProtocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.venice.ai/api/v1',
    authModes: ['api_key'],
    supportsLiveModels: true,
    curatedModels: [
      { id: 'deepseek-v4-1-flash-1214-unrestricted', label: 'DeepSeek V4.1 Flash 1214 Unrestricted (Latest · Private ZDR)', contextWindow: 1_000_000, pricingInputPerM: 0.075, pricingOutputPerM: 0.3 },
      { id: 'deepseek-v4-1-flash-uncensored', label: 'DeepSeek V4.1 Flash Unrestricted (Private ZDR)', contextWindow: 1_000_000, pricingInputPerM: 0.165, pricingOutputPerM: 0.66 },
      { id: 'e2ee-deepseek-v4-1-flash-1017-abliterated', label: 'DeepSeek V4.1 Flash 1017 Abliterated (E2EE ZDR)', contextWindow: 1_000_000, pricingInputPerM: 0.1875, pricingOutputPerM: 0.75 },
      { id: 'deepseek-v4-pro-0813', label: 'DeepSeek V4 Pro 0813 (Private ZDR)', contextWindow: 1_000_000, pricingInputPerM: 1.65, pricingOutputPerM: 4.95 },
      { id: 'deepseek-v4-1-flash-1214', label: 'DeepSeek V4.1 Flash 1214', contextWindow: 1_000_000, pricingInputPerM: 0.15, pricingOutputPerM: 0.6 },
      { id: 'venice-uncensored-1-2', label: 'Venice Unrestricted 1.2', contextWindow: 128_000, pricingInputPerM: 0.1, pricingOutputPerM: 0.45 },
    ],
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    description: 'MiniMax M2.5/M2.7 via Anthropic Messages endpoint (/anthropic/v1) — API key or OAuth.',
    wireProtocol: 'anthropic',
    defaultBaseUrl: 'https://api.minimax.io/anthropic/v1',
    authModes: ['api_key', 'oauth'],
    supportsLiveModels: false,
    curatedModels: [
      { id: 'MiniMax-M2.5', label: 'MiniMax M2.5', contextWindow: 200_000, pricingInputPerM: 0.3, pricingOutputPerM: 1.2 },
      { id: 'MiniMax-M2.5-highspeed', label: 'MiniMax M2.5 Highspeed', contextWindow: 200_000, pricingInputPerM: 0.5, pricingOutputPerM: 2 },
      { id: 'MiniMax-M2.1', label: 'MiniMax M2.1', contextWindow: 200_000, pricingInputPerM: 0.25, pricingOutputPerM: 1 },
    ],
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    description: 'Grok models via OpenAI-compatible API; also enables X search and Realtime Voice.',
    wireProtocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.x.ai/v1',
    authModes: ['api_key'],
    supportsLiveModels: true,
    curatedModels: [
      { id: 'grok-4.7', label: 'Grok 4.7', contextWindow: 256_000, pricingInputPerM: 3, pricingOutputPerM: 15 },
      { id: 'grok-4-fast-reasoning', label: 'Grok 4 Fast Reasoning', contextWindow: 2_000_000, pricingInputPerM: 0.2, pricingOutputPerM: 0.5 },
      { id: 'grok-3-mini', label: 'Grok 3 Mini', contextWindow: 131_072, pricingInputPerM: 0.3, pricingOutputPerM: 0.5 },
    ],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    description: 'Gemini 2.5 Pro & Flash via Google OpenAI-compatible endpoint.',
    wireProtocol: 'openai-compatible',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    authModes: ['api_key'],
    supportsLiveModels: true,
    curatedModels: [
      { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', contextWindow: 1_000_000, pricingInputPerM: 1.25, pricingOutputPerM: 10 },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', contextWindow: 1_000_000, pricingInputPerM: 0.15, pricingOutputPerM: 0.6 },
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    description: '300+ models behind one API key with live catalog discovery.',
    wireProtocol: 'openai-compatible',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    authModes: ['api_key'],
    supportsLiveModels: true,
    curatedModels: [
      { id: 'anthropic/claude-sonnet-4.6', label: 'Claude Sonnet 4.6 (OR)', contextWindow: 200_000 },
      { id: 'openai/gpt-5.4', label: 'GPT-5.4 (OR)', contextWindow: 400_000 },
      { id: 'deepseek/deepseek-chat-v3', label: 'DeepSeek V3 (OR)', contextWindow: 128_000 },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    description: 'High-value reasoning & Quarantined Reader triage models.',
    wireProtocol: 'openai-compatible',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    authModes: ['api_key'],
    supportsLiveModels: true,
    curatedModels: [
      { id: 'deepseek-chat', label: 'DeepSeek Chat (V3)', contextWindow: 128_000, pricingInputPerM: 0.27, pricingOutputPerM: 1.1 },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner (R1)', contextWindow: 128_000, pricingInputPerM: 0.55, pricingOutputPerM: 2.19 },
    ],
  },
  {
    id: 'custom',
    name: 'Custom / Local',
    description: 'Any OpenAI-compatible or Anthropic-compatible endpoint (Ollama, vLLM, LiteLLM, private gateway).',
    wireProtocol: 'openai-compatible',
    defaultBaseUrl: '',
    authModes: ['api_key'],
    supportsLiveModels: true,
    curatedModels: [],
  },
];

export const PROVIDER_MAP = new Map<string, ProviderCatalogEntry>(PROVIDER_CATALOG.map((p) => [p.id, p]));

function allowLocalModels(): boolean {
  const dbOverride = getRuntimeSettingOverride('allowLocalModelUrls');
  if (dbOverride !== undefined) return dbOverride;
  return process.env.ALLOW_LOCAL_MODEL_URLS !== undefined
    ? process.env.ALLOW_LOCAL_MODEL_URLS === '1'
    : env.allowLocalModelUrls;
}

export interface SanitizedCredential {
  id: string;
  providerId: string;
  authMode: AuthMode;
  label: string;
  baseUrl: string | null;
  keyHint: string | null;
  status: string;
  expiresAt: number | null;
  lastCheckedAt: number | null;
  zdrVerified: boolean;
  disablePromptCache: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CliSubscriptionStatus {
  enabled: boolean;
  claude: { installed: boolean; authenticated: boolean; detail: string; loginCommand: string };
  codex: { installed: boolean; authenticated: boolean; detail: string; loginCommand: string };
}

/** True only for the owner account in single-owner local mode. */
export function isSubscriptionOwner(user: { id: string; email: string } | null | undefined): boolean {
  if (!user || !env.subscriptionCliEnabled || !env.localOnly) return false;
  if (!env.ownerEmail) return true;
  return user.email.trim().toLowerCase() === env.ownerEmail;
}

// ---------- local CLI status probe (never spawns with app secrets) ----------

const CLI_CACHE_TTL_MS = 15_000;
let cliCache: { at: number; status: CliSubscriptionStatus } | null = null;

function runProbe(bin: string, args: string[], timeoutMs = 3500): Promise<{ ok: boolean; missing: boolean; output: string }> {
  return new Promise((resolve) => {
    const cleanEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? '',
      TERM: 'dumb',
      ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}),
      ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}),
    };
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 256 * 1024, env: cleanEnv }, (err, stdout, stderr) => {
      const output = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
      if (err) {
        const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
        resolve({ ok: false, missing, output: output || err.message });
        return;
      }
      resolve({ ok: true, missing: false, output });
    });
  });
}

export async function checkCliSubscriptions(opts: { fresh?: boolean } = {}): Promise<CliSubscriptionStatus> {
  if (!env.subscriptionCliEnabled || !env.localOnly) {
    return {
      enabled: false,
      claude: { installed: false, authenticated: false, detail: 'Disabled outside local single-owner mode', loginCommand: 'claude auth login' },
      codex: { installed: false, authenticated: false, detail: 'Disabled outside local single-owner mode', loginCommand: 'codex login' },
    };
  }
  if (!opts.fresh && cliCache && Date.now() - cliCache.at < CLI_CACHE_TTL_MS) return cliCache.status;

  const [claudeProbe, codexProbe] = await Promise.all([
    runProbe(env.claudeBin, ['auth', 'status']),
    runProbe(env.codexBin, ['login', 'status']),
  ]);

  const claudeAuthed = claudeProbe.ok && !/not logged in|unauthenticated|loggedIn":\s*false/i.test(claudeProbe.output);
  const codexAuthed = codexProbe.ok && /logged in|authenticated|chatgpt/i.test(codexProbe.output) && !/not logged in/i.test(codexProbe.output);

  const status: CliSubscriptionStatus = {
    enabled: true,
    claude: {
      installed: !claudeProbe.missing,
      authenticated: claudeAuthed,
      detail: claudeProbe.missing
        ? 'Claude CLI not found in PATH'
        : claudeAuthed
          ? 'Connected via local Claude CLI'
          : 'Not signed in — run `claude auth login` in your terminal',
      loginCommand: 'claude auth login',
    },
    codex: {
      installed: !codexProbe.missing,
      authenticated: codexAuthed,
      detail: codexProbe.missing
        ? 'Codex CLI not found in PATH'
        : codexAuthed
          ? 'Connected via local Codex CLI'
          : 'Not signed in — run `codex login` in your terminal',
      loginCommand: 'codex login',
    },
  };
  cliCache = { at: Date.now(), status };
  return status;
}

// ---------- encrypted credential CRUD ----------

function sanitizeRow(row: any): SanitizedCredential {
  let keyHint: string | null = null;
  if (row.secret_enc && row.iv && row.tag) {
    try {
      const plain = decryptSecret(
        { keyId: row.key_id || 'v1', iv: Buffer.from(row.iv), tag: Buffer.from(row.tag), ciphertext: Buffer.from(row.secret_enc) },
        vaultAad(row.user_id, row.provider_id, row.key_id || 'v1'),
      );
      keyHint = maskSecret(plain);
    } catch {
      keyHint = '••• (key error)';
    }
  }
  return {
    id: row.id,
    providerId: row.provider_id,
    authMode: row.auth_mode as AuthMode,
    label: row.label ?? '',
    baseUrl: row.base_url ?? null,
    keyHint,
    status: row.status ?? 'active',
    expiresAt: row.expires_at ?? null,
    lastCheckedAt: row.last_checked_at ?? null,
    zdrVerified: Boolean(row.zdr_verified),
    disablePromptCache: Boolean(row.disable_prompt_cache),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listCredentials(userId: string): SanitizedCredential[] {
  const rows = db.prepare('SELECT * FROM provider_credentials WHERE user_id=? ORDER BY updated_at DESC').all(userId) as any[];
  return rows.map(sanitizeRow);
}

export function getRawCredentialRow(userId: string, id: string): any | null {
  return (db.prepare('SELECT * FROM provider_credentials WHERE id=? AND user_id=?').get(id, userId) as any) ?? null;
}

export function decryptCredentialSecret(row: any): { secret: string | null; refreshToken: string | null } {
  const keyId = row.key_id || 'v1';
  const aad = vaultAad(row.user_id, row.provider_id, keyId);
  let secret: string | null = null;
  let refreshToken: string | null = null;
  if (row.secret_enc && row.iv && row.tag) {
    secret = decryptSecret({ keyId, iv: Buffer.from(row.iv), tag: Buffer.from(row.tag), ciphertext: Buffer.from(row.secret_enc) }, aad);
  }
  if (row.refresh_token_enc && row.refresh_iv && row.refresh_tag) {
    refreshToken = decryptSecret(
      { keyId, iv: Buffer.from(row.refresh_iv), tag: Buffer.from(row.refresh_tag), ciphertext: Buffer.from(row.refresh_token_enc) },
      aad,
    );
  }
  return { secret, refreshToken };
}

export async function createCredential(
  userId: string,
  input: {
    providerId: string;
    authMode: AuthMode;
    label?: string;
    baseUrl?: string | null;
    secret?: string;
    refreshToken?: string;
    expiresAt?: number | null;
    scopes?: string | null;
    zdrVerified?: boolean;
    disablePromptCache?: boolean;
  },
): Promise<SanitizedCredential> {
  const providerId = input.providerId.trim().toLowerCase();
  if (!PROVIDER_MAP.has(providerId)) throw new Error(`Unknown provider "${providerId}"`);
  const baseUrl = input.baseUrl?.trim() ? input.baseUrl.trim().replace(/\/+$/, '') : null;
  if (baseUrl) await validateExternalUrl(baseUrl, { allowLocal: allowLocalModels() });
  else if (providerId === 'custom') throw new Error('Custom provider requires a base URL');

  const id = newId('crd');
  const keyId = 'v1';
  const aad = vaultAad(userId, providerId, keyId);
  const enc = input.secret ? encryptSecret(input.secret.trim(), aad, keyId) : null;
  const refEnc = input.refreshToken ? encryptSecret(input.refreshToken.trim(), aad, keyId) : null;
  const ts = now();

  db.prepare(
    `INSERT INTO provider_credentials
      (id,user_id,provider_id,auth_mode,label,base_url,key_id,secret_enc,iv,tag,refresh_token_enc,refresh_iv,refresh_tag,expires_at,scopes,status,zdr_verified,disable_prompt_cache,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?)`,
  ).run(
    id,
    userId,
    providerId,
    input.authMode,
    (input.label ?? PROVIDER_MAP.get(providerId)?.name ?? providerId).slice(0, 80),
    baseUrl,
    keyId,
    enc?.ciphertext ?? null,
    enc?.iv ?? null,
    enc?.tag ?? null,
    refEnc?.ciphertext ?? null,
    refEnc?.iv ?? null,
    refEnc?.tag ?? null,
    input.expiresAt ?? null,
    input.scopes ?? null,
    input.zdrVerified ? 1 : 0,
    input.disablePromptCache ? 1 : 0,
    ts,
    ts,
  );

  invalidateModelsCache(userId, providerId);
  return sanitizeRow(getRawCredentialRow(userId, id));
}

export async function updateCredential(
  userId: string,
  id: string,
  patch: {
    label?: string;
    baseUrl?: string | null;
    secret?: string;
    status?: string;
    zdrVerified?: boolean;
    disablePromptCache?: boolean;
  },
): Promise<SanitizedCredential | null> {
  const cur = getRawCredentialRow(userId, id);
  if (!cur) return null;
  const nextBase = patch.baseUrl !== undefined ? (patch.baseUrl?.trim() ? patch.baseUrl.trim().replace(/\/+$/, '') : null) : cur.base_url;
  if (nextBase) await validateExternalUrl(nextBase, { allowLocal: allowLocalModels() });

  const keyId = cur.key_id || 'v1';
  const aad = vaultAad(userId, cur.provider_id, keyId);
  const enc = patch.secret !== undefined && patch.secret.trim() ? encryptSecret(patch.secret.trim(), aad, keyId) : null;
  const nextZdr = patch.zdrVerified !== undefined ? (patch.zdrVerified ? 1 : 0) : (cur.zdr_verified ? 1 : 0);
  const nextDisableCache =
    patch.disablePromptCache !== undefined ? (patch.disablePromptCache ? 1 : 0) : (cur.disable_prompt_cache ? 1 : 0);
  db.prepare(
    `UPDATE provider_credentials
     SET label=?, base_url=?, secret_enc=COALESCE(?, secret_enc), iv=COALESCE(?, iv), tag=COALESCE(?, tag),
         status=COALESCE(?, status), zdr_verified=?, disable_prompt_cache=?, updated_at=?
     WHERE id=? AND user_id=?`,
  ).run(
    patch.label !== undefined ? patch.label.slice(0, 80) : cur.label,
    nextBase,
    enc?.ciphertext ?? null,
    enc?.iv ?? null,
    enc?.tag ?? null,
    patch.status ?? null,
    nextZdr,
    nextDisableCache,
    now(),
    id,
    userId,
  );
  invalidateModelsCache(userId, cur.provider_id, id);
  return sanitizeRow(getRawCredentialRow(userId, id));
}

export function deleteCredential(userId: string, id: string): boolean {
  const cur = getRawCredentialRow(userId, id);
  const deleted = db.prepare('DELETE FROM provider_credentials WHERE id=? AND user_id=?').run(id, userId).changes > 0;
  if (deleted) invalidateModelsCache(userId, cur?.provider_id, id);
  return deleted;
}

// ---------- MiniMax OAuth Device User-Code Flow (documented client) ----------

const MINIMAX_OAUTH_CLIENT_ID = process.env.MINIMAX_OAUTH_CLIENT_ID ?? '78257093-7e40-4613-99e0-527b14b39113';
const MINIMAX_OAUTH_BASE = (process.env.MINIMAX_OAUTH_BASE ?? 'https://api.minimax.io').replace(/\/+$/, '');

interface PendingMinimaxOAuth {
  userId: string;
  codeVerifier: string;
  state: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
}
const pendingMinimax = new Map<string, PendingMinimaxOAuth>();

export async function startMinimaxOAuth(userId: string): Promise<{
  sessionId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
}> {
  const nowMs = Date.now();
  for (const [k, s] of pendingMinimax) {
    if (s.expiresAt < nowMs) pendingMinimax.delete(k);
  }
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('base64url');

  const body = new URLSearchParams({
    response_type: 'code',
    client_id: MINIMAX_OAUTH_CLIENT_ID,
    scope: 'group_id profile model.completion',
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state,
  });

  const res = await ssrfSafeFetch(
    `${MINIMAX_OAUTH_BASE}/oauth/code`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(15_000),
    },
    { allowLocal: allowLocalModels() },
  );
  if (!res.ok) throw new Error(`MiniMax OAuth start failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  const userCode = String(data.user_code ?? '');
  const verificationUri = String(data.verification_uri ?? '');
  if (!userCode || !verificationUri) throw new Error('MiniMax OAuth response missing user_code or verification_uri');

  const sessionId = newId('mmx');
  const expiresIn = Number(data.expired_in ?? data.expires_in ?? 600);
  pendingMinimax.set(sessionId, {
    userId,
    codeVerifier,
    state,
    userCode,
    verificationUri,
    expiresAt: Date.now() + expiresIn * 1000,
  });
  return { sessionId, userCode, verificationUri, expiresIn };
}

export async function pollMinimaxOAuth(userId: string, sessionId: string): Promise<{
  status: 'pending' | 'connected' | 'expired' | 'error';
  credential?: SanitizedCredential;
  error?: string;
}> {
  const sess = pendingMinimax.get(sessionId);
  if (!sess || sess.userId !== userId) return { status: 'expired', error: 'OAuth session not found' };
  if (Date.now() > sess.expiresAt) {
    pendingMinimax.delete(sessionId);
    return { status: 'expired', error: 'Authorization code expired' };
  }

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:user_code',
    client_id: MINIMAX_OAUTH_CLIENT_ID,
    user_code: sess.userCode,
    code_verifier: sess.codeVerifier,
  });

  const res = await ssrfSafeFetch(
    `${MINIMAX_OAUTH_BASE}/oauth/token`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(15_000),
    },
    { allowLocal: allowLocalModels() },
  );
  const data: any = await res.json().catch(() => ({}));
  if (data.status === 'pending' || res.status === 202) return { status: 'pending' };
  if (data.status === 'error' || !res.ok || !data.access_token) {
    if (/pending|slow_down/i.test(String(data.error ?? data.base_resp?.status_msg ?? ''))) return { status: 'pending' };
    return { status: 'error', error: String(data.error_description ?? data.error ?? data.base_resp?.status_msg ?? `HTTP ${res.status}`) };
  }

  pendingMinimax.delete(sessionId);
  const expiresAt = normalizeOAuthExpiresAt(data.expired_in, data.expires_in);
  const existing = db
    .prepare("SELECT id FROM provider_credentials WHERE user_id=? AND provider_id='minimax' AND auth_mode='oauth'")
    .get(userId) as any;
  if (existing) db.prepare('DELETE FROM provider_credentials WHERE id=?').run(existing.id);

  const cred = await createCredential(userId, {
    providerId: 'minimax',
    authMode: 'oauth',
    label: 'MiniMax OAuth',
    baseUrl: 'https://api.minimax.io/anthropic/v1',
    secret: String(data.access_token),
    refreshToken: data.refresh_token ? String(data.refresh_token) : undefined,
    expiresAt,
    scopes: 'group_id profile model.completion',
  });
  return { status: 'connected', credential: cred };
}

/** Single-flight OAuth token refresh for credentials nearing expiration. */
export async function refreshOAuthCredentialIfNeeded(row: any, refresher?: (refreshToken: string) => Promise<{ accessToken: string; refreshToken?: string; expiresAt?: number }>): Promise<string> {
  const { secret, refreshToken } = decryptCredentialSecret(row);
  if (!secret) throw new Error(`Credential ${row.id} has no stored token`);
  const expiringSoon = row.expires_at && row.expires_at < Date.now() + 120_000;
  if (!expiringSoon || !refreshToken) return secret;

  return withRefreshLock(row.id, async () => {
    // Re-read inside lock in case another caller already refreshed it.
    const latest = db.prepare('SELECT * FROM provider_credentials WHERE id=?').get(row.id) as any;
    if (latest && (!latest.expires_at || latest.expires_at >= Date.now() + 120_000)) {
      return decryptCredentialSecret(latest).secret ?? secret;
    }

    const doRefresh = refresher ?? (async (rt: string) => {
      const res = await ssrfSafeFetch(
        `${MINIMAX_OAUTH_BASE}/oauth/token`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({ grant_type: 'refresh_token', client_id: MINIMAX_OAUTH_CLIENT_ID, refresh_token: rt }),
          signal: AbortSignal.timeout(15_000),
        },
        { allowLocal: allowLocalModels() },
      );
      if (!res.ok) throw new Error(`OAuth refresh failed (${res.status})`);
      const d: any = await res.json();
      if (!d.access_token) throw new Error('OAuth refresh returned no access_token');
      return {
        accessToken: String(d.access_token),
        refreshToken: d.refresh_token ? String(d.refresh_token) : rt,
        expiresAt: normalizeOAuthExpiresAt(d.expired_in, d.expires_in) ?? undefined,
      };
    });

    const fresh = await doRefresh(refreshToken);
    const keyId = row.key_id || 'v1';
    const aad = vaultAad(row.user_id, row.provider_id, keyId);
    const enc = encryptSecret(fresh.accessToken, aad, keyId);
    const refEnc = fresh.refreshToken ? encryptSecret(fresh.refreshToken, aad, keyId) : null;
    db.prepare(
      `UPDATE provider_credentials
       SET secret_enc=?, iv=?, tag=?, refresh_token_enc=COALESCE(?, refresh_token_enc), refresh_iv=COALESCE(?, refresh_iv), refresh_tag=COALESCE(?, refresh_tag), expires_at=COALESCE(?, expires_at), updated_at=?
       WHERE id=?`,
    ).run(enc.ciphertext, enc.iv, enc.tag, refEnc?.ciphertext ?? null, refEnc?.iv ?? null, refEnc?.tag ?? null, fresh.expiresAt ?? null, now(), row.id);
    return fresh.accessToken;
  });
}

// ---------- live model discovery & credential testing ----------

function normalizeOAuthExpiresAt(expiredIn: unknown, expiresIn: unknown): number | null {
  if (expiredIn !== undefined && expiredIn !== null && Number.isFinite(Number(expiredIn)) && Number(expiredIn) > 0) {
    const v = Number(expiredIn);
    if (v >= 1e12) return Math.round(v); // epoch ms
    if (v >= 1e9) return Math.round(v * 1000); // epoch seconds
    return now() + Math.round(v * 1000); // relative seconds
  }
  if (expiresIn !== undefined && expiresIn !== null && Number.isFinite(Number(expiresIn)) && Number(expiresIn) > 0) {
    return now() + Math.round(Number(expiresIn) * 1000);
  }
  return null;
}

const modelsCache = new Map<string, { at: number; models: ModelOption[] }>();
const MODELS_TTL_MS = 10 * 60_000;

function invalidateModelsCache(userId: string, providerId?: string, credId?: string) {
  const prefixes: string[] = [];
  if (providerId) prefixes.push(`${userId}:${providerId}:`);
  if (credId) prefixes.push(`${userId}:${credId}:`);
  const nowMs = Date.now();
  for (const [k, entry] of modelsCache.entries()) {
    if (
      nowMs - entry.at >= MODELS_TTL_MS ||
      (providerId && k === `${userId}:${providerId}`) ||
      (credId && k === `${userId}:${credId}`) ||
      prefixes.some((p) => k.startsWith(p))
    ) {
      modelsCache.delete(k);
    }
  }
}

export function curatedModelsFor(providerId: string): ModelOption[] {
  const entry = PROVIDER_MAP.get(providerId);
  if (!entry) return [];
  return entry.curatedModels.map((m) => ({
    id: m.id,
    label: m.label,
    providerId,
    contextWindow: m.contextWindow,
    pricingInputPerM: m.pricingInputPerM,
    pricingOutputPerM: m.pricingOutputPerM,
  }));
}

export function lookupModelMeta(providerId: string, modelId: string): { contextWindow: number; pricingInputPerM?: number; pricingOutputPerM?: number } {
  const entry = PROVIDER_MAP.get(providerId);
  const hit = entry?.curatedModels.find((m) => m.id === modelId);
  if (hit) return { contextWindow: hit.contextWindow, pricingInputPerM: hit.pricingInputPerM, pricingOutputPerM: hit.pricingOutputPerM };
  if (/deepseek-v4/i.test(modelId)) return { contextWindow: 1_000_000, pricingInputPerM: 0.15, pricingOutputPerM: 0.6 };
  if (/claude/i.test(modelId)) return { contextWindow: 200_000, pricingInputPerM: 3, pricingOutputPerM: 15 };
  if (/gemini/i.test(modelId)) return { contextWindow: 1_000_000, pricingInputPerM: 0.5, pricingOutputPerM: 2 };
  if (/minimax/i.test(modelId)) return { contextWindow: 200_000, pricingInputPerM: 0.3, pricingOutputPerM: 1.2 };
  if (/gpt-5|gpt-4/i.test(modelId)) return { contextWindow: 200_000, pricingInputPerM: 2, pricingOutputPerM: 8 };
  return { contextWindow: 128_000 };
}

export async function discoverModels(userId: string, credIdOrProvider: string): Promise<ModelOption[]> {
  const byId = getRawCredentialRow(userId, credIdOrProvider);
  const providerId = byId ? String(byId.provider_id) : credIdOrProvider.toLowerCase();
  const entry = PROVIDER_MAP.get(providerId);
  if (!entry) return [];
  const curated = curatedModelsFor(providerId);
  if (!entry.supportsLiveModels) return curated;

  const row = byId ?? (db.prepare("SELECT * FROM provider_credentials WHERE user_id=? AND provider_id=? AND status='active' ORDER BY updated_at DESC LIMIT 1").get(userId, providerId) as any);
  const baseUrl = (row?.base_url || entry.defaultBaseUrl || '').replace(/\/+$/, '');
  const secret = row
    ? (row.auth_mode === 'oauth' ? await refreshOAuthCredentialIfNeeded(row).catch(() => null) : decryptCredentialSecret(row).secret)
    : (canUseEnvProviderKeys(userId) ? envKeyForProvider(providerId) : null);
  if (!baseUrl || (!secret && providerId !== 'custom')) return curated;

  const cacheKey = `${userId}:${providerId}:${baseUrl}`;
  const cached = modelsCache.get(cacheKey);
  if (cached && Date.now() - cached.at < MODELS_TTL_MS) return cached.models;

  try {
    const isAnthropic =
      entry.wireProtocol === 'anthropic' ||
      (providerId === 'custom' && /anthropic/i.test(`${row?.label ?? ''} ${baseUrl}`));
    const headers: Record<string, string> = { accept: 'application/json' };
    if (isAnthropic) {
      if (secret) headers['x-api-key'] = secret;
      headers['anthropic-version'] = '2023-06-01';
    } else if (secret) {
      headers.authorization = `Bearer ${secret}`;
    }
    const res = await ssrfSafeFetch(
      `${baseUrl}/models`,
      { headers, signal: AbortSignal.timeout(10_000) },
      { allowLocal: allowLocalModels() },
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return curated;
    }
    const json: any = await res.json();
    const list: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
    const seen = new Set(curated.map((m) => m.id));
    const discovered: ModelOption[] = [...curated];
    for (const item of list.slice(0, 120)) {
      const id = String(item?.id ?? item?.name ?? '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const ctx = Number(item?.context_length ?? item?.model_spec?.availableContextTokens ?? item?.context_window ?? 0) || undefined;
      const rawIn =
        item?.model_spec?.pricing?.input?.usd ??
        (item?.pricing?.prompt !== undefined ? Number(item.pricing.prompt) * 1_000_000 : undefined);
      const rawOut =
        item?.model_spec?.pricing?.output?.usd ??
        (item?.pricing?.completion !== undefined ? Number(item.pricing.completion) * 1_000_000 : undefined);
      const pricingInputPerM =
        typeof rawIn === 'number' && Number.isFinite(rawIn) && rawIn >= 0 ? Math.round(rawIn * 10000) / 10000 : undefined;
      const pricingOutputPerM =
        typeof rawOut === 'number' && Number.isFinite(rawOut) && rawOut >= 0 ? Math.round(rawOut * 10000) / 10000 : undefined;
      discovered.push({
        id,
        label: String(item?.display_name ?? item?.name ?? id),
        providerId,
        contextWindow: ctx,
        ...(pricingInputPerM !== undefined ? { pricingInputPerM } : {}),
        ...(pricingOutputPerM !== undefined ? { pricingOutputPerM } : {}),
      });
    }
    modelsCache.set(cacheKey, { at: Date.now(), models: discovered });
    return discovered;
  } catch {
    return curated;
  }
}

export async function testCredential(userId: string, credId: string): Promise<{ ok: boolean; latencyMs: number; modelsCount?: number; error?: string }> {
  const row = getRawCredentialRow(userId, credId);
  if (!row) throw new Error('Credential not found');
  const entry = PROVIDER_MAP.get(row.provider_id);
  if (!entry) throw new Error('Unknown provider');

  const t0 = Date.now();
  const baseUrl = (row.base_url || entry.defaultBaseUrl || '').replace(/\/+$/, '');
  if (!baseUrl) return { ok: false, latencyMs: 0, error: 'Missing base URL' };

  try {
    const token = row.auth_mode === 'oauth' ? await refreshOAuthCredentialIfNeeded(row) : decryptCredentialSecret(row).secret;
    const headers: Record<string, string> = { accept: 'application/json' };
    let url = `${baseUrl}/models`;
    let method: 'GET' | 'POST' = 'GET';
    let body: string | undefined;

    const isAnthropic =
      row.provider_id === 'minimax' ||
      entry.wireProtocol === 'anthropic' ||
      (row.provider_id === 'custom' && /anthropic/i.test(`${row.label ?? ''} ${baseUrl}`));

    if (isAnthropic) {
      headers['anthropic-version'] = '2023-06-01';
      if (row.auth_mode === 'oauth' && token) headers.authorization = `Bearer ${token}`;
      else if (token) headers['x-api-key'] = token;

      if (row.provider_id === 'minimax') {
        // MiniMax /anthropic/v1 validates via a tiny /messages request (no /models endpoint)
        url = `${baseUrl}/messages`;
        method = 'POST';
        headers['content-type'] = 'application/json';
        body = JSON.stringify({ model: 'MiniMax-M2.5', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] });
      }
    } else if (token) {
      headers.authorization = `Bearer ${token}`;
    }

    const res = await ssrfSafeFetch(
      url,
      { method, headers, body, signal: AbortSignal.timeout(12_000) },
      { allowLocal: allowLocalModels() },
    );
    const latencyMs = Date.now() - t0;
    if (!res.ok) {
      const msg = (await res.text().catch(() => '')).slice(0, 220);
      db.prepare("UPDATE provider_credentials SET status='error', last_checked_at=?, updated_at=? WHERE id=?").run(now(), now(), row.id);
      return { ok: false, latencyMs, error: `HTTP ${res.status}: ${msg || res.statusText}` };
    }
    const data: any = await res.json().catch(() => ({}));
    const count = Array.isArray(data?.data) ? data.data.length : undefined;
    db.prepare("UPDATE provider_credentials SET status='active', last_checked_at=?, updated_at=? WHERE id=?").run(now(), now(), row.id);
    return { ok: true, latencyMs, modelsCount: count };
  } catch (e: any) {
    const latencyMs = Date.now() - t0;
    db.prepare("UPDATE provider_credentials SET status='error', last_checked_at=?, updated_at=? WHERE id=?").run(now(), now(), row.id);
    return { ok: false, latencyMs, error: String(e?.message ?? e).slice(0, 220) };
  }
}

// ---------- model route resolution (subscription-first + API-key fallback) ----------

function envKeyForProvider(providerId: string): string | null {
  switch (providerId) {
    case 'xai': return env.xaiKey || null;
    case 'anthropic': return process.env.ANTHROPIC_API_KEY?.trim() || null;
    case 'openai': return process.env.OPENAI_API_KEY?.trim() || null;
    case 'venice': return process.env.VENICE_API_KEY?.trim() || null;
    case 'minimax': return process.env.MINIMAX_API_KEY?.trim() || null;
    case 'gemini': return process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_API_KEY?.trim() || null;
    case 'openrouter': return process.env.OPENROUTER_API_KEY?.trim() || null;
    case 'deepseek': return process.env.DEEPSEEK_API_KEY?.trim() || null;
    default: return null;
  }
}

export function getEnvProviderKeys(): string[] {
  return PROVIDER_CATALOG.map((p) => p.id).filter((id) => id !== 'custom' && Boolean(envKeyForProvider(id)));
}

/** Only instance owners may consume instance-level `.env` provider API keys unless explicitly shared. */
export function canUseEnvProviderKeys(userId?: string | null): boolean {
  if (process.env.SHARE_ENV_PROVIDER_KEYS === '1') return true;
  if (!userId) return false;
  const user = db.prepare('SELECT email FROM users WHERE id=?').get(userId) as { email?: string | null } | undefined;
  return isInstanceOwner(user);
}

/** Resolve an active provider API key / OAuth token from the encrypted vault, falling back to owner-only env vars. */
export async function resolveProviderSecret(userId: string, providerId: string): Promise<string | null> {
  const pid = providerId.trim().toLowerCase();
  const row = db
    .prepare("SELECT * FROM provider_credentials WHERE user_id=? AND provider_id=? AND auth_mode IN ('api_key','oauth') AND status<>'disabled' ORDER BY updated_at DESC LIMIT 1")
    .get(userId, pid) as any;
  if (row) {
    try {
      const secret = row.auth_mode === 'oauth' ? await refreshOAuthCredentialIfNeeded(row) : decryptCredentialSecret(row).secret;
      if (secret && secret.trim()) return secret.trim();
    } catch { /* fall back to env key if owner */ }
  }
  return canUseEnvProviderKeys(userId) ? envKeyForProvider(pid) : null;
}

async function buildApiRoute(
  userId: string,
  providerId: string,
  requestedModel?: string | null,
  effort?: string | null,
): Promise<Omit<ResolvedModelRoute, 'fallback'> | null> {
  const entry = PROVIDER_MAP.get(providerId);
  if (!entry) return null;

  const row = db
    .prepare("SELECT * FROM provider_credentials WHERE user_id=? AND provider_id=? AND auth_mode IN ('api_key','oauth') AND status<>'disabled' ORDER BY updated_at DESC LIMIT 1")
    .get(userId, providerId) as any;

  let apiKey: string | undefined;
  let bearerToken: string | undefined;
  let baseUrl = entry.defaultBaseUrl;

  if (row) {
    if (row.base_url) baseUrl = row.base_url;
    if (row.auth_mode === 'oauth') bearerToken = await refreshOAuthCredentialIfNeeded(row);
    else apiKey = decryptCredentialSecret(row).secret ?? undefined;
  } else if (canUseEnvProviderKeys(userId)) {
    apiKey = envKeyForProvider(providerId) ?? undefined;
  }

  if (!apiKey && !bearerToken && providerId !== 'custom') return null;
  if (providerId === 'custom' && !row?.base_url) return null;

  const modelId = requestedModel?.trim() || entry.curatedModels[0]?.id || 'default';
  const meta = lookupModelMeta(providerId, modelId);

  // Detect custom Anthropic-compatible endpoints (by path or label)
  const wireProtocol: 'anthropic' | 'openai-compatible' =
    providerId === 'custom' && /anthropic/i.test(`${row?.label ?? ''} ${baseUrl}`)
      ? 'anthropic'
      : entry.wireProtocol;

  const veniceExtraBody =
    providerId === 'venice'
      ? {
          venice_parameters: {
            include_venice_system_prompt: false,
            enable_web_search: 'off',
            enable_web_scraping: false,
          },
          ...(/^deepseek-v4/i.test(modelId)
            ? {
                reasoning_effort:
                  effort === 'xhigh' ? 'max' : effort === 'high' ? 'high' : 'none',
              }
            : {}),
        }
      : undefined;

  return {
    runtimeId: 'direct-api',
    providerId,
    modelId,
    wireProtocol,
    baseUrl,
    apiKey,
    bearerToken,
    extraBody: veniceExtraBody,
    contextWindow: meta.contextWindow,
  };
}

function buildCliRoute(providerId: 'anthropic' | 'openai', requestedModel?: string | null): Omit<ResolvedModelRoute, 'fallback'> {
  const modelId = requestedModel?.trim() || 'default';
  const meta = lookupModelMeta(providerId, modelId);
  return {
    runtimeId: providerId === 'anthropic' ? 'claude-sub' : 'codex-sub',
    providerId,
    modelId,
    wireProtocol: 'cli',
    contextWindow: meta.contextWindow,
  };
}

export interface BotRoutingConfig {
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  auth_preference?: string | null;
  fallback_provider_id?: string | null;
  fallback_model_id?: string | null;
}

/**
 * Resolve primary + automatic fallback route for a bot turn.
 * Honors `auth_preference`:
 * - `subscription_first`: uses owner's connected local CLI (`claude`/`codex`) when available, falling back to same-provider API key or configured `fallback_provider_id`.
 * - `api_key_only`: uses encrypted API key / OAuth only.
 * - `subscription_only`: requires owner's local CLI subscription (never falls back to paid API key).
 */
export async function resolveModelRoute(
  user: { id: string; email: string },
  bot: BotRoutingConfig,
): Promise<ResolvedModelRoute | null> {
  const pref = (bot.auth_preference ?? 'subscription_first') as AuthPreference;
  const ownerCanUseCli = isSubscriptionOwner(user);
  const cli = ownerCanUseCli ? await checkCliSubscriptions() : null;

  // Pick provider: explicit bot.provider, else first active credential, else connected CLI, else env key
  let providerId = (bot.provider ?? '').trim().toLowerCase();
  if (!providerId || !PROVIDER_MAP.has(providerId)) {
    if (pref !== 'api_key_only' && cli?.claude.authenticated) providerId = 'anthropic';
    else if (pref !== 'api_key_only' && cli?.codex.authenticated) providerId = 'openai';
    else {
      const anyCred = db
        .prepare("SELECT provider_id FROM provider_credentials WHERE user_id=? AND status='active' ORDER BY updated_at DESC LIMIT 1")
        .get(user.id) as any;
      if (anyCred?.provider_id) providerId = anyCred.provider_id;
      else if (canUseEnvProviderKeys(user.id)) {
        for (const candidate of ['anthropic', 'openai', 'venice', 'minimax', 'xai', 'openrouter', 'deepseek', 'gemini'] as ProviderId[]) {
          if (envKeyForProvider(candidate)) { providerId = candidate; break; }
        }
      }
    }
  }
  if (!providerId) return null;

  const canUseSubForProvider =
    ownerCanUseCli &&
    ((providerId === 'anthropic' && Boolean(cli?.claude.authenticated)) ||
      (providerId === 'openai' && Boolean(cli?.codex.authenticated)));

  const fallbackProvider = (bot.fallback_provider_id ?? '').trim().toLowerCase();
  const explicitFallback = fallbackProvider
    ? await buildApiRoute(user.id, fallbackProvider, bot.fallback_model_id, bot.effort).catch(() => null)
    : null;

  if (pref === 'subscription_only') {
    if (!canUseSubForProvider) return null;
    return buildCliRoute(providerId as 'anthropic' | 'openai', bot.model);
  }

  if (pref === 'subscription_first' && canUseSubForProvider) {
    const primary = buildCliRoute(providerId as 'anthropic' | 'openai', bot.model);
    const sameProviderApi = await buildApiRoute(user.id, providerId, bot.model, bot.effort).catch(() => null);
    const fallback = explicitFallback ?? sameProviderApi ?? undefined;
    return { ...primary, ...(fallback ? { fallback } : {}) };
  }

  const primaryApi = await buildApiRoute(user.id, providerId, bot.model, bot.effort);
  if (primaryApi) {
    return { ...primaryApi, ...(explicitFallback ? { fallback: explicitFallback } : {}) };
  }

  if (explicitFallback) return explicitFallback;
  return null;
}

/**
 * Resolve a privacy-tier-compliant fallback route when a bot's default route (e.g., consumer CLI
 * `codex-sub` / `claude-sub` on Chief of Staff) is blocked by an active legal matter's privacy tier.
 * - `zero_retention_cloud`: prefers active `zdr_verified = 1` Venice AI (`deepseek-v4-1-flash-1214-unrestricted`),
 *   then any other active `zdr_verified = 1` API credential, then loopback local Ollama (`custom`).
 * - `strict_local`: selects an active loopback local (`127.0.0.1` / `localhost`) credential only.
 */
export async function resolvePrivacyCompliantRoute(
  userId: string,
  privacyTier: 'strict_local' | 'zero_retention_cloud' | 'standard_cloud',
  effort?: string | null,
): Promise<ResolvedModelRoute | null> {
  const rows = db
    .prepare(
      "SELECT * FROM provider_credentials WHERE user_id=? AND auth_mode IN ('api_key','oauth') AND status<>'disabled' ORDER BY updated_at DESC",
    )
    .all(userId) as any[];

  const isLoopbackCred = (r: any) =>
    r.provider_id === 'custom' && typeof r.base_url === 'string' && isLoopbackUrl(r.base_url);

  if (privacyTier === 'strict_local') {
    const localCred = rows.find(isLoopbackCred);
    if (!localCred) return null;
    const localRoute = await buildApiRoute(userId, 'custom', 'qwen2.5:7b-crowdlens-legal-16k', effort).catch(() => null);
    return localRoute ? { ...localRoute } : null;
  }

  if (privacyTier === 'zero_retention_cloud') {
    // 1. Prefer verified Venice Private ZDR (`deepseek-v4-1-flash-1214-unrestricted`)
    const veniceZdr = rows.find((r) => r.provider_id === 'venice' && Number(r.zdr_verified ?? 0) === 1);
    const localCred = rows.find(isLoopbackCred);
    const localFallback = localCred
      ? await buildApiRoute(userId, 'custom', 'qwen2.5:7b-crowdlens-legal-16k', effort).catch(() => null)
      : null;

    if (veniceZdr) {
      const primary = await buildApiRoute(userId, 'venice', 'deepseek-v4-1-flash-1214-unrestricted', effort).catch(
        () => null,
      );
      if (primary) {
        return { ...primary, ...(localFallback ? { fallback: localFallback } : {}) };
      }
    }

    // 2. Any other active zdr_verified = 1 API credential
    const otherZdr = rows.find((r) => !isLoopbackCred(r) && Number(r.zdr_verified ?? 0) === 1);
    if (otherZdr) {
      const primary = await buildApiRoute(userId, String(otherZdr.provider_id), null, effort).catch(() => null);
      if (primary) {
        return { ...primary, ...(localFallback ? { fallback: localFallback } : {}) };
      }
    }

    // 3. Fall back to loopback local model if available
    if (localFallback) return { ...localFallback };
  }

  return null;
}
