/**
 * Legal CRM Engagements, Canadian Legal Letters (.docx & WinAnsi .pdf) &
 * LSO By-Law 7.1 Vault-Encrypted KYC Engine (`crm-engagements.ts`).
 *
 * Security & Compliance Invariants:
 * - Zero plaintext ID scans on disk: uploaded By-Law 7.1 ID documents (<=10 MB) are encrypted via
 *   `vault.ts` AES-256-GCM (`encryptBytes` / `decryptBytes`) with AAD `kyc:<userId>:<engagementId>:<keyId>`.
 * - Computes LSO By-Law 7.1 s. 23(14) 6-year post-completion retention schedule (`retention_until_iso`).
 * - Supports 4 deterministic bilingual Canadian letters:
 *   1. `engagement` (Sole, Joint Retainer FLSC r. 3.4-5, or Limited-Scope FLSC r. 3.2-1A + LSO r. 3.6-6.1 referral disclosure)
 *   2. `non_engagement` ("I Am Not Your Lawyer" + statutory limitation warning)
 *   3. `limited_scope` (Unbundled services scope addendum)
 *   4. `closing_disengagement` (Representation ended + final trust status + 6-year file destruction date)
 */

import zlib from 'node:zlib';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { decryptBytes, encryptBytes } from '../lib/vault.js';
import { computeStatutoryLimitation, CrmComplianceError, getCrmContact, getCrmLead } from './crm-store.js';
import { checkMatterAccess, resolveMatterRole } from './matter-rbac.js';
import { getMatter, getUserLegalProfile, recordLegalAudit } from './matters.js';
import { renderWinAnsiPdf } from './pdf-winansi.js';

export type LetterType = 'engagement' | 'limited_scope' | 'non_engagement' | 'closing_disengagement';
export type RetainerStructure = 'sole' | 'joint_retainer' | 'limited_scope_unbundled';
export type FeeModel = 'hourly' | 'flat_fee' | 'contingency' | 'legal_aid';
export type KycMethod = 'not_started' | 'exempt_legal_fees' | 'govt_photo_id' | 'dual_process' | 'credit_file' | 'agent_verified';

export interface CrmEngagementKyc {
  id: string;
  userId: string;
  leadId: string | null;
  matterId: string | null;
  contactId: string | null;
  letterType: LetterType;
  retainerStructure: RetainerStructure;
  jointRetainerConsentAt: number | null;
  ilaWarningRequired: boolean;
  feeModel: FeeModel;
  hourlyRateCents: number;
  retainerTargetCents: number;
  evergreenFloorCents: number;
  clientUpdateCadenceDays: number;
  lastClientContactAt: number | null;
  scopeSummary: string;
  status: 'draft' | 'sent' | 'signed' | 'declined' | 'closed';
  signedAt: number | null;
  closedAt: number | null;
  kycIdentificationComplete: boolean;
  kycMethod: KycMethod;
  kycVerifiedAt: number | null;
  kycVerifiedBy: string;
  sourceOfFundsNote: string;
  beneficialOwners: string[];
  hasEncryptedKycArtifact: boolean;
  kycArtifactMime: string;
  kycArtifactFilename: string;
  retentionUntilIso: string;
  createdAt: number;
  updatedAt: number;
}

const MAX_KYC_ARTIFACT_BYTES = 10 * 1024 * 1024; // 10 MB cap

function kycArtifactAad(userId: string, engagementId: string, keyId = 'v1'): string {
  return `kyc:${userId}:${engagementId}:${keyId}`;
}

export function computeByLaw71RetentionIso(referenceMs: number = now()): string {
  const d = new Date(referenceMs);
  d.setUTCFullYear(d.getUTCFullYear() + 6);
  return d.toISOString().slice(0, 10);
}

