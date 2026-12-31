import { db, now } from '../db.js';
import { env } from '../env.js';
import { getRuntimeSettings } from '../runtime-settings.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';
import { appendRow, emitBot, getBotRow, getRow, setLive, updateRow } from '../store.js';
import { batchActions, MULTI_EXECUTE, toolkitInfo } from '../composio.js';
import { memoryProviderFor } from '../memory/ali-memory.js';
import {
  checkSpendBudget,
  DRAFT_ALLOWLIST,
  escalateTaint,
  evaluatePolicy,
  fenceUntrustedData,
  formatFullArgsJson,
  inspectDraftCard,
  outputTaintForTool,
  type QuarantinedSummary,
  recordAudit,
  TAINT_EXTERNAL_UNTRUSTED,
  TAINT_LOCAL_RATIFIED,
  TAINT_UNTAINTED,
  upsertPolicy,
  validateEditedDraftArgs,
} from '../policy/broker.js';
import { getUsageLimits } from '../providers/routes.js';
import { resolveModelRoute } from '../providers/registry.js';
import { instructionsFor } from '../agent/prompt.js';
import { buildSkillPreviewDiff, findBotSkill } from '../agent/skills.js';
import { activityFor, humanizeSlug, toolMap, type ToolCtx } from '../agent/tools.js';
import { noteCheckinOutcome } from '../proactive.js';
import type { ActivityKind, MessageBody, ToolCallBody } from '../types.js';
import { captureAutoKeyframe, reconstructForkState, saveRunSnapshot } from './dvr.js';
import { writeRunSpool, type SpoolTurn } from './export-spool.js';
import { PAUSE_SENTINEL_PREFIX } from './subscription-cli.js';
import { configureRuntimes, runtimeFor } from './runtime-registry.js';
import { formatQuarantinedSummary, runQuarantinedReaderPrePass } from './quarantined-reader.js';
import { runRetentionSweepWith } from './retention.js';
import { recoverIndeterminateRunWith, recoverStaleRuns, type RecoverIndeterminateResult } from './recovery.js';
import {
  recordRoutineDryRun,
  recordRoutineReliabilityOutcome,
  shouldSimulateInDryRun,
  simulateDryRunToolCall,
  type SimulatedAction,
} from './dry-run.js';
import { settleDelegation, sweepTimedOutDelegations } from './delegations.js';
import {
  buildConversationMessages,
  buildUnifiedTools,
  clipOutput,
  describeApprovalSummary,
  runConcreteTool,
} from './run-tools.js';
import { dispatchApprovalNotification } from '../notify/out-of-band.js';
import {
  assertPrivacyTierModelRoute,
  assertSrlDisclaimerAcknowledged,
  getMatter,
  getMatterById,
  recordLegalAudit,
} from '../legal/matters.js';
import {
  captureCanliiToolOutput,
  isCanlawOrCanliiTool,
  scanAssistantMessageCitations,
} from '../legal/citation-gate.js';
import {
  applyLegalResponseSafetyGuard,
  shouldEscalateLegalReasoning,
} from '../legal/safety-guard.js';
import type {
  ResolvedModelRoute,
  RuntimeMessage,
  TaintLevel,
  ToolDispatchOutcome,
} from './types.js';

export { configureRuntimes, formatQuarantinedSummary, recoverStaleRuns, runQuarantinedReaderPrePass, type RecoverIndeterminateResult };

/**
 * Durable RunEngine:
 * - Persists runs, run_steps, run_inbox, run_checkpoints, and isolated routine_runs in SQLite.
 * - Per-bot serial mutex prevents concurrent turns / routines / resumes from clashing.
 * - Executes auto-allowed tools immediately and persists pending approvals to disk across restarts.
 * - Recovers crashed runs fail-closed (`indeterminate_after_crash` for in-flight side effects).
 * - Automatically falls back from subscription CLI (or rate-limited primary) to configured API fallback.
 * - Emits `run_update` SSE events (replacing voice polling) and writes pre-redacted NDJSON run spools.
 */

export type RunTrigger =
  | { type: 'user'; text: string; triggerKind?: 'user' | 'voice' | 'room'; quarantinedReader?: boolean; dryRun?: boolean; matterId?: string | null }
  | {
      type: 'routine';
      routineId: string;
      name: string;
      prompt: string;
      isEvent?: boolean;
      triggerSlug?: string;
      triggerPayload?: unknown;
      quarantinedReader?: boolean;
      quarantinedSummary?: QuarantinedSummary;
      dryRun?: boolean;
      matterId?: string | null;
    }
  | { type: 'bot'; fromBotId: string; fromName: string; text: string; depth: number; sourceTaint?: TaintLevel; quarantinedReader?: boolean; delegationId?: string; matterId?: string | null }
  | { type: 'system'; text: string; sourceTaint?: TaintLevel; depth?: number; triggerKind?: 'room' | 'routine'; quarantinedReader?: boolean; matterId?: string | null };

interface PendingCallRecord {
  callId: string;
  stepId: string;
  toolName: string;
  args: unknown;
  approvalId: string;
  rowSeq: number | null;
  resolved?: boolean;
  output?: string;
  status?: 'done' | 'denied' | 'error';
}

interface ActiveRunState {
  runId: string;
  botId: string;
  userId: string;
  ctrl: AbortController;
  startedAt: number;
  runtimeId?: ResolvedModelRoute['runtimeId'];
  depth: number;
  silent: boolean;
  taintLevel: TaintLevel;
  stepCounter: number;
  costUsd: number;
  costEstimated: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  toolFailures: number;
  retries: number;
  takeControlInterventions: number;
  draftCardEdits: number;
  approvalDenials: number;
  usedSkills: string[];
  messages: RuntimeMessage[];
  pendingCalls: PendingCallRecord[];
  cliSessionId?: string;
  cliCheckpointCommitted?: boolean;
  routineRunId?: string | null;
  routineId?: string | null;
  routineName?: string | null;
  isDryRun?: boolean;
  simulatedActions?: SimulatedAction[];
  delegationId?: string | null;
  matterId: string | null;
}

const DEFAULT_APPROVAL_TTL_MS = 24 * 3600_000;
const MCP_BLOCKING_APPROVAL_WAIT_MS = 25 * 60_000;

const botLocks = new Map<string, Promise<void>>();
const runCheckpointLocks = new Map<string, Promise<void>>();
const activeRuns = new Map<string, ActiveRunState>(); // keyed by botId
const activeRunsById = new Map<string, ActiveRunState>(); // keyed by runId
const blockingApprovalWaiters = new Map<string, { botId: string; resolve: (d: 'allow' | 'always' | 'deny' | 'expired') => void }>();

export function isBotRunActive(botId: string): boolean {
  return botLocks.has(botId) || activeRuns.has(botId);
}

export function activeRunIdForBot(botId: string): string | null {
  return activeRuns.get(botId)?.runId ?? null;
}

/** Per-bot serial execution mutex. */
export function withBotLock<T>(botId: string, fn: () => Promise<T>): Promise<T> {
  const prev = botLocks.get(botId) ?? Promise.resolve();
  const res = prev.then(fn);
  const next = res.then(() => {}, () => {});
  botLocks.set(botId, next);
  next.finally(() => {
    if (botLocks.get(botId) === next) botLocks.delete(botId);
  });
  return res;
}

/** Per-runId mutex serializing concurrent checkpoint reads/writes on multi-tool approval batches. */
export function withRunCheckpointLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
  const prev = runCheckpointLocks.get(runId) ?? Promise.resolve();
  const res = prev.then(fn);
  const next = res.then(() => {}, () => {});
  runCheckpointLocks.set(runId, next);
  next.finally(() => {
    if (runCheckpointLocks.get(runId) === next) runCheckpointLocks.delete(runId);
  });
  return res;
}

// ---------- durable run_inbox ----------

export function enqueueRunInbox(
  runId: string,
  kind: 'steer' | 'approval_resolved' | 'control_handback' | 'provider_switch' | 'cancel',
  payload: Record<string, unknown> = {},
): string {
  const id = newId('inb');
  db.prepare('INSERT INTO run_inbox(id,run_id,kind,payload_json,created_at) VALUES (?,?,?,?,?)')
    .run(id, runId, kind, JSON.stringify(payload), now());

  const active = activeRunsById.get(runId);
  if (kind === 'cancel' && active) {
    active.ctrl.abort();
  }
  if (kind === 'control_handback' && active) {
    active.takeControlInterventions++;
  }
  return id;
}

export function steerActiveRun(botId: string, text: string): { steered: boolean; runId?: string } {
  const active = activeRuns.get(botId);
  if (!active) return { steered: false };
  enqueueRunInbox(active.runId, 'steer', { text });
  appendRow(botId, 'notice', { type: 'notice', text: `Live steer queued: "${text.slice(0, 120)}"`, tone: 'info' });
  return { steered: true, runId: active.runId };
}

export function cancelWaitingRunsForBot(botId: string, reason = 'Cancelled by user.') {
  const ts = now();
  const pending = db
    .prepare("SELECT id, row_seq, run_id FROM approvals WHERE bot_id=? AND status='pending'")
    .all(botId) as { id: string; row_seq: number | null; run_id: string | null }[];
  const waitingRuns = db
    .prepare("SELECT id FROM runs WHERE bot_id=? AND status='waiting_approval'")
    .all(botId) as { id: string }[];

  if (!pending.length && !waitingRuns.length) return;

  db.transaction(() => {
    for (const ap of pending) {
      db.prepare("UPDATE approvals SET status='expired', resolved_at=? WHERE id=? AND status='pending'").run(ts, ap.id);
    }
    for (const r of waitingRuns) {
      db.prepare("UPDATE runs SET status='cancelled', error=?, finished_at=? WHERE id=? AND status='waiting_approval'")
        .run(reason, ts, r.id);
      db.prepare("UPDATE run_steps SET dispatch_state='denied', result_summary='Cancelled' WHERE run_id=? AND dispatch_state='awaiting_approval'")
        .run(r.id);
      db.prepare('DELETE FROM run_checkpoints WHERE run_id=?').run(r.id);
    }
  })();

  for (const ap of pending) {
    setCardStatus(botId, ap.row_seq || null, ap.id, 'expired');
    expireBlockingApproval(ap.id);
  }
  const bot = getBotRow(botId);
  if (!activeRuns.has(botId)) {
    setLive(botId, { isRunning: false, activity: null, awaiting: null, startedAt: null });
  }
  if (bot?.user_id) {
    hub.emit(bot.user_id, { type: 'tasks', botId });
    for (const r of waitingRuns) {
      hub.emit(bot.user_id, { type: 'run_update', botId, runId: r.id, status: 'cancelled' });
    }
  }
  emitBot(botId);
}

export function expireOverdueApprovals(): number {
  const ts = now();
  const overdue = db
    .prepare("SELECT id, bot_id, row_seq, run_id FROM approvals WHERE status='pending' AND expires_at IS NOT NULL AND expires_at <= ?")
    .all(ts) as { id: string; bot_id: string; row_seq: number | null; run_id: string | null }[];
  if (!overdue.length) return 0;

  const affectedRuns = new Set<string>();
  const affectedBots = new Set<string>();
  db.transaction(() => {
    for (const ap of overdue) {
      db.prepare("UPDATE approvals SET status='expired', resolved_at=? WHERE id=? AND status='pending'").run(ts, ap.id);
      if (ap.run_id) affectedRuns.add(ap.run_id);
      affectedBots.add(ap.bot_id);
    }
    for (const runId of affectedRuns) {
      const stillPending = db
        .prepare("SELECT COUNT(*) AS n FROM approvals WHERE run_id=? AND status='pending'")
        .get(runId) as { n: number };
      if ((stillPending?.n ?? 0) === 0) {
        db.prepare("UPDATE runs SET status='failed', error='Approval expired.', finished_at=? WHERE id=? AND status='waiting_approval'")
          .run(ts, runId);
        db.prepare("UPDATE run_steps SET dispatch_state='denied', result_summary='Expired' WHERE run_id=? AND dispatch_state='awaiting_approval'")
          .run(runId);
        db.prepare('DELETE FROM run_checkpoints WHERE run_id=?').run(runId);
      }
    }
  })();

  for (const ap of overdue) {
    setCardStatus(ap.bot_id, ap.row_seq || null, ap.id, 'expired');
    expireBlockingApproval(ap.id);
  }
  for (const botId of affectedBots) {
    const stillWaiting = db
      .prepare("SELECT COUNT(*) AS n FROM approvals WHERE bot_id=? AND status='pending'")
      .get(botId) as { n: number };
    if ((stillWaiting?.n ?? 0) === 0 && !activeRuns.has(botId)) {
      setLive(botId, { isRunning: false, activity: null, awaiting: null, startedAt: null });
    }
    const bot = getBotRow(botId);
    if (bot?.user_id) hub.emit(bot.user_id, { type: 'tasks', botId });
    emitBot(botId);
  }
  return overdue.length;
}

export function cancelActiveRun(botId: string) {
  const active = activeRuns.get(botId);
  if (active) {
    enqueueRunInbox(active.runId, 'cancel', {});
    active.ctrl.abort();
  }
  cancelWaitingRunsForBot(botId);
}

