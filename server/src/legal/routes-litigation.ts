import fsSync from 'node:fs';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVars } from '../lib/auth.js';
import { decodeHeaderValue, PayloadTooLargeError, readBoundedStreamBytes } from '../lib/stream-upload.js';
import type { LegalPrivacyTier } from '../types.js';
import {
  resolveMatterBatesArtifact,
  stampMatterExhibitsBates,
  type BatesPosition,
} from './bates.js';
import {
  buildMatterCostsOutline,
  exportCostsOutlineDocx,
  exportCostsOutlinePdf,
  type CostsScale,
} from './costs-outline.js';
import {
  exportEncryptedMatterArchive,
  importEncryptedMatterArchive,
} from './matter-archive.js';
import { checkMatterAccess } from './matter-rbac.js';
import {
  applySrlGuidedIntake,
  type SrlSituationCategory,
} from './srl-intake.js';
import { triageServedDocument, type ServedDocumentKind } from './served-triage.js';

export const litigationRoutes = new Hono<AuthVars>();

// ---------- Bates Stamping & Production Index ----------

const batesStampSchema = z.object({
  evidenceIds: z.array(z.string().trim().min(1).max(80)).max(200).optional(),
  prefix: z.string().trim().max(32).optional(),
  startNumber: z.number().int().min(1).max(9_999_999).optional(),
  padWidth: z.number().int().min(2).max(8).optional(),
  position: z.enum(['bottom-right', 'bottom-center', 'top-right']).optional(),
  includeMergedPdf: z.boolean().optional(),
});

litigationRoutes.post('/matters/:id/evidence/bates-stamp', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  const rawBody = await c.req.json().catch(() => ({}));
  const body = batesStampSchema.parse(rawBody);
  try {
    const result = await stampMatterExhibitsBates({
      userId: user.id,
      matterId: c.req.param('id'),
      evidenceIds: body.evidenceIds,
      prefix: body.prefix,
      startNumber: body.startNumber,
      padWidth: body.padWidth,
      position: body.position as BatesPosition | undefined,
      includeMergedPdf: body.includeMergedPdf,
    });
    return c.json(result, 201);
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ ok: false, error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

litigationRoutes.get('/matters/:id/bates/:batchId/download', (c) => {
  const user = c.get('user');
  const rawKind = (c.req.query('kind') ?? 'zip').toLowerCase();
  const kind: 'zip' | 'pdf' | 'csv' =
    rawKind === 'pdf' ? 'pdf' : rawKind === 'csv' ? 'csv' : 'zip';
  const hit = resolveMatterBatesArtifact(user.id, c.req.param('id'), c.req.param('batchId'), kind);
  if (!hit) {
    return c.json({ error: 'Bates artifact not found for this matter.' }, 404);
  }
  const stat = fsSync.statSync(hit.absPath);
  const nodeStream = fsSync.createReadStream(hit.absPath);
  const webStream = new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on('data', (chunk) => {
        controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk) : new Uint8Array(chunk));
      });
      nodeStream.on('end', () => controller.close());
      nodeStream.on('error', (err) => controller.error(err));
    },
    cancel() {
      nodeStream.destroy();
    },
  });
  return new Response(webStream, {
    status: 200,
    headers: {
      'Content-Type': hit.contentType,
      'Content-Length': String(stat.size),
      'Content-Disposition': `attachment; filename="${hit.filename}"`,
      'Cache-Control': 'no-store',
    },
  });
});

// ---------- Ontario Rule 57.01 / Form 57B Costs Outline & Bill of Costs ----------

const costsOutlineSchema = z.object({
  hourlyRateCad: z.number().min(0).max(5000).optional(),
  scale: z.enum(['partial', 'substantial', 'full']).optional(),
  hstRate: z.number().min(0).max(0.25).optional(),
  partySeeking: z.string().trim().max(120).optional(),
  counselName: z.string().trim().max(120).optional(),
  yearOfCall: z.string().trim().max(20).optional(),
  offerToSettleNote: z.string().trim().max(500).optional(),
  disbursements: z
    .array(
      z.object({
        description: z.string().trim().min(1).max(240),
        amountCad: z.number().positive().max(1_000_000),
        taxable: z.boolean().optional(),
      }),
    )
    .max(100)
    .optional(),
});

