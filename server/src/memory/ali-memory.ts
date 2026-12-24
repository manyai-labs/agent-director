import { env, isLoopbackUrl } from '../env.js';
import { fenceUntrustedMemory } from '../policy/broker.js';
import type { Memory } from '../types.js';
import { sqliteMemory } from './sqlite-fallback.js';
import {
  STUDIO_ACTIONS,
  type MemoryProvider,
  type MemoryRecallHit,
  type RoutedMemoryContext,
  type SessionStartResult,
  type StudioActionType,
  type StudioInboxPayload,
} from './types.js';

/**
 * Ali Memory (`cerebras-memory`) Loopback HTTP Cortex adapter.
 *
 * Security & Caching Invariants:
 * - Single-owner local-first only (never exposed to secondary users).
 * - Two static least-privilege tokens:
 *     - `ALI_MEMORY_RO_TOKEN` (`bothq-runtime:ro`): /api/route, /api/session-start, /api/recall, GET /api/studio/inbox
 *     - `ALI_MEMORY_RW_TOKEN` (`bothq-studio:rw`): POST /api/command writes, POST /api/studio/action (confirmed_by_user=true only)
 * - Always scopes on Ali Memory's universal `project` axis (`bothq:bot:<botId>`) with `project_only: true`
 *   inside `'engineering'` compartment (preserving Ali Memory's 3-compartment firewall verbatim).
 * - Sends allowlisted loopback `Host` header (preventing HTTP 421).
 * - 60s stale-while-revalidate `prefix` cache + 300ms circuit breaker on `/api/route` degrading cleanly to `SqliteMemoryProvider`.
 */

const PREFIX_TTL_MS = 60_000;
const CIRCUIT_COOLDOWN_MS = 30_000;
const DEFAULT_ROUTE_TIMEOUT_MS = 300;
const DEFAULT_STD_TIMEOUT_MS = 3_000;

export interface AliMemoryConfig {
  baseUrl: string;
  roToken: string;
  rwToken: string;
  routeTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function botProjectKey(botId: string): string {
  return `bothq:bot:${botId}`;
}

export function matterProjectKey(matterId: string): string {
  return `bothq:matter:${matterId}`;
}

/**
 * Matter-scoped ethical wall axis for Ali Memory:
 * when a legal `matterId` is active, ALL requests scope exclusively to `bothq:matter:<matterId>`
 * with `project_only: true` so zero cross-matter or global memories ever bleed across matters.
 */
export function projectKeyFor(botId: string, matterId?: string | null): string {
  const cleanMatter = matterId?.trim();
  return cleanMatter ? matterProjectKey(cleanMatter) : botProjectKey(botId);
}

function prefixCacheKey(botId: string, matterId?: string | null): string {
  const cleanMatter = matterId?.trim();
  return cleanMatter ? `${botId}::${cleanMatter}` : botId;
}

export function isAliMemoryEligible(user: { id: string; email: string } | null | undefined): boolean {
  if (!user || !env.aliMemoryUrl || !env.localOnly) return false;
  if (!isLoopbackUrl(env.aliMemoryUrl)) return false;
  if (!env.ownerEmail) return true;
  return user.email.trim().toLowerCase() === env.ownerEmail;
}

function renderPrefixObject(prefixObj: any): string {
  if (!prefixObj) return '';
  if (typeof prefixObj === 'string') return prefixObj.trim();
  const parts: string[] = [];
  const core = prefixObj.core_profile;
  if (typeof core === 'string' && core.trim()) parts.push(core.trim());
  else if (core && typeof core === 'object') {
    const t = core.rendered ?? core.text ?? core.content ?? core.markdown;
    if (typeof t === 'string' && t.trim()) parts.push(t.trim());
  }
  const brief = prefixObj.project_brief;
  if (typeof brief === 'string' && brief.trim()) parts.push(brief.trim());
  else if (brief && typeof brief === 'object') {
    const t = brief.rendered ?? brief.text ?? brief.content ?? brief.markdown;
    if (typeof t === 'string' && t.trim()) parts.push(t.trim());
  }
  return parts.join('\n\n').trim();
}

export class AliMemoryProvider implements MemoryProvider {
  readonly id = 'ali-memory' as const;
  private readonly cfg: AliMemoryConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly routeTimeoutMs: number;
  private readonly prefixCache = new Map<string, { at: number; prefix: string; sha: string | null }>();
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private healthProbeCache: { at: number; ok: boolean } | null = null;

