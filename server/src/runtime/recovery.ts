import { db, now } from '../db.js';
import { hub } from '../lib/hub.js';
import { appendRow, emitBot, getBotRow, updateRow } from '../store.js';
import { isNonIdempotentTool, recordAudit } from '../policy/broker.js';

export type RecoverIndeterminateResult =
  | { ok: true; status: string; runId: string; retryRunId?: string | null }
  | { ok: false; status: number; error: string };

/**
 * Called at server boot: inspects any `runs WHERE status = 'running'` left behind by an unclean crash.
 * - Any `run_steps` in `'dispatched'` for a non-idempotent tool transitions to `'indeterminate_after_crash'`
 *   and posts a clear user verification card — NEVER auto-retrying irreversible external actions!
 * - Runs in `'waiting_approval'` remain untouched and resumable via SQLite `run_checkpoints`!
 */
export function recoverStaleRuns(): { indeterminate: number; failed: number; keptWaiting: number } {
  let indeterminate = 0;
  let failed = 0;
  const stale = db.prepare("SELECT * FROM runs WHERE status='running'").all() as any[];

  for (const run of stale) {
    const inFlight = db
      .prepare("SELECT * FROM run_steps WHERE run_id=? AND dispatch_state='dispatched' ORDER BY seq DESC")
      .all(run.id) as any[];
    const nonIdempSteps = inFlight.filter((s) => isNonIdempotentTool(s.tool_name));

    if (nonIdempSteps.length > 0) {
      const markStep = db.prepare("UPDATE run_steps SET dispatch_state='indeterminate_after_crash' WHERE id=?");
      for (const s of nonIdempSteps) {
        markStep.run(s.id);
      }
      const primaryStep = nonIdempSteps[0];
      const toolList = nonIdempSteps.map((s) => s.tool_name).join(', ');
      const msg =
        nonIdempSteps.length === 1
          ? `Server restarted while executing ${primaryStep.tool_name}. Verify whether it succeeded before retrying.`
          : `Server restarted while executing ${nonIdempSteps.length} actions (${toolList}). Verify whether they succeeded before retrying.`;
      db.prepare("UPDATE runs SET status='indeterminate', error=?, finished_at=? WHERE id=?").run(msg, now(), run.id);
      if (getBotRow(run.bot_id)) {
        for (const s of nonIdempSteps) {
          appendRow(run.bot_id, 'card', {
            type: 'card',
            card: 'recovery',
            runId: run.id,
            stepId: s.id,
            tool: s.tool_name,
            fullArgsJson: s.args_json,
            message: `Server restarted while executing ${s.tool_name}. Verify whether it succeeded before retrying.`,
            status: 'pending',
          } as any);
        }
        emitBot(run.bot_id);
      }
      indeterminate++;
    } else {
      db.prepare("UPDATE runs SET status='failed', error='Interrupted by server restart.', finished_at=? WHERE id=?").run(now(), run.id);
      failed++;
    }
  }

  const keptWaiting = (db.prepare("SELECT COUNT(*) n FROM runs WHERE status='waiting_approval'").get() as any)?.n ?? 0;
  if (stale.length || keptWaiting) {
    console.log(`[run-engine] crash recovery: ${indeterminate} indeterminate, ${failed} interrupted, ${keptWaiting} waiting_approval preserved`);
  }
  return { indeterminate, failed, keptWaiting };
}

/**
 * Resolves an `'indeterminate'` crashed run from RecoveryCard / `POST /api/runs/:id/recover`:
 * - Clears BOTH `runs.status` and `run_steps.dispatch_state` (preserving SQLite CHECK constraints)
 * - Updates matching `RecoveryCard` rows in transcript to `'resolved'`
 * - On `'retry'`, invokes `enqueueRetry` asynchronously
 */
