import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import type { EvidenceSourceOrigin, LegalPrivacyTier, Matter } from '../types.js';
import { listMatterCitations } from './citation-gate.js';
import {
  addMatterParty,
  addMatterTimeEntry,
  createMatter,
  createMatterDeadline,
  ensureMatterDirectories,
  getMatter,
  isRestrictedDiscoveryOrigin,
  listMatterDeadlines,
  listMatterEvidence,
  listMatterFilingChecks,
  listMatterParties,
  listMatterTimeEntries,
  recordLegalAudit,
  resolveMatterFilePath,
  storeOriginalEvidence,
  verifyEvidenceIntegrity,
} from './matters.js';

/**
 * Portable Encrypted Single-Matter Archive Export & Import (`matter-archive.ts`).
 *
 * Security & Ethical-Wall Invariants:
 * 1. Strictly single-matter scoped (`matterId` + `userId` — zero cross-matter data ever exported).
 * 2. Encrypted end-to-end with per-archive random 16-byte salt + `scryptSync` (N=16384, r=8, p=1)
 *    + 12-byte random IV + AES-256-GCM (`MATTERE1\n` magic header).
 * 3. Passphrase (>= 12 chars) is NEVER stored on disk or logged.
 * 4. Every evidence original's SHA-256 digest is verified BEFORE export and RE-VERIFIED on import;
 *    imported originals are written append-only `0444` under a freshly isolated `matter_id`.
 * 5. Preserves `strict_local` privacy tier, publication bans, and `opposing_discovery_r30_1` /
 *    `crown_disclosure` restriction warnings across transfer.
 */

const ARCHIVE_MAGIC = Buffer.from('MATTERE1\n', 'ascii'); // 9 bytes
const MAX_ARCHIVE_RAW_BYTES = 150 * 1024 * 1024; // 150 MB payload cap

interface ArchiveEvidenceEntry {
  filename: string;
  mimeType: string;
  exhibitLabel: string | null;
  sourceOrigin: EvidenceSourceOrigin;
  publicationBan: Record<string, unknown> | null;
  sha256: string;
  byteSize: number;
  pageCount: number | null;
  taintLevel: number;
  contentBase64: string;
  ocrText: string | null;
}

interface MatterArchivePayload {
  version: 1;
  exportedAt: string;
  restrictedOriginWarning: string | null;
  matter: {
    title: string;
    jurisdiction: string;
    courtName: string;
    courtFileNumber: string | null;
    practiceArea: string | null;
    privacyTier: LegalPrivacyTier;
    metadata: Record<string, unknown>;
    legalHold: boolean;
  };
  parties: {
    role: string;
    fullName: string;
    aliases: string[];
    isMinor: boolean;
    redactInFilings: boolean;
  }[];
  deadlines: {
    title: string;
    dueAt: number;
    ruleRef: string | null;
    notes: string | null;
  }[];
  citations: {
    canonicalCitation: string;
    rawCitation: string;
    citationType: string;
    sourceTool: string;
    court: string | null;
    decisionDate: string | null;
    canliiUrl: string | null;
    verificationDepth: string;
    treatmentStatus: string;
    pinpointParagraphs: number[];
    payloadSha256: string | null;
  }[];
  timeEntries: {
    durationMinutes: number;
    description: string;
    billable: boolean;
  }[];
  filingCheckSummaries: {
    formCode: string | null;
    jurisdiction: string;
    verdict: string;
    createdAt: number;
    attestedByUserAt: number | null;
  }[];
  evidence: ArchiveEvidenceEntry[];
  manifest: { filename: string; sha256: string; byteSize: number }[];
}

export interface ExportMatterArchiveResult {
  ok: true;
  filename: string;
  archiveBytes: Buffer;
  archiveSha256: string;
  evidenceCount: number;
  partyCount: number;
  deadlineCount: number;
  restrictedOriginWarning: string | null;
}

export interface ImportMatterArchiveResult {
  ok: true;
  matter: Matter;
  partiesImported: number;
  deadlinesImported: number;
  citationsImported: number;
  timeEntriesImported: number;
  evidenceImported: number;
  restrictedOriginWarning: string | null;
  verifiedManifestCount: number;
}

function encryptEnvelope(plaintext: Buffer, passphrase: string): Buffer {
  if (passphrase.length < 12) {
    throw new Error('Archive encryption passphrase must be at least 12 characters.');
  }
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ARCHIVE_MAGIC, salt, iv, encrypted, tag]);
}

