import { db, now } from '../db.js';
import { hub } from '../lib/hub.js';
import { LOOKUP_META_TOOLS } from '../composio.js';
import {
  evaluatePolicy,
  isReadOnlyMcpTool,
  recordAudit,
  SAFE_READ_ONLY_TOOLS,
} from '../policy/broker.js';
import { scheduleRoutine, unscheduleRoutine } from '../routines.js';
import { appendRow, getBotRow, toRoutine, updateRow } from '../store.js';
import type { Routine } from '../types.js';
import type { TaintLevel } from './types.js';

/**
 * Structural Supervised Dry-Run Mode & Routine Failure Circuit Breaker:
 * - In `dryRun` / shadow mode, read-only tools execute normally while EVERY side-effecting tool
 *   (own mutations, Composio actions, external MCP calls) is intercepted and simulated with ZERO
 *   external side effects.
 * - Imported/directory routines start in `lifecycle_state = 'dry_run_pending'` (`enabled = 0`) and
 *   cannot be armed until a dry-run completes (or explicit `skipDryRun` override).
 * - Any routine hitting 3 consecutive failed runs trips `lifecycle_state = 'circuit_broken'`,
 *   auto-pauses cron, and notifies the owner + primary Chief of Staff.
 */

export const ROUTINE_FAILURE_BREAKER_THRESHOLD = 3;

export interface SimulatedAction {
  tool: string;
  category: string;
  summary: string;
  args: unknown;
  wouldRequireApproval: boolean;
}

export interface DryRunSummaryReport {
  routineId?: string | null;
  routineName?: string | null;
  runId?: string | null;
  estimatedCostUsd: number;
  simulatedActions: SimulatedAction[];
  verdict: 'ready' | 'warnings' | 'failed';
  notes?: string;
  recordedAt: number;
}

export interface DryRunToolContext {
  botId?: string | null;
  userId?: string | null;
  replayMode?: 'live_shadow' | 'vcr_fixtures';
  vcrFixtures?: Record<string, string>;
  args?: unknown;
  allowReadOnlyMcp?: boolean;
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
}

function primaryArgKeyValues(args: unknown): string[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const rec = args as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ['citation', 'query', 'name', 'text', 'path', 'id', 'court']) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) {
      out.push(v.trim());
    }
  }
  return out;
}

/**
 * Look up a deterministic VCR replay fixture for `(toolName, args)` in `vcrFixtures`.
 * Supports exact `tool:canonicalJson`, `tool:primaryArg`, exact `tool`, and unqualified MCP tool fallbacks.
 */
export function findVcrFixture(
  toolName: string,
  args?: unknown,
  vcrFixtures?: Record<string, string>,
): string | null {
  if (!vcrFixtures) return null;
  const raw = toolName.trim();
  const lower = raw.toLowerCase();
  const argJson = args !== undefined ? stableJson(args) : '';
  const argVals = primaryArgKeyValues(args);

  const prefixes = [raw, lower];
  if (lower.startsWith('mcp__')) {
    const rest = lower.slice(5);
    const sep = rest.indexOf('__');
    if (sep > 0 && sep < rest.length - 2) {
      prefixes.push(rest.slice(sep + 2));
    }
  }

  const candidates: string[] = [];
  for (const p of prefixes) {
    if (argJson) candidates.push(`${p}:${argJson}`);
    for (const v of argVals) {
      candidates.push(`${p}:${v}`);
      candidates.push(`${p}:${v.toLowerCase()}`);
    }
    candidates.push(p);
  }

  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(vcrFixtures, key) && typeof vcrFixtures[key] === 'string') {
      return vcrFixtures[key];
    }
  }
  return null;
}

/**
 * True when a tool has any external or persistent effect and MUST be simulated (never executed) in dry-run mode.
 * Verified read-only MCP tools (via explicit `read_only_tools_json` allowlist) and matched VCR replay fixtures
 * return `false` so shadow/eval runs get real or replayed evidence instead of empty stubs.
 */
export function shouldSimulateInDryRun(toolName: string, ctx?: DryRunToolContext): boolean {
  const lower = toolName.trim().toLowerCase();
  if (SAFE_READ_ONLY_TOOLS.has(lower)) return false;
  if (LOOKUP_META_TOOLS.has(toolName.trim().toUpperCase())) return false;

  if (ctx?.vcrFixtures && findVcrFixture(toolName, ctx.args, ctx.vcrFixtures) !== null) {
    return false;
  }

  if (lower.startsWith('mcp__')) {
    // In deterministic offline VCR replay mode, unmatched MCP calls stay simulated rather than hitting live servers.
    if (ctx?.replayMode === 'vcr_fixtures') return true;
    if (ctx?.botId && ctx.allowReadOnlyMcp !== false && isReadOnlyMcpTool(ctx.botId, lower)) {
      return false;
    }
    return true;
  }

  return true;
}

