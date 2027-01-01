import fsSync from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { readBoundedPrefixSync } from '../lib/stream-upload.js';
import {
  assertSkillOrPrecedentSafeForMatter,
  getMatter,
  getMatterEvidence,
  isRestrictedDiscoveryOrigin,
  listMatterDeadlines,
  listMatterEvidence,
  listMatterParties,
  recordLegalAudit,
  resolveMatterFilePath,
} from './matters.js';
import { listIndexedDisclosureTexts } from './disclosure-index.js';
import type { EvidenceSourceOrigin, Matter, MatterParty } from '../types.js';

/**
 * Step 4: Firm Precedent Library (with Hard Deemed Undertaking & Crown Disclosure Guards +
 * Deterministic Client PII Scrubbing) AND 1-Click Chronological Evidence Timeline Builder
 * (JSON + RFC 4180 CSV + zero-dependency valid OOXML `.docx` courtroom table).
 */

export class PrecedentRestrictedError extends Error {
  readonly status = 403;
  constructor(message: string) {
    super(message);
    this.name = 'PrecedentRestrictedError';
  }
}

export interface LegalPrecedent {
  id: string;
  userId: string;
  title: string;
  category: string;
  jurisdiction: string;
  formCode: string;
  sourceMatterId: string | null;
  sourceOrigin: EvidenceSourceOrigin;
  bodyMarkdown: string;
  tags: string[];
  scrubbedCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ScrubResult {
  scrubbedText: string;
  replacementsCount: number;
  redactedCategories: string[];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function scrubClientIdentifiers(
  rawText: string,
  parties: MatterParty[] = [],
  matter?: Matter | null,
): ScrubResult {
  let out = rawText;
  let replacementsCount = 0;
  const cats = new Set<string>();

  const applyReplace = (re: RegExp, token: string, cat: string) => {
    let hit = false;
    out = out.replace(re, () => {
      replacementsCount++;
      hit = true;
      return token;
    });
    if (hit) cats.add(cat);
  };

  const nameTokens: { text: string; placeholder: string }[] = [];
  parties.forEach((p, idx) => {
    const roleSlug = p.role.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 20) || 'PARTY';
    const placeholder = `[${roleSlug}_${idx + 1}]`;
    if (p.fullName.trim().length >= 3) {
      nameTokens.push({ text: p.fullName.trim(), placeholder });
    }
    for (const alias of p.aliases ?? []) {
      if (alias.trim().length >= 3) {
        nameTokens.push({ text: alias.trim(), placeholder });
      }
    }
  });
  nameTokens.sort((a, b) => b.text.length - a.text.length);
  for (const nt of nameTokens) {
    // Unicode/punctuation-safe boundary so names like "Éric" or "Acme Inc." match reliably
    applyReplace(
      new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(nt.text)}(?![\\p{L}\\p{N}_])`, 'giu'),
      nt.placeholder,
      'party_name',
    );
  }

  if (matter?.courtFileNumber && matter.courtFileNumber.trim().length >= 3) {
    applyReplace(new RegExp(escapeRegExp(matter.courtFileNumber.trim()), 'gi'), '[COURT_FILE_NO]', 'court_file_number');
  }
  if (matter?.matterNumber && matter.matterNumber.trim().length >= 3) {
    applyReplace(new RegExp(escapeRegExp(matter.matterNumber.trim()), 'gi'), '[MATTER_NO]', 'matter_number');
  }

  applyReplace(/\b\d{3}[-\s]\d{3}[-\s]\d{3}\b/g, '[REDACTED_SIN_SSN]', 'sin_ssn');
  applyReplace(/\b(?:SIN|SSN)\s*(?:#|No\.?)?\s*:?\s*\d{9}\b/gi, '[REDACTED_SIN_SSN]', 'sin_ssn');
  applyReplace(/\b\d{4}-\d{3}-\d{3}-[A-Z]{2}\b/g, '[REDACTED_HEALTH_CARD]', 'health_card');
  applyReplace(/\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z][\s-]?\d[ABCEGHJ-NPRSTV-Z]\d\b/gi, '[REDACTED_POSTAL]', 'postal_code');
  applyReplace(/\b(?:\d[ -]?){12,19}\b/g, '[REDACTED_ACCOUNT]', 'financial_account');
  // Length-bounded non-backtracking email regex (prevents O(N^2) ReDoS on pathological text)
  applyReplace(/[A-Z0-9._%+-]{1,64}@[A-Z0-9-]{1,63}(?:\.[A-Z0-9-]{1,63}){1,6}/gi, '[REDACTED_EMAIL]', 'email');
  applyReplace(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, '[REDACTED_PHONE]', 'phone');

  return {
    scrubbedText: out,
    replacementsCount,
    redactedCategories: [...cats],
  };
}

function toPrecedent(row: any): LegalPrecedent {
  let tags: string[] = [];
  try {
    const p = JSON.parse(row.tags_json || '[]');
    if (Array.isArray(p)) tags = p.map((x) => String(x));
  } catch {
    tags = [];
  }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    title: String(row.title),
    category: String(row.category || 'motion'),
    jurisdiction: String(row.jurisdiction || 'ca-on-scj-civil'),
    formCode: String(row.form_code || ''),
    sourceMatterId: row.source_matter_id ? String(row.source_matter_id) : null,
    sourceOrigin: (row.source_origin || 'client_provided') as EvidenceSourceOrigin,
    bodyMarkdown: String(row.body_markdown || ''),
    tags,
    scrubbedCount: Number(row.scrubbed_count ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listPrecedents(
  userId: string,
  opts: { jurisdiction?: string; category?: string; query?: string } = {},
): LegalPrecedent[] {
  const clauses = ['user_id=?'];
  const params: unknown[] = [userId];
  if (opts.jurisdiction?.trim()) {
    clauses.push('lower(jurisdiction)=lower(?)');
    params.push(opts.jurisdiction.trim());
  }
  if (opts.category?.trim()) {
    clauses.push('lower(category)=lower(?)');
    params.push(opts.category.trim());
  }
  if (opts.query?.trim()) {
    const q = `%${opts.query.trim().toLowerCase()}%`;
    clauses.push('(lower(title) LIKE ? OR lower(body_markdown) LIKE ? OR lower(tags_json) LIKE ?)');
    params.push(q, q, q);
  }
  const rows = db
    .prepare(`SELECT * FROM legal_precedents WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC LIMIT 200`)
    .all(...params) as any[];
  return rows.map(toPrecedent);
}

export function deletePrecedent(userId: string, precedentId: string): boolean {
  return db.prepare('DELETE FROM legal_precedents WHERE id=? AND user_id=?').run(precedentId, userId).changes > 0;
}

export function promoteToPrecedent(opts: {
  userId: string;
  title: string;
  category?: string;
  jurisdiction?: string;
  formCode?: string;
  matterId?: string | null;
  evidenceId?: string | null;
  sourceOrigin?: EvidenceSourceOrigin;
  rawText?: string;
  tags?: string[];
}): { precedent: LegalPrecedent; scrub: ScrubResult } {
  const matter = opts.matterId ? getMatter(opts.userId, opts.matterId) : null;
  if (opts.matterId && !matter) {
    throw new Error('Source matter not found.');
  }

  let effectiveOrigin: EvidenceSourceOrigin = opts.sourceOrigin ?? 'client_provided';
  let sourceText = (opts.rawText ?? '').trim();

  if (isRestrictedDiscoveryOrigin(effectiveOrigin)) {
    recordLegalAudit({
      userId: opts.userId,
      matterId: matter?.id ?? null,
      actor: 'policy',
      action: 'legal:precedent_blocked',
      detail: { reason: 'restricted_source_origin', sourceOrigin: effectiveOrigin, title: opts.title },
    });
    throw new PrecedentRestrictedError(
      effectiveOrigin === 'crown_disclosure'
        ? 'Blocked (Crown Disclosure / R. v. Stinchcombe): Crown disclosure materials may NEVER be promoted into a cross-matter Firm Precedent Library.'
        : 'Blocked (Ontario Rule 30.1 Deemed Undertaking): Opposing party discovery materials may NEVER be promoted into a cross-matter Firm Precedent Library.',
    );
  }

  if (opts.evidenceId) {
    if (!matter) throw new Error('matterId is required when promoting from a matter exhibit.');
    const ev = getMatterEvidence(matter.id, opts.evidenceId);
    if (!ev) throw new Error('Source exhibit not found in this matter.');
    effectiveOrigin = ev.sourceOrigin;
    if (isRestrictedDiscoveryOrigin(ev.sourceOrigin)) {
      recordLegalAudit({
        userId: opts.userId,
        matterId: matter.id,
        actor: 'policy',
        action: 'legal:precedent_blocked',
        detail: { reason: 'restricted_evidence_origin', evidenceId: ev.id, sourceOrigin: ev.sourceOrigin },
      });
      throw new PrecedentRestrictedError(
        ev.sourceOrigin === 'crown_disclosure'
          ? 'Blocked (Crown Disclosure): This exhibit is tagged as Crown disclosure and cannot be promoted to the Firm Precedent Library.'
          : 'Blocked (Rule 30.1 Deemed Undertaking): This exhibit is tagged as opposing discovery and cannot be promoted to the Firm Precedent Library.',
      );
    }
    if (ev.publicationBan) {
      recordLegalAudit({
        userId: opts.userId,
        matterId: matter.id,
        actor: 'policy',
        action: 'legal:precedent_blocked',
        detail: { reason: 'publication_ban_active', evidenceId: ev.id },
      });
      throw new PrecedentRestrictedError(
        'Blocked (Publication Ban / Sealing Order): Exhibits subject to a publication ban or sealing order cannot be promoted to cross-matter precedents.',
      );
    }
    if (!sourceText) {
      const textRel = ev.ocrTextPath ?? (/\.(txt|md)$/i.test(ev.relPath) ? ev.relPath : null);
      if (textRel) {
        try {
          const abs = resolveMatterFilePath(matter.id, textRel);
          sourceText = readBoundedPrefixSync(abs, 80_000).trim();
        } catch {
          sourceText = '';
        }
      }
    }
  } else if (matter) {
    const matterSafe = assertSkillOrPrecedentSafeForMatter(matter.id, true);
    if (!matterSafe.allowed) {
      recordLegalAudit({
        userId: opts.userId,
        matterId: matter.id,
        actor: 'policy',
        action: 'legal:precedent_blocked',
        detail: { reason: 'tainted_matter_raw_text_blocked', title: opts.title },
      });
      throw new PrecedentRestrictedError(
        matterSafe.reason ||
          'Blocked: cannot promote untagged text from a matter containing Rule 30.1 discovery or Crown disclosure.',
      );
    }
  }

  if (!sourceText) {
    throw new Error('Provide draft/precedent text (or select a text/OCR-processed client exhibit) to promote.');
  }

  const parties = matter ? listMatterParties(opts.userId, matter.id) : [];
  const scrub = scrubClientIdentifiers(sourceText, parties, matter);
  const titleScrub = scrubClientIdentifiers(opts.title.trim(), parties, matter);
  const id = newId('prc');
  const ts = now();
  const cleanTags = (opts.tags ?? [])
    .map((t) => scrubClientIdentifiers(t.trim(), parties, matter).scrubbedText.toLowerCase().slice(0, 40))
    .filter(Boolean)
    .slice(0, 20);

  db.prepare(
    `INSERT INTO legal_precedents(
       id, user_id, title, category, jurisdiction, form_code, source_matter_id,
       source_origin, body_markdown, tags_json, scrubbed_count, created_at, updated_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    opts.userId,
    titleScrub.scrubbedText.slice(0, 160),
    (opts.category ?? 'motion').trim().slice(0, 40),
    (opts.jurisdiction ?? matter?.jurisdiction ?? 'ca-on-scj-civil').trim().slice(0, 64),
    (opts.formCode ?? '').trim().slice(0, 40),
    matter?.id ?? null,
    effectiveOrigin,
    scrub.scrubbedText.slice(0, 100_000),
    JSON.stringify(cleanTags),
    scrub.replacementsCount,
    ts,
    ts,
  );

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter?.id ?? null,
    actor: 'user',
    action: 'legal:precedent_promoted',
    detail: {
      precedentId: id,
      sourceOrigin: effectiveOrigin,
      scrubbedCount: scrub.replacementsCount,
      redactedCategories: scrub.redactedCategories,
    },
  });

