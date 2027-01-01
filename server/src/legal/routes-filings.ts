import fsSync from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db.js';
import type { AuthVars } from '../lib/auth.js';
import { dispatchLegalFilingAlert } from '../notify/out-of-band.js';
import { getBotRow, updateRow } from '../store.js';
import { assembleBookOfAuthorities } from './boa-bundler.js';
import { assembleMotionRecordBundle } from './bundler.js';
import {
  attestMatterFilingCheck,
  getMatter,
  getMatterFilingCheck,
  listMatterFilingChecks,
  recordLegalAudit,
  resolveMatterFilePath,
} from './matters.js';
import { checkMatterAccess } from './matter-rbac.js';
import { assertSafePdfPath, getPdfInfo, renderPdfPagePng } from './pdf-preview.js';
import { mapPdfErrorStatus } from './routes-evidence.js';
import {
  extractArtifactsMeta,
  normalizeCourtSpecForMatter,
  runAssembleAndValidateForMatter,
  runOfflineValidateForMatter,
  serializeFilingCheckForApi,
} from './tools.js';

export const filingsRoutes = new Hono<AuthVars>();

const bundleRecordSchema = z.object({
  title: z.string().trim().min(1).max(200),
  jurisdiction: z.string().trim().min(1).max(64).optional(),
  includeSchedules: z.boolean().optional(),
  includeBacksheet: z.boolean().optional(),
  citationIds: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
  volumeCapPages: z.number().int().min(1).max(5000).optional(),
  volumeCapMb: z.number().positive().max(2000).optional(),
  courtName: z.string().trim().max(160).optional(),
  courtFileNumber: z.string().trim().max(80).optional(),
  deponentName: z.string().trim().max(160).optional(),
  unswornWatermark: z.union([z.string().max(200), z.boolean()]).optional(),
  items: z
    .array(
      z.object({
        tabLabel: z.string().trim().min(1).max(200),
        evidenceId: z.string().trim().min(1).max(80).optional(),
        exhibitLetter: z.string().trim().max(8).optional(),
        filingCheckId: z.string().trim().min(1).max(80).optional(),
        pdfPath: z.string().trim().min(1).max(500).optional(),
        spec: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .min(1)
    .max(100),
});

function lookupOwnedFilingCheck(userId: string, checkId: string, expectedMatterId?: string) {
  const row = db
    .prepare('SELECT id, matter_id FROM matter_filing_checks WHERE id=?')
    .get(checkId) as { id: string; matter_id: string } | undefined;
  if (!row) return null;
  if (expectedMatterId && row.matter_id !== expectedMatterId) return null;
  if (!getMatter(userId, row.matter_id)) return null;
  return getMatterFilingCheck(row.matter_id, row.id);
}

function resolveContainedFilingPdf(
  check: NonNullable<ReturnType<typeof lookupOwnedFilingCheck>>,
  rawVariant: string | undefined,
): { pdfAbs: string; allowedRoot: string; variant: 'filing_copy' | 'service_copy' } {
  const norm = String(rawVariant ?? 'filing_copy').trim().toLowerCase();
  const variant: 'filing_copy' | 'service_copy' =
    norm === 'service_copy' || norm === 'service_pdf' ? 'service_copy' : 'filing_copy';
  const arts = extractArtifactsMeta(check);
  const targetRel =
    variant === 'service_copy'
      ? arts.servicePdfRelPath
      : arts.filingPdfRelPath ?? (check.artifactPath?.toLowerCase().endsWith('.pdf') ? check.artifactPath : null);
  if (!targetRel) {
    throw new Error(`PDF variant "${variant}" not found for this filing check.`);
  }
  const allowedRoot = fsSync.realpathSync(resolveMatterFilePath(check.matterId, 'filings'));
  const absPath = resolveMatterFilePath(check.matterId, targetRel);
  const safe = assertSafePdfPath(absPath, allowedRoot);
  return { pdfAbs: safe.realPath, allowedRoot, variant };
}

function markFilingCheckCardsAttested(userId: string, matterId: string, checkId: string, attestedAt: number) {
  const bots = db.prepare('SELECT id, generation FROM bots WHERE user_id=?').all(userId) as {
    id: string;
    generation: number;
  }[];
  for (const b of bots) {
    const rows = db
      .prepare(
        "SELECT seq, body FROM rows WHERE bot_id=? AND generation=? AND kind='card' AND (matter_id=? OR matter_id IS NULL) ORDER BY seq DESC LIMIT 40",
      )
      .all(b.id, b.generation, matterId) as { seq: number; body: string }[];
    for (const r of rows) {
      try {
        const body = JSON.parse(r.body);
        if (body?.type === 'card' && body.card === 'filing_check' && body.checkId === checkId) {
          updateRow(b.id, r.seq, { ...body, attestedByUserAt: attestedAt, status: 'attested' });
        }
      } catch {
        /* ignore malformed row */
      }
    }
  }
}

const handleAttestFilingCheck = async (c: any, checkId: string, expectedMatterId?: string) => {
  const user = c.get('user');
  const check = lookupOwnedFilingCheck(user.id, checkId, expectedMatterId);
  if (!check) return c.json({ error: 'Filing check not found' }, 404);
  const access = checkMatterAccess(user.id, check.matterId, 'attest_export');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const body = (await c.req.json().catch(() => ({}))) as { attested?: boolean };
  if (body?.attested === false) {
    return c.json({ error: 'Attestation cannot be revoked once confirmed; re-validate after edits.' }, 400);
  }
  const res = attestMatterFilingCheck(user.id, check.matterId, check.id);
  if (!res.ok) return c.json({ error: res.error }, res.status as any);
  if (res.check.attestedByUserAt) {
    markFilingCheckCardsAttested(user.id, res.check.matterId, res.check.id, res.check.attestedByUserAt);
  }
  return c.json({ ok: true, filingCheck: serializeFilingCheckForApi(res.check) });
};

const handleExportFilingCheck = (c: any, checkId: string, expectedMatterId?: string) => {
  const user = c.get('user');
  const check = lookupOwnedFilingCheck(user.id, checkId, expectedMatterId);
  if (!check) return c.json({ error: 'Filing check not found' }, 404);

  // HARD HUMAN & VALIDATOR GATE — ZERO BYPASS
  if (check.verdict === 'block') {
    return c.json(
      {
        error:
          'Export blocked: Pre-Filing Validator verdict is BLOCK. Resolve all blocking compliance, citation, quotation, or redaction issues before exporting.',
      },
      422,
    );
  }
  if (!check.attestedByUserAt) {
    return c.json(
      {
        error:
          'Export blocked: mandatory human review and attestation (attested_by_user_at) is required before releasing filing artifacts.',
      },
      403,
    );
  }

  const rawVariant = String(c.req.query('variant') ?? c.req.query('format') ?? 'filing_copy')
    .trim()
    .toLowerCase();
  const arts = extractArtifactsMeta(check);
  let targetRel: string | null = null;
  let mime = 'application/pdf';

  if (rawVariant === 'docx') {
    targetRel = arts.docxRelPath;
    mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  } else if (rawVariant === 'service_copy' || rawVariant === 'service_pdf') {
    targetRel = arts.servicePdfRelPath;
    mime = 'application/pdf';
  } else if (rawVariant === 'service_docx') {
    targetRel = arts.serviceDocxRelPath;
    mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  } else if (rawVariant === 'filing_copy' || rawVariant === 'pdf' || rawVariant === 'standard') {
    targetRel = arts.filingPdfRelPath ?? check.artifactPath;
    mime = targetRel?.endsWith('.docx')
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : 'application/pdf';
  } else {
    return c.json({ error: `Unsupported export format/variant: ${rawVariant}` }, 400);
  }

  if (!targetRel) {
    return c.json({ error: `Requested artifact variant "${rawVariant}" does not exist for this filing check.` }, 404);
  }

  try {
    const filingsDir = fsSync.realpathSync(resolveMatterFilePath(check.matterId, 'filings'));
    const absPath = resolveMatterFilePath(check.matterId, targetRel);
    if (!fsSync.existsSync(absPath)) {
      return c.json({ error: 'Filing artifact file not found on disk.' }, 404);
    }
    const realTarget = fsSync.realpathSync(absPath);
    if (!realTarget.startsWith(`${filingsDir}${path.sep}`)) {
      return c.json({ error: 'Filing export containment check failed.' }, 403);
    }
    const bytes = fsSync.readFileSync(realTarget);
    const filename = path.basename(realTarget).replace(/["\r\n]/g, '_');

    recordLegalAudit({
      userId: user.id,
      matterId: check.matterId,
      actor: 'user',
      action: 'legal:filing_exported',
      detail: { checkId: check.id, variant: rawVariant, filename, byteSize: bytes.byteLength },
    });

    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 403);
  }
};

// Standalone Filing Check Attest & Export
filingsRoutes.post('/filing-checks/:id/attest', (c) => handleAttestFilingCheck(c, c.req.param('id')));
filingsRoutes.get('/filing-checks/:id/export', (c) => handleExportFilingCheck(c, c.req.param('id')));

// Matter-scoped Filing Checks, Assemble, Validate, Attest, Export, Preview & Bundle
const handleListFilingChecks = (c: any) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const checks = listMatterFilingChecks(user.id, matter.id).map(serializeFilingCheckForApi);
  return c.json({ filingChecks: checks });
};

filingsRoutes.get('/matters/:id/filing-checks', handleListFilingChecks);
filingsRoutes.get('/matters/:id/filings/checks', handleListFilingChecks);

const handleAssemble = async (c: any) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'draft_filing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = (await c.req.json()) as Record<string, any>;
  const rawSpec = body?.spec && typeof body.spec === 'object' ? body.spec : body;
  let botId: string | null = null;
  if (typeof body?.botId === 'string' && body.botId.trim()) {
    const bot = getBotRow(body.botId.trim());
    if (bot && bot.user_id === user.id) botId = bot.id;
  }
  try {
    const res = await runAssembleAndValidateForMatter({
      userId: user.id,
      matter,
      rawSpec,
      baseFilename: typeof body?.baseFilename === 'string' ? body.baseFilename : undefined,
      enablePdfA: body?.enablePdfA !== false,
      botId,
    });
    if (matter.privacyTier !== 'strict_local') {
      void dispatchLegalFilingAlert({
        userId: user.id,
        matterCode: matter.id,
        formCode: res.filingCheck.formCode,
        verdict: res.filingCheck.verdict,
        kind: 'filing',
      }).catch(() => {});
    }
    return c.json(
      {
        filingCheck: serializeFilingCheckForApi(res.filingCheck),
        docxPath: res.artifacts.docxRelPath,
        filingPdfPath: res.artifacts.filingPdfRelPath,
        servicePdfPath: res.artifacts.servicePdfRelPath,
        assembly: res.assembly,
        validation: res.validation,
      },
      201,
    );
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
};

filingsRoutes.post('/matters/:id/assemble', handleAssemble);
filingsRoutes.post('/matters/:id/filings/assemble', handleAssemble);

const handleValidate = async (c: any) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'draft_filing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = (await c.req.json()) as Record<string, any>;
  const rawSpec = body?.spec && typeof body.spec === 'object' ? body.spec : body;
  try {
    const res = runOfflineValidateForMatter({
      userId: user.id,
      matter,
      rawSpec,
      artifactPath: typeof body?.artifactPath === 'string' ? body.artifactPath : undefined,
      filingPdfPath: typeof body?.filingPdfPath === 'string' ? body.filingPdfPath : undefined,
      filingDocxPath: typeof body?.filingDocxPath === 'string' ? body.filingDocxPath : undefined,
      servicePdfPath: typeof body?.servicePdfPath === 'string' ? body.servicePdfPath : undefined,
      persistCheck: body?.persist !== false,
    });
    return c.json({
      filingCheck: res.filingCheck ? serializeFilingCheckForApi(res.filingCheck) : null,
      validation: res.validation,
    });
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
};

filingsRoutes.post('/matters/:id/validate', handleValidate);
filingsRoutes.post('/matters/:id/filings/validate', handleValidate);

filingsRoutes.post('/matters/:id/filing-checks/:checkId/attest', (c) =>
  handleAttestFilingCheck(c, c.req.param('checkId'), c.req.param('id')),
);
filingsRoutes.get('/matters/:id/filing-checks/:checkId/export', (c) =>
  handleExportFilingCheck(c, c.req.param('checkId'), c.req.param('id')),
);

filingsRoutes.get('/matters/:id/filing-checks/:checkId/pdf-info', async (c) => {
  const user = c.get('user');
  const check = lookupOwnedFilingCheck(user.id, c.req.param('checkId'), c.req.param('id'));
  if (!check) return c.json({ error: 'Filing check not found' }, 404);
  try {
    const { pdfAbs, allowedRoot, variant } = resolveContainedFilingPdf(check, c.req.query('variant'));
    const info = await getPdfInfo(pdfAbs, allowedRoot);
    return c.json({ ...info, variant });
  } catch (err: unknown) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, mapPdfErrorStatus(err));
  }
});

filingsRoutes.get('/matters/:id/filing-checks/:checkId/page/:page', async (c) => {
  const user = c.get('user');
  const check = lookupOwnedFilingCheck(user.id, c.req.param('checkId'), c.req.param('id'));
  if (!check) return c.json({ error: 'Filing check not found' }, 404);

  const page = Number(c.req.param('page'));
  if (!Number.isInteger(page) || page < 1) {
    return c.json({ error: 'Page number must be a positive integer.' }, 400);
  }
  const dpiRaw = c.req.query('dpi');
  const dpi = dpiRaw !== undefined ? Number(dpiRaw) : 150;

  try {
    const { pdfAbs, allowedRoot } = resolveContainedFilingPdf(check, c.req.query('variant'));
    const rendered = await renderPdfPagePng(pdfAbs, page, dpi, allowedRoot);
    return new Response(new Uint8Array(rendered.png), {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=60',
        'X-Content-Type-Options': 'nosniff',
        'X-PDF-Page': String(rendered.page),
        'X-PDF-Page-Count': String(rendered.pageCount),
      },
    });
  } catch (err: unknown) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, mapPdfErrorStatus(err));
  }
});

