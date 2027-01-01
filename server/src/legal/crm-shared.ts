/**
 * Shared Legal CRM Guards, Deterministic Statutory Limitation Calculator & Touchpoint Store (`crm-shared.ts`).
 *
 * Extracted from `crm-store.ts` to keep every Legal CRM module cohesive and under 800 lines:
 * - Deterministic Evidence Bands (verified / probable / possible — zero LLM self-scoring)
 * - Deemed Undertaking (ON R. 30.1) & Crown Disclosure CRM containment guard
 * - Provincial statutory limitation calculator (ON/BC/AB/FC 2yr, QC CCQ 3yr + 10d/60d/30d flags)
 * - Client-visible Portal Touchpoints (`client_visible = 1` with `client_viewer` RBAC filtering)
 */

import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { checkMatterAccess, resolveMatterRole } from './matter-rbac.js';
import { getMatter, matterHasRestrictedDiscoveryEvidence } from './matters.js';

export type EvidenceBand = 'verified' | 'probable' | 'possible';
export type ShortNoticeFlag = 'none' | 'municipal_10d' | 'crown_60d' | 'statutory_appeal' | 'custom';

export interface CrmTouchpoint {
  id: string;
  userId: string;
  contactId: string | null;
  leadId: string | null;
  matterId: string | null;
  channel: 'portal' | 'email_draft' | 'phone' | 'consult' | 'letter' | 'sms';
  direction: 'inbound' | 'outbound' | 'internal';
  subject: string;
  summary: string;
  clientVisible: boolean;
  evidenceSource: string;
  evidenceBand: EvidenceBand;
  createdBy: string;
  createdAt: number;
}

export class CrmComplianceError extends Error {
  statusCode: number;
  code: string;
  constructor(message: string, statusCode = 422, code = 'crm_compliance_blocked') {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const RESTRICTED_MARKER_RE =
  /\b(opposing_discovery_r30_1|crown_disclosure|publication\s+ban\s+active|deemed\s+undertaking\s+restricted)\b/i;

export function assignEvidenceBand(source: string): EvidenceBand {
  const s = (source || 'human_entry').toLowerCase();
  if (/^(human_entry|human_verified|official_id|signed_letter|court_record|lawyer_verified)$/.test(s)) return 'verified';
  if (/^(email_header|intake_parse|relaticle_bd|twenty_bd|portal_submit)$/.test(s)) return 'probable';
  return 'possible';
}

export function assertNoRestrictedDiscoveryInCrm(text: string, matterId?: string | null): void {
  if (RESTRICTED_MARKER_RE.test(text || '')) {
    throw new CrmComplianceError(
      'Blocked by Deemed Undertaking (ON R. 30.1) / Crown Disclosure ethical wall: restricted discovery or publication-banned material cannot be stored in firm-wide CRM records.',
      403,
      'restricted_discovery_blocked',
    );
  }
  if (matterId) {
    const restricted = matterHasRestrictedDiscoveryEvidence(matterId);
    if (
      (restricted.hasOpposingDiscovery || restricted.hasCrownDisclosure) &&
      /exhibit\s+[a-z0-9]+.*discovery|crown\s+brief/i.test(text || '')
    ) {
      throw new CrmComplianceError(
        'Blocked: do not copy opposing discovery or Crown disclosure details from this matter into firm-wide CRM notes.',
        403,
        'restricted_discovery_blocked',
      );
    }
  }
}

/**
 * Deterministic provincial basic statutory limitation calculator (zero LLM math).
 * Always verify statutory exceptions (discoverability, minors, municipal 10-day, Crown 60-day notices).
 */
export function computeStatutoryLimitation(
  jurisdiction: string,
  incidentDateIso: string,
  shortNoticeFlag: ShortNoticeFlag = 'none',
): { limitationDateIso: string; statuteNote: string; urgentNoticeDateIso: string | null } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((incidentDateIso || '').trim());
  if (!m) {
    return {
      limitationDateIso: '',
      statuteNote: 'Enter incident/discovery date to calculate basic limitation.',
      urgentNoticeDateIso: null,
    };
  }
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  const jur = (jurisdiction || 'ca-on-scj-civil').toLowerCase();
  const isQc = jur.startsWith('ca-qc');
  const years = isQc ? 3 : 2;
  const lim = new Date(Date.UTC(y + years, mo, d));
  const limitationDateIso = lim.toISOString().slice(0, 10);

  let statuteNote = isQc
    ? 'Quebec Civil Code (CCQ art. 2925) basic 3-year prescription — verify shorter statutory delays (e.g., 6-month municipal notice).'
    : jur.startsWith('ca-bc')
      ? 'BC Limitation Act (SBC 2012, c. 13, s. 6) basic 2-year limitation — verify discoverability & municipal notices.'
      : jur.startsWith('ca-ab')
        ? 'Alberta Limitations Act (RSA 2000, c. L-12, s. 3) basic 2-year limitation.'
        : 'Ontario Limitations Act, 2002 (s. 4) basic 2-year limitation — verify shorter statutory/municipal/Crown notices.';

  let urgentNoticeDateIso: string | null = null;
  if (shortNoticeFlag === 'municipal_10d') {
    urgentNoticeDateIso = new Date(Date.UTC(y, mo, d + 10)).toISOString().slice(0, 10);
    statuteNote = `URGENT 10-day Municipal Notice deadline (${urgentNoticeDateIso}, e.g., Municipal Act s. 44(10)) + ${statuteNote}`;
  } else if (shortNoticeFlag === 'crown_60d') {
    urgentNoticeDateIso = new Date(Date.UTC(y, mo, d + 60)).toISOString().slice(0, 10);
    statuteNote = `URGENT 60-day Crown Notice deadline (${urgentNoticeDateIso}, e.g., CLPA s. 18) + ${statuteNote}`;
  } else if (shortNoticeFlag === 'statutory_appeal') {
    urgentNoticeDateIso = new Date(Date.UTC(y, mo, d + 30)).toISOString().slice(0, 10);
    statuteNote = `URGENT 30-day Statutory Appeal / Judicial Review window (${urgentNoticeDateIso}) + ${statuteNote}`;
  }

  return { limitationDateIso, statuteNote, urgentNoticeDateIso };
}

function toTouchpoint(row: any): CrmTouchpoint {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    contactId: row.contact_id ? String(row.contact_id) : null,
    leadId: row.lead_id ? String(row.lead_id) : null,
    matterId: row.matter_id ? String(row.matter_id) : null,
    channel: row.channel,
    direction: row.direction,
    subject: String(row.subject),
    summary: String(row.summary),
    clientVisible: Number(row.client_visible ?? 0) === 1,
    evidenceSource: String(row.evidence_source ?? 'human_entry'),
    evidenceBand: (row.evidence_band || 'verified') as EvidenceBand,
    createdBy: String(row.created_by ?? ''),
    createdAt: Number(row.created_at),
  };
}

