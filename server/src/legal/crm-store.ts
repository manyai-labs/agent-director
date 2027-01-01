/**
 * Native Agent-Ready Legal CRM Core Store (`crm-store.ts`).
 *
 * Security, Ethics & Malpractice-Defense Invariants:
 * 1. Deterministic Evidence Bands (Comp AI CRM MIT pattern): never accepts LLM self-scored confidence;
 *    human edits are `'verified'` and cannot be silently overwritten by agent updates.
 * 2. 2-Stage Conflict-First Intake (*MacDonald Estate*): new leads start in `conflict_prescreen`
 *    (names & adverse parties only); substantive confidential notes remain blocked until conflict check runs.
 * 3. Permanent Declined-Prospect Conflict Index: declined leads stay permanently indexed for firm-wide
 *    blind conflict screening and prompt 1-click Non-Engagement Letter generation with limitation warning.
 * 4. Deemed Undertaking (ON R. 30.1) & Crown Disclosure Containment: blocks storing restricted discovery
 *    or publication-banned content inside firm-wide CRM contact/lead notes.
 * 5. Atomic 1-Click Lead -> Matter Conversion (`.immediate()` transaction): creates Matter, populates
 *    `matter_parties`, links Engagement/KYC, optionally provisions `client_viewer` Client Portal seat,
 *    and seeds initial offline agent rechecks.
 */

import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { upsertMatterMember } from './matter-rbac.js';
import {
  addMatterParty,
  checkMatterConflicts,
  createMatter,
  getMatter,
  normalizePartyName,
  recordLegalAudit,
  type ConflictCheckResult,
} from './matters.js';
import {
  addCrmTouchpoint,
  assertNoRestrictedDiscoveryInCrm,
  assignEvidenceBand,
  computeStatutoryLimitation,
  CrmComplianceError,
  listCrmTouchpoints,
  type CrmTouchpoint,
  type EvidenceBand,
  type ShortNoticeFlag,
} from './crm-shared.js';
import type { LegalPrivacyTier } from '../types.js';

export {
  addCrmTouchpoint,
  assertNoRestrictedDiscoveryInCrm,
  assignEvidenceBand,
  computeStatutoryLimitation,
  CrmComplianceError,
  listCrmTouchpoints,
  type CrmTouchpoint,
  type EvidenceBand,
  type ShortNoticeFlag,
};

export type CrmOrgType =
  | 'corporate_client'
  | 'opposing_corp'
  | 'law_firm'
  | 'court'
  | 'government'
  | 'referral_partner';

export type CrmContactRole =
  | 'client'
  | 'prospect'
  | 'opposing_counsel'
  | 'witness'
  | 'referral'
  | 'opposing_party';

export type CrmLeadStage =
  | 'conflict_prescreen'
  | 'conflict_cleared'
  | 'consult_scheduled'
  | 'engagement_sent'
  | 'retainer_pending'
  | 'retained'
  | 'declined'
  | 'closed_lost';

export interface CrmOrganization {
  id: string;
  userId: string;
  name: string;
  normalizedName: string;
  parentOrgId: string | null;
  orgType: CrmOrgType;
  incorporationNumber: string;
  incorporationJurisdiction: string;
  natureOfBusiness: string;
  domain: string;
  notes: string;
  evidenceSource: string;
  evidenceBand: EvidenceBand;
  createdAt: number;
  updatedAt: number;
}

export interface CrmContact {
  id: string;
  userId: string;
  organizationId: string | null;
  fullName: string;
  normalizedName: string;
  aliases: string[];
  email: string;
  phone: string;
  address: string;
  occupation: string;
  preferredLanguage: 'en' | 'fr';
  contactRole: CrmContactRole;
  sourceChannel: string;
  qcLaw25ConsentAt: number | null;
  evidenceSource: string;
  evidenceBand: EvidenceBand;
  verifiedBy: string;
  asOf: number;
  createdAt: number;
  updatedAt: number;
}

export interface CrmAdverseParty {
  fullName: string;
  role: string;
  aliases?: string[];
}

