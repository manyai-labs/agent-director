// Shared API contract between server and web (web imports these as types only).

export type AvatarShape =
  | 'blob' | 'pebble' | 'bean' | 'egg' | 'squircle' | 'tablet' | 'capsule' | 'cylinder' | 'hex'
  | 'gem' | 'crystal' | 'wedge' | 'shield' | 'dome' | 'arch' | 'cloud' | 'teardrop' | 'leaf'
  | 'square' | 'sparkle' | 'clover' | 'flower' | 'heart' | 'house' | 'star';

export type AvatarColor =
  | 'black' | 'brown' | 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'violet' | 'magenta' | 'gray';

export interface User { id: string; email: string; name: string; avatarUrl: string | null }

export interface Bot {
  id: string;
  name: string;
  label: string;
  description: string;
  instructions: string;
  avatarShape: AvatarShape;
  avatarColor: AvatarColor;
  isPrimary: boolean;
  /** 'room' = group chat (members answer instead of the bot itself). */
  kind?: 'agent' | 'room';
  pinned: boolean;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  /** Voice chat settings: xAI voice id, speed multiplier (0.7–1.5), BCP-47 language or 'auto'. */
  voice: string;
  voiceSpeed: number;
  voiceLanguage: string;
  /** Model id and provider for this bot; null = default configured provider. */
  model: string | null;
  provider: string | null;
  authPreference?: 'subscription_first' | 'api_key_only' | 'subscription_only';
  fallbackProviderId?: string | null;
  fallbackModelId?: string | null;
  computeTier?: 'headless' | 'browser' | 'desktop';
  allowedToolkits?: string[] | null;
  maxDailySpendUsd?: number | null;
  maxMonthlySpendUsd?: number | null;
  egressAllowlist?: string[] | null;
  sourceCatalogSlug?: string | null;
  sourceCatalogVersion?: string | null;
  contextUsedTokens?: number;
  contextWindow?: number;
  generation: number;
  unread: number;
  lastPreview: string | null;
  lastActivityAt: number;
  createdAt: number;
}

/** A transcript row. `seq` orders rows; `updatedSeq` is a per-bot revision counter (rows are rewritten while streaming). */
export interface Row {
  botId: string;
  generation: number;
  seq: number;
  updatedSeq: number;
  kind: RowKind;
  body: RowBody;
  createdAt: number;
  matterId?: string | null;
}

export type RowKind = 'message' | 'tool-call' | 'card' | 'event' | 'notice';

export type RowBody =
  | MessageBody
  | ToolCallBody
  | CardBody
  | EventBody
  | NoticeBody;

export interface CitationAuditBadge {
  raw: string;
  canonical: string;
  status: 'verified_full_text' | 'metadata_only' | 'unverified' | 'caution' | 'overturned';
  canliiUrl?: string | null;
  court?: string | null;
  treatmentStatus?: string;
  note?: string;
}

export interface MessageBody {
  type: 'message';
  role: 'user' | 'assistant';
  text: string;
  streaming?: boolean;
  /** Set when a message came from another bot, a routine or a voice call rather than the user typing. */
  from?: { kind: 'bot' | 'routine' | 'voice'; id: string; name: string };
  citations?: { url: string; title?: string }[];
  citationAudit?: CitationAuditBadge[];
}

export interface ToolCallBody {
  type: 'tool-call';
  callId: string;
  name: string;
  /** Human phrase, e.g. "Clicking on screen". */
  label: string;
  status: 'running' | 'done' | 'error' | 'awaiting-approval' | 'denied';
  args?: unknown;
  summary?: string;
  /** Data URL thumbnail for computer actions. */
  screenshot?: string;
}

