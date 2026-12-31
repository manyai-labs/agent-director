/**
 * Pure-TypeScript WinAnsi (CP1252) PDF text renderer for Canadian bilingual (English + Quebec French)
 * legal exports (Invoices, Form 57B Costs Outlines, Hearing Prep Packs, Trust Journals, Redlines).
 *
 * Ensures French diacritics (`é, è, ê, ë, à, â, ç, ô, û, ù, î, ï, œ, Œ, «, »`), Canadian typographic
 * punctuation (`—`, `–`, `’`, `“`, `”`, `•`), and section symbols (`§`) render cleanly in standard
 * Base14 Type1 PDF fonts with `/Encoding /WinAnsiEncoding` and extract intact via `pdftotext`.
 */

const CP1252_EXTRA: Readonly<Record<number, number>> = {
  0x20ac: 0x80, // €
  0x201a: 0x82, // ‚
  0x0192: 0x83, // ƒ
  0x201e: 0x84, // „
  0x2026: 0x85, // …
  0x2020: 0x86, // †
  0x2021: 0x87, // ‡
  0x02c6: 0x88, // ˆ
  0x2030: 0x89, // ‰
  0x0160: 0x8a, // Š
  0x2039: 0x8b, // ‹
  0x0152: 0x8c, // Œ
  0x017d: 0x8e, // Ž
  0x2018: 0x91, // ‘
  0x2019: 0x92, // ’
  0x201c: 0x93, // “
  0x201d: 0x94, // ”
  0x2022: 0x95, // •
  0x2013: 0x96, // –
  0x2014: 0x97, // —
  0x02dc: 0x98, // ˜
  0x2122: 0x99, // ™
  0x0161: 0x9a, // š
  0x203a: 0x9b, // ›
  0x0153: 0x9c, // œ
  0x017e: 0x9e, // ž
  0x0178: 0x9f, // Ÿ
};

/**
 * Encode a Unicode string into a PDF literal string using CP1252 (WinAnsiEncoding) octal escapes
 * for bytes >= 0x80 and standard PDF escapes for `(`, `)`, and `\`.
 */
export function pdfEscapeWinAnsi(input: string): string {
  const normalized = String(input ?? '').normalize('NFC');
  let out = '';
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0x20;
    if (code === 0x5c) {
      out += '\\\\';
    } else if (code === 0x28) {
      out += '\\(';
    } else if (code === 0x29) {
      out += '\\)';
    } else if (code >= 0x20 && code <= 0x7e) {
      out += ch;
    } else if (code >= 0xa0 && code <= 0xff) {
      out += `\\${code.toString(8).padStart(3, '0')}`;
    } else if (CP1252_EXTRA[code] !== undefined) {
      out += `\\${CP1252_EXTRA[code].toString(8).padStart(3, '0')}`;
    } else if (code === 0x09) {
      out += '  ';
    } else if (code === 0x0a || code === 0x0d) {
      out += ' ';
    } else {
      const fallback = ch.normalize('NFKD').replace(/[^\x20-\x7e]/g, '');
      out += fallback || '?';
    }
  }
  return out;
}

export interface WinAnsiPdfLine {
  text: string;
  bold?: boolean;
  size?: number;
  colorRgb?: [number, number, number];
}

export function renderWinAnsiPdf(
  lines: (string | WinAnsiPdfLine)[],
  opts: {
    baseFont?: 'Helvetica' | 'Courier' | 'Times-Roman';
    boldFont?: 'Helvetica-Bold' | 'Courier-Bold' | 'Times-Bold';
    defaultSize?: number;
    lineHeight?: number;
    maxCharsPerLine?: number;
    linesPerPage?: number;
    fallbackTitle?: string;
  } = {},
): Buffer {
  const baseFont = opts.baseFont ?? 'Helvetica';
  const boldFont =
    opts.boldFont ??
    (baseFont === 'Courier' ? 'Courier-Bold' : baseFont === 'Times-Roman' ? 'Times-Bold' : 'Helvetica-Bold');
  const defaultSize = opts.defaultSize ?? 10;
  const lineHeight = opts.lineHeight ?? 14;
  const maxChars = opts.maxCharsPerLine ?? 88;
  const perPage = opts.linesPerPage ?? 48;

  const normalizedLines: WinAnsiPdfLine[] = [];
  for (const raw of lines) {
    const item: WinAnsiPdfLine = typeof raw === 'string' ? { text: raw } : raw;
    const text = item.text ?? '';
    if (text.length <= maxChars) {
      normalizedLines.push(item);
      continue;
    }
    let rem = text;
    let first = true;
    while (rem.length > maxChars) {
      let cut = rem.lastIndexOf(' ', maxChars);
      if (cut < Math.floor(maxChars * 0.45)) cut = maxChars;
      normalizedLines.push({
        ...item,
        text: first ? rem.slice(0, cut) : `  ${rem.slice(0, cut)}`,
      });
      rem = rem.slice(cut).trimStart();
      first = false;
    }
    if (rem) {
      normalizedLines.push({ ...item, text: first ? rem : `  ${rem}` });
    }
  }

  const pages: WinAnsiPdfLine[][] = [];
  for (let i = 0; i < normalizedLines.length; i += perPage) {
    pages.push(normalizedLines.slice(i, i + perPage));
  }
  if (pages.length === 0) {
    pages.push([{ text: opts.fallbackTitle ?? 'DOCUMENT', bold: true, size: 12 }]);
  }

  const objects: string[] = [];
  const addObj = (body: string) => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObj('');
  const pagesId = addObj('');
  const f1Id = addObj(`<< /Type /Font /Subtype /Type1 /BaseFont /${baseFont} /Encoding /WinAnsiEncoding >>`);
  const f2Id = addObj(`<< /Type /Font /Subtype /Type1 /BaseFont /${boldFont} /Encoding /WinAnsiEncoding >>`);
  const pageIds: number[] = [];

  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const pLines = pages[pIdx];
    const cmds: string[] = ['BT'];
    let y = 744;
    for (const ln of pLines) {
      const sz = ln.size ?? defaultSize;
      const fontRef = ln.bold ? '/F2' : '/F1';
      if (ln.colorRgb) {
        cmds.push(`${ln.colorRgb[0].toFixed(3)} ${ln.colorRgb[1].toFixed(3)} ${ln.colorRgb[2].toFixed(3)} rg`);
      } else {
        cmds.push('0 0 0 rg');
      }
      cmds.push(`${fontRef} ${sz} Tf`);
      cmds.push(`1 0 0 1 54 ${y} Tm`);
      cmds.push(`(${pdfEscapeWinAnsi(ln.text)}) Tj`);
      y -= Math.max(lineHeight, sz + 3);
    }
    cmds.push('0.45 0.45 0.45 rg');
    cmds.push('/F1 8 Tf');
    cmds.push('1 0 0 1 54 32 Tm');
    cmds.push(`(${pdfEscapeWinAnsi(`Page ${pIdx + 1} of ${pages.length}`)}) Tj`);
    cmds.push('ET');

    const stream = cmds.join('\n');
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${f1Id} 0 R /F2 ${f2Id} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary')];
  const offsets: number[] = [0];
  let byteLen = chunks[0].length;
  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteLen);
    const block = Buffer.from(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`, 'latin1');
    chunks.push(block);
    byteLen += block.length;
  }
  const xrefStart = byteLen;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  xrefLines.push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  chunks.push(Buffer.from(xrefLines.join(''), 'latin1'));
  return Buffer.concat(chunks);
}
