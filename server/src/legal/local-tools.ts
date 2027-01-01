import crypto from 'node:crypto';

/**
 * Deterministic, zero-external-dependency local legal verification utilities.
 *
 * Cleanly consolidated from Canadian legal verification tools & ReadyFile domain rules:
 * - Canadian case, statute, regulation & rule citation extraction + canonicalization
 * - Zero-leak PII / privilege / minor redaction scanner (counts & UTF-16 offsets ONLY)
 * - Exact & normalized verbatim quotation checker (Ontario Rule 4.06.1 / O. Reg. 275/26)
 * - UPL & neutral-wording compliance checker
 * - Calendar arithmetic & anonymized RFC 5545 `.ics` deadline exporter
 *
 * Security invariants:
 * - Zero network calls, zero external runtime file dependencies, zero real client data.
 * - `scanRedactionRisks` NEVER returns raw matched secret/PII values (`valuesReturned: false`).
 */

export const MAX_TEXT_LEN = 2_000_000;

export function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function requireLegalText(value: unknown, name = 'text', max = MAX_TEXT_LEN): string {
  if (typeof value !== 'string' || value.length > max) {
    throw new Error(`${name} must be a string of at most ${max} characters.`);
  }
  return value;
}

/**
 * Split text into 1-indexed source lines (matching immutable extracted text, not PDF page numbers).
 * A trailing newline terminates the final line rather than creating an extra empty line.
 */
export function sourceLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

// ============================================================================
// 1. Canadian Citation Extraction, Canonicalization & Curated Authority Guard
// ============================================================================

export const CITATION_REMOVED = '[reference removed: verify before filing]';

export const CANADIAN_COURT_CODES = [
  'SCC', 'CSC', 'ONCA', 'ONSC', 'ONSCJ', 'ONSCDC', 'ONCJ', 'ONCT', 'ONLTB', 'HRTO', 'ONHRTO', 'ONWSIAT', 'ONLAT',
  'ONSCSM', 'ONLSTA', 'ONLSTH',
  'FCA', 'FC', 'CAF', 'CF', 'TCC', 'CCI', 'CMAC', 'CHRT', 'CIRB', 'SST', 'RAD', 'RPD',
  'BCCA', 'BCSC', 'BCPC', 'BCHRT',
  'ABCA', 'ABKB', 'ABQB', 'ABPC', 'ABCJ',
  'QCCA', 'QCCS', 'QCCQ', 'QCTAQ', 'QCTAT',
  'NSCA', 'NSSC', 'NSPC', 'NSFC',
  'NBCA', 'NBKB', 'NBQB', 'NBPC',
  'PECA', 'PESC', 'PEICA', 'PEISC',
  'SKCA', 'SKKB', 'SKQB', 'SKPC',
  'MBCA', 'MBKB', 'MBQB', 'MBPC',
  'NLCA', 'NLSC', 'NLPC',
  'YKCA', 'YKSC', 'YKTC',
  'NWTCA', 'NWTSC', 'NWTTC',
  'NUCA', 'NUCJ',
] as const;

/**
 * Courts NOT covered by A2AJ full text — CanLII API provides metadata + citator ONLY.
 * Verbatim quotations from these courts MUST fail closed (`metadata_only`) unless an
 * official CanLII PDF has been uploaded into the matter's `evidence/authorities/` folder.
 */
export const METADATA_ONLY_COURTS: ReadonlySet<string> = new Set([
  'ONSC',
  'ONSCJ',
  'ONSCDC',
  'ONCJ',
  'ONCT',
  'ONLTB',
  'HRTO',
  'ONWSIAT',
  'ONLAT',
  'BCPC',
  'ABCA',
  'ABKB',
  'ABQB',
  'ABPC',
  'ABCJ',
  'QCCA',
  'QCCS',
  'QCCQ',
  'QCTAQ',
  'QCTAT',
]);

export function isMetadataOnlyCourt(courtCode: string | null | undefined): boolean {
  if (!courtCode) return false;
  const norm = courtCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return METADATA_ONLY_COURTS.has(norm);
}

const COURT_RE_PART = CANADIAN_COURT_CODES.join('|');

export type CitationKind =
  | 'case'
  | 'statute-federal'
  | 'statute-ontario'
  | 'statute-quebec'
  | 'statute-provincial'
  | 'provision';

export interface ExtractedCitation {
  kind: CitationKind;
  cite: string;
  canonical: string;
  court: string | null;
  pinpoints: number[];
  offset: number;
  status: 'UNVERIFIED';
  discoveryLink: string;
  parentAuthority?: string;
}

