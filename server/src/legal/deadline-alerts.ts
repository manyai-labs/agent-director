/**
 * Automated Court-Deadline & Limitation-Period Alert Engine (`deadline-alerts.ts`).
 *
 * Security & Ethics Invariants:
 * - Strictly anonymized outbound notifications: sends ONLY matter code + due date + threshold
 *   (NEVER party names, client names, or privileged facts) to external channels.
 * - `strict_local` matters NEVER transmit to external cloud webhooks/Telegram/Slack; alerts are
 *   still recorded locally in `matter_deadline_alerts_sent`, `audit_log`, and `GET /deadlines/upcoming`.
 * - Deduplicated per `(deadline_id, threshold_key)` across restarts (`14d`, `7d`, `48h`, `24h`, `overdue`).
 */

import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { dispatchLegalDeadlineAlert } from '../notify/out-of-band.js';
import { listAccessibleMatterIdsForUser } from './matter-rbac.js';
import { recordLegalAudit } from './matters.js';

export type DeadlineAlertThreshold = '14d' | '7d' | '48h' | '24h' | 'overdue';

export interface UpcomingDeadlineAlert {
  deadlineId: string;
  matterId: string;
  matterCode: string;
  matterTitle: string;
  jurisdiction: string;
  privacyTier: string;
  title: string;
  ruleRef: string | null;
  dueDate: string;
  daysUntilDue: number;
  threshold: DeadlineAlertThreshold | 'upcoming';
  urgency: 'critical' | 'high' | 'normal';
  alreadyNotified: boolean;
}

export interface DeadlineAlertSweepResult {
  checked: number;
  triggered: number;
  externalChannelsSent: number;
  alerts: UpcomingDeadlineAlert[];
}

function isoDateFromMs(ms: number): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n).toISOString().slice(0, 10);
}

function daysUntilMs(dueAtMs: number, refNowMs: number): number {
  const n = Number(dueAtMs);
  if (!Number.isFinite(n)) return 9999;
  return Math.floor((n - refNowMs) / 86_400_000);
}

export function classifyDeadlineThreshold(daysUntilDue: number): DeadlineAlertThreshold | 'upcoming' {
  if (daysUntilDue < 0) return 'overdue';
  if (daysUntilDue <= 1) return '24h';
  if (daysUntilDue <= 2) return '48h';
  if (daysUntilDue <= 7) return '7d';
  if (daysUntilDue <= 14) return '14d';
  return 'upcoming';
}

function urgencyForThreshold(t: DeadlineAlertThreshold | 'upcoming'): 'critical' | 'high' | 'normal' {
  if (t === 'overdue' || t === '24h') return 'critical';
  if (t === '48h' || t === '7d') return 'high';
  return 'normal';
}

export function listUpcomingDeadlinesForUser(
  userId: string,
  opts: { horizonDays?: number; nowMs?: number } = {},
): UpcomingDeadlineAlert[] {
  const accessible = listAccessibleMatterIdsForUser(userId);
  if (accessible.length === 0) return [];
  const horizonDays = Math.max(1, Math.min(365, opts.horizonDays ?? 30));
  const refNow = opts.nowMs ?? now();
  const placeholders = accessible.map(() => '?').join(',');

  const rows = db
    .prepare(
      `SELECT d.id, d.matter_id, d.title, d.rule_ref, d.due_at, d.status,
              m.matter_number, m.title AS matter_title, m.jurisdiction, m.privacy_tier
       FROM matter_deadlines d
       JOIN matters m ON m.id = d.matter_id
       WHERE d.matter_id IN (${placeholders})
         AND d.status = 'open'
       ORDER BY d.due_at ASC`,
    )
    .all(...accessible) as any[];

  const sentRows = (() => {
    try {
      return db
        .prepare(
          `SELECT deadline_id, threshold_key FROM matter_deadline_alerts_sent
           WHERE matter_id IN (${placeholders})`,
        )
        .all(...accessible) as { deadline_id: string; threshold_key: string }[];
    } catch {
      return [];
    }
  })();
  const sentSet = new Set(sentRows.map((s) => `${s.deadline_id}:${s.threshold_key}`));

  const out: UpcomingDeadlineAlert[] = [];
  for (const r of rows) {
    const dueAtMs = Number(r.due_at);
    const daysUntilDue = daysUntilMs(dueAtMs, refNow);
    if (daysUntilDue > horizonDays) continue;
    const threshold = classifyDeadlineThreshold(daysUntilDue);
    out.push({
      deadlineId: String(r.id),
      matterId: String(r.matter_id),
      matterCode: String(r.matter_number || r.matter_id),
      matterTitle: String(r.matter_title ?? ''),
      jurisdiction: String(r.jurisdiction ?? 'ca-on-scj-civil'),
      privacyTier: String(r.privacy_tier ?? 'zero_retention_cloud'),
      title: String(r.title),
      ruleRef: r.rule_ref ? String(r.rule_ref) : null,
      dueDate: isoDateFromMs(dueAtMs),
      daysUntilDue,
      threshold,
      urgency: urgencyForThreshold(threshold),
      alreadyNotified: threshold !== 'upcoming' && sentSet.has(`${r.id}:${threshold}`),
    });
  }
  return out;
}

