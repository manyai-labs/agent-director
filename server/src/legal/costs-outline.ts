import { buildSimpleDocxBuffer } from './precedents-timeline.js';
import {
  getMatter,
  listMatterParties,
  listMatterTimeEntries,
  recordLegalAudit,
} from './matters.js';
import { getJurisdictionRulepack } from './rulepacks.js';
import { pdfEscapeWinAnsi } from './pdf-winansi.js';

/**
 * Deterministic Ontario Rule 57.01 / Form 57B Costs Outline & Bill of Costs Generator.
 *
 * Security & Compliance Invariants:
 * 1. Strictly single-matter scoped (`matterId` + `userId`).
 * 2. 100% deterministic arithmetic (zero LLM math) across Partial (60%), Substantial (90%),
 *    and Full (100%) Indemnity scales plus taxable/non-taxable disbursements and HST.
 * 3. Suitable for both licensed counsel (full fee docket + disbursements) and self-represented
 *    litigants documenting actual disbursements and preparation time (Fong v. Chan principles).
 */

export type CostsScale = 'partial' | 'substantial' | 'full';

export interface CostsDisbursementInput {
  description: string;
  amountCad: number;
  taxable?: boolean;
}

export interface CostsOutlineInput {
  userId: string;
  matterId: string;
  hourlyRateCad?: number;
  scale?: CostsScale;
  hstRate?: number;
  partySeeking?: string;
  counselName?: string;
  yearOfCall?: string;
  offerToSettleNote?: string;
  disbursements?: CostsDisbursementInput[];
}

export interface CostsLineItem {
  id: string;
  date: string;
  description: string;
  durationMinutes: number;
  hours: number;
  billable: boolean;
  fullFeeCad: number;
  substantialFeeCad: number;
  partialFeeCad: number;
}

export interface CostsScaleTotals {
  scale: CostsScale;
  multiplier: number;
  feesCad: number;
  feesHstCad: number;
  taxableDisbursementsCad: number;
  disbursementsHstCad: number;
  nonTaxableDisbursementsCad: number;
  totalHstCad: number;
  grandTotalCad: number;
}

export interface CostsOutlinePack {
  matterId: string;
  matterTitle: string;
  courtFileNumber: string | null;
  jurisdictionId: string;
  courtName: string;
  formCode: string;
  generatedAt: string;
  partySeeking: string;
  counselName: string;
  yearOfCall: string;
  hourlyRateCad: number;
  selectedScale: CostsScale;
  hstRate: number;
  offerToSettleNote: string | null;
  totalMinutes: number;
  billableMinutes: number;
  billableHours: number;
  nonBillableHours: number;
  lineItems: CostsLineItem[];
  disbursements: {
    description: string;
    amountCad: number;
    taxable: boolean;
    hstCad: number;
    totalCad: number;
  }[];
  scales: {
    partial: CostsScaleTotals;
    substantial: CostsScaleTotals;
    full: CostsScaleTotals;
  };
  rule57Factors: string[];
  disclaimer: string;
}

const SCALE_MULTIPLIERS: Record<CostsScale, number> = {
  partial: 0.6,
  substantial: 0.9,
  full: 1.0,
};

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function fmtCad(n: number): string {
  return `$${round2(n).toFixed(2)}`;
}

