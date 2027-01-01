import { apiJson } from '../http';
import type { Matter } from './types-core';

export type EvidenceBand = 'verified' | 'probable' | 'possible';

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

export type ShortNoticeFlag = 'none' | 'municipal_10d' | 'crown_60d' | 'statutory_appeal' | 'custom';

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

export type LetterType = 'engagement' | 'limited_scope' | 'non_engagement' | 'closing_disengagement';
export type RetainerStructure = 'sole' | 'joint_retainer' | 'limited_scope_unbundled';
export type FeeModel = 'hourly' | 'flat_fee' | 'contingency' | 'legal_aid';
export type KycMethod =
  | 'not_started'
  | 'exempt_legal_fees'
  | 'govt_photo_id'
  | 'dual_process'
  | 'credit_file'
  | 'agent_verified';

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

export interface CrmSummary {
  ok: true;
  uncheckedConflicts: number;
  dueRechecks: number;
  activeLeads: number;
  totalContacts: number;
}

export interface CrmLeadConflictResponse {
  ok: true;
  lead: CrmLead;
  conflict: {
    status: string;
    checkedAt: number;
    matches: Array<{
      matchedMatterId: string;
      matchedMatterTitle: string;
      matchedPartyName: string;
      matchedPartyRole: string;
      candidateName: string;
      reason: string;
      blindRedacted?: boolean;
    }>;
  };
}

