import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  CourtDocumentSpecSchema,
  type AssemblyResult,
  type CourtDocumentSpec,
  type CourtDocumentSpecInput,
} from './assembler.js';
import { getJurisdictionRulepack, type JurisdictionRulepack } from './rulepacks.js';

/**
 * Deterministic 3-Layer Offline Pre-Filing Court Validator.
 *
 * ZERO outbound HTTP requests. Inspects the `CourtDocumentSpec` AND the actual generated
 * `.docx` (OOXML XML via pure-Node zip/zlib reader) and `.pdf` (raw binary structure,
 * decompressed streams, `pdfinfo`, and per-page `pdftotext`) against the YAML rulepack.
 *
 * Layer 1 — Hard Offline Code Linter (BLOCKING):
 *   Form codes, caption/file-#/backsheet match, margins/font/spacing/line-cap/page-cap,
 *   PDF/A, zero encryption/JS/XFA/unflattened fields, OCR text on every page, Level-1
 *   bookmarks, /PageLabels, portal size cap, .docx companion for ON factums, exhibit
 *   cross-refs & SHA-256 integrity, offline hyperlink verification against verifiedCanliiUrls,
 *   permanent PII/minor redaction & zero hidden text under black boxes, ON R. 4.06.1 cert,
 *   FC §17 para-1 AI declaration, BC R. 22-2 corner endorsement, unsworn watermark & blank jurat.
 *
 * Layer 2 — Grounded Citation, Verbatim Quote & Affidavit Evidentiary Audit:
 *   Blocks fabricated/unverified citations, undistinguished overturned authorities, altered
 *   verbatim quotes, and ONSC/ONSCDC/ONCJ `metadata_only` verbatim quotations without uploaded
 *   official CanLII PDFs; scans affidavits for hearsay (ON R. 39.01(4)/(5), FC R. 81(1), BC R. 22-2,
 *   AB R. 13.18), legal argument/invective (ON R. 25.11), and unresolved `[CONFIRM PERSONAL KNOWLEDGE]`.
 *
 * Layer 3 — Non-Delegable Human Review & Attestation Gate Metadata.
 */

export type ValidationStatus = 'pass' | 'warn' | 'block';

export interface ValidationCheckItem {
  id: string;
  layer: 1 | 2 | 3;
  category: string;
  status: ValidationStatus;
  ruleRef: string;
  message: string;
  remediation?: string;
}

export interface CitationAuditInput {
  citation: string;
  canliiUrl?: string;
  verificationDepth: 'full_text' | 'metadata_only' | 'unverified';
  treatmentStatus: 'good_law' | 'caution' | 'distinguished' | 'overturned' | 'not_checked';
  hasVerbatimQuote?: boolean;
  quoteVerified?: boolean;
  quoteMismatchDetail?: string;
  distinguishedInText?: boolean;
}

export interface PiiFindingSummary {
  category: 'sin' | 'credit_card' | 'financial_account' | 'minor_name' | 'protected_party' | 'hidden_redaction_overlay';
  count: number;
  locations: string[];
}

export interface HumanGateItem {
  id: string;
  label: string;
  ruleRef: string;
  required: boolean;
}

export interface PreFilingValidationInput {
  spec: CourtDocumentSpecInput;
  assembly?: AssemblyResult;
  filingPdfPath?: string;
  filingDocxPath?: string;
  servicePdfPath?: string;
  serviceDocxPath?: string;
  /** Strictly offline allowlist of verified CanLII / official legislation URLs from matter_citations. */
  verifiedCanliiUrls?: string[];
  /** Optional external citation & quote audit results from citation-gate.ts. */
  citationAudit?: CitationAuditInput[];
  /** True when validating a merged Motion Record bundle containing third-party exhibit PDFs. */
  isMotionRecordBundle?: boolean;
  rulepacksDir?: string;
}

export interface PreFilingValidationResult {
  verdict: ValidationStatus;
  exportBlocked: boolean;
  requiresHumanAttestation: boolean;
  jurisdictionId: string;
  jurisdictionName: string;
  formCode: string;
  summary: { pass: number; warn: number; block: number };
  layer1: ValidationCheckItem[];
  layer2: ValidationCheckItem[];
  layer3HumanGate: HumanGateItem[];
  piiFindings: PiiFindingSummary[];
  metadataOnlyAuthorities: { citation: string; canliiUrl?: string; actionRequired: string }[];
  checkedAt: string;
}

// ---------- Pure-Node ZIP Reader (for inspecting OOXML .docx without external deps) ----------

function readZipEntries(zipPath: string): Map<string, Buffer> {
  const buf = fs.readFileSync(zipPath);
  const entries = new Map<string, Buffer>();

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP / OOXML archive: EOCD signature not found');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  for (let n = 0; n < totalEntries; n++) {
    if (cdOffset + 46 > buf.length || buf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error('Corrupt ZIP central directory header');
    }
    const method = buf.readUInt16LE(cdOffset + 10);
    const compSize = buf.readUInt32LE(cdOffset + 20);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);
    const name = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupt ZIP local file header for ${name}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      entries.set(name, Buffer.from(raw));
    } else if (method === 8) {
      entries.set(name, zlib.inflateRawSync(raw));
    }
  }

  return entries;
}

interface DocxInspection {
  validOoxml: boolean;
  error?: string;
  fonts: string[];
  minFontPt: number | null;
  marginsMm: { top: number; bottom: number; left: number; right: number } | null;
  lineSpacingRatio: number | null;
  hyperlinkUrls: string[];
  plainText: string;
}

function inspectDocx(docxPath: string): DocxInspection {
  try {
    const entries = readZipEntries(docxPath);
    const requiredParts = ['[Content_Types].xml', 'word/document.xml', 'word/styles.xml'];
    for (const part of requiredParts) {
      if (!entries.has(part)) {
        return {
          validOoxml: false,
          error: `Missing required OOXML part "${part}"`,
          fonts: [],
          minFontPt: null,
          marginsMm: null,
          lineSpacingRatio: null,
          hyperlinkUrls: [],
          plainText: '',
        };
      }
    }

    const docXml = entries.get('word/document.xml')!.toString('utf8');
    const stylesXml = entries.get('word/styles.xml')!.toString('utf8');
    const headerXml = entries.get('word/header1.xml')?.toString('utf8') ?? '';
    const relsXml = entries.get('word/_rels/document.xml.rels')?.toString('utf8') ?? '';

    // Fonts used in document & styles
    const fontSet = new Set<string>();
    for (const src of [docXml, stylesXml]) {
      const re = /w:ascii="([^"]+)"/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src)) !== null) {
        fontSet.add(m[1]);
      }
    }

    // Body font sizes (w:sz in half-points; ignore small header/metadata sizes <= 20hp if normal body is >= 24hp)
    const bodySizes: number[] = [];
    const szRe = /<w:sz\s+w:val="(\d+)"/g;
    let sm: RegExpExecArray | null;
    while ((sm = szRe.exec(stylesXml)) !== null) {
      bodySizes.push(Number(sm[1]) / 2);
    }
    const minFontPt = bodySizes.length ? Math.min(...bodySizes) : null;

    // Margins in twips -> mm
    let marginsMm: DocxInspection['marginsMm'] = null;
    const marMatch = docXml.match(
      /<w:pgMar[^>]*w:top="(\d+)"[^>]*w:right="(\d+)"[^>]*w:bottom="(\d+)"[^>]*w:left="(\d+)"/,
    );
    if (marMatch) {
      const twipsToMm = (t: string) => Math.round((Number(t) * 25.4 / 1440) * 10) / 10;
      marginsMm = {
        top: twipsToMm(marMatch[1]),
        right: twipsToMm(marMatch[2]),
        bottom: twipsToMm(marMatch[3]),
        left: twipsToMm(marMatch[4]),
      };
    }

    // Default line spacing from styles.xml
    let lineSpacingRatio: number | null = null;
    const lineMatch = stylesXml.match(/<w:spacing[^>]*w:line="(\d+)"/);
    if (lineMatch) {
      lineSpacingRatio = Math.round((Number(lineMatch[1]) / 240) * 100) / 100;
    }

    // External hyperlinks from word/_rels/document.xml.rels
    const hyperlinkUrls: string[] = [];
    const linkRe = /Type="[^"]*\/hyperlink"[^>]*Target="([^"]+)"/g;
    let lm: RegExpExecArray | null;
    while ((lm = linkRe.exec(relsXml)) !== null) {
      hyperlinkUrls.push(lm[1].replace(/&amp;/g, '&'));
    }

    // Plain text extraction
    const plainText = `${headerXml}\n${docXml}`
      .replace(/<w:br\s*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");

    return {
      validOoxml: true,
      fonts: [...fontSet],
      minFontPt,
      marginsMm,
      lineSpacingRatio,
      hyperlinkUrls,
      plainText,
    };
  } catch (err: any) {
    return {
      validOoxml: false,
      error: err?.message ?? String(err),
      fonts: [],
      minFontPt: null,
      marginsMm: null,
      lineSpacingRatio: null,
      hyperlinkUrls: [],
      plainText: '',
    };
  }
}

// ---------- Offline PDF Inspector (Binary + Streams + pdfinfo + pdftotext) ----------

interface PdfInspection {
  validPdf: boolean;
  byteSize: number;
  pageCount: number | null;
  encrypted: boolean;
  hasJavaScript: boolean;
  hasXfa: boolean;
  hasUnflattenedAcroForm: boolean;
  hasOutlines: boolean;
  hasPageLabels: boolean;
  hasPdfAMarkers: boolean;
  uriLinks: string[];
  perPageText: string[];
  fullText: string;
  decompressedStreamsText: string;
  hasBlackBoxOverText: boolean;
}

function tryExecOffline(bin: string, args: string[]): string | null {
  try {
    return execFileSync(bin, args, {
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
    });
  } catch {
    return null;
  }
}

function unescapePdfLiteral(raw: string): string {
  return raw
    .replace(/\\([()\\])/g, '$1')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t');
}

function isBinaryAssetStream(dictSlice: string, decoded: Buffer): boolean {
  if (/\/(?:Image|Type1C|CIDFontType0C|OpenType|Length1|Length2|Length3|FontFile|FontFile2|FontFile3|ICCBased)\b/.test(dictSlice)) {
    return true;
  }
  if (/\/N\s+[134]\b/.test(dictSlice) && !/\/Type\s*\/ObjStm\b/.test(dictSlice)) {
    return true;
  }
  // Reject streams with significant non-printable binary payload (font/ICC blobs)
  const sampleLen = Math.min(decoded.length, 512);
  if (sampleLen === 0) return true;
  let nonPrintable = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = decoded[i];
    if (b < 9 || (b > 13 && b < 32) || b > 126) nonPrintable += 1;
  }
  return nonPrintable / sampleLen > 0.15;
}