  const row = db.prepare('SELECT * FROM legal_precedents WHERE id=?').get(id);
  return { precedent: toPrecedent(row), scrub };
}

export interface TimelineEvent {
  dateIso: string;
  dateDisplay: string;
  kind: 'evidence' | 'deadline';
  exhibitLabel: string;
  documentName: string;
  sourceOrigin: string;
  sha256Short: string;
  summary: string;
  evidenceId?: string;
}

export interface MatterTimelineResult {
  matterId: string;
  matterTitle: string;
  matterNumber: string;
  courtFileNumber: string;
  jurisdiction: string;
  generatedAt: number;
  events: TimelineEvent[];
  undatedExhibits: { evidenceId: string; exhibitLabel: string; documentName: string; sourceOrigin: string }[];
}

const MONTHS: Record<string, number> = {
  january: 1, jan: 1,
  february: 2, feb: 2,
  march: 3, mar: 3,
  april: 4, apr: 4,
  may: 5,
  june: 6, jun: 6,
  july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sep: 9, sept: 9,
  october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12,
};

function toIsoDate(year: number, month: number, day: number): string | null {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function cleanSnippet(text: string, idx: number, len: number): string {
  const start = Math.max(0, idx - 90);
  const end = Math.min(text.length, idx + len + 170);
  let slice = text.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) slice = `…${slice}`;
  if (end < text.length) slice = `${slice}…`;
  return slice.slice(0, 260);
}