export function noteControlTaken(botId: string) {
  const active = activeRuns.get(botId);
  if (active) {
    active.takeControlInterventions++;
    enqueueRunInbox(active.runId, 'steer', {
      text: '[System: The user just took manual control of your screen. Pause browser/computer interactions until they hand control back.]',
    });
  }
}

export function noteControlHandback(botId: string, note?: string) {
  const active = activeRuns.get(botId);
  if (active) {
    enqueueRunInbox(active.runId, 'control_handback', {
      text: note || '[System: The user handed control of your screen back to you. Inspect the current screen state before acting.]',
    });
  }
}

function drainRunInbox(runId: string, step: number): RuntimeMessage[] {
  const rows = db
    .prepare('SELECT id, kind, payload_json FROM run_inbox WHERE run_id=? AND consumed_at_step IS NULL ORDER BY created_at ASC')
    .all(runId) as { id: string; kind: string; payload_json: string }[];
  if (!rows.length) return [];

  const mark = db.prepare('UPDATE run_inbox SET consumed_at_step=? WHERE id=?');
  const msgs: RuntimeMessage[] = [];
  db.transaction(() => {
    for (const r of rows) {
      mark.run(step, r.id);
      let payload: any = {};
      try { payload = JSON.parse(r.payload_json); } catch { /* ignore */ }
      if (r.kind === 'steer' && typeof payload.text === 'string' && payload.text.trim()) {
        msgs.push({ role: 'user', content: `[Live steering note from user while running]\n${payload.text.trim()}` });
      } else if (r.kind === 'control_handback') {
        msgs.push({
          role: 'user',
          content: String(payload.text ?? '[The user handed control of your screen back to you. Check the current state before acting.]'),
        });
      } else if (r.kind === 'cancel') {
        activeRunsById.get(runId)?.ctrl.abort();
      }
    }
  })();
  return msgs;
}

// ---------- helpers ----------

function emitRunUpdate(userId: string, botId: string, runId: string, status: string, summary?: string) {
  hub.emit(userId, { type: 'run_update', botId, runId, status, ...(summary ? { summary } : {}) } as any);
}

function setCardStatus(botId: string, rowSeq: number | null, approvalId: string, status: string) {
  if (rowSeq === null) return;
  const row = getRow(botId, rowSeq);
  if (!row || row.body.type !== 'card') return;
  if (row.body.card === 'approval' && row.body.approvalId === approvalId) {
    updateRow(botId, rowSeq, { ...row.body, status: status as any });
  } else if (row.body.card === 'draft' && row.body.approvalId === approvalId) {
    const draftStatus = status === 'denied' || status === 'expired' ? 'discarded' : 'sent';
    updateRow(botId, rowSeq, { ...row.body, status: draftStatus });
  }
}

function patchToolCallRow(botId: string, rowSeq: number | null, patch: Partial<ToolCallBody>) {
  if (rowSeq === null) return;
  const row = getRow(botId, rowSeq);
  if (row && row.body.type === 'tool-call') updateRow(botId, rowSeq, { ...row.body, ...patch });
}

function persistCheckpoint(state: ActiveRunState, runtimeId: string) {
  db.prepare(
    `INSERT INTO run_checkpoints(run_id,schema_version,runtime_id,cli_session_id,messages_json,pending_calls_json,taint_level,step_count,cost_usd,updated_at)
     VALUES (?,1,?,?,?,?,?,?,?,?)
     ON CONFLICT(run_id) DO UPDATE SET
       runtime_id=excluded.runtime_id,
       cli_session_id=COALESCE(excluded.cli_session_id, run_checkpoints.cli_session_id),
       messages_json=excluded.messages_json,
       pending_calls_json=excluded.pending_calls_json,
       taint_level=excluded.taint_level,
       step_count=excluded.step_count,
       cost_usd=excluded.cost_usd,
       updated_at=excluded.updated_at`,
  ).run(
    state.runId,
    runtimeId,
    state.cliSessionId ?? null,
    JSON.stringify(state.messages),
    JSON.stringify(state.pendingCalls),
    state.taintLevel,
    state.stepCounter,
    state.costUsd,
    now(),
  );
}

// ---------- tool execution (exact call_id + PolicyBroker + durable run_steps) ----------

/**
 * Create an approval row + chat card (ApprovalCard or safe DraftCard) without blocking.
 * Used by BOTH DirectApiRuntime (parallel batch pause) and SubscriptionCliRuntime (`/mcp/<botId>` pause sentinel).
 */
export async function createDurableApproval(opts: {
  userId: string;
  botId: string;
  runId: string | null;
  stepId: string | null;
  callId: string;
  toolName: string;
  args: unknown;
  rowSeq: number | null;
  taintLevel: TaintLevel;
  postCard?: boolean;
  matterId?: string | null;
}): Promise<{ approvalId: string; cardSeq: number | null; decision: ReturnType<typeof evaluatePolicy> }> {
  const decision = evaluatePolicy({
    userId: opts.userId,
    botId: opts.botId,
    toolName: opts.toolName,
    args: opts.args,
    taintLevel: opts.taintLevel,
  });

  const approvalId = newId('apr');
  const fullArgsJson = formatFullArgsJson(opts.args);
  const tk = decision.toolkit ? await toolkitInfo(decision.toolkit).catch(() => undefined) : undefined;
  let diffText: string | null = null;
  if (decision.key === 'create_skill' || decision.key === 'update_skill') {
    const a = (opts.args && typeof opts.args === 'object' ? opts.args : {}) as Record<string, unknown>;
    const callerBot = getBotRow(opts.botId);
    const targetNameInput = typeof a.target_bot_name === 'string' && a.target_bot_name.trim() ? a.target_bot_name.trim() : null;
    const canTargetOther = Boolean(callerBot?.is_primary);
    const targetBot =
      targetNameInput && canTargetOther
        ? (db.prepare("SELECT * FROM bots WHERE user_id=? AND lower(name)=lower(?) AND COALESCE(kind,'agent')<>'room'").get(opts.userId, targetNameInput) as any) ?? callerBot
        : callerBot;
    const lookupKey = String(a.skill_id ?? a.name ?? '');
    const existing = decision.key === 'update_skill' && targetBot && lookupKey ? findBotSkill(targetBot.id, lookupKey) : null;
    const nextBody = String(a.body ?? '');
    if (nextBody.trim()) {
      diffText = buildSkillPreviewDiff({
        action: decision.key === 'create_skill' ? 'create' : 'update',
        targetBotName: targetBot?.name ?? 'Bot',
        skillName: String(a.new_name ?? a.name ?? existing?.name ?? 'skill'),
        previousBody: existing?.body,
        nextBody,
        changeNote: typeof a.change_note === 'string' ? a.change_note : undefined,
      });
    }
  }

  let cardSeq: number | null = null;

  if (opts.postCard !== false) {
    const botName = getBotRow(opts.botId)?.name ?? 'Bot';
    if (decision.draft) {
      const card = appendRow(opts.botId, 'card', {
        type: 'card',
        card: 'draft',
        channel: decision.draft.channel,
        to: decision.draft.to,
        subject: decision.draft.subject,
        text: decision.draft.text,
        approvalId,
        tool: decision.draft.tool,
        fullArgsJson,
        hiddenFields: decision.draft.hasHiddenFields ? decision.draft.hiddenFields : undefined,
        taintEscalated: decision.taintEscalated,
        status: 'pending',
      } as any, { matterId: opts.matterId ?? null });
      cardSeq = card.seq;
    } else {
      const card = appendRow(opts.botId, 'card', {
        type: 'card',
        card: 'approval',
        approvalId,
        title: `Allow ${botName} to ${decision.title.split(': ')[1] ?? decision.title}?`,
        detail: describeApprovalSummary(opts.args, decision.asks),
        tool: decision.key,
        tools: decision.asks,
        toolkit: decision.toolkit,
        toolkitName: tk?.name,
        logo: tk?.logo,
        args: opts.args,
        fullArgsJson,
        ...(diffText ? { diffText } : {}),
        category: decision.category,
        taintEscalated: decision.taintEscalated,
        reason: decision.reason,
        status: 'pending',
      } as any, { matterId: opts.matterId ?? null });
      cardSeq = card.seq;
    }
    db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(opts.botId);
  }

  db.prepare(
    `INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,tools,status,created_at,run_id,step_id,category,full_args_json,diff_text,expires_at,taint_level,matter_id)
     VALUES (?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?,?)`,
  ).run(
    approvalId,
    opts.botId,
    cardSeq ?? 0,
    opts.callId,
    decision.key,
    JSON.stringify(decision.asks),
    now(),
    opts.runId,
    opts.stepId,
    decision.category,
    fullArgsJson,
    diffText,
    now() + DEFAULT_APPROVAL_TTL_MS,
    opts.taintLevel ?? 0,
    opts.matterId ?? null,
  );

  if (opts.rowSeq !== null) patchToolCallRow(opts.botId, opts.rowSeq, { status: 'awaiting-approval' });
  setLive(opts.botId, {
    isRunning: false,
    activity: { kind: 'waiting_for_you', since: now() },
    awaiting: { reason: decision.asks.length > 1 ? decision.title : humanizeSlug(decision.key), since: now() },
  });
  hub.emit(opts.userId, { type: 'tasks', botId: opts.botId });
  emitBot(opts.botId);

  // Best-effort out-of-band notification dispatch with single-use signed-POST link
  const botNameForNotify = getBotRow(opts.botId)?.name ?? 'Bot';
  void dispatchApprovalNotification({
    userId: opts.userId,
    botName: botNameForNotify,
    approvalId,
    tool: decision.key,
    detail: describeApprovalSummary(opts.args, decision.asks),
  }).catch(() => {});

  return { approvalId, cardSeq, decision };
}

const MCP_DECLINED = 'The user declined this action. Do not retry it. Find another way, or tell the user what you could not do.';
const MCP_SKIPPED = 'Skipped: the user did not approve this (they sent a new message or did not answer in time). Do not retry unless they ask.';

export function hasBlockingApprovalWaiter(approvalId: string): boolean {
  return blockingApprovalWaiters.has(approvalId);
}

export function expireBlockingApproval(approvalId: string): void {
  const waiter = blockingApprovalWaiters.get(approvalId);
  if (waiter) {
    blockingApprovalWaiters.delete(approvalId);
    waiter.resolve('expired');
  }
}

export interface McpToolCallResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

/** Called by `/mcp/<botId>` when an ephemeral SubscriptionCliRuntime segment hits an `'ask'` policy. */
export async function pauseCliSegmentForApproval(opts: {
  runId: string;
  userId: string;
  botId: string;
  toolName: string;
  args: unknown;
  callId?: string;
  runtimeId?: string | null;
}): Promise<string> {
  const active = activeRunsById.get(opts.runId);
  const taintLevel: TaintLevel = active?.taintLevel ?? TAINT_UNTAINTED;
  const maxRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM run_steps WHERE run_id=?').get(opts.runId) as any;
  const dbNext = Number(maxRow?.m ?? 0) + 1;
  const seq = active ? Math.max(active.stepCounter + 1, dbNext) : dbNext;
  if (active) active.stepCounter = seq;
  const stepId = newId('stp');
  const callId = opts.callId || `cli_${seq}`;

  db.prepare(
    `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,taint_level,created_at)
     VALUES (?,?,?,?,?,?,'awaiting_approval',?,?)`,
  ).run(stepId, opts.runId, seq, callId, opts.toolName, formatFullArgsJson(opts.args), taintLevel, now());

  const { approvalId } = await createDurableApproval({
    userId: opts.userId,
    botId: opts.botId,
    runId: opts.runId,
    stepId,
    callId,
    toolName: opts.toolName,
    args: opts.args,
    rowSeq: null,
    taintLevel,
    matterId: active?.matterId ?? null,
  });

  if (active) {
    const rtId: 'claude-sub' | 'codex-sub' =
      opts.runtimeId === 'codex-sub'
        ? 'codex-sub'
        : opts.runtimeId === 'claude-sub'
          ? 'claude-sub'
          : active.runtimeId === 'codex-sub'
            ? 'codex-sub'
            : 'claude-sub';
    await withRunCheckpointLock(opts.runId, async () => {
      const existingCp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(opts.runId) as any;
      if (existingCp) {
        let existingPending: PendingCallRecord[] = [];
        let existingMessages: RuntimeMessage[] = [];
        try { existingPending = JSON.parse(existingCp.pending_calls_json ?? '[]'); } catch { /* empty */ }
        try { existingMessages = JSON.parse(existingCp.messages_json ?? '[]'); } catch { /* empty */ }
        const mergedByApproval = new Map(existingPending.map((p) => [p.approvalId, p]));
        for (const p of active.pendingCalls) {
          if (!mergedByApproval.has(p.approvalId)) mergedByApproval.set(p.approvalId, p);
        }
        mergedByApproval.set(approvalId, { callId, stepId, toolName: opts.toolName, args: opts.args, approvalId, rowSeq: null });
        active.pendingCalls = [...mergedByApproval.values()];
        if (existingMessages.length > active.messages.length) {
          active.messages = existingMessages;
        }
      } else {
        active.pendingCalls.push({ callId, stepId, toolName: opts.toolName, args: opts.args, approvalId, rowSeq: null });
      }
      persistCheckpoint(active, rtId);
      active.cliCheckpointCommitted = true;
    });
  }
  return `${PAUSE_SENTINEL_PREFIX}${approvalId}`;
}