litigationRoutes.get('/matters/:id/costs-outline', (c) => {
  const user = c.get('user');
  const rawRate = Number(c.req.query('hourlyRate') ?? 350);
  const rawHst = Number(c.req.query('hstRate') ?? 0.13);
  const rawScale = (c.req.query('scale') ?? 'partial').toLowerCase();
  const scale: CostsScale =
    rawScale === 'substantial' || rawScale === 'full' ? rawScale : 'partial';
  try {
    const outline = buildMatterCostsOutline({
      userId: user.id,
      matterId: c.req.param('id'),
      hourlyRateCad: Number.isFinite(rawRate) ? rawRate : 350,
      scale,
      hstRate: Number.isFinite(rawHst) ? rawHst : 0.13,
      partySeeking: c.req.query('partySeeking') ?? undefined,
      counselName: c.req.query('counselName') ?? undefined,
      yearOfCall: c.req.query('yearOfCall') ?? undefined,
    });
    return c.json({ ok: true, outline });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

litigationRoutes.post('/matters/:id/costs-outline', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'manage_billing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const rawBody = await c.req.json().catch(() => ({}));
  const body = costsOutlineSchema.parse(rawBody);
  try {
    const outline = buildMatterCostsOutline({
      userId: user.id,
      matterId: c.req.param('id'),
      ...body,
    });
    return c.json({ ok: true, outline });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

litigationRoutes.post('/matters/:id/costs-outline.docx', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'manage_billing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const rawBody = await c.req.json().catch(() => ({}));
  const body = costsOutlineSchema.parse(rawBody);
  try {
    const outline = buildMatterCostsOutline({
      userId: user.id,
      matterId: c.req.param('id'),
      ...body,
    });
    const buf = exportCostsOutlineDocx(outline);
    const safe = outline.matterId.replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
    return new Response(new Uint8Array(buf), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${safe}-form-57b-costs-outline.docx"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

litigationRoutes.post('/matters/:id/costs-outline.pdf', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'manage_billing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const rawBody = await c.req.json().catch(() => ({}));
  const body = costsOutlineSchema.parse(rawBody);
  try {
    const outline = buildMatterCostsOutline({
      userId: user.id,
      matterId: c.req.param('id'),
      ...body,
    });
    const buf = exportCostsOutlinePdf(outline);
    const safe = outline.matterId.replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
    return new Response(new Uint8Array(buf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${safe}-form-57b-costs-outline.pdf"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

// ---------- Guided Self-Rep (SRL) Plain-English Intake Wizard ----------

const srlIntakeSchema = z.object({
  matterId: z.string().trim().min(1).max(80).optional(),
  situationCategory: z.enum([
    'small_claims',
    'landlord_tenant',
    'human_rights',
    'civil_motion',
    'family',
    'federal_jr',
    'criminal_charter',
  ]),
  jurisdictionId: z.string().trim().max(64).optional(),
  matterTitle: z.string().trim().max(160).optional(),
  courtFileNumber: z.string().trim().max(80).optional(),
  privacyTier: z.enum(['strict_local', 'zero_retention_cloud', 'standard_cloud']).optional(),
  myFullName: z.string().trim().min(2).max(140),
  myRole: z.string().trim().max(80).optional(),
  opposingNames: z.array(z.string().trim().min(1).max(140)).max(30).default([]),
  minorNames: z.array(z.string().trim().min(1).max(140)).max(20).optional(),
  summaryPlainEnglish: z.string().trim().max(8000).default(''),
  reliefSought: z.string().trim().max(3000).default(''),
  keyEvents: z
    .array(
      z.object({
        date: z.string().trim().max(40),
        description: z.string().trim().max(600),
      }),
    )
    .max(50)
    .optional(),
  hearingDate: z.string().trim().max(20).optional(),
  serviceDate: z.string().trim().max(20).optional(),
});

litigationRoutes.post('/intake/guided', async (c) => {
  const user = c.get('user');
  const rawBody = await c.req.json().catch(() => ({}));
  const body = srlIntakeSchema.parse(rawBody);
  if (body.matterId) {
    const access = checkMatterAccess(user.id, body.matterId, 'write_evidence');
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  }
  try {
    const res = await applySrlGuidedIntake({
      userId: user.id,
      matterId: body.matterId,
      situationCategory: body.situationCategory as SrlSituationCategory,
      jurisdictionId: body.jurisdictionId,
      matterTitle: body.matterTitle,
      courtFileNumber: body.courtFileNumber,
      privacyTier: body.privacyTier as LegalPrivacyTier | undefined,
      myFullName: body.myFullName,
      myRole: body.myRole,
      opposingNames: body.opposingNames,
      minorNames: body.minorNames,
      summaryPlainEnglish: body.summaryPlainEnglish,
      reliefSought: body.reliefSought,
      keyEvents: body.keyEvents,
      hearingDate: body.hearingDate,
      serviceDate: body.serviceDate,
    });
    return c.json(res, res.createdNewMatter ? 201 : 200);
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ ok: false, error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

// ---------- Portable Encrypted Single-Matter Export & Import (.matter.enc) ----------

const exportArchiveSchema = z.object({
  passphrase: z.string().trim().min(12, 'Passphrase must be at least 12 characters.').max(256),
});

litigationRoutes.post('/matters/:id/export-archive', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'attest_export');
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  const rawBody = await c.req.json().catch(() => ({}));
  const body = exportArchiveSchema.parse(rawBody);
  try {
    const res = await exportEncryptedMatterArchive({
      userId: user.id,
      matterId: c.req.param('id'),
      passphrase: body.passphrase,
    });
    return new Response(new Uint8Array(res.archiveBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(res.archiveBytes.byteLength),
        'Content-Disposition': `attachment; filename="${res.filename}"`,
        'X-Archive-Sha256': res.archiveSha256,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ ok: false, error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

const MAX_IMPORT_ARCHIVE_BYTES = 160 * 1024 * 1024;

litigationRoutes.post('/matters/import-archive', async (c) => {
  const user = c.get('user');
  const ct = (c.req.header('content-type') ?? '').toLowerCase();
  let archiveBytes: Buffer | null = null;
  let passphrase = '';
  let titleOverride = '';

  try {
    if (ct.includes('multipart/form-data')) {
      const form = await c.req.formData();
      const file = form.get('file');
      passphrase = String(form.get('passphrase') ?? '').trim();
      titleOverride = String(form.get('titleOverride') ?? '').trim();
      if (!file || typeof file === 'string') {
        return c.json({ ok: false, error: 'Missing encrypted archive file.' }, 400);
      }
      if (file.size > MAX_IMPORT_ARCHIVE_BYTES) {
        return c.json({ ok: false, error: 'Archive exceeds 160 MB limit.' }, 413);
      }
      archiveBytes = Buffer.from(await file.arrayBuffer());
    } else {
      passphrase = decodeHeaderValue(c.req.header('x-archive-passphrase'));
      titleOverride = decodeHeaderValue(c.req.header('x-title-override'));
      const stream = c.req.raw.body;
      if (!stream) return c.json({ ok: false, error: 'Empty archive body.' }, 400);
      archiveBytes = await readBoundedStreamBytes(stream, MAX_IMPORT_ARCHIVE_BYTES);
    }

    const res = await importEncryptedMatterArchive({
      userId: user.id,
      archiveBytes,
      passphrase,
      titleOverride: titleOverride || undefined,
    });
    return c.json(res, 201);
  } catch (err: any) {
    if (err instanceof PayloadTooLargeError) {
      return c.json({ ok: false, error: err.message }, 413);
    }
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

// ---------- "I Just Got Served" 1-Click SRL / Litigant Triage ----------

const servedTriageSchema = z.object({
  jurisdiction: z.string().trim().max(64).optional(),
  documentKind: z
    .enum([
      'on_civil_statement_of_claim',
      'on_civil_motion',
      'on_family_application',
      'on_small_claims_7a',
      'on_ltb_notice',
      'on_hrto_application',
      'bc_notice_of_application',
      'ab_application',
      'fc_judicial_review',
      'qc_demande',
      'us_complaint',
      'unknown',
    ])
    .optional(),
  pastedText: z.string().max(40_000).optional(),
  servedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  hearingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  saveDeadline: z.boolean().optional(),
});

litigationRoutes.post('/matters/:id/served-triage', async (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  const access = checkMatterAccess(user.id, matterId, 'read');
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  const raw = await c.req.json().catch(() => ({}));
  const parsed = servedTriageSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ ok: false, error: parsed.error.issues[0]?.message || 'Invalid served triage payload.' }, 400);
  }
  if (parsed.data.saveDeadline) {
    const wAccess = checkMatterAccess(user.id, matterId, 'write_evidence');
    if (!wAccess.ok) return c.json({ ok: false, error: wAccess.error }, wAccess.status);
  }
  try {
    const result = triageServedDocument({
      userId: user.id,
      matterId,
      jurisdiction: parsed.data.jurisdiction,
      documentKind: parsed.data.documentKind as ServedDocumentKind | undefined,
      pastedText: parsed.data.pastedText,
      servedDate: parsed.data.servedDate,
      hearingDate: parsed.data.hearingDate,
      saveDeadline: parsed.data.saveDeadline,
    });
    return c.json({ ok: true, result });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});
