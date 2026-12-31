#!/usr/bin/env node
/**
 * Online WAL-safe backup of Chief of Staff's SQLite database, encryption/VAPID key files,
 * AND immutable Legal Matter files (`data/matters/` — `0444` exhibits, OCR text, court filings),
 * with a `0600` SHA-256 integrity manifest and optional scrypt + AES-256-GCM encryption.
 *
 * When `--encrypt` (or `BACKUP_ENCRYPT=1`) is enabled:
 * - Requires an external `BACKUP_PASSPHRASE` or `--passphrase-file` / `BACKUP_PASSPHRASE_FILE`
 *   (stored outside the backup directory; never writes `.vault.key` alongside encrypted data).
 * - Encrypts `bothq.db`, `.vault.key`, `.vapid.json`, AND every file under `data/matters/` with
 *   per-file random 16-byte salt + `scryptSync` + 12-byte random IV + AES-256-GCM (`BOTHQE2\n`).
 * - Leaves zero plaintext keys or privileged client files inside the encrypted snapshot.
 *
 * Usage:
 *   node --env-file-if-exists=.env scripts/backup-bothq.mjs [--out-dir ./data/backups] [--keep 14] [--encrypt] [--passphrase-file ~/.config/bothq/backup.passphrase] [--skip-matters]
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
 * Streaming AES-256-GCM file encryption with per-file random 16B salt + scryptSync KDF.
 * Header format: "BOTHQE2\n" (8B) | salt (16B) | iv (12B) | ciphertext (...) | authTag (16B).
 */