/**
 * Unified `/mcp/<botId>` tool dispatch routed through RunEngine:
 * - Passes `taintLevel` to PolicyBroker (`evaluatePolicy`)
 * - Checks spend budget (`checkSpendBudget`)
 * - Records `run_steps` ledger entries when linked to an active/known run
 * - Preserves blocking approval waits when called directly without `x-bothq-cli-segment: 1`,
 *   and returns `PAUSE_SENTINEL_PREFIX` immediately when `x-bothq-cli-segment: 1`
 * - Wraps external untrusted outputs with `fenceUntrustedData`
 * - Records outbound signatures (`recordOutboundSignaturesForTool`, including `COMPOSIO_MULTI_EXECUTE_TOOL` and nested payloads)
 */
export async function dispatchMcpToolCall(
  botId: string | null,
  rawName: string,
  args: Record<string, unknown>,
  cliMeta?: {
    isCliSegment: boolean;
    runId: string | null;
    runtimeId?: string | null;
    callId?: string | null;
  },
): Promise<McpToolCallResult> {
  const mcpText = (t: string, isError = false): McpToolCallResult => ({
    content: [{ type: 'text', text: t }],
    ...(isError ? { isError: true } : {}),
  });

  const bot = botId ? getBotRow(botId) : null;
  if (!botId || !bot) {
    return mcpText('The team app has no bot for this agent yet. Ask the user to open the app once, then try again.', true);
  }
  if (cliMeta?.runId && cliMeta.runId.startsWith('qr_')) {
    recordAudit({
      userId: bot.user_id,
      botId,
      runId: cliMeta.runId,
      actor: 'policy',
      action: 'quarantined_reader:tool_blocked',
      detail: { tool: rawName },
    });
    return mcpText('Tool execution is strictly forbidden during Quarantined Reader pre-pass.', true);
  }
  const userId: string = bot.user_id;
  const name = [...toolMap.keys()].find((k) => k.toLowerCase() === rawName.toLowerCase()) ?? rawName.toUpperCase();

  const candidateActive = cliMeta?.runId ? activeRunsById.get(cliMeta.runId) : activeRuns.get(botId);
  const active = candidateActive && candidateActive.botId === botId ? candidateActive : undefined;
  const runRow = !active && cliMeta?.runId
    ? (db.prepare('SELECT id, taint_level, steps, cost_usd, input_tokens, output_tokens, cost_estimated, matter_id FROM runs WHERE id=? AND bot_id=?').get(cliMeta.runId, botId) as any)
    : null;
  const runIdForLedger = active?.runId ?? (runRow ? String(runRow.id) : null);
  const matterIdForMcp: string | null = active?.matterId ?? (runRow?.matter_id ? String(runRow.matter_id) : null);

  const taintLevel: TaintLevel = active
    ? active.taintLevel
    : runRow
      ? (Math.max(0, Math.min(3, Number(runRow.taint_level ?? 0))) as TaintLevel)
      : TAINT_UNTAINTED;

  if (active || runRow) {
    const budget = checkSpendBudget({
      userId,
      botId,
      runId: runIdForLedger ?? undefined,
      step: active ? active.stepCounter : Number(runRow?.steps ?? 0),
      runCostUsd: active ? active.costUsd : Number(runRow?.cost_usd ?? 0),
      runTokens: active
        ? active.inputTokens + active.outputTokens
        : Number(runRow?.input_tokens ?? 0) + Number(runRow?.output_tokens ?? 0),
      costEstimated: active ? active.costEstimated : Boolean(runRow?.cost_estimated),
    });
    if (!budget.allowed) {
      return mcpText(budget.reason || 'Run budget exceeded.', true);
    }
  }

  const pol = evaluatePolicy({ userId, botId, toolName: name, args, taintLevel });
  const nextSeq = () => {
    if (active) return ++active.stepCounter;
    if (!runIdForLedger) return 1;
    const maxSeq = (db.prepare('SELECT COALESCE(MAX(seq),0) AS m FROM run_steps WHERE run_id=?').get(runIdForLedger) as any)?.m ?? 0;
    return Number(maxSeq) + 1;
  };

  if (pol.decision === 'block') {
    if (runIdForLedger) {
      const seq = nextSeq();
      db.prepare(
        `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,result_summary,result_output,dispatch_state,taint_level,duration_ms,created_at)
         VALUES (?,?,?,?,?,?,'Blocked by policy','Action blocked by policy.','denied',?,0,?)`,
      ).run(newId('stp'), runIdForLedger, seq, cliMeta?.callId || `mcp_${seq}`, name, formatFullArgsJson(args), taintLevel, now());
    }
    if (active) active.approvalDenials++;
    recordAudit({
      userId,
      botId,
      runId: runIdForLedger,
      actor: 'policy',
      action: 'mcp_tool:blocked',
      detail: { tool: name, taintLevel },
    });
    return mcpText(MCP_DECLINED);
  }

  let execArgs: any = args;
  let ledgerStepId: string | null = null;
  let ledgerSeq: number | null = null;
  let ledgerCallId = cliMeta?.callId || '';

  if (pol.decision === 'ask') {
    if (cliMeta?.isCliSegment && cliMeta.runId) {
      const sentinel = await pauseCliSegmentForApproval({
        runId: cliMeta.runId,
        userId,
        botId,
        toolName: name,
        args,
        callId: cliMeta.callId ?? undefined,
        runtimeId: cliMeta.runtimeId ?? undefined,
      });
      return mcpText(sentinel);
    }

    // Direct `/mcp/<botId>` call without `x-bothq-cli-segment: 1`: keep blocking approval wait!
    if (runIdForLedger) {
      ledgerSeq = nextSeq();
      ledgerStepId = newId('stp');
      ledgerCallId = ledgerCallId || `mcp_${ledgerSeq}`;
      db.prepare(
        `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,taint_level,created_at)
         VALUES (?,?,?,?,?,?,'awaiting_approval',?,?)`,
      ).run(ledgerStepId, runIdForLedger, ledgerSeq, ledgerCallId, name, formatFullArgsJson(args), taintLevel, now());
    } else {
      ledgerCallId = ledgerCallId || newId('call');
    }

    const { approvalId } = await createDurableApproval({
      userId,
      botId,
      runId: null,
      stepId: null,
      callId: ledgerCallId,
      toolName: name,
      args,
      rowSeq: null,
      taintLevel,
      matterId: matterIdForMcp,
    });

    const decision = await new Promise<'allow' | 'always' | 'deny' | 'expired'>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (d: 'allow' | 'always' | 'deny' | 'expired') => {
        if (timer) clearTimeout(timer);
        blockingApprovalWaiters.delete(approvalId);
        resolve(d);
      };
      blockingApprovalWaiters.set(approvalId, { botId, resolve: done });
      timer = setTimeout(() => {
        const ap = db.prepare('SELECT * FROM approvals WHERE id=?').get(approvalId) as any;
        if (ap?.status === 'pending') {
          db.prepare("UPDATE approvals SET status='expired', resolved_at=? WHERE id=?").run(now(), approvalId);
          setCardStatus(botId, ap.row_seq || null, approvalId, 'expired');
        }
        done('expired');
      }, MCP_BLOCKING_APPROVAL_WAIT_MS);
    });

    if (decision !== 'allow' && decision !== 'always') {
      if (ledgerStepId) {
        db.prepare("UPDATE run_steps SET dispatch_state='denied', result_summary=?, result_output=? WHERE id=?")
          .run(decision === 'deny' ? 'Not allowed' : 'Expired', decision === 'deny' ? MCP_DECLINED : MCP_SKIPPED, ledgerStepId);
      }
      if (active && decision === 'deny') active.approvalDenials++;
      const remPending = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE bot_id=? AND status='pending'").get(botId) as { n: number };
      if ((remPending?.n ?? 0) === 0) {
        setLive(botId, { awaiting: null, ...(active ? { isRunning: true } : { isRunning: false, activity: null }) });
      }
      return mcpText(decision === 'deny' ? MCP_DECLINED : MCP_SKIPPED);
    }

    const remPending = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE bot_id=? AND status='pending'").get(botId) as { n: number };
    if ((remPending?.n ?? 0) === 0) {
      setLive(botId, { awaiting: null });
    }

    const approvedRow = db.prepare('SELECT edited_args_json FROM approvals WHERE id=?').get(approvalId) as any;
    if (approvedRow?.edited_args_json) {
      try { execArgs = JSON.parse(approvedRow.edited_args_json); } catch { /* keep original args */ }
    }
  }

  if (runIdForLedger) {
    if (ledgerStepId) {
      db.prepare("UPDATE run_steps SET dispatch_state='dispatched', args_json=? WHERE id=?")
        .run(formatFullArgsJson(execArgs), ledgerStepId);
    } else {
      ledgerSeq = nextSeq();
      ledgerStepId = newId('stp');
      ledgerCallId = ledgerCallId || `mcp_${ledgerSeq}`;
      db.prepare(
        `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,taint_level,created_at)
         VALUES (?,?,?,?,?,?,'dispatched',?,?)`,
      ).run(ledgerStepId, runIdForLedger, ledgerSeq, ledgerCallId, name, formatFullArgsJson(execArgs), taintLevel, now());
    }
  }

  const ctx: ToolCtx = {
    userId,
    botId,
    runId: runIdForLedger ?? undefined,
    delegationBatchId: `delb_${runIdForLedger ?? newId('mcp')}_${active?.stepCounter ?? 0}`,
    enqueueBotMessage: (fromId, toId, txt, d) => {
      const from = getBotRow(fromId);
      appendRow(toId, 'message', { type: 'message', role: 'user', text: txt, from: { kind: 'bot', id: fromId, name: from.name } });
      void enqueueRun(toId, { type: 'bot', fromBotId: fromId, fromName: from.name, text: txt, depth: d, sourceTaint: taintLevel });
    },
    enqueueRoomTrigger: (toId, trig) => {
      void enqueueRun(toId, trig);
    },
    enqueueDelegation: (toId, trig) => {
      void enqueueRun(toId, trig);
    },
    depth: active?.depth ?? 0,
    taintLevel,
  };

  const t0 = Date.now();
  try {
    const r = await runConcreteTool(ctx, name, execArgs, { matterId: matterIdForMcp });
    const durationMs = Date.now() - t0;
    const outTaint = outputTaintForTool(name);
    if (matterIdForMcp && r.ok && isCanlawOrCanliiTool(name)) {
      try {
        captureCanliiToolOutput({
          matterId: matterIdForMcp,
          runId: runIdForLedger,
          stepId: ledgerStepId,
          toolName: name,
          args: execArgs,
          rawOutput: r.output,
        });
      } catch { /* non-fatal capture */ }
    }
    if (active) {
      active.taintLevel = escalateTaint(active.taintLevel, outTaint);
      if (!r.ok) active.toolFailures++;
      if (r.endTurn) active.silent = true;
    } else if (runIdForLedger && outTaint > taintLevel) {
      db.prepare('UPDATE runs SET taint_level = MAX(taint_level, ?) WHERE id=?').run(outTaint, runIdForLedger);
    }

    const cumulativeTaint = active ? active.taintLevel : escalateTaint(taintLevel, outTaint);
    if (ledgerStepId) {
      db.prepare("UPDATE run_steps SET dispatch_state=?, result_summary=?, result_output=?, taint_level=?, duration_ms=? WHERE id=?")
        .run(r.ok ? 'completed' : 'error', r.summary ?? null, clipOutput(r.output), cumulativeTaint, durationMs, ledgerStepId);
    }
    const safeOutput = outTaint >= TAINT_EXTERNAL_UNTRUSTED ? fenceUntrustedData(name, r.output) : r.output;
    return mcpText(safeOutput);
  } catch (e: any) {
    const durationMs = Date.now() - t0;
    const msg = String(e?.message ?? e);
    if (active) active.toolFailures++;
    if (ledgerStepId) {
      db.prepare("UPDATE run_steps SET dispatch_state='error', result_summary=?, result_output=?, duration_ms=? WHERE id=?")
        .run(msg.slice(0, 200), clipOutput(msg), durationMs, ledgerStepId);
    }
    return mcpText(`Tool error: ${msg}`, true);
  }
}

// ---------- atomic CAS approval resolution ----------

export type ResolveApprovalResult =
  | { ok: true; status: string; resumed: boolean }
  | { ok: false; status: number; error: string };

