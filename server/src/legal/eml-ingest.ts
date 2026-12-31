import fs from 'node:fs/promises';
import path from 'node:path';
import { db } from '../db.js';
import type { EvidenceSourceOrigin, MatterEvidence } from '../types.js';
import { screenHostileEvidence } from './hostile-defense.js';
import {
  ensureMatterDirectories,
  getMatter,
  isRestrictedDiscoveryOrigin,
  recordLegalAudit,
  resolveMatterFilePath,
  storeOriginalEvidence,
} from './matters.js';

/**
 * Pure-TypeScript RFC 5322 + MIME Multipart `.eml` Email & Attachment Ingestor (`eml-ingest.ts`).
 *
 * Security & Evidentiary Invariants:
 * 1. Strictly scoped to a single `matterId`.
 * 2. Preserves the raw `.eml` file append-only (`0444`) with SHA-256 chain of custody.
 * 3. Writes structured email headers (`From`, `To`, `Cc`, `Date`, `Subject`, `Message-ID`) +
 *    clean body text into `evidence/ocr/` so Timeline, Contradictions, and Agent tools index it.
 * 4. Extracts MIME attachments (capped safely at 20 attachments / 25 MB each) as immutable `0444`
 *    child exhibits inheriting the parent email's `sourceOrigin` and `publicationBan` so Deemed
 *    Undertaking (`R. 30.1`) and Crown disclosure restrictions automatically propagate.
 */

const MAX_ATTACHMENTS_PER_EMAIL = 20;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_MIME_DEPTH = 6;

export interface ParsedEmlAttachment {
  filename: string;
  mimeType: string;
  bytes: Buffer;
}

export interface ParsedEmlMessage {
  from: string;
  to: string;
  cc: string;
  date: string;
  subject: string;
  messageId: string;
  textBody: string;
  htmlBody: string;
  attachments: ParsedEmlAttachment[];
}

export interface IngestEmlResult {
  emailEvidence: MatterEvidence;
  headers: {
    from: string;
    to: string;
    cc: string;
    date: string;
    subject: string;
    messageId: string;
  };
  bodyPreview: string;
  extractedAttachments: MatterEvidence[];
  skippedAttachments: { filename: string; reason: string }[];
  ocrTextRelPath: string;
}

export function isEmlMimeOrExt(mimeType: string, filename: string): boolean {
  const m = (mimeType || '').toLowerCase();
  return m === 'message/rfc822' || m === 'application/eml' || /\.eml$/i.test(filename || '');
}

function decodeRfc2047Word(raw: string): string {
  return raw.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, charset, enc, payload) => {
    try {
      const upper = String(enc).toUpperCase();
      let buf: Buffer;
      if (upper === 'B') {
        buf = Buffer.from(String(payload), 'base64');
      } else {
        const qp = String(payload).replace(/_/g, ' ');
        buf = decodeQuotedPrintableToBuffer(qp);
      }
      const normCharset = String(charset || 'utf-8').toLowerCase();
      if (normCharset === 'latin1' || normCharset === 'iso-8859-1') {
        return buf.toString('latin1');
      }
      return buf.toString('utf8');
    } catch {
      return String(payload);
    }
  });
}

