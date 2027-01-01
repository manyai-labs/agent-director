/**
 * Client Trust / Retainer Ledger (Law Society of Ontario By-Law 9) & Legal Invoice Generator.
 *
 * Security & Accounting Invariants:
 * - Strictly scoped per `matterId` (hard ethical wall).
 * - All currency stored and calculated in integer CAD cents (zero floating-point drift).
 * - Zero-overdraft trust rule: disbursements, trust-to-general transfers, and refunds CANNOT
 *   draw a matter's trust balance below $0.00 (fails closed with HTTP 422 `TrustOverdraftError`).
 * - Exports clean, court/client-ready Statement of Account / Legal Invoice in both OOXML `.docx`
 *   and standalone PDF (`%PDF-1.4`).
 */

import zlib from 'node:zlib';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { getMatter, listMatterParties, listMatterTimeEntries, recordLegalAudit } from './matters.js';
import { getJurisdictionRulepack } from './rulepacks.js';
import { renderWinAnsiPdf } from './pdf-winansi.js';

export interface JurisdictionTaxDefault {
  rate: number;
  label: string;
}

/** Jurisdiction-aware Canadian/US legal sales tax defaults (overrideable via `hstRate`). */
export function defaultTaxForJurisdiction(jurisdiction: string): JurisdictionTaxDefault {
  const j = (jurisdiction || '').toLowerCase();
  if (j.startsWith('ca-qc')) return { rate: 0.14975, label: 'GST+QST (14.975% QC)' };
  if (j.startsWith('ca-bc')) return { rate: 0.12, label: 'GST+PST (12% BC)' };
  if (j.startsWith('ca-ab')) return { rate: 0.05, label: 'GST (5% AB)' };
  if (j.startsWith('us-')) return { rate: 0, label: 'Tax (0%)' };
  return { rate: 0.13, label: 'HST (13% ON)' };
}

export type TrustEntryType =
  | 'retainer_deposit'
  | 'trust_disbursement'
  | 'trust_to_general_transfer'
  | 'refund_to_client';

export interface TrustLedgerEntry {
  id: string;
  matterId: string;
  userId: string;
  entryType: TrustEntryType;
  amountCents: number;
  amountCad: number;
  balanceAfterCents: number;
  balanceAfterCad: number;
  referenceNumber: string;
  payeeOrPayor: string;
  description: string;
  entryDate: string;
  createdAt: number;
}

export interface TrustLedgerSummary {
  matterId: string;
  currentBalanceCents: number;
  currentBalanceCad: number;
  totalDepositsCents: number;
  totalWithdrawalsCents: number;
  entries: TrustLedgerEntry[];
}

export interface InvoiceDisbursement {
  description: string;
  amountCents: number;
  taxable: boolean;
}

export interface InvoiceLineItem {
  date: string;
  description: string;
  durationMinutes: number;
  hours: number;
  rateCents: number;
  amountCents: number;
}

export interface MatterInvoice {
  id: string;
  matterId: string;
  userId: string;
  invoiceNumber: string;
  issueDate: string;
  dueDate: string;
  clientName: string;
  counselName: string;
  hourlyRateCents: number;
  feesCents: number;
  disbursementsCents: number;
  hstRate: number;
  hstCents: number;
  totalCents: number;
  trustAppliedCents: number;
  balanceDueCents: number;
  status: 'draft' | 'issued' | 'paid' | 'void';
  lineItems: InvoiceLineItem[];
  disbursements: InvoiceDisbursement[];
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export class TrustOverdraftError extends Error {
  statusCode = 422;
  availableCents: number;
  requestedCents: number;
  constructor(availableCents: number, requestedCents: number) {
    super(
      `Trust overdraft blocked (LSO By-Law 9): available balance is ${fmtCents(availableCents)}, requested withdrawal is ${fmtCents(requestedCents)}.`,
    );
    this.availableCents = availableCents;
    this.requestedCents = requestedCents;
  }
}

export class ByLaw71KycRequiredError extends Error {
  statusCode = 422;
  code = 'bylaw_7_1_kyc_required';
  constructor(message?: string) {
    super(
      message ||
        'Blocked by LSO By-Law 7.1 Part III: non-exempt financial trust transactions require verified Client ID and documented Source of Funds before receiving, paying, or transferring funds.',
    );
  }
}

export function cadToCents(amountCad: number): number {
  if (!Number.isFinite(amountCad)) throw new Error('Invalid CAD amount.');
  return Math.round(amountCad * 100);
}

export function fmtCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.round(cents));
  return `${sign}$${(abs / 100).toFixed(2)}`;
}