export function buildMatterCostsOutline(opts: CostsOutlineInput): CostsOutlinePack {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');

  const rulepack = getJurisdictionRulepack(matter.jurisdiction);
  const parties = listMatterParties(opts.userId, matter.id);
  const entries = listMatterTimeEntries(opts.userId, matter.id);

  const hourlyRateCad = round2(Math.max(0, Math.min(5000, Number(opts.hourlyRateCad ?? 350) || 350)));
  const selectedScale: CostsScale =
    opts.scale === 'substantial' || opts.scale === 'full' ? opts.scale : 'partial';
  const hstRate = Math.max(0, Math.min(0.25, Number(opts.hstRate ?? 0.13)));
  const partySeeking = (opts.partySeeking || '').trim().slice(0, 120) ||
    parties.find((p) => p.role === 'client')?.fullName ||
    'Moving Party';
  const counselName = (opts.counselName || '').trim().slice(0, 120) || '[COUNSEL / SELF-REPRESENTED PARTY]';
  const yearOfCall = (opts.yearOfCall || '').trim().slice(0, 20) || 'N/A';
  const offerToSettleNote = (opts.offerToSettleNote || '').trim().slice(0, 500) || null;

  let totalMinutes = 0;
  let billableMinutes = 0;

  const lineItems: CostsLineItem[] = [...entries]
    .reverse()
    .map((e) => {
      totalMinutes += e.durationMinutes;
      if (e.billable) billableMinutes += e.durationMinutes;
      const hours = round2(e.durationMinutes / 60);
      const fullFee = e.billable ? round2(hours * hourlyRateCad) : 0;
      return {
        id: e.id,
        date: new Date(e.createdAt).toISOString().slice(0, 10),
        description: e.description,
        durationMinutes: e.durationMinutes,
        hours,
        billable: e.billable,
        fullFeeCad: fullFee,
        substantialFeeCad: round2(fullFee * SCALE_MULTIPLIERS.substantial),
        partialFeeCad: round2(fullFee * SCALE_MULTIPLIERS.partial),
      };
    });

  const billableHours = round2(billableMinutes / 60);
  const nonBillableHours = round2((totalMinutes - billableMinutes) / 60);

  const disbursements = (opts.disbursements ?? [])
    .filter((d) => d && String(d.description || '').trim() && Number(d.amountCad) > 0)
    .slice(0, 100)
    .map((d) => {
      const amt = round2(Math.min(1_000_000, Math.max(0, Number(d.amountCad))));
      const taxable = d.taxable !== false;
      const hst = taxable ? round2(amt * hstRate) : 0;
      return {
        description: String(d.description).trim().slice(0, 240),
        amountCad: amt,
        taxable,
        hstCad: hst,
        totalCad: round2(amt + hst),
      };
    });

  const taxableDisb = round2(disbursements.filter((d) => d.taxable).reduce((s, d) => s + d.amountCad, 0));
  const nonTaxableDisb = round2(disbursements.filter((d) => !d.taxable).reduce((s, d) => s + d.amountCad, 0));
  const disbHst = round2(disbursements.reduce((s, d) => s + d.hstCad, 0));

  const computeScale = (scale: CostsScale): CostsScaleTotals => {
    const mult = SCALE_MULTIPLIERS[scale];
    const fees = round2(
      lineItems.reduce((sum, li) => {
        if (scale === 'full') return sum + li.fullFeeCad;
        if (scale === 'substantial') return sum + li.substantialFeeCad;
        return sum + li.partialFeeCad;
      }, 0),
    );
    const feesHst = round2(fees * hstRate);
    const totalHst = round2(feesHst + disbHst);
    const grandTotal = round2(fees + taxableDisb + nonTaxableDisb + totalHst);
    return {
      scale,
      multiplier: mult,
      feesCad: fees,
      feesHstCad: feesHst,
      taxableDisbursementsCad: taxableDisb,
      disbursementsHstCad: disbHst,
      nonTaxableDisbursementsCad: nonTaxableDisb,
      totalHstCad: totalHst,
      grandTotalCad: grandTotal,
    };
  };

  const scales = {
    partial: computeScale('partial'),
    substantial: computeScale('substantial'),
    full: computeScale('full'),
  };

  const pack: CostsOutlinePack = {
    matterId: matter.id,
    matterTitle: matter.title,
    courtFileNumber: matter.courtFileNumber ?? null,
    jurisdictionId: matter.jurisdiction,
    courtName: rulepack?.court_name ?? matter.jurisdiction,
    formCode: matter.jurisdiction.startsWith('ca-on-') ? 'Form 57B (Rule 57.01(6))' : 'Bill of Costs / Costs Outline',
    generatedAt: new Date().toISOString(),
    partySeeking,
    counselName,
    yearOfCall,
    hourlyRateCad,
    selectedScale,
    hstRate,
    offerToSettleNote,
    totalMinutes,
    billableMinutes,
    billableHours,
    nonBillableHours,
    lineItems,
    disbursements,
    scales,
    rule57Factors: [
      'Rule 57.01(1)(0.a)–(0.b): Principle of indemnity & amount an unsuccessful party could reasonably expect to pay.',
      'Rule 57.01(1)(a)–(d): Amount claimed/recovered, apportionment of liability, complexity & importance of issues.',
      'Rule 57.01(1)(e)–(f): Conduct of any party that tended to shorten or unnecessarily lengthen the proceeding.',
      'Rule 49.10: Written Offer to Settle consequences (partial indemnity to offer date, substantial indemnity thereafter).',
      'Self-Represented Litigants (Fong v. Chan, 1999 CanLII 2052 (ON CA)): Disbursements + moderate allowance for lost remunerative time where established.',
    ],
    disclaimer:
      'DRAFT COSTS OUTLINE — Verify all time dockets, hourly rates, HST registration status, disbursement receipts, and Rule 49 offers before signing the Form 57B Lawyer / Party Certificate.',
  };

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:costs_outline_generated',
    detail: {
      scale: selectedScale,
      billableHours,
      disbursementCount: disbursements.length,
      selectedGrandTotalCad: scales[selectedScale].grandTotalCad,
    },
  });

  return pack;
}