/** Build a deterministic simulated result and log record for an intercepted dry-run tool call. */
export function simulateDryRunToolCall(opts: {
  userId: string;
  botId: string;
  toolName: string;
  args: unknown;
  taintLevel: TaintLevel;
}): { action: SimulatedAction; modelOutput: string } {
  const decision = evaluatePolicy({
    userId: opts.userId,
    botId: opts.botId,
    toolName: opts.toolName,
    args: opts.args,
    taintLevel: opts.taintLevel,
  });
  const compactArgs = (() => {
    try {
      const s = JSON.stringify(opts.args ?? {});
      return s.length > 260 ? `${s.slice(0, 260)}…` : s;
    } catch {
      return String(opts.args ?? '');
    }
  })();

  const action: SimulatedAction = {
    tool: opts.toolName,
    category: decision.category,
    summary: `${decision.title}${compactArgs && compactArgs !== '{}' ? ` · ${compactArgs}` : ''}`.slice(0, 320),
    args: opts.args ?? {},
    wouldRequireApproval: decision.decision !== 'allow',
  };

  const modelOutput = JSON.stringify({
    dry_run_simulated: true,
    executed: false,
    tool: opts.toolName,
    category: decision.category,
    policy_decision_if_live: decision.decision,
    note: 'Simulated in supervised dry-run mode. No external action or state mutation occurred. Continue summarizing what you would do.',
  });

  return { action, modelOutput };
}

/** Persist dry-run report onto a routine and post a `DryRunCard` to the bot's chat transcript. */
export function recordRoutineDryRun(opts: {
  userId: string;
  botId: string;
  routineId: string;
  routineName: string;
  runId: string;
  estimatedCostUsd: number;
  simulatedActions: SimulatedAction[];
  ok: boolean;
  error?: string | null;
}): DryRunSummaryReport {
  const hasBlocked = opts.simulatedActions.some((a) => a.category === 'shell' || a.category === 'browser');
  const verdict: DryRunSummaryReport['verdict'] = !opts.ok
    ? 'failed'
    : hasBlocked || opts.simulatedActions.length > 5
      ? 'warnings'
      : 'ready';
  const report: DryRunSummaryReport = {
    routineId: opts.routineId,
    routineName: opts.routineName,
    runId: opts.runId,
    estimatedCostUsd: Number(opts.estimatedCostUsd.toFixed(6)),
    simulatedActions: opts.simulatedActions,
    verdict,
    notes: opts.error || undefined,
    recordedAt: now(),
  };

  db.prepare('UPDATE routines SET last_dry_run_json=?, last_error=? WHERE id=?').run(
    JSON.stringify(report),
    opts.error ?? null,
    opts.routineId,
  );

  appendRow(opts.botId, 'card', {
    type: 'card',
    card: 'dry_run',
    routineId: opts.routineId,
    routineName: opts.routineName,
    runId: opts.runId,
    estimatedCostUsd: report.estimatedCostUsd,
    simulatedActions: opts.simulatedActions.map((a) => ({
      tool: a.tool,
      category: a.category,
      summary: a.summary,
      wouldRequireApproval: a.wouldRequireApproval,
    })),
    verdict,
    notes: report.notes,
    status: 'pending',
  });

  recordAudit({
    userId: opts.userId,
    botId: opts.botId,
    runId: opts.runId,
    actor: 'system',
    action: 'routine:dry_run',
    detail: {
      routineId: opts.routineId,
      verdict,
      simulatedCount: opts.simulatedActions.length,
      estimatedCostUsd: report.estimatedCostUsd,
    },
  });

  hub.emit(opts.userId, { type: 'routines', botId: opts.botId });
  return report;
}

/**
 * Track routine run reliability and trip the automatic 3-failure circuit breaker (`circuit_broken`)
 * so broken background routines never silently burn tokens indefinitely.
 */
