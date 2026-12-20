import type { Bot, ComputerState, EngineInfo, LibraryFile, Memory, Routine, Skill, Task, Toolkit, User } from '@shared/types';
import { apiJson as req } from './http';

export interface BotSettingsBundle {
  memories: Memory[];
  skills: Skill[];
  routines: Routine[];
  tasks: Task[];
  memory: {
    provider?: 'ali-memory' | 'sqlite';
    dashboardUrl?: string | null;
    hermesImportAvailable?: boolean;
    usedTokens?: number;
    contextWindow?: number;
    lastConsolidatedAt: number | null;
    historyChars: number;
    compactAtChars: number;
    lastCompaction: { method: string; created_at: number } | null;
  };
}

export interface FilePreviewResponse {
  name: string;
  path: string;
  kind: 'markdown' | 'csv' | 'diff' | 'code' | 'image';
  ext?: string;
  size: number;
  truncated?: boolean;
  content?: string;
  rawUrl: string;
}

export interface BotRoutingInfo {
  provider: string | null;
  model: string | null;
  authPreference: 'subscription_first' | 'api_key_only' | 'subscription_only';
  fallbackProviderId: string | null;
  fallbackModelId: string | null;
  computeTier: 'headless' | 'browser' | 'desktop';
}

export interface LibraryListing { status: 'ok' | 'asleep' | 'error'; path: string; files: LibraryFile[]; error?: string }

export interface SandboxSummary {
  botId: string;
  provider: string;
  tier: 'headless' | 'browser' | 'desktop' | string;
  externalId: string | null;
  status: string;
  lastUsedAt: number;
}

export interface ComputerDetails {
  computer: ComputerState;
  provider?: 'docker' | 'e2b' | 'headless' | 'orgo' | string;
  sandboxes?: SandboxSummary[];
  screens: { botId: string; screenId: string; lastUsedAt: number }[];
  hibernation: { idleMinutes: number; viewers: number; dryRun: boolean };
}

export interface PolicyEntry {
  id: string;
  tool: string;
  toolPattern?: string;
  botId: string | null;
  mode: 'always_allow' | 'blocked' | 'needs_approval' | string;
  v2Mode?: 'allow' | 'ask' | 'block';
  requireMaxTaint: number;
  createdAt?: number;
}

export type BotPatch = Partial<
  Pick<Bot, 'name' | 'label' | 'description' | 'instructions' | 'avatarShape' | 'avatarColor' | 'effort' | 'pinned' | 'voice' | 'voiceSpeed' | 'voiceLanguage'>
>;

export interface CdpRecordedEvent {
  at: number;
  kind: 'click' | 'type' | 'key' | 'navigate' | 'scroll' | 'wait' | 'assert' | 'note';
  url?: string;
  selector?: string;
  label?: string;
  text?: string;
  key?: string;
  x?: number;
  y?: number;
  keyframeB64?: string;
}