export type CardBody =
  | {
      type: 'card';
      card: 'approval';
      approvalId: string;
      title: string;
      detail: string;
      tool: string;
      /** Every tool this card asks about; "Always allow" covers exactly these. Absent on older cards. */
      tools?: string[];
      toolkit?: string;
      toolkitName?: string;
      logo?: string;
      args: unknown;
      fullArgsJson?: string;
      category?: string;
      taintEscalated?: boolean;
      reason?: string;
      diffText?: string;
      status: 'pending' | 'allowed' | 'always' | 'denied' | 'expired';
    }
  | {
      type: 'card';
      card: 'question';
      question: string;
      options: string[];
      status: 'pending' | 'answered' | 'dismissed';
      answer?: string;
    }
  | {
      type: 'card';
      card: 'connect';
      toolkit: string;
      toolkitName: string;
      logo?: string;
      reason: string;
      status: 'pending' | 'connected' | 'skipped';
    }
  | {
      type: 'card';
      card: 'draft';
      channel: 'email' | 'slack' | 'message';
      to: string;
      subject?: string;
      text: string;
      approvalId: string;
      tool?: string;
      fullArgsJson?: string;
      hiddenFields?: Record<string, unknown>;
      taintEscalated?: boolean;
      status: 'pending' | 'sent' | 'discarded';
    }
  | {
      type: 'card';
      card: 'recovery';
      runId: string;
      stepId: string;
      tool: string;
      fullArgsJson?: string;
      message: string;
      status: 'pending' | 'resolved' | 'dismissed';
    }
  | {
      type: 'card';
      card: 'memory';
      botId: string;
      text: string;
      memoryId?: string;
      status: 'pending' | 'saved' | 'dismissed';
    }
  | {
      type: 'card';
      card: 'dry_run';
      routineId?: string | null;
      routineName?: string | null;
      runId?: string | null;
      estimatedCostUsd: number;
      simulatedActions: { tool: string; category: string; summary: string; wouldRequireApproval: boolean }[];
      verdict: 'ready' | 'warnings' | 'failed';
      notes?: string;
      status: 'pending' | 'activated' | 'dismissed';
    }
  | {
      type: 'card';
      card: 'filing_check';
      checkId: string;
      matterId: string;
      artifactPath: string;
      docxPath?: string | null;
      pdfPath?: string | null;
      serviceCopyPath?: string | null;
      jurisdiction: string;
      formCode: string;
      verdict: 'pass' | 'warn' | 'block';
      checks: {
        id: string;
        layer: 1 | 2 | 3;
        category: string;
        severity: 'pass' | 'warn' | 'block';
        ruleRef?: string;
        message: string;
        detail?: string;
      }[];
      citationAudit?: Record<string, unknown>;
      quoteAudit?: Record<string, unknown>;
      piiFindings?: { category: string; count: number; locations: { start: number; end: number }[] }[];
      metadataOnlyWarnings?: string[];
      attestedByUserAt?: number | null;
      status: 'pending' | 'attested' | 'blocked';
    };

export interface EventBody {
  type: 'event';
  event: 'routine-created' | 'routine-updated' | 'routine-run' | 'task-changed' | 'bot-message' | 'conversation-cleared' | 'computer' | 'voice-call';
  text: string;
  ref?: string;
  /** voice-call only: the call record (set on the end-of-call row). */
  call?: VoiceCallRecord;
}

export interface VoiceCallRecord {
  id: string;
  phase: 'started' | 'ended';
  durationMs?: number;
  summary?: string;
  transcript?: { role: 'user' | 'assistant'; text: string }[];
  tasks?: string[];
}

export interface VoiceOption { id: string; name: string; gender?: string }

export interface NoticeBody { type: 'notice'; text: string; tone?: 'info' | 'warn' | 'error' }

export type ActivityKind =
  | 'thinking' | 'working' | 'searching_web' | 'reading_web' | 'browsing_web' | 'on_its_computer'
  | 'running_commands' | 'waiting_on_command' | 'messaging_named' | 'connecting_service'
  | 'waiting_for_you' | 'drafting_file' | 'remembering';

export interface LiveState {
  botId: string;
  isRunning: boolean;
  activity: { kind: ActivityKind; detail?: string; since: number } | null;
  awaiting: { reason: string; since: number } | null;
  startedAt: number | null;
  /** Short line from the model's live reasoning, shown next to "Thinking". */
  caption?: string | null;
  /** Tool calls made so far in the current turn. */
  steps?: number;
}

export type RoutineLifecycleState = 'draft' | 'dry_run_pending' | 'active' | 'paused' | 'circuit_broken';

export interface Routine {
  id: string; botId: string; name: string; prompt: string; schedule: string; timezone: string;
  enabled: boolean; nextRunAt: number | null; lastRunAt: number | null; description: string;
  lifecycleState?: RoutineLifecycleState;
  dryRunVerifiedAt?: number | null;
  consecutiveFailures?: number;
  lastError?: string | null;
}