export function recordRoutineReliabilityOutcome(opts: {
  userId: string;
  botId: string;
  routineId: string;
  runId: string;
  ok: boolean;
  error?: string | null;
}): { tripped: boolean; consecutiveFailures: number } {
  const row = db.prepare('SELECT * FROM routines WHERE id=?').get(opts.routineId) as any;
  if (!row) return { tripped: false, consecutiveFailures: 0 };

  if (opts.ok) {
    db.prepare('UPDATE routines SET consecutive_failures=0, last_error=NULL WHERE id=?').run(opts.routineId);
    hub.emit(opts.userId, { type: 'routines', botId: opts.botId });
    return { tripped: false, consecutiveFailures: 0 };
  }

  const nextFailures = Number(row.consecutive_failures ?? 0) + 1;
  const errMsg = (opts.error || 'Routine run failed').slice(0, 400);
  const tripped = nextFailures >= ROUTINE_FAILURE_BREAKER_THRESHOLD;

  if (tripped) {
    db.prepare(
      "UPDATE routines SET consecutive_failures=?, last_error=?, enabled=0, lifecycle_state='circuit_broken' WHERE id=?",
    ).run(nextFailures, errMsg, opts.routineId);
    unscheduleRoutine(opts.routineId);

    appendRow(opts.botId, 'notice', {
      type: 'notice',
      tone: 'error',
      text: `Circuit breaker paused routine "${row.name}" after ${nextFailures} consecutive failures (${errMsg}). Review or run Self-Heal in Bot Settings → Routines.`,
    });

    // Notify primary Chief of Staff if this is a specialist bot
    const primary = db
      .prepare("SELECT id FROM bots WHERE user_id=? AND is_primary=1 AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0")
      .get(opts.userId) as { id: string } | undefined;
    const botName = getBotRow(opts.botId)?.name ?? opts.botId;
    if (primary && primary.id !== opts.botId) {
      appendRow(primary.id, 'notice', {
        type: 'notice',
        tone: 'warn',
        text: `Fleet Alert: ${botName}'s routine "${row.name}" tripped its circuit breaker (${nextFailures} failures). Last error: ${errMsg}`,
      });
    }

    recordAudit({
      userId: opts.userId,
      botId: opts.botId,
      runId: opts.runId,
      actor: 'policy',
      action: 'routine:circuit_broken',
      detail: { routineId: opts.routineId, name: row.name, consecutiveFailures: nextFailures, lastError: errMsg },
    });
  } else {
    db.prepare('UPDATE routines SET consecutive_failures=?, last_error=? WHERE id=?').run(
      nextFailures,
      errMsg,
      opts.routineId,
    );
  }

  hub.emit(opts.userId, { type: 'routines', botId: opts.botId });
  hub.emit(opts.userId, { type: 'tasks', botId: opts.botId });
  return { tripped, consecutiveFailures: nextFailures };
}

/** Promote a `dry_run_pending`, `paused`, or `circuit_broken` routine to `active` and arm its schedule. */
export function activateRoutine(
  userId: string,
  routineId: string,
  opts: { skipDryRun?: boolean } = {},
): { ok: true; routine: Routine } | { ok: false; error: string } {
  const row = db
    .prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?')
    .get(routineId, userId) as any;
  if (!row) return { ok: false, error: 'Routine not found.' };

  if (row.lifecycle_state === 'dry_run_pending' && !row.last_dry_run_json && !opts.skipDryRun) {
    return {
      ok: false,
      error: 'Supervised dry-run required before activating this routine. Click "Run Dry-Run" first (or pass skipDryRun: true to override).',
    };
  }

  const ts = now();
  db.prepare(
    "UPDATE routines SET enabled=1, lifecycle_state='active', dry_run_verified_at=COALESCE(dry_run_verified_at, ?), consecutive_failures=0, last_error=NULL WHERE id=?",
  ).run(ts, row.id);

  const routine = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(row.id));
  scheduleRoutine(routine);

  // Mark any pending DryRunCard for this routine as activated
  const b = getBotRow(row.bot_id);
  if (b) {
    const cards = db
      .prepare("SELECT seq, body FROM rows WHERE bot_id=? AND generation=? AND kind='card' ORDER BY seq DESC LIMIT 25")
      .all(row.bot_id, b.generation) as { seq: number; body: string }[];
    for (const c of cards) {
      try {
        const body = JSON.parse(c.body);
        if (body.card === 'dry_run' && body.routineId === row.id && body.status === 'pending') {
          updateRow(row.bot_id, c.seq, { ...body, status: 'activated' });
        }
      } catch { /* ignore */ }
    }
  }

  appendRow(row.bot_id, 'event', {
    type: 'event',
    event: 'routine-updated',
    text: `Routine activated: ${routine.name} · ${routine.description}`,
    ref: routine.id,
  });

  recordAudit({
    userId,
    botId: row.bot_id,
    actor: 'user',
    action: 'routine:activate',
    detail: { routineId: routine.id, name: routine.name, skippedDryRun: Boolean(opts.skipDryRun && !row.last_dry_run_json) },
  });

  hub.emit(userId, { type: 'routines', botId: row.bot_id });
  return { ok: true, routine };
}