export async function resolveApprovalCas(
  userId: string,
  approvalId: string,
  decision: 'allow' | 'always' | 'deny',
  opts: {
    botScoped?: boolean;
    editedDraft?: { to?: string; subject?: string; text?: string; stripHiddenFields?: boolean };
  } = {},
): Promise<ResolveApprovalResult> {
  const ap = db
    .prepare('SELECT a.*, b.user_id FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE a.id=?')
    .get(approvalId) as any;
  if (!ap || ap.user_id !== userId) return { ok: false, status: 404, error: 'Approval not found.' };

  let listed: string[] = [];
  try {
    listed = (JSON.parse(ap.tools ?? '[]') as unknown[]).filter((t): t is string => typeof t === 'string');
  } catch { /* empty */ }

  let editedArgsJson: string | null = null;
  let finalArgs: any = undefined;
  let wasDraftEdited = false;

  if (ap.full_args_json) {
    try { finalArgs = JSON.parse(ap.full_args_json); } catch { /* ignore */ }
  }

  const upperTool = String(ap.tool ?? '').trim().toUpperCase();
  const shouldValidateDraft =
    decision !== 'deny' &&
    (Boolean(opts.editedDraft) || (DRAFT_ALLOWLIST.has(upperTool) && finalArgs !== undefined));
  if (shouldValidateDraft) {
    const check = validateEditedDraftArgs(ap.tool, finalArgs, opts.editedDraft ?? {});
    if (!check.ok) return { ok: false, status: 400, error: check.error };
    finalArgs = check.args;
    wasDraftEdited = check.wasEdited;
    if (opts.editedDraft || wasDraftEdited) {
      editedArgsJson = JSON.stringify(finalArgs);
    }
  }

  const nextStatus = decision === 'deny' ? 'denied' : decision === 'always' && listed.length ? 'always' : 'allowed';

  // Atomic Compare-And-Swap: duplicate clicks, concurrent requests, or expired approvals get 409 Conflict!
  const tsNow = now();
  const updated = db
    .prepare("UPDATE approvals SET status=?, edited_args_json=COALESCE(?, edited_args_json), resolved_at=? WHERE id=? AND status='pending' AND (expires_at IS NULL OR expires_at > ?) RETURNING *")
    .get(nextStatus, editedArgsJson, tsNow, approvalId, tsNow) as any;

  if (!updated) {
    if (ap.status === 'pending' && ap.expires_at && ap.expires_at <= tsNow) {
      expireOverdueApprovals();
    }
    return { ok: false, status: 409, error: 'Approval already resolved or expired.' };
  }

  if (nextStatus === 'always') {
    for (const tool of listed) {
      upsertPolicy(userId, tool, 'allow', { botId: opts.botScoped ? ap.bot_id : null });
    }
  }

  setCardStatus(ap.bot_id, ap.row_seq || null, approvalId, nextStatus);
  recordAudit({
    userId,
    botId: ap.bot_id,
    runId: ap.run_id ?? null,
    actor: 'user',
    action: `approval:${nextStatus}`,
    detail: { approvalId, tool: ap.tool, edited: wasDraftEdited },
  });
  hub.emit(userId, { type: 'tasks', botId: ap.bot_id });
  emitBot(ap.bot_id);

  // Wake blocking direct `/mcp/<botId>` waiter when not bound to a checkpointed run
  if (!ap.run_id) {
    const waiter = blockingApprovalWaiters.get(approvalId);
    if (waiter) {
      blockingApprovalWaiters.delete(approvalId);
      waiter.resolve(decision);
    }
    return { ok: true, status: nextStatus, resumed: false };
  }

  // If linked to a durable Phase 2 checkpointed run, serialize checkpoint reads/writes per-runId
  // and invoke `resumeCheckpointedRun` outside both `withRunCheckpointLock` and `withBotLock`!
  const prep = await withRunCheckpointLock(ap.run_id, async () => {
    const cp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(ap.run_id) as any;
    if (!cp) return null;
    let pendingCalls: PendingCallRecord[] = [];
    try { pendingCalls = JSON.parse(cp.pending_calls_json ?? '[]'); } catch { /* empty */ }
    const target = pendingCalls.find((p) => p.approvalId === approvalId);
    if (!target) return null;

    const execArgs = finalArgs !== undefined ? finalArgs : target.args;
    if (decision !== 'deny' && target.stepId) {
      // Commit 'dispatched' BEFORE invoking external side-effecting tool!
      db.prepare("UPDATE run_steps SET dispatch_state='dispatched', args_json=? WHERE id=?")
        .run(formatFullArgsJson(execArgs), target.stepId);
    }
    return { target, execArgs };
  });

  if (!prep) {
    return { ok: true, status: nextStatus, resumed: false };
  }

  let resolvedStatus: 'done' | 'denied' | 'error' = 'done';
  let resolvedOutput = '';

  if (decision === 'deny') {
    resolvedStatus = 'denied';
    resolvedOutput = 'The user declined this action. Do not retry it.';
    if (prep.target.stepId) {
      db.prepare("UPDATE run_steps SET dispatch_state='denied', result_summary='Not allowed', result_output=? WHERE id=?")
        .run(resolvedOutput, prep.target.stepId);
    }
    patchToolCallRow(ap.bot_id, prep.target.rowSeq, { status: 'denied', summary: 'Not allowed' });
  } else {
    patchToolCallRow(ap.bot_id, prep.target.rowSeq, { status: 'running' });
    const t0 = Date.now();
    try {
      const apTaint = (Number(ap.taint_level ?? 0) as TaintLevel) || TAINT_UNTAINTED;
      const apMatterId: string | null = ap.matter_id ? String(ap.matter_id) : null;
      const ctx: ToolCtx = {
        userId,
        botId: ap.bot_id,
        enqueueBotMessage: (fromId, toId, txt, d) => {
          const from = getBotRow(fromId);
          appendRow(
            toId,
            'message',
            { type: 'message', role: 'user', text: txt, from: { kind: 'bot', id: fromId, name: from.name } },
            { matterId: apMatterId },
          );
          void enqueueRun(toId, {
            type: 'bot',
            fromBotId: fromId,
            fromName: from.name,
            text: txt,
            depth: d,
            sourceTaint: apTaint,
            ...(apMatterId ? { matterId: apMatterId } : {}),
          });
        },
        enqueueRoomTrigger: (toId, trig) => {
          void enqueueRun(toId, apMatterId ? { ...trig, matterId: apMatterId } : trig);
        },
        enqueueDelegation: (toId, trig) => {
          void enqueueRun(toId, apMatterId ? { ...trig, matterId: apMatterId } : trig);
        },
        runId: ap.run_id ?? undefined,
        delegationBatchId: `delb_${ap.run_id ?? ap.id}`,
        depth: 0,
        taintLevel: apTaint,
      };
      const res = await runConcreteTool(ctx, prep.target.toolName, prep.execArgs, { matterId: apMatterId });
      const durationMs = Date.now() - t0;
      if (apMatterId && res.ok && isCanlawOrCanliiTool(prep.target.toolName)) {
        try {
          captureCanliiToolOutput({
            matterId: apMatterId,
            runId: ap.run_id ?? null,
            stepId: prep.target.stepId ?? null,
            toolName: prep.target.toolName,
            args: prep.execArgs,
            rawOutput: res.output,
          });
        } catch { /* non-fatal capture */ }
      }
      resolvedStatus = res.ok ? 'done' : 'error';
      resolvedOutput = res.output;
      if (prep.target.stepId) {
        db.prepare("UPDATE run_steps SET dispatch_state=?, result_summary=?, result_output=?, duration_ms=? WHERE id=?")
          .run(res.ok ? 'completed' : 'error', res.summary ?? null, clipOutput(res.output), durationMs, prep.target.stepId);
      }
      patchToolCallRow(ap.bot_id, prep.target.rowSeq, { status: res.ok ? 'done' : 'error', summary: res.summary });
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      resolvedStatus = 'error';
      resolvedOutput = `Tool error: ${msg}`;
      if (prep.target.stepId) {
        db.prepare("UPDATE run_steps SET dispatch_state='error', result_summary=?, result_output=?, duration_ms=? WHERE id=?")
          .run(msg.slice(0, 200), clipOutput(resolvedOutput), Date.now() - t0, prep.target.stepId);
      }
      patchToolCallRow(ap.bot_id, prep.target.rowSeq, { status: 'error', summary: msg.slice(0, 200) });
    }
  }

  const commit = await withRunCheckpointLock(ap.run_id, async () => {
    const cp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(ap.run_id) as any;
    if (!cp) return { allDone: false, anyDenied: false };

    let pendingCalls: PendingCallRecord[] = [];
    let messages: RuntimeMessage[] = [];
    try { pendingCalls = JSON.parse(cp.pending_calls_json ?? '[]'); } catch { /* empty */ }
    try { messages = JSON.parse(cp.messages_json ?? '[]'); } catch { /* empty */ }

    const target = pendingCalls.find((p) => p.approvalId === approvalId);
    if (!target) return { allDone: false, anyDenied: false };

    target.resolved = true;
    target.status = resolvedStatus;
    target.output = resolvedOutput;

    const outTaint = outputTaintForTool(target.toolName);
    const content = outTaint >= TAINT_EXTERNAL_UNTRUSTED
      ? fenceUntrustedData(target.toolName, resolvedOutput)
      : resolvedOutput;
    messages.push({ role: 'tool', toolCallId: target.callId, toolName: target.toolName, content });

    const allDone = pendingCalls.every((p) => p.resolved);
    const nextTaint = escalateTaint((cp.taint_level ?? 0) as TaintLevel, decision === 'deny' ? 0 : outTaint);
    if (target.stepId && decision !== 'deny') {
      db.prepare('UPDATE run_steps SET taint_level=MAX(COALESCE(taint_level,0), ?) WHERE id=?')
        .run(nextTaint, target.stepId);
    }
    db.prepare('UPDATE runs SET taint_level=MAX(COALESCE(taint_level,0), ?) WHERE id=?').run(nextTaint, ap.run_id);
    db.prepare('UPDATE run_checkpoints SET messages_json=?, pending_calls_json=?, taint_level=?, updated_at=? WHERE run_id=?')
      .run(JSON.stringify(messages), JSON.stringify(pendingCalls), nextTaint, now(), ap.run_id);

    return { allDone, anyDenied: pendingCalls.some((p) => p.status === 'denied') };
  });

  if (commit.allDone) {
    // Invoked outside `withRunCheckpointLock` and outside `withBotLock` (resumeCheckpointedRun acquires `withBotLock`)
    void resumeCheckpointedRun(ap.run_id, { draftEdited: wasDraftEdited, denied: commit.anyDenied || decision === 'deny' });
    return { ok: true, status: nextStatus, resumed: true };
  }

  return { ok: true, status: nextStatus, resumed: false };
}

// ---------- startup crash recovery & retention ----------

export function recoverIndeterminateRun(
  runId: string,
  action: 'verify' | 'retry',
  opts: { userId?: string } = {},
): Promise<RecoverIndeterminateResult> {
  return recoverIndeterminateRunWith(runId, action, opts, enqueueRun);
}

export { recoverIndeterminateRun as resolveIndeterminateRun };

export function runRetentionSweep(retentionDays = getRuntimeSettings().retentionDays) {
  return runRetentionSweepWith(expireOverdueApprovals, retentionDays);
}

// ---------- core execution ----------

function triggerTextForRun(t: RunTrigger): string {
  switch (t.type) {
    case 'user': return t.text;
    case 'routine': return `[Routine "${t.name}" is running now. Do this:]\n${t.prompt}`;
    case 'bot': return `[Message from ${t.fromName}, another Bot on the team. Reply to them with send_to_bot if they asked you something.]\n${t.text}`;
    case 'system': return `[System notice] ${t.text}`;
  }
}

export function enqueueRun(botId: string, trigger: RunTrigger): Promise<string | null> {
  return withBotLock(botId, () => executeNewRun(botId, trigger));
}

