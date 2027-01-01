-- Legal AI Workbench Phase 7: Agent-Native Legal CRM (Stage 1 Core)
-- Lean 6-table schema covering Firm Contacts, Corporate Organizations (parent/subsidiary conflict tree),
-- 2-Stage Conflict-First Leads (including permanent declined-prospect conflict index),
-- Engagements & LSO By-Law 7.1 Vault-Encrypted KYC (6-year retention schedule),
-- Client-Visible Portal Touchpoints, and Offline Self-Scheduling Agent Recheck Queue.
-- All monetary values stored in integer CAD cents; all uploaded KYC scans encrypted via AES-256-GCM (.vault.key).

CREATE TABLE IF NOT EXISTS crm_organizations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  parent_org_id TEXT REFERENCES crm_organizations(id) ON DELETE SET NULL,
  org_type TEXT NOT NULL DEFAULT 'corporate_client'
    CHECK (org_type IN ('corporate_client', 'opposing_corp', 'law_firm', 'court', 'government', 'referral_partner')),
  incorporation_number TEXT NOT NULL DEFAULT '',
  incorporation_jurisdiction TEXT NOT NULL DEFAULT '',
  nature_of_business TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  evidence_source TEXT NOT NULL DEFAULT 'human_entry',
  evidence_band TEXT NOT NULL DEFAULT 'verified' CHECK (evidence_band IN ('verified', 'probable', 'possible')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crm_orgs_norm ON crm_organizations(normalized_name);
CREATE INDEX IF NOT EXISTS idx_crm_orgs_parent ON crm_organizations(parent_org_id);
CREATE INDEX IF NOT EXISTS idx_crm_orgs_user ON crm_organizations(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS crm_contacts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organization_id TEXT REFERENCES crm_organizations(id) ON DELETE SET NULL,
  full_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  email TEXT NOT NULL DEFAULT '',
  lower_email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  occupation TEXT NOT NULL DEFAULT '',
  preferred_language TEXT NOT NULL DEFAULT 'en' CHECK (preferred_language IN ('en', 'fr')),
  contact_role TEXT NOT NULL DEFAULT 'prospect'
    CHECK (contact_role IN ('client', 'prospect', 'opposing_counsel', 'witness', 'referral', 'opposing_party')),
  source_channel TEXT NOT NULL DEFAULT 'manual',
  qc_law25_consent_at INTEGER,
  evidence_source TEXT NOT NULL DEFAULT 'human_entry',
  evidence_band TEXT NOT NULL DEFAULT 'verified' CHECK (evidence_band IN ('verified', 'probable', 'possible')),
  verified_by TEXT NOT NULL DEFAULT '',
  as_of INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crm_contacts_norm ON crm_contacts(normalized_name);
CREATE INDEX IF NOT EXISTS idx_crm_contacts_email ON crm_contacts(lower_email);
CREATE INDEX IF NOT EXISTS idx_crm_contacts_org ON crm_contacts(organization_id);
CREATE INDEX IF NOT EXISTS idx_crm_contacts_user ON crm_contacts(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS crm_leads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
  organization_id TEXT REFERENCES crm_organizations(id) ON DELETE SET NULL,
  referred_by_contact_id TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
  referral_fee_disclosed_at INTEGER,
  title TEXT NOT NULL,
  jurisdiction TEXT NOT NULL DEFAULT 'ca-on-scj-civil',
  practice_area TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'conflict_prescreen'
    CHECK (stage IN (
      'conflict_prescreen',
      'conflict_cleared',
      'consult_scheduled',
      'engagement_sent',
      'retainer_pending',
      'retained',
      'declined',
      'closed_lost'
    )),
  adverse_parties_json TEXT NOT NULL DEFAULT '[]',
  substantive_summary TEXT NOT NULL DEFAULT '',
  incident_date_iso TEXT NOT NULL DEFAULT '',
  limitation_date_iso TEXT NOT NULL DEFAULT '',
  short_notice_flag TEXT NOT NULL DEFAULT 'none'
    CHECK (short_notice_flag IN ('none', 'municipal_10d', 'crown_60d', 'statutory_appeal', 'custom')),
  conflict_status TEXT NOT NULL DEFAULT 'unchecked'
    CHECK (conflict_status IN ('unchecked', 'clear', 'potential_match', 'conflict_detected', 'blind_escalated')),
  conflict_checked_at INTEGER,
  conflict_waiver_note TEXT NOT NULL DEFAULT '',
  decline_reason TEXT NOT NULL DEFAULT '',
  non_engagement_sent_at INTEGER,
  converted_matter_id TEXT REFERENCES matters(id) ON DELETE SET NULL,
  external_crm_source TEXT NOT NULL DEFAULT '',
  external_crm_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crm_leads_stage ON crm_leads(user_id, stage, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_crm_leads_matter ON crm_leads(converted_matter_id);
CREATE INDEX IF NOT EXISTS idx_crm_leads_limit ON crm_leads(limitation_date_iso);

CREATE TABLE IF NOT EXISTS crm_engagements_kyc (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lead_id TEXT REFERENCES crm_leads(id) ON DELETE SET NULL,
  matter_id TEXT REFERENCES matters(id) ON DELETE CASCADE,
  contact_id TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
  letter_type TEXT NOT NULL DEFAULT 'engagement'
    CHECK (letter_type IN ('engagement', 'limited_scope', 'non_engagement', 'closing_disengagement')),
  retainer_structure TEXT NOT NULL DEFAULT 'sole'
    CHECK (retainer_structure IN ('sole', 'joint_retainer', 'limited_scope_unbundled')),
  joint_retainer_consent_at INTEGER,
  ila_warning_required INTEGER NOT NULL DEFAULT 0,
  fee_model TEXT NOT NULL DEFAULT 'hourly'
    CHECK (fee_model IN ('hourly', 'flat_fee', 'contingency', 'legal_aid')),
  hourly_rate_cents INTEGER NOT NULL DEFAULT 35000,
  retainer_target_cents INTEGER NOT NULL DEFAULT 250000,
  evergreen_floor_cents INTEGER NOT NULL DEFAULT 50000,
  client_update_cadence_days INTEGER NOT NULL DEFAULT 14,
  last_client_contact_at INTEGER,
  scope_summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'sent', 'signed', 'declined', 'closed')),
  signed_at INTEGER,
  closed_at INTEGER,
  kyc_identification_complete INTEGER NOT NULL DEFAULT 0,
  kyc_method TEXT NOT NULL DEFAULT 'not_started'
    CHECK (kyc_method IN ('not_started', 'exempt_legal_fees', 'govt_photo_id', 'dual_process', 'credit_file', 'agent_verified')),
  kyc_verified_at INTEGER,
  kyc_verified_by TEXT NOT NULL DEFAULT '',
  source_of_funds_note TEXT NOT NULL DEFAULT '',
  beneficial_owners_json TEXT NOT NULL DEFAULT '[]',
  kyc_artifact_enc_blob BLOB,
  kyc_artifact_iv BLOB,
  kyc_artifact_tag BLOB,
  kyc_artifact_key_id TEXT NOT NULL DEFAULT '',
  kyc_artifact_mime TEXT NOT NULL DEFAULT '',
  kyc_artifact_filename TEXT NOT NULL DEFAULT '',
  retention_until_iso TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crm_eng_matter ON crm_engagements_kyc(matter_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_crm_eng_lead ON crm_engagements_kyc(lead_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS crm_touchpoints (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
  lead_id TEXT REFERENCES crm_leads(id) ON DELETE SET NULL,
  matter_id TEXT REFERENCES matters(id) ON DELETE CASCADE,
  channel TEXT NOT NULL DEFAULT 'consult'
    CHECK (channel IN ('portal', 'email_draft', 'phone', 'consult', 'letter', 'sms')),
  direction TEXT NOT NULL DEFAULT 'outbound'
    CHECK (direction IN ('inbound', 'outbound', 'internal')),
  subject TEXT NOT NULL,
  summary TEXT NOT NULL,
  client_visible INTEGER NOT NULL DEFAULT 0,
  evidence_source TEXT NOT NULL DEFAULT 'human_entry',
  evidence_band TEXT NOT NULL DEFAULT 'verified' CHECK (evidence_band IN ('verified', 'probable', 'possible')),
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crm_touchpoints_matter ON crm_touchpoints(matter_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_crm_touchpoints_lead ON crm_touchpoints(lead_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_crm_touchpoints_contact ON crm_touchpoints(contact_id, created_at DESC);

CREATE TABLE IF NOT EXISTS crm_recheck_queue (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lead_id TEXT REFERENCES crm_leads(id) ON DELETE CASCADE,
  matter_id TEXT REFERENCES matters(id) ON DELETE CASCADE,
  contact_id TEXT REFERENCES crm_contacts(id) ON DELETE SET NULL,
  recheck_kind TEXT NOT NULL
    CHECK (recheck_kind IN (
      'unsigned_engagement',
      'pending_kyc',
      'low_trust_retainer',
      'stale_lead',
      'client_status_update',
      'limitation_warning',
      'kyc_retention_review',
      'custom'
    )),
  reason TEXT NOT NULL,
  run_after_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'leased', 'completed', 'dismissed', 'failed')),
  leased_until_ms INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_crm_recheck_due ON crm_recheck_queue(status, run_after_ms ASC);
CREATE INDEX IF NOT EXISTS idx_crm_recheck_user ON crm_recheck_queue(user_id, status, run_after_ms ASC);
