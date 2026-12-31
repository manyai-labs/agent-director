/**
 * Outlook `.msg` (OLE2 Compound File Binary) & WhatsApp / SMS Chat Export Auto-Ingestion.
 *
 * Pure TypeScript — zero third-party npm or pip dependencies.
 * Preserves all Chief of Staff legal invariants:
 * - Original uploaded `.msg` / chat export stays untouched (`0444`) in `evidence/originals/`.
 * - Normalized ISO-dated transcript written to `evidence/ocr/` so Chronology Timeline and
 *   Contradiction Matrix automatically index every dated message or email.
 * - Extracted `.msg` attachments are stored as immutable `0444` child exhibits inheriting
 *   the parent's `sourceOrigin` (`opposing_discovery_r30_1`, `crown_disclosure`, etc.) and
 *   `publicationBan`.
 * - Opposing/Crown files automatically trigger `screenHostileEvidence`.
 */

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

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const MAX_MSG_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const NOSTREAM = 0xffffffff;

export interface ParsedMsgAttachment {
  filename: string;
  mimeType: string;
  bytes: Buffer;
}

export interface ParsedMsgDocument {
  subject: string;
  from: string;
  to: string;
  cc: string;
  date: string;
  messageId: string;
  body: string;
  attachments: ParsedMsgAttachment[];
}

export interface IngestMsgResult {
  kind: 'outlook_msg';
  evidence: MatterEvidence;
  headers: {
    subject: string;
    from: string;
    to: string;
    cc: string;
    date: string;
    messageId: string;
  };
  bodyPreview: string;
  extractedAttachments: MatterEvidence[];
  skippedAttachments: { filename: string; reason: string }[];
  ocrTextRelPath: string;
}

export interface ParsedChatMessage {
  dateIso: string;
  timeDisplay: string;
  sender: string;
  text: string;
}

export interface ParsedChatThread {
  platform: 'whatsapp' | 'sms_xml' | 'sms_csv' | 'sms_json';
  participants: string[];
  messages: ParsedChatMessage[];
  firstDateIso: string | null;
  lastDateIso: string | null;
}

export interface IngestChatResult {
  kind: 'chat_thread';
  platform: ParsedChatThread['platform'];
  evidence: MatterEvidence;
  messageCount: number;
  participants: string[];
  firstDateIso: string | null;
  lastDateIso: string | null;
  ocrTextRelPath: string;
}

export function isOutlookMsgFile(mimeType: string, filename: string, prefixBytes?: Buffer | null): boolean {
  const mt = (mimeType || '').toLowerCase();
  if (mt === 'application/vnd.ms-outlook' || /\.msg$/i.test(filename || '')) return true;
  if (prefixBytes && prefixBytes.length >= 8 && prefixBytes.subarray(0, 8).equals(OLE2_MAGIC)) {
    return /\.msg$/i.test(filename || '');
  }
  return false;
}

// ---------- Pure-TS OLE2 Compound File Binary Format (CFBF) Reader ----------

interface CfbfDirEntry {
  index: number;
  name: string;
  objType: number; // 1=storage, 2=stream, 5=root
  leftSib: number;
  rightSib: number;
  child: number;
  startSector: number;
  streamSize: number;
}