async function executeNewRun(botId: string, trigger: RunTrigger): Promise<string | null> {
  const bot = getBotRow(botId);
  if (!bot || bot.kind === 'room') return null;
  const user = db.prepare('SELECT id, email, name FROM users WHERE id=?').get(bot.user_id) as any;
  if (!user) return null;

  const matterId = trigger.matterId?.trim() || null;
  const activeMatter = matterId ? getMatter(user.id, matterId) : null;
  if (matterId && !activeMatter) {
    appendRow(botId, 'notice', {
      type: 'notice',
      text: `Cannot start run: legal matter "${matterId}" was not found or is not accessible.`,
      tone: 'error',
    });
    emitBot(botId);
    return null;
  }

  if (activeMatter?.workspaceMode === 'srl') {
    const ack = assertSrlDisclaimerAcknowledged(user.id);
    if (!ack.ok) {
      appendRow(
        botId,
        'notice',
        {
          type: 'notice',
          text: ack.reason || 'Self-Represented Litigant disclaimer must be acknowledged before continuing.',
          tone: 'warn',
        },
        { matterId },
      );
      emitBot(botId);
      return null;
    }
  }

  const promptTextForEscalation = triggerTextForRun(trigger);
  const escalation = activeMatter
    ? shouldEscalateLegalReasoning(promptTextForEscalation, {
        workspaceMode: activeMatter.workspaceMode,
        hasMatter: true,
      })
    : { escalate: false, reasons: [] as string[] };
  const routeBot =
    escalation.escalate && (!bot.effort || bot.effort === 'low' || bot.effort === 'medium')
      ? { ...bot, effort: 'high' }
      : bot;

  const route = await resolveModelRoute(user, routeBot);
  if (!route) {
    appendRow(
      botId,
      'notice',
      {
        type: 'notice',
        text: 'No model provider configured. Open Settings → Model Providers to connect a local CLI subscription or add an API key (Venice AI, MiniMax, Anthropic, OpenAI, etc.).',
        tone: 'warn',
      },
      { matterId },
    );
    emitBot(botId);
    return null;
  }

  let effectiveRoute: ResolvedModelRoute = route;
  if (activeMatter) {
    const privacyCheck = assertPrivacyTierModelRoute(user.id, activeMatter, route);
    if (!privacyCheck.allowed) {
      recordLegalAudit({
        userId: user.id,
        botId,
        matterId: activeMatter.id,
        actor: 'policy',
        action: 'legal:privacy_tier_blocked',
        detail: {
          privacyTier: activeMatter.privacyTier,
          runtimeId: route.runtimeId,
          providerId: route.providerId,
          modelId: route.modelId,
          reason: privacyCheck.reason,
        },
      });
      appendRow(
        botId,
        'notice',
        {
          type: 'notice',
          text: privacyCheck.reason || `Model route blocked by matter privacy tier (${activeMatter.privacyTier}).`,
          tone: 'error',
        },
        { matterId: activeMatter.id },
      );
      emitBot(botId);
      return null;
    }
    let allowedFallback = route.fallback;
    if (allowedFallback) {
      const fbCheck = assertPrivacyTierModelRoute(user.id, activeMatter, allowedFallback);
      if (!fbCheck.allowed) allowedFallback = undefined;
    }
    effectiveRoute = {
      ...route,
      ...(allowedFallback ? { fallback: allowedFallback } : { fallback: undefined }),
    };
    (effectiveRoute as any).disablePromptCache = privacyCheck.disablePromptCache;
  }

  // Quarantined Reader zero-tool pre-pass for untrusted triggers (when not already pre-passed by triggers.ts)
  let effectiveTrigger: RunTrigger = trigger;
  const needsQrPrePass =
    (trigger.type === 'routine' && trigger.isEvent && !trigger.quarantinedSummary) ||
    (Boolean(trigger.quarantinedReader) && !(trigger.type === 'routine' && trigger.quarantinedSummary));

  if (needsQrPrePass) {
    const slug =
      trigger.type === 'routine'
        ? (trigger.triggerSlug ?? trigger.name)
        : trigger.type;
    const rawPayload =
      trigger.type === 'routine' && trigger.triggerPayload !== undefined
        ? trigger.triggerPayload
        : triggerTextForRun(trigger);
    const qr = await runQuarantinedReaderPrePass({
      userId: user.id,
      botId,
      triggerSlug: slug,
      rawPayload,
      route: effectiveRoute,
    });
    if (qr.summary) {
      if (!qr.summary.shouldAct || qr.summary.category === 'spam') {
        recordAudit({
          userId: user.id,
          botId,
          actor: 'policy',
          action: 'quarantined_reader:filtered',
          detail: { slug, category: qr.summary.category, shouldAct: qr.summary.shouldAct, sender: qr.summary.sender },
        });
        return null;
      }
      if (trigger.type === 'routine') {
        effectiveTrigger = {
          ...trigger,
          quarantinedSummary: qr.summary,
          prompt: `${trigger.prompt}\n\n[Event: ${slug}]\n${qr.sanitizedText}`,
        };
      } else if (trigger.type === 'user' || trigger.type === 'system') {
        effectiveTrigger = {
          ...trigger,
          text: `${trigger.text}\n\n${qr.sanitizedText}`,
        };
      } else if (trigger.type === 'bot') {
        effectiveTrigger = {
          ...trigger,
          text: qr.sanitizedText,
        };
      }
    }
  }

  const runId = newId('run');
  const startedAt = now();
  const isRoutine = effectiveTrigger.type === 'routine';
  let routineRunId: string | null = null;
  if (effectiveTrigger.type === 'routine') {
    routineRunId = newId('rrn');
    db.prepare(
      'INSERT INTO routine_runs(id,routine_id,bot_id,user_id,run_id,status,trigger_payload_json,started_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(
      routineRunId,
      effectiveTrigger.routineId,
      botId,
      user.id,
      runId,
      'running',
      effectiveTrigger.triggerPayload ? JSON.stringify(effectiveTrigger.triggerPayload).slice(0, 8000) : null,
      startedAt,
    );
  }

  const triggerKind =
    effectiveTrigger.type === 'routine'
      ? (effectiveTrigger.isEvent ? 'event' : 'routine')
      : effectiveTrigger.type === 'bot'
        ? 'bot'
        : effectiveTrigger.type === 'user'
          ? (effectiveTrigger.triggerKind ?? 'user')
          : (effectiveTrigger.triggerKind ?? 'routine');

  // Event triggers & untrusted system triggers start with external taint; peer bot & room triggers propagate caller/room taint
  let initialTaint: TaintLevel =
    (effectiveTrigger.type === 'routine' && effectiveTrigger.isEvent) || effectiveTrigger.quarantinedReader
      ? TAINT_EXTERNAL_UNTRUSTED
      : effectiveTrigger.type === 'bot'
        ? escalateTaint(2, effectiveTrigger.sourceTaint ?? TAINT_UNTAINTED)
        : effectiveTrigger.type === 'system'
          ? (effectiveTrigger.sourceTaint ?? TAINT_UNTAINTED)
          : TAINT_UNTAINTED;

  const triggerText = triggerTextForRun(effectiveTrigger);
  const memProvider = memoryProviderFor(user);
  const routedMem = await memProvider.routeContext(botId, triggerText, matterId);
  if (routedMem.prefix) initialTaint = escalateTaint(initialTaint, TAINT_LOCAL_RATIFIED);
  if (routedMem.dynamic && routedMem.dynamic.trim()) {
    initialTaint = escalateTaint(initialTaint, TAINT_EXTERNAL_UNTRUSTED);
  }

  const staticInstructions = await instructionsFor(user.id, botId, matterId);
  const systemPrefix = routedMem.prefix ? `${staticInstructions}\n\n${routedMem.prefix}` : staticInstructions;
  const lastRun = !isRoutine
    ? ((matterId
        ? db.prepare('SELECT status, error FROM runs WHERE bot_id=? AND matter_id=? ORDER BY started_at DESC LIMIT 1').get(botId, matterId)
        : db.prepare('SELECT status, error FROM runs WHERE bot_id=? AND matter_id IS NULL ORDER BY started_at DESC LIMIT 1').get(botId)) as
        | { status?: string; error?: string | null }
        | undefined)
    : undefined;
  const evolutionHint =
    lastRun && (lastRun.status === 'failed' || lastRun.status === 'indeterminate')
      ? `[Self-evolution note: Your previous run ended with status "${lastRun.status}"${lastRun.error ? ` (${String(lastRun.error).slice(0, 140)})` : ''}. If you resolve a recurring issue or learn a durable procedure on this turn, propose creating or evolving a skill with create_skill or update_skill.]`
      : '';
  const isDryRun = (effectiveTrigger.type === 'routine' || effectiveTrigger.type === 'user') && Boolean(effectiveTrigger.dryRun);
  const dryRunNote = isDryRun
    ? '[SUPERVISED DRY-RUN MODE: Read-only tools execute normally. All side-effecting writes (emails, Slack posts, shell/browser mutations, MCP writes) are automatically intercepted and simulated without executing. Complete your full workflow and clearly summarize the exact actions you would take.]'
    : '';
  const matterContextNote = activeMatter
    ? `[ACTIVE LEGAL MATTER ETHICAL WALL: id=${activeMatter.id} | number=${activeMatter.matterNumber} | title="${activeMatter.title}" | jurisdiction=${activeMatter.jurisdiction} | mode=${activeMatter.workspaceMode} | privacy_tier=${activeMatter.privacyTier}. Never reference facts, evidence, or parties from any other matter. Never fabricate citations or verbatim quotes.]`
    : '';
  const dynamicContext = [matterContextNote, routedMem.dynamic || '', evolutionHint, dryRunNote].filter(Boolean).join('\n\n');
  const messages = isRoutine
    ? [{ role: 'user' as const, content: triggerText }]
    : buildConversationMessages(botId, bot.generation, triggerText, matterId);

  db.prepare(
    `INSERT INTO runs(id,bot_id,user_id,routine_run_id,trigger_kind,runtime_id,status,taint_level,initial_taint_level,served_provider,served_model,started_at,matter_id)
     VALUES (?,?,?,?,?,?,'running',?,?,?,?,?,?)`,
  ).run(runId, botId, user.id, routineRunId, triggerKind, effectiveRoute.runtimeId, initialTaint, initialTaint, effectiveRoute.providerId, effectiveRoute.modelId, startedAt, matterId);

  const state: ActiveRunState = {
    runId,
    botId,
    userId: user.id,
    ctrl: new AbortController(),
    startedAt,
    runtimeId: effectiveRoute.runtimeId,
    depth: effectiveTrigger.type === 'bot' ? effectiveTrigger.depth : effectiveTrigger.type === 'system' ? (effectiveTrigger.depth ?? 0) : 0,
    silent: false,
    taintLevel: initialTaint,
    stepCounter: 0,
    costUsd: 0,
    costEstimated: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    toolFailures: 0,
    retries: 0,
    takeControlInterventions: 0,
    draftCardEdits: 0,
    approvalDenials: 0,
    usedSkills: routedMem.routedSkills,
    messages,
    pendingCalls: [],
    routineRunId,
    routineId: effectiveTrigger.type === 'routine' ? effectiveTrigger.routineId : null,
    routineName: effectiveTrigger.type === 'routine' ? effectiveTrigger.name : null,
    isDryRun,
    simulatedActions: [],
    delegationId: effectiveTrigger.type === 'bot' ? (effectiveTrigger.delegationId ?? null) : null,
    matterId,
  };

  await driveRunSegment(state, bot, effectiveRoute, systemPrefix, dynamicContext, { isRoutine, trigger: effectiveTrigger });
  return runId;
}

/** Enqueue a supervised dry-run for a routine (executes read-only tools; simulates all external writes). */
export function enqueueRoutineDryRun(userId: string, routineId: string): Promise<string | null> {
  const r = db
    .prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?')
    .get(routineId, userId) as any;
  if (!r) return Promise.resolve(null);
  return enqueueRun(r.bot_id, {
    type: 'routine',
    routineId: r.id,
    name: r.name,
    prompt: r.prompt,
    dryRun: true,
  });
}

/** Sweep overdue delegations and wake parent batches cleanly. */
export function sweepOverdueDelegations(): number {
  return sweepTimedOutDelegations((botId, trig) => {
    void enqueueRun(botId, trig);
  });
}

/**
 * Phase 3 DVR Fork-from-Step: reconstructs canonical messages & taint up through `fromStepSeq`
 * and launches a new branched run linked via `parent_run_id = sourceRunId`.
 */
export async function enqueueForkedRun(
  userId: string,
  sourceRunId: string,
  fromStepSeq: number,
  revisedPrompt?: string,
): Promise<{ runId: string; botId: string } | null> {
  const reconstructed = reconstructForkState(userId, sourceRunId, fromStepSeq, revisedPrompt);
  if (!reconstructed) return null;

  const bot = getBotRow(reconstructed.botId);
  if (!bot || bot.user_id !== userId || bot.kind === 'room') return null;
  const user = db.prepare('SELECT id, email, name FROM users WHERE id=?').get(userId) as any;
  if (!user) return null;

  const route = await resolveModelRoute(user, bot);
  if (!route) return null;

  const sourceRunRow = db.prepare('SELECT matter_id FROM runs WHERE id=?').get(sourceRunId) as { matter_id?: string | null } | undefined;
  const matterId = sourceRunRow?.matter_id ? String(sourceRunRow.matter_id) : null;
  const activeMatter = matterId ? getMatter(userId, matterId) : null;
  if (matterId && !activeMatter) return null;
  if (activeMatter) {
    const privacyCheck = assertPrivacyTierModelRoute(userId, activeMatter, route);
    if (!privacyCheck.allowed) return null;
    (route as any).disablePromptCache = privacyCheck.disablePromptCache;
  }

  const memProvider = memoryProviderFor(user);
  const routedMem = await memProvider.routeContext(bot.id, revisedPrompt ?? '', matterId);
  let forkTaint: TaintLevel = reconstructed.taintLevel;
  if (routedMem.prefix) forkTaint = escalateTaint(forkTaint, TAINT_LOCAL_RATIFIED);
  if (routedMem.dynamic && routedMem.dynamic.trim()) {
    forkTaint = escalateTaint(forkTaint, TAINT_EXTERNAL_UNTRUSTED);
  }
  const staticInstructions = await instructionsFor(user.id, bot.id, matterId);
  const systemPrefix = routedMem.prefix ? `${staticInstructions}\n\n${routedMem.prefix}` : staticInstructions;

  const runId = newId('run');
  const startedAt = now();
  db.prepare(
    `INSERT INTO runs(id,bot_id,user_id,parent_run_id,trigger_kind,runtime_id,status,taint_level,initial_taint_level,served_provider,served_model,started_at,matter_id)
     VALUES (?,?,?,?,'user',?,'running',?,?,?,?,?,?)`,
  ).run(runId, bot.id, userId, sourceRunId, route.runtimeId, forkTaint, forkTaint, route.providerId, route.modelId, startedAt, matterId);

  appendRow(
    bot.id,
    'notice',
    {
      type: 'notice',
      text: `Forked run ${sourceRunId.slice(-8)} from step #${fromStepSeq}${revisedPrompt?.trim() ? `: "${revisedPrompt.trim().slice(0, 100)}"` : ''}`,
      tone: 'info',
    },
    { matterId },
  );
  emitBot(bot.id);

  const state: ActiveRunState = {
    runId,
    botId: bot.id,
    userId: user.id,
    ctrl: new AbortController(),
    startedAt,
    runtimeId: route.runtimeId,
    depth: 0,
    silent: false,
    taintLevel: forkTaint,
    stepCounter: 0,
    costUsd: 0,
    costEstimated: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    toolFailures: 0,
    retries: 0,
    takeControlInterventions: 0,
    draftCardEdits: 0,
    approvalDenials: 0,
    usedSkills: routedMem.routedSkills,
    messages: reconstructed.messages,
    pendingCalls: [],
    routineRunId: null,
    matterId,
  };

  void withBotLock(bot.id, () =>
    driveRunSegment(state, bot, route, systemPrefix, routedMem.dynamic || '', { isRoutine: false }),
  );
  return { runId, botId: bot.id };
}

