import type { AuthCapabilities, Bot, ComputerState, LiveState, Routine, Row, SearchHit, Toolkit, User } from '@shared/types';
import { invalidateVoiceOptionsCache } from '../voice/api';
import { ApiError, apiJson as req } from './http';

export { ApiError };

export interface AppsResponse {
  apps: Toolkit[];
  connected: string[];
  connectedApps?: Toolkit[];
  categories: string[];
  total: number;
  configured?: boolean;
}

export interface RowsResponse {
  generation: number;
  rev: number;
  reset: boolean;
  rows: Row[];
}

export interface RoomMember { id: string; name: string; label: string; avatarShape: string; avatarColor: string }

export interface ProviderCatalogEntry {
  id: string;
  name: string;
  description: string;
  wireProtocol: 'anthropic' | 'openai-compatible';
  defaultBaseUrl: string;
  authModes: ('api_key' | 'oauth' | 'cli_sub')[];
  supportsLiveModels: boolean;
  cliTool?: 'claude' | 'codex';
  curatedModels: { id: string; label: string; contextWindow: number; pricingInputPerM?: number; pricingOutputPerM?: number }[];
}

export interface SanitizedCredential {
  id: string;
  providerId: string;
  authMode: 'api_key' | 'oauth' | 'cli_sub';
  label: string;
  baseUrl: string | null;
  keyHint: string | null;
  status: string;
  expiresAt: number | null;
  lastCheckedAt: number | null;
  zdrVerified?: boolean;
  disablePromptCache?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CliSubscriptionStatus {
  enabled: boolean;
  claude: { installed: boolean; authenticated: boolean; detail: string; loginCommand: string };
  codex: { installed: boolean; authenticated: boolean; detail: string; loginCommand: string };
}

export interface UsageLimits {
  maxStepsPerRun: number;
  maxUsdPerRun: number;
  maxUsdPerDay: number;
}

export interface CheckinConfig {
  enabled: boolean;
  times: string[];
  timezone: string;
  configured?: boolean;
}

export interface ModelOption {
  id: string;
  label: string;
  providerId: string;
  contextWindow?: number;
  pricingInputPerM?: number;
  pricingOutputPerM?: number;
}

export interface AttentionPayload {
  approvals: { id: string; botId: string; botName: string; rowSeq: number; tool: string; tools: string[]; category: string; fullArgsJson: string | null; createdAt: number }[];
  indeterminateRuns: { id: string; botId: string; botName: string; error: string | null; startedAt: number }[];
  tasks: { id: string; botId: string; title: string; state: 'working' | 'needs_input' | 'done'; note: string; updatedAt: number }[];
  memoryInbox: {
    available: boolean;
    dashboardUrl: string | null;
    beliefs: any[];
    contradictions: any[];
    skillDrafts: any[];
    morningDigest: any | null;
    counts: { total: number; beliefs: number; contradictions: number; skillDrafts: number };
  };
}

export interface BotRunRecord {
  id: string;
  botId: string;
  routineRunId: string | null;
  triggerKind: string;
  runtimeId: string;
  status: string;
  taintLevel: number;
  servedProvider: string | null;
  servedModel: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  costEstimated: boolean;
  steps: number;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
  stepLog: { id: string; seq: number; tool_name: string; dispatch_state: string; result_summary: string | null; taint_level: number; duration_ms: number | null }[];
}

export interface RoutineRunRecord {
  id: string;
  routineId: string;
  routineName: string;
  runId: string | null;
  status: string;
  summary: string | null;
  dmNotified: boolean;
  startedAt: number;
  finishedAt: number | null;
}

export interface ProvidersResponse {
  catalog: ProviderCatalogEntry[];
  credentials: SanitizedCredential[];
  cliStatus: CliSubscriptionStatus | null;
  subscriptionCliAllowed: boolean;
  usageLimits: UsageLimits;
  todayUsd?: number;
  envProviderKeys?: string[];
}

let providersCache: { data: ProvidersResponse; at: number } | null = null;
let providersInflight: Promise<ProvidersResponse> | null = null;
const PROVIDERS_CACHE_TTL_MS = 15_000;

export function invalidateProvidersCache() {
  providersCache = null;
  providersInflight = null;
  invalidateVoiceOptionsCache();
}

export const api = {
  me: () => req<{ user: User | null; devLogin: boolean; subscriptionCliAllowed?: boolean; auth?: AuthCapabilities }>('GET', '/auth/me'),
  devLogin: (email: string, name?: string) => req<{ ok: true }>('POST', '/auth/dev', { email, name }),
  logout: () => req<{ ok: true }>('POST', '/auth/logout'),

  bots: () => req<{ bots: Bot[]; live: LiveState[] }>('GET', '/bots'),
  createBot: (b: Pick<Bot, 'name' | 'avatarShape' | 'avatarColor'>) => req<{ bot: Bot }>('POST', '/bots', b),
  pinBot: (id: string, pinned: boolean) => req<{ bot: Bot }>('PATCH', `/bots/${id}`, { pinned }),
  markRead: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/read`),
  rows: (
    id: string,
    opts: { beforeSeq?: number; afterRev?: number; generation?: number; limit?: number; matterId?: string | null } = {},
  ) => {
    const qs = new URLSearchParams();
    if (opts.beforeSeq !== undefined) qs.set('beforeSeq', String(opts.beforeSeq));
    if (opts.afterRev !== undefined) qs.set('afterRev', String(opts.afterRev));
    if (opts.generation !== undefined) qs.set('generation', String(opts.generation));
    if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
    if (opts.matterId) qs.set('matterId', opts.matterId);
    const q = qs.toString();
    return req<RowsResponse>('GET', `/bots/${id}/rows${q ? `?${q}` : ''}`);
  },
  search: (q: string, botId?: string, limit = 30, matterId?: string | null) => {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    if (botId) qs.set('botId', botId);
    if (matterId) qs.set('matterId', matterId);
    return req<{ hits: SearchHit[] }>('GET', `/search?${qs.toString()}`);
  },
  send: (id: string, text: string, opts?: { matterId?: string | null }) =>
    req<{ row: Row }>('POST', `/bots/${id}/messages`, opts?.matterId ? { text, matterId: opts.matterId } : { text }),
  steer: (id: string, text: string, opts?: { matterId?: string | null }) =>
    req<{ ok: true; steered: boolean; runId?: string }>('POST', `/bots/${id}/steer`, opts?.matterId ? { text, matterId: opts.matterId } : { text }),
  interrupt: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/interrupt`),
  fresh: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/fresh`),
  botRuns: (id: string) => req<{ runs: BotRunRecord[] }>('GET', `/bots/${id}/runs`),
  botRoutineRuns: (id: string) => req<{ routineRuns: RoutineRunRecord[] }>('GET', `/bots/${id}/routine-runs`),
  recoverRun: (runId: string, action: 'verify' | 'retry') =>
    req<{ ok: true; status?: string; runId?: string }>('POST', `/runs/${encodeURIComponent(runId)}/recover`, { action }),
  attention: () => req<AttentionPayload>('GET', '/attention'),

  approve: (
    approvalId: string,
    decision: 'allow' | 'always' | 'deny',
    opts?: { botScoped?: boolean; editedDraft?: { to?: string; subject?: string; text?: string; stripHiddenFields?: boolean } },
  ) => req<{ ok: true }>('POST', `/approvals/${approvalId}`, { decision, ...opts }),

  providers: (force = false) => {
    if (!force && providersCache && Date.now() - providersCache.at < PROVIDERS_CACHE_TTL_MS) {
      return Promise.resolve(providersCache.data);
    }
    if (!force && providersInflight) return providersInflight;
    const p = req<ProvidersResponse>('GET', '/providers')
      .then((data) => {
        providersCache = { data, at: Date.now() };
        return data;
      })
      .finally(() => {
        if (providersInflight === p) providersInflight = null;
      });
    providersInflight = p;
    return p;
  },
  cliStatus: (fresh = false) => req<{ cliStatus: CliSubscriptionStatus }>('GET', `/providers/cli-status${fresh ? '?fresh=1' : ''}`),
  createProvider: (p: {
    providerId: string;
    authMode?: 'api_key' | 'oauth' | 'cli_sub';
    label?: string;
    baseUrl?: string | null;
    secret?: string;
    zdrVerified?: boolean;
    disablePromptCache?: boolean;
  }) =>
    req<{ credential: SanitizedCredential }>('POST', '/providers', p).then((r) => { invalidateProvidersCache(); return r; }),
  updateProvider: (
    id: string,
    p: {
      label?: string;
      baseUrl?: string | null;
      secret?: string;
      status?: 'active' | 'disabled';
      zdrVerified?: boolean;
      disablePromptCache?: boolean;
    },
  ) =>
    req<{ credential: SanitizedCredential }>('PATCH', `/providers/${id}`, p).then((r) => { invalidateProvidersCache(); return r; }),
  deleteProvider: (id: string) =>
    req<{ ok: true }>('DELETE', `/providers/${id}`).then((r) => { invalidateProvidersCache(); return r; }),
  testProvider: (id: string) =>
    req<{ ok: boolean; latencyMs: number; modelsCount?: number; error?: string }>('POST', `/providers/${id}/test`, {}).then((r) => { invalidateProvidersCache(); return r; }),
  providerModels: (idOrProvider: string) => req<{ models: ModelOption[] }>('GET', `/providers/${encodeURIComponent(idOrProvider)}/models`),
  minimaxOAuthStart: () => req<{ sessionId: string; userCode: string; verificationUri: string; expiresIn: number }>('POST', '/providers/minimax-oauth/start', {}),
  minimaxOAuthPoll: (sessionId: string) =>
    req<{ status: 'pending' | 'connected' | 'expired' | 'error'; credential?: SanitizedCredential; error?: string }>('POST', '/providers/minimax-oauth/poll', { sessionId }).then((r) => {
      if (r.status === 'connected') invalidateProvidersCache();
      return r;
    }),
  usageLimits: () => req<{ limits: UsageLimits; todayUsd: number }>('GET', '/providers/usage-limits'),
  updateUsageLimits: (limits: Partial<UsageLimits>) =>
    req<{ limits: UsageLimits }>('PUT', '/providers/usage-limits', limits).then((r) => { invalidateProvidersCache(); return r; }),

  memoryStatus: () =>
    req<{
      provider: 'ali-memory' | 'sqlite';
      aliMemoryEnabled: boolean;
      dashboardUrl: string | null;
      eligible?: boolean;
      configured?: boolean;
      healthy?: boolean;
      circuitOpen?: boolean;
      fallbackReason?: string | null;
    }>('GET', '/memory/status'),
  memoryInbox: (botId?: string) => req<AttentionPayload['memoryInbox']>('GET', `/memory/inbox${botId ? `?botId=${encodeURIComponent(botId)}` : ''}`),
  memoryStudioAction: (
    action: string,
    payload: {
      id?: string;
      project?: string;
      compartment?: string;
      title?: string;
      statement?: string;
      section?: string;
      resolution?: string;
      reason?: string;
      confirmedByUser?: boolean;
      [key: string]: unknown;
    },
  ) =>
    req<{ ok: true; result: unknown }>('POST', '/memory/action', {
      ...payload,
      action,
      confirmedByUser: payload.confirmedByUser ?? true,
    }),
  memoryRatify: (p: { botId: string; command: 'remember' | 'forget' | 'helpful' | 'wrong' | 'outdated'; text?: string; memoryId?: string; rowSeq?: number }) =>
    req<{ ok: boolean; memoryId?: string; error?: string }>('POST', '/memory/ratify', p),
  importHermesMemories: (botId: string) => req<{ imported: number; skipped: number }>('POST', `/memory/bots/${botId}/import-hermes`, {}),
  answer: (id: string, seq: number, answer: string) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/answer`, { answer }),
  dismiss: (id: string, seq: number) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/dismiss`),

  routines: (id: string) => req<{ routines: Routine[] }>('GET', `/bots/${id}/routines`),
  setRoutine: (rid: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${rid}`, { enabled }),

  checkins: () => req<CheckinConfig>('GET', '/checkins'),
  updateCheckins: (p: Partial<CheckinConfig>) => req<CheckinConfig>('PUT', '/checkins', p),
  checkinNow: () => req<{ ok: true }>('POST', '/checkins/now', {}),

  computer: () => req<{ computer: ComputerState }>('GET', '/computer'),
  ensureComputer: (opts?: { botId?: string; tier?: 'browser' | 'desktop' }) =>
    req<{ computer: ComputerState }>('POST', '/computer/ensure', opts ?? {}),
  suspendComputer: () => req<{ computer: ComputerState }>('POST', '/computer/suspend', {}),

  apps: (search = '', category = '') => req<AppsResponse>('GET', `/apps?search=${encodeURIComponent(search)}&category=${encodeURIComponent(category)}`),
  connect: (slug: string, botId?: string, seq?: number) => req<{ redirectUrl: string }>('POST', `/apps/${slug}/connect`, { botId, seq }),
  disconnect: (slug: string) => req<{ ok: true }>('DELETE', `/apps/${slug}`),

  roomMembers: (id: string) => req<{ members: RoomMember[] }>('GET', `/rooms/${id}/members`),
  setRoomMembers: (id: string, botIds: string[]) => req<{ ok: true; members: string[] }>('PUT', `/rooms/${id}/members`, { botIds }),
  createRoom: (name: string, botIds: string[]) => req<{ id: string }>('POST', '/rooms', { name, botIds }),
};