export function listCrmTouchpoints(
  userId: string,
  opts: { matterId?: string; leadId?: string; contactId?: string } = {},
): CrmTouchpoint[] {
  if (opts.matterId) {
    const role = resolveMatterRole(userId, opts.matterId);
    if (!role) return [];
    const rows = (
      role === 'client_viewer'
        ? db
            .prepare(
              'SELECT * FROM crm_touchpoints WHERE matter_id=? AND client_visible=1 ORDER BY created_at DESC LIMIT 100',
            )
            .all(opts.matterId)
        : db
            .prepare('SELECT * FROM crm_touchpoints WHERE matter_id=? ORDER BY created_at DESC LIMIT 100')
            .all(opts.matterId)
    ) as any[];
    return rows.map(toTouchpoint);
  }
  if (opts.leadId) {
    const rows = db
      .prepare('SELECT * FROM crm_touchpoints WHERE user_id=? AND lead_id=? ORDER BY created_at DESC LIMIT 100')
      .all(userId, opts.leadId) as any[];
    return rows.map(toTouchpoint);
  }
  if (opts.contactId) {
    const rows = db
      .prepare('SELECT * FROM crm_touchpoints WHERE user_id=? AND contact_id=? ORDER BY created_at DESC LIMIT 100')
      .all(userId, opts.contactId) as any[];
    return rows.map(toTouchpoint);
  }
  const rows = db
    .prepare('SELECT * FROM crm_touchpoints WHERE user_id=? ORDER BY created_at DESC LIMIT 100')
    .all(userId) as any[];
  return rows.map(toTouchpoint);
}

export function addCrmTouchpoint(
  userId: string,
  input: {
    contactId?: string | null;
    leadId?: string | null;
    matterId?: string | null;
    channel?: CrmTouchpoint['channel'];
    direction?: CrmTouchpoint['direction'];
    subject: string;
    summary: string;
    clientVisible?: boolean;
    evidenceSource?: string;
  },
): CrmTouchpoint {
  const subject = input.subject.trim().slice(0, 200);
  const summary = input.summary.trim().slice(0, 6000);
  if (!subject || !summary) throw new Error('Touchpoint subject and summary are required.');

  if (input.matterId) {
    const access = checkMatterAccess(userId, input.matterId, 'write_evidence');
    if (!access.ok) throw new CrmComplianceError(access.error, access.status, 'rbac_denied');
    if (!getMatter(userId, input.matterId)) throw new CrmComplianceError('Matter not found.', 404, 'not_found');
  }
  assertNoRestrictedDiscoveryInCrm(`${subject}\n${summary}`, input.matterId);

  const id = newId('tch');
  const ts = now();
  const source = input.evidenceSource || 'human_entry';
  const band = assignEvidenceBand(source);
  const clientVisible = input.clientVisible ? 1 : 0;

  db.prepare(
    `INSERT INTO crm_touchpoints(
       id, user_id, contact_id, lead_id, matter_id, channel, direction,
       subject, summary, client_visible, evidence_source, evidence_band, created_by, created_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    userId,
    input.contactId ?? null,
    input.leadId ?? null,
    input.matterId ?? null,
    input.channel ?? 'consult',
    input.direction ?? 'outbound',
    subject,
    summary,
    clientVisible,
    source,
    band,
    userId,
    ts,
  );

  // Stamp last_client_contact_at on linked matter engagement for anti-ghosting cadence tracking
  if (input.matterId && (clientVisible === 1 || input.direction === 'outbound')) {
    db.prepare('UPDATE crm_engagements_kyc SET last_client_contact_at=?, updated_at=? WHERE matter_id=?').run(
      ts,
      ts,
      input.matterId,
    );
  }

  return toTouchpoint(db.prepare('SELECT * FROM crm_touchpoints WHERE id=?').get(id));
}
