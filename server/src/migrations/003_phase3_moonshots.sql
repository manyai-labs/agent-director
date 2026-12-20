-- Phase 3 Moonshots: DVR Turn Replay & Fork, CDP Demo-to-Skill Compiler,
-- Out-of-Band Signed-POST Push Notifications, and Durable Run Snapshots.

CREATE TABLE IF NOT EXISTS run_snapshots (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  messages_json TEXT NOT NULL,
  taint_level INTEGER NOT NULL DEFAULT 0 CHECK(taint_level BETWEEN 0 AND 3),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS run_keyframes (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  step_seq INTEGER NOT NULL,
  mime TEXT NOT NULL DEFAULT 'image/jpeg',
  image_b64 TEXT NOT NULL,
  caption TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_keyframes_run_step ON run_keyframes(run_id, step_seq ASC);

CREATE TABLE IF NOT EXISTS cdp_recordings (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('recording','stopped','compiled')),
  events_json TEXT NOT NULL DEFAULT '[]',
  narration TEXT NOT NULL DEFAULT '',
  compiled_skill_name TEXT,
  compiled_skill_md TEXT,
  spool_path TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_cdp_recordings_bot ON cdp_recordings(bot_id, started_at DESC);

CREATE TABLE IF NOT EXISTS notification_channels (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('webpush','slack','telegram','webhook')),
  label TEXT NOT NULL DEFAULT '',
  key_id TEXT NOT NULL DEFAULT 'v1',
  target_enc BLOB NOT NULL,
  iv BLOB NOT NULL,
  tag BLOB NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_sent_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notification_channels_user ON notification_channels(user_id);

CREATE TABLE IF NOT EXISTS signed_action_tokens (
  token_hash TEXT PRIMARY KEY,
  approval_id TEXT NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_signed_action_tokens_exp ON signed_action_tokens(expires_at);
