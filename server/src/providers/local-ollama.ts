import { db, now } from '../db.js';
import { env } from '../env.js';
import { newId } from '../lib/ids.js';
import { encryptSecret, isLoopbackIp, vaultAad } from '../lib/vault.js';
import { getRuntimeSettingOverride, isInstanceOwner, updateRuntimeSettings } from '../runtime-settings.js';

/**
 * Strictly-loopback Local Ollama Discovery & Auto-Registration (`strict_local` Legal Tier).
 *
 * Probes loopback Ollama endpoints (`/api/tags`) with a 2-second timeout and idempotently
 * registers a `custom` OpenAI-compatible provider credential pointing to `${ollamaBase}/v1`
 * with `zdr_verified = 1`, `disable_prompt_cache = 1`, and an AuthVault-encrypted `'ollama'`
 * placeholder key. Never probes or registers non-loopback hosts.
 */

export const DEFAULT_OLLAMA_URLS: readonly string[] = [
  'http://127.0.0.1:11434',
  'http://127.0.0.1:11435',
];

export const PREFERRED_LEGAL_OLLAMA_MODEL = 'qwen2.5:7b-crowdlens-legal-16k';
export const LOCAL_OLLAMA_CREDENTIAL_LABEL = 'Local Ollama (Strict Local)';
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;

const EMBED_MODEL_RE = /(?:^|[:/_-])(embed|embedding|bge|mxbai-embed|nomic-embed|snowflake-arctic-embed|all-minilm|e5-)/i;

export interface OllamaEndpointProbe {
  baseUrl: string;
  openAiBaseUrl: string;
  models: string[];
  recommendedModel: string | null;
}

export interface OllamaProbeResult {
  reachable: boolean;
  baseUrl: string | null;
  openAiBaseUrl: string | null;
  models: string[];
  recommendedModel: string | null;
  endpoints: OllamaEndpointProbe[];
}

export interface EnsureLocalOllamaOptions {
  urls?: string[];
  baseUrl?: string;
  label?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  enableLocalModelUrls?: boolean;
}

export interface EnsureLocalOllamaResult {
  ok: boolean;
  created: boolean;
  credentialId: string | null;
  baseUrl: string | null;
  models: string[];
  recommendedModel: string | null;
  error?: string;
}

/** True ONLY for http(s) loopback URLs without embedded credentials. */
export function isStrictLoopbackOllamaUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return false;
  return host === 'localhost' || host.endsWith('.localhost') || isLoopbackIp(host);
}

function normalizeOllamaBaseUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || !isStrictLoopbackOllamaUrl(trimmed)) return null;
  const parsed = new URL(trimmed);
  let pathname = parsed.pathname.replace(/\/+$/, '');
  pathname = pathname.replace(/\/(?:api\/tags|v1)$/i, '');
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

export function pickRecommendedOllamaModel(models: readonly string[]): string | null {
  if (!models.length) return null;
  const exactPreferred = models.find((m) => m === PREFERRED_LEGAL_OLLAMA_MODEL);
  if (exactPreferred) return exactPreferred;
  const ciPreferred = models.find((m) => m.toLowerCase() === PREFERRED_LEGAL_OLLAMA_MODEL.toLowerCase());
  if (ciPreferred) return ciPreferred;
  const firstChatModel = models.find((m) => !EMBED_MODEL_RE.test(m));
  return firstChatModel ?? null;
}

async function probeSingleEndpoint(
  baseUrl: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<OllamaEndpointProbe | null> {
  try {
    const res = await fetchFn(`${baseUrl}/api/tags`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const payload = (await res.json()) as { models?: Array<{ name?: unknown; model?: unknown }> };
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.models)) {
      return null;
    }
    const seen = new Set<string>();
    const models: string[] = [];
    for (const item of payload.models) {
      const name = String(item?.name ?? item?.model ?? '').trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        models.push(name);
      }
    }
    return {
      baseUrl,
      openAiBaseUrl: `${baseUrl}/v1`,
      models,
      recommendedModel: pickRecommendedOllamaModel(models),
    };
  } catch {
    return null;
  }
}

