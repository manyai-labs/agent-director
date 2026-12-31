#!/usr/bin/env node
/**
 * Verified Restore CLI for Chief of Staff Backups (`backup-bothq.mjs` snapshots).
 *
 * Security & Integrity Guarantees:
 * - Verifies every file's SHA-256 checksum against `manifest.json` BEFORE restoring.
 * - Decrypts `scrypt-aes-256-gcm-v2` (`.enc`) snapshots in memory/stream with GCM auth-tag verification.
 * - Blocks path traversal and symlinks in manifest entries.
 * - Restores `0600` permissions on `bothq.db`, `.vault.key`, `.vapid.json` and `0444` immutable mode
 *   on `matters/<id>/evidence/originals/*`.
 * - Runs `PRAGMA integrity_check` on the restored SQLite database before finalizing.
 *
 * Usage:
 *   node scripts/restore-bothq.mjs --backup <snapshot-dir> --target <target-data-dir> [--passphrase-file <path>] [--dry-run] [--force]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const args = process.argv.slice(2);
function argValue(flag, fallback = null) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

const backupDirRaw = argValue('--backup', null);
const targetDirRaw = argValue('--target', null);
const passphraseFileArg = argValue('--passphrase-file', process.env.BACKUP_PASSPHRASE_FILE || null);
const dryRun = args.includes('--dry-run');
const force = args.includes('--force');

if (!backupDirRaw) {
  console.error('Usage: node scripts/restore-bothq.mjs --backup <snapshot-dir> [--target <dir>] [--passphrase-file <path>] [--dry-run] [--force]');
  process.exit(2);
}

const backupDir = path.resolve(backupDirRaw);
const targetDir = targetDirRaw ? path.resolve(targetDirRaw) : null;
if (!dryRun && !targetDir) {
  console.error('[restore] --target <dir> is required unless --dry-run is set (refusing to overwrite live data dir implicitly).');
  process.exit(2);
}

const ENC_MAGIC = Buffer.from('BOTHQE2\n', 'ascii');
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function decryptFileAesGcm(srcPath, dstPath, passphrase) {
  const raw = fs.readFileSync(srcPath);
  if (raw.length < 8 + 16 + 12 + 16) {
    throw new Error(`Corrupt encrypted file (truncated header/tag): ${srcPath}`);
  }
  if (!raw.subarray(0, 8).equals(ENC_MAGIC)) {
    throw new Error(`Invalid encryption header magic in ${srcPath}`);
  }
  const salt = raw.subarray(8, 24);
  const iv = raw.subarray(24, 36);
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(36, raw.length - 16);
  const key = crypto.scryptSync(passphrase, salt, 32, SCRYPT_PARAMS);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (dstPath) {
    fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(dstPath, plain, { mode: 0o600 });
  }
  return plain.length;
}

function assertSafeRelPath(relPath) {
  if (!relPath || typeof relPath !== 'string') throw new Error('Empty manifest path.');
  if (path.isAbsolute(relPath) || relPath.includes('\0')) {
    throw new Error(`Unsafe manifest path: ${relPath}`);
  }
  const norm = path.posix.normalize(relPath.replace(/\\/g, '/'));
  if (norm === '..' || norm.startsWith('../') || norm.includes('/../')) {
    throw new Error(`Path traversal rejected in manifest: ${relPath}`);
  }
  return norm;
}

const manifestPath = path.join(backupDir, 'manifest.json');
if (!fs.existsSync(manifestPath)) {
  console.error(`[restore] manifest.json not found in ${backupDir}`);
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const encrypted = Boolean(manifest.encrypted);
const files = Array.isArray(manifest.files) ? manifest.files : [];
if (files.length === 0) {
  console.error('[restore] manifest.json contains 0 files.');
  process.exit(1);
}

let passphrase = process.env.BACKUP_PASSPHRASE || '';
if (encrypted && !passphrase && passphraseFileArg) {
  const pf = path.resolve(passphraseFileArg);
  if (!fs.existsSync(pf)) {
    console.error(`[restore] Passphrase file not found: ${pf}`);
    process.exit(1);
  }
  passphrase = fs.readFileSync(pf, 'utf8').trim();
}
if (encrypted && passphrase.length < 12) {
  console.error('[restore] Encrypted backup requires BACKUP_PASSPHRASE or --passphrase-file (>= 12 chars).');
  process.exit(1);
}

// 1. Verify EVERY manifest file SHA-256 checksum & ensure no symlinks exist
let verifiedFiles = 0;
for (const entry of files) {
  const safeRel = assertSafeRelPath(entry.path);
  const absSrc = path.join(backupDir, safeRel);
  const st = fs.lstatSync(absSrc);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Manifest entry is not a regular file: ${safeRel}`);
  }
  const actualHash = sha256File(absSrc);
  if (actualHash !== entry.sha256) {
    throw new Error(`SHA-256 mismatch for ${safeRel}: expected ${entry.sha256}, got ${actualHash}`);
  }
  verifiedFiles++;
}

if (dryRun) {
  const verifyTmp = fs.mkdtempSync(path.join(backupDir, '.restore-dryrun-'));
  try {
    let integrity = 'skipped';
    for (const entry of files) {
      const safeRel = assertSafeRelPath(entry.path);
      const absSrc = path.join(backupDir, safeRel);
      const outRel = encrypted && safeRel.endsWith('.enc') ? safeRel.slice(0, -4) : safeRel;
      const dst = outRel === 'bothq.db' ? path.join(verifyTmp, 'bothq.db') : null;
      if (encrypted) {
        decryptFileAesGcm(absSrc, dst, passphrase);
      } else if (dst) {
        fs.copyFileSync(absSrc, dst);
      }
    }
    const dbCheckPath = path.join(verifyTmp, 'bothq.db');
    if (fs.existsSync(dbCheckPath)) {
      const db = new Database(dbCheckPath, { readonly: true });
      try {
        integrity = String(db.pragma('integrity_check', { simple: true }));
      } finally {
        db.close();
      }
      if (integrity.toLowerCase() !== 'ok') {
        throw new Error(`Dry-run restored DB failed PRAGMA integrity_check: ${integrity}`);
      }
    }
    console.log(JSON.stringify({ ok: true, dryRun: true, encrypted, verifiedFiles, integrity }));
  } finally {
    fs.rmSync(verifyTmp, { recursive: true, force: true });
  }
  process.exit(0);
}

// 2. Live restore into targetDir (refuse non-empty target unless --force)
if (fs.existsSync(targetDir)) {
  const existing = fs.readdirSync(targetDir);
  if (existing.length > 0 && !force) {
    console.error(`[restore] Target directory "${targetDir}" is not empty. Pass --force to overwrite.`);
    process.exit(1);
  }
}
fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });

let restoredFiles = 0;
let restoredBytes = 0;
for (const entry of files) {
  const safeRel = assertSafeRelPath(entry.path);
  const absSrc = path.join(backupDir, safeRel);
  const outRel = encrypted && safeRel.endsWith('.enc') ? safeRel.slice(0, -4) : safeRel;
  const absDst = path.join(targetDir, outRel);
  const resolvedTarget = path.resolve(targetDir);
  const resolvedDst = path.resolve(absDst);
  if (!resolvedDst.startsWith(`${resolvedTarget}${path.sep}`)) {
    throw new Error(`Target containment check failed for ${outRel}`);
  }
  fs.mkdirSync(path.dirname(absDst), { recursive: true, mode: 0o700 });
  if (fs.existsSync(absDst)) {
    try { fs.chmodSync(absDst, 0o600); } catch { /* ignore */ }
  }
  if (encrypted && safeRel.endsWith('.enc')) {
    restoredBytes += decryptFileAesGcm(absSrc, absDst, passphrase);
  } else {
    fs.copyFileSync(absSrc, absDst);
    restoredBytes += fs.statSync(absDst).size;
  }
  if (outRel.includes('/evidence/originals/')) {
    fs.chmodSync(absDst, 0o444);
  } else {
    fs.chmodSync(absDst, 0o600);
  }
  restoredFiles++;
}

// 3. Verify restored SQLite DB integrity
let integrity = 'missing';
const restoredDb = path.join(targetDir, 'bothq.db');
if (fs.existsSync(restoredDb)) {
  const db = new Database(restoredDb);
  try {
    integrity = String(db.pragma('integrity_check', { simple: true }));
  } finally {
    db.close();
  }
  if (integrity.toLowerCase() !== 'ok') {
    throw new Error(`Restored DB failed PRAGMA integrity_check: ${integrity}`);
  }
  fs.chmodSync(restoredDb, 0o600);
}

console.log(
  JSON.stringify({
    ok: true,
    dryRun: false,
    backup: backupDir,
    target: targetDir,
    encrypted,
    verifiedFiles,
    restoredFiles,
    restoredBytes,
    integrity,
  }),
);
