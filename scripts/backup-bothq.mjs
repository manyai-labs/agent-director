#!/usr/bin/env node
/**
 * Online WAL-safe backup of Chief of Staff's SQLite database, encryption/VAPID key files,
 * AND immutable Legal Matter files (`data/matters/` — `0444` exhibits, OCR text, court filings),
 * with a `0600` SHA-256 integrity manifest and optional AES-256-GCM database encryption.
 *
 * Usage:
 *   node --env-file-if-exists=.env scripts/backup-bothq.mjs [--out-dir ./data/backups] [--keep 14] [--encrypt] [--skip-matters]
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

function sha256File(absPath) {
  const fd = fs.openSync(absPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Symlink-safe recursive copy of `data/matters/` preserving immutable `0444` originals,
 * skipping transient `.tmp*` files, and recording SHA-256 checksums for every file.
 */
function copyMattersTree(srcRoot, dstRoot, manifestEntries) {
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (srcDir, dstDir, relPrefix) => {
    fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dstDir, 0o700); } catch { /* ignore */ }
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.tmp') || entry.name.startsWith('.upload_')) continue;
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const st = fs.lstatSync(srcPath);
      if (st.isSymbolicLink()) continue; // never follow symlinks
      if (st.isDirectory()) {
        walk(srcPath, dstPath, relPath);
      } else if (st.isFile()) {
        fs.copyFileSync(srcPath, dstPath);
        const isOriginal = relPath.includes('/evidence/originals/');
        const mode = isOriginal ? 0o444 : 0o600;
        try { fs.chmodSync(dstPath, mode); } catch { /* ignore */ }
        manifestEntries.push({
          path: `matters/${relPath}`,
          bytes: st.size,
          sha256: sha256File(dstPath),
        });
        fileCount++;
        totalBytes += st.size;
      }
    }
  };

  walk(srcRoot, dstRoot, '');
  return { fileCount, totalBytes };
}

function encryptFileAesGcm(srcPath, dstPath, keyBytes) {
  const key = crypto.createHash('sha256').update(keyBytes).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plain = fs.readFileSync(srcPath);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  const out = Buffer.concat([Buffer.from('BOTHQE1\n', 'ascii'), iv, tag, enc]);
  fs.writeFileSync(dstPath, out, { mode: 0o600 });
  fs.chmodSync(dstPath, 0o600);
  return out.length;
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
const encryptEnabled = args.includes('--encrypt') || process.env.BACKUP_ENCRYPT === '1';
const skipMatters = args.includes('--skip-matters');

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
const manifestEntries = [];
let dbSize = 0;
let encryptedDbBytes = null;
let mattersSummary = { fileCount: 0, totalBytes: 0 };

try {
  const src = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    await src.backup(destDb);
  } finally {
    src.close();
  }
  fs.chmodSync(destDb, 0o600);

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

  dbSize = fs.statSync(destDb).size;
  manifestEntries.push({ path: 'bothq.db', bytes: dbSize, sha256: sha256File(destDb) });

  let vaultKeyBytes = null;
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
    if (keyFile === '.vault.key') vaultKeyBytes = bytes;
    const dstKey = path.join(tmpDir, keyFile);
    fs.writeFileSync(dstKey, bytes, { mode: 0o600 });
    fs.chmodSync(dstKey, 0o600);
    copiedKeys.push(keyFile);
    manifestEntries.push({ path: keyFile, bytes: bytes.length, sha256: sha256File(dstKey) });
  }

  if (encryptEnabled) {
    const keySource = process.env.BACKUP_PASSPHRASE
      ? Buffer.from(process.env.BACKUP_PASSPHRASE, 'utf8')
      : vaultKeyBytes;
    if (!keySource || keySource.length === 0) {
      throw new Error('--encrypt requires BACKUP_PASSPHRASE or an existing data/.vault.key');
    }
    const encPath = path.join(tmpDir, 'bothq.db.enc');
    encryptedDbBytes = encryptFileAesGcm(destDb, encPath, keySource);
    manifestEntries.push({ path: 'bothq.db.enc', bytes: encryptedDbBytes, sha256: sha256File(encPath) });
    fs.unlinkSync(destDb);
  }

  const mattersSrc = path.join(dataDir, 'matters');
  if (!skipMatters && fs.existsSync(mattersSrc) && fs.lstatSync(mattersSrc).isDirectory()) {
    mattersSummary = copyMattersTree(mattersSrc, path.join(tmpDir, 'matters'), manifestEntries);
  }

  const manifestPath = path.join(tmpDir, 'manifest.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        version: 2,
        createdAt: new Date().toISOString(),
        integrity,
        encrypted: encryptEnabled,
        files: manifestEntries,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  fs.chmodSync(manifestPath, 0o600);

  fs.renameSync(tmpDir, snapDir);
} catch (err) {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error(`[backup] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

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
    encrypted: encryptEnabled,
    ...(encryptedDbBytes !== null ? { encryptedDbBytes } : {}),
    integrity,
    copiedKeys,
    mattersFiles: mattersSummary.fileCount,
    mattersBytes: mattersSummary.totalBytes,
    manifestFiles: manifestEntries.length,
    retained: entries.length,
    pruned,
  }),
);