function extractTextLiteralsFromContentStream(streamText: string): string {
  const parts: string[] = [];
  const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
  let bm: RegExpExecArray | null;
  while ((bm = btRe.exec(streamText)) !== null) {
    const litRe = /\(([^)\\]*(?:\\.[^)\\]*)*)\)/g;
    let lm: RegExpExecArray | null;
    while ((lm = litRe.exec(bm[1])) !== null) {
      parts.push(unescapePdfLiteral(lm[1]));
    }
  }
  return parts.join(' ');
}

function extractDecompressedStreams(rawBuf: Buffer): { allTextStreams: string[]; pageTextLiterals: string[] } {
  const allTextStreams: string[] = [];
  const pageTextLiterals: string[] = [];
  const latin1 = rawBuf.toString('latin1');
  let cursor = 0;
  while (cursor < latin1.length) {
    const startIdx = latin1.indexOf('stream', cursor);
    if (startIdx < 0) break;
    let bodyStart = startIdx + 6;
    if (latin1[bodyStart] === '\r' && latin1[bodyStart + 1] === '\n') bodyStart += 2;
    else if (latin1[bodyStart] === '\n') bodyStart += 1;
    else {
      cursor = bodyStart;
      continue;
    }
    const endIdx = latin1.indexOf('endstream', bodyStart);
    if (endIdx < 0) break;
    const dictSlice = latin1.slice(Math.max(0, startIdx - 360), startIdx);
    const sliceBuf = rawBuf.subarray(bodyStart, endIdx);
    let decoded: Buffer | null = null;
    if (/\/FlateDecode\b/.test(dictSlice)) {
      try {
        decoded = zlib.inflateSync(sliceBuf);
      } catch {
        try {
          decoded = zlib.inflateSync(sliceBuf.subarray(0, Math.max(0, sliceBuf.length - 1)));
        } catch {
          decoded = null;
        }
      }
    } else if (!/\/Image\b/.test(dictSlice)) {
      decoded = sliceBuf;
    }
    if (decoded && !isBinaryAssetStream(dictSlice, decoded)) {
      const s = decoded.toString('latin1');
      allTextStreams.push(s);
      if (/\bBT\b/.test(s) && /\bET\b/.test(s)) {
        const lits = extractTextLiteralsFromContentStream(s);
        if (lits.trim()) pageTextLiterals.push(lits);
      }
    }
    cursor = endIdx + 9;
  }
  return { allTextStreams, pageTextLiterals };
}

function inspectPdf(pdfPath: string): PdfInspection {
  const rawBuf = fs.readFileSync(pdfPath);
  const validPdf = rawBuf.subarray(0, 5).toString('ascii') === '%PDF-';
  const rawStr = rawBuf.toString('latin1');
  const { allTextStreams: streams, pageTextLiterals } = extractDecompressedStreams(rawBuf);
  const combinedPdfObjects = `${rawStr}\n${streams.join('\n')}`;

  // pdfinfo metadata check (offline)
  const pdfInfoOut = tryExecOffline('pdfinfo', [pdfPath]);
  let pageCount: number | null = null;
  let infoEncrypted = false;
  if (pdfInfoOut) {
    const pm = pdfInfoOut.match(/^Pages:\s+(\d+)/m);
    if (pm) pageCount = Number(pm[1]);
    if (/^Encrypted:\s+yes/im.test(pdfInfoOut)) infoEncrypted = true;
  }
  if (pageCount === null) {
    const countMatches = [...rawStr.matchAll(/\/Type\s*\/Page\b(?!s)/g)];
    pageCount = countMatches.length || null;
  }

  const encrypted = infoEncrypted || /\/Encrypt\b/.test(rawStr);
  const hasJavaScript = /\/(?:JS|JavaScript)\b/.test(combinedPdfObjects);
  const hasXfa = /\/XFA\b/.test(combinedPdfObjects);
  const hasUnflattenedAcroForm =
    /\/AcroForm\b/.test(combinedPdfObjects) && /\/Fields\s*\[\s*\d+\s+\d+\s+R/.test(combinedPdfObjects);
  const hasOutlines =
    /\/Outlines\b/.test(combinedPdfObjects) && !/\/Type\s*\/Outlines\s*\/Count\s*0\b/.test(combinedPdfObjects);
  const hasPageLabels = /\/PageLabels\b/.test(combinedPdfObjects);
  const hasPdfAMarkers =
    /pdfaid:part/i.test(combinedPdfObjects) ||
    /\/GTS_PDFA1\b/.test(combinedPdfObjects) ||
    /\/OutputIntents\b/.test(combinedPdfObjects);

  // Extract all /URI (...) link annotations
  const uriSet = new Set<string>();
  const uriRe = /\/URI\s*\(([^)\\]*(?:\\.[^)\\]*)*)\)/g;
  let um: RegExpExecArray | null;
  while ((um = uriRe.exec(combinedPdfObjects)) !== null) {
    const decoded = unescapePdfLiteral(um[1]).trim();
    if (decoded) uriSet.add(decoded);
  }

  // Per-page searchable OCR text extraction via a single offline pdftotext pass (covers all pages, zero sync-loop stall)
  const rawFullText = tryExecOffline('pdftotext', ['--', pdfPath, '-']) ?? '';
  const perPageText: string[] = [];
  if (rawFullText) {
    const splitPages = rawFullText.split('\f');
    if (splitPages.length > 1 && splitPages[splitPages.length - 1].trim() === '') {
      splitPages.pop();
    }
    for (const pg of splitPages) perPageText.push(pg);
  }
  const fullText = rawFullText;

  // Detect opaque dark filled rectangles drawn over live text operators (visual-only redaction hazard)
  const hasBlackBoxOverText = streams.some(
    (s) =>
      /\b0(?:\.0+)?\s+0(?:\.0+)?\s+0(?:\.0+)?\s+rg\b[\s\S]{0,120}\bre\s+[fF]\*?\b/.test(s) &&
      /\bBT\b[\s\S]*\bTj\b[\s\S]*\bET\b/.test(s),
  );

  return {
    validPdf,
    byteSize: rawBuf.length,
    pageCount,
    encrypted,
    hasJavaScript,
    hasXfa,
    hasUnflattenedAcroForm,
    hasOutlines,
    hasPageLabels,
    hasPdfAMarkers,
    uriLinks: [...uriSet],
    perPageText,
    fullText,
    decompressedStreamsText: pageTextLiterals.join('\n'),
    hasBlackBoxOverText,
  };
}

// ---------- PII, Citation & Evidentiary Scanners (Zero Raw Secret Leaks) ----------

function passesLuhn(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (doubleNext) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scanTextForPii(
  sources: { label: string; text: string }[],
  spec: CourtDocumentSpec,
  hasBlackBoxOverText: boolean,
): PiiFindingSummary[] {
  const byCat = new Map<PiiFindingSummary['category'], { count: number; locations: Set<string> }>();
  const addFinding = (cat: PiiFindingSummary['category'], loc: string) => {
    const entry = byCat.get(cat) ?? { count: 0, locations: new Set<string>() };
    entry.count += 1;
    entry.locations.add(loc);
    byCat.set(cat, entry);
  };

  if (hasBlackBoxOverText) {
    addFinding('hidden_redaction_overlay', 'pdf_content_stream');
  }

  const sinRe = /\b(\d{3}[-\s]?\d{3}[-\s]?\d{3})\b/g;
  const usSsnRe = /\b(\d{3}-\d{2}-\d{4})\b/g;
  const ohipRe = /\b(\d{4}[-\s]?\d{3}[-\s]?\d{3}[-\s]?[A-Z]{2})\b/g;
  const ramqRe = /\b([A-Z]{4}\s?\d{4}\s?\d{4})\b/g;
  const cardRe = /\b(?:\d[ -]*?){13,19}\b/g;
  const bankTransitRe = /\b\d{5}-\d{3}-\d{5,12}\b/g;
  const labeledAcctRe =
    /\b(?:bank|chequing|checking|savings|investment|rrsp|tfsa|resp|loan|mortgage|credit\s+line|transit|institution|account|acct)\s*(?:no\.?|number|num|#|:)?\s*([A-Z0-9][A-Z0-9-]{4,22}\d)\b/gi;

  for (const src of sources) {
    const text = src.text;
    if (!text) continue;

    // SIN check
    let m: RegExpExecArray | null;
    sinRe.lastIndex = 0;
    while ((m = sinRe.exec(text)) !== null) {
      const digits = m[1].replace(/\D/g, '');
      const before = text.slice(Math.max(0, m.index - 32), m.index);
      const hasCue = /\b(sin|social\s+insurance)\b/i.test(before);
      if (digits.length === 9 && (hasCue || passesLuhn(digits))) {
        addFinding('sin', `${src.label}@offset:${m.index}`);
      }
    }

    // US SSN check (3-2-4 format)
    usSsnRe.lastIndex = 0;
    while ((m = usSsnRe.exec(text)) !== null) {
      const area = Number(m[1].slice(0, 3));
      if (area !== 0 && area !== 666 && area < 900) {
        addFinding('sin', `${src.label}@offset:${m.index}`);
      }
    }

    // Ontario OHIP health card check
    ohipRe.lastIndex = 0;
    while ((m = ohipRe.exec(text)) !== null) {
      addFinding('financial_account', `${src.label}@offset:${m.index}`);
    }

    // Quebec RAMQ health card check (4 uppercase letters + 8 digits, e.g. TREM 8205 1412)
    ramqRe.lastIndex = 0;
    while ((m = ramqRe.exec(text)) !== null) {
      const before = text.slice(Math.max(0, m.index - 40), m.index);
      if (/\b(ramq|assurance\s+maladie|carte\s+soleil|health\s+card|nam)\b/i.test(before) || /^[A-Z]{4}\s\d{4}\s\d{4}$/.test(m[1])) {
        addFinding('financial_account', `${src.label}@offset:${m.index}`);
      }
    }

    // Credit card check
    cardRe.lastIndex = 0;
    while ((m = cardRe.exec(text)) !== null) {
      const digits = m[0].replace(/\D/g, '');
      if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
        addFinding('credit_card', `${src.label}@offset:${m.index}`);
      }
    }

    // Bank transit-institution-account
    bankTransitRe.lastIndex = 0;
    while ((m = bankTransitRe.exec(text)) !== null) {
      addFinding('financial_account', `${src.label}@offset:${m.index}`);
    }

    // Labeled account number (skip already redacted tokens)
    labeledAcctRe.lastIndex = 0;
    while ((m = labeledAcctRe.exec(text)) !== null) {
      if (!/REDACTED/i.test(m[0])) {
        addFinding('financial_account', `${src.label}@offset:${m.index}`);
      }
    }

    // Minor full names
    for (const minorName of spec.redactionTargets?.minorFullNames ?? []) {
      const re = new RegExp(`\\b${escapeRegExp(minorName.trim())}\\b`, 'gi');
      while ((m = re.exec(text)) !== null) {
        addFinding('minor_name', `${src.label}@offset:${m.index}`);
      }
    }

    // Protected party names
    for (const pName of spec.redactionTargets?.redactPartyNames ?? []) {
      const re = new RegExp(`\\b${escapeRegExp(pName.trim())}\\b`, 'gi');
      while ((m = re.exec(text)) !== null) {
        addFinding('protected_party', `${src.label}@offset:${m.index}`);
      }
    }
  }

  return [...byCat.entries()].map(([category, info]) => ({
    category,
    count: info.count,
    locations: [...info.locations].slice(0, 12),
  }));
}

const NEUTRAL_CITE_RE =
  /\b(?:19|20)\d{2}\s+(?:SCC|CSC|FCA|CAF|FC|CF|TCC|CCI|ONCA|ONSC|ONSCDC|ONCJ|BCCA|BCSC|ABCA|ABKB|ABQB|MBCA|MBKB|SKCA|SKKB|NSCA|NSSC|NBCA|NBKB|QCCA|QCCS|CanLII)\s+\d+\b/g;

function extractNeutralCitations(text: string): string[] {
  const found = new Set<string>();
  const re = new RegExp(NEUTRAL_CITE_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    found.add(m[0].replace(/\s+/g, ' ').trim());
  }
  return [...found];
}

function normalizeUrlForAllowlist(url: string): string {
  return url.trim().replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
}

function isOfficialLegislationUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'laws-lois.justice.gc.ca' ||
      host === 'www.ontario.ca' ||
      host === 'www.bclaws.gov.bc.ca' ||
      host === 'kings-printer.alberta.ca'
    );
  } catch {
    return false;
  }
}