/**
 * Probe loopback Ollama instances (`/api/tags`) with a 2-second timeout.
 * Non-loopback URLs are rejected unconditionally.
 */
export async function probeLocalOllama(
  urls?: string[],
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<OllamaProbeResult> {
  const rawList = Array.isArray(urls) && urls.length > 0 ? urls : [...DEFAULT_OLLAMA_URLS];
  const seen = new Set<string>();
  const normalizedBases: string[] = [];
  for (const raw of rawList) {
    const norm = normalizeOllamaBaseUrl(String(raw ?? ''));
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      normalizedBases.push(norm);
    }
  }

  if (!normalizedBases.length) {
    return {
      reachable: false,
      baseUrl: null,
      openAiBaseUrl: null,
      models: [],
      recommendedModel: null,
      endpoints: [],
    };
  }

  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.min(10_000, Math.round(opts.timeoutMs))
      : DEFAULT_PROBE_TIMEOUT_MS;
  const fetchFn = opts.fetchImpl ?? fetch;

  const results = await Promise.all(
    normalizedBases.map((base) => probeSingleEndpoint(base, timeoutMs, fetchFn)),
  );
  const endpoints = results.filter((r): r is OllamaEndpointProbe => r !== null);

  if (!endpoints.length) {
    return {
      reachable: false,
      baseUrl: null,
      openAiBaseUrl: null,
      models: [],
      recommendedModel: null,
      endpoints: [],
    };
  }

  const selected =
    endpoints.find((e) => e.recommendedModel?.toLowerCase() === PREFERRED_LEGAL_OLLAMA_MODEL.toLowerCase()) ??
    endpoints.find((e) => Boolean(e.recommendedModel)) ??
    endpoints[0];

  return {
    reachable: true,
    baseUrl: selected.baseUrl,
    openAiBaseUrl: selected.openAiBaseUrl,
    models: selected.models,
    recommendedModel: selected.recommendedModel,
    endpoints,
  };
}

function getProviderCredColumns(): Set<string> {
  try {
    return new Set(
      (db.prepare('PRAGMA table_info(provider_credentials)').all() as { name: string }[]).map((c) => c.name),
    );
  } catch {
    return new Set();
  }
}

/**
 * Idempotently register (or refresh) a `custom` provider credential in `provider_credentials`
 * targeting `${ollamaBase}/v1` with `zdr_verified = 1`, `disable_prompt_cache = 1`,
 * label `'Local Ollama (Strict Local)'`, and an AuthVault-encrypted `'ollama'` placeholder API key.
 */
