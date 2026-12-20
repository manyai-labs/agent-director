-- 006: Outbound MCP Client, Live Bot Directory Cache (FTS5), Per-Bot Governance & Structured Delegations

CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  auth_mode TEXT NOT NULL DEFAULT 'none' CHECK (auth_mode IN ('none', 'bearer', 'api_key', 'header')),
  auth_header_name TEXT NOT NULL DEFAULT 'Authorization',
  key_id TEXT NOT NULL DEFAULT 'v1',
  secret_iv BLOB,
  secret_tag BLOB,
  secret_ct BLOB,
  secret_hint TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'error')),
  tools_cache_json TEXT,
  tools_cached_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_mcp_servers_user ON mcp_servers(user_id, status);

CREATE TABLE IF NOT EXISTS bot_mcp_servers (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, server_id)
);

CREATE INDEX IF NOT EXISTS idx_bot_mcp_servers_server ON bot_mcp_servers(server_id);

CREATE TABLE IF NOT EXISTS catalog_bots (
  slug TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'botdirectory',
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'General',
  description TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  frontmatter_json TEXT NOT NULL DEFAULT '{}',
  required_tools_json TEXT NOT NULL DEFAULT '[]',
  required_mcp_json TEXT NOT NULL DEFAULT '[]',
  works_count INTEGER NOT NULL DEFAULT 0,
  rating_avg REAL NOT NULL DEFAULT 0,
  rating_count INTEGER NOT NULL DEFAULT 0,
  author TEXT NOT NULL DEFAULT '',
  source_url TEXT,
  added_at TEXT,
  updated_at INTEGER NOT NULL,
  raw_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_catalog_bots_cat ON catalog_bots(category, works_count DESC);
CREATE INDEX IF NOT EXISTS idx_catalog_bots_source ON catalog_bots(source, updated_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS catalog_bots_fts USING fts5(
  slug UNINDEXED,
  name,
  category,
  description,
  body,
  required_tools,
  content='catalog_bots',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS catalog_bots_ai AFTER INSERT ON catalog_bots BEGIN
  INSERT INTO catalog_bots_fts(rowid, slug, name, category, description, body, required_tools)
  VALUES (new.rowid, new.slug, new.name, new.category, new.description, new.body, new.required_tools_json);
END;

CREATE TRIGGER IF NOT EXISTS catalog_bots_ad AFTER DELETE ON catalog_bots BEGIN
  INSERT INTO catalog_bots_fts(catalog_bots_fts, rowid, slug, name, category, description, body, required_tools)
  VALUES ('delete', old.rowid, old.slug, old.name, old.category, old.description, old.body, old.required_tools_json);
END;

CREATE TRIGGER IF NOT EXISTS catalog_bots_au AFTER UPDATE ON catalog_bots BEGIN
  INSERT INTO catalog_bots_fts(catalog_bots_fts, rowid, slug, name, category, description, body, required_tools)
  VALUES ('delete', old.rowid, old.slug, old.name, old.category, old.description, old.body, old.required_tools_json);
  INSERT INTO catalog_bots_fts(rowid, slug, name, category, description, body, required_tools)
  VALUES (new.rowid, new.slug, new.name, new.category, new.description, new.body, new.required_tools_json);
END;

CREATE TABLE IF NOT EXISTS catalog_sync_state (
  source TEXT PRIMARY KEY,
  cursor TEXT NOT NULL DEFAULT 'start',
  synced_count INTEGER NOT NULL DEFAULT 0,
  last_synced_at INTEGER,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS delegations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL,
  parent_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  parent_run_id TEXT,
  child_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  child_run_id TEXT,
  task_id TEXT,
  objective TEXT NOT NULL,
  schema_json TEXT,
  attach_files_json TEXT NOT NULL DEFAULT '[]',
  output_text TEXT,
  output_files_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'timed_out', 'cancelled')),
  child_taint_level INTEGER NOT NULL DEFAULT 2,
  depth INTEGER NOT NULL DEFAULT 1,
  timeout_at INTEGER,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_delegations_batch ON delegations(batch_id, status);
CREATE INDEX IF NOT EXISTS idx_delegations_parent ON delegations(parent_bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_delegations_child ON delegations(child_bot_id, status);
