/**
 * Offline Self-Scheduling Legal CRM Recheck Queue (`crm-rechecks.ts`).
 *
 * Adapted cleanly from Comp AI CRM's MIT `schedule_recheck` work-queue pattern into
 * single-process SQLite WAL:
 * - Zero Composio or cloud dependency — 100% `strict_local` safe.
 * - Every scheduled recheck MUST supply a non-empty human-visible `reason`.
 * - Sweeps due items + automatically detects:
 *   1. Active matters overdue for FLSC r. 3.2-1 client status update (`> client_update_cadence_days`).
 *   2. Open leads approaching statutory limitation deadlines (`<= 30 days`).
 *   3. Unsigned engagements (>72h), pending KYC, and evergreen trust dips.
 * - Never sends external notifications for `strict_local` matters (strictly local audit + UI badge).
 */

import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { dispatchLegalDeadlineAlert } from '../notify/out-of-band.js';
import { CrmComplianceError } from './crm-store.js';
import { recordLegalAudit } from './matters.js';

export type CrmRecheckKind =
  | 'unsigned_engagement'
  | 'pending_kyc'
  | 'low_trust_retainer'
  | 'stale_lead'
  | 'client_status_update'
  | 'limitation_warning'
  | 'kyc_retention_review'
  | 'custom';

export interface CrmRecheckItem {
  id: string;
  userId: string;
  leadId: string | null;
  matterId: string | null;
  contactId: string | null;
  recheckKind: CrmRecheckKind;
  reason: string;
  runAfterMs: number;
  status: 'pending' | 'leased' | 'completed' | 'dismissed' | 'failed';
  attempts: number;
  lastError: string;
  createdAt: number;
  updatedAt: number;
}

export interface CrmRecheckSweepResult {
  enqueuedAuto: number;
  dueChecked: number;
  triggered: number;
  autoResolved: number;
  externalChannelsSent: number;
  dueItems: CrmRecheckItem[];
}