function readCfbfDirectoryAndStreams(buf: Buffer): {
  entries: CfbfDirEntry[];
  readStream: (entry: CfbfDirEntry) => Buffer;
  childrenOf: (storageIdx: number) => CfbfDirEntry[];
} {
  if (buf.length < 512 || !buf.subarray(0, 8).equals(OLE2_MAGIC)) {
    throw new Error('Not a valid OLE2 / Outlook .msg compound binary file.');
  }
  const sectorShift = buf.readUInt16LE(0x1e);
  const miniSectorShift = buf.readUInt16LE(0x20);
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  if (sectorSize < 512 || sectorSize > 4096) {
    throw new Error(`Unsupported CFBF sector size: ${sectorSize}`);
  }
  const firstDirSector = buf.readUInt32LE(0x30);
  const miniStreamCutoff = buf.readUInt32LE(0x38);
  const firstMiniFatSector = buf.readUInt32LE(0x3c);
  const firstDifatSector = buf.readUInt32LE(0x44);

  const sectorOffset = (sec: number) => (sec + 1) * sectorSize;
  const readSector = (sec: number): Buffer => {
    const off = sectorOffset(sec);
    if (off < 0 || off + sectorSize > buf.length) return Buffer.alloc(0);
    return buf.subarray(off, off + sectorSize);
  };

  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i++) {
    const s = buf.readUInt32LE(0x4c + i * 4);
    if (s !== FREESECT && s !== ENDOFCHAIN) fatSectors.push(s);
  }
  let difatSec = firstDifatSector;
  let difatGuard = 0;
  while (difatSec !== ENDOFCHAIN && difatSec !== FREESECT && difatGuard++ < 256) {
    const secBuf = readSector(difatSec);
    if (secBuf.length < sectorSize) break;
    const entriesPerSec = sectorSize / 4 - 1;
    for (let i = 0; i < entriesPerSec; i++) {
      const s = secBuf.readUInt32LE(i * 4);
      if (s !== FREESECT && s !== ENDOFCHAIN) fatSectors.push(s);
    }
    difatSec = secBuf.readUInt32LE(entriesPerSec * 4);
  }

  const fat: number[] = [];
  for (const fsIdx of fatSectors) {
    const secBuf = readSector(fsIdx);
    for (let i = 0; i + 4 <= secBuf.length; i += 4) {
      fat.push(secBuf.readUInt32LE(i));
    }
  }

  const readRegularChain = (startSec: number, expectedSize?: number): Buffer => {
    if (startSec === ENDOFCHAIN || startSec === FREESECT) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    const visited = new Set<number>();
    let cur = startSec;
    let total = 0;
    while (cur !== ENDOFCHAIN && cur !== FREESECT && cur < fat.length && !visited.has(cur)) {
      visited.add(cur);
      const chunk = readSector(cur);
      if (!chunk.length) break;
      chunks.push(chunk);
      total += chunk.length;
      if (expectedSize !== undefined && total >= expectedSize) break;
      cur = fat[cur];
    }
    const merged = Buffer.concat(chunks);
    return expectedSize !== undefined ? merged.subarray(0, expectedSize) : merged;
  };

  const dirBuf = readRegularChain(firstDirSector);
  const entries: CfbfDirEntry[] = [];
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const nameLen = dirBuf.readUInt16LE(off + 64);
    const rawName =
      nameLen >= 2 && nameLen <= 64
        ? dirBuf.subarray(off, off + nameLen - 2).toString('utf16le')
        : '';
    const objType = dirBuf.readUInt8(off + 66);
    const leftSib = dirBuf.readUInt32LE(off + 68);
    const rightSib = dirBuf.readUInt32LE(off + 72);
    const child = dirBuf.readUInt32LE(off + 76);
    const startSector = dirBuf.readUInt32LE(off + 116);
    const streamSize = dirBuf.readUInt32LE(off + 120);
    entries.push({
      index: entries.length,
      name: rawName,
      objType,
      leftSib,
      rightSib,
      child,
      startSector,
      streamSize,
    });
  }

  const root = entries[0];
  const miniStreamContainer =
    root && root.objType === 5 && root.streamSize > 0
      ? readRegularChain(root.startSector, root.streamSize)
      : Buffer.alloc(0);

  const miniFatBuf =
    firstMiniFatSector !== ENDOFCHAIN && firstMiniFatSector !== FREESECT
      ? readRegularChain(firstMiniFatSector)
      : Buffer.alloc(0);
  const miniFat: number[] = [];
  for (let i = 0; i + 4 <= miniFatBuf.length; i += 4) {
    miniFat.push(miniFatBuf.readUInt32LE(i));
  }

  const readMiniChain = (startMiniSec: number, expectedSize: number): Buffer => {
    if (startMiniSec === ENDOFCHAIN || startMiniSec === FREESECT || !miniStreamContainer.length) {
      return Buffer.alloc(0);
    }
    const chunks: Buffer[] = [];
    const visited = new Set<number>();
    let cur = startMiniSec;
    let total = 0;
    while (cur !== ENDOFCHAIN && cur !== FREESECT && !visited.has(cur)) {
      visited.add(cur);
      const off = cur * miniSectorSize;
      if (off < 0 || off >= miniStreamContainer.length) break;
      const chunk = miniStreamContainer.subarray(
        off,
        Math.min(miniStreamContainer.length, off + miniSectorSize),
      );
      chunks.push(chunk);
      total += chunk.length;
      if (total >= expectedSize) break;
      if (cur >= miniFat.length) break;
      cur = miniFat[cur];
    }
    return Buffer.concat(chunks).subarray(0, expectedSize);
  };

  const readStream = (entry: CfbfDirEntry): Buffer => {
    if (entry.objType !== 2 || entry.streamSize === 0) return Buffer.alloc(0);
    if (entry.streamSize < miniStreamCutoff && miniStreamContainer.length > 0) {
      return readMiniChain(entry.startSector, entry.streamSize);
    }
    return readRegularChain(entry.startSector, entry.streamSize);
  };

  const childrenOf = (storageIdx: number): CfbfDirEntry[] => {
    const storage = entries[storageIdx];
    if (!storage || storage.child === NOSTREAM || storage.child >= entries.length) return [];
    const out: CfbfDirEntry[] = [];
    const seen = new Set<number>();
    const stack = [storage.child];
    while (stack.length > 0) {
      const idx = stack.pop()!;
      if (idx === NOSTREAM || idx >= entries.length || seen.has(idx)) continue;
      seen.add(idx);
      const e = entries[idx];
      if (e.objType !== 0) out.push(e);
      if (e.leftSib !== NOSTREAM) stack.push(e.leftSib);
      if (e.rightSib !== NOSTREAM) stack.push(e.rightSib);
    }
    return out;
  };

  return { entries, readStream, childrenOf };
}

