-- 008: Legal AI Workbench — Profiles, Matters, Ethical Walls, Chain-of-Custody, Citations, Filing Checks, Deadlines & Time Entries

CREATE TABLE IF NOT EXISTS user_legal_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  workspace_mode TEXT NOT NULL DEFAULT 'lawyer' CHECK(workspace_mode IN ('lawyer', 'srl')),
  default_jurisdiction TEXT NOT NULL DEFAULT 'ca-on-scj-civil',
  firm_name TEXT NOT NULL DEFAULT '',
  bar_number TEXT NOT NULL DEFAULT '',
  srl_disclaimer_ack_at INTEGER,
  srl_disclaimer_version TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS matters (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  matter_number TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  jurisdiction TEXT NOT NULL DEFAULT 'ca-on-scj-civil',
  court_name TEXT NOT NULL DEFAULT '',
  court_file_number TEXT NOT NULL DEFAULT '',
  practice_area TEXT NOT NULL DEFAULT '',
  workspace_mode TEXT NOT NULL DEFAULT 'lawyer' CHECK(workspace_mode IN ('lawyer', 'srl')),
  privacy_tier TEXT NOT NULL DEFAULT 'strict_local' CHECK(privacy_tier IN ('standard_cloud', 'zero_retention_cloud', 'strict_local')),
  qc_law25_pia_attested_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  conflict_status TEXT NOT NULL DEFAULT 'unchecked',
  conflict_checked_at INTEGER,
  legal_hold INTEGER NOT NULL DEFAULT 0,
  spool_enabled INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matters_user_status ON matters(user_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_matters_user_number ON matters(user_id, matter_number);

CREATE TABLE IF NOT EXISTS matter_parties (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  full_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  is_minor INTEGER NOT NULL DEFAULT 0,
  redact_in_filings INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matter_parties_matter ON matter_parties(matter_id);
CREATE INDEX IF NOT EXISTS idx_matter_parties_normalized_name ON matter_parties(normalized_name);

CREATE TABLE IF NOT EXISTS matter_evidence (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  exhibit_label TEXT NOT NULL DEFAULT '',
  rel_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  byte_size INTEGER NOT NULL DEFAULT 0,
  page_count INTEGER,
  ocr_text_path TEXT,
  source_origin TEXT NOT NULL DEFAULT 'client_provided' CHECK(source_origin IN ('client_provided', 'opposing_discovery_r30_1', 'crown_disclosure', 'public_record')),
  publication_ban_json TEXT,
  taint_level INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matter_evidence_matter ON matter_evidence(matter_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_matter_evidence_sha ON matter_evidence(matter_id, sha256);

CREATE TABLE IF NOT EXISTS matter_citations (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  run_id TEXT,
  step_id TEXT,
  raw_citation TEXT NOT NULL,
  canonical_citation TEXT NOT NULL,
  citation_type TEXT NOT NULL DEFAULT 'case',
  source_tool TEXT NOT NULL DEFAULT '',
  canlii_url TEXT,
  court TEXT,
  decision_date TEXT,
  treatment_status TEXT NOT NULL DEFAULT 'unknown',
  verification_depth TEXT NOT NULL DEFAULT 'unverified' CHECK(verification_depth IN ('full_text', 'metadata_only', 'unverified')),
  cached_text_path TEXT,
  pinpoint_paragraphs_json TEXT,
  payload_sha256 TEXT,
  verified_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matter_citations_matter ON matter_citations(matter_id, verified_at DESC);
CREATE INDEX IF NOT EXISTS idx_matter_citations_canonical ON matter_citations(matter_id, canonical_citation);

CREATE TABLE IF NOT EXISTS matter_filing_checks (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  artifact_path TEXT NOT NULL,
  jurisdiction TEXT NOT NULL,
  form_code TEXT NOT NULL DEFAULT '',
  verdict TEXT NOT NULL CHECK(verdict IN ('pass', 'warn', 'block')),
  checks_json TEXT NOT NULL DEFAULT '[]',
  citation_audit_json TEXT NOT NULL DEFAULT '{}',
  quote_audit_json TEXT NOT NULL DEFAULT '{}',
  pii_findings_json TEXT NOT NULL DEFAULT '[]',
  attested_by_user_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matter_filing_checks_matter ON matter_filing_checks(matter_id, created_at DESC);

CREATE TABLE IF NOT EXISTS matter_deadlines (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  rule_ref TEXT NOT NULL DEFAULT '',
  due_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  routine_id TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matter_deadlines_matter_due ON matter_deadlines(matter_id, due_at ASC);

CREATE TABLE IF NOT EXISTS matter_time_entries (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id TEXT,
  duration_minutes INTEGER NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  billable INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matter_time_entries_matter ON matter_time_entries(matter_id, created_at DESC);