export async function recoverIndeterminateRunWith(
  runId: string,
  action: 'verify' | 'retry',
  opts: { userId?: string },
  enqueueRetry: (botId: string, trigger: any) => Promise<string | null>,
): Promise<RecoverIndeterminateResult> {
  const run = db.prepare('SELECT * FROM runs WHERE id=?').get(runId) as any;
  if (!run || (opts.userId && run.user_id !== opts.userId)) {
    return { ok: false, status: 404, error: 'Run not found.' };
  }
  if (run.status !== 'indeterminate') {
    return { ok: false, status: 409, error: 'Run is not in indeterminate state.' };
  }

  const finishedAt = now();
  db.transaction(() => {
    if (action === 'verify') {
      db.prepare(
        "UPDATE run_steps SET dispatch_state='completed', result_summary=COALESCE(result_summary, 'Verified by user') WHERE run_id=? AND dispatch_state='indeterminate_after_crash'",
      ).run(runId);
      db.prepare("UPDATE runs SET status='completed', error=NULL, finished_at=COALESCE(finished_at, ?) WHERE id=?").run(finishedAt, runId);
    } else {
      db.prepare(
        "UPDATE run_steps SET dispatch_state='error', result_summary=COALESCE(result_summary, 'Interrupted; retried by user') WHERE run_id=? AND dispatch_state='indeterminate_after_crash'",
      ).run(runId);
      db.prepare("UPDATE runs SET status='failed', error='Interrupted; retried by user.', finished_at=COALESCE(finished_at, ?) WHERE id=?").run(
        finishedAt,
        runId,
      );
    }
  })();

  const cardRows = db
    .prepare("SELECT seq, body FROM rows WHERE bot_id=? AND kind='card' ORDER BY seq DESC LIMIT 100")
    .all(run.bot_id) as { seq: number; body: string }[];
  for (const cr of cardRows) {
    try {
      const body = JSON.parse(cr.body);
      if (body?.type === 'card' && body.card === 'recovery' && body.runId === runId && body.status === 'pending') {
        updateRow(run.bot_id, cr.seq, { ...body, status: 'resolved' });
      }
    } catch { /* ignore malformed row */ }
  }

  recordAudit({
    userId: run.user_id,
    botId: run.bot_id,
    runId,
    actor: 'user',
    action: `run:recover_${action}`,
  });
  hub.emit(run.user_id, { type: 'tasks', botId: run.bot_id });
  hub.emit(run.user_id, { type: 'run_update', botId: run.bot_id, runId, status: action === 'verify' ? 'completed' : 'failed' } as any);
  emitBot(run.bot_id);

  if (action === 'retry') {
    if (run.routine_run_id) {
      const rr = db
        .prepare('SELECT rt.id, rt.name, rt.prompt, rt.schedule, rr.trigger_payload_json FROM routine_runs rr JOIN routines rt ON rt.id=rr.routine_id WHERE rr.id=?')
        .get(run.routine_run_id) as any;
      if (rr) {
        let payload: unknown = undefined;
        try { if (rr.trigger_payload_json) payload = JSON.parse(rr.trigger_payload_json); } catch { /* ignore */ }
        void enqueueRetry(run.bot_id, {
          type: 'routine',
          routineId: rr.id,
          name: rr.name,
          prompt: rr.prompt,
          isEvent: String(rr.schedule ?? '').startsWith('event:'),
          triggerPayload: payload,
        });
        return { ok: true, status: 'retried', runId };
      }
    }
    const recentMsgs = db
      .prepare("SELECT body FROM rows WHERE bot_id=? AND kind='message' ORDER BY seq DESC LIMIT 20")
      .all(run.bot_id) as { body: string }[];
    let retryText = 'Retry the interrupted task after checking current state.';
    for (const m of recentMsgs) {
      try {
        const b = JSON.parse(m.body);
        if (b?.type === 'message' && b.role === 'user' && typeof b.text === 'string' && b.text.trim()) {
          retryText = b.text;
          break;
        }
      } catch { /* ignore */ }
    }
    void enqueueRetry(run.bot_id, { type: 'user', text: retryText });
    return { ok: true, status: 'retried', runId };
  }

  return { ok: true, status: 'verified', runId };
}