  constructor(cfg?: Partial<AliMemoryConfig>) {
    this.cfg = {
      baseUrl: (cfg?.baseUrl ?? env.aliMemoryUrl).replace(/\/+$/, ''),
      roToken: cfg?.roToken ?? env.aliMemoryRoToken,
      rwToken: cfg?.rwToken ?? env.aliMemoryRwToken,
    };
    this.fetchImpl = cfg?.fetchImpl ?? fetch;
    this.routeTimeoutMs = cfg?.routeTimeoutMs ?? DEFAULT_ROUTE_TIMEOUT_MS;
  }

  isAvailable(): boolean {
    return Boolean(this.cfg.baseUrl && isLoopbackUrl(this.cfg.baseUrl));
  }

  dashboardUrl(): string | null {
    return this.isAvailable() ? `${this.cfg.baseUrl}/dashboard` : null;
  }

  invalidatePrefix(botId?: string, matterId?: string | null) {
    if (botId && matterId?.trim()) {
      this.prefixCache.delete(prefixCacheKey(botId, matterId));
    } else if (botId) {
      this.prefixCache.delete(botId);
      for (const k of [...this.prefixCache.keys()]) {
        if (k.startsWith(`${botId}::`)) this.prefixCache.delete(k);
      }
    } else {
      this.prefixCache.clear();
    }
  }

  isCircuitOpen(): boolean {
    return this.circuitOpen();
  }

  private circuitOpen(): boolean {
    return Date.now() < this.circuitOpenUntil;
  }

  private noteSuccess() {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
    this.healthProbeCache = { at: Date.now(), ok: true };
  }

  private noteFailure(status?: number) {
    this.consecutiveFailures++;
    this.healthProbeCache = { at: Date.now(), ok: false };
    if (status === 503 || this.consecutiveFailures >= 2) {
      this.circuitOpenUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
    }
  }

  async probeHealth(): Promise<boolean> {
    if (!this.isAvailable() || this.circuitOpen()) return false;
    if (this.healthProbeCache && Date.now() - this.healthProbeCache.at < 10_000) {
      return this.healthProbeCache.ok;
    }
    try {
      const r = await this.request('/api/studio/inbox?limit=1', {
        method: 'GET',
        scope: 'ro',
        timeoutMs: 500,
      });
      const ok = r.ok;
      if (ok) this.noteSuccess();
      else this.healthProbeCache = { at: Date.now(), ok: false };
      return ok;
    } catch {
      this.healthProbeCache = { at: Date.now(), ok: false };
      return false;
    }
  }

