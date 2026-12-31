/**
 * Deterministic Legal Draft Redline Diff Engine (`redline-diff.ts`).
 *
 * Compares two versions of a court draft, settlement agreement, or proposed order (either
 * pasted text or matter-scoped text/markdown/DOCX artifacts), producing:
 * - Structured line/word diff hunks (`equal`, `insert`, `delete`) with summary stats.
 * - Tracked-change-style OOXML `.docx` (red strikethrough deletions + green underlined insertions).
 * - Bilingual WinAnsi `.pdf` with color-coded deletion/insertion lines.
 */

import zlib from 'node:zlib';
import { renderWinAnsiPdf, type WinAnsiPdfLine } from './pdf-winansi.js';

export type RedlineOp = 'equal' | 'insert' | 'delete';

export interface RedlineSegment {
  op: RedlineOp;
  text: string;
}

export interface RedlineLine {
  kind: 'equal' | 'added' | 'removed' | 'modified';
  oldLineNumber: number | null;
  newLineNumber: number | null;
  segments: RedlineSegment[];
}

export interface RedlineDiffResult {
  title: string;
  originalLabel: string;
  revisedLabel: string;
  stats: {
    totalLines: number;
    addedLines: number;
    removedLines: number;
    modifiedLines: number;
    unchangedLines: number;
    addedWords: number;
    removedWords: number;
  };
  lines: RedlineLine[];
}

const MAX_DIFF_TOKENS = 1800;

function lcsDiff<T>(a: T[], b: T[]): { op: RedlineOp; item: T }[] {
  const n = a.length;
  const m = b.length;
  if (n * m > MAX_DIFF_TOKENS * MAX_DIFF_TOKENS) {
    // Bounded fallback on huge documents to guarantee sub-50ms execution
    return [
      ...a.map((item) => ({ op: 'delete' as const, item })),
      ...b.map((item) => ({ op: 'insert' as const, item })),
    ];
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }
  const out: { op: RedlineOp; item: T }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: 'equal', item: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ op: 'delete', item: a[i] });
      i++;
    } else {
      out.push({ op: 'insert', item: b[j] });
      j++;
    }
  }
  while (i < n) out.push({ op: 'delete', item: a[i++] });
  while (j < m) out.push({ op: 'insert', item: b[j++] });
  return out;
}

function diffWords(oldLine: string, newLine: string): RedlineSegment[] {
  const a = oldLine.split(/(\s+)/).filter((t) => t.length > 0);
  const b = newLine.split(/(\s+)/).filter((t) => t.length > 0);
  const raw = lcsDiff(a, b);
  const merged: RedlineSegment[] = [];
  for (const step of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.op === step.op) prev.text += step.item;
    else merged.push({ op: step.op, text: step.item });
  }
  return merged;
}

function countWords(s: string): number {
  const trimmed = s.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function computeRedlineDiff(opts: {
  title?: string;
  originalLabel?: string;
  revisedLabel?: string;
  originalText: string;
  revisedText: string;
}): RedlineDiffResult {
  const oldLines = opts.originalText.replace(/\r\n?/g, '\n').split('\n');
  const newLines = opts.revisedText.replace(/\r\n?/g, '\n').split('\n');
  const lineSteps = lcsDiff(oldLines, newLines);

  const lines: RedlineLine[] = [];
  let oldNum = 1;
  let newNum = 1;
  let addedLines = 0;
  let removedLines = 0;
  let modifiedLines = 0;
  let unchangedLines = 0;
  let addedWords = 0;
  let removedWords = 0;

  let idx = 0;
  while (idx < lineSteps.length) {
    const cur = lineSteps[idx];
    if (cur.op === 'equal') {
      lines.push({
        kind: 'equal',
        oldLineNumber: oldNum++,
        newLineNumber: newNum++,
        segments: [{ op: 'equal', text: cur.item }],
      });
      unchangedLines++;
      idx++;
      continue;
    }

    // Collect contiguous delete + insert blocks and pair them as inline word-level modifications
    const dels: string[] = [];
    const ins: string[] = [];
    while (idx < lineSteps.length && lineSteps[idx].op === 'delete') {
      dels.push(lineSteps[idx++].item);
    }
    while (idx < lineSteps.length && lineSteps[idx].op === 'insert') {
      ins.push(lineSteps[idx++].item);
    }

    const pairCount = Math.min(dels.length, ins.length);
    for (let k = 0; k < pairCount; k++) {
      const segs = diffWords(dels[k], ins[k]);
      for (const s of segs) {
        if (s.op === 'insert') addedWords += countWords(s.text);
        else if (s.op === 'delete') removedWords += countWords(s.text);
      }
      lines.push({
        kind: 'modified',
        oldLineNumber: oldNum++,
        newLineNumber: newNum++,
        segments: segs,
      });
      modifiedLines++;
    }
    for (let k = pairCount; k < dels.length; k++) {
      removedWords += countWords(dels[k]);
      lines.push({
        kind: 'removed',
        oldLineNumber: oldNum++,
        newLineNumber: null,
        segments: [{ op: 'delete', text: dels[k] }],
      });
      removedLines++;
    }
    for (let k = pairCount; k < ins.length; k++) {
      addedWords += countWords(ins[k]);
      lines.push({
        kind: 'added',
        oldLineNumber: null,
        newLineNumber: newNum++,
        segments: [{ op: 'insert', text: ins[k] }],
      });
      addedLines++;
    }
  }

  return {
    title: (opts.title?.trim() || 'Legal Draft Redline Comparison').slice(0, 160),
    originalLabel: (opts.originalLabel?.trim() || 'Original Draft').slice(0, 80),
    revisedLabel: (opts.revisedLabel?.trim() || 'Revised Draft').slice(0, 80),
    stats: {
      totalLines: lines.length,
      addedLines,
      removedLines,
      modifiedLines,
      unchangedLines,
      addedWords,
      removedWords,
    },
    lines,
  };
}

function escXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries: { name: string; data: Buffer }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const compressed = zlib.deflateRawSync(e.data);
    const crc = crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compressed.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, compressed);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compressed.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + compressed.length;
  }
  const cdSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/** Export tracked-change-style OOXML `.docx` (red strikethrough deletions, green underlined insertions). */