function decodeMapiString(name: string, data: Buffer): string {
  const upper = name.toUpperCase();
  const str = upper.endsWith('001F') ? data.toString('utf16le') : data.toString('utf8');
  return str.replace(/\0+$/g, '').trim();
}

function extractHeaderField(headers: string, fieldName: string): string {
  const re = new RegExp(`^${fieldName}:\\s*(.+)$`, 'im');
  const m = headers.match(re);
  return m ? m[1].trim() : '';
}

function guessMimeFromFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

export function parseOutlookMsgBuffer(buf: Buffer): ParsedMsgDocument {
  const { readStream, childrenOf } = readCfbfDirectoryAndStreams(buf);
  const rootChildren = childrenOf(0);

  const props = new Map<string, string>();
  const attachments: ParsedMsgAttachment[] = [];

  for (const child of rootChildren) {
    if (child.objType === 2 && child.name.startsWith('__substg1.0_')) {
      const code = child.name.slice('__substg1.0_'.length).toUpperCase();
      if (code.endsWith('001F') || code.endsWith('001E')) {
        const key = code.slice(0, 4);
        if (!props.has(key) || code.endsWith('001F')) {
          props.set(key, decodeMapiString(child.name, readStream(child)));
        }
      }
    } else if (child.objType === 1 && child.name.startsWith('__attach_version1.0_')) {
      const attChildren = childrenOf(child.index);
      let attName = '';
      let attMime = '';
      let attBytes: Buffer | null = null;
      for (const ac of attChildren) {
        if (ac.objType !== 2 || !ac.name.startsWith('__substg1.0_')) continue;
        const code = ac.name.slice('__substg1.0_'.length).toUpperCase();
        if (code.startsWith('3707')) attName = decodeMapiString(ac.name, readStream(ac));
        else if (code.startsWith('3704') && !attName) attName = decodeMapiString(ac.name, readStream(ac));
        else if (code.startsWith('370E')) attMime = decodeMapiString(ac.name, readStream(ac));
        else if (code.startsWith('3701')) attBytes = readStream(ac);
      }
      if (attBytes && attBytes.length > 0) {
        const cleanName = (attName || `attachment_${attachments.length + 1}.bin`).replace(/[/\\]/g, '_');
        attachments.push({
          filename: cleanName,
          mimeType: attMime || guessMimeFromFilename(cleanName),
          bytes: attBytes,
        });
      }
    }
  }

  const transportHeaders = props.get('007D') || '';
  const senderName = props.get('0C1A') || '';
  const senderEmail = props.get('0C1F') || props.get('0065') || extractHeaderField(transportHeaders, 'From');
  const from =
    senderName && senderEmail && !senderEmail.includes(senderName)
      ? `${senderName} <${senderEmail}>`
      : senderEmail || senderName;

  const subject = props.get('0037') || extractHeaderField(transportHeaders, 'Subject') || '(No Subject)';
  const to = props.get('0E04') || extractHeaderField(transportHeaders, 'To');
  const cc = props.get('0E03') || extractHeaderField(transportHeaders, 'Cc');
  const date = extractHeaderField(transportHeaders, 'Date') || '';
  const messageId = props.get('1035') || extractHeaderField(transportHeaders, 'Message-ID');
  const body = props.get('1000') || '';

  return { subject, from, to, cc, date, messageId, body, attachments };
}