filingsRoutes.post('/matters/:id/bundle-record', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'draft_filing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);

  const body = bundleRecordSchema.parse(await c.req.json());

  try {
    const resolvedItems = body.items.map((item) => {
      if (item.pdfPath) {
        if (path.isAbsolute(item.pdfPath)) {
          throw new Error('Absolute pdfPath values are forbidden; use matter-relative paths.');
        }
        const abs = resolveMatterFilePath(matter.id, item.pdfPath);
        return {
          tabLabel: item.tabLabel,
          pdfPath: abs,
          ...(item.exhibitLetter ? { exhibitLetter: item.exhibitLetter } : {}),
        };
      }
      if (item.filingCheckId) {
        const fc = lookupOwnedFilingCheck(user.id, item.filingCheckId, matter.id);
        if (!fc) throw new Error(`Filing check "${item.filingCheckId}" not found in this matter.`);
        const arts = extractArtifactsMeta(fc);
        const rel = arts.filingPdfRelPath ?? (fc.artifactPath?.toLowerCase().endsWith('.pdf') ? fc.artifactPath : null);
        if (!rel) throw new Error(`Filing check "${item.filingCheckId}" has no PDF artifact to bundle.`);
        const abs = resolveMatterFilePath(matter.id, rel);
        return {
          tabLabel: item.tabLabel,
          pdfPath: abs,
          ...(item.exhibitLetter ? { exhibitLetter: item.exhibitLetter } : {}),
        };
      }
      if (item.spec) {
        return {
          tabLabel: item.tabLabel,
          spec: normalizeCourtSpecForMatter(item.spec, matter),
          ...(item.exhibitLetter ? { exhibitLetter: item.exhibitLetter } : {}),
        };
      }
      return {
        tabLabel: item.tabLabel,
        ...(item.evidenceId ? { evidenceId: item.evidenceId } : {}),
        ...(item.exhibitLetter ? { exhibitLetter: item.exhibitLetter } : {}),
      };
    });

    const res = await assembleMotionRecordBundle({
      userId: user.id,
      matterId: matter.id,
      title: body.title,
      jurisdiction: body.jurisdiction || matter.jurisdiction,
      items: resolvedItems,
      includeSchedules: body.includeSchedules,
      includeBacksheet: body.includeBacksheet,
      citationIds: body.citationIds,
      volumeCapPages: body.volumeCapPages,
      volumeCapMb: body.volumeCapMb,
      courtName: body.courtName,
      courtFileNumber: body.courtFileNumber,
      deponentName: body.deponentName,
      unswornWatermark: body.unswornWatermark,
    });

    return c.json(
      {
        ok: true,
        filingCheckId: res.filingCheckId,
        filingCheck: serializeFilingCheckForApi(res.filingCheck),
        volumes: res.volumes.map((v) => ({
          volumeNumber: v.volumeNumber,
          totalVolumes: v.totalVolumes,
          path: v.relPath,
          relPath: v.relPath,
          pageCount: v.pageCount,
          byteSize: v.byteSize,
          sha256: v.sha256,
          isPdfA: v.isPdfA,
          bookmarks: v.bookmarks,
        })),
        totalPages: res.totalPages,
        bookmarks: res.bookmarks,
        schedules: res.schedules
          ? {
              ok: true,
              ...res.schedules,
              scheduleA: res.schedules.scheduleA.map((a) => ({
                ...a,
                citationId: a.id,
                canonicalCitation: a.citation,
                badge: a.verificationBadge,
              })),
              scheduleB: res.schedules.scheduleB.map((b) => ({
                ...b,
                citationId: b.id,
                canonicalCitation: b.citation,
              })),
              verifiedCount: res.schedules.scheduleA.length + res.schedules.scheduleB.length,
            }
          : null,
        validation: res.validation,
        warnings: res.warnings,
      },
      201,
    );
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

const boaSchema = z.object({
  title: z.string().trim().min(1).max(180).optional(),
  citationIds: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
  includeMetadataOnlyStubs: z.boolean().optional(),
  includeBacksheet: z.boolean().optional(),
  volumeCapPages: z.number().int().min(1).max(5000).optional(),
  volumeCapMb: z.number().positive().max(2000).optional(),
});

filingsRoutes.post('/matters/:id/boa', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'draft_filing');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const raw = await c.req.json().catch(() => ({}));
  const parsed = boaSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid Book of Authorities payload.' }, 400);
  }
  try {
    const res = await assembleBookOfAuthorities({
      userId: user.id,
      matterId: matter.id,
      ...parsed.data,
    });
    return c.json(
      {
        ok: true,
        title: res.title,
        includedCount: res.includedCount,
        fullTextCount: res.fullTextCount,
        metadataOnlyCount: res.metadataOnlyCount,
        excludedUnverifiedCount: res.excludedUnverifiedCount,
        overturnedWarnings: res.overturnedWarnings,
        totalPages: res.totalPages,
        volumes: res.volumes.map((v) => ({
          volumeNumber: v.volumeNumber,
          totalVolumes: v.totalVolumes,
          relPath: v.relPath,
          pageCount: v.pageCount,
          byteSize: v.byteSize,
          sha256: v.sha256,
          isPdfA: v.isPdfA,
        })),
        filingCheckId: res.filingCheckId,
        filingCheck: serializeFilingCheckForApi(res.filingCheck),
        warnings: res.warnings,
      },
      201,
    );
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});