function toEngagement(row: any): CrmEngagementKyc {
  let owners: string[] = [];
  try {
    const p = JSON.parse(row.beneficial_owners_json ?? '[]');
    if (Array.isArray(p)) owners = p.map(String);
  } catch { /* empty */ }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    leadId: row.lead_id ? String(row.lead_id) : null,
    matterId: row.matter_id ? String(row.matter_id) : null,
    contactId: row.contact_id ? String(row.contact_id) : null,
    letterType: row.letter_type as LetterType,
    retainerStructure: row.retainer_structure as RetainerStructure,
    jointRetainerConsentAt: typeof row.joint_retainer_consent_at === 'number' ? row.joint_retainer_consent_at : null,
    ilaWarningRequired: Number(row.ila_warning_required ?? 0) === 1,
    feeModel: row.fee_model as FeeModel,
    hourlyRateCents: Number(row.hourly_rate_cents ?? 35000),
    retainerTargetCents: Number(row.retainer_target_cents ?? 250000),
    evergreenFloorCents: Number(row.evergreen_floor_cents ?? 50000),
    clientUpdateCadenceDays: Number(row.client_update_cadence_days ?? 14),
    lastClientContactAt: typeof row.last_client_contact_at === 'number' ? row.last_client_contact_at : null,
    scopeSummary: String(row.scope_summary ?? ''),
    status: row.status,
    signedAt: typeof row.signed_at === 'number' ? row.signed_at : null,
    closedAt: typeof row.closed_at === 'number' ? row.closed_at : null,
    kycIdentificationComplete: Number(row.kyc_identification_complete ?? 0) === 1,
    kycMethod: row.kyc_method as KycMethod,
    kycVerifiedAt: typeof row.kyc_verified_at === 'number' ? row.kyc_verified_at : null,
    kycVerifiedBy: String(row.kyc_verified_by ?? ''),
    sourceOfFundsNote: String(row.source_of_funds_note ?? ''),
    beneficialOwners: owners,
    hasEncryptedKycArtifact: Boolean(row.kyc_artifact_enc_blob && row.kyc_artifact_iv && row.kyc_artifact_tag),
    kycArtifactMime: String(row.kyc_artifact_mime ?? ''),
    kycArtifactFilename: String(row.kyc_artifact_filename ?? ''),
    retentionUntilIso: String(row.retention_until_iso ?? ''),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listCrmEngagements(
  userId: string,
  opts: { matterId?: string; leadId?: string } = {},
): CrmEngagementKyc[] {
  if (opts.matterId) {
    const role = resolveMatterRole(userId, opts.matterId);
    if (!role) return [];
    const rows = (
      role === 'client_viewer'
        ? db
            .prepare(
              "SELECT * FROM crm_engagements_kyc WHERE matter_id=? AND status IN ('sent','signed','closed') ORDER BY updated_at DESC",
            )
            .all(opts.matterId)
        : db.prepare('SELECT * FROM crm_engagements_kyc WHERE matter_id=? ORDER BY updated_at DESC').all(opts.matterId)
    ) as any[];
    return rows.map(toEngagement);
  }
  if (opts.leadId) {
    const rows = db
      .prepare('SELECT * FROM crm_engagements_kyc WHERE user_id=? AND lead_id=? ORDER BY updated_at DESC')
      .all(userId, opts.leadId) as any[];
    return rows.map(toEngagement);
  }
  const rows = db
    .prepare('SELECT * FROM crm_engagements_kyc WHERE user_id=? ORDER BY updated_at DESC LIMIT 100')
    .all(userId) as any[];
  return rows.map(toEngagement);
}

export function getCrmEngagement(userId: string, engagementId: string): CrmEngagementKyc | null {
  const row = db.prepare('SELECT * FROM crm_engagements_kyc WHERE id=?').get(engagementId) as any;
  if (!row) return null;
  if (row.matter_id) {
    const role = resolveMatterRole(userId, String(row.matter_id));
    if (!role) return null;
    if (role === 'client_viewer' && !['sent', 'signed', 'closed'].includes(String(row.status))) {
      return null;
    }
    return toEngagement(row);
  }
  return String(row.user_id) === userId ? toEngagement(row) : null;
}

export function createCrmEngagement(
  userId: string,
  input: {
    leadId?: string | null;
    matterId?: string | null;
    contactId?: string | null;
    letterType?: LetterType;
    retainerStructure?: RetainerStructure;
    ilaWarningRequired?: boolean;
    feeModel?: FeeModel;
    hourlyRateCad?: number;
    retainerTargetCad?: number;
    evergreenFloorCad?: number;
    clientUpdateCadenceDays?: number;
    scopeSummary?: string;
  },
): CrmEngagementKyc {
  if (input.matterId) {
    const access = checkMatterAccess(userId, input.matterId, 'manage_billing');
    if (!access.ok) throw new CrmComplianceError(access.error, access.status, 'rbac_denied');
  }
  const id = newId('eng');
  const ts = now();
  const lead = input.leadId ? getCrmLead(userId, input.leadId) : null;
  const contactId = input.contactId ?? lead?.contactId ?? null;
  const letterType = input.letterType ?? 'engagement';
  const retentionUntilIso = computeByLaw71RetentionIso(ts);

  db.prepare(
    `INSERT INTO crm_engagements_kyc(
       id, user_id, lead_id, matter_id, contact_id, letter_type, retainer_structure,
       ila_warning_required, fee_model, hourly_rate_cents, retainer_target_cents,
       evergreen_floor_cents, client_update_cadence_days, last_client_contact_at,
       scope_summary, status, retention_until_iso, created_at, updated_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?)`,
  ).run(
    id,
    userId,
    input.leadId ?? null,
    input.matterId ?? lead?.convertedMatterId ?? null,
    contactId,
    letterType,
    input.retainerStructure ?? 'sole',
    input.ilaWarningRequired ? 1 : 0,
    input.feeModel ?? 'hourly',
    Math.max(0, Math.round((input.hourlyRateCad ?? 350) * 100)),
    Math.max(0, Math.round((input.retainerTargetCad ?? 2500) * 100)),
    Math.max(0, Math.round((input.evergreenFloorCad ?? 500) * 100)),
    Math.max(3, Math.min(90, Math.round(input.clientUpdateCadenceDays ?? 14))),
    ts,
    (input.scopeSummary ?? '').trim().slice(0, 4000),
    retentionUntilIso,
    ts,
    ts,
  );

  // If non-engagement letter created for a lead, stamp non_engagement_sent_at & mark lead declined
  if (letterType === 'non_engagement' && input.leadId) {
    db.prepare(
      "UPDATE crm_leads SET stage='declined', non_engagement_sent_at=?, updated_at=? WHERE id=? AND user_id=?",
    ).run(ts, ts, input.leadId, userId);
  }

  // If engagement letter created, schedule 72h unsigned-engagement recheck
  if (letterType === 'engagement' || letterType === 'limited_scope') {
    db.prepare(
      `INSERT INTO crm_recheck_queue(
         id, user_id, lead_id, matter_id, contact_id, recheck_kind, reason, run_after_ms, status, created_at, updated_at
       ) VALUES (?,?,?,?,?,'unsigned_engagement',?,?,'pending',?,?)`,
    ).run(
      newId('rck'),
      userId,
      input.leadId ?? null,
      input.matterId ?? lead?.convertedMatterId ?? null,
      contactId,
      'Follow up if engagement letter remains unsigned after 72 hours.',
      ts + 72 * 3600_000,
      ts,
      ts,
    );
  }

  recordLegalAudit({
    userId,
    matterId: input.matterId ?? lead?.convertedMatterId ?? null,
    actor: 'user',
    action: 'legal:crm_engagement_created',
    detail: { engagementId: id, letterType, retainerStructure: input.retainerStructure ?? 'sole' },
  });
  return getCrmEngagement(userId, id)!;
}

export function updateCrmEngagementKyc(
  userId: string,
  engagementId: string,
  patch: {
    status?: CrmEngagementKyc['status'];
    jointRetainerConsent?: boolean;
    clientUpdateCadenceDays?: number;
    evergreenFloorCad?: number;
    scopeSummary?: string;
    kycIdentificationComplete?: boolean;
    kycMethod?: KycMethod;
    markKycVerified?: boolean;
    sourceOfFundsNote?: string;
    beneficialOwners?: string[];
  },
): CrmEngagementKyc {
  const existing = getCrmEngagement(userId, engagementId);
  if (!existing) throw new CrmComplianceError('Engagement record not found.', 404, 'not_found');
  if (existing.matterId) {
    const access = checkMatterAccess(userId, existing.matterId, 'write_evidence');
    if (!access.ok) throw new CrmComplianceError(access.error, access.status, 'rbac_denied');
  }

  const ts = now();
  const nextStatus = patch.status ?? existing.status;
  const signedAt = nextStatus === 'signed' ? (existing.signedAt ?? ts) : existing.signedAt;
  const closedAt = nextStatus === 'closed' ? (existing.closedAt ?? ts) : existing.closedAt;
  const retentionUntilIso = closedAt
    ? computeByLaw71RetentionIso(closedAt)
    : existing.retentionUntilIso || computeByLaw71RetentionIso(ts);
  const kycMethod = patch.kycMethod ?? existing.kycMethod;
  const kycVerifiedAt =
    patch.markKycVerified || (kycMethod !== 'not_started' && kycMethod !== 'exempt_legal_fees' && patch.kycMethod !== undefined)
      ? (existing.kycVerifiedAt ?? ts)
      : existing.kycVerifiedAt;

  db.prepare(
    `UPDATE crm_engagements_kyc SET
       status=?, signed_at=?, closed_at=?, joint_retainer_consent_at=?,
       client_update_cadence_days=?, evergreen_floor_cents=?, scope_summary=?,
       kyc_identification_complete=?, kyc_method=?, kyc_verified_at=?, kyc_verified_by=?,
       source_of_funds_note=?, beneficial_owners_json=?, retention_until_iso=?, updated_at=?
     WHERE id=?`,
  ).run(
    nextStatus,
    signedAt,
    closedAt,
    patch.jointRetainerConsent ? (existing.jointRetainerConsentAt ?? ts) : existing.jointRetainerConsentAt,
    patch.clientUpdateCadenceDays !== undefined
      ? Math.max(3, Math.min(90, Math.round(patch.clientUpdateCadenceDays)))
      : existing.clientUpdateCadenceDays,
    patch.evergreenFloorCad !== undefined
      ? Math.max(0, Math.round(patch.evergreenFloorCad * 100))
      : existing.evergreenFloorCents,
    patch.scopeSummary !== undefined ? patch.scopeSummary.trim().slice(0, 4000) : existing.scopeSummary,
    patch.kycIdentificationComplete !== undefined
      ? patch.kycIdentificationComplete ? 1 : 0
      : existing.kycIdentificationComplete ? 1 : 0,
    kycMethod,
    kycVerifiedAt,
    kycVerifiedAt ? (existing.kycVerifiedBy || userId) : existing.kycVerifiedBy,
    patch.sourceOfFundsNote !== undefined ? patch.sourceOfFundsNote.trim().slice(0, 1000) : existing.sourceOfFundsNote,
    patch.beneficialOwners !== undefined ? JSON.stringify(patch.beneficialOwners) : JSON.stringify(existing.beneficialOwners),
    retentionUntilIso,
    ts,
    engagementId,
  );

  // When matter engagement is closed/disengaged, dismiss open client_status_update rechecks automatically
  if (nextStatus === 'closed' && existing.matterId) {
    db.prepare(
      "UPDATE crm_recheck_queue SET status='completed', updated_at=? WHERE matter_id=? AND recheck_kind='client_status_update' AND status='pending'",
    ).run(ts, existing.matterId);
  }

  recordLegalAudit({
    userId,
    matterId: existing.matterId,
    actor: 'user',
    action: 'legal:crm_engagement_kyc_updated',
    detail: { engagementId, status: nextStatus, kycMethod, kycVerified: Boolean(kycVerifiedAt), retentionUntilIso },
  });
  return getCrmEngagement(userId, engagementId)!;
}

/**
 * Encrypt and store a By-Law 7.1 KYC ID scan (PDF/PNG/JPEG, <=10 MB) inside SQLite using AES-256-GCM (.vault.key).
 * ZERO plaintext government ID bytes ever touch disk.
 */
export function storeEncryptedKycArtifact(opts: {
  userId: string;
  engagementId: string;
  filename: string;
  mimeType: string;
  bytes: Buffer;
}): CrmEngagementKyc {
  const existing = getCrmEngagement(opts.userId, opts.engagementId);
  if (!existing) throw new CrmComplianceError('Engagement record not found.', 404, 'not_found');
  if (existing.matterId) {
    const access = checkMatterAccess(opts.userId, existing.matterId, 'write_evidence');
    if (!access.ok) throw new CrmComplianceError(access.error, access.status, 'rbac_denied');
  }
  if (!opts.bytes || opts.bytes.length === 0) throw new CrmComplianceError('KYC document is empty.', 400, 'empty_file');
  if (opts.bytes.length > MAX_KYC_ARTIFACT_BYTES) {
    throw new CrmComplianceError('KYC verification scan exceeds 10 MB cap.', 413, 'payload_too_large');
  }

  const keyId = 'v1';
  const aad = kycArtifactAad(existing.userId, existing.id, keyId);
  const enc = encryptBytes(opts.bytes, aad, keyId);
  const ts = now();
  const safeName = opts.filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'kyc_id_scan.pdf';

  db.prepare(
    `UPDATE crm_engagements_kyc SET
       kyc_artifact_enc_blob=?, kyc_artifact_iv=?, kyc_artifact_tag=?,
       kyc_artifact_key_id=?, kyc_artifact_mime=?, kyc_artifact_filename=?,
       kyc_verified_at=COALESCE(kyc_verified_at, ?),
       kyc_verified_by=CASE WHEN kyc_verified_by='' THEN ? ELSE kyc_verified_by END,
       kyc_method=CASE WHEN kyc_method='not_started' THEN 'govt_photo_id' ELSE kyc_method END,
       updated_at=?
     WHERE id=?`,
  ).run(
    enc.ciphertext,
    enc.iv,
    enc.tag,
    enc.keyId,
    (opts.mimeType || 'application/octet-stream').slice(0, 100),
    safeName,
    ts,
    opts.userId,
    ts,
    existing.id,
  );

  recordLegalAudit({
    userId: opts.userId,
    matterId: existing.matterId,
    actor: 'user',
    action: 'legal:crm_kyc_artifact_encrypted_stored',
    detail: { engagementId: existing.id, byteSize: opts.bytes.length, encrypted: true },
  });
  return getCrmEngagement(opts.userId, existing.id)!;
}

export function readDecryptedKycArtifact(
  userId: string,
  engagementId: string,
): { bytes: Buffer; mimeType: string; filename: string } {
  const row = db.prepare('SELECT * FROM crm_engagements_kyc WHERE id=?').get(engagementId) as any;
  if (!row) throw new CrmComplianceError('Engagement record not found.', 404, 'not_found');
  if (row.matter_id) {
    const access = checkMatterAccess(userId, String(row.matter_id), 'manage_billing');
    if (!access.ok) throw new CrmComplianceError(access.error, access.status, 'rbac_denied');
  } else if (String(row.user_id) !== userId) {
    throw new CrmComplianceError('Forbidden.', 403, 'rbac_denied');
  }
  if (!row.kyc_artifact_enc_blob || !row.kyc_artifact_iv || !row.kyc_artifact_tag) {
    throw new CrmComplianceError('No encrypted KYC artifact stored for this engagement.', 404, 'not_found');
  }
  const keyId = String(row.kyc_artifact_key_id || 'v1');
  const aad = kycArtifactAad(String(row.user_id), String(row.id), keyId);
  const bytes = decryptBytes(
    {
      keyId,
      iv: Buffer.from(row.kyc_artifact_iv),
      tag: Buffer.from(row.kyc_artifact_tag),
      ciphertext: Buffer.from(row.kyc_artifact_enc_blob),
    },
    aad,
  );
  return {
    bytes,
    mimeType: String(row.kyc_artifact_mime || 'application/octet-stream'),
    filename: String(row.kyc_artifact_filename || 'kyc_id_scan.bin'),
  };
}

// ---------- Bilingual Canadian Legal Letter Exporters (.docx & WinAnsi .pdf) ----------

function buildLetterLines(userId: string, eng: CrmEngagementKyc): string[] {
  const profile = getUserLegalProfile(userId);
  const contact = eng.contactId ? getCrmContact(eng.userId, eng.contactId) : null;
  const lead = eng.leadId ? getCrmLead(eng.userId, eng.leadId) : null;
  const matter = eng.matterId ? getMatter(userId, eng.matterId) : null;

  const isFr = contact?.preferredLanguage === 'fr' || (matter?.jurisdiction || lead?.jurisdiction || '').startsWith('ca-qc');
  const firmName = profile.firmName || (isFr ? 'Cabinet juridique' : 'Law Practice');
  const clientName = contact?.fullName || (isFr ? 'Client / Prospect' : 'Client / Prospective Client');
  const titleRef = matter?.title || lead?.title || (isFr ? 'Dossier juridique' : 'Legal Matter');
  const todayIso = new Date().toISOString().slice(0, 10);
  const rateCad = (eng.hourlyRateCents / 100).toFixed(2);
  const retainerCad = (eng.retainerTargetCents / 100).toFixed(2);
  const floorCad = (eng.evergreenFloorCents / 100).toFixed(2);

  if (eng.letterType === 'non_engagement') {
    const lim = lead?.incidentDateIso
      ? computeStatutoryLimitation(lead.jurisdiction, lead.incidentDateIso, lead.shortNoticeFlag)
      : null;
    return isFr
      ? [
          `LETTRE DE NON-MANDAT — ${firmName.toUpperCase()}`,
          `Date : ${todayIso} | Destinataire : ${clientName} | Objet : ${titleRef}`,
          '--------------------------------------------------------------------------------',
          '1. ABSENCE DE RELATION AVOCAT-CLIENT : Nous confirmons que notre cabinet ne vous',
          '   représente pas dans ce dossier et qu’aucun avis juridique n’a été rendu.',
          '2. AVERTISSEMENT URGENT — DÉLAIS DE PRESCRIPTION : Vos droits peuvent être soumis',
          `   à des délais stricts de prescription${lim?.limitationDateIso ? ` (estimation indicative : ${lim.limitationDateIso})` : ''}.`,
          `   ${lim?.statuteNote || 'Veuillez consulter immédiatement un autre avocat pour protéger vos délais.'}`,
          '3. INDEX DE CONFLITS : Votre nom demeure inscrit de façon confidentielle à notre',
          '   registre des conflits d’intérêts conformément aux règles déontologiques.',
        ]
      : [
          `NON-ENGAGEMENT LETTER ("I AM NOT YOUR LAWYER") — ${firmName.toUpperCase()}`,
          `Date: ${todayIso} | Recipient: ${clientName} | Re: ${titleRef}`,
          '--------------------------------------------------------------------------------',
          '1. NO SOLICITOR-CLIENT RELATIONSHIP: This letter confirms that our firm has declined',
          '   representation in this matter. We are NOT acting as your lawyers, have not given',
          '   legal advice on the merits, and will take no steps to protect your legal interests.',
          '2. URGENT STATUTORY LIMITATION PERIOD WARNING: Legal claims are subject to strict',
          `   limitation periods and short statutory notice deadlines${lim?.limitationDateIso ? ` (indicative basic date: ${lim.limitationDateIso})` : ''}.`,
          `   ${lim?.statuteNote || 'Consult another licensed lawyer immediately to preserve your rights.'}`,
          '3. CONFLICT RECORD: Minimal identifying names are retained solely in our confidential',
          '   firm conflict index under MacDonald Estate v. Martin.',
        ];
  }

  if (eng.letterType === 'closing_disengagement') {
    return isFr
      ? [
          `LETTRE DE CLÔTURE ET DE FIN DE MANDAT — ${firmName.toUpperCase()}`,
          `Date : ${todayIso} | Client : ${clientName} | Dossier : ${titleRef}`,
          '--------------------------------------------------------------------------------',
          '1. FIN DU MANDAT : Notre représentation dans ce dossier est maintenant terminée.',
          '2. FIDÉICOMMIS : Tout solde inutilisé en fidéicommis a été remboursé ou appliqué',
          '   conformément à votre état de compte final.',
          `3. CONSERVATION DU DOSSIER (6 ANS) : Votre dossier et vos pièces d’identité KYC`,
          `   seront conservés jusqu’au ${eng.retentionUntilIso || computeByLaw71RetentionIso()} puis détruits de façon sécuritaire.`,
        ]
      : [
          `CLOSING & DISENGAGEMENT LETTER — ${firmName.toUpperCase()}`,
          `Date: ${todayIso} | Client: ${clientName} | Matter: ${titleRef}`,
          '--------------------------------------------------------------------------------',
          '1. TERMINATION OF REPRESENTATION: Our retainer on the above matter is now complete',
          '   and our solicitor-client mandate for this file has concluded.',
          '2. TRUST ACCOUNTING: Any remaining mixed trust balance has been accounted for and',
          '   returned or applied per your final Statement of Account (LSO By-Law 9).',
          '3. FILE & BY-LAW 7.1 RETENTION SCHEDULE: Pursuant to LSO By-Law 7.1 s. 23(14),',
          `   closed file records and encrypted KYC verification records will be retained until`,
          `   ${eng.retentionUntilIso || computeByLaw71RetentionIso()} (6 years post-completion), after which they may be securely destroyed`,
          '   unless subject to a legal hold.',
        ];
  }

  const jur = (matter?.jurisdiction ?? lead?.jurisdiction ?? 'ca-on-scj-civil').toLowerCase();
  const regulatorTrustRef = jur.startsWith('ca-bc')
    ? 'LSBC Rules Part 3 Div. 7'
    : jur.startsWith('ca-ab')
      ? 'LSA Rules Part 5'
      : jur.startsWith('ca-qc')
        ? 'Règlement sur la comptabilité du Barreau du Québec'
        : jur.startsWith('us-')
          ? 'State Bar IOLTA Trust Rules'
          : 'LSO By-Law 9';
  const regulatorKycRef = jur.startsWith('ca-bc')
    ? 'LSBC Rules Part 3 Div. 11'
    : jur.startsWith('ca-ab')
      ? 'LSA Rules Part 5 Div. 2'
      : jur.startsWith('ca-qc')
        ? 'Règlement sur l’identification du Barreau du Québec'
        : jur.startsWith('us-')
          ? 'State Bar Client Verification Rules'
          : 'LSO By-Law 7.1';

  const lines = isFr
    ? [
        `${eng.letterType === 'limited_scope' ? 'MANDAT À PORTÉE LIMITÉE — ' : ''}CONVENTION DE MANDAT ET D’HONORAIRES — ${firmName.toUpperCase()}`,
        `Date : ${todayIso} | Client : ${clientName} | Dossier : ${titleRef}`,
        '--------------------------------------------------------------------------------',
        `1. PORTÉE DU MANDAT : ${eng.scopeSummary || 'Représentation juridique selon les instructions écrites.'}`,
        `2. HONORAIRES ET PROVISION EN FIDÉICOMMIS (${regulatorTrustRef}) : Mode ${eng.feeModel} | Taux : ${rateCad} $/h |`,
        `   Provision initiale : ${retainerCad} $ CAD | Seuil de réapprovisionnement : ${floorCad} $ CAD.`,
        '3. LOI 25 DU QUÉBEC : Vos renseignements personnels sont traités de façon confidentielle',
        '   conformément à la Loi 25 (consentement éclairé et conservation sécuritaire).',
        `4. IDENTIFICATION DU CLIENT (${regulatorKycRef}) : La vérification d’identité peut être`,
        '   exigée avant toute opération financière en fidéicommis.',
      ]
    : [
        `${eng.letterType === 'limited_scope' ? 'LIMITED-SCOPE (UNBUNDLED) ' : ''}ENGAGEMENT & RETAINER AGREEMENT — ${firmName.toUpperCase()}`,
        `Date: ${todayIso} | Client: ${clientName} | Matter: ${titleRef}`,
        '--------------------------------------------------------------------------------',
        'IMPORTANT: No solicitor-client relationship exists until this Agreement is signed and',
        'any required initial trust retainer is received.',
        `1. SCOPE OF REPRESENTATION: ${eng.scopeSummary || 'Legal representation strictly as described in our consultation notes.'}`,
        `2. FEES & MIXED TRUST RETAINER (${regulatorTrustRef}): Fee model: ${eng.feeModel} | Rate: $${rateCad}/hr |`,
        `   Initial Retainer: $${retainerCad} CAD | Evergreen Minimum Floor: $${floorCad} CAD.`,
        `3. COMMUNICATION CADENCE: You will receive regular plain-English status updates at least`,
        `   every ${eng.clientUpdateCadenceDays} days via your read-only Client Portal or approved correspondence.`,
        `4. CLIENT IDENTIFICATION & VERIFICATION (${regulatorKycRef}): Full client identification is`,
        '   required on file; financial transactions require verified ID & source-of-funds.',
      ];

  if (eng.retainerStructure === 'joint_retainer') {
    if (isFr) {
      lines.push(
        '5. MANDAT CONJOINT (Code de déontologie) : Aucun renseignement reçu d’un co-mandant',
        '   ne peut demeurer confidentiel à l’égard de l’autre. En cas de conflit insoluble,',
        '   le cabinet devra cesser d’occuper pour les deux parties sauf consentement éclairé.',
      );
    } else {
      lines.push(
        '5. JOINT RETAINER DISCLOSURE (FLSC Model Code r. 3.4-5): No information received from',
        '   one joint client can be kept confidential from the other joint client. If an',
        '   unresolvable conflict arises between joint clients, our firm must withdraw from acting',
        '   for both unless express informed consent permits otherwise.',
      );
    }
  } else if (eng.retainerStructure === 'limited_scope_unbundled') {
    if (isFr) {
      lines.push(
        '5. MANDAT À PORTÉE LIMITÉE : Notre cabinet est mandaté UNIQUEMENT pour les tâches',
        '   expressément énumérées ci-dessus. Vous demeurez seul responsable de tous les autres',
        '   délais judiciaires, significations, dépôts et comparutions hors de cette portée.',
      );
    } else {
      lines.push(
        '5. LIMITED-SCOPE RETAINER NOTICE (FLSC Model Code r. 3.2-1A): Our firm is retained',
        '   ONLY for the discrete tasks listed above. You remain solely responsible for all',
        '   other court deadlines, service, filings, and hearing appearances outside this scope.',
      );
    }
  }
  if (eng.ilaWarningRequired) {
    if (isFr) {
      lines.push(
        '6. AVIS JURIDIQUE INDÉPENDANT : Nous vous recommandons fortement d’obtenir un avis',
        '   juridique indépendant avant de signer tout contrat familial, cautionnement ou quittance.',
      );
    } else {
      lines.push(
        '6. INDEPENDENT LEGAL ADVICE (ILA): You are strongly encouraged to obtain Independent',
        '   Legal Advice prior to signing any domestic contract, guarantee, or settlement waiver.',
      );
    }
  }
  if (lead?.referredByContactId) {
    if (isFr) {
      lines.push(
        '7. DIVULGATION DE RÉFÉRENCEMENT : Tout honoraire de recommandation est soumis à votre',
        '   divulgation et consentement écrit, sans frais supplémentaires pour vous.',
      );
    } else {
      lines.push(
        '7. REFERRAL DISCLOSURE: Any referral fee is strictly subject to written',
        '   client disclosure, consent, and Law Society statutory caps at no extra cost to you.',
      );
    }
  }

  lines.push(
    '--------------------------------------------------------------------------------',
    isFr
      ? `SIGNATURE DU CLIENT : __________________________   DATE : ${todayIso}`
      : `CLIENT SIGNATURE: ______________________________   DATE: ${todayIso}`,
    isFr
      ? `SIGNATURE DE L’AVOCAT (${firmName}) : ______________`
      : `COUNSEL SIGNATURE (${firmName}): ______________________`,
  );
  return lines;
}

function escXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildMinimalDocx(lines: string[]): Buffer {
  const paras = lines
    .map(
      (ln, idx) =>
        `<w:p><w:r>${idx === 0 ? '<w:rPr><w:b/><w:sz w:val="26"/></w:rPr>' : '<w:rPr><w:sz w:val="22"/></w:rPr>'}<w:t xml:space="preserve">${escXml(ln)}</w:t></w:r></w:p>`,
    )
    .join('');
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paras}<w:sectPr/></w:body></w:document>`;
  const entries = [
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        'utf8',
      ),
    },
    {
      name: '_rels/.rels',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        'utf8',
      ),
    },
    { name: 'word/document.xml', data: Buffer.from(docXml, 'utf8') },
  ];

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const comp = zlib.deflateRawSync(e.data);
    const crc = crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

export function exportEngagementLetterDocx(userId: string, eng: CrmEngagementKyc): Buffer {
  return buildMinimalDocx(buildLetterLines(userId, eng));
}

export function exportEngagementLetterPdf(userId: string, eng: CrmEngagementKyc): Buffer {
  return renderWinAnsiPdf(buildLetterLines(userId, eng), {
    baseFont: 'Helvetica',
    boldFont: 'Helvetica-Bold',
    defaultSize: 10,
    lineHeight: 15,
    maxCharsPerLine: 88,
    linesPerPage: 46,
    fallbackTitle: 'LEGAL ENGAGEMENT LETTER',
  });
}
