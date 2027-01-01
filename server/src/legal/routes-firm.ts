import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVars } from '../lib/auth.js';
import {
  ByLaw71KycRequiredError,
  computeTrustReconciliation,
  exportMatterInvoiceDocx,
  exportMatterInvoicePdf,
  exportTrustLedgerCsv,
  exportTrustLedgerPdf,
  generateMatterInvoice,
  getMatterInvoice,
  getMatterTrustLedger,
  listMatterInvoices,
  recordTrustLedgerEntry,
  TrustOverdraftError,
  type TrustEntryType,
} from './billing-trust.js';
import {
  checkMatterAccess,
  hasMatterPermission,
  listMatterMembers,
  removeMatterMember,
  resolveMatterRole,
  upsertMatterMember,
  type MatterMemberRole,
} from './matter-rbac.js';

export const firmRoutes = new Hono<AuthVars>();

// ---------- Client Trust / Retainer Ledger (LSO By-Law 9) ----------

const trustEntrySchema = z.object({
  entryType: z.enum([
    'retainer_deposit',
    'trust_disbursement',
    'trust_to_general_transfer',
    'refund_to_client',
  ]),
  amountCad: z.number().positive().max(10_000_000),
  referenceNumber: z.string().trim().max(64).optional(),
  payeeOrPayor: z.string().trim().max(120).optional(),
  description: z.string().trim().min(1).max(300),
  entryDate: z.string().trim().max(16).optional(),
  isFinancialTransaction: z.boolean().optional(),
});

firmRoutes.get('/matters/:id/trust-ledger', (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  try {
    const ledger = getMatterTrustLedger(user.id, matterId);
    return c.json({ ok: true, ledger });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 404);
  }
});

