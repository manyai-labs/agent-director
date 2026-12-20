-- Phase 2A Runtime, Vault, Durable Execution, PolicyBroker, Usage Limits, Audit Log & 3-Tier Sandboxes Migration
-- Strictly consumes every table created here; migrates legacy `policies` and `screens` rows atomically.

-- 1. Encrypted per-user model provider credentials (API keys, OAuth tokens, local CLI sub status)
CREATE TABLE IF NOT EXISTS provider_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  auth_mode TEXT NOT NULL CHECK(auth_mode IN ('api_key', 'oauth', 'cli_sub')),
  label TEXT NOT NULL DEFAULT '',
  base_url TEXT,
  key_id TEXT NOT NULL DEFAULT 'v1',
  secret_enc BLOB,
  iv BLOB,
  tag BLOB,
  refresh_token_enc BLOB,
  refresh_iv BLOB,
  refresh_tag BLOB,
  expires_at INTEGER,
  scopes TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  last_checked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS provider_credentials_user_provider ON provider_credentials(user_id, provider_id);

-- 2. Isolated routine execution records (keeps noisy routine/event chatter out of main DM transcript)
CREATE TABLE IF NOT EXISTS routine_runs (
  id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id TEXT,
  status TEXT NOT NULL,
  trigger_payload_json TEXT,
  summary TEXT,
  dm_notified INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS routine_runs_bot_started ON routine_runs(bot_id, started_at DESC);
CREATE INDEX IF NOT EXISTS routine_runs_routine_started ON routine_runs(routine_id, started_at DESC);

-- 3. Durable agent runs ledger
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  routine_run_id TEXT REFERENCES routine_runs(id) ON DELETE SET NULL,
  parent_run_id TEXT,
  task_id TEXT,
  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('user', 'routine', 'event', 'bot', 'room', 'voice')),
  runtime_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'waiting_approval', 'waiting_user', 'completed', 'failed', 'cancelled', 'indeterminate')),
  taint_level INTEGER NOT NULL DEFAULT 0 CHECK(taint_level BETWEEN 0 AND 3),
  served_provider TEXT,
  served_model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  cost_estimated INTEGER NOT NULL DEFAULT 0,
  steps INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS runs_bot_started ON runs(bot_id, started_at DESC);
CREATE INDEX IF NOT EXISTS runs_user_started ON runs(user_id, started_at DESC);
CREATE INDEX IF NOT EXISTS runs_status ON runs(status);

-- 4. Per-step tool dispatch ledger (idempotency state machine for crash recovery)
CREATE TABLE IF NOT EXISTS run_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  call_id TEXT,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  result_summary TEXT,
  result_output TEXT,
  dispatch_state TEXT NOT NULL CHECK(dispatch_state IN ('pending', 'awaiting_approval', 'dispatched', 'completed', 'denied', 'error', 'indeterminate_after_crash')),
  taint_level INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(run_id, seq)
);
CREATE INDEX IF NOT EXISTS run_steps_run_seq ON run_steps(run_id, seq);

-- 5. Durable mid-run inbox (live steer, approval resolution, control handback, provider switch, cancel)
CREATE TABLE IF NOT EXISTS run_inbox (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('steer', 'approval_resolved', 'control_handback', 'provider_switch', 'cancel')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  consumed_at_step INTEGER
);
CREATE INDEX IF NOT EXISTS run_inbox_run_pending ON run_inbox(run_id, consumed_at_step, created_at);

-- 6. Resumable run checkpoints (survives approvals and server restarts)
CREATE TABLE IF NOT EXISTS run_checkpoints (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  schema_version INTEGER NOT NULL DEFAULT 1,
  runtime_id TEXT NOT NULL,
  cli_session_id TEXT,
  messages_json TEXT NOT NULL,
  pending_calls_json TEXT NOT NULL DEFAULT '[]',
  taint_level INTEGER NOT NULL DEFAULT 0,
  step_count INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 7. Upgrade policies table to per-bot + taint-aware RBAC (migrating always_allow -> allow, blocked -> block)
CREATE TABLE IF NOT EXISTS policies_v2 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT REFERENCES bots(id) ON DELETE CASCADE,
  tool_pattern TEXT NOT NULL,
  require_max_taint INTEGER NOT NULL DEFAULT 2,
  mode TEXT NOT NULL CHECK(mode IN ('allow', 'ask', 'block')),
  created_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO policies_v2(id, user_id, bot_id, tool_pattern, require_max_taint, mode, created_at)
  SELECT
    'pol_' || lower(hex(randomblob(8))),
    p.user_id,
    NULL,
    p.tool,
    2,
    CASE lower(p.mode)
      WHEN 'always_allow' THEN 'allow'
      WHEN 'allow' THEN 'allow'
      WHEN 'blocked' THEN 'block'
      WHEN 'block' THEN 'block'
      ELSE 'ask'
    END,
    CAST(strftime('%s','now') AS INTEGER) * 1000
  FROM policies p
  JOIN users u ON u.id = p.user_id;

DROP TABLE policies;
ALTER TABLE policies_v2 RENAME TO policies;
CREATE UNIQUE INDEX IF NOT EXISTS policies_scope_tool ON policies(user_id, COALESCE(bot_id, ''), UPPER(tool_pattern));
CREATE INDEX IF NOT EXISTS policies_user_bot ON policies(user_id, bot_id);

-- 8. Per-user spend and step guardrails
CREATE TABLE IF NOT EXISTS usage_limits (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  max_steps_per_run INTEGER NOT NULL DEFAULT 30,
  max_usd_per_run REAL NOT NULL DEFAULT 2.0,
  max_usd_per_day REAL NOT NULL DEFAULT 20.0
);

-- 9. Immutable security & governance audit log
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  bot_id TEXT,
  run_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_log_user_created ON audit_log(user_id, created_at DESC);

-- 10. Per-bot compute sandboxes (Tier 2 Chromium CDP, Tier 3 Full X11, or legacy Orgo)
CREATE TABLE IF NOT EXISTS sandboxes (
  bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  tier TEXT NOT NULL CHECK(tier IN ('browser', 'desktop', 'orgo')),
  external_id TEXT UNIQUE,
  status TEXT NOT NULL,
  profile_volume TEXT,
  width INTEGER,
  height INTEGER,
  last_used_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO sandboxes(bot_id, user_id, provider, tier, external_id, status, profile_volume, width, height, last_used_at)
  SELECT
    s.bot_id,
    s.user_id,
    'orgo',
    'orgo',
    s.screen_id,
    'running',
    NULL,
    s.width,
    s.height,
    s.last_used_at
  FROM screens s
  JOIN bots b ON b.id = s.bot_id
  JOIN users u ON u.id = s.user_id;