export function formatParsedMsgTranscript(parsed: ParsedMsgDocument): string {
  const lines = [
    '=== OUTLOOK MESSAGE (.MSG) TRANSCRIPT ===',
    `Subject: ${parsed.subject}`,
    `From: ${parsed.from || '(unknown)'}`,
    `To: ${parsed.to || '(unknown)'}`,
  ];
  if (parsed.cc) lines.push(`Cc: ${parsed.cc}`);
  if (parsed.date) lines.push(`Date: ${parsed.date}`);
  if (parsed.messageId) lines.push(`Message-ID: ${parsed.messageId}`);
  if (parsed.attachments.length > 0) {
    lines.push(`Attachments (${parsed.attachments.length}): ${parsed.attachments.map((a) => a.filename).join(', ')}`);
  }
  lines.push('', '--- MESSAGE BODY ---', parsed.body || '(Empty message body)');
  return lines.join('\n');
}

export async function processStoredMsgExhibit(opts: {
  userId: string;
  matterId: string;
  evidence: MatterEvidence;
  rawBytes?: Buffer;
}): Promise<IngestMsgResult> {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  ensureMatterDirectories(matter.id);

  const rawBuf =
    opts.rawBytes ?? (await fs.readFile(resolveMatterFilePath(matter.id, opts.evidence.relPath)));
  const parsed = parseOutlookMsgBuffer(rawBuf);
  const transcript = formatParsedMsgTranscript(parsed);

  const safeBase = path
    .basename(opts.evidence.relPath)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 90);
  const ocrTextRelPath = `evidence/ocr/${opts.evidence.id}_${safeBase}.txt`;
  await fs.writeFile(resolveMatterFilePath(matter.id, ocrTextRelPath), transcript, {
    encoding: 'utf8',
    mode: 0o600,
  });
  db.prepare('UPDATE matter_evidence SET ocr_text_path=? WHERE id=? AND matter_id=?').run(
    ocrTextRelPath,
    opts.evidence.id,
    matter.id,
  );

  if (isRestrictedDiscoveryOrigin(opts.evidence.sourceOrigin)) {
    await screenHostileEvidence({
      userId: opts.userId,
      matterId: matter.id,
      evidenceId: opts.evidence.id,
      sourceOrigin: opts.evidence.sourceOrigin,
      rawText: transcript,
    }).catch(() => {});
  }

  const extractedAttachments: MatterEvidence[] = [];
  const skippedAttachments: { filename: string; reason: string }[] = [];
  const baseLabel = opts.evidence.exhibitLabel?.trim() || 'MSG';

  for (let i = 0; i < parsed.attachments.length; i++) {
    const att = parsed.attachments[i];
    if (att.bytes.length === 0) {
      skippedAttachments.push({ filename: att.filename, reason: 'Empty attachment.' });
      continue;
    }
    if (att.bytes.length > MAX_MSG_ATTACHMENT_BYTES) {
      skippedAttachments.push({ filename: att.filename, reason: 'Exceeds 50 MB attachment cap.' });
      continue;
    }
    const isTextAtt = att.mimeType.startsWith('text/') || /\.(txt|csv|md|json)$/i.test(att.filename);
    const savedAtt = await storeOriginalEvidence({
      userId: opts.userId,
      matterId: matter.id,
      filename: att.filename,
      bytes: att.bytes,
      mimeType: att.mimeType,
      exhibitLabel: `${baseLabel}-${i + 1}`,
      sourceOrigin: opts.evidence.sourceOrigin as EvidenceSourceOrigin,
      publicationBan: opts.evidence.publicationBan ?? null,
      ocrText: isTextAtt ? att.bytes.toString('utf8') : null,
      taintLevel: opts.evidence.taintLevel,
    });
    extractedAttachments.push(savedAtt);
  }

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:msg_ingested',
    detail: {
      evidenceId: opts.evidence.id,
      attachmentCount: extractedAttachments.length,
      skippedCount: skippedAttachments.length,
      sourceOrigin: opts.evidence.sourceOrigin,
    },
  });

  return {
    kind: 'outlook_msg',
    evidence: { ...opts.evidence, ocrTextPath: ocrTextRelPath },
    headers: {
      subject: parsed.subject,
      from: parsed.from,
      to: parsed.to,
      cc: parsed.cc,
      date: parsed.date,
      messageId: parsed.messageId,
    },
    bodyPreview: parsed.body.slice(0, 600),
    extractedAttachments,
    skippedAttachments,
    ocrTextRelPath,
  };
}

