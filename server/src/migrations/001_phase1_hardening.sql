-- Phase 1 Hardening & Clean Foundation Migration
-- Consolidated schema additions, dead table cleanup, real OIDC/OAuth identity & CSRF state stores,
-- relational integrity on screens, and SQLite FTS5 full-text search on transcript rows.

-- 1. Drop dead pre-Hermes tables (memories table is intentionally kept for embedded SQLite fallback).
DROP TABLE IF EXISTS llm_items;
DROP TABLE IF EXISTS pending_turns;
DROP TABLE IF EXISTS memory_jobs;
DROP TABLE IF EXISTS compactions;
DROP TABLE IF EXISTS login_attempts;

-- 2. Canonical OIDC / OAuth 2.0 identity binding (prevents cross-provider email-collision takeover).
CREATE TABLE IF NOT EXISTS auth_identities (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS auth_identities_user ON auth_identities(user_id);

-- 3. Single-use CSRF + PKCE state store for Google OIDC, GitHub OAuth 2.0, and Composio /api/apps/callback.
CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  user_id TEXT,
  purpose TEXT NOT NULL CHECK(purpose IN ('login_google', 'login_github', 'composio_app')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  code_verifier TEXT,
  nonce TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS oauth_states_expires ON oauth_states(expires_at);

-- 4. Canonical proactivity table (previously created lazily inside proactive.ts).
CREATE TABLE IF NOT EXISTS proactivity (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  times TEXT NOT NULL DEFAULT '["09:00","16:30"]',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  last_fired TEXT,
  silent_streak INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 5. Rebuild screens with FK ON DELETE CASCADE and UNIQUE(screen_id).
CREATE TABLE IF NOT EXISTS screens_v2 (
  bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  screen_id TEXT NOT NULL UNIQUE,
  last_used_at INTEGER NOT NULL,
  width INTEGER,
  height INTEGER
);
INSERT OR IGNORE INTO screens_v2(bot_id, user_id, screen_id, last_used_at, width, height)
  SELECT s.bot_id, s.user_id, s.screen_id, s.last_used_at, s.width, s.height
  FROM screens s
  JOIN bots b ON b.id = s.bot_id
  JOIN users u ON u.id = s.user_id
  ORDER BY s.last_used_at DESC;
DROP TABLE screens;
ALTER TABLE screens_v2 RENAME TO screens;

-- 6. SQLite FTS5 full-text search index over transcript rows.
CREATE VIRTUAL TABLE IF NOT EXISTS rows_fts USING fts5(
  bot_id UNINDEXED,
  generation UNINDEXED,
  seq UNINDEXED,
  text,
  tokenize = 'unicode61 remove_diacritics 2'
);

DROP TRIGGER IF EXISTS rows_fts_ai;
DROP TRIGGER IF EXISTS rows_fts_au;
DROP TRIGGER IF EXISTS rows_fts_ad;

CREATE TRIGGER rows_fts_ai AFTER INSERT ON rows
WHEN NEW.kind IN ('message', 'event', 'card', 'notice')
BEGIN
  INSERT INTO rows_fts(rowid, bot_id, generation, seq, text)
  VALUES (
    NEW.rowid,
    NEW.bot_id,
    NEW.generation,
    NEW.seq,
    trim(
      coalesce(json_extract(NEW.body, '$.text'), '') || ' ' ||
      coalesce(json_extract(NEW.body, '$.title'), '') || ' ' ||
      coalesce(json_extract(NEW.body, '$.detail'), '') || ' ' ||
      coalesce(json_extract(NEW.body, '$.question'), '') || ' ' ||
      coalesce(json_extract(NEW.body, '$.answer'), '') || ' ' ||
      coalesce(json_extract(NEW.body, '$.subject'), '')
    )
  );
END;

CREATE TRIGGER rows_fts_ad AFTER DELETE ON rows
BEGIN
  DELETE FROM rows_fts WHERE rowid = OLD.rowid;
END;

CREATE TRIGGER rows_fts_au AFTER UPDATE OF body, kind ON rows
BEGIN
  DELETE FROM rows_fts WHERE rowid = OLD.rowid;
  INSERT INTO rows_fts(rowid, bot_id, generation, seq, text)
  SELECT
    NEW.rowid,
    NEW.bot_id,
    NEW.generation,
    NEW.seq,
    trim(
      coalesce(json_extract(NEW.body, '$.text'), '') || ' ' ||
      coalesce(json_extract(NEW.body, '$.title'), '') || ' ' ||
      coalesce(json_extract(NEW.body, '$.detail'), '') || ' ' ||
      coalesce(json_extract(NEW.body, '$.question'), '') || ' ' ||
      coalesce(json_extract(NEW.body, '$.answer'), '') || ' ' ||
      coalesce(json_extract(NEW.body, '$.subject'), '')
    )
  WHERE NEW.kind IN ('message', 'event', 'card', 'notice');
END;

-- One-time backfill of any pre-existing transcript rows into rows_fts.
DELETE FROM rows_fts;
INSERT INTO rows_fts(rowid, bot_id, generation, seq, text)
SELECT
  rowid,
  bot_id,
  generation,
  seq,
  trim(
    coalesce(json_extract(body, '$.text'), '') || ' ' ||
    coalesce(json_extract(body, '$.title'), '') || ' ' ||
    coalesce(json_extract(body, '$.detail'), '') || ' ' ||
    coalesce(json_extract(body, '$.question'), '') || ' ' ||
    coalesce(json_extract(body, '$.answer'), '') || ' ' ||
    coalesce(json_extract(body, '$.subject'), '')
  )
FROM rows
WHERE kind IN ('message', 'event', 'card', 'notice');
