#!/usr/bin/env node
/**
 * Online WAL-safe backup of Chief of Staff's SQLite database + encryption/VAPID key files.
 *
 * Usage:
 *   node --env-file-if-exists=.env scripts/backup-bothq.mjs [--out-dir ./data/backups] [--keep 14]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

// Lock down permissions of any newly created backup files/dirs from the moment they are created.
process.umask(0o077);

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

const args = process.argv.slice(2);
const argVal = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
};

const rootDir = path.resolve(new URL('..', import.meta.url).pathname);
const dbPath = path.resolve(rootDir, expandHome(process.env.DB_PATH || 'data/bothq.db'));
const dataDir = path.resolve(rootDir, expandHome(process.env.DATA_DIR || path.dirname(dbPath)));
const backupRoot = path.resolve(rootDir, expandHome(argVal('--out-dir') || process.env.BACKUP_DIR || path.join(dataDir, 'backups')));
const keep = Math.max(1, Number(argVal('--keep') || process.env.BACKUP_KEEP || 14) || 14);

if (!fs.existsSync(dbPath)) {
  console.error(`[backup] Database not found at ${dbPath}`);
  process.exit(1);
}

fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
try { fs.chmodSync(backupRoot, 0o700); } catch { /* ignore */ }

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const tmpDir = path.join(backupRoot, `.tmp-bothq-${stamp}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
let snapDir = path.join(backupRoot, `bothq-${stamp}`);
if (fs.existsSync(snapDir)) {
  snapDir = path.join(backupRoot, `bothq-${stamp}-${crypto.randomBytes(2).toString('hex')}`);
}
fs.mkdirSync(tmpDir, { mode: 0o700 });

const destDb = path.join(tmpDir, 'bothq.db');
let integrity = 'unknown';
const copiedKeys = [];
let dbSize = 0;

try {
  const src = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    await src.backup(destDb);
  } finally {
    src.close();
  }
  fs.chmodSync(destDb, 0o600);

  // Verify the backed-up SQLite file passes integrity_check before promoting the snapshot.
  const verify = new Database(destDb, { readonly: true });
  try {
    const res = verify.pragma('integrity_check', { simple: true });
    integrity = String(res);
  } finally {
    verify.close();
  }
  if (integrity.toLowerCase() !== 'ok') {
    throw new Error(`Backup failed PRAGMA integrity_check: ${integrity}`);
  }

  // Copy local encryption & VAPID key material (regular files only, never symlinks, mode 0600).
  for (const keyFile of ['.vault.key', '.vapid.json']) {
    const srcKey = path.join(dataDir, keyFile);
    let st;
    try {
      st = fs.lstatSync(srcKey);
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      throw e;
    }
    if (!st.isFile()) {
      throw new Error(`Refusing to back up non-regular key file: ${srcKey}`);
    }
    const bytes = fs.readFileSync(srcKey);
    const dstKey = path.join(tmpDir, keyFile);
    fs.writeFileSync(dstKey, bytes, { mode: 0o600 });
    fs.chmodSync(dstKey, 0o600);
    copiedKeys.push(keyFile);
  }

  dbSize = fs.statSync(destDb).size;
  fs.renameSync(tmpDir, snapDir);
} catch (err) {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error(`[backup] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

// Prune old snapshots beyond retention count ONLY after the new snapshot is promoted cleanly.
const entries = fs
  .readdirSync(backupRoot, { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name.startsWith('bothq-'))
  .map((e) => e.name)
  .sort();
let pruned = 0;
while (entries.length > keep) {
  const oldest = entries.shift();
  if (oldest) {
    fs.rmSync(path.join(backupRoot, oldest), { recursive: true, force: true });
    pruned++;
  }
}

console.log(
  JSON.stringify({
    ok: true,
    snapshot: snapDir,
    dbBytes: dbSize,
    integrity,
    copiedKeys,
    retained: entries.length,
    pruned,
  }),
);