export function exportCostsOutlineDocx(pack: CostsOutlinePack): Buffer {
  const rows: string[][] = [];

  rows.push([
    'SUMMARY',
    'Scale Comparison',
    `Partial (60%): ${fmtCad(pack.scales.partial.grandTotalCad)} | Substantial (90%): ${fmtCad(pack.scales.substantial.grandTotalCad)} | Full (100%): ${fmtCad(pack.scales.full.grandTotalCad)} (incl. ${(pack.hstRate * 100).toFixed(0)}% HST)`,
  ]);
  rows.push([
    'COUNSEL / PARTY',
    `${pack.partySeeking}`,
    `${pack.counselName} (Year of Call: ${pack.yearOfCall}) · Full Rate: ${fmtCad(pack.hourlyRateCad)}/hr · Billable: ${pack.billableHours.toFixed(2)} hrs`,
  ]);

  if (pack.offerToSettleNote) {
    rows.push(['RULE 49 OFFER', 'Offer to Settle', pack.offerToSettleNote]);
  }

  for (const li of pack.lineItems) {
    rows.push([
      `FEE (${li.date})`,
      `${li.hours.toFixed(2)} hrs${li.billable ? '' : ' [Non-billable]'}`,
      `${li.description} — Partial: ${fmtCad(li.partialFeeCad)} | Substantial: ${fmtCad(li.substantialFeeCad)} | Full: ${fmtCad(li.fullFeeCad)}`,
    ]);
  }

  for (const d of pack.disbursements) {
    rows.push([
      'DISBURSEMENT',
      d.taxable ? 'Taxable (+HST)' : 'Exempt (No HST)',
      `${d.description} — Base: ${fmtCad(d.amountCad)} + HST ${fmtCad(d.hstCad)} = ${fmtCad(d.totalCad)}`,
    ]);
  }

  const sel = pack.scales[pack.selectedScale];
  rows.push([
    `TOTAL (${pack.selectedScale.toUpperCase()})`,
    `Fees ${fmtCad(sel.feesCad)} + Disb ${fmtCad(sel.taxableDisbursementsCad + sel.nonTaxableDisbursementsCad)}`,
    `HST (${(pack.hstRate * 100).toFixed(0)}%): ${fmtCad(sel.totalHstCad)} | GRAND TOTAL: ${fmtCad(sel.grandTotalCad)}`,
  ]);

  for (const f of pack.rule57Factors) {
    rows.push(['RULE 57.01', 'Statutory Factor', f]);
  }
  rows.push([
    'CERTIFICATE',
    'Signature Required',
    'I certify that the hours and disbursements claimed in this Costs Outline were actually spent/incurred. Date: __________  Signature: ________________________',
  ]);

  const subtitle = `${pack.formCode} · ${pack.courtName}${pack.courtFileNumber ? ` · File No. ${pack.courtFileNumber}` : ''} · Seeking: ${pack.partySeeking}`;
  return buildSimpleDocxBuffer(
    `Costs Outline (${pack.formCode}) — ${pack.matterTitle}`,
    subtitle,
    ['Category', 'Metric / Basis', 'Details & Amounts (CAD)'],
    rows,
  );
}