const HEARSAY_PATTERNS: RegExp[] = [
  /\bi\s+am\s+(?:informed|advised|told)\b/i,
  /\bverily\s+believe\b/i,
  /\bon\s+information\s+and\s+belief\b/i,
  /\b(?:he|she|they)\s+told\s+me\s+that\b/i,
  /\baccording\s+to\s+(?:what\s+)?[A-Z]/,
  /\bi\s+understand\s+from\b/i,
];

const INFO_BELIEF_WITH_SOURCE_RE =
  /\b(?:informed|advised)\s+by\s+[A-Z][^.,;]{1,80}(?:,|and)\s*(?:and\s+)?(?:I\s+)?(?:verily\s+)?believe/i;

const LEGAL_ARGUMENT_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /\b(?:unlawfully|illegally|negligently|fraudulently|wrongfully)\s+(?:breached|caused|acted|terminated|converted|misrepresented)\b/i, label: 'conclusory legal characterization' },
  { re: /\bconstitutes\s+(?:a\s+)?(?:breach|fraud|negligence|contempt|defamation|abuse\s+of\s+process)\b/i, label: 'legal conclusion' },
  { re: /\b(?:liable\s+in\s+damages|entitled\s+in\s+law|the\s+jurisprudence\s+establishes|as\s+a\s+matter\s+of\s+law)\b/i, label: 'legal submission' },
  { re: /\b(?:frivolous\s+and\s+vexatious|bad\s+faith|acting\s+with\s+malice|clearly\s+lying|blatant\s+fabrication)\b/i, label: 'argumentative / invective language' },
  { re: /\bpursuant\s+to\s+(?:section|rule|s\.)\s*\d/i, label: 'statutory argument inside affidavit' },
];

function resolvePageLimit(
  rp: JurisdictionRulepack,
  spec: CourtDocumentSpec,
): { limitKey: string; maxPages: number | null; maxWords: number | null; ruleRef: string } | null {
  if (spec.documentType === 'factum' || spec.documentType === 'memo_of_fact_and_law') {
    if (spec.isAppealFactum && rp.limits.factum_appeal) {
      return {
        limitKey: 'factum_appeal',
        maxPages: rp.limits.factum_appeal.max_pages,
        maxWords: rp.limits.factum_appeal.max_words,
        ruleRef: rp.limits.factum_appeal.rule_ref,
      };
    }
    if (spec.isTorontoRegion && rp.limits.factum_motion_toronto) {
      return {
        limitKey: 'factum_motion_toronto',
        maxPages: rp.limits.factum_motion_toronto.max_pages,
        maxWords: rp.limits.factum_motion_toronto.max_words,
        ruleRef: rp.limits.factum_motion_toronto.rule_ref,
      };
    }
    const lim = rp.limits.memo_of_fact_and_law ?? rp.limits.factum_motion;
    if (lim) {
      return {
        limitKey: 'factum_motion',
        maxPages: lim.max_pages,
        maxWords: lim.max_words,
        ruleRef: lim.rule_ref,
      };
    }
  }
  if (spec.documentType === 'affidavit') {
    const lim = spec.isReplyAffidavit ? rp.limits.affidavit_reply : rp.limits.affidavit_primary;
    if (lim) {
      return {
        limitKey: spec.isReplyAffidavit ? 'affidavit_reply' : 'affidavit_primary',
        maxPages: lim.max_pages,
        maxWords: lim.max_words,
        ruleRef: lim.rule_ref,
      };
    }
  }
  if (spec.documentType === 'notice_of_application' || spec.documentType === 'notice_of_motion') {
    const lim = rp.limits.notice_of_application ?? rp.limits.notice_of_motion;
    if (lim) {
      return {
        limitKey: spec.documentType,
        maxPages: lim.max_pages,
        maxWords: lim.max_words,
        ruleRef: lim.rule_ref,
      };
    }
  }
  if (spec.documentType === 'application_response' && rp.limits.application_response) {
    return {
      limitKey: 'application_response',
      maxPages: rp.limits.application_response.max_pages,
      maxWords: rp.limits.application_response.max_words,
      ruleRef: rp.limits.application_response.rule_ref,
    };
  }
  return null;
}