export interface CdpRecordingRecord {
  id: string;
  botId: string;
  userId: string;
  runId: string | null;
  title: string;
  status: 'recording' | 'stopped' | 'compiled';
  events: CdpRecordedEvent[];
  narration: string;
  compiledSkillName: string | null;
  compiledSkillMd: string | null;
  spoolPath: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface RuntimeSettings {
  idleSuspendMin: number;
  dvrKeyframesEnabled: boolean;
  retentionDays: number;
  maxActiveContainers: number;
  allowLocalModelUrls: boolean;
  voiceModel: string;
  sttModel: string;
}

export interface RuntimeDiagnostics {
  computeProvider: 'docker' | 'orgo' | 'e2b' | 'headless';
  docker: {
    dockerHost: string;
    rootless: boolean;
    socketPresent: boolean;
    allowRootDockerSocket: boolean;
    ready: boolean;
  };
  e2b: {
    baseUrl: string;
    template: string;
    keyConfigured: boolean;
    keySource: 'vault' | 'env' | 'none';
  };
  composio: {
    keyConfigured: boolean;
    keySource: 'vault' | 'env' | 'none';
  };
  envProviderKeys: string[];
  localOnly: boolean;
  subscriptionCliEnabled: boolean;
  aliMemoryConfigured: boolean;
}

export interface RuntimeSettingsResponse {
  settings: RuntimeSettings;
  overrides: Record<keyof RuntimeSettings, boolean>;
  canEdit: boolean;
  diagnostics: RuntimeDiagnostics;
}

export interface IntegrationsResponse {
  canEdit: boolean;
  integrations: {
    composio: { configured: boolean; source: 'vault' | 'env' | 'none'; keyHint: string | null };
    e2b: { configured: boolean; source: 'vault' | 'env' | 'none'; keyHint: string | null };
  };
}

export interface AuditLogEntry {
  id: string;
  botId: string | null;
  botName: string | null;
  runId: string | null;
  actor: string;
  action: string;
  detail: Record<string, unknown>;
  createdAt: number;
}

export interface AuditLogResponse {
  entries: AuditLogEntry[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface AccountIdentity {
  provider: string;
  subject: string;
  email: string | null;
  createdAt: number;
}

export interface AccountResponse {
  user: User;
  identities: AccountIdentity[];
  sessionsCount: number;
}

export const configApi = {
  settings: (botId: string) => req<BotSettingsBundle>('GET', `/bots/${botId}/settings`),
  updateBot: (botId: string, p: BotPatch) => req<{ bot: Bot }>('PATCH', `/bots/${botId}`, p),
  deleteBot: (botId: string) => req<{ ok: true }>('DELETE', `/bots/${botId}`),
  makePrimary: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/primary`),
  fresh: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/fresh`),

  deleteMemory: (id: string) => req<{ ok: true }>('DELETE', `/memories/${id}`),

  createSkill: (botId: string, s: Pick<Skill, 'name' | 'description' | 'body'>) => req<{ skill: Skill }>('POST', `/bots/${botId}/skills`, s),
  updateSkill: (id: string, s: Partial<Pick<Skill, 'name' | 'description' | 'body'>>) => req<{ skill: Skill }>('PATCH', `/skills/${id}`, s),
  deleteSkill: (id: string) => req<{ ok: true }>('DELETE', `/skills/${id}`),

  createRoutine: (botId: string, body: { name: string; prompt: string; schedule: string; timezone?: string; enabled?: boolean }) =>
    req<{ routine: Routine }>('POST', `/bots/${encodeURIComponent(botId)}/routines`, body),
  updateRoutine: (id: string, patch: { name?: string; prompt?: string; schedule?: string; timezone?: string; enabled?: boolean }) =>
    req<{ routine: Routine }>('PATCH', `/routines/${encodeURIComponent(id)}`, patch),
  setRoutine: (id: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${id}`, { enabled }),
  runRoutine: (id: string) => req<{ ok: true }>('POST', `/routines/${id}/run`),
  deleteRoutine: (id: string) => req<{ ok: true }>('DELETE', `/routines/${id}`),

  tasks: () => req<{ tasks: Task[] }>('GET', '/tasks'),
  botTasks: (botId: string) => req<{ tasks: Task[] }>('GET', `/bots/${botId}/tasks`),

  files: (botId: string, path = '', wake = false) => req<LibraryListing>('GET', `/bots/${botId}/files?path=${encodeURIComponent(path)}${wake ? '&wake=1' : ''}`),
  previewFile: (botId: string, path: string) => req<FilePreviewResponse>('GET', `/bots/${botId}/files/preview?path=${encodeURIComponent(path)}`),
  uploadFile: (botId: string, filename: string, content: string, encoding: 'utf8' | 'base64' = 'utf8') =>
    req<{ ok: true; name: string; size: number }>('POST', `/bots/${botId}/files/upload`, { filename, content, encoding }),
  downloadFile: (botId: string, path: string) => req<{ url: string }>('POST', `/bots/${botId}/files/download`, { path }),

  startSandbox: (botId: string, tier?: 'browser' | 'desktop') => req<{ ok: true; sandbox: { botId: string; tier: string; externalId: string } }>('POST', `/bots/${botId}/sandbox/start`, tier ? { tier } : {}),
  sleepSandbox: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/sandbox/sleep`, {}),

  computerDetails: () => req<ComputerDetails>('GET', '/computer/details'),
  wake: (opts?: { botId?: string; tier?: 'browser' | 'desktop' }) => req<{ computer: ComputerState }>('POST', '/computer/ensure', opts ?? {}),
  suspendComputer: () => req<{ computer: ComputerState }>('POST', '/computer/suspend', {}),
  resetScreen: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/screen/reset`),
  /** Tells the bot the person has stopped driving its screen. */
  handback: (botId: string) => req<{ ok: true }>('POST', `/bots/${botId}/handback`),

  setEngine: (
    botId: string,
    p: {
      provider?: string | null;
      model?: string | null;
      authPreference?: 'subscription_first' | 'api_key_only' | 'subscription_only';
      fallbackProviderId?: string | null;
      fallbackModelId?: string | null;
      computeTier?: 'headless' | 'browser' | 'desktop';
    },
  ) => req<{ engine: EngineInfo; routing?: BotRoutingInfo }>('PATCH', `/bots/${botId}/engine`, p),

  policies: (botId?: string) =>
    req<{ policies: PolicyEntry[] }>('GET', botId ? `/policies?botId=${encodeURIComponent(botId)}` : '/policies'),
  upsertPolicy: (body: {
    tool: string;
    mode: 'allow' | 'ask' | 'block' | 'always_allow' | 'needs_approval' | 'blocked';
    botId?: string | null;
    requireMaxTaint?: number;
  }) => req<{ policy: PolicyEntry }>('PUT', '/policies', body),
  deletePolicy: (idOrTool: string, botId?: string | null) => {
    const qs = botId !== undefined ? `?botId=${encodeURIComponent(botId ?? '')}` : '';
    return req<{ ok: true }>('DELETE', `/policies/${encodeURIComponent(idOrTool)}${qs}`);
  },

  connectedApps: () => req<{ connectedApps?: Toolkit[]; connected: string[]; configured?: boolean }>('GET', '/apps?limit=1'),
  logout: () => req<{ ok: true }>('POST', '/auth/logout'),

  runtimeSettings: () => req<RuntimeSettingsResponse>('GET', '/settings/runtime'),
  updateRuntimeSettings: (p: Partial<RuntimeSettings>) => req<RuntimeSettingsResponse>('PUT', '/settings/runtime', p),
  resetRuntimeSettings: () => req<RuntimeSettingsResponse>('DELETE', '/settings/runtime'),

  integrations: () => req<IntegrationsResponse>('GET', '/settings/integrations'),
  updateIntegrations: (p: { composioApiKey?: string | null; e2bApiKey?: string | null }) =>
    req<IntegrationsResponse>('PUT', '/settings/integrations', p),

  auditLog: (opts: { botId?: string; actor?: string; action?: string; before?: string | number; limit?: number } = {}) => {
    const qs = new URLSearchParams();
    if (opts.botId) qs.set('botId', opts.botId);
    if (opts.actor) qs.set('actor', opts.actor);
    if (opts.action) qs.set('action', opts.action);
    if (opts.before !== undefined) qs.set('before', String(opts.before));
    if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
    const q = qs.toString();
    return req<AuditLogResponse>('GET', `/audit${q ? `?${q}` : ''}`);
  },

  account: () => req<AccountResponse>('GET', '/account'),
  updateProfile: (name: string) => req<{ user: User }>('PATCH', '/account/profile', { name }),
  revokeOtherSessions: () => req<{ ok: true; revoked: number }>('POST', '/account/sessions/revoke-others', {}),

  // ---- Phase 3 Moonshots ----
  runReplay: (runId: string) =>
    req<{
      run: {
        id: string; botId: string; parentRunId: string | null; status: string; taintLevel: number;
        servedProvider: string | null; servedModel: string | null; steps: number; costUsd: number;
        inputTokens: number; outputTokens: number; error: string | null; startedAt: number; finishedAt: number | null;
      };
      steps: {
        id: string; seq: number; callId: string | null; toolName: string; argsJson: string;
        resultSummary: string | null; resultOutput: string | null; dispatchState: string;
        taintLevel: number; durationMs: number | null; createdAt: number;
      }[];
      keyframes: { id: string; stepSeq: number; mime: string; imageB64: string; caption: string | null; createdAt: number }[];
      canFork: boolean;
      childRunIds: string[];
    }>('GET', `/runs/${encodeURIComponent(runId)}/replay`),

  forkRun: (runId: string, body: { fromStepSeq: number; prompt?: string }) =>
    req<{ ok: true; runId: string; botId: string }>('POST', `/runs/${encodeURIComponent(runId)}/fork`, body),

  startRecording: (botId: string, body: { title?: string; runId?: string } = {}) =>
    req<{ ok: true; recording: { id: string; title: string; status: string; events: unknown[] } }>(
      'POST',
      `/bots/${encodeURIComponent(botId)}/recordings/start`,
      body,
    ),

  recordings: (botId: string) =>
    req<{ recordings: CdpRecordingRecord[] }>('GET', `/bots/${encodeURIComponent(botId)}/recordings`),

  recording: (recId: string) =>
    req<{ recording: CdpRecordingRecord }>('GET', `/recordings/${encodeURIComponent(recId)}`),

  deleteRecording: (recId: string) =>
    req<{ ok: true }>('DELETE', `/recordings/${encodeURIComponent(recId)}`),

  compileRecording: (recId: string, body: { skillName?: string; narration?: string; saveToBot?: boolean; exportToSpool?: boolean } = {}) =>
    req<{ ok: true; recording?: CdpRecordingRecord; skillName: string; markdown: string; savedSkillId?: string; spoolPath?: string }>(
      'POST',
      `/recordings/${encodeURIComponent(recId)}/compile`,
      body,
    ),

  standupBrief: () =>
    req<{
      generatedAt: number;
      chiefBotId: string | null;
      chiefBotName: string;
      voiceConfigured: boolean;
      morningDigest: unknown | null;
      pendingApprovals: { id: string; botId: string; botName: string; tool: string; category: string; title: string; createdAt: number }[];
      indeterminateRuns: { id: string; botId: string; botName: string; error: string | null; startedAt: number }[];
      recentRoutines: { id: string; botId: string; botName: string; routineName: string; status: string; summary: string | null; startedAt: number }[];
      needsInputTasks: { id: string; botId: string; botName: string; title: string; note: string }[];
      memoryInbox: { provider: string; pendingBeliefs: number; openContradictions: number; pendingSkillDrafts: number; items: { id: string; kind: string; title: string; summary: string }[] };
      spokenScript: string;
    }>('GET', '/voice/standup-brief'),

  vapidPublicKey: () =>
    req<{ enabled: boolean; publicKey: string | null; subject: string | null; source: 'env' | 'auto' | 'disabled' }>(
      'GET',
      '/notifications/vapid-public-key',
    ),

  notificationChannels: () =>
    req<{
      channels: {
        id: string; kind: 'webpush' | 'slack' | 'telegram' | 'webhook'; label: string;
        targetHint: string; enabled: boolean; lastSentAt: number | null; lastError: string | null; createdAt: number;
      }[];
    }>('GET', '/notifications/channels'),

  createNotificationChannel: (body: { kind: 'webpush' | 'slack' | 'telegram' | 'webhook'; label?: string; target: string }) =>
    req<{ ok: true; channel: { id: string } }>('POST', '/notifications/channels', body),

  toggleNotificationChannel: (id: string, enabled: boolean) =>
    req<{ ok: true }>('PATCH', `/notifications/channels/${encodeURIComponent(id)}`, { enabled }),

  deleteNotificationChannel: (id: string) =>
    req<{ ok: true }>('DELETE', `/notifications/channels/${encodeURIComponent(id)}`),

  testNotificationChannel: (id: string) =>
    req<{ ok: boolean; error?: string }>('POST', `/notifications/channels/${encodeURIComponent(id)}/test`),

  exportBlueprint: (botId: string) =>
    req<{ filename: string; yaml: string }>('GET', `/bots/${encodeURIComponent(botId)}/blueprint.yaml?format=json`),

  importBlueprint: (body: { yaml: string; trustAllowPolicies?: boolean; enableRoutines?: boolean }) =>
    req<{
      ok: true;
      bot: Bot;
      imported: {
        policies: number;
        routines: number;
        skills: number;
        memories: number;
        clampedAllowPolicies: number;
        pausedRoutines?: number;
        enabledRoutines?: number;
      };
    }>(
      'POST',
      '/bots/import-blueprint',
      body,
    ),
};
