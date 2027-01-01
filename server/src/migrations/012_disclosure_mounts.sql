-- Phase 7b: Read-Only Linked Local Disclosure Folders (Owner Local-Only, Per-Matter Ethical Wall)
-- Enables lawyers on local machines to attach multi-GB disclosure productions (e.g., 6.4 GB Crown/OSC
-- disclosure folders) read-only to ONE specific matter without duplicating GBs on disk or bloating backups.

CREATE TABLE IF NOT EXISTS matter_disclosure_mounts (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  host_path TEXT NOT NULL,
  source_origin TEXT NOT NULL DEFAULT 'crown_disclosure'
    CHECK (source_origin IN ('crown_disclosure', 'opposing_discovery_r30_1', 'client_provided', 'public_record')),
  publication_ban_json TEXT,
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(matter_id, host_path)
);

CREATE INDEX IF NOT EXISTS idx_disclosure_mounts_matter ON matter_disclosure_mounts(matter_id, created_at DESC);