function decryptEnvelope(ciphertext: Buffer, passphrase: string): Buffer {
  if (passphrase.length < 12) {
    throw new Error('Passphrase must be at least 12 characters.');
  }
  const minLen = ARCHIVE_MAGIC.length + 16 + 12 + 16 + 2;
  if (ciphertext.length < minLen || !ciphertext.subarray(0, ARCHIVE_MAGIC.length).equals(ARCHIVE_MAGIC)) {
    throw new Error('Invalid matter archive format (missing MATTERE1 header).');
  }
  let pos = ARCHIVE_MAGIC.length;
  const salt = ciphertext.subarray(pos, pos + 16);
  pos += 16;
  const iv = ciphertext.subarray(pos, pos + 12);
  pos += 12;
  const tag = ciphertext.subarray(ciphertext.length - 16);
  const body = ciphertext.subarray(pos, ciphertext.length - 16);

  const key = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw new Error('Decryption failed: wrong passphrase or corrupted archive.');
  }
}

export async function exportEncryptedMatterArchive(opts: {
  userId: string;
  matterId: string;
  passphrase: string;
}): Promise<ExportMatterArchiveResult> {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  const passphrase = String(opts.passphrase ?? '').trim();
  if (passphrase.length < 12) {
    throw new Error('Passphrase must be at least 12 characters for encrypted matter export.');
  }

  ensureMatterDirectories(matter.id);
  const parties = listMatterParties(opts.userId, matter.id);
  const deadlines = listMatterDeadlines(opts.userId, matter.id);
  const citations = listMatterCitations(matter.id);
  const timeEntries = listMatterTimeEntries(opts.userId, matter.id);
  const filings = listMatterFilingChecks(opts.userId, matter.id);
  const evidenceList = listMatterEvidence(opts.userId, matter.id);

  let totalRawBytes = 0;
  let restrictedCount = 0;
  let pubBanCount = 0;
  const evidenceEntries: ArchiveEvidenceEntry[] = [];
  const manifest: { filename: string; sha256: string; byteSize: number }[] = [];

  for (const ev of evidenceList) {
    const check = verifyEvidenceIntegrity(matter.id, ev.id);
    if (!check.ok) {
      throw new Error(`Chain-of-custody verification failed for ${path.basename(ev.relPath)}: ${check.error ?? 'SHA-256 mismatch'}`);
    }
    if (isRestrictedDiscoveryOrigin(ev.sourceOrigin)) restrictedCount += 1;
    if (ev.publicationBan?.active || ev.publicationBan?.note) pubBanCount += 1;

    const absOrig = resolveMatterFilePath(matter.id, ev.relPath);
    const bytes = await fs.readFile(absOrig);
    totalRawBytes += bytes.byteLength;
    if (totalRawBytes > MAX_ARCHIVE_RAW_BYTES) {
      throw new Error(
        `Matter exhibits exceed ${Math.round(MAX_ARCHIVE_RAW_BYTES / (1024 * 1024))} MB portable archive limit; use full encrypted backup script instead.`,
      );
    }

    let ocrText: string | null = null;
    if (ev.ocrTextPath) {
      try {
        const absOcr = resolveMatterFilePath(matter.id, ev.ocrTextPath);
        if (fsSync.existsSync(absOcr)) {
          ocrText = (await fs.readFile(absOcr, 'utf8')).slice(0, 1_500_000);
        }
      } catch {
        ocrText = null;
      }
    }

    const filename = path.basename(ev.relPath);
    evidenceEntries.push({
      filename,
      mimeType: ev.mimeType,
      exhibitLabel: ev.exhibitLabel ?? null,
      sourceOrigin: ev.sourceOrigin,
      publicationBan: ev.publicationBan ?? null,
      sha256: ev.sha256,
      byteSize: bytes.byteLength,
      pageCount: ev.pageCount ?? null,
      taintLevel: ev.taintLevel,
      contentBase64: bytes.toString('base64'),
      ocrText,
    });
    manifest.push({ filename, sha256: ev.sha256, byteSize: bytes.byteLength });
  }

  const warningParts: string[] = [];
  if (restrictedCount > 0) {
    warningParts.push(
      `${restrictedCount} exhibit(s) are subject to Ontario Rule 30.1 Deemed Undertaking or Crown disclosure restrictions — do NOT use outside this proceeding.`,
    );
  }
  if (pubBanCount > 0) {
    warningParts.push(`${pubBanCount} exhibit(s) carry publication ban / sealing notes.`);
  }
  const restrictedOriginWarning = warningParts.length ? warningParts.join(' ') : null;

  const payload: MatterArchivePayload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    restrictedOriginWarning,
    matter: {
      title: matter.title,
      jurisdiction: matter.jurisdiction,
      courtName: matter.courtName,
      courtFileNumber: matter.courtFileNumber || null,
      practiceArea: matter.practiceArea || null,
      privacyTier: matter.privacyTier,
      metadata: matter.metadata ?? {},
      legalHold: Boolean(matter.legalHold),
    },
    parties: parties.map((p) => ({
      role: p.role,
      fullName: p.fullName,
      aliases: p.aliases ?? [],
      isMinor: Boolean(p.isMinor),
      redactInFilings: Boolean(p.redactInFilings),
    })),
    deadlines: deadlines.map((d) => ({
      title: d.title,
      dueAt: d.dueAt,
      ruleRef: d.ruleRef ?? null,
      notes: d.notes ?? null,
    })),
    citations: citations.map((c) => ({
      canonicalCitation: c.canonicalCitation,
      rawCitation: c.rawCitation,
      citationType: c.citationType,
      sourceTool: c.sourceTool,
      court: c.court ?? null,
      decisionDate: c.decisionDate ?? null,
      canliiUrl: c.canliiUrl ?? null,
      verificationDepth: c.verificationDepth,
      treatmentStatus: c.treatmentStatus,
      pinpointParagraphs: c.pinpointParagraphs ?? [],
      payloadSha256: c.payloadSha256 ?? null,
    })),
    timeEntries: timeEntries.map((t) => ({
      durationMinutes: t.durationMinutes,
      description: t.description,
      billable: Boolean(t.billable),
    })),
    filingCheckSummaries: filings.map((f) => ({
      formCode: f.formCode ?? null,
      jurisdiction: f.jurisdiction,
      verdict: f.verdict,
      createdAt: f.createdAt,
      attestedByUserAt: f.attestedByUserAt ?? null,
    })),
    evidence: evidenceEntries,
    manifest,
  };

  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 6 });
  const archiveBytes = encryptEnvelope(compressed, passphrase);
  const archiveSha256 = crypto.createHash('sha256').update(archiveBytes).digest('hex');

  const safeTag = (matter.courtFileNumber || matter.matterNumber || matter.title || matter.id)
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 48);
  const filename = `${safeTag}.matter.enc`;

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:matter_archive_exported',
    detail: {
      evidenceCount: evidenceEntries.length,
      partyCount: parties.length,
      deadlineCount: deadlines.length,
      archiveBytes: archiveBytes.byteLength,
      archiveSha256,
      hasRestrictedOrigins: restrictedCount > 0,
    },
  });

  return {
    ok: true,
    filename,
    archiveBytes,
    archiveSha256,
    evidenceCount: evidenceEntries.length,
    partyCount: parties.length,
    deadlineCount: deadlines.length,
    restrictedOriginWarning,
  };
}

