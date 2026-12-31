/**
 * Durable RunEngine Shared State, Locks, Run Inbox & Lifecycle Helpers (`run-state.ts`).
 *
 * Extracted from `run-engine.ts` to keep runtime orchestration cohesive and eliminate circular
 * dependencies between approval resolution, MCP dispatch, and segment execution.
 */

import { db, now } from '../db.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';
import { appendRow, emitBot, getBotRow, getRow, setLive, updateRow } from '../store.js';
import type { QuarantinedSummary } from '../policy/broker.js';
import type { ToolCallBody } from '../types.js';
import type { SimulatedAction } from './dry-run.js';
import type { ResolvedModelRoute, RuntimeMessage, TaintLevel } from './types.js';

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

export interface PendingCallRecord {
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

export interface ActiveRunState {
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

export interface McpToolCallResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

export type ResolveApprovalResult =
  | { ok: true; status: string; resumed: boolean }
  | { ok: false; status: number; error: string };

export const DEFAULT_APPROVAL_TTL_MS = 24 * 3600_000;
export const MCP_BLOCKING_APPROVAL_WAIT_MS = 25 * 60_000;

export const botLocks = new Map<string, Promise<void>>();
export const runCheckpointLocks = new Map<string, Promise<void>>();
export const activeRuns = new Map<string, ActiveRunState>(); // keyed by botId
export const activeRunsById = new Map<string, ActiveRunState>(); // keyed by runId
export const blockingApprovalWaiters = new Map<
  string,
  { botId: string; resolve: (d: 'allow' | 'always' | 'deny' | 'expired') => void }
>();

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

export function drainRunInbox(runId: string, step: number): RuntimeMessage[] {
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

export function emitRunUpdate(userId: string, botId: string, runId: string, status: string, summary?: string) {
  hub.emit(userId, { type: 'run_update', botId, runId, status, ...(summary ? { summary } : {}) } as any);
}

export function setCardStatus(botId: string, rowSeq: number | null, approvalId: string, status: string) {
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

export function patchToolCallRow(botId: string, rowSeq: number | null, patch: Partial<ToolCallBody>) {
  if (rowSeq === null) return;
  const row = getRow(botId, rowSeq);
  if (row && row.body.type === 'tool-call') updateRow(botId, rowSeq, { ...row.body, ...patch });
}

export function persistCheckpoint(state: ActiveRunState, runtimeId: string) {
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

export function triggerTextForRun(t: RunTrigger): string {
  switch (t.type) {
    case 'user': return t.text;
    case 'routine': return `[Routine "${t.name}" is running now. Do this:]\n${t.prompt}`;
    case 'bot': return `[Message from ${t.fromName}, another Bot on the team. Reply to them with send_to_bot if they asked you something.]\n${t.text}`;
    case 'system': return `[System notice] ${t.text}`;
  }
}