function encryptFileAesGcm(srcPath, dstPath, passphrase) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const inFd = fs.openSync(srcPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const outFd = fs.openSync(dstPath, fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_WRONLY, 0o600);
  const buf = Buffer.allocUnsafe(1024 * 1024);
  let written = 0;
  try {
    const header = Buffer.concat([Buffer.from('BOTHQE2\n', 'ascii'), salt, iv]);
    fs.writeSync(outFd, header);
    written += header.length;
    for (;;) {
      const n = fs.readSync(inFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const chunk = cipher.update(n === buf.length ? buf : buf.subarray(0, n));
      if (chunk.length > 0) {
        fs.writeSync(outFd, chunk);
        written += chunk.length;
      }
    }
    const finalChunk = cipher.final();
    if (finalChunk.length > 0) {
      fs.writeSync(outFd, finalChunk);
      written += finalChunk.length;
    }
    const tag = cipher.getAuthTag();
    fs.writeSync(outFd, tag);
    written += tag.length;
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }
  fs.chmodSync(dstPath, 0o600);
  return written;
}

/**
 * Symlink-safe recursive backup of `data/matters/`.
 * In plaintext mode, preserves `0444` on originals. In `--encrypt` mode, encrypts every
 * file to `*.enc` (`0600`) so privileged client documents never sit in plaintext in backups.
 */
function copyMattersTree(srcRoot, dstRoot, manifestEntries, passphrase) {
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (srcDir, dstDir, relPrefix) => {
    fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dstDir, 0o700); } catch { /* ignore */ }
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.tmp') || entry.name.startsWith('.upload_')) continue;
      const srcPath = path.join(srcDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const st = fs.lstatSync(srcPath);
      if (st.isSymbolicLink()) continue; // never follow symlinks
      if (st.isDirectory()) {
        walk(srcPath, path.join(dstDir, entry.name), relPath);
      } else if (st.isFile()) {
        if (passphrase) {
          const dstPath = path.join(dstDir, `${entry.name}.enc`);
          const encBytes = encryptFileAesGcm(srcPath, dstPath, passphrase);
          manifestEntries.push({
            path: `matters/${relPath}.enc`,
            bytes: encBytes,
            sha256: sha256File(dstPath),
          });
          fileCount++;
          totalBytes += encBytes;
        } else {
          const dstPath = path.join(dstDir, entry.name);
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
    }
  };

  walk(srcRoot, dstRoot, '');
  return { fileCount, totalBytes };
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
const passphraseFileArg = argVal('--passphrase-file') || process.env.BACKUP_PASSPHRASE_FILE || '';
let passphrase = process.env.BACKUP_PASSPHRASE?.trim() || '';

if (encryptEnabled && !passphrase && passphraseFileArg) {
  const resolvedKeyFile = path.resolve(rootDir, expandHome(passphraseFileArg));
  const resolvedBackupRoot = path.resolve(backupRoot);
  if (
    resolvedKeyFile === resolvedBackupRoot ||
    resolvedKeyFile.startsWith(`${resolvedBackupRoot}${path.sep}`)
  ) {
    console.error('[backup] Refusing to read passphrase file stored inside the backup directory.');
    process.exit(1);
  }
  const st = fs.lstatSync(resolvedKeyFile);
  if (!st.isFile()) {
    console.error(`[backup] Passphrase file is not a regular file: ${resolvedKeyFile}`);
    process.exit(1);
  }
  passphrase = fs.readFileSync(resolvedKeyFile, 'utf8').trim();
}

if (encryptEnabled && passphrase.length < 12) {
  console.error('[backup] --encrypt requires an external BACKUP_PASSPHRASE or --passphrase-file (>= 12 chars); refusing to store decryption keys alongside encrypted data.');
  process.exit(1);
}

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

  // Convert the copied DB out of WAL mode so it is self-contained and never leaves
  // unencrypted `-wal` / `-shm` sidecar files inside the backup directory.
  const verify = new Database(destDb);
  try {
    verify.pragma('journal_mode = DELETE');
    const res = verify.pragma('integrity_check', { simple: true });
    integrity = String(res);
  } finally {
    verify.close();
  }
  for (const sidecar of [`${destDb}-wal`, `${destDb}-shm`, `${destDb}-journal`]) {
    try { fs.rmSync(sidecar, { force: true }); } catch { /* ignore */ }
  }
  fs.chmodSync(destDb, 0o600);
  if (integrity.toLowerCase() !== 'ok') {
    throw new Error(`Backup failed PRAGMA integrity_check: ${integrity}`);
  }

  dbSize = fs.statSync(destDb).size;
  if (encryptEnabled) {
    const encPath = path.join(tmpDir, 'bothq.db.enc');
    encryptedDbBytes = encryptFileAesGcm(destDb, encPath, passphrase);
    manifestEntries.push({ path: 'bothq.db.enc', bytes: encryptedDbBytes, sha256: sha256File(encPath) });
    fs.unlinkSync(destDb);
  } else {
    manifestEntries.push({ path: 'bothq.db', bytes: dbSize, sha256: sha256File(destDb) });
  }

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
    if (encryptEnabled) {
      const dstKeyEnc = path.join(tmpDir, `${keyFile}.enc`);
      const encBytes = encryptFileAesGcm(srcKey, dstKeyEnc, passphrase);
      copiedKeys.push(`${keyFile}.enc`);
      manifestEntries.push({ path: `${keyFile}.enc`, bytes: encBytes, sha256: sha256File(dstKeyEnc) });
    } else {
      const bytes = fs.readFileSync(srcKey);
      const dstKey = path.join(tmpDir, keyFile);
      fs.writeFileSync(dstKey, bytes, { mode: 0o600 });
      fs.chmodSync(dstKey, 0o600);
      copiedKeys.push(keyFile);
      manifestEntries.push({ path: keyFile, bytes: bytes.length, sha256: sha256File(dstKey) });
    }
  }

  const mattersSrc = path.join(dataDir, 'matters');
  if (!skipMatters && fs.existsSync(mattersSrc) && fs.lstatSync(mattersSrc).isDirectory()) {
    mattersSummary = copyMattersTree(
      mattersSrc,
      path.join(tmpDir, 'matters'),
      manifestEntries,
      encryptEnabled ? passphrase : null,
    );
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
        kdf: encryptEnabled ? 'scrypt-aes-256-gcm-v2' : 'none',
        files: manifestEntries,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  fs.chmodSync(manifestPath, 0o600);

  // Fail-closed encryption invariant: never leave ANY plaintext DB, sidecar, key, or matter file in an encrypted snapshot.
  if (encryptEnabled) {
    const assertEncryptedOnly = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          assertEncryptedOnly(full);
        } else if (entry.name !== 'manifest.json' && !entry.name.endsWith('.enc')) {
          throw new Error(`Encryption invariant violated: unencrypted file "${path.relative(tmpDir, full)}" found in encrypted snapshot.`);
        }
      }
    };
    assertEncryptedOnly(tmpDir);
  }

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