function extractDatedEventsFromText(text: string): { dateIso: string; dateDisplay: string; snippet: string }[] {
  const out: { dateIso: string; dateDisplay: string; snippet: string }[] = [];
  const seenKey = new Set<string>();
  const sample = text.slice(0, 1_200_000);

  const p1 = /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(19\d{2}|20\d{2})\b/gi;
  const p2 = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:day\s+of\s+)?(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?,?\s+(19\d{2}|20\d{2})\b/gi;
  const p3 = /\b(19\d{2}|20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g;

  const pushHit = (iso: string | null, display: string, idx: number, len: number) => {
    if (!iso || seenKey.has(iso)) return;
    seenKey.add(iso);
    out.push({ dateIso: iso, dateDisplay: display, snippet: cleanSnippet(sample, idx, len) });
  };

  for (const m of sample.matchAll(p1)) {
    if (out.length >= 25) break;
    const mo = MONTHS[m[1].toLowerCase()];
    pushHit(toIsoDate(Number(m[3]), mo, Number(m[2])), m[0], m.index ?? 0, m[0].length);
  }
  for (const m of sample.matchAll(p2)) {
    if (out.length >= 35) break;
    const mo = MONTHS[m[2].toLowerCase()];
    pushHit(toIsoDate(Number(m[3]), mo, Number(m[1])), m[0], m.index ?? 0, m[0].length);
  }
  for (const m of sample.matchAll(p3)) {
    if (out.length >= 45) break;
    pushHit(toIsoDate(Number(m[1]), Number(m[2]), Number(m[3])), m[0], m.index ?? 0, m[0].length);
  }
  return out;
}

export function buildMatterEvidenceTimeline(userId: string, matterId: string): MatterTimelineResult | null {
  const matter = getMatter(userId, matterId);
  if (!matter) return null;

  const evidence = listMatterEvidence(userId, matter.id);
  const deadlines = listMatterDeadlines(userId, matter.id);
  const events: TimelineEvent[] = [];
  const undatedExhibits: MatterTimelineResult['undatedExhibits'] = [];

  for (const ev of evidence) {
    const docName = path.basename(ev.relPath);
    let rawText = '';
    const candidateRel = ev.ocrTextPath ?? (/\.(txt|md|csv)$/i.test(ev.relPath) ? ev.relPath : null);
    if (candidateRel) {
      try {
        const abs = resolveMatterFilePath(matter.id, candidateRel);
        rawText = readBoundedPrefixSync(abs, 1_200_000);
      } catch {
        rawText = '';
      }
    }

    const hits = extractDatedEventsFromText(`${docName}\n${rawText}`);
    if (hits.length === 0) {
      undatedExhibits.push({
        evidenceId: ev.id,
        exhibitLabel: ev.exhibitLabel || 'Unlabelled',
        documentName: docName,
        sourceOrigin: ev.sourceOrigin,
      });
    } else {
      for (const h of hits) {
        events.push({
          dateIso: h.dateIso,
          dateDisplay: h.dateDisplay,
          kind: 'evidence',
          exhibitLabel: ev.exhibitLabel || 'Unlabelled',
          documentName: docName,
          sourceOrigin: ev.sourceOrigin,
          sha256Short: ev.sha256.slice(0, 12),
          summary: h.snippet,
          evidenceId: ev.id,
        });
      }
    }
  }

  // Also scan per-matter FTS5-indexed linked disclosure pages (zero file duplication)
  const indexedChunks = listIndexedDisclosureTexts(matter.id, { maxChunks: 60, maxCharsPerChunk: 12_000 });
  for (const chunk of indexedChunks) {
    const hits = extractDatedEventsFromText(`${path.basename(chunk.relPath)}\n${chunk.text}`);
    for (const h of hits.slice(0, 6)) {
      events.push({
        dateIso: h.dateIso,
        dateDisplay: h.dateDisplay,
        kind: 'evidence',
        exhibitLabel: `${chunk.mountLabel} (p. ${chunk.pageNum})`,
        documentName: chunk.relPath,
        sourceOrigin: chunk.sourceOrigin,
        sha256Short: 'linked-ro',
        summary: h.snippet,
      });
    }
  }

  for (const dl of deadlines) {
    const iso = new Date(dl.dueAt).toISOString().slice(0, 10);
    events.push({
      dateIso: iso,
      dateDisplay: iso,
      kind: 'deadline',
      exhibitLabel: dl.ruleRef || 'Court Deadline',
      documentName: dl.title,
      sourceOrigin: 'court_deadline',
      sha256Short: '—',
      summary: dl.notes ? `${dl.title} — ${dl.notes}` : dl.title,
    });
  }

  events.sort((a, b) => a.dateIso.localeCompare(b.dateIso) || a.exhibitLabel.localeCompare(b.exhibitLabel));

  return {
    matterId: matter.id,
    matterTitle: matter.title,
    matterNumber: matter.matterNumber || matter.id,
    courtFileNumber: matter.courtFileNumber || '',
    jurisdiction: matter.jurisdiction,
    generatedAt: now(),
    events: events.slice(0, 250),
    undatedExhibits,
  };
}

export function exportTimelineCsv(timeline: MatterTimelineResult): string {
  const esc = (v: string) => {
    let s = String(v ?? '');
    // Neutralize CSV formula injection in spreadsheet clients (Excel/LibreOffice/Sheets)
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const header = ['Date (ISO)', 'Date in Document', 'Type', 'Exhibit / Rule', 'Document', 'Source Origin', 'SHA-256', 'Event Summary'].join(',');
  const rows = timeline.events.map((ev) =>
    [
      esc(ev.dateIso),
      esc(ev.dateDisplay),
      esc(ev.kind),
      esc(ev.exhibitLabel),
      esc(ev.documentName),
      esc(ev.sourceOrigin),
      esc(ev.sha256Short),
      esc(ev.summary),
    ].join(','),
  );
  return `${[header, ...rows].join('\n')}\n`;
}

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(files: { name: string; content: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const raw = f.content;
    const comp = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    nameBuf.copy(lh, 30);
    locals.push(lh, comp);

    const ch = Buffer.alloc(46 + nameBuf.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    nameBuf.copy(ch, 46);
    centrals.push(ch);

    offset += lh.length + comp.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

function xmlEsc(s: string): string {
  return String(s ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function docxCell(text: string, bold = false): string {
  const rPr = bold ? '<w:rPr><w:b/><w:sz w:val="20"/></w:rPr>' : '<w:rPr><w:sz w:val="20"/></w:rPr>';
  return `<w:tc><w:p><w:r>${rPr}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r></w:p></w:tc>`;
}

export function buildSimpleDocxBuffer(
  title: string,
  subtitle: string,
  headers: string[],
  rows: string[][],
): Buffer {
  const headerRow = `<w:tr>${headers.map((h) => docxCell(h, true)).join('')}</w:tr>`;
  const bodyRows = rows.map((row) => `<w:tr>${row.map((cell) => docxCell(cell)).join('')}</w:tr>`).join('');

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:rPr><w:b/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">${xmlEsc(title)}</w:t></w:r></w:p>
    <w:p><w:r><w:rPr><w:sz w:val="22"/></w:rPr><w:t xml:space="preserve">${xmlEsc(subtitle)}</w:t></w:r></w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="444444"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="444444"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="444444"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="444444"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="AAAAAA"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="AAAAAA"/>
        </w:tblBorders>
      </w:tblPr>
      ${headerRow}
      ${bodyRows}
    </w:tbl>
    <w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  return buildZipBuffer([
    { name: '[Content_Types].xml', content: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', content: Buffer.from(rels, 'utf8') },
    { name: 'word/document.xml', content: Buffer.from(docXml, 'utf8') },
  ]);
}

export function exportTimelineDocx(timeline: MatterTimelineResult): Buffer {
  const rows =
    timeline.events.length > 0
      ? timeline.events.map((ev) => [
          ev.dateIso,
          ev.exhibitLabel,
          `${ev.documentName} (${ev.sourceOrigin})`,
          ev.summary,
        ])
      : [['—', '—', 'No dated entries yet', 'Upload exhibits with OCR/text or add deadlines to populate this chronology.']];

  const subtitle = `Matter: ${timeline.matterTitle} (${timeline.matterNumber})${
    timeline.courtFileNumber ? `  |  Court File No.: ${timeline.courtFileNumber}` : ''
  }  |  Jurisdiction: ${timeline.jurisdiction}`;

  return buildSimpleDocxBuffer(
    'CHRONOLOGICAL EVIDENCE TIMELINE',
    subtitle,
    ['Date', 'Exhibit / Rule', 'Document & Origin', 'Event Summary'],
    rows,
  );
}
