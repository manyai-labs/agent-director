-- Runtime / System non-secret setting overrides (.env fallback when absent)
CREATE TABLE IF NOT EXISTS runtime_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Encrypted vault storage for optional instance-level integration keys (e.g. COMPOSIO_API_KEY, E2B_API_KEY)
CREATE TABLE IF NOT EXISTS integration_keys (
  key_name TEXT PRIMARY KEY,
  key_id TEXT NOT NULL DEFAULT 'v1',
  secret_enc BLOB NOT NULL,
  iv BLOB NOT NULL,
  tag BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);