// ---------- WhatsApp (.txt) & SMS / iMessage (XML / CSV / JSON) Thread Parser ----------

function normalizeShortDateToIso(rawDate: string): string | null {
  const s = rawDate.trim();
  const iso = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }
  const dmyOrMdy = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (dmyOrMdy) {
    const a = Number(dmyOrMdy[1]);
    const b = Number(dmyOrMdy[2]);
    let y = Number(dmyOrMdy[3]);
    if (y < 100) y += 2000;
    let month = a;
    let day = b;
    if (a > 12 && b <= 12) {
      day = a;
      month = b;
    }
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(y).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  return null;
}

const WHATSAPP_IOS_RE =
  /^[\u200e\ufeff]?\[(\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)\]\s*([^:]{1,80}):\s*(.*)$/i;
const WHATSAPP_ANDROID_RE =
  /^[\u200e\ufeff]?(\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}),?\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)\s*[-–]\s*([^:]{1,80}):\s*(.*)$/i;

function parseWhatsAppText(raw: string): ParsedChatThread | null {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const messages: ParsedChatMessage[] = [];
  const participants = new Set<string>();

  for (const line of lines) {
    const m = line.match(WHATSAPP_IOS_RE) || line.match(WHATSAPP_ANDROID_RE);
    if (m) {
      const dateIso = normalizeShortDateToIso(m[1]);
      if (!dateIso) continue;
      const sender = m[3].trim();
      const text = m[4].trim();
      participants.add(sender);
      messages.push({ dateIso, timeDisplay: m[2].trim(), sender, text });
    } else if (messages.length > 0 && line.trim()) {
      messages[messages.length - 1].text += `\n${line.trim()}`;
    }
  }

  if (messages.length < 2) return null;
  const dates = messages.map((x) => x.dateIso).sort();
  return {
    platform: 'whatsapp',
    participants: [...participants],
    messages,
    firstDateIso: dates[0] ?? null,
    lastDateIso: dates[dates.length - 1] ?? null,
  };
}