export interface CrmLead {
  id: string;
  userId: string;
  contactId: string | null;
  organizationId: string | null;
  referredByContactId: string | null;
  referralFeeDisclosedAt: number | null;
  title: string;
  jurisdiction: string;
  practiceArea: string;
  stage: CrmLeadStage;
  adverseParties: CrmAdverseParty[];
  substantiveSummary: string;
  incidentDateIso: string;
  limitationDateIso: string;
  shortNoticeFlag: ShortNoticeFlag;
  conflictStatus: 'unchecked' | 'clear' | 'potential_match' | 'conflict_detected' | 'blind_escalated';
  conflictCheckedAt: number | null;
  conflictWaiverNote: string;
  declineReason: string;
  nonEngagementSentAt: number | null;
  convertedMatterId: string | null;
  externalCrmSource: string;
  externalCrmId: string;
  createdAt: number;
  updatedAt: number;
}

function toOrg(row: any): CrmOrganization {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    normalizedName: String(row.normalized_name),
    parentOrgId: row.parent_org_id ? String(row.parent_org_id) : null,
    orgType: row.org_type as CrmOrgType,
    incorporationNumber: String(row.incorporation_number ?? ''),
    incorporationJurisdiction: String(row.incorporation_jurisdiction ?? ''),
    natureOfBusiness: String(row.nature_of_business ?? ''),
    domain: String(row.domain ?? ''),
    notes: String(row.notes ?? ''),
    evidenceSource: String(row.evidence_source ?? 'human_entry'),
    evidenceBand: (row.evidence_band || 'verified') as EvidenceBand,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function toContact(row: any): CrmContact {
  let aliases: string[] = [];
  try {
    const p = JSON.parse(row.aliases_json ?? '[]');
    if (Array.isArray(p)) aliases = p.map(String);
  } catch { /* empty */ }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    organizationId: row.organization_id ? String(row.organization_id) : null,
    fullName: String(row.full_name),
    normalizedName: String(row.normalized_name),
    aliases,
    email: String(row.email ?? ''),
    phone: String(row.phone ?? ''),
    address: String(row.address ?? ''),
    occupation: String(row.occupation ?? ''),
    preferredLanguage: row.preferred_language === 'fr' ? 'fr' : 'en',
    contactRole: row.contact_role as CrmContactRole,
    sourceChannel: String(row.source_channel ?? 'manual'),
    qcLaw25ConsentAt: typeof row.qc_law25_consent_at === 'number' ? row.qc_law25_consent_at : null,
    evidenceSource: String(row.evidence_source ?? 'human_entry'),
    evidenceBand: (row.evidence_band || 'verified') as EvidenceBand,
    verifiedBy: String(row.verified_by ?? ''),
    asOf: Number(row.as_of ?? row.updated_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function toLead(row: any): CrmLead {
  let adverseParties: CrmAdverseParty[] = [];
  try {
    const p = JSON.parse(row.adverse_parties_json ?? '[]');
    if (Array.isArray(p)) {
      adverseParties = p.map((x: any) =>
        typeof x === 'string'
          ? { fullName: x, role: 'opposing_party' }
          : { fullName: String(x?.fullName ?? x?.name ?? ''), role: String(x?.role ?? 'opposing_party'), aliases: Array.isArray(x?.aliases) ? x.aliases.map(String) : undefined },
      ).filter((x) => x.fullName.trim().length > 0);
    }
  } catch { /* empty */ }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    contactId: row.contact_id ? String(row.contact_id) : null,
    organizationId: row.organization_id ? String(row.organization_id) : null,
    referredByContactId: row.referred_by_contact_id ? String(row.referred_by_contact_id) : null,
    referralFeeDisclosedAt: typeof row.referral_fee_disclosed_at === 'number' ? row.referral_fee_disclosed_at : null,
    title: String(row.title),
    jurisdiction: String(row.jurisdiction ?? 'ca-on-scj-civil'),
    practiceArea: String(row.practice_area ?? ''),
    stage: row.stage as CrmLeadStage,
    adverseParties,
    substantiveSummary: String(row.substantive_summary ?? ''),
    incidentDateIso: String(row.incident_date_iso ?? ''),
    limitationDateIso: String(row.limitation_date_iso ?? ''),
    shortNoticeFlag: (row.short_notice_flag || 'none') as ShortNoticeFlag,
    conflictStatus: row.conflict_status,
    conflictCheckedAt: typeof row.conflict_checked_at === 'number' ? row.conflict_checked_at : null,
    conflictWaiverNote: String(row.conflict_waiver_note ?? ''),
    declineReason: String(row.decline_reason ?? ''),
    nonEngagementSentAt: typeof row.non_engagement_sent_at === 'number' ? row.non_engagement_sent_at : null,
    convertedMatterId: row.converted_matter_id ? String(row.converted_matter_id) : null,
    externalCrmSource: String(row.external_crm_source ?? ''),
    externalCrmId: String(row.external_crm_id ?? ''),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

// ---------- Organizations ----------

export function listCrmOrganizations(userId: string, q?: string): CrmOrganization[] {
  const query = (q || '').trim().toLowerCase();
  const rows = (
    query
      ? db
          .prepare(
            'SELECT * FROM crm_organizations WHERE user_id=? AND (lower(name) LIKE ? OR lower(domain) LIKE ?) ORDER BY updated_at DESC',
          )
          .all(userId, `%${query}%`, `%${query}%`)
      : db.prepare('SELECT * FROM crm_organizations WHERE user_id=? ORDER BY updated_at DESC').all(userId)
  ) as any[];
  return rows.map(toOrg);
}

export function createCrmOrganization(
  userId: string,
  input: {
    name: string;
    parentOrgId?: string | null;
    orgType?: CrmOrgType;
    incorporationNumber?: string;
    incorporationJurisdiction?: string;
    natureOfBusiness?: string;
    domain?: string;
    notes?: string;
    evidenceSource?: string;
  },
): CrmOrganization {
  const name = input.name.trim().slice(0, 200);
  if (!name) throw new Error('Organization name is required.');
  assertNoRestrictedDiscoveryInCrm(input.notes || '');
  const id = newId('org');
  const ts = now();
  const source = input.evidenceSource || 'human_entry';
  const band = assignEvidenceBand(source);
  db.prepare(
    `INSERT INTO crm_organizations(
       id, user_id, name, normalized_name, parent_org_id, org_type,
       incorporation_number, incorporation_jurisdiction, nature_of_business,
       domain, notes, evidence_source, evidence_band, created_at, updated_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    userId,
    name,
    normalizePartyName(name),
    input.parentOrgId || null,
    input.orgType ?? 'corporate_client',
    (input.incorporationNumber ?? '').trim().slice(0, 80),
    (input.incorporationJurisdiction ?? '').trim().slice(0, 80),
    (input.natureOfBusiness ?? '').trim().slice(0, 160),
    (input.domain ?? '').trim().slice(0, 120),
    (input.notes ?? '').trim().slice(0, 2000),
    source,
    band,
    ts,
    ts,
  );
  return toOrg(db.prepare('SELECT * FROM crm_organizations WHERE id=?').get(id));
}

// ---------- Contacts ----------

export function listCrmContacts(userId: string, q?: string): CrmContact[] {
  const query = (q || '').trim().toLowerCase();
  const rows = (
    query
      ? db
          .prepare(
            `SELECT * FROM crm_contacts
             WHERE user_id=? AND (lower(full_name) LIKE ? OR lower_email LIKE ? OR lower(phone) LIKE ?)
             ORDER BY updated_at DESC`,
          )
          .all(userId, `%${query}%`, `%${query}%`, `%${query}%`)
      : db.prepare('SELECT * FROM crm_contacts WHERE user_id=? ORDER BY updated_at DESC').all(userId)
  ) as any[];
  return rows.map(toContact);
}

export function getCrmContact(userId: string, contactId: string): CrmContact | null {
  const row = db.prepare('SELECT * FROM crm_contacts WHERE id=? AND user_id=?').get(contactId, userId);
  return row ? toContact(row) : null;
}

export function upsertCrmContact(
  userId: string,
  input: {
    id?: string;
    organizationId?: string | null;
    fullName: string;
    aliases?: string[];
    email?: string;
    phone?: string;
    address?: string;
    occupation?: string;
    preferredLanguage?: 'en' | 'fr';
    contactRole?: CrmContactRole;
    sourceChannel?: string;
    qcLaw25Consent?: boolean;
    evidenceSource?: string;
    isAgentWrite?: boolean;
  },
): CrmContact {
  const fullName = input.fullName.trim().slice(0, 200);
  if (!fullName) throw new Error('Contact full name is required.');
  assertNoRestrictedDiscoveryInCrm(`${fullName} ${input.address ?? ''} ${input.occupation ?? ''}`);

  const ts = now();
  const source = input.evidenceSource || (input.isAgentWrite ? 'intake_parse' : 'human_entry');
  const band = assignEvidenceBand(source);
  const email = (input.email ?? '').trim().slice(0, 200);
  const lowerEmail = email.toLowerCase();

  let existing: any = null;
  if (input.id) {
    existing = db.prepare('SELECT * FROM crm_contacts WHERE id=? AND user_id=?').get(input.id, userId);
  } else {
    if (lowerEmail) {
      existing = db.prepare('SELECT * FROM crm_contacts WHERE lower_email=? AND user_id=?').get(lowerEmail, userId);
    }
    if (!existing) {
      const normName = normalizePartyName(fullName);
      if (normName.length >= 2) {
        existing = db
          .prepare('SELECT * FROM crm_contacts WHERE normalized_name=? AND user_id=? ORDER BY updated_at DESC LIMIT 1')
          .get(normName, userId);
      }
    }
  }

  if (existing) {
    // Comp AI CRM MIT pattern: never allow an agent write (probable/possible) to overwrite human-verified fields!
    const existingIsHumanVerified = existing.evidence_band === 'verified' && Boolean(input.isAgentWrite);
    const nextName = existingIsHumanVerified ? String(existing.full_name) : fullName;
    const nextEmail = existingIsHumanVerified && existing.email ? String(existing.email) : email || String(existing.email ?? '');
    const nextPhone = existingIsHumanVerified && existing.phone ? String(existing.phone) : (input.phone ?? existing.phone ?? '').trim().slice(0, 60);
    const nextAddr = existingIsHumanVerified && existing.address ? String(existing.address) : (input.address ?? existing.address ?? '').trim().slice(0, 300);
    const nextOcc = existingIsHumanVerified && existing.occupation ? String(existing.occupation) : (input.occupation ?? existing.occupation ?? '').trim().slice(0, 120);
    const nextBand = existing.evidence_band === 'verified' ? 'verified' : band;

    db.prepare(
      `UPDATE crm_contacts SET
         organization_id=?, full_name=?, normalized_name=?, aliases_json=?,
         email=?, lower_email=?, phone=?, address=?, occupation=?,
         preferred_language=?, contact_role=?, qc_law25_consent_at=?,
         evidence_source=?, evidence_band=?, verified_by=?, as_of=?, updated_at=?
       WHERE id=? AND user_id=?`,
    ).run(
      input.organizationId !== undefined ? input.organizationId : existing.organization_id,
      nextName,
      normalizePartyName(nextName),
      input.aliases ? JSON.stringify(input.aliases.map((a) => a.trim()).filter(Boolean)) : existing.aliases_json,
      nextEmail,
      nextEmail.toLowerCase(),
      nextPhone,
      nextAddr,
      nextOcc,
      input.preferredLanguage ?? existing.preferred_language ?? 'en',
      input.contactRole ?? existing.contact_role ?? 'prospect',
      input.qcLaw25Consent ? (existing.qc_law25_consent_at ?? ts) : existing.qc_law25_consent_at,
      existingIsHumanVerified ? existing.evidence_source : source,
      nextBand,
      !input.isAgentWrite ? userId : existing.verified_by,
      ts,
      ts,
      existing.id,
      userId,
    );
    return toContact(db.prepare('SELECT * FROM crm_contacts WHERE id=?').get(existing.id));
  }

  const id = newId('cnt');
  db.prepare(
    `INSERT INTO crm_contacts(
       id, user_id, organization_id, full_name, normalized_name, aliases_json,
       email, lower_email, phone, address, occupation, preferred_language,
       contact_role, source_channel, qc_law25_consent_at,
       evidence_source, evidence_band, verified_by, as_of, created_at, updated_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    userId,
    input.organizationId ?? null,
    fullName,
    normalizePartyName(fullName),
    JSON.stringify((input.aliases ?? []).map((a) => a.trim()).filter(Boolean)),
    email,
    lowerEmail,
    (input.phone ?? '').trim().slice(0, 60),
    (input.address ?? '').trim().slice(0, 300),
    (input.occupation ?? '').trim().slice(0, 120),
    input.preferredLanguage ?? 'en',
    input.contactRole ?? 'prospect',
    (input.sourceChannel ?? 'manual').trim().slice(0, 60),
    input.qcLaw25Consent ? ts : null,
    source,
    band,
    !input.isAgentWrite ? userId : '',
    ts,
    ts,
    ts,
  );
  return toContact(db.prepare('SELECT * FROM crm_contacts WHERE id=?').get(id));
}

// ---------- 2-Stage Conflict-First Leads ----------

export function listCrmLeads(userId: string, opts: { stage?: string } = {}): CrmLead[] {
  const rows = (
    opts.stage
      ? db.prepare('SELECT * FROM crm_leads WHERE user_id=? AND stage=? ORDER BY updated_at DESC').all(userId, opts.stage)
      : db.prepare('SELECT * FROM crm_leads WHERE user_id=? ORDER BY updated_at DESC').all(userId)
  ) as any[];
  return rows.map(toLead);
}

export function getCrmLead(userId: string, leadId: string): CrmLead | null {
  const row = db.prepare('SELECT * FROM crm_leads WHERE id=? AND user_id=?').get(leadId, userId);
  return row ? toLead(row) : null;
}

export function createCrmLead(
  userId: string,
  input: {
    contactId?: string | null;
    organizationId?: string | null;
    referredByContactId?: string | null;
    title: string;
    jurisdiction?: string;
    practiceArea?: string;
    adverseParties?: CrmAdverseParty[];
    incidentDateIso?: string;
    shortNoticeFlag?: ShortNoticeFlag;
    externalCrmSource?: string;
    externalCrmId?: string;
  },
): CrmLead {
  const title = input.title.trim().slice(0, 200);
  if (!title) throw new Error('Lead title is required.');
  assertNoRestrictedDiscoveryInCrm(title);

  const id = newId('led');
  const ts = now();
  const jurisdiction = (input.jurisdiction || 'ca-on-scj-civil').trim().slice(0, 64);
  const incidentDateIso = (input.incidentDateIso || '').trim().slice(0, 16);
  const shortNoticeFlag = input.shortNoticeFlag ?? 'none';
  const lim = incidentDateIso
    ? computeStatutoryLimitation(jurisdiction, incidentDateIso, shortNoticeFlag).limitationDateIso
    : '';

  const adverse = (input.adverseParties ?? [])
    .map((a) => ({ fullName: a.fullName.trim().slice(0, 200), role: (a.role || 'opposing_party').trim().slice(0, 60), aliases: a.aliases }))
    .filter((a) => a.fullName.length > 0);

  db.prepare(
    `INSERT INTO crm_leads(
       id, user_id, contact_id, organization_id, referred_by_contact_id,
       title, jurisdiction, practice_area, stage, adverse_parties_json,
       substantive_summary, incident_date_iso, limitation_date_iso, short_notice_flag,
       conflict_status, external_crm_source, external_crm_id, created_at, updated_at
     ) VALUES (?,?,?,?,?,?,?,?,'conflict_prescreen',?,'',?,?,?,'unchecked',?,?,?,?)`,
  ).run(
    id,
    userId,
    input.contactId ?? null,
    input.organizationId ?? null,
    input.referredByContactId ?? null,
    title,
    jurisdiction,
    (input.practiceArea ?? '').trim().slice(0, 80),
    JSON.stringify(adverse),
    incidentDateIso,
    lim,
    shortNoticeFlag,
    (input.externalCrmSource ?? '').trim().slice(0, 40),
    (input.externalCrmId ?? '').trim().slice(0, 120),
    ts,
    ts,
  );
  recordLegalAudit({
    userId,
    actor: 'user',
    action: 'legal:crm_lead_created',
    detail: { leadId: id, jurisdiction, adversePartyCount: adverse.length, limitationDateIso: lim },
  });
  return toLead(db.prepare('SELECT * FROM crm_leads WHERE id=?').get(id));
}

export function runLeadConflictCheck(userId: string, leadId: string): { lead: CrmLead; conflict: ConflictCheckResult } {
  const lead = getCrmLead(userId, leadId);
  if (!lead) throw new CrmComplianceError('Lead not found.', 404, 'not_found');

  const candidateParties: { role: string; fullName: string; aliases?: string[] }[] = [];
  if (lead.contactId) {
    const contact = getCrmContact(userId, lead.contactId);
    if (contact) {
      candidateParties.push({ role: 'client', fullName: contact.fullName, aliases: contact.aliases });
    }
  }
  if (lead.organizationId) {
    const org = db.prepare('SELECT name FROM crm_organizations WHERE id=? AND user_id=?').get(lead.organizationId, userId) as any;
    if (org?.name) candidateParties.push({ role: 'client', fullName: String(org.name) });
  }
  for (const adv of lead.adverseParties) {
    candidateParties.push({ role: adv.role || 'opposing_party', fullName: adv.fullName, aliases: adv.aliases });
  }

  const conflict = checkMatterConflicts(userId, { excludeLeadId: lead.id, candidateParties });
  const nextStage: CrmLeadStage =
    lead.stage === 'conflict_prescreen' && conflict.status === 'clear' ? 'conflict_cleared' : lead.stage;

  const ts = now();
  db.prepare(
    'UPDATE crm_leads SET conflict_status=?, conflict_checked_at=?, stage=?, updated_at=? WHERE id=? AND user_id=?',
  ).run(conflict.status, conflict.checkedAt, nextStage, ts, lead.id, userId);

  return { lead: getCrmLead(userId, lead.id)!, conflict };
}

export function updateCrmLead(
  userId: string,
  leadId: string,
  patch: {
    title?: string;
    stage?: CrmLeadStage;
    practiceArea?: string;
    adverseParties?: CrmAdverseParty[];
    substantiveSummary?: string;
    incidentDateIso?: string;
    shortNoticeFlag?: ShortNoticeFlag;
    conflictWaiverNote?: string;
    declineReason?: string;
    referredByContactId?: string | null;
    referralFeeDisclosed?: boolean;
  },
): CrmLead {
  const lead = getCrmLead(userId, leadId);
  if (!lead) throw new CrmComplianceError('Lead not found.', 404, 'not_found');

  // 2-Stage Conflict-First Anti-Tainting Guard: NEVER store substantive confidential facts while conflict_status is unchecked or blind-blocked!
  if (patch.substantiveSummary && patch.substantiveSummary.trim().length > 0) {
    assertNoRestrictedDiscoveryInCrm(patch.substantiveSummary);
    if (lead.conflictStatus === 'unchecked') {
      throw new CrmComplianceError(
        'Conflict-First Intake Rule (MacDonald Estate): Run the firm-wide blind conflict check BEFORE recording substantive confidential facts for this inquiry.',
        422,
        'conflict_check_required_first',
      );
    }
    if (lead.conflictStatus === 'blind_escalated') {
      throw new CrmComplianceError(
        'Blocked by Blind Ethical-Wall Conflict Hit: Do NOT gather substantive confidential information until the firm Conflict Officer clears this matter.',
        403,
        'blind_conflict_blocked',
      );
    }
    if (lead.conflictStatus === 'conflict_detected' && !(patch.conflictWaiverNote || lead.conflictWaiverNote).trim()) {
      throw new CrmComplianceError(
        'Adverse conflict detected: record a written Conflict Waiver note or decline the inquiry with a Non-Engagement Letter before collecting substantive facts.',
        422,
        'conflict_waiver_required',
      );
    }
  }

  const ts = now();
  const nextIncident = patch.incidentDateIso !== undefined ? patch.incidentDateIso.trim().slice(0, 16) : lead.incidentDateIso;
  const nextShortNotice = patch.shortNoticeFlag ?? lead.shortNoticeFlag;
  const nextLim = nextIncident
    ? computeStatutoryLimitation(lead.jurisdiction, nextIncident, nextShortNotice).limitationDateIso
    : lead.limitationDateIso;
  const nextStage = patch.stage ?? lead.stage;

  db.prepare(
    `UPDATE crm_leads SET
       title=?, stage=?, practice_area=?, adverse_parties_json=?,
       substantive_summary=?, incident_date_iso=?, limitation_date_iso=?,
       short_notice_flag=?, conflict_waiver_note=?, decline_reason=?,
       referred_by_contact_id=?, referral_fee_disclosed_at=?, updated_at=?
     WHERE id=? AND user_id=?`,
  ).run(
    patch.title ? patch.title.trim().slice(0, 200) : lead.title,
    nextStage,
    patch.practiceArea !== undefined ? patch.practiceArea.trim().slice(0, 80) : lead.practiceArea,
    patch.adverseParties ? JSON.stringify(patch.adverseParties) : JSON.stringify(lead.adverseParties),
    patch.substantiveSummary !== undefined ? patch.substantiveSummary.trim().slice(0, 8000) : lead.substantiveSummary,
    nextIncident,
    nextLim,
    nextShortNotice,
    patch.conflictWaiverNote !== undefined ? patch.conflictWaiverNote.trim().slice(0, 1000) : lead.conflictWaiverNote,
    patch.declineReason !== undefined ? patch.declineReason.trim().slice(0, 1000) : lead.declineReason,
    patch.referredByContactId !== undefined ? patch.referredByContactId : lead.referredByContactId,
    patch.referralFeeDisclosed ? (lead.referralFeeDisclosedAt ?? ts) : lead.referralFeeDisclosedAt,
    ts,
    lead.id,
    userId,
  );
  return getCrmLead(userId, lead.id)!;
}

export function convertLeadToMatter(
  userId: string,
  leadId: string,
  opts: {
    privacyTier?: LegalPrivacyTier;
    courtName?: string;
    courtFileNumber?: string;
    provisionClientPortal?: boolean;
    conflictWaiverNote?: string;
  } = {},
): { lead: CrmLead; matterId: string; matter: ReturnType<typeof getMatter>; clientPortalProvisioned: boolean } {
  const lead = getCrmLead(userId, leadId);
  if (!lead) throw new CrmComplianceError('Lead not found.', 404, 'not_found');
  if (lead.convertedMatterId) {
    return {
      lead,
      matterId: lead.convertedMatterId,
      matter: getMatter(userId, lead.convertedMatterId),
      clientPortalProvisioned: false,
    };
  }
  if (lead.conflictStatus === 'unchecked') {
    throw new CrmComplianceError('Run firm-wide conflict check before converting a lead to an active Matter.', 422, 'conflict_unchecked');
  }
  if (lead.conflictStatus === 'blind_escalated') {
    throw new CrmComplianceError(
      'Cannot convert lead: blind ethical-wall conflict hit requires Conflict Officer resolution.',
      403,
      'blind_conflict_blocked',
    );
  }
  const waiver = (opts.conflictWaiverNote ?? lead.conflictWaiverNote).trim();
  if (lead.conflictStatus === 'conflict_detected' && !waiver) {
    throw new CrmComplianceError(
      'Cannot convert conflicted lead without an explicit written Conflict Waiver note.',
      422,
      'conflict_waiver_required',
    );
  }

  const contact = lead.contactId ? getCrmContact(userId, lead.contactId) : null;
  const jur = lead.jurisdiction || 'ca-on-scj-civil';
  const defaultTier: LegalPrivacyTier =
    jur.includes('family') || jur.includes('criminal') ? 'strict_local' : 'zero_retention_cloud';
  const privacyTier = opts.privacyTier ?? defaultTier;

  const ts = now();
  const result = db.transaction(() => {
    const matter = createMatter(userId, {
      title: lead.title,
      jurisdiction: jur,
      practiceArea: lead.practiceArea || 'litigation',
      courtName: opts.courtName ?? '',
      courtFileNumber: opts.courtFileNumber ?? '',
      workspaceMode: 'lawyer',
      privacyTier,
    });

    if (contact) {
      addMatterParty(userId, matter.id, {
        role: 'client',
        fullName: contact.fullName,
        aliases: contact.aliases,
      });
      db.prepare("UPDATE crm_contacts SET contact_role='client', updated_at=? WHERE id=? AND user_id=?").run(
        ts,
        contact.id,
        userId,
      );
    }
    for (const adv of lead.adverseParties) {
      addMatterParty(userId, matter.id, {
        role: adv.role || 'opposing_party',
        fullName: adv.fullName,
        aliases: adv.aliases,
      });
    }

    db.prepare(
      `UPDATE matters SET conflict_status=?, conflict_checked_at=?, updated_at=? WHERE id=?`,
    ).run(lead.conflictStatus, lead.conflictCheckedAt ?? ts, ts, matter.id);

    db.prepare(
      `UPDATE crm_leads
       SET stage='retained', converted_matter_id=?, conflict_waiver_note=?, updated_at=?
       WHERE id=? AND user_id=?`,
    ).run(matter.id, waiver, ts, lead.id, userId);

    db.prepare(
      `UPDATE crm_engagements_kyc SET matter_id=?, last_client_contact_at=COALESCE(last_client_contact_at, ?), updated_at=?
       WHERE lead_id=? AND user_id=?`,
    ).run(matter.id, ts, ts, lead.id, userId);

    let clientPortalProvisioned = false;
    if (opts.provisionClientPortal !== false && contact?.email) {
      upsertMatterMember({
        actorUserId: userId,
        matterId: matter.id,
        email: contact.email,
        displayName: contact.fullName,
        role: 'client_viewer',
      });
      clientPortalProvisioned = true;
    }

    // Seed 14-day anti-ghosting client status recheck automatically
    db.prepare(
      `INSERT INTO crm_recheck_queue(
         id, user_id, lead_id, matter_id, contact_id, recheck_kind, reason, run_after_ms, status, created_at, updated_at
       ) VALUES (?,?,?,?,?,'client_status_update',?,?,'pending',?,?)`,
    ).run(
      newId('rck'),
      userId,
      lead.id,
      matter.id,
      lead.contactId,
      '14-day Law Society r. 3.2-1 proactive client status update check after matter opening.',
      ts + 14 * 86_400_000,
      ts,
      ts,
    );

    return { matterId: matter.id, clientPortalProvisioned };
  }).immediate();

  recordLegalAudit({
    userId,
    matterId: result.matterId,
    actor: 'user',
    action: 'legal:crm_lead_converted',
    detail: { leadId: lead.id, matterId: result.matterId, clientPortalProvisioned: result.clientPortalProvisioned },
  });

  return {
    lead: getCrmLead(userId, lead.id)!,
    matterId: result.matterId,
    matter: getMatter(userId, result.matterId),
    clientPortalProvisioned: result.clientPortalProvisioned,
  };
}