export interface McpServerSummary {
  id: string;
  slug: string;
  name: string;
  url: string;
  transport?: 'http' | 'stdio';
  command?: string | null;
  args?: string[];
  timeoutMs?: number;
  readOnlyTools?: string[];
  authMode: 'none' | 'bearer' | 'api_key' | 'header';
  authHeaderName: string;
  secretHint: string | null;
  status: 'active' | 'disabled' | 'error';
  toolCount: number;
  tools: { name: string; description: string; readOnlyHint?: boolean }[];
  toolsCachedAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderCredential {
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

export interface CatalogBot {
  slug: string;
  source: string;
  name: string;
  category: string;
  description: string;
  body: string;
  requiredTools: string[];
  requiredMcp: string[];
  worksCount: number;
  ratingAvg: number;
  ratingCount: number;
  author: string;
  sourceUrl: string | null;
  addedAt: string | null;
  updatedAt: number;
  readyToHire?: boolean;
  missingTools?: string[];
  lint?: {
    severity: 'clean' | 'warn' | 'high_risk';
    findings: { level: 'warn' | 'high_risk'; message: string }[];
  };
}

export interface CatalogUpdateCheck {
  hasSource: boolean;
  slug: string | null;
  installedVersion: string | null;
  upstreamVersion: string | null;
  updateAvailable: boolean;
  missingFromCatalog?: boolean;
  upstreamName?: string;
  upstreamUpdatedAt?: number;
  lint?: {
    severity: 'clean' | 'warn' | 'high_risk';
    findings: { level: 'warn' | 'high_risk'; message: string }[];
  };
  diff?: {
    instructionsChanged: boolean;
    currentInstructionsPreview: string;
    upstreamInstructionsPreview: string;
    skillsAdded: string[];
    skillsUpdated: string[];
    routinesAdded: string[];
    toolsAdded: string[];
  };
}

export interface BotScorecard {
  botId: string;
  botName: string;
  role: string;
  periodDays: number;
  totalRuns: number;
  completedRuns: number;
  failedRuns: number;
  passRate: number;
  medianCostUsd: number;
  totalCostUsd: number;
  todayCostUsd: number;
  maxDailySpendUsd: number | null;
  draftEditRate: number;
  approvalDenials: number;
  circuitBrokenRoutines: number;
  pendingApprovals: number;
  healthTier: 'verified' | 'healthy' | 'degraded' | 'unverified';
  sourceCatalogSlug?: string | null;
  catalogUpdateAvailable?: boolean;
  catalogUpstreamVersion?: string | null;
}

export interface CatalogFeedbackRecord {
  id: string;
  botId: string;
  catalogSlug: string;
  works: boolean;
  rating: number | null;
  comment: string;
  includeReceipt: boolean;
  remoteStatus: 'submitted' | 'recorded_local' | 'remote_failed';
  remoteError: string | null;
  createdAt: number;
}

export interface McpAccessTokenSummary {
  id: string;
  name: string;
  tokenPrefix: string;
  scopeMode: 'all' | 'selected';
  allowedBotIds: string[];
  permissions: 'read_only' | 'read_and_message';
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
}

export interface DelegationRecord {
  id: string;
  batchId: string;
  parentBotId: string;
  parentBotName?: string;
  childBotId: string;
  childBotName?: string;
  taskId: string | null;
  objective: string;
  attachFiles: string[];
  outputText: string | null;
  outputFiles: string[];
  status: 'pending' | 'running' | 'completed' | 'failed' | 'timed_out' | 'cancelled';
  childTaintLevel: number;
  matterId?: string | null;
  createdAt: number;
  completedAt: number | null;
}

export interface Task { id: string; botId: string; title: string; state: 'working' | 'needs_input' | 'done'; note: string; updatedAt: number; matterId?: string | null }

export interface Memory { id: string; botId: string; text: string; createdAt: number; source?: 'chat' | 'learned'; matterId?: string | null }

export type SkillSource = 'manual' | 'agent' | 'chief' | 'ali-memory' | 'demo' | 'blueprint';

export interface Skill {
  id: string;
  botId: string;
  name: string;
  description: string;
  body: string;
  version?: number;
  source?: SkillSource;
  jurisdiction?: string | null;
  modeScope?: 'lawyer' | 'srl' | 'both';
  isFirmPrecedent?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface LibraryFile { name: string; size: number; modifiedAt: number; isDir: boolean }

export interface SearchHit {
  botId: string;
  botName: string;
  generation: number;
  seq: number;
  kind: RowKind;
  snippet: string;
  createdAt: number;
}

export interface AuthCapabilities {
  google: boolean;
  github: boolean;
  devLogin: boolean;
}

export interface ComputerState {
  status: 'absent' | 'creating' | 'starting' | 'running' | 'suspending' | 'suspended' | 'resuming' | 'error' | 'stopped';
  orgoId: string | null;
  error: string | null;
  provider?: 'docker' | 'orgo' | 'e2b' | 'headless';
  /** One screen / sandbox per bot. width/height are the screen's pixel size. */
  screens: { botId: string; screenId: string; tier?: 'browser' | 'desktop' | 'orgo'; status?: string; width?: number; height?: number }[];
  /** How many bots can have active screens/containers at once. */
  maxScreens?: number;
}

/** A model provider Hermes can use (subscription sign-in or API key). */
export interface EngineProvider {
  id: string;
  name: string;
  kind: 'subscription' | 'api_key';
  connected: boolean;
  /** Suggested model ids for this provider. */
  models: string[];
}

/** The Hermes agent that runs one bot. */
export interface EngineInfo {
  botId: string;
  /** Hermes profile name ('default' for the primary bot). */
  profile: string;
  status: 'ready' | 'starting' | 'stopped' | 'error';
  error: string | null;
  model: string | null;
  provider: string | null;
  version: string | null;
  providers: EngineProvider[];
  /** Hermes is running a private screen of its own for this agent, so its computer work is not on the screen the app shows. */
  ownScreen: boolean;
}

export interface Toolkit {
  slug: string; name: string; logo?: string; description?: string; categories: string[];
  managedAuth: boolean; noAuth: boolean; connected: boolean;
}

/** Server-sent events on GET /api/events */
export type ServerEvent =
  | { type: 'hello'; serverTime: number }
  | { type: 'rows'; botId: string; generation: number; rows: Row[] }
  | { type: 'cleared'; botId: string; generation: number }
  | { type: 'live'; state: LiveState }
  | { type: 'roster' }
  | { type: 'bot'; bot: Bot }
  | { type: 'computer'; state: ComputerState }
  | { type: 'routines'; botId: string }
  | { type: 'tasks'; botId: string }
  | { type: 'memories'; botId: string }
  | { type: 'skills'; botId: string }
  | { type: 'connections' }
  | { type: 'run_update'; botId: string; runId: string; status: string; summary?: string }
  | {
      type: 'legal_job';
      matterId: string;
      jobId: string;
      jobKind: string;
      status: string;
      progressPct: number;
      progressMessage: string;
    }
  | { type: 'ping' };

// ---------- Legal AI Workbench ----------

export type LegalWorkspaceMode = 'lawyer' | 'srl';
export type LegalPrivacyTier = 'standard_cloud' | 'zero_retention_cloud' | 'strict_local';
export type EvidenceSourceOrigin = 'client_provided' | 'opposing_discovery_r30_1' | 'crown_disclosure' | 'public_record';
export type CitationVerificationDepth = 'full_text' | 'metadata_only' | 'unverified';
export type FilingCheckVerdict = 'pass' | 'warn' | 'block';

export interface UserLegalProfile {
  userId: string;
  workspaceMode: LegalWorkspaceMode;
  defaultJurisdiction: string;
  firmName: string;
  barNumber: string;
  srlDisclaimerAckAt: number | null;
  srlDisclaimerVersion: string | null;
  updatedAt: number;
}

export interface Matter {
  id: string;
  userId: string;
  matterNumber: string;
  title: string;
  jurisdiction: string;
  courtName: string;
  courtFileNumber: string;
  practiceArea: string;
  workspaceMode: LegalWorkspaceMode;
  privacyTier: LegalPrivacyTier;
  qcLaw25PiaAttestedAt: number | null;
  status: string;
  conflictStatus: string;
  conflictCheckedAt: number | null;
  legalHold: boolean;
  spoolEnabled: boolean;
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface MatterParty {
  id: string;
  matterId: string;
  role: string;
  fullName: string;
  normalizedName: string;
  aliases: string[];
  isMinor: boolean;
  redactInFilings: boolean;
  createdAt: number;
}

export interface MatterEvidence {
  id: string;
  matterId: string;
  exhibitLabel: string;
  relPath: string;
  sha256: string;
  mimeType: string;
  byteSize: number;
  pageCount: number | null;
  ocrTextPath: string | null;
  sourceOrigin: EvidenceSourceOrigin;
  publicationBan: Record<string, unknown> | null;
  taintLevel: number;
  createdAt: number;
}

export interface MatterCitation {
  id: string;
  matterId: string;
  runId: string | null;
  stepId: string | null;
  rawCitation: string;
  canonicalCitation: string;
  citationType: string;
  sourceTool: string;
  canliiUrl: string | null;
  court: string | null;
  decisionDate: string | null;
  treatmentStatus: string;
  verificationDepth: CitationVerificationDepth;
  cachedTextPath: string | null;
  pinpointParagraphs: number[];
  payloadSha256: string | null;
  verifiedAt: number;
}

export interface FilingCheckItem {
  id: string;
  layer: 1 | 2 | 3;
  category: string;
  severity: FilingCheckVerdict;
  ruleRef?: string;
  message: string;
  detail?: string;
}

export interface MatterFilingCheck {
  id: string;
  matterId: string;
  artifactPath: string;
  jurisdiction: string;
  formCode: string;
  verdict: FilingCheckVerdict;
  checks: FilingCheckItem[];
  citationAudit: Record<string, unknown>;
  quoteAudit: Record<string, unknown>;
  piiFindings: { category: string; count: number; locations: { start: number; end: number }[] }[];
  attestedByUserAt: number | null;
  createdAt: number;
}

export interface MatterDeadline {
  id: string;
  matterId: string;
  title: string;
  ruleRef: string;
  dueAt: number;
  status: string;
  routineId: string | null;
  notes: string;
  createdAt: number;
}

export interface MatterTimeEntry {
  id: string;
  matterId: string;
  userId: string;
  runId: string | null;
  durationMinutes: number;
  description: string;
  billable: boolean;
  createdAt: number;
}
