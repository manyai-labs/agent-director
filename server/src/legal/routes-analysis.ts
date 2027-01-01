import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVars } from '../lib/auth.js';
import { dispatchLegalFilingAlert } from '../notify/out-of-band.js';
import {
  buildAffidavitOfDocuments,
  exportAffidavitOfDocumentsDocx,
  exportAffidavitOfDocumentsPdf,
} from './affidavit-of-documents.js';
import { buildMatterContradictions, exportContradictionsDocx } from './contradictions.js';
import {
  fillOfficialCourtForm,
  inspectMatterFormTemplate,
  listOfficialFormTemplates,
} from './form-templates.js';
import {
  buildMatterHearingPrepPack,
  exportHearingPrepDocx,
  exportHearingPrepPdf,
} from './hearing-prep.js';
import { checkMatterAccess } from './matter-rbac.js';
import { getMatter } from './matters.js';
import {
  buildMatterEvidenceTimeline,
  deletePrecedent,
  exportTimelineCsv,
  exportTimelineDocx,
  listPrecedents,
  PrecedentRestrictedError,
  promoteToPrecedent,
} from './precedents-timeline.js';

export const analysisRoutes = new Hono<AuthVars>();

const formInspectSchema = z.object({
  evidenceId: z.string().trim().min(1).max(80),
});

const formFillSchema = z.object({
  templateId: z.string().trim().min(1).max(80).optional(),
  evidenceId: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().max(200).optional(),
  values: z.record(z.string(), z.unknown()).default({}),
  aiUsed: z.boolean().optional(),
});

const promotePrecedentSchema = z.object({
  title: z.string().trim().min(1).max(160),
  category: z.string().trim().max(40).optional(),
  jurisdiction: z.string().trim().max(64).optional(),
  formCode: z.string().trim().max(40).optional(),
  matterId: z.string().trim().max(80).nullable().optional(),
  evidenceId: z.string().trim().max(80).nullable().optional(),
  sourceOrigin: z
    .enum(['client_provided', 'opposing_discovery_r30_1', 'crown_disclosure', 'public_record'])
    .optional(),
  rawText: z.string().max(120_000).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});

// ---------- Official Fillable Government Court Forms & AcroForm/DOCX Flattening ----------

analysisRoutes.get('/forms', (c) => {
  const jurisdiction = c.req.query('jurisdiction');
  return c.json({ ok: true, forms: listOfficialFormTemplates(jurisdiction) });
});