function unescapeXmlAttr(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseSmsXml(raw: string): ParsedChatThread | null {
  if (!/<sms\b/i.test(raw)) return null;
  const messages: ParsedChatMessage[] = [];
  const participants = new Set<string>();

  for (const m of raw.matchAll(/<sms\b([^>]+?)\/?>/gi)) {
    const attrs = m[1];
    const getAttr = (k: string) => {
      const hit = attrs.match(new RegExp(`\\b${k}="([^"]*)"`, 'i'));
      return hit ? unescapeXmlAttr(hit[1]) : '';
    };
    const body = getAttr('body').trim();
    if (!body) continue;
    const rawDate = getAttr('date');
    const readable = getAttr('readable_date');
    let dateIso: string | null = null;
    let timeDisplay = '';
    if (/^\d{10,13}$/.test(rawDate)) {
      const ms = rawDate.length === 10 ? Number(rawDate) * 1000 : Number(rawDate);
      const d = new Date(ms);
      dateIso = d.toISOString().slice(0, 10);
      timeDisplay = d.toISOString().slice(11, 19);
    } else if (readable) {
      dateIso = normalizeShortDateToIso(readable);
    }
    if (!dateIso) continue;
    const type = getAttr('type');
    const contact = getAttr('contact_name') || getAttr('address') || 'Contact';
    const sender = type === '2' ? `Me (to ${contact})` : contact;
    participants.add(sender);
    messages.push({ dateIso, timeDisplay, sender, text: body });
  }
  if (messages.length === 0) return null;
  const dates = messages.map((x) => x.dateIso).sort();
  return {
    platform: 'sms_xml',
    participants: [...participants],
    messages,
    firstDateIso: dates[0] ?? null,
    lastDateIso: dates[dates.length - 1] ?? null,
  };
}

function parseSmsJson(raw: string): ParsedChatThread | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const arr = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as any)?.messages)
      ? (parsed as any).messages
      : null;
  if (!arr || arr.length === 0) return null;

  const messages: ParsedChatMessage[] = [];
  const participants = new Set<string>();
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const text = String(rec.text ?? rec.body ?? rec.message ?? '').trim();
    const sender = String(rec.sender ?? rec.from ?? rec.author ?? '').trim();
    const rawTs = rec.date ?? rec.timestamp ?? rec.sent_at ?? rec.sentAt;
    if (!text || !sender || !rawTs) continue;
    const dateIso =
      typeof rawTs === 'number'
        ? new Date(rawTs > 1e12 ? rawTs : rawTs * 1000).toISOString().slice(0, 10)
        : normalizeShortDateToIso(String(rawTs));
    if (!dateIso) continue;
    participants.add(sender);
    messages.push({
      dateIso,
      timeDisplay: typeof rawTs === 'string' && rawTs.includes('T') ? rawTs.slice(11, 19) : '',
      sender,
      text,
    });
  }
  if (messages.length === 0) return null;
  const dates = messages.map((x) => x.dateIso).sort();
  return {
    platform: 'sms_json',
    participants: [...participants],
    messages,
    firstDateIso: dates[0] ?? null,
    lastDateIso: dates[dates.length - 1] ?? null,
  };
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQ = !inQ;
      }
    } else if (ch === ',' && !inQ) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

function parseSmsCsv(raw: string): ParsedChatThread | null {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim().length > 0);
  if (lines.length < 2) return null;
  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const dateIdx = header.findIndex((h) => /^(date|timestamp|sent_at|time)$/i.test(h));
  const senderIdx = header.findIndex((h) => /^(sender|from|contact|author)$/i.test(h));
  const bodyIdx = header.findIndex((h) => /^(body|text|message|content)$/i.test(h));
  if (dateIdx < 0 || senderIdx < 0 || bodyIdx < 0) return null;

  const messages: ParsedChatMessage[] = [];
  const participants = new Set<string>();
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const dateIso = normalizeShortDateToIso(cols[dateIdx] || '');
    const sender = (cols[senderIdx] || '').trim();
    const text = (cols[bodyIdx] || '').trim();
    if (!dateIso || !sender || !text) continue;
    participants.add(sender);
    messages.push({ dateIso, timeDisplay: '', sender, text });
  }
  if (messages.length === 0) return null;
  const dates = messages.map((x) => x.dateIso).sort();
  return {
    platform: 'sms_csv',
    participants: [...participants],
    messages,
    firstDateIso: dates[0] ?? null,
    lastDateIso: dates[dates.length - 1] ?? null,
  };
}

