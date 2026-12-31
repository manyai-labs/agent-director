-- Legal AI Workbench Phase 5: Trust/Retainer Accounting (LSO By-Law 9), Legal Invoices & Multi-User Firm RBAC
-- All monetary columns are stored as integer cents (CAD) to eliminate floating-point rounding drift.

CREATE TABLE IF NOT EXISTS matter_trust_ledger (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('retainer_deposit', 'trust_disbursement', 'trust_to_general_transfer', 'refund_to_client')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  balance_after_cents INTEGER NOT NULL CHECK (balance_after_cents >= 0),
  reference_number TEXT NOT NULL DEFAULT '',
  payee_or_payor TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL,
  entry_date TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matter_trust_ledger_matter
  ON matter_trust_ledger(matter_id, created_at ASC);

CREATE TABLE IF NOT EXISTS matter_invoices (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invoice_number TEXT NOT NULL,
  issue_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  client_name TEXT NOT NULL,
  counsel_name TEXT NOT NULL DEFAULT '',
  hourly_rate_cents INTEGER NOT NULL DEFAULT 35000,
  fees_cents INTEGER NOT NULL DEFAULT 0,
  disbursements_cents INTEGER NOT NULL DEFAULT 0,
  hst_rate REAL NOT NULL DEFAULT 0.13,
  hst_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  trust_applied_cents INTEGER NOT NULL DEFAULT 0,
  balance_due_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'issued' CHECK (status IN ('draft', 'issued', 'paid', 'void')),
  line_items_json TEXT NOT NULL DEFAULT '[]',
  disbursements_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_matter_invoices_matter
  ON matter_invoices(matter_id, created_at DESC);

CREATE TABLE IF NOT EXISTS matter_members (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  email TEXT NOT NULL,
  lower_email TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK (role IN ('lead_counsel', 'associate', 'paralegal', 'client_viewer', 'screened_out')),
  screen_reason TEXT NOT NULL DEFAULT '',
  granted_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(matter_id, lower_email)
);

CREATE INDEX IF NOT EXISTS idx_matter_members_matter
  ON matter_members(matter_id, role);
CREATE INDEX IF NOT EXISTS idx_matter_members_user
  ON matter_members(user_id);
CREATE INDEX IF NOT EXISTS idx_matter_members_email
  ON matter_members(lower_email);
