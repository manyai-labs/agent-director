import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVars } from '../lib/auth.js';
import type { EvidenceSourceOrigin } from '../types.js';
import {
  attachDisclosureMount,
  browseSafeLocalFolders,
  detachDisclosureMount,
  DisclosureMountError,
  listDisclosureFiles,
  listMatterDisclosureMounts,
  promoteDisclosureFileToEvidence,
} from './disclosure-mounts.js';
import { getMountIndexStats, indexDisclosureMount } from './disclosure-index.js';
import { cancelLegalJob, enqueueLegalJob, getLegalJob, listMatterLegalJobs, type LegalJobKind } from './legal-jobs.js';
import { checkMatterAccess } from './matter-rbac.js';
import { getMatter } from './matters.js';
import { enrichEvidenceForApi } from './routes-evidence.js';

export const disclosureRoutes = new Hono<AuthVars>();

const SOURCE_ORIGIN_ENUM = z.enum([
  'client_provided',
  'opposing_discovery_r30_1',
  'crown_disclosure',
  'public_record',
]);

const attachMountSchema = z.object({
  hostPath: z.string().trim().min(1).max(1024),
  label: z.string().trim().max(120).optional(),
  sourceOrigin: SOURCE_ORIGIN_ENUM.optional(),
  publicationBanNote: z.string().trim().max(400).optional(),
});

const promoteMountFileSchema = z.object({
  relPath: z.string().trim().min(1).max(1024),
  exhibitLabel: z.string().trim().max(120).optional(),
});

function mountErrorStatus(err: unknown): 400 | 403 | 404 | 409 | 500 {
  if (err instanceof DisclosureMountError) {
    if (err.statusCode === 403) return 403;
    if (err.statusCode === 404) return 404;
    if (err.statusCode === 409) return 409;
    return 400;
  }
  return 400;
}

disclosureRoutes.get('/local-folders', (c) => {
  const user = c.get('user');
  const dir = c.req.query('dir') || undefined;
  try {
    const res = browseSafeLocalFolders(user.id, dir);
    return c.json({ ok: true, ...res });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, mountErrorStatus(err));
  }
});

disclosureRoutes.get('/matters/:id/disclosure-mounts', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const mounts = listMatterDisclosureMounts(user.id, matter.id);
  return c.json({ mounts });
});

disclosureRoutes.post('/matters/:id/disclosure-mounts', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = attachMountSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid disclosure folder payload.' }, 400);
  }
  try {
    const mount = attachDisclosureMount(user.id, matter.id, {
      hostPath: parsed.data.hostPath,
      label: parsed.data.label,
      sourceOrigin: parsed.data.sourceOrigin as EvidenceSourceOrigin | undefined,
      publicationBanNote: parsed.data.publicationBanNote,
    });
    return c.json({ ok: true, mount }, 201);
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, mountErrorStatus(err));
  }
});

disclosureRoutes.delete('/matters/:id/disclosure-mounts/:mountId', (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  try {
    const removed = detachDisclosureMount(user.id, c.req.param('id'), c.req.param('mountId'));
    if (!removed) return c.json({ error: 'Disclosure mount not found' }, 404);
    return c.json({ ok: true });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, mountErrorStatus(err));
  }
});

disclosureRoutes.get('/matters/:id/disclosure-mounts/:mountId/files', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const subPath = c.req.query('subPath') || c.req.query('subdir') || '';
  const limit = Number.parseInt(c.req.query('limit') || '100', 10);
  try {
    const res = listDisclosureFiles(user.id, matter.id, {
      mountId: c.req.param('mountId'),
      subPath,
      limit: Number.isFinite(limit) ? limit : 100,
    });
    return c.json({ ok: true, ...res });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, mountErrorStatus(err));
  }
});

disclosureRoutes.post('/matters/:id/disclosure-mounts/:mountId/promote', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = promoteMountFileSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid promote payload.' }, 400);
  }
  try {
    const evidence = await promoteDisclosureFileToEvidence(user.id, matter.id, {
      mountId: c.req.param('mountId'),
      relPath: parsed.data.relPath,
      exhibitLabel: parsed.data.exhibitLabel,
    });
    return c.json({ ok: true, evidence: enrichEvidenceForApi(matter.id, evidence) }, 201);
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, mountErrorStatus(err));
  }
});

disclosureRoutes.get('/matters/:id/disclosure-mounts/:mountId/index-stats', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const stats = getMountIndexStats(user.id, matter.id, c.req.param('mountId'));
  return c.json({ ok: true, stats });
});

disclosureRoutes.post('/matters/:id/disclosure-mounts/:mountId/index', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const mountId = c.req.param('mountId');
  const mounts = listMatterDisclosureMounts(user.id, matter.id);
  const mount = mounts.find((m) => m.id === mountId);
  if (!mount) return c.json({ error: 'Disclosure mount not found' }, 404);

  const body = await c.req.json().catch(() => ({}));
  const maxFiles = typeof body?.maxFiles === 'number' ? Math.min(Math.max(1, Math.round(body.maxFiles)), 25_000) : 5000;
  const syncMode = c.req.query('sync') === '1' || body?.sync === true;

  if (syncMode) {
    try {
      const result = await indexDisclosureMount(user.id, matter.id, mount, { maxFiles });
      const stats = getMountIndexStats(user.id, matter.id, mount.id);
      return c.json({ ok: true, result, stats });
    } catch (err: any) {
      return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
    }
  }

  const job = enqueueLegalJob({
    userId: user.id,
    matterId: matter.id,
    jobKind: 'index_disclosure',
    payload: { mountId: mount.id, maxFiles },
    progressMessage: `Queued FTS5 index for "${mount.label}"`,
  });
  return c.json({ ok: true, job }, 202);
});

const enqueueJobSchema = z.object({
  jobKind: z.enum(['index_disclosure', 'ocr_exhibit', 'bates_stamp', 'transcribe_media']),
  payload: z.record(z.string(), z.unknown()).default({}),
});

disclosureRoutes.get('/matters/:id/jobs', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const jobs = listMatterLegalJobs(user.id, matter.id);
  return c.json({ ok: true, jobs });
});

disclosureRoutes.post('/matters/:id/jobs', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const raw = await c.req.json().catch(() => ({}));
  const parsed = enqueueJobSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid legal job payload.' }, 400);
  }
  try {
    const job = enqueueLegalJob({
      userId: user.id,
      matterId: matter.id,
      jobKind: parsed.data.jobKind as LegalJobKind,
      payload: parsed.data.payload,
    });
    return c.json({ ok: true, job }, 202);
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

disclosureRoutes.get('/matters/:id/jobs/:jobId', (c) => {
  const user = c.get('user');
  const job = getLegalJob(user.id, c.req.param('id'), c.req.param('jobId'));
  if (!job) return c.json({ error: 'Job not found' }, 404);
  return c.json({ ok: true, job });
});

disclosureRoutes.post('/matters/:id/jobs/:jobId/cancel', (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const job = cancelLegalJob(user.id, c.req.param('id'), c.req.param('jobId'));
  if (!job) return c.json({ error: 'Job not found' }, 404);
  return c.json({ ok: true, job });
});