firmRoutes.post('/matters/:id/trust-ledger', async (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  if (!hasMatterPermission(user.id, matterId, 'manage_billing')) {
    return c.json({ ok: false, error: 'Insufficient matter role to record trust ledger entries.' }, 403);
  }
  const body = trustEntrySchema.parse(await c.req.json().catch(() => ({})));
  try {
    const entry = recordTrustLedgerEntry({
      userId: user.id,
      matterId,
      entryType: body.entryType as TrustEntryType,
      amountCad: body.amountCad,
      referenceNumber: body.referenceNumber,
      payeeOrPayor: body.payeeOrPayor,
      description: body.description,
      entryDate: body.entryDate,
      isFinancialTransaction: body.isFinancialTransaction,
    });
    const ledger = getMatterTrustLedger(user.id, matterId);
    return c.json({ ok: true, entry, ledger, kycWarning: entry.kycWarning ?? null }, 201);
  } catch (err: any) {
    if (err instanceof TrustOverdraftError) {
      return c.json(
        {
          ok: false,
          error: err.message,
          availableCents: err.availableCents,
          requestedCents: err.requestedCents,
        },
        422,
      );
    }
    if (err instanceof ByLaw71KycRequiredError) {
      return c.json({ ok: false, code: err.code, error: err.message }, 422);
    }
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

firmRoutes.get('/matters/:id/trust-ledger.csv', (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  const access = checkMatterAccess(user.id, matterId, 'read');
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  try {
    const csv = exportTrustLedgerCsv(user.id, matterId);
    const safe = matterId.replace(/[^A-Za-z0-9._-]/g, '_');
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safe}-trust-ledger.csv"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 404);
  }
});

firmRoutes.get('/matters/:id/trust-ledger.pdf', (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  const access = checkMatterAccess(user.id, matterId, 'read');
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  try {
    const pdf = exportTrustLedgerPdf(user.id, matterId);
    const safe = matterId.replace(/[^A-Za-z0-9._-]/g, '_');
    return new Response(new Uint8Array(pdf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${safe}-trust-ledger.pdf"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 404);
  }
});

const trustReconcileSchema = z.object({
  asOfDate: z.string().trim().max(16).optional(),
  bankStatementBalanceCad: z.number().min(0).max(100_000_000),
  outstandingDepositsCad: z.number().min(0).max(100_000_000).optional(),
  outstandingChequesCad: z.number().min(0).max(100_000_000).optional(),
});

firmRoutes.post('/matters/:id/trust-reconciliation', async (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  const access = checkMatterAccess(user.id, matterId, 'manage_billing');
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  const body = trustReconcileSchema.parse(await c.req.json().catch(() => ({})));
  try {
    const reconciliation = computeTrustReconciliation({
      userId: user.id,
      matterId,
      asOfDate: body.asOfDate,
      bankStatementBalanceCad: body.bankStatementBalanceCad,
      outstandingDepositsCad: body.outstandingDepositsCad,
      outstandingChequesCad: body.outstandingChequesCad,
    });
    return c.json({ ok: true, reconciliation });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

// ---------- Legal Statements of Account / Invoices (DOCX & PDF) ----------

const generateInvoiceSchema = z.object({
  hourlyRateCad: z.number().min(0).max(5000).optional(),
  hstRate: z.number().min(0).max(0.25).optional(),
  clientName: z.string().trim().max(140).optional(),
  counselName: z.string().trim().max(140).optional(),
  dueDays: z.number().int().min(1).max(90).optional(),
  applyFromTrust: z.boolean().optional(),
  notes: z.string().trim().max(600).optional(),
  disbursements: z
    .array(
      z.object({
        description: z.string().trim().min(1).max(220),
        amountCad: z.number().positive().max(1_000_000),
        taxable: z.boolean().optional(),
      }),
    )
    .max(100)
    .optional(),
});

firmRoutes.get('/matters/:id/invoices', (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  if (!hasMatterPermission(user.id, matterId, 'read')) {
    return c.json({ ok: false, error: 'Matter not found.' }, 404);
  }
  const invoices = listMatterInvoices(user.id, matterId);
  return c.json({ ok: true, invoices });
});

firmRoutes.post('/matters/:id/invoices', async (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  if (!hasMatterPermission(user.id, matterId, 'manage_billing')) {
    return c.json({ ok: false, error: 'Insufficient matter role to issue client invoices.' }, 403);
  }
  const body = generateInvoiceSchema.parse(await c.req.json().catch(() => ({})));
  try {
    const invoice = generateMatterInvoice({
      userId: user.id,
      matterId,
      hourlyRateCad: body.hourlyRateCad,
      hstRate: body.hstRate,
      clientName: body.clientName,
      counselName: body.counselName,
      dueDays: body.dueDays,
      disbursements: body.disbursements,
      applyFromTrust: body.applyFromTrust,
      notes: body.notes,
    });
    const ledger = getMatterTrustLedger(user.id, matterId);
    return c.json({ ok: true, invoice, ledger }, 201);
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

firmRoutes.get('/matters/:id/invoices/:invoiceId/export', (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  const invoiceId = c.req.param('invoiceId');
  const fmt = (c.req.query('format') || 'pdf').toLowerCase();
  const inv = getMatterInvoice(user.id, matterId, invoiceId);
  if (!inv) return c.json({ error: 'Invoice not found.' }, 404);
  const safeNum = inv.invoiceNumber.replace(/[^A-Za-z0-9._-]/g, '_');

  if (fmt === 'docx') {
    const buf = exportMatterInvoiceDocx(user.id, matterId, inv);
    return new Response(new Uint8Array(buf), {
      status: 200,
      headers: {
        'Content-Type':
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${safeNum}.docx"`,
        'Cache-Control': 'no-store',
      },
    });
  }

  const buf = exportMatterInvoicePdf(user.id, matterId, inv);
  return new Response(new Uint8Array(buf), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${safeNum}.pdf"`,
      'Cache-Control': 'no-store',
    },
  });
});

// ---------- Multi-User Firm RBAC & MacDonald Estate Ethical-Wall Access List ----------

const memberUpsertSchema = z.object({
  email: z.string().trim().email().max(180),
  displayName: z.string().trim().max(120).optional(),
  role: z.enum(['lead_counsel', 'associate', 'paralegal', 'client_viewer', 'screened_out']),
  screenReason: z.string().trim().max(300).optional(),
});

firmRoutes.get('/matters/:id/members', (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  const myRole = resolveMatterRole(user.id, matterId);
  if (!myRole) return c.json({ ok: false, error: 'Matter not found.' }, 404);
  const members = listMatterMembers(user.id, matterId);
  return c.json({ ok: true, myRole, members });
});

firmRoutes.post('/matters/:id/members', async (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  const body = memberUpsertSchema.parse(await c.req.json().catch(() => ({})));
  try {
    const member = upsertMatterMember({
      actorUserId: user.id,
      matterId,
      email: body.email,
      displayName: body.displayName,
      role: body.role as MatterMemberRole,
      screenReason: body.screenReason,
    });
    return c.json({ ok: true, member }, 201);
  } catch (err: any) {
    return c.json(
      { ok: false, error: String(err?.message ?? err) },
      err?.statusCode === 403 ? 403 : 400,
    );
  }
});

firmRoutes.delete('/matters/:id/members/:memberId', (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  const memberId = c.req.param('memberId');
  try {
    removeMatterMember({ actorUserId: user.id, matterId, memberId });
    return c.json({ ok: true });
  } catch (err: any) {
    return c.json(
      { ok: false, error: String(err?.message ?? err) },
      err?.statusCode === 403 ? 403 : 404,
    );
  }
});
