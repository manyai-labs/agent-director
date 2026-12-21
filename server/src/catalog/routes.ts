import { Hono } from 'hono';
import { z } from 'zod';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { UserError } from '../bots.js';
import { buildVerifiedReceiptMarkdown } from '../runtime/eval-twin.js';
import { exportBotMarkdownBundle } from './markdown.js';
import {
  applyBotCatalogUpdate,
  checkBotCatalogUpdate,
  DEFAULT_BOTDIRECTORY_API,
  DEFAULT_BOTDIRECTORY_MCP,
  getCatalogBot,
  hireCatalogBotBySlug,
  hireMarkdownBot,
  listBotCatalogFeedback,
  publishBotToDirectory,
  searchCatalogBots,
  shadowReplayBotCatalogUpdate,
  submitBotCatalogFeedback,
  syncBotDirectory,
  syncLocalCatalogDir,
} from './sync.js';

const syncSchema = z.object({
  baseUrl: z.string().url().max(400).optional(),
  forceReset: z.boolean().optional(),
  maxPages: z.number().int().min(1).max(20).optional(),
});

const hireSchema = z.object({
  customName: z.string().trim().min(1).max(60).optional(),
  computeTier: z.enum(['headless', 'browser', 'desktop']).optional(),
  maxDailySpendUsd: z.number().min(0.01).max(1000).nullable().optional(),
});

const importMarkdownSchema = z.object({
  markdown: z.string().trim().min(10).max(40_000),
  customName: z.string().trim().min(1).max(60).optional(),
  computeTier: z.enum(['headless', 'browser', 'desktop']).optional(),
  maxDailySpendUsd: z.number().min(0.01).max(1000).nullable().optional(),
});

const publishSchema = z.object({
  mode: z.enum(['export', 'botdirectory']).default('export'),
  category: z.string().trim().max(60).optional(),
  includeReceipt: z.boolean().optional().default(true),
  apiKey: z.string().max(512).optional(),
});

const feedbackSchema = z.object({
  works: z.boolean().default(true),
  rating: z.number().int().min(1).max(5).nullable().optional(),
  comment: z.string().trim().max(500).optional(),
  includeReceipt: z.boolean().optional().default(true),
  sendRemote: z.boolean().optional().default(true),
  apiKey: z.string().max(512).optional(),
});

export const catalogApi = new Hono<AuthVars>();
catalogApi.use('*', requireUser);

catalogApi.get('/bots', async (c) => {
  const user = c.get('user');
  const q = c.req.query('q') || undefined;
  const category = c.req.query('category') || undefined;
  const integration = c.req.query('integration') || undefined;
  const source = c.req.query('source') || undefined;
  const limitRaw = Number(c.req.query('limit') ?? 40);
  const limit = Number.isFinite(limitRaw) ? limitRaw : 40;
  const res = await searchCatalogBots(user.id, { q, category, integration, source, limit });
  return c.json({
    ...res,
    directoryApiUrl: DEFAULT_BOTDIRECTORY_API,
    directoryMcpUrl: DEFAULT_BOTDIRECTORY_MCP,
  });
});

catalogApi.get('/bots/:slug', async (c) => {
  const user = c.get('user');
  const bot = await getCatalogBot(user.id, c.req.param('slug'));
  if (!bot) return c.json({ error: 'not found' }, 404);
  return c.json({ bot });
});

catalogApi.post('/sync', async (c) => {
  const body = syncSchema.parse(await c.req.json().catch(() => ({})));
  const localDir = process.env.LOCAL_CATALOG_DIR?.trim();
  const localRes = localDir ? syncLocalCatalogDir(localDir) : { synced: 0 };
  const remoteRes = await syncBotDirectory({
    baseUrl: body.baseUrl,
    forceReset: body.forceReset,
    maxPages: body.maxPages,
  });
  return c.json({ ...remoteRes, localSynced: localRes.synced });
});

catalogApi.post('/bots/:slug/hire', async (c) => {
  const user = c.get('user');
  const body = hireSchema.parse(await c.req.json().catch(() => ({})));
  try {
    const res = await hireCatalogBotBySlug(user.id, c.req.param('slug'), body);
    return c.json(res, 201);
  } catch (err: any) {
    if (err instanceof UserError) return c.json({ error: err.message }, 409);
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

catalogApi.post('/import-markdown', async (c) => {
  const user = c.get('user');
  const body = importMarkdownSchema.parse(await c.req.json());
  try {
    const res = hireMarkdownBot(user.id, body.markdown, {
      customName: body.customName,
      computeTier: body.computeTier,
      maxDailySpendUsd: body.maxDailySpendUsd,
    });
    return c.json(res, 201);
  } catch (err: any) {
    if (err instanceof UserError) return c.json({ error: err.message }, 409);
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

catalogApi.get('/export/:botId/markdown', (c) => {
  const user = c.get('user');
  const botId = c.req.param('botId');
  const includeReceipt = c.req.query('receipt') !== '0';
  const receiptMarkdown = includeReceipt ? buildVerifiedReceiptMarkdown(botId) : undefined;
  const bundle = exportBotMarkdownBundle(user.id, botId, { receiptMarkdown });
  if (!bundle) return c.json({ error: 'not found' }, 404);
  return c.json({ bundle });
});

catalogApi.post('/publish/:botId', async (c) => {
  const user = c.get('user');
  const botId = c.req.param('botId');
  const body = publishSchema.parse(await c.req.json().catch(() => ({})));
  const receiptMarkdown = body.includeReceipt ? buildVerifiedReceiptMarkdown(botId) : undefined;
  const res = await publishBotToDirectory(user.id, botId, {
    mode: body.mode,
    category: body.category,
    receiptMarkdown,
    apiKey: body.apiKey,
  });
  return c.json(res, res.ok ? 200 : 400);
});

catalogApi.get('/updates/:botId', (c) => {
  const user = c.get('user');
  const update = checkBotCatalogUpdate(user.id, c.req.param('botId'));
  if (!update) return c.json({ error: 'not found' }, 404);
  return c.json({ update });
});

catalogApi.post('/updates/:botId/shadow-replay', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const maxRuns = Number.isFinite(Number(body?.maxRuns)) ? Math.max(1, Math.min(5, Number(body.maxRuns))) : 3;
  try {
    const res = await shadowReplayBotCatalogUpdate(user.id, c.req.param('botId'), maxRuns);
    return c.json({ ok: true, ...res });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, err instanceof UserError ? 400 : 500);
  }
});

catalogApi.post('/updates/:botId/apply', (c) => {
  const user = c.get('user');
  try {
    const res = applyBotCatalogUpdate(user.id, c.req.param('botId'));
    return c.json({ ok: true, ...res });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

catalogApi.get('/feedback/:botId', (c) => {
  const user = c.get('user');
  const feedback = listBotCatalogFeedback(user.id, c.req.param('botId'));
  return c.json({ feedback });
});

catalogApi.post('/feedback/:botId', async (c) => {
  const user = c.get('user');
  const body = feedbackSchema.parse(await c.req.json().catch(() => ({})));
  try {
    const res = await submitBotCatalogFeedback(user.id, c.req.param('botId'), {
      works: body.works,
      rating: body.rating,
      comment: body.comment,
      includeReceipt: body.includeReceipt,
      sendRemote: body.sendRemote,
      apiKey: body.apiKey,
    });
    return c.json(res, 201);
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, err instanceof UserError ? 400 : 500);
  }
});
