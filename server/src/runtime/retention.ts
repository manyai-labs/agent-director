import { db, now } from '../db.js';
import { getRuntimeSettings } from '../runtime-settings.js';
import { pruneDvrArtifacts } from './dvr.js';
import { pruneRunSpool } from './export-spool.js';

export function runRetentionSweepWith(
  expireOverdueApprovals: () => number,
  retentionDays = getRuntimeSettings().retentionDays,
) {
  const ts = now();
  const cutoff = ts - retentionDays * 86_400_000;
  try {
    expireOverdueApprovals();
    const oldRuns = db
      .prepare("SELECT id FROM runs WHERE finished_at IS NOT NULL AND finished_at < ? AND status NOT IN ('running','waiting_approval')")
      .all(cutoff) as { id: string }[];
    db.transaction(() => {
      if (oldRuns.length) {
        const delSteps = db.prepare('DELETE FROM run_steps WHERE run_id=?');
        const delCp = db.prepare('DELETE FROM run_checkpoints WHERE run_id=?');
        const delInb = db.prepare('DELETE FROM run_inbox WHERE run_id=?');
        for (const r of oldRuns) {
          delSteps.run(r.id);
          delCp.run(r.id);
          delInb.run(r.id);
        }
        db.prepare("DELETE FROM runs WHERE finished_at IS NOT NULL AND finished_at < ? AND status NOT IN ('running','waiting_approval')").run(cutoff);
      }
      db.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').run(ts);
      db.prepare("DELETE FROM approvals WHERE status<>'pending' AND COALESCE(resolved_at, created_at) < ?").run(cutoff);
      db.prepare('DELETE FROM routine_runs WHERE finished_at IS NOT NULL AND finished_at < ?').run(cutoff);
      db.prepare("DELETE FROM cdp_recordings WHERE status<>'recording' AND updated_at < ?").run(cutoff);
    })();
    pruneRunSpool(14);
    pruneDvrArtifacts(cutoff);
    db.pragma('incremental_vacuum');
  } catch (e: any) {
    console.warn('[retention] sweep failed:', e?.message ?? e);
  }
}