function decodeQuotedPrintableToBuffer(input: string): Buffer {
  const cleaned = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === '=' && i + 2 < cleaned.length && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      bytes.push(parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(cleaned.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function decodeTransferBody(rawBody: string, encoding: string): Buffer {
  const enc = (encoding || '').trim().toLowerCase();
  if (enc === 'base64') {
    const stripped = rawBody.replace(/[^A-Za-z0-9+/=]/g, '');
    return Buffer.from(stripped, 'base64');
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintableToBuffer(rawBody);
  }
  return Buffer.from(rawBody, 'binary');
}

function splitHeaderAndBody(raw: string): { headerBlock: string; bodyBlock: string } {
  const crlfIdx = raw.indexOf('\r\n\r\n');
  const lfIdx = raw.indexOf('\n\n');
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return { headerBlock: raw.slice(0, crlfIdx), bodyBlock: raw.slice(crlfIdx + 4) };
  }
  if (lfIdx !== -1) {
    return { headerBlock: raw.slice(0, lfIdx), bodyBlock: raw.slice(lfIdx + 2) };
  }
  return { headerBlock: raw, bodyBlock: '' };
}

function parseHeaders(headerBlock: string): Record<string, string> {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const out: Record<string, string> = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = decodeRfc2047Word(line.slice(idx + 1).trim());
    if (!key) continue;
    out[key] = out[key] ? `${out[key]}, ${val}` : val;
  }
  return out;
}

function extractHeaderParam(headerVal: string, paramName: string): string | null {
  const re = new RegExp(`(?:^|;)\\s*${paramName}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i');
  const m = headerVal.match(re);
  if (!m) return null;
  return decodeRfc2047Word((m[1] ?? m[2] ?? '').trim());
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function walkMimePart(
  rawPart: string,
  state: { textParts: string[]; htmlParts: string[]; attachments: ParsedEmlAttachment[] },
  depth: number,
): void {
  if (depth > MAX_MIME_DEPTH) return;
  const { headerBlock, bodyBlock } = splitHeaderAndBody(rawPart);
  const headers = parseHeaders(headerBlock);
  const ctHeader = headers['content-type'] || 'text/plain; charset=utf-8';
  const mimeType = ctHeader.split(';')[0].trim().toLowerCase() || 'text/plain';
  const encoding = headers['content-transfer-encoding'] || '7bit';
  const disposition = headers['content-disposition'] || '';

  if (mimeType.startsWith('multipart/')) {
    const boundary = extractHeaderParam(ctHeader, 'boundary');
    if (!boundary) return;
    const marker = `--${boundary}`;
    const segments = bodyBlock.split(marker);
    for (let i = 1; i < segments.length; i++) {
      let seg = segments[i];
      if (seg.startsWith('--')) break; // closing boundary
      if (seg.startsWith('\r\n')) seg = seg.slice(2);
      else if (seg.startsWith('\n')) seg = seg.slice(1);
      seg = seg.replace(/\r?\n$/, '');
      if (seg.trim()) walkMimePart(seg, state, depth + 1);
    }
    return;
  }

  const dispFilename = extractHeaderParam(disposition, 'filename');
  const ctName = extractHeaderParam(ctHeader, 'name');
  const filename = dispFilename || ctName || null;
  const isAttachment =
    /^attachment\b/i.test(disposition) ||
    (Boolean(filename) && mimeType !== 'text/plain' && mimeType !== 'text/html');

  if (isAttachment) {
    if (state.attachments.length >= MAX_ATTACHMENTS_PER_EMAIL) return;
    const bytes = decodeTransferBody(bodyBlock, encoding);
    const safeName =
      path
        .basename(filename || `attachment-${state.attachments.length + 1}.bin`)
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 120) || `attachment-${state.attachments.length + 1}.bin`;
    state.attachments.push({ filename: safeName, mimeType, bytes });
    return;
  }

  const decodedBuf = decodeTransferBody(bodyBlock, encoding);
  const charset = (extractHeaderParam(ctHeader, 'charset') || 'utf-8').toLowerCase();
  const text = charset === 'latin1' || charset === 'iso-8859-1'
    ? decodedBuf.toString('latin1')
    : decodedBuf.toString('utf8');

  if (mimeType === 'text/plain') {
    if (text.trim()) state.textParts.push(text.trim());
  } else if (mimeType === 'text/html') {
    if (text.trim()) state.htmlParts.push(text.trim());
  }
}

export function parseEmlBuffer(buf: Buffer): ParsedEmlMessage {
  const raw = buf.toString('binary');
  const { headerBlock } = splitHeaderAndBody(raw);
  const headers = parseHeaders(headerBlock);

  const state: { textParts: string[]; htmlParts: string[]; attachments: ParsedEmlAttachment[] } = {
    textParts: [],
    htmlParts: [],
    attachments: [],
  };
  walkMimePart(raw, state, 0);

  const htmlBody = state.htmlParts.join('\n\n').trim();
  const textBody = (state.textParts.join('\n\n').trim() || (htmlBody ? stripHtmlToText(htmlBody) : '')).trim();

  return {
    from: headers['from'] || '',
    to: headers['to'] || '',
    cc: headers['cc'] || '',
    date: headers['date'] || '',
    subject: headers['subject'] || '(No Subject)',
    messageId: headers['message-id'] || '',
    textBody,
    htmlBody,
    attachments: state.attachments,
  };
}

export function formatParsedEmlTranscript(parsed: ParsedEmlMessage): string {
  const lines = [
    '=== EMAIL EXHIBIT METADATA (RFC 5322) ===',
    `Subject: ${parsed.subject}`,
    `From: ${parsed.from || 'UNKNOWN'}`,
    `To: ${parsed.to || 'UNKNOWN'}`,
  ];
  if (parsed.cc) lines.push(`Cc: ${parsed.cc}`);
  if (parsed.date) lines.push(`Date: ${parsed.date}`);
  if (parsed.messageId) lines.push(`Message-ID: ${parsed.messageId}`);
  if (parsed.attachments.length > 0) {
    lines.push(
      `Attachments (${parsed.attachments.length}): ${parsed.attachments.map((a) => `${a.filename} (${a.mimeType}, ${a.bytes.length} B)`).join(', ')}`,
    );
  }
  lines.push('', '=== EMAIL BODY ===', parsed.textBody || '(Empty body)');
  return lines.join('\n');
}

/**
 * Process an already-stored `.eml` exhibit (or fresh `.eml` bytes) inside a single matter:
 * - Saves searchable header+body transcript to `evidence/ocr/` and links `ocr_text_path`.
 * - Runs hostile-evidence screening if `sourceOrigin` is opposing discovery or Crown disclosure.
 * - Extracts MIME attachments into `evidence/originals/` (`0444` immutable + SHA-256) inheriting
 *   the parent email's `sourceOrigin` and `publicationBan`.
 */
export async function processStoredEmlExhibit(opts: {
  userId: string;
  matterId: string;
  emailEvidence: MatterEvidence;
  rawBytes?: Buffer;
}): Promise<IngestEmlResult> {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  ensureMatterDirectories(matter.id);

  const rawBuf =
    opts.rawBytes ??
    (await fs.readFile(resolveMatterFilePath(matter.id, opts.emailEvidence.relPath)));
  const parsed = parseEmlBuffer(rawBuf);
  const transcript = formatParsedEmlTranscript(parsed);

  const safeBase = path
    .basename(opts.emailEvidence.relPath)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 90);
  const ocrTextRelPath = `evidence/ocr/${opts.emailEvidence.id}_${safeBase}.txt`;
  const ocrAbs = resolveMatterFilePath(matter.id, ocrTextRelPath);
  await fs.writeFile(ocrAbs, transcript, { encoding: 'utf8', mode: 0o600 });
  db.prepare('UPDATE matter_evidence SET ocr_text_path=? WHERE id=? AND matter_id=?').run(
    ocrTextRelPath,
    opts.emailEvidence.id,
    matter.id,
  );

  if (isRestrictedDiscoveryOrigin(opts.emailEvidence.sourceOrigin)) {
    await screenHostileEvidence({
      userId: opts.userId,
      matterId: matter.id,
      evidenceId: opts.emailEvidence.id,
      sourceOrigin: opts.emailEvidence.sourceOrigin,
      rawText: transcript,
    }).catch(() => {});
  }

  const extractedAttachments: MatterEvidence[] = [];
  const skippedAttachments: { filename: string; reason: string }[] = [];
  const baseLabel = opts.emailEvidence.exhibitLabel?.trim() || 'Email';

  for (let i = 0; i < parsed.attachments.length; i++) {
    const att = parsed.attachments[i];
    if (att.bytes.length === 0) {
      skippedAttachments.push({ filename: att.filename, reason: 'Empty attachment (0 bytes).' });
      continue;
    }
    if (att.bytes.length > MAX_ATTACHMENT_BYTES) {
      skippedAttachments.push({
        filename: att.filename,
        reason: `Attachment exceeds ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB cap.`,
      });
      continue;
    }
    const isTextAtt =
      att.mimeType.startsWith('text/') || /\.(txt|csv|md|json)$/i.test(att.filename);
    const savedAtt = await storeOriginalEvidence({
      userId: opts.userId,
      matterId: matter.id,
      filename: att.filename,
      bytes: att.bytes,
      mimeType: att.mimeType,
      exhibitLabel: `${baseLabel}-${i + 1}`,
      sourceOrigin: opts.emailEvidence.sourceOrigin as EvidenceSourceOrigin,
      publicationBan: opts.emailEvidence.publicationBan ?? null,
      ocrText: isTextAtt ? att.bytes.toString('utf8') : null,
      taintLevel: opts.emailEvidence.taintLevel,
    });
    extractedAttachments.push(savedAtt);
  }

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:eml_ingested',
    detail: {
      evidenceId: opts.emailEvidence.id,
      attachmentCount: extractedAttachments.length,
      skippedCount: skippedAttachments.length,
      hasDateHeader: Boolean(parsed.date),
      sourceOrigin: opts.emailEvidence.sourceOrigin,
    },
  });

  return {
    emailEvidence: { ...opts.emailEvidence, ocrTextPath: ocrTextRelPath },
    headers: {
      from: parsed.from,
      to: parsed.to,
      cc: parsed.cc,
      date: parsed.date,
      subject: parsed.subject,
      messageId: parsed.messageId,
    },
    bodyPreview: parsed.textBody.slice(0, 600),
    extractedAttachments,
    skippedAttachments,
    ocrTextRelPath,
  };
}