export const legalCrmApi = {
  getCrmSummary: () => apiJson<CrmSummary>('GET', '/legal/crm/summary'),

  listCrmOrganizations: (q?: string) =>
    apiJson<{ organizations: CrmOrganization[] }>(
      'GET',
      `/legal/crm/organizations${q ? `?q=${encodeURIComponent(q)}` : ''}`,
    ),
  createCrmOrganization: (body: {
    name: string;
    parentOrgId?: string | null;
    orgType?: CrmOrgType;
    incorporationNumber?: string;
    incorporationJurisdiction?: string;
    natureOfBusiness?: string;
    domain?: string;
    notes?: string;
  }) => apiJson<{ organization: CrmOrganization }>('POST', '/legal/crm/organizations', body),

  listCrmContacts: (q?: string) =>
    apiJson<{ contacts: CrmContact[] }>(
      'GET',
      `/legal/crm/contacts${q ? `?q=${encodeURIComponent(q)}` : ''}`,
    ),
  upsertCrmContact: (body: {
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
  }) => apiJson<{ contact: CrmContact }>('POST', '/legal/crm/contacts', body),

  listCrmLeads: (stage?: string) =>
    apiJson<{ leads: CrmLead[] }>(
      'GET',
      `/legal/crm/leads${stage ? `?stage=${encodeURIComponent(stage)}` : ''}`,
    ),
  createCrmLead: (body: {
    contactId?: string | null;
    organizationId?: string | null;
    referredByContactId?: string | null;
    title: string;
    jurisdiction?: string;
    practiceArea?: string;
    adverseParties?: CrmAdverseParty[];
    incidentDateIso?: string;
    shortNoticeFlag?: ShortNoticeFlag;
  }) => apiJson<{ lead: CrmLead }>('POST', '/legal/crm/leads', body),
  updateCrmLead: (
    id: string,
    body: Partial<{
      title: string;
      stage: CrmLeadStage;
      practiceArea: string;
      adverseParties: CrmAdverseParty[];
      substantiveSummary: string;
      incidentDateIso: string;
      shortNoticeFlag: ShortNoticeFlag;
      conflictWaiverNote: string;
      declineReason: string;
      referredByContactId: string | null;
      referralFeeDisclosed: boolean;
    }>,
  ) => apiJson<{ lead: CrmLead }>('PATCH', `/legal/crm/leads/${encodeURIComponent(id)}`, body),
  runCrmLeadConflictCheck: (id: string) =>
    apiJson<CrmLeadConflictResponse>('POST', `/legal/crm/leads/${encodeURIComponent(id)}/conflict-check`),
  convertCrmLeadToMatter: (
    id: string,
    body: {
      privacyTier?: 'strict_local' | 'zero_retention_cloud' | 'standard_cloud';
      courtName?: string;
      courtFileNumber?: string;
      provisionClientPortal?: boolean;
      conflictWaiverNote?: string;
    } = {},
  ) =>
    apiJson<{ ok: true; lead: CrmLead; matterId: string; matter: Matter; clientPortalProvisioned: boolean }>(
      'POST',
      `/legal/crm/leads/${encodeURIComponent(id)}/convert`,
      body,
    ),

  listCrmEngagements: (opts: { matterId?: string; leadId?: string } = {}) => {
    const qs = new URLSearchParams();
    if (opts.matterId) qs.set('matterId', opts.matterId);
    if (opts.leadId) qs.set('leadId', opts.leadId);
    const s = qs.toString();
    return apiJson<{ engagements: CrmEngagementKyc[] }>('GET', `/legal/crm/engagements${s ? `?${s}` : ''}`);
  },
  createCrmEngagement: (body: {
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
  }) => apiJson<{ engagement: CrmEngagementKyc }>('POST', '/legal/crm/engagements', body),
  updateCrmEngagement: (
    id: string,
    body: {
      status?: 'draft' | 'sent' | 'signed' | 'declined' | 'closed';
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
  ) =>
    apiJson<{ engagement: CrmEngagementKyc }>(
      'PATCH',
      `/legal/crm/engagements/${encodeURIComponent(id)}`,
      body,
    ),
  uploadCrmKycArtifact: async (id: string, file: File): Promise<{ ok: true; engagement: CrmEngagementKyc }> => {
    const res = await fetch(`/api/legal/crm/engagements/${encodeURIComponent(id)}/kyc-artifact`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name || 'kyc_id_scan.pdf'),
      },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `KYC upload failed (${res.status})`);
    return data;
  },
  engagementLetterUrl: (id: string, format: 'pdf' | 'docx') =>
    `/api/legal/crm/engagements/${encodeURIComponent(id)}/letter.${format}`,
  kycArtifactUrl: (id: string) => `/api/legal/crm/engagements/${encodeURIComponent(id)}/kyc-artifact`,

  listCrmTouchpoints: (opts: { matterId?: string; leadId?: string; contactId?: string } = {}) => {
    const qs = new URLSearchParams();
    if (opts.matterId) qs.set('matterId', opts.matterId);
    if (opts.leadId) qs.set('leadId', opts.leadId);
    if (opts.contactId) qs.set('contactId', opts.contactId);
    const s = qs.toString();
    return apiJson<{ touchpoints: CrmTouchpoint[] }>('GET', `/legal/crm/touchpoints${s ? `?${s}` : ''}`);
  },
  addCrmTouchpoint: (body: {
    contactId?: string | null;
    leadId?: string | null;
    matterId?: string | null;
    channel?: CrmTouchpoint['channel'];
    direction?: CrmTouchpoint['direction'];
    subject: string;
    summary: string;
    clientVisible?: boolean;
  }) => apiJson<{ touchpoint: CrmTouchpoint }>('POST', '/legal/crm/touchpoints', body),

  listCrmRechecks: (opts: { status?: string; matterId?: string; leadId?: string } = {}) => {
    const qs = new URLSearchParams();
    if (opts.status) qs.set('status', opts.status);
    if (opts.matterId) qs.set('matterId', opts.matterId);
    if (opts.leadId) qs.set('leadId', opts.leadId);
    const s = qs.toString();
    return apiJson<{ rechecks: CrmRecheckItem[] }>('GET', `/legal/crm/rechecks${s ? `?${s}` : ''}`);
  },
  scheduleCrmRecheck: (body: {
    leadId?: string | null;
    matterId?: string | null;
    contactId?: string | null;
    recheckKind: CrmRecheckKind;
    reason: string;
    runAfterMs?: number;
  }) => apiJson<{ recheck: CrmRecheckItem }>('POST', '/legal/crm/rechecks', body),
  updateCrmRecheckStatus: (id: string, status: 'completed' | 'dismissed' | 'pending') =>
    apiJson<{ recheck: CrmRecheckItem }>('PATCH', `/legal/crm/rechecks/${encodeURIComponent(id)}`, {
      status,
    }),
  sweepCrmRechecks: () =>
    apiJson<{
      ok: true;
      enqueuedAuto: number;
      dueChecked: number;
      triggered: number;
      autoResolved: number;
      externalChannelsSent: number;
      dueItems: CrmRecheckItem[];
    }>('POST', '/legal/crm/rechecks/sweep'),

  installCrmMcpPreset: (body: {
    preset: 'relaticle' | 'twenty';
    url: string;
    authMode?: 'none' | 'bearer' | 'api_key' | 'header';
    secret?: string;
  }) =>
    apiJson<{
      ok: true;
      server: { id: string; slug: string; name: string; toolCount: number; status: string };
      created: boolean;
      testResult: { ok: boolean; latencyMs: number; toolCount: number; error?: string };
    }>('POST', '/mcp-servers/presets/crm', body),
};
