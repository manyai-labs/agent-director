-- 007: Community BotDirectory feedback ledger & Scoped Inbound External MCP access tokens

CREATE TABLE IF NOT EXISTS catalog_feedback (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  catalog_slug TEXT NOT NULL,
  works INTEGER NOT NULL DEFAULT 1,
  rating INTEGER,
  comment TEXT NOT NULL DEFAULT '',
  include_receipt INTEGER NOT NULL DEFAULT 1,
  remote_status TEXT NOT NULL DEFAULT 'recorded_local',
  remote_error TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_catalog_feedback_bot ON catalog_feedback(bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_catalog_feedback_slug ON catalog_feedback(catalog_slug, created_at DESC);

CREATE TABLE IF NOT EXISTS mcp_access_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  scope_mode TEXT NOT NULL DEFAULT 'selected',
  allowed_bot_ids_json TEXT NOT NULL DEFAULT '[]',
  permissions TEXT NOT NULL DEFAULT 'read_and_message',
  expires_at INTEGER,
  revoked_at INTEGER,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_access_tokens_user ON mcp_access_tokens(user_id, created_at DESC);