function pdfEsc(raw: string): string {
  return raw
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrap(line: string, maxChars = 88): string[] {
  if (!line.trim()) return [''];
  const words = line.split(/\s+/);
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    if (!cur) cur = w;
    else if (cur.length + 1 + w.length <= maxChars) cur += ` ${w}`;
    else {
      out.push(cur);
      cur = w;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function exportCostsOutlinePdf(pack: CostsOutlinePack): Buffer {
  const lines: string[] = [
    `${pack.formCode.toUpperCase()} — COSTS OUTLINE`,
    `Court: ${pack.courtName}${pack.courtFileNumber ? ` | Court File No.: ${pack.courtFileNumber}` : ''}`,
    `Matter: ${pack.matterTitle}`,
    `Party Seeking Costs: ${pack.partySeeking} | Counsel/Party: ${pack.counselName} (Call: ${pack.yearOfCall})`,
    `Full Rate: ${fmtCad(pack.hourlyRateCad)}/hr | Billable Hours: ${pack.billableHours.toFixed(2)} | HST: ${(pack.hstRate * 100).toFixed(0)}%`,
    '',
    'PART I — SUMMARY OF COSTS BY SCALE (CAD)',
    `  Partial Indemnity (60%):     Fees ${fmtCad(pack.scales.partial.feesCad)} + Disb ${fmtCad(pack.scales.partial.taxableDisbursementsCad + pack.scales.partial.nonTaxableDisbursementsCad)} + HST ${fmtCad(pack.scales.partial.totalHstCad)} = ${fmtCad(pack.scales.partial.grandTotalCad)}`,
    `  Substantial Indemnity (90%): Fees ${fmtCad(pack.scales.substantial.feesCad)} + Disb ${fmtCad(pack.scales.substantial.taxableDisbursementsCad + pack.scales.substantial.nonTaxableDisbursementsCad)} + HST ${fmtCad(pack.scales.substantial.totalHstCad)} = ${fmtCad(pack.scales.substantial.grandTotalCad)}`,
    `  Full Indemnity (100%):       Fees ${fmtCad(pack.scales.full.feesCad)} + Disb ${fmtCad(pack.scales.full.taxableDisbursementsCad + pack.scales.full.nonTaxableDisbursementsCad)} + HST ${fmtCad(pack.scales.full.totalHstCad)} = ${fmtCad(pack.scales.full.grandTotalCad)}`,
    '',
    'PART II — FEE DOCKET ENTRIES',
  ];

  if (pack.lineItems.length === 0) {
    lines.push('  (No time entries recorded yet in Time Log.)');
  } else {
    for (const li of pack.lineItems) {
      lines.push(
        `  [${li.date}] ${li.hours.toFixed(2)} hrs${li.billable ? '' : ' (Non-billable)'} — ${li.description} | Partial ${fmtCad(li.partialFeeCad)} / Sub ${fmtCad(li.substantialFeeCad)} / Full ${fmtCad(li.fullFeeCad)}`,
      );
    }
  }

  lines.push('', 'PART III — DISBURSEMENTS');
  if (pack.disbursements.length === 0) {
    lines.push('  (No disbursements claimed.)');
  } else {
    for (const d of pack.disbursements) {
      lines.push(
        `  - ${d.description}: ${fmtCad(d.amountCad)} ${d.taxable ? `(+HST ${fmtCad(d.hstCad)} = ${fmtCad(d.totalCad)})` : '(HST-exempt)'}`,
      );
    }
  }

  if (pack.offerToSettleNote) {
    lines.push('', 'PART IV — RULE 49 OFFER TO SETTLE', `  ${pack.offerToSettleNote}`);
  }

  lines.push('', 'PART V — RULE 57.01 FACTORS & CERTIFICATE');
  for (const f of pack.rule57Factors) {
    lines.push(`  - ${f}`);
  }
  lines.push(
    '',
    pack.disclaimer,
    'Date: _____________________   Signature of Lawyer / Party: ___________________________',
  );

  const wrapped: string[] = [];
  for (const l of lines) wrapped.push(...wrap(l, 88));

  const linesPerPage = 48;
  const pages: string[][] = [];
  for (let i = 0; i < wrapped.length; i += linesPerPage) pages.push(wrapped.slice(i, i + linesPerPage));
  if (pages.length === 0) pages.push(['Form 57B Costs Outline']);

  const objs: string[] = [];
  const pageObjNums = pages.map((_, i) => 5 + i * 2);
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

  for (let p = 0; p < pages.length; p++) {
    const contentObjNum = 6 + p * 2;
    const cmds: string[] = [
      'BT',
      '/F2 10 Tf',
      '54 756 Td',
      `(${pdfEscapeWinAnsi(`${pack.formCode} — ${pack.matterTitle.slice(0, 52)}  |  Page ${p + 1} of ${pages.length}`)}) Tj`,
      '/F1 9.5 Tf',
      '0 -20 Td',
    ];
    for (const ln of pages[p]) {
      if (/^(PART\s+[IVX]+|FORM\s+57B|BILL\s+OF\s+COSTS)/i.test(ln)) {
        cmds.push(`/F2 10 Tf (${pdfEscapeWinAnsi(ln)}) Tj /F1 9.5 Tf 0 -14 Td`);
      } else {
        cmds.push(`(${pdfEscapeWinAnsi(ln)}) Tj 0 -14 Td`);
      }
    }
    cmds.push('ET');
    const body = cmds.join('\n');
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjNum} 0 R >>`,
    );
    objs.push(`<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`);
  }

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary')];
  let offset = chunks[0].length;
  const offsets: number[] = [0];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(offset);
    const entry = Buffer.from(`${i + 1} 0 obj\n${objs[i]}\nendobj\n`, 'binary');
    chunks.push(entry);
    offset += entry.length;
  }
  const xrefStart = offset;
  const xref = [`xref`, `0 ${objs.length + 1}`, `0000000000 65535 f `];
  for (let i = 1; i < offsets.length; i++) xref.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `);
  xref.push(`trailer`, `<< /Size ${objs.length + 1} /Root 1 0 R >>`, `startxref`, String(xrefStart), `%%EOF`, ``);
  chunks.push(Buffer.from(xref.join('\n'), 'binary'));
  return Buffer.concat(chunks);
}