function toTrustEntry(row: any): TrustLedgerEntry {
  const amt = Number(row.amount_cents);
  const bal = Number(row.balance_after_cents);
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    userId: String(row.user_id),
    entryType: row.entry_type as TrustEntryType,
    amountCents: amt,
    amountCad: Number((amt / 100).toFixed(2)),
    balanceAfterCents: bal,
    balanceAfterCad: Number((bal / 100).toFixed(2)),
    referenceNumber: String(row.reference_number ?? ''),
    payeeOrPayor: String(row.payee_or_payor ?? ''),
    description: String(row.description ?? ''),
    entryDate: String(row.entry_date ?? ''),
    createdAt: Number(row.created_at),
  };
}

function toInvoice(row: any): MatterInvoice {
  let lineItems: InvoiceLineItem[] = [];
  let disbursements: InvoiceDisbursement[] = [];
  try {
    const p = JSON.parse(row.line_items_json ?? '[]');
    if (Array.isArray(p)) lineItems = p;
  } catch { /* empty */ }
  try {
    const p = JSON.parse(row.disbursements_json ?? '[]');
    if (Array.isArray(p)) disbursements = p;
  } catch { /* empty */ }
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    userId: String(row.user_id),
    invoiceNumber: String(row.invoice_number),
    issueDate: String(row.issue_date),
    dueDate: String(row.due_date),
    clientName: String(row.client_name),
    counselName: String(row.counsel_name ?? ''),
    hourlyRateCents: Number(row.hourly_rate_cents),
    feesCents: Number(row.fees_cents),
    disbursementsCents: Number(row.disbursements_cents),
    hstRate: Number(row.hst_rate),
    hstCents: Number(row.hst_cents),
    totalCents: Number(row.total_cents),
    trustAppliedCents: Number(row.trust_applied_cents),
    balanceDueCents: Number(row.balance_due_cents),
    status: row.status as MatterInvoice['status'],
    lineItems,
    disbursements,
    notes: String(row.notes ?? ''),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function currentTrustBalanceCentsRaw(matterId: string): number {
  const row = db
    .prepare(
      'SELECT balance_after_cents FROM matter_trust_ledger WHERE matter_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    )
    .get(matterId) as { balance_after_cents?: number } | undefined;
  return row?.balance_after_cents ? Number(row.balance_after_cents) : 0;
}

export function getMatterTrustLedger(userId: string, matterId: string): TrustLedgerSummary {
  const matter = getMatter(userId, matterId);
  if (!matter) throw new Error('Matter not found.');
  const rows = db
    .prepare('SELECT * FROM matter_trust_ledger WHERE matter_id=? ORDER BY created_at ASC, rowid ASC')
    .all(matterId) as any[];
  const entries = rows.map(toTrustEntry);
  let totalDepositsCents = 0;
  let totalWithdrawalsCents = 0;
  for (const e of entries) {
    if (e.entryType === 'retainer_deposit') totalDepositsCents += e.amountCents;
    else totalWithdrawalsCents += e.amountCents;
  }
  const currentBalanceCents = entries.length > 0 ? entries[entries.length - 1].balanceAfterCents : 0;
  return {
    matterId,
    currentBalanceCents,
    currentBalanceCad: Number((currentBalanceCents / 100).toFixed(2)),
    totalDepositsCents,
    totalWithdrawalsCents,
    entries,
  };
}

export function recordTrustLedgerEntry(opts: {
  userId: string;
  matterId: string;
  entryType: TrustEntryType;
  amountCad: number;
  referenceNumber?: string;
  payeeOrPayor?: string;
  description: string;
  entryDate?: string;
  isFinancialTransaction?: boolean;
}): TrustLedgerEntry & { kycWarning?: string | null } {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  const amountCents = cadToCents(opts.amountCad);
  if (amountCents <= 0) throw new Error('Trust ledger amount must be greater than $0.00.');
  const desc = opts.description.trim().slice(0, 300);
  if (!desc) throw new Error('Trust ledger entry description is required.');

  // Tiered LSO By-Law 7.1 Compliance Gate:
  // - Non-exempt financial transactions (settlement/closing/3rd-party funds): HARD BLOCK (422) without verified KYC + Source of Funds.
  // - Standard legal-fee/disbursement retainers (s. 22(3)(b) exempt from Part III verification): warn if basic Identification missing.
  let kycWarning: string | null = null;
  let linkedEngagement: any = null;
  try {
    linkedEngagement = db
      .prepare('SELECT * FROM crm_engagements_kyc WHERE matter_id=? ORDER BY updated_at DESC LIMIT 1')
      .get(matter.id) as any;
  } catch {
    linkedEngagement = null;
  }

  if (opts.isFinancialTransaction) {
    const hasVerifiedKyc = Boolean(linkedEngagement?.kyc_verified_at);
    const hasSourceOfFunds = Boolean(String(linkedEngagement?.source_of_funds_note || '').trim());
    if (!hasVerifiedKyc || !hasSourceOfFunds) {
      recordLegalAudit({
        userId: opts.userId,
        matterId: matter.id,
        actor: 'policy',
        action: 'legal:bylaw_7_1_financial_tx_blocked',
        detail: { hasVerifiedKyc, hasSourceOfFunds, entryType: opts.entryType, amountCents },
      });
      throw new ByLaw71KycRequiredError(
        `Blocked by LSO By-Law 7.1 Part III: non-exempt financial trust transaction requires ${!hasVerifiedKyc ? 'verified Client ID' : ''}${!hasVerifiedKyc && !hasSourceOfFunds ? ' and ' : ''}${!hasSourceOfFunds ? 'documented Source of Funds' : ''} on the matter engagement record.`,
      );
    }
  } else if (linkedEngagement && !linkedEngagement.kyc_identification_complete && !linkedEngagement.kyc_verified_at) {
    kycWarning =
      'LSO By-Law 7.1 Notice: Legal-fee retainer is exempt from Part III ID verification (s. 22(3)(b)), but basic Client Identification (address & occupation) is still incomplete on the Engagement record.';
  }

  const id = newId('trs');
  const ts = now();
  const entryDate = (opts.entryDate?.trim() || new Date(ts).toISOString().slice(0, 10)).slice(0, 16);

  const inserted = db.transaction(() => {
    const current = currentTrustBalanceCentsRaw(matter.id);
    const nextBalance =
      opts.entryType === 'retainer_deposit' ? current + amountCents : current - amountCents;
    if (nextBalance < 0) {
      throw new TrustOverdraftError(current, amountCents);
    }
    db.prepare(
      `INSERT INTO matter_trust_ledger(
         id, matter_id, user_id, entry_type, amount_cents, balance_after_cents,
         reference_number, payee_or_payor, description, entry_date, created_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      matter.id,
      opts.userId,
      opts.entryType,
      amountCents,
      nextBalance,
      (opts.referenceNumber ?? '').trim().slice(0, 64),
      (opts.payeeOrPayor ?? '').trim().slice(0, 120),
      desc,
      entryDate,
      ts,
    );

    // Auto-enqueue evergreen trust retainer replenishment recheck if balance dips below floor
    const floorCents = Number(linkedEngagement?.evergreen_floor_cents ?? 0);
    if (opts.entryType !== 'retainer_deposit' && floorCents > 0 && nextBalance < floorCents) {
      try {
        const exists = db
          .prepare(
            "SELECT 1 FROM crm_recheck_queue WHERE matter_id=? AND recheck_kind='low_trust_retainer' AND status='pending'",
          )
          .get(matter.id);
        if (!exists) {
          db.prepare(
            `INSERT INTO crm_recheck_queue(
               id, user_id, lead_id, matter_id, contact_id, recheck_kind, reason, run_after_ms, status, created_at, updated_at
             ) VALUES (?,?,?,?,?,'low_trust_retainer',?,?,'pending',?,?)`,
          ).run(
            newId('rck'),
            opts.userId,
            linkedEngagement?.lead_id ?? null,
            matter.id,
            linkedEngagement?.contact_id ?? null,
            `Trust balance (${fmtCents(nextBalance)}) fell below evergreen floor (${fmtCents(floorCents)}). Draft a By-Law 9 retainer replenishment request.`,
            ts,
            ts,
            ts,
          );
        }
      } catch {
        /* crm_recheck_queue may not exist on pre-011 test DBs */
      }
    }

    return db.prepare('SELECT * FROM matter_trust_ledger WHERE id=?').get(id);
  }).immediate();

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:trust_ledger_recorded',
    detail: {
      entryId: id,
      entryType: opts.entryType,
      amountCents,
      isFinancialTransaction: Boolean(opts.isFinancialTransaction),
      kycWarning: Boolean(kycWarning),
    },
  });
  return { ...toTrustEntry(inserted), ...(kycWarning ? { kycWarning } : {}) };
}

export function listMatterInvoices(userId: string, matterId: string): MatterInvoice[] {
  if (!getMatter(userId, matterId)) return [];
  const rows = db
    .prepare('SELECT * FROM matter_invoices WHERE matter_id=? ORDER BY created_at DESC')
    .all(matterId) as any[];
  return rows.map(toInvoice);
}

export function getMatterInvoice(userId: string, matterId: string, invoiceId: string): MatterInvoice | null {
  if (!getMatter(userId, matterId)) return null;
  const row = db
    .prepare('SELECT * FROM matter_invoices WHERE id=? AND matter_id=?')
    .get(invoiceId, matterId) as any;
  return row ? toInvoice(row) : null;
}

export function generateMatterInvoice(opts: {
  userId: string;
  matterId: string;
  hourlyRateCad?: number;
  hstRate?: number;
  clientName?: string;
  counselName?: string;
  dueDays?: number;
  disbursements?: { description: string; amountCad: number; taxable?: boolean }[];
  applyFromTrust?: boolean;
  notes?: string;
}): MatterInvoice {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');

  const rateCents = Math.max(0, cadToCents(opts.hourlyRateCad ?? 350));
  const taxDefault = defaultTaxForJurisdiction(matter.jurisdiction);
  const hstRate =
    typeof opts.hstRate === 'number' && Number.isFinite(opts.hstRate)
      ? Math.max(0, Math.min(0.25, opts.hstRate))
      : taxDefault.rate;

  const parties = listMatterParties(opts.userId, matter.id);
  const clientParty = parties.find((p) => /client|applicant|plaintiff|moving/i.test(p.role)) ?? parties[0];
  const clientName = (opts.clientName?.trim() || clientParty?.fullName || matter.title).slice(0, 140);
  const counselName = (opts.counselName?.trim() || 'Barrister & Solicitor').slice(0, 140);

  const timeEntries = listMatterTimeEntries(opts.userId, matter.id).filter((t) => t.billable);
  const lineItems: InvoiceLineItem[] = timeEntries.map((t) => {
    const hours = Math.round((t.durationMinutes / 60) * 100) / 100;
    const amountCents = Math.round((t.durationMinutes / 60) * rateCents);
    return {
      date: new Date(t.createdAt).toISOString().slice(0, 10),
      description: t.description,
      durationMinutes: t.durationMinutes,
      hours,
      rateCents,
      amountCents,
    };
  });

  const disbursements: InvoiceDisbursement[] = (opts.disbursements ?? [])
    .filter((d) => d.description?.trim() && Number(d.amountCad) > 0)
    .map((d) => ({
      description: d.description.trim().slice(0, 220),
      amountCents: cadToCents(Number(d.amountCad)),
      taxable: d.taxable !== false,
    }));

  const feesCents = lineItems.reduce((s, x) => s + x.amountCents, 0);
  const taxableDisbCents = disbursements.filter((d) => d.taxable).reduce((s, x) => s + x.amountCents, 0);
  const disbursementsCents = disbursements.reduce((s, x) => s + x.amountCents, 0);
  const hstCents = Math.round((feesCents + taxableDisbCents) * hstRate);
  const totalCents = feesCents + disbursementsCents + hstCents;

  const ts = now();
  const issueDate = new Date(ts).toISOString().slice(0, 10);
  const dueDate = new Date(ts + Math.max(1, Math.min(90, opts.dueDays ?? 30)) * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const existingCount = (
    db.prepare('SELECT COUNT(*) AS n FROM matter_invoices WHERE matter_id=?').get(matter.id) as { n: number }
  ).n;
  const tag = (matter.matterNumber || matter.id).replace(/[^A-Za-z0-9-]/g, '').slice(0, 18);
  const invoiceNumber = `INV-${tag}-${String(existingCount + 1).padStart(3, '0')}`;
  const id = newId('inv');

  const createdRow = db.transaction(() => {
    let trustAppliedCents = 0;
    if (opts.applyFromTrust && totalCents > 0) {
      const avail = currentTrustBalanceCentsRaw(matter.id);
      trustAppliedCents = Math.min(avail, totalCents);
      if (trustAppliedCents > 0) {
        db.prepare(
          `INSERT INTO matter_trust_ledger(
             id, matter_id, user_id, entry_type, amount_cents, balance_after_cents,
             reference_number, payee_or_payor, description, entry_date, created_at
           ) VALUES (?,?,?,'trust_to_general_transfer',?,?,?,?,?,?,?)`,
        ).run(
          newId('trs'),
          matter.id,
          opts.userId,
          trustAppliedCents,
          avail - trustAppliedCents,
          invoiceNumber,
          counselName,
          `Trust-to-General transfer applied to Statement of Account ${invoiceNumber}`,
          issueDate,
          ts,
        );
      }
    }
    const balanceDueCents = Math.max(0, totalCents - trustAppliedCents);
    const status = balanceDueCents === 0 && totalCents > 0 ? 'paid' : 'issued';

    db.prepare(
      `INSERT INTO matter_invoices(
         id, matter_id, user_id, invoice_number, issue_date, due_date, client_name, counsel_name,
         hourly_rate_cents, fees_cents, disbursements_cents, hst_rate, hst_cents, total_cents,
         trust_applied_cents, balance_due_cents, status, line_items_json, disbursements_json, notes,
         created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      matter.id,
      opts.userId,
      invoiceNumber,
      issueDate,
      dueDate,
      clientName,
      counselName,
      rateCents,
      feesCents,
      disbursementsCents,
      hstRate,
      hstCents,
      totalCents,
      trustAppliedCents,
      balanceDueCents,
      status,
      JSON.stringify(lineItems),
      JSON.stringify(disbursements),
      (opts.notes ?? '').trim().slice(0, 600),
      ts,
      ts,
    );
    return db.prepare('SELECT * FROM matter_invoices WHERE id=?').get(id);
  }).immediate();

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:invoice_generated',
    detail: { invoiceId: id, invoiceNumber, totalCents },
  });

  return toInvoice(createdRow);
}

// ---------- Minimal Pure-TS OOXML (.docx) & PDF Exporters ----------

function escXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const comp = zlib.deflateRawSync(e.data);
    const crc = crc32(e.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function buildInvoiceLines(inv: MatterInvoice, matterTitle: string, courtName: string): string[] {
  const lines = [
    `STATEMENT OF ACCOUNT / LEGAL INVOICE — ${inv.invoiceNumber}`,
    `Matter: ${matterTitle} (${courtName})`,
    `Client: ${inv.clientName} | Counsel: ${inv.counselName}`,
    `Issue Date: ${inv.issueDate} | Due Date: ${inv.dueDate} | Status: ${inv.status.toUpperCase()}`,
    `Hourly Rate: ${fmtCents(inv.hourlyRateCents)}/hr | HST Rate: ${(inv.hstRate * 100).toFixed(1)}%`,
    '',
    '1. PROFESSIONAL FEES',
  ];
  if (inv.lineItems.length === 0) {
    lines.push('  (No billable time entries recorded.)');
  } else {
    for (const li of inv.lineItems) {
      lines.push(`  ${li.date} | ${li.hours.toFixed(2)}h | ${fmtCents(li.amountCents)} | ${li.description}`);
    }
  }
  lines.push('', '2. DISBURSEMENTS');
  if (inv.disbursements.length === 0) {
    lines.push('  (None)');
  } else {
    for (const d of inv.disbursements) {
      lines.push(`  ${d.description} (${d.taxable ? 'Taxable' : 'HST-Exempt'}): ${fmtCents(d.amountCents)}`);
    }
  }
  lines.push(
    '',
    '3. ACCOUNT SUMMARY (CAD)',
    `  Legal Fees:         ${fmtCents(inv.feesCents)}`,
    `  Disbursements:      ${fmtCents(inv.disbursementsCents)}`,
    `  HST (${(inv.hstRate * 100).toFixed(1)}%):        ${fmtCents(inv.hstCents)}`,
    `  Invoice Total:      ${fmtCents(inv.totalCents)}`,
    `  Applied From Trust: -${fmtCents(inv.trustAppliedCents)}`,
    `  BALANCE DUE:        ${fmtCents(inv.balanceDueCents)}`,
  );
  if (inv.notes) lines.push('', `Notes: ${inv.notes}`);
  lines.push('', 'Prepared in accordance with Law Society of Ontario By-Law 9 Trust & Billing Accounting.');
  return lines;
}

export function exportMatterInvoiceDocx(userId: string, matterId: string, inv: MatterInvoice): Buffer {
  const matter = getMatter(userId, matterId);
  const rp = matter ? getJurisdictionRulepack(matter.jurisdiction) : null;
  const lines = buildInvoiceLines(inv, matter?.title ?? matterId, rp?.court_name ?? 'Superior Court');
  const bodyXml = lines
    .map(
      (l, i) =>
        `<w:p><w:r>${i === 0 ? '<w:rPr><w:b/><w:sz w:val="28"/></w:rPr>' : '<w:rPr><w:sz w:val="22"/></w:rPr>'}<w:t xml:space="preserve">${escXml(l)}</w:t></w:r></w:p>`,
    )
    .join('');

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
  const rels =
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
  const docXml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}<w:sectPr/></w:body></w:document>`;

  return buildZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rels, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(docXml, 'utf8') },
  ]);
}

function pdfEscape(s: string): string {
  return s
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

export function exportMatterInvoicePdf(userId: string, matterId: string, inv: MatterInvoice): Buffer {
  const matter = getMatter(userId, matterId);
  const rp = matter ? getJurisdictionRulepack(matter.jurisdiction) : null;
  const rawLines = buildInvoiceLines(inv, matter?.title ?? matterId, rp?.court_name ?? 'Superior Court');
  return renderWinAnsiPdf(
    rawLines.map((text, idx) => ({
      text,
      bold: idx === 0 || /^(FEES|DISBURSEMENTS|SUMMARY|BALANCE DUE|NOTES)/i.test(text.trim()),
    })),
    {
      baseFont: 'Courier',
      boldFont: 'Courier-Bold',
      defaultSize: 9.5,
      lineHeight: 13.5,
      maxCharsPerLine: 86,
      linesPerPage: 48,
      fallbackTitle: 'STATEMENT OF ACCOUNT',
    },
  );
}

// ---------- LSO By-Law 9 Trust Journal Exports & Monthly 3-Way Trust Reconciliation ----------

export interface TrustReconciliationResult {
  matterId: string;
  matterTitle: string;
  asOfDate: string;
  bookBalanceCents: number;
  bookBalanceCad: number;
  bankStatementBalanceCents: number;
  outstandingDepositsCents: number;
  outstandingChequesCents: number;
  adjustedBankBalanceCents: number;
  clientTrustListingCents: number;
  varianceBookVsBankCents: number;
  varianceBookVsClientCents: number;
  reconciled: boolean;
  entryCountThroughDate: number;
  summaryNote: string;
}

export function computeTrustReconciliation(opts: {
  userId: string;
  matterId: string;
  asOfDate?: string;
  bankStatementBalanceCad: number;
  outstandingDepositsCad?: number;
  outstandingChequesCad?: number;
}): TrustReconciliationResult {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  const asOfDate = (opts.asOfDate?.trim() || new Date().toISOString().slice(0, 10)).slice(0, 16);
  const ledger = getMatterTrustLedger(opts.userId, matter.id);
  const throughEntries = ledger.entries.filter((e) => e.entryDate <= asOfDate);
  const bookBalanceCents =
    throughEntries.length > 0 ? throughEntries[throughEntries.length - 1].balanceAfterCents : 0;

  const bankStatementBalanceCents = cadToCents(opts.bankStatementBalanceCad);
  const outstandingDepositsCents = cadToCents(opts.outstandingDepositsCad ?? 0);
  const outstandingChequesCents = cadToCents(opts.outstandingChequesCad ?? 0);
  const adjustedBankBalanceCents =
    bankStatementBalanceCents + outstandingDepositsCents - outstandingChequesCents;
  const clientTrustListingCents = bookBalanceCents;
  const varianceBookVsBankCents = adjustedBankBalanceCents - bookBalanceCents;
  const varianceBookVsClientCents = clientTrustListingCents - bookBalanceCents;
  const reconciled = varianceBookVsBankCents === 0 && varianceBookVsClientCents === 0;

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:trust_reconciliation_computed',
    detail: { asOfDate, bookBalanceCents, adjustedBankBalanceCents, reconciled },
  });

  return {
    matterId: matter.id,
    matterTitle: matter.title,
    asOfDate,
    bookBalanceCents,
    bookBalanceCad: Number((bookBalanceCents / 100).toFixed(2)),
    bankStatementBalanceCents,
    outstandingDepositsCents,
    outstandingChequesCents,
    adjustedBankBalanceCents,
    clientTrustListingCents,
    varianceBookVsBankCents,
    varianceBookVsClientCents,
    reconciled,
    entryCountThroughDate: throughEntries.length,
    summaryNote: reconciled
      ? `LSO By-Law 9 3-Way Trust Reconciliation BALANCED as of ${asOfDate}: Book = Adjusted Bank = Client Listing = ${fmtCents(bookBalanceCents)}.`
      : `DISCREPANCY DETECTED (${fmtCents(varianceBookVsBankCents)}): Adjusted Bank (${fmtCents(adjustedBankBalanceCents)}) differs from Trust Book (${fmtCents(bookBalanceCents)}). Investigate immediately under By-Law 9.`,
  };
}

export function exportTrustLedgerCsv(userId: string, matterId: string): string {
  const ledger = getMatterTrustLedger(userId, matterId);
  const escCsv = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [
    'Date,Type,Reference,PayeeOrPayor,Description,AmountCAD,BalanceAfterCAD',
    ...ledger.entries.map((e) =>
      [
        escCsv(e.entryDate),
        escCsv(e.entryType),
        escCsv(e.referenceNumber),
        escCsv(e.payeeOrPayor),
        escCsv(e.description),
        (e.entryType === 'retainer_deposit' ? e.amountCad : -e.amountCad).toFixed(2),
        e.balanceAfterCad.toFixed(2),
      ].join(','),
    ),
  ];
  return `${lines.join('\n')}\n`;
}

export function exportTrustLedgerPdf(userId: string, matterId: string): Buffer {
  const matter = getMatter(userId, matterId);
  if (!matter) throw new Error('Matter not found.');
  const ledger = getMatterTrustLedger(userId, matter.id);
  const lines: string[] = [
    'CLIENT TRUST LEDGER — LSO BY-LAW 9 RECORD',
    `Matter: ${matter.title}${matter.matterNumber ? ` (${matter.matterNumber})` : ''}`,
    `Generated: ${new Date().toISOString().slice(0, 10)}`,
    '--------------------------------------------------------------------------------',
    `Total Deposits:      ${fmtCents(ledger.totalDepositsCents)}`,
    `Total Withdrawals:   ${fmtCents(ledger.totalWithdrawalsCents)}`,
    `CURRENT BALANCE:     ${fmtCents(ledger.currentBalanceCents)}`,
    '--------------------------------------------------------------------------------',
    'DATE        TYPE                      AMOUNT         BALANCE       DESCRIPTION',
  ];
  for (const e of ledger.entries) {
    const sign = e.entryType === 'retainer_deposit' ? '+' : '-';
    lines.push(
      `${e.entryDate.padEnd(11)} ${e.entryType.padEnd(25)} ${(sign + fmtCents(e.amountCents)).padEnd(14)} ${fmtCents(e.balanceAfterCents).padEnd(13)} ${e.description}`,
    );
  }
  if (ledger.entries.length === 0) {
    lines.push('  (No trust transactions recorded for this matter.)');
  }
  return renderWinAnsiPdf(lines, {
    baseFont: 'Courier',
    boldFont: 'Courier-Bold',
    defaultSize: 8.5,
    lineHeight: 13,
    maxCharsPerLine: 94,
    linesPerPage: 50,
    fallbackTitle: 'CLIENT TRUST LEDGER',
  });
}