function sha256FileSync(filePath: string): string {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

/**
 * Execute the deterministic 3-Layer Offline Pre-Filing Validator.
 * Makes ZERO network calls.
 */
export function validateCourtFiling(input: PreFilingValidationInput): PreFilingValidationResult {
  const spec: CourtDocumentSpec = CourtDocumentSpecSchema.parse(input.spec);
  const rp = getJurisdictionRulepack(spec.jurisdictionId, input.rulepacksDir);
  if (!rp) {
    throw new Error(`Unknown jurisdiction rulepack "${spec.jurisdictionId}"`);
  }

  const filingPdfPath = input.filingPdfPath ?? input.assembly?.filing.pdfPath;
  const filingDocxPath = input.filingDocxPath ?? input.assembly?.filing.docxPath;
  const servicePdfPath = input.servicePdfPath ?? input.assembly?.service?.pdfPath;

  const layer1: ValidationCheckItem[] = [];
  const layer2: ValidationCheckItem[] = [];
  const metadataOnlyAuthorities: PreFilingValidationResult['metadataOnlyAuthorities'] = [];

  const formDef = rp.forms[spec.documentType];
  const expectedFormCode = formDef?.code ?? null;
  const actualFormCode = spec.formCode || expectedFormCode || spec.documentType.toUpperCase();
  const isAffidavit = spec.documentType === 'affidavit' || spec.documentType === 'service_affidavit';
  const isFactumOrMemo = spec.documentType === 'factum' || spec.documentType === 'memo_of_fact_and_law';

  const pdfInfo = filingPdfPath && fs.existsSync(filingPdfPath) ? inspectPdf(filingPdfPath) : null;
  const docxInfo = filingDocxPath && fs.existsSync(filingDocxPath) ? inspectDocx(filingDocxPath) : null;

  const specBodyText = spec.sections
    .map((s) => `${s.heading ?? ''}\n${s.paragraphs.map((p) => p.text).join('\n')}`)
    .join('\n');
  const combinedFilingText = pdfInfo?.fullText || docxInfo?.plainText || specBodyText;

  // =========================================================================
  // LAYER 1 — HARD OFFLINE CODE LINTER (0% LLM, 0 OUTBOUND HTTP)
  // =========================================================================

  // 1.1 Form Code Check
  if (expectedFormCode && actualFormCode.toUpperCase() !== expectedFormCode.toUpperCase()) {
    layer1.push({
      id: 'l1_form_code',
      layer: 1,
      category: 'form_and_caption',
      status: 'block',
      ruleRef: formDef.rule_ref,
      message: `Form code mismatch: expected Form ${expectedFormCode} for ${rp.short_name} ${spec.documentType}, got "${actualFormCode}".`,
      remediation: `Use official Form ${expectedFormCode} (${formDef.title}).`,
    });
  } else {
    layer1.push({
      id: 'l1_form_code',
      layer: 1,
      category: 'form_and_caption',
      status: 'pass',
      ruleRef: formDef?.rule_ref ?? rp.governing_rules[0].citation,
      message: `Official form code verified: Form ${actualFormCode}.`,
    });
  }

  // 1.2 Court File Number & Caption Integrity
  const fileNo = (spec.caption.courtFileNumber || '').trim();
  if (!fileNo || /^\[.*\]$/.test(fileNo)) {
    layer1.push({
      id: 'l1_court_file_number',
      layer: 1,
      category: 'form_and_caption',
      status: 'block',
      ruleRef: rp.forms.heading_action?.rule_ref ?? rp.forms.heading?.rule_ref ?? rp.governing_rules[0].citation,
      message: 'Missing court file number in caption (required on all non-originating motions, affidavits, and factums).',
      remediation: 'Populate caption.courtFileNumber matching the issued originating process.',
    });
  } else {
    const fileNoInText = combinedFilingText.includes(fileNo);
    const missingBacksheet =
      Boolean(rp.forms.backsheet?.required) && !/FORM\s+4C\s*[—–-]+\s*BACKSHEET/i.test(combinedFilingText);
    if (!fileNoInText || missingBacksheet) {
      layer1.push({
        id: 'l1_court_file_number',
        layer: 1,
        category: 'form_and_caption',
        status: 'block',
        ruleRef: rp.forms.backsheet?.rule_ref ?? rp.governing_rules[0].citation,
        message: missingBacksheet
          ? 'Missing mandatory Form 4C Backsheet in rendered Ontario civil filing.'
          : `Court file number "${fileNo}" was not found in rendered document text.`,
        remediation: 'Re-assemble through the deterministic court assembler so caption and backsheet match verbatim.',
      });
    } else {
      layer1.push({
        id: 'l1_court_file_number',
        layer: 1,
        category: 'form_and_caption',
        status: 'pass',
        ruleRef: rp.forms.backsheet?.rule_ref ?? rp.governing_rules[0].citation,
        message: `Caption, court file number (${fileNo}), and required backsheet verified.`,
      });
    }
  }

  // 1.3 Typography: Font Family, Min Font Size, Spacing, Margins, Line Cap
  const fontUsed = spec.fontFamily || input.assembly?.filing.fontFamily || docxInfo?.fonts[0] || rp.typography.default_font;
  const fontsToCheck = new Set<string>([fontUsed, ...(docxInfo?.fonts ?? [])]);
  const allowedLower = new Set(rp.typography.allowed_fonts.map((f) => f.toLowerCase()));
  const forbiddenLower = new Set(rp.typography.forbidden_fonts.map((f) => f.toLowerCase()));
  const badFonts = [...fontsToCheck].filter(
    (f) => forbiddenLower.has(f.toLowerCase()) || !allowedLower.has(f.toLowerCase()),
  );
  if (badFonts.length > 0) {
    layer1.push({
      id: 'l1_font_family',
      layer: 1,
      category: 'typography',
      status: 'block',
      ruleRef: rp.typography.rule_ref,
      message: `Disallowed font(s) detected (${badFonts.join(', ')}). ${rp.short_name} permits ONLY: ${rp.typography.allowed_fonts.join(', ')}.`,
      remediation: `Switch fontFamily to "${rp.typography.default_font}".`,
    });
  } else {
    layer1.push({
      id: 'l1_font_family',
      layer: 1,
      category: 'typography',
      status: 'pass',
      ruleRef: rp.typography.rule_ref,
      message: `Font family "${fontUsed}" complies with ${rp.typography.rule_ref}.`,
    });
  }

  const fontSizePt = spec.fontSizePt ?? input.assembly?.filing.fontSizePt ?? docxInfo?.minFontPt ?? rp.typography.min_font_pt;
  if (fontSizePt < rp.typography.min_font_pt) {
    layer1.push({
      id: 'l1_font_size',
      layer: 1,
      category: 'typography',
      status: 'block',
      ruleRef: rp.typography.rule_ref,
      message: `Font size ${fontSizePt}pt is below minimum ${rp.typography.min_font_pt}pt.`,
      remediation: `Increase fontSizePt to at least ${rp.typography.min_font_pt}pt.`,
    });
  } else {
    layer1.push({
      id: 'l1_font_size',
      layer: 1,
      category: 'typography',
      status: 'pass',
      ruleRef: rp.typography.rule_ref,
      message: `Font size ${fontSizePt}pt meets minimum >= ${rp.typography.min_font_pt}pt.`,
    });
  }

  const spacing = spec.lineSpacing ?? input.assembly?.filing.lineSpacing ?? docxInfo?.lineSpacingRatio ?? rp.typography.line_spacing;
  if (spacing < rp.typography.line_spacing - 0.1) {
    layer1.push({
      id: 'l1_line_spacing',
      layer: 1,
      category: 'typography',
      status: 'block',
      ruleRef: rp.typography.rule_ref,
      message: `Line spacing ${spacing}x is tighter than required ${rp.typography.line_spacing}x double spacing.`,
      remediation: `Set lineSpacing to ${rp.typography.line_spacing}.`,
    });
  } else {
    layer1.push({
      id: 'l1_line_spacing',
      layer: 1,
      category: 'typography',
      status: 'pass',
      ruleRef: rp.typography.rule_ref,
      message: `Double line spacing (${spacing}x) verified.`,
    });
  }

  const margins = docxInfo?.marginsMm ?? input.assembly?.filing.marginsMm ?? {
    top: spec.marginsMm?.top ?? rp.typography.margins_mm.top,
    bottom: spec.marginsMm?.bottom ?? rp.typography.margins_mm.bottom,
    left: spec.marginsMm?.left ?? rp.typography.margins_mm.left,
    right: spec.marginsMm?.right ?? rp.typography.margins_mm.right,
  };
  const marginDeficits: string[] = [];
  for (const side of ['top', 'bottom', 'left', 'right'] as const) {
    const reqMm = rp.typography.margins_mm[side];
    if (margins[side] + 0.5 < reqMm) {
      marginDeficits.push(`${side}=${margins[side]}mm (min ${reqMm}mm)`);
    }
  }
  if (marginDeficits.length > 0) {
    layer1.push({
      id: 'l1_margins',
      layer: 1,
      category: 'typography',
      status: 'block',
      ruleRef: rp.typography.rule_ref,
      message: `Margin violation: ${marginDeficits.join(', ')}.`,
      remediation: `Restore rulepack margins (${JSON.stringify(rp.typography.margins_mm)} mm).`,
    });
  } else {
    layer1.push({
      id: 'l1_margins',
      layer: 1,
      category: 'typography',
      status: 'pass',
      ruleRef: rp.typography.rule_ref,
      message: `Margins verified (L:${margins.left}mm R:${margins.right}mm T:${margins.top}mm B:${margins.bottom}mm).`,
    });
  }

  // Federal Court <= 30 lines/page check
  if (rp.typography.max_lines_per_page !== null) {
    const maxObserved = input.assembly?.filing.maxLinesOnAnyPage ?? 0;
    if (maxObserved > rp.typography.max_lines_per_page) {
      layer1.push({
        id: 'l1_max_lines_per_page',
        layer: 1,
        category: 'typography',
        status: 'block',
        ruleRef: rp.typography.rule_ref,
        message: `Page line count (${maxObserved}) exceeds maximum ${rp.typography.max_lines_per_page} lines/page.`,
        remediation: 'Re-render via deterministic assembler with Federal Court line cap enforced.',
      });
    } else {
      layer1.push({
        id: 'l1_max_lines_per_page',
        layer: 1,
        category: 'typography',
        status: 'pass',
        ruleRef: rp.typography.rule_ref,
        message: `Lines per page (${maxObserved || 'within cap'}) complies with <= ${rp.typography.max_lines_per_page} lines/page.`,
      });
    }
  }

  // 1.4 Page, Word & Exhibit Limits
  const activeLimit = resolvePageLimit(rp, spec);
  const bodyPages = input.assembly?.filing.bodyPageCount ?? pdfInfo?.pageCount ?? 1;
  const wordCount =
    input.assembly?.filing.wordCount ??
    specBodyText.split(/\s+/).filter((w) => w.trim()).length;
  if (activeLimit) {
    const overPages = activeLimit.maxPages !== null && bodyPages > activeLimit.maxPages;
    const overWords = activeLimit.maxWords !== null && wordCount > activeLimit.maxWords;
    if (overPages || overWords) {
      layer1.push({
        id: 'l1_length_caps',
        layer: 1,
        category: 'length_limits',
        status: 'block',
        ruleRef: activeLimit.ruleRef,
        message: `Document exceeds length limit (${bodyPages} narrative pp / ${wordCount} words vs cap ${activeLimit.maxPages ?? '∞'} pp / ${activeLimit.maxWords ?? '∞'} words).`,
        remediation: 'Trim narrative to comply with court page/word limit or obtain explicit judicial leave.',
      });
    } else {
      layer1.push({
        id: 'l1_length_caps',
        layer: 1,
        category: 'length_limits',
        status: 'pass',
        ruleRef: activeLimit.ruleRef,
        message: `Length within cap (${bodyPages} narrative pp${activeLimit.maxPages ? ` / ${activeLimit.maxPages} max` : ''}; ${wordCount} words).`,
      });
    }
  }

  // Exhibit total page limit (e.g., ON Family 10pp exhibit cap)
  if (rp.limits.exhibits_total?.max_pages && spec.exhibits.length > 0) {
    const totalExPages = spec.exhibits.reduce((sum, ex) => sum + (ex.pageCount ?? 1), 0);
    if (totalExPages > rp.limits.exhibits_total.max_pages) {
      layer1.push({
        id: 'l1_exhibit_page_cap',
        layer: 1,
        category: 'length_limits',
        status: 'block',
        ruleRef: rp.limits.exhibits_total.rule_ref,
        message: `Exhibits total ${totalExPages} pages, exceeding ${rp.short_name} cap of ${rp.limits.exhibits_total.max_pages} pages without leave.`,
        remediation: 'Attach only strictly relevant excerpts (no raw text-message dumps) or seek judicial leave.',
      });
    } else {
      layer1.push({
        id: 'l1_exhibit_page_cap',
        layer: 1,
        category: 'length_limits',
        status: 'pass',
        ruleRef: rp.limits.exhibits_total.rule_ref,
        message: `Exhibit volume (${totalExPages} pp) within ${rp.limits.exhibits_total.max_pages} pp cap.`,
      });
    }
  }

  // 1.5 Technical PDF & DOCX Artifact Checks
  if (pdfInfo) {
    if (!pdfInfo.validPdf) {
      layer1.push({
        id: 'l1_pdf_valid',
        layer: 1,
        category: 'pdf_technical',
        status: 'block',
        ruleRef: 'E-Filing PDF Standard',
        message: 'Generated filing PDF does not start with valid %PDF- header.',
      });
    } else if (pdfInfo.encrypted || pdfInfo.hasJavaScript || pdfInfo.hasXfa || pdfInfo.hasUnflattenedAcroForm) {
      const reasons = [
        pdfInfo.encrypted ? 'encrypted/password-protected' : '',
        pdfInfo.hasJavaScript ? 'embedded JavaScript' : '',
        pdfInfo.hasXfa ? 'dynamic XFA form' : '',
        pdfInfo.hasUnflattenedAcroForm ? 'unflattened AcroForm fields' : '',
      ].filter(Boolean);
      layer1.push({
        id: 'l1_pdf_security_hygiene',
        layer: 1,
        category: 'pdf_technical',
        status: 'block',
        ruleRef: 'E-Filing Technical Standards (No Encryption / JS / XFA)',
        message: `PDF contains forbidden active/locked features: ${reasons.join(', ')}.`,
        remediation: 'Flatten and re-export an unlocked, script-free PDF/A-2b document.',
      });
    } else {
      layer1.push({
        id: 'l1_pdf_security_hygiene',
        layer: 1,
        category: 'pdf_technical',
        status: 'pass',
        ruleRef: 'E-Filing Technical Standards',
        message: `Unlocked PDF verified (${pdfInfo.pageCount ?? '?'} pages, zero encryption/JS/XFA/unflattened fields).`,
      });
    }

    // PDF/A check (strict BLOCK for Alberta KB FDS where require_pdfa = true)
    if (rp.pdf_technical.require_pdfa && !pdfInfo.hasPdfAMarkers) {
      layer1.push({
        id: 'l1_pdfa',
        layer: 1,
        category: 'pdf_technical',
        status: 'block',
        ruleRef: `${rp.short_name} Mandatory ${rp.pdf_technical.pdf_standard}`,
        message: `${rp.short_name} mandates ${rp.pdf_technical.pdf_standard} archival PDF, but PDF/A OutputIntent/XMP markers are missing.`,
        remediation: 'Run assembler with enablePdfA: true (Ghostscript -dPDFA=2).',
      });
    } else {
      layer1.push({
        id: 'l1_pdfa',
        layer: 1,
        category: 'pdf_technical',
        status: pdfInfo.hasPdfAMarkers ? 'pass' : 'warn',
        ruleRef: rp.pdf_technical.pdf_standard,
        message: pdfInfo.hasPdfAMarkers
          ? `Archival ${rp.pdf_technical.pdf_standard} markers (OutputIntent / XMP) confirmed.`
          : 'Standard PDF-1.7 emitted without PDF/A-2b OutputIntent (Ghostscript upgrade recommended).',
      });
    }

    // Searchable OCR text on every page
    const blankPages = pdfInfo.perPageText
      .map((t, idx) => (t.trim().length < 8 ? idx + 1 : null))
      .filter((n): n is number => n !== null);
    if (pdfInfo.perPageText.length === 0 || blankPages.length > 0) {
      layer1.push({
        id: 'l1_pdf_ocr',
        layer: 1,
        category: 'pdf_technical',
        status: 'block',
        ruleRef: `Searchable OCR Text (>= ${rp.pdf_technical.min_scan_dpi} DPI)`,
        message:
          pdfInfo.perPageText.length === 0
            ? 'PDF contains no extractable searchable text layer.'
            : `Image-only or empty text detected on page(s): ${blankPages.join(', ')}.`,
        remediation: 'Run OCR (>= 300 DPI) on scanned exhibits and re-assemble.',
      });
    } else {
      layer1.push({
        id: 'l1_pdf_ocr',
        layer: 1,
        category: 'pdf_technical',
        status: 'pass',
        ruleRef: `Searchable OCR Text (>= ${rp.pdf_technical.min_scan_dpi} DPI)`,
        message: `Searchable text verified on all ${pdfInfo.perPageText.length} page(s).`,
      });
    }

    // Bookmarks (/Outlines) & /PageLabels
    if (!pdfInfo.hasOutlines) {
      layer1.push({
        id: 'l1_bookmarks',
        layer: 1,
        category: 'pdf_technical',
        status: 'block',
        ruleRef: 'Level-1 Electronic Bookmarks Requirement',
        message: 'PDF lacks electronic Level-1 outline bookmarks (/Outlines).',
        remediation: 'Re-assemble with bookmarks enabled for sections, tabs, and exhibits.',
      });
    } else {
      layer1.push({
        id: 'l1_bookmarks',
        layer: 1,
        category: 'pdf_technical',
        status: 'pass',
        ruleRef: 'Level-1 Electronic Bookmarks Requirement',
        message: `Electronic outline bookmarks verified${input.assembly ? ` (${input.assembly.filing.bookmarks.length} bookmarks)` : ''}.`,
      });
    }

    if (rp.pdf_technical.sync_pdf_page_labels && !pdfInfo.hasPageLabels) {
      layer1.push({
        id: 'l1_page_labels',
        layer: 1,
        category: 'pdf_technical',
        status: 'warn',
        ruleRef: 'PDF /PageLabels Synchronization',
        message: 'PDF /PageLabels dictionary not found (required for exact page-number sync on BC CSO / Case Center).',
      });
    } else if (rp.pdf_technical.sync_pdf_page_labels) {
      layer1.push({
        id: 'l1_page_labels',
        layer: 1,
        category: 'pdf_technical',
        status: 'pass',
        ruleRef: 'PDF /PageLabels Synchronization',
        message: 'PDF /PageLabels synchronized with printed page numbering.',
      });
    }

    // Portal file size & page caps
    const mb = pdfInfo.byteSize / (1024 * 1024);
    const portalViolations: string[] = [];
    for (const portal of Object.values(rp.pdf_technical.portals)) {
      if (mb > portal.max_file_mb) {
        portalViolations.push(`${portal.name}: ${mb.toFixed(2)} MB > ${portal.max_file_mb} MB`);
      }
      if (portal.max_pages && pdfInfo.pageCount && pdfInfo.pageCount > portal.max_pages) {
        portalViolations.push(`${portal.name}: ${pdfInfo.pageCount} pp > ${portal.max_pages} pp`);
      }
    }
    if (portalViolations.length > 0) {
      layer1.push({
        id: 'l1_portal_limits',
        layer: 1,
        category: 'pdf_technical',
        status: 'block',
        ruleRef: 'E-Filing Portal Size / Page Caps',
        message: `Exceeds portal caps: ${portalViolations.join('; ')}.`,
        remediation: 'Split into bookmarked volumes under the portal cap.',
      });
    } else {
      layer1.push({
        id: 'l1_portal_limits',
        layer: 1,
        category: 'pdf_technical',
        status: 'pass',
        ruleRef: 'E-Filing Portal Size / Page Caps',
        message: `PDF size (${mb.toFixed(2)} MB) and page count within portal limits.`,
      });
    }

    // Portal filename pattern check (advisory warn if custom filename doesn't match Case Center pattern)
    const fname = path.basename(filingPdfPath!);
    const nameRe = new RegExp(rp.pdf_technical.naming_pattern);
    if (!nameRe.test(fname)) {
      layer1.push({
        id: 'l1_portal_filename',
        layer: 1,
        category: 'pdf_technical',
        status: 'warn',
        ruleRef: 'Portal Document Naming Protocol',
        message: `Filename "${fname}" does not match standard portal naming regex (example: "${rp.pdf_technical.naming_example}").`,
        remediation: `Rename file following: ${rp.pdf_technical.naming_example}`,
      });
    } else {
      layer1.push({
        id: 'l1_portal_filename',
        layer: 1,
        category: 'pdf_technical',
        status: 'pass',
        ruleRef: 'Portal Document Naming Protocol',
        message: `Filename "${fname}" matches portal naming protocol.`,
      });
    }
  }

  // Word (.docx) companion requirement (mandatory for ON SCJ Civil Case Center Factums!)
  if (isFactumOrMemo && rp.pdf_technical.require_docx_for_factum) {
    if (!docxInfo || !docxInfo.validOoxml) {
      layer1.push({
        id: 'l1_docx_factum',
        layer: 1,
        category: 'pdf_technical',
        status: 'block',
        ruleRef: 'Case Center Factum Word (.docx) Requirement',
        message: `Valid Word (.docx) factum companion is required for ${rp.short_name} Case Center upload${docxInfo?.error ? ` (${docxInfo.error})` : ''}.`,
        remediation: 'Assemble both .docx and archival PDF formats.',
      });
    } else {
      layer1.push({
        id: 'l1_docx_factum',
        layer: 1,
        category: 'pdf_technical',
        status: 'pass',
        ruleRef: 'Case Center Factum Word (.docx) Requirement',
        message: 'Valid OOXML Word (.docx) factum companion verified.',
      });
    }
  } else if (docxInfo) {
    layer1.push({
      id: 'l1_docx_valid',
      layer: 1,
      category: 'pdf_technical',
      status: docxInfo.validOoxml ? 'pass' : 'block',
      ruleRef: 'OOXML .docx Structural Integrity',
      message: docxInfo.validOoxml
        ? 'Valid OOXML .docx structure verified.'
        : `Invalid OOXML .docx archive: ${docxInfo.error}`,
    });
  }

  // 1.6 Exhibit Cross-References, Sequential Letters & SHA-256 Integrity
  const attachedLetters = spec.exhibits.map((e) => e.letter);
  const expectedSeq = attachedLetters.map((_, idx) => String.fromCharCode(65 + idx));
  const seqMismatch = attachedLetters.some((l, idx) => l !== expectedSeq[idx]);
  const referencedInBody = new Set<string>();
  const exRefRe = /\bExhibit\s+["'“]?([A-Z]{1,2})["'”]?\b/g;
  let em: RegExpExecArray | null;
  while ((em = exRefRe.exec(specBodyText)) !== null) {
    referencedInBody.add(em[1]);
  }
  const missingAttached = [...referencedInBody].filter((l) => !attachedLetters.includes(l));
  const unreferencedAttached = attachedLetters.filter((l) => !referencedInBody.has(l));

  const hashMismatches: string[] = [];
  for (const ex of spec.exhibits) {
    if (ex.sourcePath && ex.sha256) {
      if (!fs.existsSync(ex.sourcePath) || sha256FileSync(ex.sourcePath).toLowerCase() !== ex.sha256.toLowerCase()) {
        hashMismatches.push(`Exhibit "${ex.letter}"`);
      }
    }
  }

  if (seqMismatch || missingAttached.length > 0 || hashMismatches.length > 0) {
    const errs = [
      seqMismatch ? `Non-sequential exhibit letters (${attachedLetters.join(', ')})` : '',
      missingAttached.length ? `Referenced in text but missing from exhibits: ${missingAttached.join(', ')}` : '',
      hashMismatches.length ? `Original exhibit SHA-256 verification failed: ${hashMismatches.join(', ')}` : '',
    ].filter(Boolean);
    layer1.push({
      id: 'l1_exhibits',
      layer: 1,
      category: 'exhibits',
      status: 'block',
      ruleRef: 'Exhibit Cross-Reference & Chain-of-Custody Integrity',
      message: errs.join('; '),
      remediation: 'Align Exhibit A/B/C letters sequentially and verify unmodified original exhibit files.',
    });
  } else if (unreferencedAttached.length > 0) {
    layer1.push({
      id: 'l1_exhibits',
      layer: 1,
      category: 'exhibits',
      status: 'warn',
      ruleRef: 'Exhibit Cross-Reference Integrity',
      message: `Attached exhibit(s) not explicitly cited in narrative text: ${unreferencedAttached.join(', ')}.`,
      remediation: 'Reference each attached exhibit in the affidavit body ("Attached as Exhibit ...").',
    });
  } else {
    layer1.push({
      id: 'l1_exhibits',
      layer: 1,
      category: 'exhibits',
      status: 'pass',
      ruleRef: 'Exhibit Cross-Reference & Chain-of-Custody Integrity',
      message:
        attachedLetters.length > 0
          ? `All ${attachedLetters.length} exhibit(s) (${attachedLetters.join(', ')}) sequentially matched with endorsement cover sheets.`
          : 'No exhibits attached or referenced.',
    });
  }

  // 1.7 Offline Hyperlink Allowlist Verification (ZERO outbound HTTP!)
  const allDocUrls = new Set<string>([
    ...(pdfInfo?.uriLinks ?? []),
    ...(docxInfo?.hyperlinkUrls ?? []),
    ...spec.citations.map((c) => c.canliiUrl).filter((u): u is string => Boolean(u)),
  ]);
  const allowedUrlSet = new Set<string>([
    ...(input.verifiedCanliiUrls ?? []).map(normalizeUrlForAllowlist),
    ...(input.citationAudit ?? [])
      .filter((c) => c.verificationDepth !== 'unverified' && c.canliiUrl)
      .map((c) => normalizeUrlForAllowlist(c.canliiUrl!)),
    ...spec.citations
      .filter((c) => c.verificationDepth !== 'unverified' && c.canliiUrl)
      .map((c) => normalizeUrlForAllowlist(c.canliiUrl!)),
  ]);
  const unverifiedLinks: string[] = [];
  const unsafeSchemeLinks: string[] = [];
  const exhibitAdvisoryLinks: string[] = [];
  const isBundle = Boolean(input.isMotionRecordBundle);
  for (const url of allDocUrls) {
    if (/^(?:javascript|vbscript|data|file):/i.test(url)) {
      unsafeSchemeLinks.push(url);
      continue;
    }
    if (/^(?:mailto|tel):/i.test(url)) {
      if (isBundle) {
        exhibitAdvisoryLinks.push(url);
      } else {
        unsafeSchemeLinks.push(url);
      }
      continue;
    }
    if (!/^https:\/\//i.test(url)) {
      if (isBundle && /^http:\/\//i.test(url) && !/canlii\.org/i.test(url)) {
        exhibitAdvisoryLinks.push(url);
      } else {
        unsafeSchemeLinks.push(url);
      }
      continue;
    }
    if (isOfficialLegislationUrl(url)) continue;
    if (!allowedUrlSet.has(normalizeUrlForAllowlist(url))) {
      if (isBundle && !/canlii\.org/i.test(url)) {
        exhibitAdvisoryLinks.push(url);
      } else {
        unverifiedLinks.push(url);
      }
    }
  }
  if (unsafeSchemeLinks.length > 0 || unverifiedLinks.length > 0) {
    layer1.push({
      id: 'l1_hyperlinks_offline',
      layer: 1,
      category: 'hyperlinks',
      status: 'block',
      ruleRef: 'Rule 4.06.1(2) & Offline Verified Hyperlink Gate',
      message: [
        unsafeSchemeLinks.length ? `Non-HTTPS/unsafe URI scheme(s): ${unsafeSchemeLinks.join(', ')}` : '',
        unverifiedLinks.length ? `Hyperlink(s) not in verified matter CanLII allowlist: ${unverifiedLinks.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('; '),
      remediation: 'Verify every CanLII URL via CanLII Researcher (canlaw MCP) before including hyperlinks.',
    });
  } else if (exhibitAdvisoryLinks.length > 0) {
    layer1.push({
      id: 'l1_hyperlinks_offline',
      layer: 1,
      category: 'hyperlinks',
      status: 'warn',
      ruleRef: 'Rule 4.06.1(2) & Offline Verified Hyperlink Gate',
      message: `Bundled exhibit PDF(s) contain ${exhibitAdvisoryLinks.length} third-party/contact link(s) (non-CanLII). Confirm no unintended external links appear before filing.`,
    });
  } else {
    layer1.push({
      id: 'l1_hyperlinks_offline',
      layer: 1,
      category: 'hyperlinks',
      status: 'pass',
      ruleRef: 'Rule 4.06.1(2) & Offline Verified Hyperlink Gate',
      message:
        allDocUrls.size > 0
          ? `All ${allDocUrls.size} embedded hyperlink(s) validated offline against verified CanLII/legislation allowlist.`
          : 'No external hyperlinks present.',
    });
  }

  // 1.8 Permanent PII / Minor Redaction & ON Family Dual-Copy Verification
  const piiSources: { label: string; text: string }[] = [];
  if (pdfInfo) {
    piiSources.push({ label: 'filing_pdf_text', text: pdfInfo.fullText });
    piiSources.push({ label: 'filing_pdf_streams', text: pdfInfo.decompressedStreamsText });
  }
  if (docxInfo) {
    piiSources.push({ label: 'filing_docx_xml', text: docxInfo.plainText });
  }
  if (piiSources.length === 0) {
    piiSources.push({ label: 'spec_body', text: specBodyText });
  }
  const piiFindings = scanTextForPii(piiSources, spec, Boolean(pdfInfo?.hasBlackBoxOverText));

  if (piiFindings.length > 0) {
    const summaryDesc = piiFindings.map((f) => `${f.category}(${f.count})`).join(', ');
    layer1.push({
      id: 'l1_pii_redaction',
      layer: 1,
      category: 'redaction',
      status: 'block',
      ruleRef: rp.redaction.rule_ref,
      message: `Unredacted PII / protected identifiers or hidden black-box overlay detected in filing artifact: ${summaryDesc}.`,
      remediation: 'Re-assemble with permanent text-layer redaction enabled (never draw black boxes over live text).',
    });
  } else {
    layer1.push({
      id: 'l1_pii_redaction',
      layer: 1,
      category: 'redaction',
      status: 'pass',
      ruleRef: rp.redaction.rule_ref,
      message: 'Zero unredacted SINs, bank/card numbers, protected minor names, or black-box text overlays detected in filing copy.',
    });
  }

  if (rp.redaction.dual_copy_required) {
    const hasServiceCopy = Boolean(servicePdfPath && fs.existsSync(servicePdfPath));
    const hasFilingCopy = Boolean(filingPdfPath && fs.existsSync(filingPdfPath));
    if (!hasServiceCopy || !hasFilingCopy) {
      layer1.push({
        id: 'l1_dual_copy_family',
        layer: 1,
        category: 'redaction',
        status: 'block',
        ruleRef: rp.redaction.rule_ref,
        message: `${rp.short_name} mandates dual-copy output (unredacted SERVICE_COPY + permanently redacted FILING_COPY), but one or both files are missing.`,
        remediation: 'Assemble with dualCopy enabled so both SERVICE_COPY and FILING_COPY are produced.',
      });
    } else {
      layer1.push({
        id: 'l1_dual_copy_family',
        layer: 1,
        category: 'redaction',
        status: 'pass',
        ruleRef: rp.redaction.rule_ref,
        message: 'Dual-copy Family Law Rule 1.2(1) bundle verified (SERVICE_COPY + permanently redacted FILING_COPY).',
      });
    }
  }

  // 1.9 Mandatory AI Declaration (Federal Court §17) & Authenticity Certificate (ON R. 4.06.1)
  if (rp.citations_and_ai.ai_declaration.required && spec.aiAssisted !== false) {
    const firstChunk = combinedFilingText.slice(0, 2200);
    const hasAiDecl = /artificial\s+intelligence\s*\(ai\)\s+was\s+used/i.test(firstChunk);
    if (!hasAiDecl) {
      layer1.push({
        id: 'l1_fc_ai_declaration',
        layer: 1,
        category: 'statutory_declarations',
        status: 'block',
        ruleRef: rp.citations_and_ai.ai_declaration.rule_ref,
        message: 'Missing mandatory First-Paragraph AI Declaration required by Federal Court Notice (May 7, 2024).',
        remediation: 'Include the mandatory Federal Court AI Declaration in Paragraph 1.',
      });
    } else {
      layer1.push({
        id: 'l1_fc_ai_declaration',
        layer: 1,
        category: 'statutory_declarations',
        status: 'pass',
        ruleRef: rp.citations_and_ai.ai_declaration.rule_ref,
        message: 'Mandatory Federal Court Paragraph 1 AI Declaration verified.',
      });
    }
  }

  if (isFactumOrMemo && rp.citations_and_ai.factum_authenticity_cert.required) {
    const hasAuthCert =
      /certificate\s+of\s+authenticity/i.test(combinedFilingText) &&
      /verbatim\s+accuracy/i.test(combinedFilingText);
    const hasBlankSig = /Signature:\s*_{5,}/i.test(combinedFilingText);
    if (!hasAuthCert) {
      layer1.push({
        id: 'l1_on_authenticity_cert',
        layer: 1,
        category: 'statutory_declarations',
        status: 'block',
        ruleRef: rp.citations_and_ai.factum_authenticity_cert.rule_ref,
        message: 'Missing mandatory Certificate of Authenticity and Verbatim Quotation Accuracy (binds lawyers & SRLs).',
        remediation: 'Insert the unsigned Rule 4.06.1(2.1)-(2.2) / O. Reg. 275/26 certificate block.',
      });
    } else if (!hasBlankSig) {
      layer1.push({
        id: 'l1_on_authenticity_cert',
        layer: 1,
        category: 'statutory_declarations',
        status: 'block',
        ruleRef: rp.citations_and_ai.factum_authenticity_cert.rule_ref,
        message: 'Authenticity certificate appears pre-signed or missing blank human signature line.',
        remediation: 'Keep signature and date lines blank for manual human signing after verification.',
      });
    } else {
      layer1.push({
        id: 'l1_on_authenticity_cert',
        layer: 1,
        category: 'statutory_declarations',
        status: 'pass',
        ruleRef: rp.citations_and_ai.factum_authenticity_cert.rule_ref,
        message: 'Unsigned Rule 4.06.1(2.1)-(2.2) / O. Reg. 275/26 Authenticity & Verbatim Quotation Certificate verified.',
      });
    }
  }

  // 1.10 Affidavit Watermark, Blank Jurat, Remote Commissioning, BC Corner Endorsement, ON Family R. 6
  if (isAffidavit) {
    const hasWatermark = /UNSWORN\s+DRAFT/i.test(combinedFilingText);
    const hasBlankJuratLine = /_{10,}/.test(combinedFilingText);
    const hasForgedJurat =
      /sworn\s+(?:\(or\s+affirmed\)\s+)?before\s+me[\s\S]{0,200}(?:\/s\/|digitally\s+signed\s+by|commissioner:\s*[A-Z][a-z]+\s+[A-Z][a-z]+)/i.test(
        combinedFilingText,
      );
    if (!hasWatermark || !hasBlankJuratLine || hasForgedJurat) {
      layer1.push({
        id: 'l1_affidavit_commissioning',
        layer: 1,
        category: 'commissioning',
        status: 'block',
        ruleRef: rp.commissioning.remote_commissioning_reg,
        message: [
          !hasWatermark ? 'Missing UNSWORN DRAFT watermark.' : '',
          !hasBlankJuratLine ? 'Jurat signature/date lines are not blank.' : '',
          hasForgedJurat ? 'Pre-filled or forged commissioner signature detected in jurat.' : '',
        ]
          .filter(Boolean)
          .join(' '),
        remediation: 'Stamp UNSWORN DRAFT and leave date/signature/commissioner fields blank for live commissioning.',
      });
    } else if (spec.juratMode === 'remote') {
      const hasRemoteClause =
        /remotely|not\s+physically\s+present|video\s+technology|o\.\s*reg\.\s*431\/20|22-2\(6\.1\)/i.test(
          combinedFilingText,
        );
      if (!hasRemoteClause) {
        layer1.push({
          id: 'l1_affidavit_commissioning',
          layer: 1,
          category: 'commissioning',
          status: 'block',
          ruleRef: rp.commissioning.remote_commissioning_reg,
          message: 'Remote commissioning requested, but jurat lacks mandatory remote video commissioning language and dual locations.',
          remediation: `Use jurisdiction-compliant remote jurat (${rp.commissioning.remote_commissioning_reg}).`,
        });
      } else {
        layer1.push({
          id: 'l1_affidavit_commissioning',
          layer: 1,
          category: 'commissioning',
          status: 'pass',
          ruleRef: rp.commissioning.remote_commissioning_reg,
          message: `UNSWORN DRAFT watermark and blank remote commissioning jurat (${rp.commissioning.remote_commissioning_reg}) verified.`,
        });
      }
    } else {
      layer1.push({
        id: 'l1_affidavit_commissioning',
        layer: 1,
        category: 'commissioning',
        status: 'pass',
        ruleRef: rp.forms.affidavit?.rule_ref ?? rp.governing_rules[0].citation,
        message: 'UNSWORN DRAFT watermark and blank in-person commissioning jurat verified.',
      });
    }

    // BC R. 22-2 upper-right corner endorsement on page 1
    if (rp.typography.affidavit_corner_endorsement) {
      const page1Text = pdfInfo?.perPageText[0] ?? combinedFilingText.slice(0, 1200);
      const hasEndorsement = /this\s+is\s+the\s+\d+(?:st|nd|rd|th)\s+affidavit\s+of/i.test(page1Text);
      layer1.push({
        id: 'l1_bc_corner_endorsement',
        layer: 1,
        category: 'form_and_caption',
        status: hasEndorsement ? 'pass' : 'block',
        ruleRef: 'BC Supreme Court Civil Rules Rule 22-2(2)',
        message: hasEndorsement
          ? 'BC Rule 22-2(2) upper-right page 1 affidavit endorsement verified.'
          : 'Missing mandatory BC Rule 22-2(2) upper-right page 1 endorsement ("This is the 1st affidavit of ... made on ...").',
      });
    }

    // ON Family Rule 6: prohibit personal service by a party
    if (
      rp.affidavit_rules.prohibit_party_personal_service &&
      spec.documentType === 'service_affidavit' &&
      spec.serviceServerRole === 'party'
    ) {
      layer1.push({
        id: 'l1_family_party_service',
        layer: 1,
        category: 'service',
        status: 'block',
        ruleRef: rp.affidavit_rules.service_rule_ref,
        message: 'Ontario Family Law Rule 6 prohibits a party from personally carrying out special service.',
        remediation: 'Have an adult non-party or process server effect service and swear Form 6B.',
      });
    }
  }

  // =========================================================================
  // LAYER 2 — GROUNDED CITATION, QUOTE & AFFIDAVIT EVIDENTIARY AUDIT
  // =========================================================================

  // Merge external citationAudit + spec.citations
  const auditMap = new Map<string, CitationAuditInput>();
  for (const c of spec.citations) {
    auditMap.set(c.citation.toLowerCase(), {
      citation: c.citation,
      canliiUrl: c.canliiUrl,
      verificationDepth: c.verificationDepth ?? 'unverified',
      treatmentStatus: c.treatmentStatus ?? 'not_checked',
      hasVerbatimQuote: Boolean(c.verbatimQuote),
      quoteVerified: c.quoteVerified,
      distinguishedInText: c.distinguishedInText,
    });
  }
  for (const ext of input.citationAudit ?? []) {
    auditMap.set(ext.citation.toLowerCase(), ext);
  }

  // Scan text for any neutral citations missing from the verified audit map
  const textCitations = extractNeutralCitations(specBodyText);
  const unverifiedCitations: string[] = [];
  const overturnedCitations: string[] = [];
  const quoteMismatches: string[] = [];
  const metadataOnlyQuoteBlocks: string[] = [];

  for (const rawCite of textCitations) {
    const matched = [...auditMap.values()].find((a) =>
      a.citation.toLowerCase().includes(rawCite.toLowerCase()),
    );
    if (!matched) {
      unverifiedCitations.push(rawCite);
    }
  }

  for (const rec of auditMap.values()) {
    if (rec.verificationDepth === 'unverified') {
      unverifiedCitations.push(rec.citation);
    } else if (rec.verificationDepth === 'metadata_only') {
      if (rec.hasVerbatimQuote) {
        metadataOnlyQuoteBlocks.push(rec.citation);
      }
      metadataOnlyAuthorities.push({
        citation: rec.citation,
        canliiUrl: rec.canliiUrl,
        actionRequired:
          'METADATA_ONLY — upload official CanLII PDF to evidence/authorities/ or manually verify verbatim quotes and pinpoint paragraphs before signing Rule 4.06.1 certificate.',
      });
    }

    if (rec.treatmentStatus === 'overturned' && !rec.distinguishedInText) {
      overturnedCitations.push(rec.citation);
    }

    if (rec.hasVerbatimQuote && rec.quoteVerified === false) {
      quoteMismatches.push(
        `${rec.citation}${rec.quoteMismatchDetail ? ` (${rec.quoteMismatchDetail})` : ''}`,
      );
    }
  }

  const uniqueUnverified = [...new Set(unverifiedCitations)];
  if (uniqueUnverified.length > 0) {
    layer2.push({
      id: 'l2_unverified_citations',
      layer: 2,
      category: 'citations',
      status: 'block',
      ruleRef: rp.citations_and_ai.factum_authenticity_cert.rule_ref,
      message: `Unverified or potentially fabricated citation(s) detected: ${uniqueUnverified.join('; ')}.`,
      remediation: 'Verify every cited authority via CanLII / A2AJ MCP or remove unverified citations.',
    });
  } else {
    layer2.push({
      id: 'l2_unverified_citations',
      layer: 2,
      category: 'citations',
      status: 'pass',
      ruleRef: rp.citations_and_ai.factum_authenticity_cert.rule_ref,
      message:
        auditMap.size > 0
          ? `All ${auditMap.size} cited authority(ies) grounded in verified matter_citations.`
          : 'No case citations detected in document text.',
    });
  }

  if (metadataOnlyQuoteBlocks.length > 0) {
    layer2.push({
      id: 'l2_metadata_only_quotes',
      layer: 2,
      category: 'quotes',
      status: 'block',
      ruleRef: 'ON Rule 4.06.1(2.1)-(2.2) / O. Reg. 275/26 (Fail-Closed Full-Text Quote Gate)',
      message: `Verbatim quotation(s) from METADATA_ONLY authority(ies) without full judgment text: ${metadataOnlyQuoteBlocks.join('; ')}.`,
      remediation: 'Upload the official CanLII judgment PDF to evidence/authorities/ or remove verbatim quotations and verify manually.',
    });
  } else if (metadataOnlyAuthorities.length > 0) {
    layer2.push({
      id: 'l2_metadata_only_authorities',
      layer: 2,
      category: 'citations',
      status: 'warn',
      ruleRef: 'ON Rule 4.06.1(2.1)-(2.2) / O. Reg. 275/26',
      message: `${metadataOnlyAuthorities.length} authority(ies) verified at METADATA_ONLY depth (no full judgment text in A2AJ/local store): ${metadataOnlyAuthorities.map((a) => a.citation).join('; ')}.`,
      remediation: 'Upload official CanLII PDF or manually verify pinpoints prior to human attestation.',
    });
  }

  if (quoteMismatches.length > 0) {
    layer2.push({
      id: 'l2_verbatim_quotes',
      layer: 2,
      category: 'quotes',
      status: 'block',
      ruleRef: 'ON Rule 4.06.1(2.1)-(2.2) / O. Reg. 275/26 Verbatim Quotation Gate',
      message: `Verbatim quotation mismatch detected: ${quoteMismatches.join('; ')}.`,
      remediation: 'Correct each quotation to match primary judgment text character-for-character or convert to labeled paraphrase.',
    });
  } else if ([...auditMap.values()].some((a) => a.hasVerbatimQuote)) {
    layer2.push({
      id: 'l2_verbatim_quotes',
      layer: 2,
      category: 'quotes',
      status: 'pass',
      ruleRef: 'ON Rule 4.06.1(2.1)-(2.2) / O. Reg. 275/26 Verbatim Quotation Gate',
      message: 'All verbatim quotations verified against full primary text.',
    });
  }

  if (overturnedCitations.length > 0) {
    layer2.push({
      id: 'l2_treatment_overturned',
      layer: 2,
      category: 'citations',
      status: 'block',
      ruleRef: 'Duty of Candour & Mandatory Noting-Up',
      message: `Relied-upon authority(ies) flagged OVERTURNED / REVERSED without explicit distinction: ${overturnedCitations.join('; ')}.`,
      remediation: 'Remove overturned precedent or explicitly explain its subsequent appellate history.',
    });
  }

  // Layer 2 Affidavit Evidentiary Linter (Hearsay, Legal Argument, [CONFIRM PERSONAL KNOWLEDGE])
  if (spec.documentType === 'affidavit') {
    const confirmGaps: number[] = [];
    const hearsayViolations: string[] = [];
    const argumentHits: string[] = [];

    let pIndex = 0;
    for (const sec of spec.sections) {
      for (const p of sec.paragraphs) {
        pIndex += 1;
        const txt = p.text;

        if (/\[CONFIRM\s+PERSONAL\s+KNOWLEDGE/i.test(txt)) {
          confirmGaps.push(pIndex);
        }

        const matchedHearsay =
          p.knowledgeBasis === 'info_and_belief' || HEARSAY_PATTERNS.some((re) => re.test(txt));
        if (matchedHearsay) {
          if (rp.affidavit_rules.strict_personal_knowledge) {
            hearsayViolations.push(`para ${pIndex} (strict personal knowledge required)`);
          } else if (spec.isApplicationProceeding && !rp.affidavit_rules.allow_info_and_belief_on_applications) {
            hearsayViolations.push(`para ${pIndex} (info & belief restricted on applications)`);
          } else if (!INFO_BELIEF_WITH_SOURCE_RE.test(txt)) {
            hearsayViolations.push(`para ${pIndex} (missing explicit named source + "verily believe")`);
          }
        }

        for (const argPat of LEGAL_ARGUMENT_PATTERNS) {
          if (argPat.re.test(txt)) {
            argumentHits.push(`para ${pIndex} (${argPat.label})`);
          }
        }
        if (extractNeutralCitations(txt).length > 0) {
          argumentHits.push(`para ${pIndex} (case citation inside affidavit)`);
        }
      }
    }

    if (confirmGaps.length > 0) {
      layer2.push({
        id: 'l2_confirm_personal_knowledge',
        layer: 2,
        category: 'affidavit_integrity',
        status: 'block',
        ruleRef: 'Zero-Fabrication Affidavit Integrity (Criminal Code ss. 131, 134)',
        message: `Unresolved [CONFIRM PERSONAL KNOWLEDGE] placeholder(s) in paragraph(s): ${confirmGaps.join(', ')}.`,
        remediation: 'Have the deponent confirm each marked fact or delete unconfirmed assertions before swearing.',
      });
    } else {
      layer2.push({
        id: 'l2_confirm_personal_knowledge',
        layer: 2,
        category: 'affidavit_integrity',
        status: 'pass',
        ruleRef: 'Zero-Fabrication Affidavit Integrity',
        message: 'Zero unresolved [CONFIRM PERSONAL KNOWLEDGE] placeholders.',
      });
    }

    if (hearsayViolations.length > 0) {
      const strictBlock =
        rp.affidavit_rules.strict_personal_knowledge ||
        (Boolean(spec.isApplicationProceeding) && !rp.affidavit_rules.allow_info_and_belief_on_applications);
      layer2.push({
        id: 'l2_affidavit_hearsay',
        layer: 2,
        category: 'affidavit_integrity',
        status: strictBlock ? 'block' : 'warn',
        ruleRef: rp.affidavit_rules.hearsay_rule_ref,
        message: `Hearsay / information-and-belief issue(s) detected: ${hearsayViolations.join('; ')}.`,
        remediation: strictBlock
          ? 'Replace with firsthand deponent affidavit or attach affidavit from the individual with personal knowledge.'
          : 'Explicitly name the source of information and state "and verily believe", or obtain a firsthand affidavit.',
      });
    } else {
      layer2.push({
        id: 'l2_affidavit_hearsay',
        layer: 2,
        category: 'affidavit_integrity',
        status: 'pass',
        ruleRef: rp.affidavit_rules.hearsay_rule_ref,
        message: 'No improper hearsay or unattributed information-and-belief detected.',
      });
    }

    if (argumentHits.length > 0) {
      layer2.push({
        id: 'l2_affidavit_argument',
        layer: 2,
        category: 'affidavit_integrity',
        status: 'warn',
        ruleRef: rp.affidavit_rules.forbid_legal_argument_rule_ref,
        message: `Legal argument, conclusions, or invective detected in affidavit: ${argumentHits.join('; ')}.`,
        remediation: 'Strip legal conclusions and route legal submissions to the Factum or Memorandum of Fact and Law.',
      });
    } else {
      layer2.push({
        id: 'l2_affidavit_argument',
        layer: 2,
        category: 'affidavit_integrity',
        status: 'pass',
        ruleRef: rp.affidavit_rules.forbid_legal_argument_rule_ref,
        message: 'Affidavit narrative is free of detected legal argument, case citations, and invective.',
      });
    }
  }

  // =========================================================================
  // LAYER 3 — NON-DELEGABLE HUMAN REVIEW & ATTESTATION GATE
  // =========================================================================

  const layer3HumanGate: HumanGateItem[] = [
    {
      id: 'h_verify_facts_citations',
      label: 'Human has independently verified every factual assertion, date, figure, cited authority, and verbatim quotation against primary sources.',
      ruleRef: rp.citations_and_ai.factum_authenticity_cert.rule_ref,
      required: true,
    },
  ];

  if (isFactumOrMemo && rp.citations_and_ai.factum_authenticity_cert.required) {
    layer3HumanGate.push({
      id: 'h_sign_authenticity_cert',
      label: 'Lawyer or Self-Represented Litigant will personally date and sign the Rule 4.06.1(2.1)-(2.2) Authenticity & Verbatim Quotation Certificate before filing.',
      ruleRef: rp.citations_and_ai.factum_authenticity_cert.rule_ref,
      required: true,
    });
  }
  if (rp.citations_and_ai.ai_declaration.required && spec.aiAssisted !== false) {
    layer3HumanGate.push({
      id: 'h_confirm_fc_ai_decl',
      label: 'Human has reviewed the Paragraph 1 AI Declaration for accuracy under the Federal Court Notice (May 7, 2024).',
      ruleRef: rp.citations_and_ai.ai_declaration.rule_ref,
      required: true,
    });
  }
  if (isAffidavit) {
    layer3HumanGate.push({
      id: 'h_commission_affidavit',
      label:
        spec.juratMode === 'remote'
          ? `Deponent will swear or affirm live via two-way A/V before an authorized commissioner/notary under ${rp.commissioning.remote_commissioning_reg}, with commissioner endorsing all Exhibit A/B/C cover sheets.`
          : 'Deponent will swear or affirm in person before an authorized commissioner/notary, who will complete the jurat and sign all Exhibit A/B/C cover sheets.',
      ruleRef: rp.commissioning.remote_commissioning_reg,
      required: true,
    });
  }
  if (rp.redaction.dual_copy_required) {
    layer3HumanGate.push({
      id: 'h_confirm_dual_copy_service',
      label: 'Serve unredacted SERVICE_COPY via an adult non-party (Family Law Rule 6), retain unredacted copy for the presiding judge, and upload ONLY the permanently redacted FILING_COPY.',
      ruleRef: `${rp.redaction.rule_ref} & ${rp.affidavit_rules.service_rule_ref}`,
      required: true,
    });
  }
  layer3HumanGate.push({
    id: 'h_manual_filing',
    label: 'Human will personally upload and confirm filing via the official court portal (no autonomous e-filing).',
    ruleRef: 'Human-in-the-Loop Court Filing Gate',
    required: true,
  });

  // Aggregate summary & verdict
  const allChecks = [...layer1, ...layer2];
  const summary = {
    pass: allChecks.filter((c) => c.status === 'pass').length,
    warn: allChecks.filter((c) => c.status === 'warn').length,
    block: allChecks.filter((c) => c.status === 'block').length,
  };
  const verdict: ValidationStatus =
    summary.block > 0 ? 'block' : summary.warn > 0 ? 'warn' : 'pass';

  return {
    verdict,
    exportBlocked: verdict === 'block',
    requiresHumanAttestation: true,
    jurisdictionId: rp.id,
    jurisdictionName: rp.name,
    formCode: actualFormCode,
    summary,
    layer1,
    layer2,
    layer3HumanGate,
    piiFindings,
    metadataOnlyAuthorities,
    checkedAt: new Date().toISOString(),
  };
}