export function resumeCheckpointedRun(
  runId: string,
  meta: { draftEdited?: boolean; denied?: boolean } = {},
): Promise<void> {
  const run = db.prepare('SELECT * FROM runs WHERE id=?').get(runId) as any;
  if (!run) return Promise.resolve();
  return withBotLock(run.bot_id, async () => {
    const freshRun = db.prepare('SELECT * FROM runs WHERE id=?').get(runId) as any;
    const cp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(runId) as any;
    const bot = getBotRow(run.bot_id);
    const user = bot ? (db.prepare('SELECT id, email, name FROM users WHERE id=?').get(bot.user_id) as any) : null;
    if (!freshRun || !cp || !bot || !user) return;

    const route = await resolveModelRoute(user, bot);
    if (!route) return;

    const matterId: string | null = freshRun.matter_id ? String(freshRun.matter_id) : null;
    const activeMatter = matterId ? getMatter(user.id, matterId) : null;
    if (activeMatter) {
      const privacyCheck = assertPrivacyTierModelRoute(user.id, activeMatter, route);
      if (!privacyCheck.allowed) {
        db.prepare("UPDATE runs SET status='failed', error=?, finished_at=? WHERE id=?").run(
          privacyCheck.reason || 'Blocked by privacy tier on resume.',
          now(),
          runId,
        );
        return;
      }
      (route as any).disablePromptCache = privacyCheck.disablePromptCache;
    }

    let messages: RuntimeMessage[] = [];
    try { messages = JSON.parse(cp.messages_json ?? '[]'); } catch { /* empty */ }

    const memProvider = memoryProviderFor(user);
    const routedMem = await memProvider.routeContext(bot.id, '', matterId);
    const staticInstructions = await instructionsFor(user.id, bot.id, matterId);
    const systemPrefix = routedMem.prefix ? `${staticInstructions}\n\n${routedMem.prefix}` : staticInstructions;

    db.prepare("UPDATE runs SET status='running', runtime_id=? WHERE id=?").run(route.runtimeId, runId);

    const state: ActiveRunState = {
      runId,
      botId: bot.id,
      userId: user.id,
      ctrl: new AbortController(),
      startedAt: Number(freshRun.started_at ?? now()),
      runtimeId: route.runtimeId,
      depth: 0,
      silent: false,
      taintLevel: (cp.taint_level ?? 0) as TaintLevel,
      stepCounter: Number(cp.step_count ?? 0),
      costUsd: Number(cp.cost_usd ?? 0),
      costEstimated: Boolean(freshRun.cost_estimated),
      inputTokens: Number(freshRun.input_tokens ?? 0),
      outputTokens: Number(freshRun.output_tokens ?? 0),
      cacheReadTokens: Number(freshRun.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(freshRun.cache_write_tokens ?? 0),
      toolFailures: 0,
      retries: 0,
      takeControlInterventions: 0,
      draftCardEdits: meta.draftEdited ? 1 : 0,
      approvalDenials: meta.denied ? 1 : 0,
      usedSkills: routedMem.routedSkills,
      messages,
      pendingCalls: [],
      cliSessionId: cp.cli_session_id ?? undefined,
      routineRunId: freshRun.routine_run_id ?? null,
      matterId,
    };

    await driveRunSegment(state, bot, route, systemPrefix, '', { isRoutine: Boolean(freshRun.routine_run_id) });
  });
}

async function driveRunSegment(
  state: ActiveRunState,
  bot: any,
  initialRoute: ResolvedModelRoute,
  systemPrefix: string,
  dynamicContext: string,
  meta: { isRoutine?: boolean; trigger?: RunTrigger } = {},
): Promise<void> {
  const { botId, userId, runId } = state;
  activeRuns.set(botId, state);
  activeRunsById.set(runId, state);
  setLive(botId, { isRunning: true, activity: { kind: 'thinking', since: now() }, awaiting: null, startedAt: now(), caption: null, steps: state.stepCounter });
  emitRunUpdate(userId, botId, runId, 'running');

  const limits = getUsageLimits(userId);
  const tools = await buildUnifiedTools(userId, botId, { matterId: state.matterId });
  const toolRowByCallId = new Map<string, number>();

  let msgSeq: number | null = null;
  let text = '';
  let lastFlush = 0;
  let wroteText = false;
  let finalStatus: 'completed' | 'waiting_approval' | 'failed' | 'cancelled' = 'completed';
  let finalError: string | null = null;
  let currentRoute: ResolvedModelRoute = initialRoute;

  const activeMatterForGuard = state.matterId ? getMatter(userId, state.matterId) : null;
  const triggerPromptForGuard = meta.trigger ? triggerTextForRun(meta.trigger) : '';

  const applyLegalGuardOnText = (rawText: string) => {
    const citationAudit =
      state.matterId && rawText.trim()
        ? scanAssistantMessageCitations(rawText, state.matterId)
        : undefined;
    if (!state.matterId || !rawText.trim()) {
      return { text: rawText, citationAudit };
    }
    const unverified = (citationAudit ?? [])
      .filter((c) => c.status === 'unverified')
      .map((c) => c.raw || c.canonical);
    const guarded = applyLegalResponseSafetyGuard({
      responseText: rawText,
      userPrompt: triggerPromptForGuard,
      workspaceMode: activeMatterForGuard?.workspaceMode ?? null,
      unverifiedCitationsFromAudit: unverified,
    });
    if (guarded.modified) {
      recordLegalAudit({
        userId,
        botId,
        matterId: state.matterId,
        actor: 'policy',
        action: 'legal:safety_guard_applied',
        detail: {
          runId,
          warnings: guarded.warnings,
          flaggedCitations: guarded.strippedOrFlaggedCitations,
        },
      });
    }
    return { text: guarded.text, citationAudit };
  };

  const flush = (streaming: boolean) => {
    if (meta.isRoutine) return; // Isolate routine chatter from main DM transcript!
    const finalRes = !streaming ? applyLegalGuardOnText(text) : { text, citationAudit: undefined };
    if (!streaming) text = finalRes.text;
    const citationAudit = finalRes.citationAudit;
    const b: MessageBody = {
      type: 'message',
      role: 'assistant',
      text,
      streaming,
      ...(citationAudit && citationAudit.length > 0 ? { citationAudit } : {}),
    };
    if (msgSeq === null) msgSeq = appendRow(botId, 'message', b, { matterId: state.matterId }).seq;
    else updateRow(botId, msgSeq, b);
    lastFlush = Date.now();
  };
  const closeMessage = () => {
    if (msgSeq === null) return;
    if (text.trim()) {
      flush(false);
      db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(botId);
    } else {
      updateRow(botId, msgSeq, { type: 'message', role: 'assistant', text: '', streaming: false });
    }
    msgSeq = null;
    text = '';
  };

  try {
    // Allow 1 automatic fallback pass if primary route exhausts quota
    for (let attempt = 0; attempt < 2; attempt++) {
      state.runtimeId = currentRoute.runtimeId;
      const runtime = runtimeFor(currentRoute.runtimeId);
      let shouldFallback = false;

      const stream = runtime.runSegment({
        runId,
        botId,
        userId,
        systemPrefix,
        dynamicContext: attempt === 0 ? dynamicContext : '',
        messages: state.messages,
        cliSessionId: state.cliSessionId,
        tools,
        modelRoute: currentRoute,
        effort: (bot.effort ?? 'medium') as any,
        maxSteps: limits.maxStepsPerRun,
        budgetUsd: limits.maxUsdPerRun,
        signal: state.ctrl.signal,
        drainInbox: (step) => drainRunInbox(runId, step),
        onMessagesUpdate: (msgs) => {
          state.messages = msgs;
        },
        checkBudget: (step) =>
          checkSpendBudget({
            userId,
            botId,
            runId,
            step: Math.max(step, state.stepCounter),
            runCostUsd: state.costUsd,
            runTokens: state.inputTokens + state.outputTokens,
            costEstimated: state.costEstimated,
          }),
        executeTool: async ({ callId, name, args, step }) => {
          const seq = ++state.stepCounter;
          const stepId = newId('stp');
          const rowSeq = toolRowByCallId.get(callId) ?? null;

          // Structural Supervised Dry-Run interception: ZERO external/persistent mutations ever fire!
          if (state.isDryRun && shouldSimulateInDryRun(name)) {
            const sim = simulateDryRunToolCall({
              userId,
              botId,
              toolName: name,
              args,
              taintLevel: state.taintLevel,
            });
            state.simulatedActions = state.simulatedActions ?? [];
            state.simulatedActions.push(sim.action);
            db.prepare(
              `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,result_summary,result_output,dispatch_state,taint_level,duration_ms,created_at)
               VALUES (?,?,?,?,?,?,'Dry-run simulated',?,'completed',?,0,?)`,
            ).run(stepId, runId, seq, callId, name, formatFullArgsJson(args), clipOutput(sim.modelOutput), state.taintLevel, now());
            patchToolCallRow(botId, rowSeq, { status: 'done', summary: `Simulated (${sim.action.category})` });
            return {
              status: 'done',
              output: sim.modelOutput,
              summary: `Simulated (${sim.action.category})`,
              durationMs: 0,
              taintLevel: 0,
            };
          }

          const pol = evaluatePolicy({ userId, botId, toolName: name, args, taintLevel: state.taintLevel });

          if (pol.decision === 'block') {
            db.prepare(
              `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,result_summary,result_output,dispatch_state,taint_level,duration_ms,created_at)
               VALUES (?,?,?,?,?,?,'Blocked by policy','Action blocked by policy.','denied',?,0,?)`,
            ).run(stepId, runId, seq, callId, name, formatFullArgsJson(args), state.taintLevel, now());
            state.approvalDenials++;
            patchToolCallRow(botId, rowSeq, { status: 'denied', summary: 'Blocked by policy' });
            return { status: 'denied', output: 'This action is blocked by user policy. Do not retry.', summary: 'Blocked', durationMs: 0, taintLevel: 0 };
          }

          if (pol.decision === 'ask') {
            db.prepare(
              `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,taint_level,created_at)
               VALUES (?,?,?,?,?,?,'awaiting_approval',?,?)`,
            ).run(stepId, runId, seq, callId, name, formatFullArgsJson(args), state.taintLevel, now());

            const { approvalId } = await createDurableApproval({
              userId,
              botId,
              runId,
              stepId,
              callId,
              toolName: name,
              args,
              rowSeq,
              taintLevel: state.taintLevel,
              matterId: state.matterId,
            });
            state.pendingCalls.push({ callId, stepId, toolName: name, args, approvalId, rowSeq });
            return { status: 'paused', output: '', durationMs: 0, taintLevel: 0, approvalId };
          }

          // Commit 'dispatched' BEFORE invoking tool for crash-safe idempotency
          db.prepare(
            `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,taint_level,created_at)
             VALUES (?,?,?,?,?,?,'dispatched',?,?)`,
          ).run(stepId, runId, seq, callId, name, formatFullArgsJson(args), state.taintLevel, now());

          const t0 = Date.now();
          try {
            const ctx: ToolCtx = {
              userId,
              botId,
              runId,
              delegationBatchId: `delb_${runId}_s${step}`,
              enqueueBotMessage: (fromId, toId, txt, d) => {
                const from = getBotRow(fromId);
                appendRow(
                  toId,
                  'message',
                  { type: 'message', role: 'user', text: txt, from: { kind: 'bot', id: fromId, name: from.name } },
                  { matterId: state.matterId },
                );
                void enqueueRun(toId, {
                  type: 'bot',
                  fromBotId: fromId,
                  fromName: from.name,
                  text: txt,
                  depth: d,
                  sourceTaint: state.taintLevel,
                  ...(state.matterId ? { matterId: state.matterId } : {}),
                });
              },
              enqueueRoomTrigger: (toId, trig) => {
                void enqueueRun(toId, state.matterId ? { ...trig, matterId: state.matterId } : trig);
              },
              enqueueDelegation: (toId, trig) => {
                void enqueueRun(toId, state.matterId ? { ...trig, matterId: state.matterId } : trig);
              },
              depth: state.depth,
              taintLevel: state.taintLevel,
            };
            const r = await runConcreteTool(ctx, name, args, { matterId: state.matterId });
            // Persist full CanLII / A2AJ authority text into matter_citations + evidence/authorities/ BEFORE 16KB clipOutput!
            if (state.matterId && r.ok && isCanlawOrCanliiTool(name)) {
              try {
                captureCanliiToolOutput({
                  matterId: state.matterId,
                  runId,
                  stepId,
                  toolName: name,
                  args,
                  rawOutput: r.output,
                });
              } catch { /* non-fatal citation capture */ }
            }
            if ((name === 'create_skill' || name === 'update_skill') && r.ok) {
              const skName = typeof (args as any)?.new_name === 'string' && (args as any).new_name.trim()
                ? (args as any).new_name.trim()
                : typeof (args as any)?.name === 'string'
                  ? (args as any).name.trim()
                  : '';
              if (skName && !state.usedSkills.includes(skName)) state.usedSkills.push(skName);
            }
            const durationMs = Date.now() - t0;
            const outTaint = outputTaintForTool(name);
            state.taintLevel = escalateTaint(state.taintLevel, outTaint);
            if (!r.ok) state.toolFailures++;
            if (r.endTurn) state.silent = true;

            const safeOutput = outTaint >= TAINT_EXTERNAL_UNTRUSTED ? fenceUntrustedData(name, r.output) : r.output;
            db.prepare("UPDATE run_steps SET dispatch_state=?, result_summary=?, result_output=?, taint_level=?, duration_ms=? WHERE id=?")
              .run(r.ok ? 'completed' : 'error', r.summary ?? null, clipOutput(r.output), state.taintLevel, durationMs, stepId);
            patchToolCallRow(botId, rowSeq, { status: r.ok ? 'done' : 'error', summary: r.summary });

            return {
              status: r.ok ? 'done' : 'error',
              output: safeOutput,
              summary: r.summary,
              durationMs,
              taintLevel: outTaint,
              endTurn: r.endTurn,
            };
          } catch (e: any) {
            const durationMs = Date.now() - t0;
            const msg = String(e?.message ?? e);
            state.toolFailures++;
            db.prepare("UPDATE run_steps SET dispatch_state='error', result_summary=?, result_output=?, duration_ms=? WHERE id=?")
              .run(msg.slice(0, 200), clipOutput(msg), durationMs, stepId);
            patchToolCallRow(botId, rowSeq, { status: 'error', summary: msg.slice(0, 200) });
            return { status: 'error', output: `Tool error: ${msg}`, summary: msg.slice(0, 200), durationMs, taintLevel: 0 };
          }
        },
      });

      for await (const ev of stream) {
        switch (ev.type) {
          case 'text_delta': {
            if (state.silent) break;
            const piece = text ? ev.text : ev.text.trimStart();
            if (!piece) break;
            text += piece;
            wroteText = true;
            if (!meta.isRoutine && (msgSeq === null || Date.now() - lastFlush > 120)) {
              if (msgSeq === null) setLive(botId, { activity: { kind: 'working', since: now() } });
              flush(true);
            }
            break;
          }
          case 'reasoning_delta': {
            const line = ev.text.trim().split('\n').pop()?.slice(0, 84);
            if (line) setLive(botId, { caption: line });
            break;
          }
          case 'tool_start': {
            closeMessage();
            const act = activityFor(ev.name);
            if (!meta.isRoutine) {
              const row = appendRow(
                botId,
                'tool-call',
                {
                  type: 'tool-call',
                  callId: ev.callId,
                  name: ev.name,
                  label: act.label,
                  status: 'running',
                  args: ev.args,
                } satisfies ToolCallBody,
                { matterId: state.matterId },
              );
              toolRowByCallId.set(ev.callId, row.seq);
            }
            const kind: ActivityKind = ev.name === 'send_to_bot' ? 'messaging_named' : act.kind;
            setLive(botId, { isRunning: true, activity: { kind, detail: act.detail, since: now() }, steps: state.stepCounter + 1, caption: null });
            break;
          }
          case 'tool_result': {
            state.taintLevel = escalateTaint(state.taintLevel, ev.taintLevel);
            const rowSeq = toolRowByCallId.get(ev.callId) ?? null;
            if (rowSeq !== null) {
              const rowStatus: ToolCallBody['status'] =
                ev.status === 'paused'
                  ? 'awaiting-approval'
                  : ev.status === 'denied'
                    ? 'denied'
                    : ev.status === 'error'
                      ? 'error'
                      : 'done';
              patchToolCallRow(botId, rowSeq, {
                status: rowStatus,
                ...(ev.summary ? { summary: ev.summary } : {}),
              });
            }
            if (ev.status !== 'paused') {
              setLive(botId, { activity: { kind: 'thinking', since: now() } });
              void captureAutoKeyframe(runId, botId, state.stepCounter, ev.summary ?? `Step #${state.stepCounter}`).catch(() => {});
            }
            break;
          }
          case 'cli_session': {
            state.cliSessionId = ev.sessionId;
            break;
          }
          case 'usage': {
            state.inputTokens += ev.inputTokens;
            state.outputTokens += ev.outputTokens;
            state.cacheReadTokens += ev.cacheReadTokens;
            state.cacheWriteTokens += ev.cacheWriteTokens;
            state.costUsd += ev.costUsd;
            if (ev.estimated) state.costEstimated = true;
            db.prepare('UPDATE bots SET context_used_tokens=?, context_window=? WHERE id=?')
              .run(ev.inputTokens + ev.outputTokens, currentRoute.contextWindow || 128_000, botId);
            break;
          }
          case 'compacted': {
            db.prepare('UPDATE bots SET context_used_tokens=?, context_window=? WHERE id=?')
              .run(ev.usedTokens, ev.contextWindow, botId);
            break;
          }
          case 'paused_for_approval': {
            closeMessage();
            finalStatus = 'waiting_approval';
            const pausedRowSeq = toolRowByCallId.get(ev.callId) ?? null;
            if (pausedRowSeq !== null) {
              patchToolCallRow(botId, pausedRowSeq, { status: 'awaiting-approval' });
            }

            // Reconcile against any existing checkpoint (e.g. CLI segment already checkpointed and resolved by resolveApprovalCas)
            // and any early approvals resolved during a parallel batch before run_checkpoints existed.
            const cpPrep = await withRunCheckpointLock(runId, async () => {
              const existingCp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(runId) as any;
              const freshRun = db.prepare('SELECT status FROM runs WHERE id=?').get(runId) as any;

              // If CLI checkpoint was already committed and subsequently consumed/cleared, or run is already terminal, skip.
              if (
                (state.cliCheckpointCommitted && !existingCp) ||
                (freshRun && freshRun.status !== 'running' && freshRun.status !== 'waiting_approval')
              ) {
                return {
                  skipWaitUpdate: true,
                  earlyApproved: [] as {
                    approvalId: string;
                    callId: string;
                    stepId: string;
                    toolName: string;
                    rowSeq: number | null;
                    execArgs: unknown;
                  }[],
                  allResolvedAlready: false,
                  alreadyResumedByCas: true,
                  anyDenied: false,
                };
              }

              let existingPending: PendingCallRecord[] = [];
              let existingMessages: RuntimeMessage[] = [];
              if (existingCp) {
                try { existingPending = JSON.parse(existingCp.pending_calls_json ?? '[]'); } catch { /* empty */ }
                try { existingMessages = JSON.parse(existingCp.messages_json ?? '[]'); } catch { /* empty */ }
                state.taintLevel = Math.max(state.taintLevel, Number(existingCp.taint_level ?? 0)) as TaintLevel;
              }

              const existingByApprovalId = new Map(existingPending.map((p) => [p.approvalId, p]));
              const mergedPendingMap = new Map<string, PendingCallRecord>(existingPending.map((p) => [p.approvalId, p]));
              for (const p of state.pendingCalls) {
                if (!mergedPendingMap.has(p.approvalId)) {
                  mergedPendingMap.set(p.approvalId, p);
                }
              }
              const mergedPending = [...mergedPendingMap.values()];
              const baseMessages = existingCp && existingMessages.length > 0 ? [...existingMessages] : [...state.messages];

              // If an existing checkpoint already has every call resolved, resolveApprovalCas already executed & triggered resume!
              const existingAllResolved =
                Boolean(existingCp) &&
                existingPending.length > 0 &&
                existingPending.every((p) => p.resolved) &&
                mergedPending.length === existingPending.length;
              if (existingAllResolved) {
                if (state.cliSessionId && !existingCp.cli_session_id) {
                  db.prepare('UPDATE run_checkpoints SET cli_session_id=COALESCE(cli_session_id, ?), updated_at=? WHERE run_id=?')
                    .run(state.cliSessionId, now(), runId);
                }
                return {
                  skipWaitUpdate: false,
                  earlyApproved: [] as {
                    approvalId: string;
                    callId: string;
                    stepId: string;
                    toolName: string;
                    rowSeq: number | null;
                    execArgs: unknown;
                  }[],
                  allResolvedAlready: false,
                  alreadyResumedByCas: true,
                  anyDenied: existingPending.some((p) => p.status === 'denied'),
                };
              }

              const earlyApproved: {
                approvalId: string;
                callId: string;
                stepId: string;
                toolName: string;
                rowSeq: number | null;
                execArgs: unknown;
              }[] = [];

              for (const p of mergedPending) {
                const existing = existingByApprovalId.get(p.approvalId);
                if (existing?.resolved || p.resolved) {
                  p.resolved = true;
                  p.status = existing?.status ?? p.status;
                  p.output = existing?.output ?? p.output;
                  continue;
                }

                const apRow = db.prepare('SELECT status, edited_args_json FROM approvals WHERE id=?').get(p.approvalId) as any;
                if (!apRow || apRow.status === 'pending') continue;

                const stepRow = p.stepId
                  ? (db.prepare('SELECT dispatch_state FROM run_steps WHERE id=?').get(p.stepId) as any)
                  : null;
                if (stepRow && stepRow.dispatch_state !== 'awaiting_approval') {
                  // Already dispatched/completed/denied by resolveApprovalCas
                  continue;
                }

                if (apRow.status === 'denied' || apRow.status === 'expired') {
                  p.resolved = true;
                  p.status = 'denied';
                  p.output = 'The user declined this action. Do not retry it.';
                  if (p.stepId) {
                    db.prepare("UPDATE run_steps SET dispatch_state='denied', result_summary='Not allowed', result_output=? WHERE id=?")
                      .run(p.output, p.stepId);
                  }
                  patchToolCallRow(botId, p.rowSeq, { status: 'denied', summary: 'Not allowed' });
                  baseMessages.push({ role: 'tool', toolCallId: p.callId, toolName: p.toolName, content: p.output });
                } else if (apRow.status === 'allowed' || apRow.status === 'always') {
                  let execArgs = p.args;
                  if (apRow.edited_args_json) {
                    try { execArgs = JSON.parse(apRow.edited_args_json); } catch { /* keep original args */ }
                  }
                  if (p.stepId) {
                    db.prepare("UPDATE run_steps SET dispatch_state='dispatched', args_json=? WHERE id=?")
                      .run(formatFullArgsJson(execArgs), p.stepId);
                  }
                  earlyApproved.push({
                    approvalId: p.approvalId,
                    callId: p.callId,
                    stepId: p.stepId,
                    toolName: p.toolName,
                    rowSeq: p.rowSeq,
                    execArgs,
                  });
                }
              }

              state.pendingCalls = mergedPending;
              state.messages = baseMessages;
              persistCheckpoint(state, currentRoute.runtimeId);
              return {
                skipWaitUpdate: false,
                earlyApproved,
                allResolvedAlready: mergedPending.length > 0 && mergedPending.every((p) => p.resolved),
                alreadyResumedByCas: false,
                anyDenied: mergedPending.some((p) => p.status === 'denied'),
              };
            });

            if (cpPrep.skipWaitUpdate) {
              break;
            }

            let shouldResumeAfterEarly = !cpPrep.alreadyResumedByCas && cpPrep.allResolvedAlready;
            let anyDeniedAfterEarly = cpPrep.anyDenied;

            if (cpPrep.earlyApproved.length > 0) {
              const earlyResults: {
                approvalId: string;
                callId: string;
                toolName: string;
                status: 'done' | 'error';
                output: string;
              }[] = [];

              for (const item of cpPrep.earlyApproved) {
                patchToolCallRow(botId, item.rowSeq, { status: 'running' });
                const t0 = Date.now();
                try {
                  const ctx: ToolCtx = {
                    userId,
                    botId,
                    enqueueBotMessage: (fromId, toId, txt, d) => {
                      const from = getBotRow(fromId);
                      appendRow(
                        toId,
                        'message',
                        { type: 'message', role: 'user', text: txt, from: { kind: 'bot', id: fromId, name: from.name } },
                        { matterId: state.matterId },
                      );
                      void enqueueRun(toId, {
                        type: 'bot',
                        fromBotId: fromId,
                        fromName: from.name,
                        text: txt,
                        depth: d,
                        sourceTaint: state.taintLevel,
                        ...(state.matterId ? { matterId: state.matterId } : {}),
                      });
                    },
                    enqueueRoomTrigger: (toId, trig) => {
                      void enqueueRun(toId, state.matterId ? { ...trig, matterId: state.matterId } : trig);
                    },
                    enqueueDelegation: (toId, trig) => {
                      void enqueueRun(toId, state.matterId ? { ...trig, matterId: state.matterId } : trig);
                    },
                    runId,
                    delegationBatchId: `delb_${runId}_early`,
                    depth: state.depth,
                    taintLevel: state.taintLevel,
                  };
                  const res = await runConcreteTool(ctx, item.toolName, item.execArgs, { matterId: state.matterId });
                  const durationMs = Date.now() - t0;
                  if (state.matterId && res.ok && isCanlawOrCanliiTool(item.toolName)) {
                    try {
                      captureCanliiToolOutput({
                        matterId: state.matterId,
                        runId,
                        stepId: item.stepId ?? null,
                        toolName: item.toolName,
                        args: item.execArgs,
                        rawOutput: res.output,
                      });
                    } catch { /* non-fatal citation capture */ }
                  }
                  if (item.stepId) {
                    db.prepare("UPDATE run_steps SET dispatch_state=?, result_summary=?, result_output=?, duration_ms=? WHERE id=?")
                      .run(res.ok ? 'completed' : 'error', res.summary ?? null, clipOutput(res.output), durationMs, item.stepId);
                  }
                  patchToolCallRow(botId, item.rowSeq, { status: res.ok ? 'done' : 'error', summary: res.summary });
                  earlyResults.push({
                    approvalId: item.approvalId,
                    callId: item.callId,
                    toolName: item.toolName,
                    status: res.ok ? 'done' : 'error',
                    output: res.output,
                  });
                } catch (e: any) {
                  const msg = String(e?.message ?? e);
                  const errOut = `Tool error: ${msg}`;
                  if (item.stepId) {
                    db.prepare("UPDATE run_steps SET dispatch_state='error', result_summary=?, result_output=?, duration_ms=? WHERE id=?")
                      .run(msg.slice(0, 200), clipOutput(errOut), Date.now() - t0, item.stepId);
                  }
                  patchToolCallRow(botId, item.rowSeq, { status: 'error', summary: msg.slice(0, 200) });
                  earlyResults.push({
                    approvalId: item.approvalId,
                    callId: item.callId,
                    toolName: item.toolName,
                    status: 'error',
                    output: errOut,
                  });
                }
              }

              const committedEarly = await withRunCheckpointLock(runId, async () => {
                const cp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(runId) as any;
                if (!cp) return { allDone: false, anyDenied: false };
                let pendingCalls: PendingCallRecord[] = [];
                let messages: RuntimeMessage[] = [];
                try { pendingCalls = JSON.parse(cp.pending_calls_json ?? '[]'); } catch { /* empty */ }
                try { messages = JSON.parse(cp.messages_json ?? '[]'); } catch { /* empty */ }
                let nextTaint = (cp.taint_level ?? 0) as TaintLevel;

                for (const er of earlyResults) {
                  const target = pendingCalls.find((p) => p.approvalId === er.approvalId);
                  if (!target || target.resolved) continue;
                  target.resolved = true;
                  target.status = er.status;
                  target.output = er.output;
                  const outTaint = outputTaintForTool(er.toolName);
                  const content = outTaint >= TAINT_EXTERNAL_UNTRUSTED
                    ? fenceUntrustedData(er.toolName, er.output)
                    : er.output;
                  messages.push({ role: 'tool', toolCallId: er.callId, toolName: er.toolName, content });
                  nextTaint = escalateTaint(nextTaint, outTaint);
                  if (target.stepId) {
                    db.prepare('UPDATE run_steps SET taint_level=MAX(COALESCE(taint_level,0), ?) WHERE id=?')
                      .run(nextTaint, target.stepId);
                  }
                }

                state.taintLevel = escalateTaint(state.taintLevel, nextTaint);
                db.prepare('UPDATE run_checkpoints SET messages_json=?, pending_calls_json=?, taint_level=?, updated_at=? WHERE run_id=?')
                  .run(JSON.stringify(messages), JSON.stringify(pendingCalls), nextTaint, now(), runId);
                return {
                  allDone: pendingCalls.length > 0 && pendingCalls.every((p) => p.resolved),
                  anyDenied: pendingCalls.some((p) => p.status === 'denied'),
                };
              });

              shouldResumeAfterEarly = committedEarly.allDone;
              anyDeniedAfterEarly = committedEarly.anyDenied;
            }

            db.prepare(
              `UPDATE runs SET status='waiting_approval', taint_level=?, served_provider=?, served_model=?,
                 input_tokens=?, output_tokens=?, cache_read_tokens=?, cache_write_tokens=?, cost_usd=?, cost_estimated=?, steps=?
               WHERE id=?`,
            ).run(
              state.taintLevel,
              currentRoute.providerId,
              currentRoute.modelId,
              state.inputTokens,
              state.outputTokens,
              state.cacheReadTokens,
              state.cacheWriteTokens,
              state.costUsd,
              state.costEstimated ? 1 : 0,
              state.stepCounter,
              runId,
            );
            emitRunUpdate(userId, botId, runId, 'waiting_approval');
            if (shouldResumeAfterEarly) {
              void resumeCheckpointedRun(runId, { denied: anyDeniedAfterEarly });
            }
            break;
          }
          case 'completed': {
            closeMessage();
            finalStatus = 'completed';
            if (ev.finalText && !wroteText && !state.silent && !meta.isRoutine) {
              const guardedFinal = applyLegalGuardOnText(ev.finalText);
              const citationAudit = guardedFinal.citationAudit;
              appendRow(
                botId,
                'message',
                {
                  type: 'message',
                  role: 'assistant',
                  text: guardedFinal.text,
                  streaming: false,
                  ...(citationAudit && citationAudit.length > 0 ? { citationAudit } : {}),
                },
                { matterId: state.matterId },
              );
              db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(botId);
              wroteText = true;
            }
            if (meta.isRoutine && state.routineRunId) {
              const summary = (ev.finalText || text || 'Completed cleanly.').trim().slice(0, 600);
              db.prepare("UPDATE routine_runs SET status='completed', summary=?, dm_notified=?, finished_at=? WHERE id=?")
                .run(summary, state.silent ? 0 : 1, now(), state.routineRunId);
              if (!state.silent && summary) {
                const rName = meta.trigger?.type === 'routine' ? meta.trigger.name : 'Routine';
                appendRow(
                  botId,
                  'event',
                  { type: 'event', event: 'routine-run', text: `${rName}: ${summary.slice(0, 260)}`, ref: state.routineRunId },
                  { matterId: state.matterId },
                );
                db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(botId);
              }
            }
            break;
          }
          case 'failed': {
            if (ev.quotaExhausted && currentRoute.fallback && attempt === 0) {
              const fb = currentRoute.fallback;
              const fbMatter = state.matterId ? getMatterById(state.matterId) : null;
              const fbCheck = assertPrivacyTierModelRoute(userId, fbMatter, fb);
              if (fbCheck.allowed) {
                shouldFallback = true;
                state.retries++;
                currentRoute = { ...fb };
                (currentRoute as any).disablePromptCache = fbCheck.disablePromptCache;
                if (!meta.isRoutine) {
                  appendRow(
                    botId,
                    'notice',
                    {
                      type: 'notice',
                      text: `Switched to fallback provider ${fb.providerId} (${fb.modelId}) after rate limit.`,
                      tone: 'info',
                    },
                    { matterId: state.matterId },
                  );
                }
                break;
              }
            }
            closeMessage();
            finalStatus = state.ctrl.signal.aborted ? 'cancelled' : 'failed';
            finalError = ev.error;
            if (!meta.isRoutine) {
              appendRow(
                botId,
                'notice',
                {
                  type: 'notice',
                  text: finalStatus === 'cancelled' ? 'Stopped.' : `Run failed: ${ev.error}`,
                  tone: finalStatus === 'cancelled' ? 'info' : 'error',
                },
                { matterId: state.matterId },
              );
            }
            break;
          }
        }
      }

      if (!shouldFallback) break;
    }
  } catch (e: any) {
    closeMessage();
    finalStatus = state.ctrl.signal.aborted ? 'cancelled' : 'failed';
    finalError = String(e?.message ?? e);
    if (!meta.isRoutine) {
      appendRow(
        botId,
        'notice',
        {
          type: 'notice',
          text: finalStatus === 'cancelled' ? 'Stopped.' : `Something went wrong: ${finalError}`,
          tone: finalStatus === 'cancelled' ? 'info' : 'error',
        },
        { matterId: state.matterId },
      );
    }
  } finally {
    closeMessage();
    if (activeRuns.get(botId) === state) activeRuns.delete(botId);
    activeRunsById.delete(runId);

    if (finalStatus !== 'waiting_approval') {
      const finishedAt = now();
      if (finalStatus === 'failed' || finalStatus === 'cancelled') {
        for (const seq of toolRowByCallId.values()) {
          const row = getRow(botId, seq);
          if (row?.body.type === 'tool-call' && row.body.status === 'running') {
            patchToolCallRow(botId, seq, {
              status: 'error',
              summary: finalStatus === 'cancelled' ? 'Stopped' : 'Did not finish',
            });
          }
        }
      }
      db.prepare(
        `UPDATE runs SET status=?, taint_level=?, served_provider=?, served_model=?,
           input_tokens=?, output_tokens=?, cache_read_tokens=?, cache_write_tokens=?,
           cost_usd=?, cost_estimated=?, steps=?, error=?, finished_at=?
         WHERE id=?`,
      ).run(
        finalStatus,
        state.taintLevel,
        currentRoute.providerId,
        currentRoute.modelId,
        state.inputTokens,
        state.outputTokens,
        state.cacheReadTokens,
        state.cacheWriteTokens,
        state.costUsd,
        state.costEstimated ? 1 : 0,
        state.stepCounter,
        finalError,
        finishedAt,
        runId,
      );
      if (state.routineRunId && finalStatus !== 'completed') {
        db.prepare('UPDATE routine_runs SET status=?, summary=?, finished_at=? WHERE id=?')
          .run(finalStatus, finalError?.slice(0, 300) ?? finalStatus, finishedAt, state.routineRunId);
      }
      if (state.isDryRun && state.routineId) {
        recordRoutineDryRun({
          userId,
          botId,
          routineId: state.routineId,
          routineName: state.routineName || 'Routine',
          runId,
          estimatedCostUsd: state.costUsd,
          simulatedActions: state.simulatedActions ?? [],
          ok: finalStatus === 'completed',
          error: finalError,
        });
      } else if (meta.isRoutine && state.routineId) {
        recordRoutineReliabilityOutcome({
          userId,
          botId,
          routineId: state.routineId,
          runId,
          ok: finalStatus === 'completed',
          error: finalError,
        });
      }
      if (state.delegationId) {
        const finalMsg = [...state.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim())?.content || text || finalError || '(completed)';
        settleDelegation({
          delegationId: state.delegationId,
          childRunId: runId,
          ok: finalStatus === 'completed',
          outputText: finalMsg,
          taintLevel: state.taintLevel,
          enqueue: (targetBotId, trig) => {
            void enqueueRun(targetBotId, trig);
          },
        });
      }
      db.prepare('DELETE FROM run_checkpoints WHERE run_id=?').run(runId);
      // Persist DVR Replay & Fork snapshot for completed/failed runs (pruned by retention sweep)
      saveRunSnapshot(runId, state.messages, state.taintLevel);

      // Export pre-redacted NDJSON spool for Ali Memory self-evolution pipeline
      const spoolTurns: SpoolTurn[] = state.messages.slice(-30).map((m) => ({
        role: m.role,
        text: m.content,
        ...(m.toolName ? { toolName: m.toolName } : {}),
      }));
      const runMeta = db.prepare('SELECT trigger_kind FROM runs WHERE id=?').get(runId) as { trigger_kind?: string } | undefined;
      writeRunSpool({
        run_id: runId,
        bot_id: botId,
        matter_id: state.matterId,
        trigger_kind: String(runMeta?.trigger_kind ?? (meta.isRoutine ? 'routine' : 'user')),
        status: finalStatus,
        served_provider: currentRoute.providerId,
        served_model: currentRoute.modelId,
        started_at: state.startedAt,
        finished_at: finishedAt,
        turns: spoolTurns,
        tool_failures: state.toolFailures,
        retries: state.retries,
        take_control_interventions: state.takeControlInterventions,
        draft_card_edits: state.draftCardEdits,
        approval_denials: state.approvalDenials,
        used_skills: state.usedSkills,
      });

      setLive(botId, { isRunning: false, activity: null, awaiting: null, startedAt: null, caption: null });
      emitRunUpdate(userId, botId, runId, finalStatus, finalError ?? undefined);
      if (finalStatus === 'completed' && meta.trigger?.type === 'system' && meta.trigger.text.startsWith('[check-in]')) {
        noteCheckinOutcome(userId, wroteText && !state.silent);
      }
    }
    emitBot(botId);
  }
}