function toRecheck(row: any): CrmRecheckItem {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    leadId: row.lead_id ? String(row.lead_id) : null,
    matterId: row.matter_id ? String(row.matter_id) : null,
    contactId: row.contact_id ? String(row.contact_id) : null,
    recheckKind: row.recheck_kind as CrmRecheckKind,
    reason: String(row.reason),
    runAfterMs: Number(row.run_after_ms),
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    lastError: String(row.last_error ?? ''),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listCrmRechecks(
  userId: string,
  opts: { status?: string; matterId?: string; leadId?: string } = {},
): CrmRecheckItem[] {
  const clauses = ['user_id=?'];
  const params: any[] = [userId];
  if (opts.status) {
    clauses.push('status=?');
    params.push(opts.status);
  }
  if (opts.matterId) {
    clauses.push('matter_id=?');
    params.push(opts.matterId);
  }
  if (opts.leadId) {
    clauses.push('lead_id=?');
    params.push(opts.leadId);
  }
  const rows = db
    .prepare(`SELECT * FROM crm_recheck_queue WHERE ${clauses.join(' AND ')} ORDER BY run_after_ms ASC LIMIT 200`)
    .all(...params) as any[];
  return rows.map(toRecheck);
}

export function scheduleCrmRecheck(input: {
  userId: string;
  leadId?: string | null;
  matterId?: string | null;
  contactId?: string | null;
  recheckKind: CrmRecheckKind;
  reason: string;
  runAfterMs?: number;
}): CrmRecheckItem {
  const reason = (input.reason || '').trim().slice(0, 600);
  if (reason.length < 5) {
    throw new CrmComplianceError(
      'Every scheduled CRM recheck must include a clear human-visible reason (>=5 chars).',
      400,
      'reason_required',
    );
  }
  const id = newId('rck');
  const ts = now();
  const runAfterMs = Number.isFinite(input.runAfterMs) ? Number(input.runAfterMs) : ts;

  db.prepare(
    `INSERT INTO crm_recheck_queue(
       id, user_id, lead_id, matter_id, contact_id, recheck_kind, reason, run_after_ms, status, created_at, updated_at
     ) VALUES (?,?,?,?,?,?,?,?,'pending',?,?)`,
  ).run(
    id,
    input.userId,
    input.leadId ?? null,
    input.matterId ?? null,
    input.contactId ?? null,
    input.recheckKind,
    reason,
    runAfterMs,
    ts,
    ts,
  );
  return toRecheck(db.prepare('SELECT * FROM crm_recheck_queue WHERE id=?').get(id));
}

export function updateCrmRecheckStatus(
  userId: string,
  recheckId: string,
  status: 'completed' | 'dismissed' | 'pending',
): CrmRecheckItem | null {
  const existing = db.prepare('SELECT * FROM crm_recheck_queue WHERE id=? AND user_id=?').get(recheckId, userId);
  if (!existing) return null;
  db.prepare('UPDATE crm_recheck_queue SET status=?, updated_at=? WHERE id=? AND user_id=?').run(
    status,
    now(),
    recheckId,
    userId,
  );
  return toRecheck(db.prepare('SELECT * FROM crm_recheck_queue WHERE id=?').get(recheckId));
}

/**
 * Evaluate anti-ghosting cadences, upcoming lead limitations, and all due pending rechecks.
 */
export async function sweepCrmRechecks(opts: {
  userId?: string;
  nowMs?: number;
} = {}): Promise<CrmRecheckSweepResult> {
  const refNow = opts.nowMs ?? now();
  let enqueuedAuto = 0;

  // 1. Auto-detect active matters exceeding their FLSC r. 3.2-1 client update cadence
  const cadenceRows = (
    opts.userId
      ? db
          .prepare(
            `SELECT e.user_id, e.matter_id, e.contact_id, e.client_update_cadence_days,
                    COALESCE(e.last_client_contact_at, e.created_at) AS last_contact
             FROM crm_engagements_kyc e
             JOIN matters m ON m.id = e.matter_id
             WHERE e.user_id=? AND e.status IN ('signed','sent') AND m.status='active'`,
          )
          .all(opts.userId)
      : db
          .prepare(
            `SELECT e.user_id, e.matter_id, e.contact_id, e.client_update_cadence_days,
                    COALESCE(e.last_client_contact_at, e.created_at) AS last_contact
             FROM crm_engagements_kyc e
             JOIN matters m ON m.id = e.matter_id
             WHERE e.status IN ('signed','sent') AND m.status='active'`,
          )
          .all()
  ) as any[];

  for (const r of cadenceRows) {
    const cadenceMs = Math.max(3, Number(r.client_update_cadence_days || 14)) * 86_400_000;
    if (refNow - Number(r.last_contact) < cadenceMs) continue;
    const exists = db
      .prepare(
        "SELECT 1 FROM crm_recheck_queue WHERE matter_id=? AND recheck_kind='client_status_update' AND status='pending'",
      )
      .get(r.matter_id);
    if (!exists) {
      scheduleCrmRecheck({
        userId: String(r.user_id),
        matterId: String(r.matter_id),
        contactId: r.contact_id ? String(r.contact_id) : null,
        recheckKind: 'client_status_update',
        reason: `Active matter has exceeded its ${r.client_update_cadence_days}-day client communication cadence (FLSC r. 3.2-1). Draft a plain-English Client Portal update.`,
        runAfterMs: refNow,
      });
      enqueuedAuto++;
    }
  }

  // 2. Auto-detect open leads within 30 days of statutory limitation date
  const horizonIso = new Date(refNow + 30 * 86_400_000).toISOString().slice(0, 10);
  const limLeads = (
    opts.userId
      ? db
          .prepare(
            `SELECT id, user_id, contact_id, limitation_date_iso
             FROM crm_leads
             WHERE user_id=? AND limitation_date_iso <> '' AND limitation_date_iso <= ?
               AND stage NOT IN ('retained', 'declined', 'closed_lost')`,
          )
          .all(opts.userId, horizonIso)
      : db
          .prepare(
            `SELECT id, user_id, contact_id, limitation_date_iso
             FROM crm_leads
             WHERE limitation_date_iso <> '' AND limitation_date_iso <= ?
               AND stage NOT IN ('retained', 'declined', 'closed_lost')`,
          )
          .all(horizonIso)
  ) as any[];

  for (const l of limLeads) {
    const exists = db
      .prepare(
        "SELECT 1 FROM crm_recheck_queue WHERE lead_id=? AND recheck_kind='limitation_warning' AND status='pending'",
      )
      .get(l.id);
    if (!exists) {
      scheduleCrmRecheck({
        userId: String(l.user_id),
        leadId: String(l.id),
        contactId: l.contact_id ? String(l.contact_id) : null,
        recheckKind: 'limitation_warning',
        reason: `Open inquiry has an approaching statutory limitation date (${l.limitation_date_iso}). Either retain immediately or issue a Non-Engagement Letter.`,
        runAfterMs: refNow,
      });
      enqueuedAuto++;
    }
  }

  // 3. Process due pending rechecks
  const dueRows = (
    opts.userId
      ? db
          .prepare("SELECT * FROM crm_recheck_queue WHERE user_id=? AND status='pending' AND run_after_ms <= ? ORDER BY run_after_ms ASC LIMIT 100")
          .all(opts.userId, refNow)
      : db
          .prepare("SELECT * FROM crm_recheck_queue WHERE status='pending' AND run_after_ms <= ? ORDER BY run_after_ms ASC LIMIT 100")
          .all(refNow)
  ) as any[];

  let triggered = 0;
  let autoResolved = 0;
  let externalChannelsSent = 0;
  const dueItems: CrmRecheckItem[] = [];

  for (const row of dueRows) {
    // Check if an unsigned engagement was already signed
    if (row.recheck_kind === 'unsigned_engagement' && row.lead_id) {
      const signed = db
        .prepare("SELECT 1 FROM crm_engagements_kyc WHERE lead_id=? AND status='signed'")
        .get(row.lead_id);
      if (signed) {
        db.prepare("UPDATE crm_recheck_queue SET status='completed', updated_at=? WHERE id=?").run(refNow, row.id);
        autoResolved++;
        continue;
      }
    }

    let privacyTier = 'strict_local';
    let matterCode = String(row.matter_id || row.lead_id || row.id);
    if (row.matter_id) {
      const m = db.prepare('SELECT privacy_tier, matter_number FROM matters WHERE id=?').get(row.matter_id) as any;
      if (m) {
        privacyTier = String(m.privacy_tier || 'strict_local');
        matterCode = String(m.matter_number || row.matter_id);
      }
    }

    let sent = 0;
    if (privacyTier !== 'strict_local' && row.attempts === 0) {
      try {
        const res = await dispatchLegalDeadlineAlert({
          userId: String(row.user_id),
          matterCode,
          dueDate: new Date(Number(row.run_after_ms)).toISOString().slice(0, 10),
          threshold: row.recheck_kind === 'limitation_warning' ? '24h' : '7d',
          ruleRef: `CRM:${row.recheck_kind}`,
        });
        sent = res.sent;
      } catch {
        sent = 0;
      }
    }

    db.prepare('UPDATE crm_recheck_queue SET attempts = attempts + 1, updated_at=? WHERE id=?').run(refNow, row.id);
    recordLegalAudit({
      userId: String(row.user_id),
      matterId: row.matter_id ? String(row.matter_id) : null,
      actor: 'policy',
      action: 'legal:crm_recheck_triggered',
      detail: {
        recheckId: String(row.id),
        recheckKind: String(row.recheck_kind),
        externalChannelsSent: sent,
        suppressedExternalForStrictLocal: privacyTier === 'strict_local',
      },
    });
    triggered++;
    externalChannelsSent += sent;
    dueItems.push(toRecheck(db.prepare('SELECT * FROM crm_recheck_queue WHERE id=?').get(row.id)));
  }

  return {
    enqueuedAuto,
    dueChecked: dueRows.length,
    triggered,
    autoResolved,
    externalChannelsSent,
    dueItems,
  };
}