export function detectAndParseChatExport(rawText: string, filename = ''): ParsedChatThread | null {
  if (!rawText || rawText.length > 25 * 1024 * 1024) return null;
  const lower = filename.toLowerCase();
  if (lower.endsWith('.xml') || /<sms\b/i.test(rawText.slice(0, 4096))) {
    const xml = parseSmsXml(rawText);
    if (xml) return xml;
  }
  if (lower.endsWith('.json') || rawText.trimStart().startsWith('[') || rawText.trimStart().startsWith('{')) {
    const js = parseSmsJson(rawText);
    if (js) return js;
  }
  if (lower.endsWith('.csv')) {
    const csv = parseSmsCsv(rawText);
    if (csv) return csv;
  }
  const wa = parseWhatsAppText(rawText);
  if (wa) return wa;
  return parseSmsCsv(rawText);
}

export function formatChatThreadTranscript(thread: ParsedChatThread): string {
  const lines = [
    `=== ${thread.platform.toUpperCase()} MESSAGE THREAD EXHIBIT ===`,
    `Participants (${thread.participants.length}): ${thread.participants.join(', ')}`,
    `Messages: ${thread.messages.length} (${thread.firstDateIso ?? 'unknown'} to ${thread.lastDateIso ?? 'unknown'})`,
    '',
  ];
  for (const m of thread.messages) {
    const stamp = m.timeDisplay ? `${m.dateIso} ${m.timeDisplay}` : m.dateIso;
    lines.push(`[${stamp}] ${m.sender}: ${m.text}`);
  }
  return lines.join('\n');
}

export async function processStoredChatExhibit(opts: {
  userId: string;
  matterId: string;
  evidence: MatterEvidence;
  rawText: string;
}): Promise<IngestChatResult | null> {
  const parsed = detectAndParseChatExport(opts.rawText, path.basename(opts.evidence.relPath));
  if (!parsed) return null;

  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  ensureMatterDirectories(matter.id);

  const transcript = formatChatThreadTranscript(parsed);
  const safeBase = path
    .basename(opts.evidence.relPath)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 90);
  const ocrTextRelPath = `evidence/ocr/${opts.evidence.id}_${safeBase}.txt`;
  await fs.writeFile(resolveMatterFilePath(matter.id, ocrTextRelPath), transcript, {
    encoding: 'utf8',
    mode: 0o600,
  });
  db.prepare('UPDATE matter_evidence SET ocr_text_path=? WHERE id=? AND matter_id=?').run(
    ocrTextRelPath,
    opts.evidence.id,
    matter.id,
  );

  if (isRestrictedDiscoveryOrigin(opts.evidence.sourceOrigin)) {
    await screenHostileEvidence({
      userId: opts.userId,
      matterId: matter.id,
      evidenceId: opts.evidence.id,
      sourceOrigin: opts.evidence.sourceOrigin,
      rawText: transcript,
    }).catch(() => {});
  }

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:chat_ingested',
    detail: {
      evidenceId: opts.evidence.id,
      platform: parsed.platform,
      messageCount: parsed.messages.length,
      participantCount: parsed.participants.length,
    },
  });

  return {
    kind: 'chat_thread',
    platform: parsed.platform,
    evidence: { ...opts.evidence, ocrTextPath: ocrTextRelPath },
    messageCount: parsed.messages.length,
    participants: parsed.participants,
    firstDateIso: parsed.firstDateIso,
    lastDateIso: parsed.lastDateIso,
    ocrTextRelPath,
  };
}