analysisRoutes.post('/matters/:id/forms/inspect', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'draft_filing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = formInspectSchema.parse(await c.req.json());
  try {
    const inspected = await inspectMatterFormTemplate(user.id, matter.id, body.evidenceId);
    return c.json(inspected);
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

analysisRoutes.post('/matters/:id/forms/fill', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'draft_filing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = formFillSchema.parse(await c.req.json());
  try {
    const res = await fillOfficialCourtForm({
      userId: user.id,
      matterId: matter.id,
      templateId: body.templateId,
      evidenceId: body.evidenceId,
      title: body.title,
      values: body.values,
      aiUsed: body.aiUsed,
    });
    if (matter.privacyTier !== 'strict_local') {
      void dispatchLegalFilingAlert({
        userId: user.id,
        matterCode: matter.id,
        formCode: res.filingCheck.formCode,
        verdict: res.filingCheck.verdict,
        kind: 'official_form',
      }).catch(() => {});
    }
    return c.json(res, 201);
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

// ---------- Firm Precedent Library, Timeline & Contradiction Matrix ----------

analysisRoutes.get('/precedents', (c) => {
  const user = c.get('user');
  const precedents = listPrecedents(user.id, {
    jurisdiction: c.req.query('jurisdiction'),
    category: c.req.query('category'),
    query: c.req.query('q'),
  });
  return c.json({ ok: true, precedents });
});

analysisRoutes.post('/precedents/promote', async (c) => {
  const user = c.get('user');
  const body = promotePrecedentSchema.parse(await c.req.json());
  if (body.matterId) {
    const access = checkMatterAccess(user.id, body.matterId, 'draft_filing');
    if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  }
  try {
    const res = promoteToPrecedent({
      userId: user.id,
      title: body.title,
      category: body.category,
      jurisdiction: body.jurisdiction,
      formCode: body.formCode,
      matterId: body.matterId,
      evidenceId: body.evidenceId,
      sourceOrigin: body.sourceOrigin,
      rawText: body.rawText,
      tags: body.tags,
    });
    return c.json({ ok: true, ...res }, 201);
  } catch (err: any) {
    if (err instanceof PrecedentRestrictedError) {
      return c.json({ ok: false, error: err.message }, 403);
    }
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

analysisRoutes.delete('/precedents/:precedentId', (c) => {
  const user = c.get('user');
  const deleted = deletePrecedent(user.id, c.req.param('precedentId'));
  if (!deleted) return c.json({ error: 'Precedent not found' }, 404);
  return c.json({ ok: true });
});

analysisRoutes.get('/matters/:id/timeline', (c) => {
  const user = c.get('user');
  const timeline = buildMatterEvidenceTimeline(user.id, c.req.param('id'));
  if (!timeline) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ ok: true, timeline });
});

analysisRoutes.get('/matters/:id/timeline.csv', (c) => {
  const user = c.get('user');
  const timeline = buildMatterEvidenceTimeline(user.id, c.req.param('id'));
  if (!timeline) return c.json({ error: 'Matter not found' }, 404);
  const csv = exportTimelineCsv(timeline);
  const safe = (timeline.matterNumber || timeline.matterId).replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safe}-timeline.csv"`,
      'Cache-Control': 'no-store',
    },
  });
});

analysisRoutes.get('/matters/:id/timeline.docx', (c) => {
  const user = c.get('user');
  const timeline = buildMatterEvidenceTimeline(user.id, c.req.param('id'));
  if (!timeline) return c.json({ error: 'Matter not found' }, 404);
  const docx = exportTimelineDocx(timeline);
  const safe = (timeline.matterNumber || timeline.matterId).replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
  return new Response(new Uint8Array(docx), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="${safe}-timeline.docx"`,
      'Cache-Control': 'no-store',
    },
  });
});

analysisRoutes.get('/matters/:id/contradictions', (c) => {
  const user = c.get('user');
  try {
    const report = buildMatterContradictions(user.id, c.req.param('id'));
    return c.json({ ok: true, report });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

analysisRoutes.get('/matters/:id/contradictions.docx', (c) => {
  const user = c.get('user');
  try {
    const report = buildMatterContradictions(user.id, c.req.param('id'));
    const docx = exportContradictionsDocx(report);
    const safe = report.matterId.replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
    return new Response(new Uint8Array(docx), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${safe}-contradictions-matrix.docx"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

// ---------- Hearing Prep, Oral Argument Roadmap & Cross-Examination Pack ----------

analysisRoutes.get('/matters/:id/hearing-prep', (c) => {
  const user = c.get('user');
  const rawMinutes = Number(c.req.query('minutes') ?? 30);
  const timeBudgetMinutes = Number.isFinite(rawMinutes) ? rawMinutes : 30;
  try {
    const pack = buildMatterHearingPrepPack(user.id, c.req.param('id'), { timeBudgetMinutes });
    return c.json({ ok: true, pack });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

analysisRoutes.get('/matters/:id/hearing-prep.docx', (c) => {
  const user = c.get('user');
  const rawMinutes = Number(c.req.query('minutes') ?? 30);
  const timeBudgetMinutes = Number.isFinite(rawMinutes) ? rawMinutes : 30;
  try {
    const pack = buildMatterHearingPrepPack(user.id, c.req.param('id'), { timeBudgetMinutes });
    const docx = exportHearingPrepDocx(pack);
    const safe = pack.matterId.replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
    return new Response(new Uint8Array(docx), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${safe}-hearing-prep-pack.docx"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

analysisRoutes.get('/matters/:id/hearing-prep.pdf', (c) => {
  const user = c.get('user');
  const rawMinutes = Number(c.req.query('minutes') ?? 30);
  const timeBudgetMinutes = Number.isFinite(rawMinutes) ? rawMinutes : 30;
  try {
    const pack = buildMatterHearingPrepPack(user.id, c.req.param('id'), { timeBudgetMinutes });
    const pdf = exportHearingPrepPdf(pack);
    const safe = pack.matterId.replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
    return new Response(new Uint8Array(pdf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${safe}-hearing-prep-pack.pdf"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

// ---------- Form 30A Affidavit of Documents & Schedule B Privilege Log ----------

const affidavitOfDocumentsSchema = z.object({
  deponentPartyName: z.string().trim().max(160).optional(),
  privilegedOverrides: z
    .array(
      z.object({
        evidenceId: z.string().trim().min(1).max(80),
        category: z.enum([
          'solicitor_client_privilege',
          'litigation_privilege',
          'settlement_privilege',
          'statutory_publication_ban',
        ]),
      }),
    )
    .max(500)
    .optional(),
  scheduleCItems: z
    .array(
      z.object({
        description: z.string().trim().min(1).max(300),
        lastKnownCustodian: z.string().trim().max(160).optional(),
        whenLostOrTransferred: z.string().trim().max(160).optional(),
      }),
    )
    .max(200)
    .optional(),
});

analysisRoutes.post('/matters/:id/affidavit-of-documents', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'draft_filing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const raw = await c.req.json().catch(() => ({}));
  const body = affidavitOfDocumentsSchema.parse(raw ?? {});
  try {
    const pack = buildAffidavitOfDocuments({
      userId: user.id,
      matterId: c.req.param('id'),
      deponentPartyName: body.deponentPartyName,
      privilegedOverrides: body.privilegedOverrides,
      scheduleCItems: body.scheduleCItems,
    });
    return c.json({ ok: true, pack });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

analysisRoutes.post('/matters/:id/affidavit-of-documents.docx', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'draft_filing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const raw = await c.req.json().catch(() => ({}));
  const body = affidavitOfDocumentsSchema.parse(raw ?? {});
  try {
    const pack = buildAffidavitOfDocuments({
      userId: user.id,
      matterId: c.req.param('id'),
      deponentPartyName: body.deponentPartyName,
      privilegedOverrides: body.privilegedOverrides,
      scheduleCItems: body.scheduleCItems,
    });
    const docx = exportAffidavitOfDocumentsDocx(pack);
    const safe = pack.matterId.replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
    return new Response(new Uint8Array(docx), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${safe}-form-30a-affidavit-of-documents.docx"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

analysisRoutes.post('/matters/:id/affidavit-of-documents.pdf', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'draft_filing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const raw = await c.req.json().catch(() => ({}));
  const body = affidavitOfDocumentsSchema.parse(raw ?? {});
  try {
    const pack = buildAffidavitOfDocuments({
      userId: user.id,
      matterId: c.req.param('id'),
      deponentPartyName: body.deponentPartyName,
      privilegedOverrides: body.privilegedOverrides,
      scheduleCItems: body.scheduleCItems,
    });
    const pdf = exportAffidavitOfDocumentsPdf(pack);
    const safe = pack.matterId.replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
    return new Response(new Uint8Array(pdf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${safe}-form-30a-affidavit-of-documents.pdf"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});