export async function ensureLocalOllamaProvider(
  userId: string,
  opts: EnsureLocalOllamaOptions = {},
): Promise<EnsureLocalOllamaResult> {
  const probeUrls = opts.baseUrl ? [opts.baseUrl] : opts.urls;
  const probe = await probeLocalOllama(probeUrls, {
    timeoutMs: opts.timeoutMs,
    fetchImpl: opts.fetchImpl,
  });

  if (!probe.reachable || !probe.openAiBaseUrl) {
    return {
      ok: false,
      created: false,
      credentialId: null,
      baseUrl: null,
      models: [],
      recommendedModel: null,
      error: 'No reachable local Ollama endpoint on loopback URLs.',
    };
  }

  const label = (opts.label?.trim() || LOCAL_OLLAMA_CREDENTIAL_LABEL).slice(0, 80);
  const targetBaseUrl = probe.openAiBaseUrl;
  const ts = now();
  const cols = getProviderCredColumns();
  const hasZdrCols = cols.has('zdr_verified') && cols.has('disable_prompt_cache');

  const existing = (
    db
      .prepare(
        `SELECT * FROM provider_credentials
         WHERE user_id=? AND provider_id='custom'
           AND (lower(rtrim(COALESCE(base_url, ''), '/')) = lower(?) OR lower(label) = lower(?))
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(userId, targetBaseUrl, label) as any
  ) ?? null;

  let credentialId: string;
  let created = false;

  if (existing) {
    credentialId = String(existing.id);
    const keyId = existing.key_id || 'v1';
    const needsSecret = !existing.secret_enc || !existing.iv || !existing.tag;
    const enc = needsSecret ? encryptSecret('ollama', vaultAad(userId, 'custom', keyId), keyId) : null;

    if (hasZdrCols) {
      db.prepare(
        `UPDATE provider_credentials
         SET label=?, base_url=?, secret_enc=COALESCE(?, secret_enc), iv=COALESCE(?, iv), tag=COALESCE(?, tag),
             status='active', last_checked_at=?, zdr_verified=1, disable_prompt_cache=1, updated_at=?
         WHERE id=? AND user_id=?`,
      ).run(
        label,
        targetBaseUrl,
        enc?.ciphertext ?? null,
        enc?.iv ?? null,
        enc?.tag ?? null,
        ts,
        ts,
        credentialId,
        userId,
      );
    } else {
      db.prepare(
        `UPDATE provider_credentials
         SET label=?, base_url=?, secret_enc=COALESCE(?, secret_enc), iv=COALESCE(?, iv), tag=COALESCE(?, tag),
             status='active', last_checked_at=?, updated_at=?
         WHERE id=? AND user_id=?`,
      ).run(
        label,
        targetBaseUrl,
        enc?.ciphertext ?? null,
        enc?.iv ?? null,
        enc?.tag ?? null,
        ts,
        ts,
        credentialId,
        userId,
      );
    }
  } else {
    credentialId = newId('crd');
    const keyId = 'v1';
    const enc = encryptSecret('ollama', vaultAad(userId, 'custom', keyId), keyId);
    if (hasZdrCols) {
      db.prepare(
        `INSERT INTO provider_credentials
          (id,user_id,provider_id,auth_mode,label,base_url,key_id,secret_enc,iv,tag,status,last_checked_at,zdr_verified,disable_prompt_cache,created_at,updated_at)
         VALUES (?,?,'custom','api_key',?,?,?,?,?,?,'active',?,1,1,?,?)`,
      ).run(
        credentialId,
        userId,
        label,
        targetBaseUrl,
        keyId,
        enc.ciphertext,
        enc.iv,
        enc.tag,
        ts,
        ts,
        ts,
      );
    } else {
      db.prepare(
        `INSERT INTO provider_credentials
          (id,user_id,provider_id,auth_mode,label,base_url,key_id,secret_enc,iv,tag,status,last_checked_at,created_at,updated_at)
         VALUES (?,?,'custom','api_key',?,?,?,?,?,?,'active',?,?,?)`,
      ).run(
        credentialId,
        userId,
        label,
        targetBaseUrl,
        keyId,
        enc.ciphertext,
        enc.iv,
        enc.tag,
        ts,
        ts,
        ts,
      );
    }
    created = true;
  }

  // In single-owner local mode, enable `allowLocalModelUrls` if the owner has not explicitly overridden it,
  // so `DirectApiRuntime` / `ssrfSafeFetch` permits requests to the newly registered loopback Ollama URL.
  if (opts.enableLocalModelUrls !== false && env.localOnly && !env.allowLocalModelUrls) {
    try {
      const userRow = db.prepare('SELECT email FROM users WHERE id=?').get(userId) as { email?: string | null } | undefined;
      if (isInstanceOwner(userRow) && getRuntimeSettingOverride('allowLocalModelUrls') === undefined) {
        updateRuntimeSettings({ allowLocalModelUrls: true });
      }
    } catch {
      /* ignore when runtime_settings table is absent in minimal unit test DBs */
    }
  }

  return {
    ok: true,
    created,
    credentialId,
    baseUrl: targetBaseUrl,
    models: probe.models,
    recommendedModel: probe.recommendedModel,
  };
}