export async function importEncryptedMatterArchive(opts: {
  userId: string;
  archiveBytes: Buffer;
  passphrase: string;
  titleOverride?: string;
}): Promise<ImportMatterArchiveResult> {
  const passphrase = String(opts.passphrase ?? '').trim();
  const compressed = decryptEnvelope(opts.archiveBytes, passphrase);
  let payload: MatterArchivePayload;
  try {
    const jsonBuf = zlib.gunzipSync(compressed);
    payload = JSON.parse(jsonBuf.toString('utf8')) as MatterArchivePayload;
  } catch {
    throw new Error('Could not unpack decrypted matter archive payload.');
  }
  if (!payload || payload.version !== 1 || !payload.matter?.title) {
    throw new Error('Unsupported or malformed matter archive version.');
  }

  // Verify every evidence digest against manifest BEFORE creating any records
  const manifestBySha = new Map((payload.manifest ?? []).map((m) => [m.sha256, m]));
  const decodedEvidence: { entry: ArchiveEvidenceEntry; bytes: Buffer }[] = [];
  for (const ev of payload.evidence ?? []) {
    const raw = Buffer.from(ev.contentBase64, 'base64');
    const actualSha = crypto.createHash('sha256').update(raw).digest('hex');
    if (actualSha !== ev.sha256 || !manifestBySha.has(actualSha)) {
      throw new Error(`Archive integrity failure: SHA-256 mismatch on exhibit "${ev.filename}".`);
    }
    decodedEvidence.push({ entry: ev, bytes: raw });
  }

  const newTitle = (opts.titleOverride || '').trim() || `${payload.matter.title} (Imported)`;
  const created = createMatter(opts.userId, {
    title: newTitle.slice(0, 160),
    jurisdiction: payload.matter.jurisdiction || 'ca-on-scj-civil',
    courtName: payload.matter.courtName || undefined,
    courtFileNumber: payload.matter.courtFileNumber ?? undefined,
    practiceArea: payload.matter.practiceArea ?? undefined,
    privacyTier: payload.matter.privacyTier || 'strict_local',
    legalHold: Boolean(payload.matter.legalHold),
    metadata: payload.matter.metadata ?? {},
  });

  let partiesImported = 0;
  for (const p of payload.parties ?? []) {
    addMatterParty(opts.userId, created.id, {
      role: p.role,
      fullName: p.fullName,
      aliases: p.aliases,
      isMinor: p.isMinor,
      redactInFilings: p.redactInFilings,
    });
    partiesImported += 1;
  }

  let deadlinesImported = 0;
  for (const d of payload.deadlines ?? []) {
    createMatterDeadline(opts.userId, created.id, {
      title: d.title,
      dueAt: d.dueAt,
      ruleRef: d.ruleRef ?? undefined,
      notes: d.notes ?? undefined,
    });
    deadlinesImported += 1;
  }

  let citationsImported = 0;
  const ts = now();
  for (const c of payload.citations ?? []) {
    const depth =
      c.verificationDepth === 'full_text' || c.verificationDepth === 'metadata_only'
        ? c.verificationDepth
        : 'unverified';
    db.prepare(
      `INSERT INTO matter_citations
        (id, matter_id, raw_citation, canonical_citation, citation_type, source_tool, canlii_url, court, decision_date, treatment_status, verification_depth, pinpoint_paragraphs_json, payload_sha256, verified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId('cit'),
      created.id,
      c.rawCitation,
      c.canonicalCitation,
      c.citationType || 'case',
      c.sourceTool || 'archive_import',
      c.canliiUrl ?? null,
      c.court ?? null,
      c.decisionDate ?? null,
      c.treatmentStatus || 'unknown',
      depth,
      JSON.stringify(c.pinpointParagraphs ?? []),
      c.payloadSha256 ?? null,
      ts,
    );
    citationsImported += 1;
  }

  let timeEntriesImported = 0;
  for (const t of payload.timeEntries ?? []) {
    addMatterTimeEntry(opts.userId, created.id, {
      durationMinutes: t.durationMinutes,
      description: t.description,
      billable: t.billable,
    });
    timeEntriesImported += 1;
  }

  let evidenceImported = 0;
  for (const { entry, bytes } of decodedEvidence) {
    await storeOriginalEvidence({
      userId: opts.userId,
      matterId: created.id,
      filename: entry.filename,
      bytes,
      mimeType: entry.mimeType,
      exhibitLabel: entry.exhibitLabel ?? undefined,
      sourceOrigin: entry.sourceOrigin,
      publicationBan: entry.publicationBan,
      ocrText: entry.ocrText,
      pageCount: entry.pageCount,
      taintLevel: entry.taintLevel,
    });
    evidenceImported += 1;
  }

  recordLegalAudit({
    userId: opts.userId,
    matterId: created.id,
    actor: 'user',
    action: 'legal:matter_archive_imported',
    detail: {
      partiesImported,
      deadlinesImported,
      citationsImported,
      timeEntriesImported,
      evidenceImported,
      verifiedManifestCount: decodedEvidence.length,
    },
  });

  const refreshed = getMatter(opts.userId, created.id) ?? created;
  return {
    ok: true,
    matter: refreshed,
    partiesImported,
    deadlinesImported,
    citationsImported,
    timeEntriesImported,
    evidenceImported,
    restrictedOriginWarning: payload.restrictedOriginWarning ?? null,
    verifiedManifestCount: decodedEvidence.length,
  };
}