  private async request(
    path: string,
    opts: { method?: 'GET' | 'POST'; scope: 'ro' | 'rw'; body?: unknown; timeoutMs?: number },
  ): Promise<{ ok: boolean; status: number; data: any }> {
    if (!this.isAvailable()) return { ok: false, status: 503, data: { error: 'unconfigured' } };
    const token = opts.scope === 'rw' ? this.cfg.rwToken : this.cfg.roToken;
    if (opts.scope === 'rw' && !token) {
      throw new Error('ALI_MEMORY_RW_TOKEN is required for human-ratified memory writes.');
    }
    const url = new URL(`${this.cfg.baseUrl}${path}`);
    const headers: Record<string, string> = {
      accept: 'application/json',
      host: url.host,
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const res = await this.fetchImpl(url.toString(), {
      method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_STD_TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  async sessionStart(botId: string, sessionId?: string, matterId?: string | null): Promise<SessionStartResult | null> {
    if (!this.isAvailable() || this.circuitOpen()) return sqliteMemory.sessionStart(botId, matterId);
    try {
      const r = await this.request('/api/session-start', {
        method: 'POST',
        scope: 'ro',
        body: { project: projectKeyFor(botId, matterId), client: 'bothq', ...(sessionId ? { session_id: sessionId } : {}) },
        timeoutMs: 1500,
      });
      if (!r.ok) {
        this.noteFailure(r.status);
        return sqliteMemory.sessionStart(botId, matterId);
      }
      this.noteSuccess();
      const d = r.data ?? {};
      return {
        coreProfile: typeof d.core_profile === 'string' ? d.core_profile : d.core_profile?.rendered ?? null,
        projectBrief: typeof d.project_brief === 'string' ? d.project_brief : d.project_brief?.rendered ?? null,
        handoff: typeof d.handoff === 'string' ? d.handoff : d.handoff?.rendered ?? null,
      };
    } catch {
      this.noteFailure();
      return sqliteMemory.sessionStart(botId, matterId);
    }
  }

  async routeContext(botId: string, query: string, matterId?: string | null): Promise<RoutedMemoryContext> {
    const cacheKey = prefixCacheKey(botId, matterId);
    const cachedPrefix = this.prefixCache.get(cacheKey);
    const prefixFresh = cachedPrefix && Date.now() - cachedPrefix.at < PREFIX_TTL_MS;

    if (!this.isAvailable() || this.circuitOpen()) {
      const fb = await sqliteMemory.routeContext(botId, query, matterId);
      if (cachedPrefix?.prefix) {
        return { ...fb, prefix: cachedPrefix.prefix, cachePrefixSha256: cachedPrefix.sha };
      }
      return fb;
    }

    try {
      const r = await this.request('/api/route', {
        method: 'POST',
        scope: 'ro',
        body: {
          query: query.trim() || 'context',
          project: projectKeyFor(botId, matterId),
          project_only: true,
          include_brief: true,
          max_skills: 3,
          max_memories: 5,
        },
        timeoutMs: this.routeTimeoutMs,
      });
      if (!r.ok) {
        this.noteFailure(r.status);
        const fb = await sqliteMemory.routeContext(botId, query, matterId);
        return cachedPrefix?.prefix ? { ...fb, prefix: cachedPrefix.prefix, cachePrefixSha256: cachedPrefix.sha } : fb;
      }

      this.noteSuccess();
      const d = r.data ?? {};
      const renderedPrefix = renderPrefixObject(d.prefix) || (prefixFresh ? cachedPrefix.prefix : '');
      const sha = typeof d.cache_prefix_sha256 === 'string' ? d.cache_prefix_sha256 : cachedPrefix?.sha ?? null;
      if (renderedPrefix) {
        this.prefixCache.set(cacheKey, { at: Date.now(), prefix: renderedPrefix, sha });
      }

      const dynRaw = typeof d.dynamic?.rendered === 'string' ? d.dynamic.rendered.trim() : '';
      const dynamic = dynRaw ? fenceUntrustedMemory(dynRaw) : '';
      const routedSkills: string[] = Array.isArray(d.dynamic?.skills)
        ? d.dynamic.skills.map((s: any) => String(s?.name ?? s?.slug ?? s?.id ?? '')).filter(Boolean)
        : [];

      return {
        prefix: renderedPrefix,
        cachePrefixSha256: sha,
        dynamic,
        routedSkills,
        usedFallback: false,
        providerId: 'ali-memory',
      };
    } catch {
      this.noteFailure();
      const fb = await sqliteMemory.routeContext(botId, query, matterId);
      return cachedPrefix?.prefix ? { ...fb, prefix: cachedPrefix.prefix, cachePrefixSha256: cachedPrefix.sha } : fb;
    }
  }

  async recall(botId: string, query: string, limit = 6, matterId?: string | null): Promise<MemoryRecallHit[]> {
    if (!this.isAvailable() || this.circuitOpen()) return sqliteMemory.recall(botId, query, limit, matterId);
    try {
      const r = await this.request('/api/recall', {
        method: 'POST',
        scope: 'ro',
        body: { query: query.trim(), project: projectKeyFor(botId, matterId), project_only: true, limit },
        timeoutMs: 2500,
      });
      if (!r.ok) {
        this.noteFailure(r.status);
        return sqliteMemory.recall(botId, query, limit, matterId);
      }
      this.noteSuccess();
      const list: any[] = Array.isArray(r.data?.results) ? r.data.results : [];
      return list.map((item, idx) => ({
        id: String(item.memory_id ?? item.document_id ?? item.id ?? `am_${idx}`),
        text: String(item.snippet ?? item.excerpt ?? item.content ?? item.text ?? ''),
        score: typeof item.score === 'number' ? item.score : undefined,
        source: String(item.source ?? 'ali-memory'),
      }));
    } catch {
      this.noteFailure();
      return sqliteMemory.recall(botId, query, limit, matterId);
    }
  }

  async saveRatified(
    botId: string,
    text: string,
    opts?: { source?: 'chat' | 'learned'; matterId?: string | null },
  ): Promise<{ ok: boolean; memoryId?: string; error?: string }> {
    const clean = text.trim();
    if (!clean) return { ok: false, error: 'Memory text is empty.' };
    if (!this.isAvailable() || !this.cfg.rwToken) {
      return sqliteMemory.saveRatified(botId, clean, opts);
    }
    try {
      const r = await this.request('/api/command', {
        method: 'POST',
        scope: 'rw',
        body: { command: 'remember', text: clean.slice(0, 2000), project: projectKeyFor(botId, opts?.matterId) },
        timeoutMs: 4000,
      });
      this.invalidatePrefix(botId, opts?.matterId);
      if (r.ok && r.data?.ok) {
        const remoteId = String(r.data.document_id ?? r.data.memory_id ?? r.data.id ?? '').trim();
        // Mirror into SQLite using Ali Memory's canonical `doc_<32 hex>` document_id so forget/feedback/delete match 1:1.
        const saved = await sqliteMemory.saveRatified(botId, clean.slice(0, 2000), { ...opts, id: remoteId || undefined });
        return { ok: true, memoryId: remoteId || saved.memoryId };
      }
      // Definitive 4xx rejection from Ali Memory (e.g. validation/policy/project refusal) must surface instead of silently creating a local-only mem_* ID.
      if (r.status >= 400 && r.status < 500) {
        return { ok: false, error: String(r.data?.error ?? r.data?.reason ?? `Ali Memory rejected remember (HTTP ${r.status})`) };
      }
      return sqliteMemory.saveRatified(botId, clean, opts);
    } catch {
      return sqliteMemory.saveRatified(botId, clean, opts);
    }
  }

  async forgetRatified(botId: string, memoryId: string, matterId?: string | null): Promise<{ ok: boolean; error?: string }> {
    if (!this.isAvailable() || !this.cfg.rwToken || !/^doc_[0-9a-f]{32}$/.test(memoryId)) {
      return sqliteMemory.forgetRatified(botId, memoryId, matterId);
    }
    // Delete remotely from Ali Memory FIRST so a remote refusal/error does not silently diverge the local SQLite mirror.
    try {
      const r = await this.request('/api/command', {
        method: 'POST',
        scope: 'rw',
        body: { command: 'forget', id: memoryId, project: projectKeyFor(botId, matterId) },
        timeoutMs: 4000,
      });
      this.invalidatePrefix(botId, matterId);
      if (!r.ok || !r.data?.ok) {
        return { ok: false, error: String(r.data?.error ?? r.data?.reason ?? `Ali Memory forget failed (HTTP ${r.status})`) };
      }
      await sqliteMemory.forgetRatified(botId, memoryId, matterId);
      return { ok: true };
    } catch (e: any) {
      return { ok: false, error: String(e?.message ?? 'Ali Memory forget failed') };
    }
  }

  async feedback(botId: string, memoryId: string, kind: 'helpful' | 'wrong' | 'outdated', matterId?: string | null): Promise<{ ok: boolean; error?: string }> {
    if (!this.isAvailable() || !this.cfg.rwToken) return sqliteMemory.feedback(botId, memoryId, kind);
    if (!/^doc_[0-9a-f]{32}$/.test(memoryId)) {
      return { ok: false, error: 'This legacy local memory is not indexed in Ali Memory (re-save it to submit Ali Memory feedback).' };
    }
    const r = await this.request('/api/command', {
      method: 'POST',
      scope: 'rw',
      body: { command: kind, id: memoryId, project: projectKeyFor(botId, matterId) },
      timeoutMs: 4000,
    });
    this.invalidatePrefix(botId, matterId);
    if (!r.ok || !r.data?.ok) {
      return { ok: false, error: String(r.data?.error ?? r.data?.reason ?? `Ali Memory feedback failed (HTTP ${r.status})`) };
    }
    return { ok: true };
  }

  async listMemories(botId: string, matterId?: string | null): Promise<Memory[]> {
    return sqliteMemory.listMemories(botId, matterId);
  }

  async studioInbox(botId?: string, limit = 25): Promise<StudioInboxPayload> {
    if (!this.isAvailable() || this.circuitOpen()) {
      return {
        available: false,
        dashboardUrl: this.dashboardUrl(),
        beliefs: [],
        contradictions: [],
        skillDrafts: [],
        morningDigest: null,
        counts: { total: 0, beliefs: 0, contradictions: 0, skillDrafts: 0 },
      };
    }
    try {
      const qs = new URLSearchParams({ compartment: 'engineering', limit: String(limit) });
      if (botId) qs.set('project', botProjectKey(botId));
      const r = await this.request(`/api/studio/inbox?${qs.toString()}`, {
        method: 'GET',
        scope: 'ro',
        timeoutMs: 3500,
      });
      if (!r.ok) {
        this.noteFailure(r.status);
        return {
          available: false,
          dashboardUrl: this.dashboardUrl(),
          beliefs: [],
          contradictions: [],
          skillDrafts: [],
          morningDigest: null,
          counts: { total: 0, beliefs: 0, contradictions: 0, skillDrafts: 0 },
        };
      }
      this.noteSuccess();
      const d = r.data ?? {};
      const unifiedItems: any[] = Array.isArray(d.items) ? d.items : [];
      const beliefs = Array.isArray(d.beliefs)
        ? d.beliefs
        : Array.isArray(d.working_beliefs)
          ? d.working_beliefs
          : unifiedItems.filter((it) => it?.item_type === 'working_belief');
      const rawContradictions = Array.isArray(d.contradictions)
        ? d.contradictions
        : unifiedItems.filter((it) => it?.item_type === 'contradiction');
      const contradictions = rawContradictions.map((c: any) => ({
        ...c,
        compartment: typeof c?.compartment === 'string' && c.compartment.trim() ? c.compartment : (d.compartment ?? 'engineering'),
      }));
      const skillDrafts = Array.isArray(d.skill_drafts)
        ? d.skill_drafts
        : Array.isArray(d.drafts)
          ? d.drafts
          : unifiedItems.filter((it) => it?.item_type === 'skill_draft');
      return {
        available: true,
        dashboardUrl: this.dashboardUrl(),
        beliefs,
        contradictions,
        skillDrafts,
        morningDigest: d.morning_digest ?? null,
        counts: {
          total: Number(d.counts?.total ?? beliefs.length + contradictions.length + skillDrafts.length),
          beliefs: beliefs.length,
          contradictions: contradictions.length,
          skillDrafts: skillDrafts.length,
        },
      };
    } catch {
      this.noteFailure();
      return {
        available: false,
        dashboardUrl: this.dashboardUrl(),
        beliefs: [],
        contradictions: [],
        skillDrafts: [],
        morningDigest: null,
        counts: { total: 0, beliefs: 0, contradictions: 0, skillDrafts: 0 },
      };
    }
  }

  async studioAction(action: StudioActionType, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!STUDIO_ACTIONS.includes(action)) throw new Error(`Unsupported Studio action: ${action}`);
    if (!this.isAvailable()) throw new Error('Ali Memory is not configured.');
    const body: Record<string, unknown> = {
      ...payload,
      action,
      confirmed_by_user: true,
    };
    if (action === 'resolve_contradiction') {
      const comp = typeof payload.compartment === 'string' && payload.compartment.trim()
        ? payload.compartment.trim()
        : 'engineering';
      body.compartment = comp;
      if (typeof payload.resolution === 'string' && payload.resolution.trim()) {
        body.resolution = payload.resolution.trim();
      } else if (!body.resolution) {
        body.resolution = 'resolved';
      }
    }
    const r = await this.request('/api/studio/action', {
      method: 'POST',
      scope: 'rw',
      body,
      timeoutMs: 5000,
    });
    this.invalidatePrefix();
    if (!r.ok) {
      throw new Error(`Ali Memory studio action failed (${r.status}): ${JSON.stringify(r.data).slice(0, 200)}`);
    }
    return r.data ?? { ok: true, action };
  }
}

export const aliMemory = new AliMemoryProvider();

export function memoryProviderFor(user: { id: string; email: string } | null | undefined): AliMemoryProvider | typeof sqliteMemory {
  if (isAliMemoryEligible(user) && aliMemory.isAvailable()) return aliMemory;
  return sqliteMemory;
}
