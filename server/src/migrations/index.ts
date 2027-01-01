import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

function hasTable(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

function hasColumn(db: Database.Database, table: string, col: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
}

function addColumn(db: Database.Database, table: string, col: string, ddl: string) {
  if (!hasColumn(db, table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
}

/**
 * Ensures additive Legal AI Workbench columns exist idempotently across pre-existing tables
 * (ethical wall `matter_id`, ZDR/prompt-cache flags, stdio MCP columns, and skill legal scopes).
 */
export function ensureLegalColumns(db: Database.Database) {
  for (const table of ['rows', 'runs', 'memories', 'tasks', 'approvals', 'delegations', 'audit_log'] as const) {
    if (hasTable(db, table)) {
      addColumn(db, table, 'matter_id', 'TEXT');
    }
  }

  if (hasTable(db, 'rows')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_rows_bot_matter_seq ON rows(bot_id, matter_id, seq)');
  }
  if (hasTable(db, 'runs')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_runs_matter_started ON runs(matter_id, started_at DESC)');
  }
  if (hasTable(db, 'memories')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_memories_bot_matter ON memories(bot_id, matter_id, created_at DESC)');
  }
  if (hasTable(db, 'tasks')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_matter ON tasks(matter_id, updated_at DESC)');
  }
  if (hasTable(db, 'approvals')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_approvals_matter ON approvals(matter_id, status)');
  }
  if (hasTable(db, 'delegations')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_delegations_matter ON delegations(matter_id, created_at DESC)');
  }
  if (hasTable(db, 'audit_log')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_audit_log_matter ON audit_log(matter_id, created_at DESC)');
  }

  if (hasTable(db, 'provider_credentials')) {
    addColumn(db, 'provider_credentials', 'zdr_verified', 'INTEGER NOT NULL DEFAULT 0');
    addColumn(db, 'provider_credentials', 'disable_prompt_cache', 'INTEGER NOT NULL DEFAULT 0');
  }

  if (hasTable(db, 'mcp_servers')) {
    addColumn(db, 'mcp_servers', 'transport', "TEXT NOT NULL DEFAULT 'http'");
    addColumn(db, 'mcp_servers', 'command', 'TEXT');
    addColumn(db, 'mcp_servers', 'args_json', "TEXT NOT NULL DEFAULT '[]'");
    addColumn(db, 'mcp_servers', 'env_iv', 'BLOB');
    addColumn(db, 'mcp_servers', 'env_tag', 'BLOB');
    addColumn(db, 'mcp_servers', 'env_ct', 'BLOB');
    addColumn(db, 'mcp_servers', 'timeout_ms', 'INTEGER NOT NULL DEFAULT 20000');
    addColumn(db, 'mcp_servers', 'read_only_tools_json', "TEXT NOT NULL DEFAULT '[]'");
    addColumn(db, 'mcp_servers', 'tools_fingerprint_sha256', 'TEXT');
  }

  if (hasTable(db, 'skills')) {
    addColumn(db, 'skills', 'jurisdiction', 'TEXT');
    addColumn(db, 'skills', 'mode_scope', "TEXT NOT NULL DEFAULT 'both'");
    addColumn(db, 'skills', 'is_firm_precedent', 'INTEGER NOT NULL DEFAULT 0');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS legal_precedents (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'motion',
      jurisdiction TEXT NOT NULL DEFAULT 'ca-on-scj-civil',
      form_code TEXT NOT NULL DEFAULT '',
      source_matter_id TEXT,
      source_origin TEXT NOT NULL DEFAULT 'client_provided',
      body_markdown TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      scrubbed_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_legal_precedents_user ON legal_precedents(user_id, updated_at DESC);
  `);
}

/**
 * Ensures legacy columns previously created lazily across db.ts, db-config.ts, subagents.ts,
 * rooms.ts, and triggers.ts exist before numbered SQL migrations run.
 */
function ensureLegacyColumns(db: Database.Database) {
  addColumn(db, 'bots', 'voice', "TEXT NOT NULL DEFAULT 'luna'");
  addColumn(db, 'bots', 'voice_speed', 'REAL NOT NULL DEFAULT 1');
  addColumn(db, 'bots', 'voice_language', "TEXT NOT NULL DEFAULT 'auto'");
  addColumn(db, 'bots', 'model', 'TEXT');
  addColumn(db, 'bots', 'provider', 'TEXT');
  addColumn(db, 'bots', 'engine', 'TEXT');
  addColumn(db, 'bots', 'engine_port', 'INTEGER');
  addColumn(db, 'bots', 'handback_at', 'INTEGER');
  addColumn(db, 'bots', 'parent_bot_id', 'TEXT');
  addColumn(db, 'bots', 'hidden', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'bots', 'kind', "TEXT NOT NULL DEFAULT 'agent'");
  addColumn(db, 'bots', 'members', 'TEXT');
  addColumn(db, 'screens', 'width', 'INTEGER');
  addColumn(db, 'screens', 'height', 'INTEGER');
  addColumn(db, 'approvals', 'tools', 'TEXT');
  addColumn(db, 'auth_sessions', 'owner', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'skills', 'description', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'skills', 'updated_at', 'INTEGER');
  addColumn(db, 'memories', 'source', "TEXT NOT NULL DEFAULT 'chat'");
  addColumn(db, 'routines', 'trigger_id', 'TEXT');
  addColumn(db, 'routines', 'trigger_config', 'TEXT');
}

/**
 * Ensures Phase 2A additive columns on existing tables exist idempotently (SQLite lacks ADD COLUMN IF NOT EXISTS).
 */
function ensurePhase2Columns(db: Database.Database) {
  addColumn(db, 'bots', 'auth_preference', "TEXT NOT NULL DEFAULT 'subscription_first'");
  addColumn(db, 'bots', 'fallback_provider_id', 'TEXT');
  addColumn(db, 'bots', 'fallback_model_id', 'TEXT');
  addColumn(db, 'bots', 'compute_tier', "TEXT NOT NULL DEFAULT 'headless'");
  addColumn(db, 'bots', 'context_used_tokens', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'bots', 'context_window', 'INTEGER NOT NULL DEFAULT 0');

  addColumn(db, 'approvals', 'run_id', 'TEXT');
  addColumn(db, 'approvals', 'step_id', 'TEXT');
  addColumn(db, 'approvals', 'category', "TEXT NOT NULL DEFAULT 'composio'");
  addColumn(db, 'approvals', 'full_args_json', 'TEXT');
  addColumn(db, 'approvals', 'edited_args_json', 'TEXT');
  addColumn(db, 'approvals', 'diff_text', 'TEXT');
  addColumn(db, 'approvals', 'expires_at', 'INTEGER');
  addColumn(db, 'approvals', 'taint_level', 'INTEGER NOT NULL DEFAULT 0');

  addColumn(db, 'skills', 'version', 'INTEGER NOT NULL DEFAULT 1');
  addColumn(db, 'skills', 'source', "TEXT NOT NULL DEFAULT 'manual'");

  // Phase 4 (100x): Per-bot governance, catalog provenance, and routine dry-run / circuit-breaker lifecycle
  addColumn(db, 'bots', 'allowed_toolkits_json', 'TEXT');
  addColumn(db, 'bots', 'max_daily_spend_usd', 'REAL');
  addColumn(db, 'bots', 'max_monthly_spend_usd', 'REAL');
  addColumn(db, 'bots', 'egress_allowlist_json', 'TEXT');
  addColumn(db, 'bots', 'source_catalog_slug', 'TEXT');
  addColumn(db, 'bots', 'source_catalog_version', 'TEXT');

  addColumn(db, 'routines', 'lifecycle_state', "TEXT NOT NULL DEFAULT 'active'");
  addColumn(db, 'routines', 'dry_run_verified_at', 'INTEGER');
  addColumn(db, 'routines', 'consecutive_failures', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'routines', 'last_error', 'TEXT');
  addColumn(db, 'routines', 'last_dry_run_json', 'TEXT');
}

function resolveMigrationsDir(): string {
  const here = path.dirname(new URL(import.meta.url).pathname);
  if (fs.existsSync(here) && fs.readdirSync(here).some((f) => f.endsWith('.sql'))) return here;
  const fallback = path.resolve(here, '../../src/migrations');
  if (fs.existsSync(fallback)) return fallback;
  return here;
}

export function runMigrations(db: Database.Database) {
  ensureLegacyColumns(db);
  ensurePhase2Columns(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[]).map((r) => r.version),
  );

  const dir = resolveMigrationsDir();
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));

  const record = db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)');
  for (const file of files) {
    const version = Number(file.split('_')[0]);
    if (applied.has(version)) continue;
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      record.run(version, file, Date.now());
    })();
  }
  // Idempotent post-migration columns on tables created in migration 002+
  if (hasTable(db, 'runs')) {
    addColumn(db, 'runs', 'initial_taint_level', 'INTEGER NOT NULL DEFAULT 0');
  }
  ensureLegalColumns(db);
}