const CITATION_PATTERNS: readonly [CitationKind, RegExp][] = [
  ['case', new RegExp(`\\b(?:19|20)\\d{2}\\s+(?:${COURT_RE_PART})\\s+\\d{1,6}\\b`, 'gi')],
  ['case', /(?:\[(?:19|20)\d{2}\]|\b(?:19|20)\d{2})\s+\d{1,2}\s+(?:S\.?C\.?R\.?|R\.?C\.?S\.?)\s+\d{1,5}\b/gi],
  ['case', /\b(?:19|20)\d{2}\s+CanLII\s+\d{1,7}(?:\s*\([A-Z][A-Z .]{0,20}\))?/gi],
  ['case', /\b\d{1,4}\s+(?:D\.L\.R\.|O\.R\.|C\.C\.C\.|C\.R\.|W\.W\.R\.|O\.A\.C\.)\s*(?:\(\d+(?:st|nd|rd|th|d)\))?\s+\d{1,5}\b/g],
  ['case', /\b\d{1,4}\s+(?:U\.S\.|S\.\s*Ct\.|L\.\s*Ed\.\s*2d|F\.(?:2d|3d|4th)|F\.\s*Supp\.(?:\s*2d|\s*3d)?)\s+\d{1,5}\b/g],
  ['statute-federal', /\b(?:R\.?S\.?C\.?,?\s*1985,?\s*c\.\s*[A-Z][A-Z0-9.-]*|S\.?C\.?\s*(?:19|20)\d{2},?\s*c\.\s*\d+|SOR\/\d{2,4}-\d+|\d{1,2}\s+U\.S\.C\.?\s*§+\s*\d+[a-z0-9-]*|\d{1,2}\s+C\.F\.R\.?\s*§+\s*\d+(?:\.\d+)?)\b/gi],
  ['statute-ontario', /\b(?:S\.?O\.?\s*(?:19|20)\d{2},?\s*c\.\s*[A-Z0-9.]+|R\.?R\.?O\.?\s*1990,?\s*Reg\.\s*\d+|R\.?S\.?O\.?\s*1990,?\s*c\.\s*[A-Z0-9.]+|O\.\s*Reg\.\s*\d+\/\d+)\b/gi],
  ['statute-quebec', /\b(?:CQLR|RLRQ),?\s*c\.?\s+[A-Z][A-Z0-9.-]*\b/gi],
  ['statute-provincial', /\b(?:B\.C\.\s*Reg\.\s*\d+\/\d+|Alta\.?\s*Reg\.?\s*\d+\/\d+|R\.S\.B\.C\.?\s*(?:19|20)\d{2},?\s*c\.\s*\d+|R\.S\.A\.?\s*(?:19|20)\d{2},?\s*c\.\s*[A-Z0-9.-]+)\b/gi],
  ['provision', /\b(?:ss?\.|sections?|arts?\.|articles?|rules?|rr?\.)\s*\d+(?:\.\d+)*(?:\([a-z0-9]+\))*(?:\s*[–—-]\s*\d+(?:\.\d+)*(?:\([a-z0-9]+\))*)?/gi],
];

export function extractCourtCode(citation: string): string | null {
  const s = citation.trim();
  const neutral = s.match(new RegExp(`\\b(?:19|20)\\d{2}\\s+(${COURT_RE_PART})\\s+\\d+\\b`, 'i'));
  if (neutral) return neutral[1].toUpperCase();
  if (/\b(?:S\.?C\.?R\.?|R\.?C\.?S\.?)\b/i.test(s)) return 'SCC';
  const canliiParen = s.match(/\b(?:19|20)\d{2}\s+CanLII\s+\d+\s*\(([A-Za-z .]+)\)/i);
  if (canliiParen) {
    const inside = canliiParen[1].replace(/\s+/g, '').replace(/\./g, '').toUpperCase();
    if (inside === 'ONSC' || inside === 'ONSCJ') return 'ONSC';
    if (inside === 'ONSCDC' || inside === 'ONDIVCT') return 'ONSCDC';
    if (inside === 'ONCJ') return 'ONCJ';
    if (inside === 'ONCA') return 'ONCA';
    if (inside === 'SCC') return 'SCC';
    if (inside) return inside;
  }
  return null;
}

export function extractPinpointParagraphs(text: string): number[] {
  const nums = new Set<number>();
  const re = /\b(?:at\s+)?(?:paras?\.?|paragraphs?|¶)\s*(\d{1,5})(?:\s*[–—-]\s*(\d{1,5}))?(?:\s*,\s*(\d{1,5}))*/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = Number(m[1]);
    if (Number.isInteger(start) && start >= 1 && start <= 50000) nums.add(start);
    if (m[2]) {
      const end = Number(m[2]);
      if (Number.isInteger(end) && end >= start && end - start <= 25) {
        for (let p = start; p <= end; p++) nums.add(p);
      } else if (Number.isInteger(end) && end >= 1 && end <= 50000) {
        nums.add(end);
      }
    }
    const extraMatches = m[0].matchAll(/,\s*(\d{1,5})/g);
    for (const em of extraMatches) {
      const v = Number(em[1]);
      if (Number.isInteger(v) && v >= 1 && v <= 50000) nums.add(v);
    }
  }
  return [...nums].sort((a, b) => a - b);
}

/**
 * Normalize a raw Canadian legal citation into a stable canonical string for deduplication & lookup.
 * Example: "  2014  scc  7, at para. 49 " -> "2014 SCC 7"
 */