/** Validate an external OAuth redirect URL (only https: and http: schemes are allowed). */
export function validateRedirectUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Invalid OAuth redirect URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Invalid OAuth redirect URL');
  }
  return parsed.toString();
}

/** Open a Composio redirect in a centered popup (or 'about:blank' placeholder synchronously on click). */
export function openPopup(url: string) {
  const safeUrl = url === 'about:blank' ? 'about:blank' : validateRedirectUrl(url);
  const w = 520, h = 680;
  const left = window.screenX + (window.outerWidth - w) / 2;
  const top = window.screenY + (window.outerHeight - h) / 2;
  const features = safeUrl === 'about:blank'
    ? `width=${w},height=${h},left=${left},top=${top}`
    : `width=${w},height=${h},left=${left},top=${top},noopener,noreferrer`;
  const win = window.open(safeUrl, 'bothq-connect', features);
  if (win && safeUrl !== 'about:blank') {
    try { win.opener = null; } catch { /* ignore */ }
  }
  return win;
}

/** Validate redirectUrl, sever opener to prevent reverse tabnabbing, and navigate the popup (or fallback tab). */
export function navigateOAuthPopup(popup: Window | null, redirectUrl: string) {
  let safeUrl: string;
  try {
    safeUrl = validateRedirectUrl(redirectUrl);
  } catch (err) {
    if (popup && !popup.closed) {
      try { popup.close(); } catch { /* ignore */ }
    }
    throw err;
  }
  if (popup && !popup.closed) {
    try { popup.opener = null; } catch { /* ignore */ }
    popup.location.href = safeUrl;
  } else {
    window.open(safeUrl, '_blank', 'noopener,noreferrer');
  }
}

/** The "app connected" note from our OAuth callback page: strictly enforce same-origin postMessage. */
export function isConnectedMessage(e: MessageEvent): boolean {
  if (e.origin !== window.location.origin) return false;
  return (e.data as { type?: string } | null)?.type === 'bothq-connected';
}

/** Subscribe to same-origin BroadcastChannel notifications when an OAuth popup completes with opener=null. */
export function onConnectedChannel(cb: () => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  let ch: BroadcastChannel | null = null;
  try {
    ch = new BroadcastChannel('bothq-connected');
    ch.onmessage = (e) => {
      if ((e.data as { type?: string } | null)?.type === 'bothq-connected' || e.data === 'bothq-connected') {
        cb();
      }
    };
  } catch {
    return () => {};
  }
  return () => {
    try { ch?.close(); } catch { /* ignore */ }
  };
}