/**
 * Evaluate open court deadlines (optionally scoped to a single `userId`) and dispatch
 * deduplicated threshold notifications (`14d`, `7d`, `48h`, `24h`, `overdue`).
 */
export async function sweepCourtDeadlineAlerts(opts: {
  userId?: string;
  nowMs?: number;
} = {}): Promise<DeadlineAlertSweepResult> {
  const refNow = opts.nowMs ?? now();
  const rows = (
    opts.userId
      ? db
          .prepare(
            `SELECT d.id, d.matter_id, d.title, d.rule_ref, d.due_at,
                    m.user_id, m.matter_number, m.title AS matter_title, m.jurisdiction, m.privacy_tier
             FROM matter_deadlines d
             JOIN matters m ON m.id = d.matter_id
             WHERE d.status = 'open' AND m.user_id = ?
             ORDER BY d.due_at ASC`,
          )
          .all(opts.userId)
      : db
          .prepare(
            `SELECT d.id, d.matter_id, d.title, d.rule_ref, d.due_at,
                    m.user_id, m.matter_number, m.title AS matter_title, m.jurisdiction, m.privacy_tier
             FROM matter_deadlines d
             JOIN matters m ON m.id = d.matter_id
             WHERE d.status = 'open'
             ORDER BY d.due_at ASC`,
          )
          .all()
  ) as any[];

  let triggered = 0;
  let externalChannelsSent = 0;
  const alerts: UpcomingDeadlineAlert[] = [];

  for (const r of rows) {
    const dueAtMs = Number(r.due_at);
    const dueDate = isoDateFromMs(dueAtMs);
    const daysUntilDue = daysUntilMs(dueAtMs, refNow);
    const threshold = classifyDeadlineThreshold(daysUntilDue);
    if (threshold === 'upcoming') continue;

    const deadlineId = String(r.id);
    const matterId = String(r.matter_id);
    const ownerUserId = String(r.user_id);
    const matterCode = String(r.matter_number || matterId);
    const privacyTier = String(r.privacy_tier ?? 'zero_retention_cloud');

    const already = db
      .prepare('SELECT 1 FROM matter_deadline_alerts_sent WHERE deadline_id=? AND threshold_key=?')
      .get(deadlineId, threshold);
    if (already) continue;

    let sent = 0;
    if (privacyTier !== 'strict_local') {
      try {
        const res = await dispatchLegalDeadlineAlert({
          userId: ownerUserId,
          matterCode,
          dueDate,
          threshold,
          ruleRef: r.rule_ref ? String(r.rule_ref) : undefined,
        });
        sent = res.sent;
      } catch {
        sent = 0;
      }
    }

    db.prepare(
      `INSERT OR IGNORE INTO matter_deadline_alerts_sent(
         id, deadline_id, matter_id, user_id, threshold_key, channels_sent, sent_at
       ) VALUES (?,?,?,?,?,?,?)`,
    ).run(newId('dla'), deadlineId, matterId, ownerUserId, threshold, sent, refNow);

    recordLegalAudit({
      userId: ownerUserId,
      matterId,
      actor: 'policy',
      action: 'legal:deadline_alert_dispatched',
      detail: {
        deadlineId,
        threshold,
        dueDate,
        externalChannelsSent: sent,
        suppressedExternalForStrictLocal: privacyTier === 'strict_local',
      },
    });

    triggered++;
    externalChannelsSent += sent;
    alerts.push({
      deadlineId,
      matterId,
      matterCode,
      matterTitle: String(r.matter_title ?? ''),
      jurisdiction: String(r.jurisdiction ?? 'ca-on-scj-civil'),
      privacyTier,
      title: String(r.title),
      ruleRef: r.rule_ref ? String(r.rule_ref) : null,
      dueDate,
      daysUntilDue,
      threshold,
      urgency: urgencyForThreshold(threshold),
      alreadyNotified: true,
    });
  }

  return {
    checked: rows.length,
    triggered,
    externalChannelsSent,
    alerts,
  };
}