export function canonicalizeCitation(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  const neutral = cleaned.match(new RegExp(`\\b((?:19|20)\\d{2})\\s+(${COURT_RE_PART})\\s+(\\d{1,6})\\b`, 'i'));
  if (neutral) {
    return `${neutral[1]} ${neutral[2].toUpperCase()} ${neutral[3]}`;
  }
  const canlii = cleaned.match(/\b((?:19|20)\d{2})\s+canlii\s+(\d{1,7})(?:\s*\(([^)]+)\))?/i);
  if (canlii) {
    const courtTag = canlii[3] ? ` (${canlii[3].replace(/\s+/g, ' ').trim().toUpperCase()})` : '';
    return `${canlii[1]} CanLII ${canlii[2]}${courtTag}`;
  }
  const scr = cleaned.match(/(?:\[((?:19|20)\d{2})\]|\b((?:19|20)\d{2}))\s+(\d{1,2})\s+(?:S\.?C\.?R\.?|R\.?C\.?S\.?)\s+(\d{1,5})\b/i);
  if (scr) {
    return `[${scr[1] || scr[2]}] ${scr[3]} SCR ${scr[4]}`;
  }
  // Strip trailing pinpoint clause if present
  return cleaned
    .replace(/,?\s*\b(?:at\s+)?(?:paras?\.?|paragraphs?|pp?\.?)\s*\d+[\d\s,–—-]*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function canliiSearchUrl(query: string): string {
  return `https://www.canlii.org/en/#search/text=${encodeURIComponent(query)}`;
}

function discoveryLinkFor(kind: CitationKind, cite: string): string {
  const q = encodeURIComponent(cite);
  if (kind === 'statute-federal') return `https://laws-lois.justice.gc.ca/eng/search/?q=${q}`;
  if (kind === 'statute-ontario') return `https://www.ontario.ca/laws/search?q=${q}`;
  return `https://www.canlii.org/en/search/?text=${q}`;
}

export function extractCitations(
  text: string,
  opts: { includeProvisions?: boolean } = {},
): ExtractedCitation[] {
  requireLegalText(text);
  const includeProvisions = opts.includeProvisions ?? true;
  const rawMatches: { kind: CitationKind; cite: string; offset: number }[] = [];

  for (const [kind, pattern] of CITATION_PATTERNS) {
    if (!includeProvisions && kind === 'provision') continue;
    const re = new RegExp(pattern.source, pattern.flags);
    for (const m of text.matchAll(re)) {
      if (m.index === undefined) continue;
      rawMatches.push({ kind, cite: m[0].trim(), offset: m.index });
    }
  }

  rawMatches.sort((a, b) => a.offset - b.offset || b.cite.length - a.cite.length);
  const seen = new Set<string>();
  const out: ExtractedCitation[] = [];

  for (const item of rawMatches) {
    const canonical = canonicalizeCitation(item.cite);
    const key = `${item.kind}:${canonical.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const trailingWindow = text.slice(item.offset, Math.min(text.length, item.offset + item.cite.length + 60));
    const pinpoints = item.kind === 'case' ? extractPinpointParagraphs(trailingWindow) : [];
    out.push({
      kind: item.kind,
      cite: item.cite,
      canonical,
      court: item.kind === 'case' ? extractCourtCode(item.cite) : null,
      pinpoints,
      offset: item.offset,
      status: 'UNVERIFIED',
      discoveryLink: discoveryLinkFor(item.kind, canonical),
      ...(item.kind === 'provision' ? { parentAuthority: 'UNRESOLVED — identify the Act, rule, or order' } : {}),
    });
  }

  return out;
}

function normalizeAllowKey(s: string): string {
  return canonicalizeCitation(s).toLowerCase().replace(/\s+/g, ' ').replace(/\s*\.\s*/g, '.').trim();
}

export function guardCitations(text: string, allowList: readonly string[] = []): { text: string; removed: string[] } {
  const allowed = new Set(allowList.map(normalizeAllowKey));
  const matches = extractCitations(text, { includeProvisions: false });
  if (!matches.length) return { text, removed: [] };

  // Re-scan non-overlapping occurrences to replace every unallowed span
  const spans: { start: number; end: number; raw: string; canonical: string }[] = [];
  for (const [kind, pattern] of CITATION_PATTERNS) {
    if (kind === 'provision') continue;
    const re = new RegExp(pattern.source, pattern.flags);
    for (const m of text.matchAll(re)) {
      if (m.index === undefined) continue;
      const raw = m[0].trim();
      spans.push({ start: m.index, end: m.index + m[0].length, raw, canonical: canonicalizeCitation(raw) });
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const nonOverlapping: typeof spans = [];
  let lastEnd = -1;
  for (const sp of spans) {
    if (sp.start >= lastEnd) {
      nonOverlapping.push(sp);
      lastEnd = sp.end;
    }
  }

  let out = '';
  let cursor = 0;
  const removed: string[] = [];
  for (const sp of nonOverlapping) {
    if (allowed.has(normalizeAllowKey(sp.raw)) || allowed.has(normalizeAllowKey(sp.canonical))) continue;
    out += text.slice(cursor, sp.start) + CITATION_REMOVED;
    cursor = sp.end;
    removed.push(sp.raw);
  }
  out += text.slice(cursor);
  return { text: out, removed };
}

export interface CuratedAuthority {
  id: string;
  title: string;
  citation: string;
  jurisdiction: string;
  url: string;
  publisher: string;
  note: string;
}

export const CURATED_AUTHORITIES: readonly CuratedAuthority[] = [
  {
    id: 'on-rcp',
    title: 'Rules of Civil Procedure',
    citation: 'R.R.O. 1990, Reg. 194',
    jurisdiction: 'Ontario',
    url: 'https://www.ontario.ca/laws/regulation/900194',
    publisher: 'Ontario e-Laws',
    note: 'Rules for civil proceedings in the Ontario Superior Court of Justice.',
  },
  {
    id: 'on-flr',
    title: 'Family Law Rules',
    citation: 'O. Reg. 114/99',
    jurisdiction: 'Ontario',
    url: 'https://www.ontario.ca/laws/regulation/990114',
    publisher: 'Ontario e-Laws',
    note: 'Rules for family proceedings in the Ontario SCJ and OCJ (incl. Rule 1.2(1) redaction).',
  },
  {
    id: 'on-oreg-384-24',
    title: 'O. Reg. 384/24 (Authenticity of Authorities)',
    citation: 'O. Reg. 384/24',
    jurisdiction: 'Ontario',
    url: 'https://www.ontario.ca/laws/regulation/r24384',
    publisher: 'Ontario e-Laws',
    note: 'Rule 4.06.1(2.1) authenticity certificate for cited authorities.',
  },
  {
    id: 'on-oreg-275-26',
    title: 'O. Reg. 275/26 (Verbatim Quotation & Authenticity Amendments)',
    citation: 'O. Reg. 275/26',
    jurisdiction: 'Ontario',
    url: 'https://www.ontario.ca/laws/regulation/900194',
    publisher: 'Ontario e-Laws',
    note: 'Rule 4.06.1(2.1)-(2.2) authenticity & verbatim quotation certificate binding lawyers and SRLs.',
  },
  {
    id: 'on-oreg-431-20',
    title: 'Administering Oath or Declaration Remotely',
    citation: 'O. Reg. 431/20',
    jurisdiction: 'Ontario',
    url: 'https://www.ontario.ca/laws/regulation/200431',
    publisher: 'Ontario e-Laws',
    note: 'Remote commissioning requirements under the Commissioners for Taking Affidavits Act.',
  },
  {
    id: 'on-cja',
    title: 'Courts of Justice Act',
    citation: 'R.S.O. 1990, c. C.43',
    jurisdiction: 'Ontario',
    url: 'https://www.ontario.ca/laws/statute/90c43',
    publisher: 'Ontario e-Laws',
    note: 'Jurisdiction and structure of Ontario courts.',
  },
  {
    id: 'on-limitations',
    title: 'Limitations Act, 2002',
    citation: 'S.O. 2002, c. 24, Sched. B',
    jurisdiction: 'Ontario',
    url: 'https://www.ontario.ca/laws/statute/02l24',
    publisher: 'Ontario e-Laws',
    note: 'Statutory limitation periods in Ontario.',
  },
  {
    id: 'ca-fcr',
    title: 'Federal Courts Rules',
    citation: 'SOR/98-106',
    jurisdiction: 'Canada (federal)',
    url: 'https://laws-lois.justice.gc.ca/eng/regulations/SOR-98-106/',
    publisher: 'Justice Laws Canada',
    note: 'Rules governing Federal Court and Federal Court of Appeal.',
  },
  {
    id: 'bc-sccr',
    title: 'Supreme Court Civil Rules (BC)',
    citation: 'B.C. Reg. 168/2009',
    jurisdiction: 'British Columbia',
    url: 'https://www.bclaws.gov.bc.ca/civix/document/id/complete/statreg/168_2009_00',
    publisher: 'BC Laws',
    note: 'Civil rules for the Supreme Court of British Columbia.',
  },
  {
    id: 'ab-roc',
    title: 'Alberta Rules of Court',
    citation: 'Alta Reg 124/2010',
    jurisdiction: 'Alberta',
    url: 'https://www.canlii.org/en/ab/laws/regu/alta-reg-124-2010/latest/alta-reg-124-2010.html',
    publisher: 'King\'s Printer Alberta / CanLII',
    note: 'Rules for the Court of King\'s Bench of Alberta.',
  },
];

export function findCuratedAuthority(query: string): CuratedAuthority | null {
  const q = normalizeAllowKey(query);
  return (
    CURATED_AUTHORITIES.find(
      (a) =>
        a.id === q ||
        normalizeAllowKey(a.citation) === q ||
        a.title.toLowerCase() === query.trim().toLowerCase(),
    ) ?? null
  );
}

// ============================================================================
// 2. Zero-Leak Redaction Risk Scanner (Counts & Offsets ONLY)
// ============================================================================

export interface RedactionLocation {
  start: number;
  end: number;
}

export interface RedactionFinding {
  category: string;
  count: number;
  locations: RedactionLocation[];
}

export interface RedactionScanResult {
  status: 'CANDIDATE_SCAN_ONLY';
  findings: RedactionFinding[];
  totalFindings: number;
  valuesReturned: false;
  limits: string;
}

const REDACTION_PATTERNS: readonly [string, RegExp][] = [
  ['SIN candidate', /\b\d{3}[ -]?\d{3}[ -]?\d{3}\b/g],
  ['US SSN candidate', /\b\d{3}-\d{2}-\d{4}\b/g],
  ['OHIP / Health card candidate', /\b\d{4}[ -]?\d{3}[ -]?\d{3}[ -]?[A-Z]{2}\b/g],
  ['Quebec RAMQ candidate', /\b[A-Z]{4}\s?\d{4}\s?\d{4}\b/g],
  ['Payment-card candidate', /\b(?:\d[ -]?){12,18}\d\b/g],
  ['Financial account candidate', /\b(?:account|acct|transit|routing|iban|chequing|savings)\s*(?:#|no\.?|number)?\s*[:=]?\s*\d[\d -]{4,18}\d\b/gi],
  ['Date of birth candidate', /\b(?:DOB|date of birth|born on)\s*[:=]?\s*(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|[A-Z][a-z]{2,8}\s+\d{1,2},?\s+\d{4})\b/gi],
  ['Email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  ['Phone candidate', /(?<!\d)(?:\+?1[-. ]?)?\(?\d{3}\)?[-. ]?\d{3}[-. ]?\d{4}(?!\d)/g],
  ['Postal code candidate', /\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z][ -]?\d[ABCEGHJ-NPRSTV-Z]\d\b/gi],
  ['Privilege marker', /\b(?:privileged|without prejudice|solicitor[- ]client|litigation privilege|subject to privilege|sous toutes r[ée]serves|secret professionnel)\b/gi],
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Scan text for PII, financial account numbers, privilege markers, and optional protected minor/party names.
 * SECURITY INVARIANT: Returns counts and UTF-16 offset spans ONLY (`valuesReturned: false`) — NEVER echoes raw matched strings.
 */
export function scanRedactionRisks(
  text: string,
  opts: { minorNames?: string[]; redactPartyNames?: string[]; maxLocationsPerCategory?: number } = {},
): RedactionScanResult {
  requireLegalText(text);
  const maxLocs = Math.max(1, Math.min(50, opts.maxLocationsPerCategory ?? 10));
  const findings: RedactionFinding[] = [];

  for (const [category, pattern] of REDACTION_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    let count = 0;
    const locations: RedactionLocation[] = [];
    for (const match of text.matchAll(re)) {
      if (match.index === undefined) continue;
      count++;
      if (locations.length < maxLocs) {
        locations.push({ start: match.index, end: match.index + match[0].length });
      }
    }
    if (count > 0) findings.push({ category, count, locations });
  }

  const scanProtectedNames = (category: string, names: string[] | undefined) => {
    const cleaned = (names ?? []).map((n) => n.trim()).filter((n) => n.length >= 2);
    if (!cleaned.length) return;
    let count = 0;
    const locations: RedactionLocation[] = [];
    for (const name of cleaned) {
      const re = new RegExp(`\\b${escapeRegExp(name)}\\b`, 'gi');
      for (const match of text.matchAll(re)) {
        if (match.index === undefined) continue;
        count++;
        if (locations.length < maxLocs) {
          locations.push({ start: match.index, end: match.index + match[0].length });
        }
      }
    }
    if (count > 0) findings.push({ category, count, locations });
  };

  scanProtectedNames('Protected minor name candidate', opts.minorNames);
  scanProtectedNames('Protected party name candidate', opts.redactPartyNames);

  return {
    status: 'CANDIDATE_SCAN_ONLY',
    findings,
    totalFindings: findings.reduce((sum, f) => sum + f.count, 0),
    valuesReturned: false,
    limits:
      'No source values, prefixes, or suffixes returned. Locations are zero-based UTF-16 offsets (end-exclusive). ' +
      'Regex scanning misses contextual names, images, and non-text layers; verify originals and permanently redacted PDFs manually.',
  };
}

// ============================================================================
// 3. Exact & Normalized Verbatim Quote Checker
// ============================================================================

export function normalizeForQuoteMatch(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u201C\u201D\u00AB\u00BB]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u00A0\u2009\u202F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function quoteMatchesSource(quote: string, sourceText: string): boolean {
  const q = normalizeForQuoteMatch(quote);
  if (q.length < 3) return false;
  return normalizeForQuoteMatch(sourceText).includes(q);
}

export interface QuoteCheckInput {
  sourceText: string;
  quote: string;
  startLine?: number;
  endLine?: number;
  expectedSha256?: string;
}

export interface QuoteCheckResult {
  status: 'EXACT_TEXT_MATCH' | 'NORMALIZED_MATCH' | 'QUOTE_MISMATCH' | 'SOURCE_CHANGED';
  exactMatch: boolean;
  normalizedMatch: boolean;
  sourceSha256: string;
  sourceChanged: boolean;
  startLine?: number;
  endLine?: number;
  limits: string;
}

export function checkVerbatimQuote(input: QuoteCheckInput): QuoteCheckResult {
  requireLegalText(input.sourceText, 'sourceText');
  requireLegalText(input.quote, 'quote');
  if (!input.quote.trim()) {
    throw new Error('quote must not be empty or whitespace-only.');
  }
  if (input.expectedSha256 !== undefined && !isSha256Hex(input.expectedSha256)) {
    throw new Error('expectedSha256 must be a lowercase SHA-256 hex digest.');
  }

  const digest = sha256Hex(input.sourceText);
  const sourceChanged = input.expectedSha256 !== undefined && digest !== input.expectedSha256;

  let sliceText = input.sourceText.replace(/\r\n?/g, '\n');
  if (input.startLine !== undefined || input.endLine !== undefined) {
    const lines = sourceLines(input.sourceText);
    const startLine = input.startLine ?? 1;
    const endLine = input.endLine ?? lines.length;
    if (
      !Number.isSafeInteger(startLine) ||
      !Number.isSafeInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine ||
      endLine > lines.length
    ) {
      throw new Error('The inclusive line range is outside the supplied source.');
    }
    sliceText = lines.slice(startLine - 1, endLine).join('\n');
  }

  const exactMatch = sliceText.includes(input.quote.replace(/\r\n?/g, '\n'));
  const normalizedMatch = exactMatch || quoteMatchesSource(input.quote, sliceText);

  const status: QuoteCheckResult['status'] = sourceChanged
    ? 'SOURCE_CHANGED'
    : exactMatch
      ? 'EXACT_TEXT_MATCH'
      : normalizedMatch
        ? 'NORMALIZED_MATCH'
        : 'QUOTE_MISMATCH';

  return {
    status,
    exactMatch,
    normalizedMatch,
    sourceSha256: digest,
    sourceChanged,
    ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
    ...(input.endLine !== undefined ? { endLine: input.endLine } : {}),
    limits:
      'Text fidelity check only; does not establish legal validity, admissibility, or context. ' +
      'Exact match normalizes line endings only; normalized match collapses typography/whitespace.',
  };
}

export interface ExtractedQuote {
  quote: string;
  normalizedQuote: string;
  startOffset: number;
  endOffset: number;
  nearbyCitations: string[];
  kind: 'inline' | 'blockquote';
}

/**
 * Extract quoted passages (inline double quotes and markdown blockquotes) from a legal draft,
 * capturing canonical citations appearing within ±350 characters for grounded verification.
 */
export function extractQuotedPassages(draftText: string, minLength = 25): ExtractedQuote[] {
  requireLegalText(draftText, 'draftText');
  const results: ExtractedQuote[] = [];
  const seenOffsets = new Set<string>();

  const collectNearby = (start: number, end: number): string[] => {
    const winStart = Math.max(0, start - 350);
    const winEnd = Math.min(draftText.length, end + 350);
    const windowText = draftText.slice(winStart, winEnd);
    const cites = extractCitations(windowText, { includeProvisions: false });
    return [...new Set(cites.map((c) => c.canonical))];
  };

  // 1. Inline straight or curly double-quoted passages
  const inlineRe = /["\u201C]([^"\u201C\u201D\n]{10,4000})["\u201D]/g;
  for (const m of draftText.matchAll(inlineRe)) {
    if (m.index === undefined) continue;
    const raw = m[1].trim();
    const norm = normalizeForQuoteMatch(raw);
    if (norm.length < minLength) continue;
    const key = `${m.index}:${m.index + m[0].length}`;
    if (seenOffsets.has(key)) continue;
    seenOffsets.add(key);
    results.push({
      quote: raw,
      normalizedQuote: norm,
      startOffset: m.index,
      endOffset: m.index + m[0].length,
      nearbyCitations: collectNearby(m.index, m.index + m[0].length),
      kind: 'inline',
    });
  }

  // 2. Markdown blockquotes (> ...)
  const bqRe = /(?:^|\n)((?:>[ \t]?[^\n]*(?:\n|$))+)/g;
  for (const m of draftText.matchAll(bqRe)) {
    if (m.index === undefined) continue;
    const block = m[1];
    const stripped = block
      .split('\n')
      .map((l) => l.replace(/^>[ \t]?/, ''))
      .join('\n')
      .trim();
    const norm = normalizeForQuoteMatch(stripped);
    if (norm.length < minLength) continue;
    const start = m.index;
    const end = m.index + m[0].length;
    results.push({
      quote: stripped,
      normalizedQuote: norm,
      startOffset: start,
      endOffset: end,
      nearbyCitations: collectNearby(start, end),
      kind: 'blockquote',
    });
  }

  return results.sort((a, b) => a.startOffset - b.startOffset);
}

// ============================================================================
// 4. Review Coverage Auditor (Ported from legal-pack/plugin/lib/review.js)
// ============================================================================

export interface ReviewCoverageSource {
  id: string;
  sha256: string;
  reviewedSha256: string | null;
  format: 'text' | 'binary';
  lineCount: number | null;
  reviewedRanges: [number, number][];
}

export interface ReviewCoverageResult {
  status: 'DECLARED_TEXT_COVERAGE_COMPLETE' | 'INCOMPLETE';
  documents: {
    id: string;
    status: string;
    covered: number;
    total: number | null;
    gaps: [number, number][];
  }[];
  limits: string;
}

export function summarizeReviewCoverage(sources: ReviewCoverageSource[]): ReviewCoverageResult {
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > 10000) {
    throw new Error('sources must contain 1 to 10000 explicitly inventoried items.');
  }
  const ids = new Set<string>();
  const documents = sources.map((source) => {
    if (!source || typeof source.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(source.id) || ids.has(source.id)) {
      throw new Error('Every source must have a unique ID (letters, digits, _ or -; max 100).');
    }
    ids.add(source.id);
    if (!isSha256Hex(source.sha256)) throw new Error(`Missing/invalid source hash: ${source.id}`);
    if (source.reviewedSha256 !== null && !isSha256Hex(source.reviewedSha256)) {
      throw new Error(`Invalid reviewed hash: ${source.id}`);
    }
    if (source.format === 'binary') {
      if (source.lineCount !== null || source.reviewedRanges.length) {
        throw new Error(`Binary source cannot have text coverage: ${source.id}`);
      }
      return { id: source.id, status: 'MANUAL_MEDIA_REVIEW_REQUIRED', covered: 0, total: null, gaps: [] as [number, number][] };
    }
    if (source.lineCount === null || !Number.isSafeInteger(source.lineCount) || source.lineCount < 0 || source.lineCount > 100_000_000) {
      throw new Error(`Invalid lineCount: ${source.id}`);
    }
    const lineCount = source.lineCount;
    const ranges = source.reviewedRanges
      .map((r): [number, number] => {
        if (!Array.isArray(r) || r.length !== 2 || !r.every(Number.isSafeInteger) || r[0] < 1 || r[1] < r[0] || r[1] > lineCount) {
          throw new Error(`Out-of-bounds review range: ${source.id}`);
        }
        return [r[0], r[1]];
      })
      .sort((a, b) => a[0] - b[0]);

    const stale = source.reviewedSha256 !== source.sha256;
    const gaps: [number, number][] = [];
    let cursor = 1;
    for (const [start, end] of stale ? [] : ranges) {
      if (start > cursor) gaps.push([cursor, start - 1]);
      cursor = Math.max(cursor, end + 1);
    }
    if (cursor <= lineCount) gaps.push([cursor, lineCount]);
    const covered = lineCount - gaps.reduce((sum, [a, b]) => sum + b - a + 1, 0);
    const status =
      lineCount === 0
        ? 'EMPTY_SOURCE'
        : stale && ranges.length
          ? 'STALE_REVIEW'
          : covered === 0
            ? 'UNREVIEWED'
            : gaps.length
              ? 'PARTIAL'
              : 'DECLARED_TEXT_COVERAGE_COMPLETE';
    return { id: source.id, status, covered, total: lineCount, gaps };
  });

  return {
    status: documents.every((d) => d.status === 'DECLARED_TEXT_COVERAGE_COMPLETE')
      ? 'DECLARED_TEXT_COVERAGE_COMPLETE'
      : 'INCOMPLETE',
    documents,
    limits: 'Checks reviewer-supplied ranges only; does not certify comprehension or complete disclosure.',
  };
}

// ============================================================================
// 5. UPL & Neutral-Wording Guard
// ============================================================================

export const SRL_DISCLAIMER_VERSION = '2026-09-01-v1';

export const SRL_DISCLAIMER_TEXT =
  'Self-Represented Litigant Mode provides general legal information and user-directed document organization only — ' +
  'NOT legal advice or legal representation. Conversations and drafts created with AI tools carry ZERO solicitor-client ' +
  'privilege and may be discoverable in litigation. Always verify limitation periods, check every citation and verbatim ' +
  'quotation personally (Ontario Rule 4.06.1), have affidavits commissioned before an authorized commissioner/notary, ' +
  'and consult Legal Aid, Duty Counsel, or a licensed lawyer.';

export const DEADLINE_DISCLAIMER =
  'Confirm every deadline with the court office, the governing Rules, the court order, or a licensed lawyer.';

export const AI_DRAFT_LABEL = 'UNVERIFIED AI DRAFT — Verify every citation, quotation, date, and fact against primary sources.';

export const SIGNATURE_DISCLAIMER =
  'Visual comparison only. Only a qualified forensic document examiner can give an opinion on whether a signature is genuine.';

export interface WordingViolation {
  term: string;
  index: number;
  reason: string;
}

interface WordingRule {
  re: RegExp;
  reason: string;
  negatable: boolean;
}

const CONCLUSION_RULES: readonly WordingRule[] = [
  { re: /\bforg(?:ed|ery|eries|er|ers|ing)\b/gi, reason: 'Only a qualified examiner can opine on a signature.', negatable: true },
  { re: /\b(?:fake|faked|fakes|counterfeit|fabricated|falsified|doctored)\b/gi, reason: 'Describe objective discrepancies instead of conclusions.', negatable: true },
  { re: /\bfraud(?:ulent|ulently|ster|s)?\b/gi, reason: 'Avoid conclusory fraud allegations without judicial finding.', negatable: true },
  { re: /\b(?:embezzle(?:d|ment)?|launder(?:ed|ing)?|stole|stolen|theft)\b/gi, reason: 'Avoid conclusory criminal allegations.', negatable: true },
  { re: /\b(?:lied|lying|liar|dishonest)\b/gi, reason: 'Describe objective inconsistencies between statements instead.', negatable: true },
  { re: /\bguilt(?:y)?\b/gi, reason: 'Avoid commenting on guilt.', negatable: true },
  { re: /\b(?:proves?|proven|proof)\b/gi, reason: 'Use neutral evidentiary wording instead of proof claims.', negatable: true },
  { re: /\b(?:caught|exposed|suspicious|smoking gun)\b/gi, reason: 'Use neutral, objective wording.', negatable: true },
  { re: /\b\d{1,3}(?:\.\d+)?\s?%\s*(?:match|similar(?:ity)?|likel(?:y|ihood)|probab(?:le|ility)|confiden(?:t|ce)|certain(?:ty)?)\b/gi, reason: 'No fabricated probability or match percentages.', negatable: false },
];

const UPL_RULES: readonly WordingRule[] = [
  { re: /\brobot\s+lawyer\b/gi, reason: 'Banned UPL phrase.', negatable: false },
  { re: /\bAI\s+lawyer\b/gi, reason: 'Implies unauthorized practice of law.', negatable: true },
  { re: /\b(?:my|our)\s+legal\s+advice\s+is\b/gi, reason: 'SRL mode cannot provide legal advice.', negatable: true },
  { re: /\bI\s+advise\s+you\s+(?:to\s+(?:file|sue|settle|plead|reject|accept))\b/gi, reason: 'Frame options as general legal information, not advice.', negatable: true },
  { re: /\bguarantee(?:d|s)?\b/gi, reason: 'No outcome guarantees.', negatable: true },
  { re: /\bwin\s+your\s+case\b/gi, reason: 'No outcome promises.', negatable: true },
  { re: /\breplace\s+your\s+lawyer\b/gi, reason: 'Never position as a lawyer replacement.', negatable: true },
  { re: /\bcourt[-\s](?:ready|approved)\b/gi, reason: 'No court-approved claims; human review is mandatory.', negatable: true },
  { re: /\b100%\s+accurate\b/gi, reason: 'No accuracy guarantees.', negatable: true },
];

const NEGATIONS = /\b(?:not|no|never|cannot|can't|can\s+not|isn't|aren't|doesn't|don't|won't|without|nor|neither|rather\s+than|instead\s+of|whether)\b/i;

function isNegated(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 80), index);
  const words = before.split(/\s+/).filter(Boolean).slice(-7).join(' ');
  return NEGATIONS.test(words);
}

function runWordingRules(text: string, rules: readonly WordingRule[]): WordingViolation[] {
  const out: WordingViolation[] = [];
  for (const rule of rules) {
    const re = new RegExp(rule.re.source, rule.re.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (rule.negatable && isNegated(text, m.index)) continue;
      out.push({ term: m[0], index: m.index, reason: rule.reason });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

export function findWordingViolations(text: string): WordingViolation[] {
  return runWordingRules(text, CONCLUSION_RULES);
}

export function findUplViolations(text: string): WordingViolation[] {
  return runWordingRules(text, UPL_RULES);
}

export function isNeutralWording(text: string, opts: { includeUpl?: boolean } = {}): boolean {
  if (findWordingViolations(text).length > 0) return false;
  if (opts.includeUpl && findUplViolations(text).length > 0) return false;
  return true;
}

const NEUTRAL_PLACEHOLDER = '[wording removed: describe objective facts, not a legal conclusion or advice]';

export function neutralizeWording(
  text: string,
  opts: { includeUpl?: boolean } = {},
): { text: string; changed: boolean; violations: WordingViolation[] } {
  const violations = [
    ...findWordingViolations(text),
    ...(opts.includeUpl ? findUplViolations(text) : []),
  ].sort((a, b) => a.index - b.index);
  if (!violations.length) return { text, changed: false, violations: [] };
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.map((s) => (isNeutralWording(s, opts) ? s : NEUTRAL_PLACEHOLDER));
  const collapsed = kept.filter((s, i) => !(s === NEUTRAL_PLACEHOLDER && kept[i - 1] === NEUTRAL_PLACEHOLDER));
  return { text: collapsed.join(' '), changed: true, violations };
}

// ============================================================================
// 6. Calendar Arithmetic & Anonymized RFC 5545 `.ics` Exporter
// ============================================================================

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
export const REMINDER_DAYS = [14, 7, 2, 1] as const;

export function parseIsoDate(value: string): Date {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error('Use an actual YYYY-MM-DD date.');
  }
  const year = Number(value.slice(0, 4));
  const date = new Date(`${value}T00:00:00.000Z`);
  if (year < 1600 || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error('Date must exist and fall between 1600-01-01 and 9999-12-31.');
  }
  return date;
}

export function calculateCalendarDate(input: {
  startDate: string;
  days: number;
  direction?: 'after' | 'before';
  rollWeekend?: 'none' | 'forward' | 'backward';
  excludedDates?: string[];
}) {
  const start = parseIsoDate(input.startDate);
  const direction = input.direction ?? 'after';
  const policy = input.rollWeekend ?? 'none';
  if (!Number.isSafeInteger(input.days) || input.days < 0 || input.days > 366000) {
    throw new Error('days must be an integer from 0 to 366000.');
  }
  const exclusions = new Set((input.excludedDates ?? []).slice(0, 1000).map((d) => parseIsoDate(d).toISOString().slice(0, 10)));
  if (exclusions.size && policy === 'none') {
    throw new Error('Select an explicit rollWeekend direction when supplying excludedDates.');
  }
  const result = new Date(start);
  result.setUTCDate(result.getUTCDate() + (direction === 'after' ? input.days : -input.days));
  const iso = () => result.toISOString().slice(0, 10);
  const unadjustedDate = iso();
  const unadjustedWeekday = WEEKDAYS[result.getUTCDay()];
  let adjustmentDays = 0;
  if (policy !== 'none') {
    while ([0, 6].includes(result.getUTCDay()) || exclusions.has(iso())) {
      result.setUTCDate(result.getUTCDate() + (policy === 'forward' ? 1 : -1));
      adjustmentDays++;
    }
  }
  return {
    status: 'ARITHMETIC_ONLY' as const,
    startDate: input.startDate,
    days: input.days,
    direction,
    unadjustedDate,
    unadjustedWeekday,
    resultDate: iso(),
    weekday: WEEKDAYS[result.getUTCDay()],
    rollWeekend: policy,
    adjustmentDays,
    excludedDates: [...exclusions],
    ruleVerified: false,
    limits: DEADLINE_DISCLAIMER,
  };
}

export function daysBetween(todayIso: string, targetIso: string): number {
  const a = Date.UTC(+todayIso.slice(0, 4), +todayIso.slice(5, 7) - 1, +todayIso.slice(8, 10));
  const b = Date.UTC(+targetIso.slice(0, 4), +targetIso.slice(5, 7) - 1, +targetIso.slice(8, 10));
  return Math.round((b - a) / 86_400_000);
}

export type DeadlineUrgency = 'done' | 'overdue' | 'today' | 'within_2' | 'within_7' | 'within_14' | 'later';

export function deadlineUrgency(dueIso: string, done: boolean, todayIso: string): DeadlineUrgency {
  if (done) return 'done';
  const n = daysBetween(todayIso, dueIso);
  if (n < 0) return 'overdue';
  if (n === 0) return 'today';
  if (n <= 2) return 'within_2';
  if (n <= 7) return 'within_7';
  if (n <= 14) return 'within_14';
  return 'later';
}

function icsEscape(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

function formatIcsStamp(tsMs: number): string {
  return new Date(tsMs).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Privacy-preserving RFC 5545 `.ics` export for court deadlines.
 * Uses ONLY opaque `matterCode` + rule/action label — strips party names and freeform confidential notes
 * so calendar sync never leaks client identities to third-party calendar providers.
 */
export function exportAnonymizedDeadlinesIcs(opts: {
  matterCode: string;
  deadlines: { id: string; title: string; ruleRef?: string; dueAt: number; status?: string }[];
  redactNames?: string[];
  stampMs?: number;
  productName?: string;
}): string {
  const code = opts.matterCode.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40) || 'MATTER';
  const stamp = formatIcsStamp(opts.stampMs ?? Date.now());
  const prod = opts.productName ?? 'LegalWorkbench';
  const namesToScrub = (opts.redactNames ?? []).map((n) => n.trim()).filter((n) => n.length >= 2);

  const scrubSummary = (raw: string): string => {
    let cleaned = raw.trim();
    for (const name of namesToScrub) {
      cleaned = cleaned.replace(new RegExp(`\\b${escapeRegExp(name)}\\b`, 'gi'), '[REDACTED]');
    }
    // Strip email/SIN/phone if accidentally included in title
    cleaned = cleaned
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED]')
      .replace(/\b\d{3}[ -]?\d{3}[ -]?\d{3}\b/g, '[REDACTED]');
    return cleaned.slice(0, 120);
  };

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:-//${icsEscape(prod)}//Deadlines//EN`,
    'CALSCALE:GREGORIAN',
  ];

  for (const d of opts.deadlines) {
    if (d.status === 'done' || d.status === 'completed' || d.status === 'cancelled') continue;
    const dateIso = new Date(d.dueAt).toISOString().slice(0, 10);
    const day = dateIso.replace(/-/g, '');
    const rulePart = d.ruleRef?.trim() ? ` (${d.ruleRef.trim().slice(0, 40)})` : '';
    const summary = `[${code}] ${scrubSummary(d.title)}${rulePart}`;
    const safeUid = d.id.replace(/[^A-Za-z0-9._-]/g, '_');

    lines.push(
      'BEGIN:VEVENT',
      `UID:${safeUid}@legal-deadlines.local`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${day}`,
      `SUMMARY:${icsEscape(summary)}`,
      `DESCRIPTION:${icsEscape(`Matter Code: ${code}. ${DEADLINE_DISCLAIMER}`)}`,
    );
    for (const n of REMINDER_DAYS) {
      lines.push(
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        `DESCRIPTION:${icsEscape(summary)}`,
        `TRIGGER:-P${n}D`,
        'END:VALARM',
      );
    }
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}
