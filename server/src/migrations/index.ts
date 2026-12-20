import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

function hasColumn(db: Database.Database, table: string, col: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
}

function addColumn(db: Database.Database, table: string, col: string, ddl: string) {
  if (!hasColumn(db, table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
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
  if ((db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get() as any)) {
    addColumn(db, 'runs', 'initial_taint_level', 'INTEGER NOT NULL DEFAULT 0');
  }
}