export function exportRedlineDocx(diff: RedlineDiffResult): Buffer {
  const headerP = [
    `<w:p><w:r><w:rPr><w:b/><w:sz w:val="28"/></w:rPr><w:t>${escXml(diff.title)}</w:t></w:r></w:p>`,
    `<w:p><w:r><w:rPr><w:color w:val="4B5563"/><w:sz w:val="18"/></w:rPr><w:t>${escXml(
      `Comparing "${diff.originalLabel}" → "${diff.revisedLabel}" · +${diff.stats.addedWords} words / -${diff.stats.removedWords} words (${diff.stats.modifiedLines} modified, ${diff.stats.addedLines} added, ${diff.stats.removedLines} removed lines)`,
    )}</w:t></w:r></w:p>`,
  ];

  const bodyPs = diff.lines.map((ln) => {
    const runs = ln.segments
      .map((s) => {
        if (s.op === 'delete') {
          return `<w:r><w:rPr><w:strike/><w:color w:val="B91C1C"/></w:rPr><w:t xml:space="preserve">${escXml(s.text)}</w:t></w:r>`;
        }
        if (s.op === 'insert') {
          return `<w:r><w:rPr><w:u w:val="single"/><w:color w:val="15803D"/></w:rPr><w:t xml:space="preserve">${escXml(s.text)}</w:t></w:r>`;
        }
        return `<w:r><w:t xml:space="preserve">${escXml(s.text)}</w:t></w:r>`;
      })
      .join('');
    return `<w:p>${runs || '<w:r><w:t></w:t></w:r>'}</w:p>`;
  });

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${headerP.join('\n    ')}
    ${bodyPs.join('\n    ')}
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

  return buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rels, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
  ]);
}

/** Export color-coded bilingual WinAnsi PDF redline comparison. */
export function exportRedlinePdf(diff: RedlineDiffResult): Buffer {
  const pdfLines: WinAnsiPdfLine[] = [
    { text: diff.title, bold: true, size: 12 },
    {
      text: `Comparing "${diff.originalLabel}" -> "${diff.revisedLabel}" | +${diff.stats.addedWords} / -${diff.stats.removedWords} words`,
      size: 9,
      colorRgb: [0.3, 0.3, 0.3],
    },
    { text: 'Legend: [- deleted -] in red | [+ inserted +] in green', size: 8.5, colorRgb: [0.35, 0.35, 0.35] },
    { text: '------------------------------------------------------------------------------------' },
  ];

  for (const ln of diff.lines) {
    if (ln.kind === 'equal') {
      pdfLines.push({ text: `  ${ln.segments.map((s) => s.text).join('')}` });
    } else if (ln.kind === 'removed') {
      pdfLines.push({
        text: `- ${ln.segments.map((s) => s.text).join('')}`,
        colorRgb: [0.72, 0.11, 0.11],
      });
    } else if (ln.kind === 'added') {
      pdfLines.push({
        text: `+ ${ln.segments.map((s) => s.text).join('')}`,
        colorRgb: [0.08, 0.5, 0.24],
      });
    } else {
      const rendered = ln.segments
        .map((s) => (s.op === 'delete' ? `[-${s.text}-]` : s.op === 'insert' ? `[+${s.text}+]` : s.text))
        .join('');
      pdfLines.push({ text: `~ ${rendered}`, colorRgb: [0.12, 0.25, 0.55] });
    }
  }

  return renderWinAnsiPdf(pdfLines, {
    baseFont: 'Helvetica',
    boldFont: 'Helvetica-Bold',
    defaultSize: 9.5,
    lineHeight: 13.5,
    maxCharsPerLine: 88,
    linesPerPage: 48,
    fallbackTitle: diff.title,
  });
}
