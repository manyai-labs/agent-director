import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db.js';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { dailySpendUsd } from '../policy/broker.js';
import { isInstanceOwner } from '../runtime-settings.js';
import {
  checkCliSubscriptions,
  createCredential,
  deleteCredential,
  discoverModels,
  getEnvProviderKeys,
  isSubscriptionOwner,
  listCredentials,
  pollMinimaxOAuth,
  PROVIDER_CATALOG,
  startMinimaxOAuth,
  testCredential,
  updateCredential,
} from './registry.js';

const createProviderSchema = z.object({
  providerId: z.string().min(1).max(40),
  authMode: z.enum(['api_key', 'oauth', 'cli_sub']).default('api_key'),
  label: z.string().max(80).optional(),
  baseUrl: z.string().max(500).nullable().optional(),
  secret: z.string().max(4096).optional(),
  zdrVerified: z.boolean().optional(),
  disablePromptCache: z.boolean().optional(),
});

const patchProviderSchema = z.object({
  label: z.string().max(80).optional(),
  baseUrl: z.string().max(500).nullable().optional(),
  secret: z.string().max(4096).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  zdrVerified: z.boolean().optional(),
  disablePromptCache: z.boolean().optional(),
});

const minimaxPollSchema = z.object({
  sessionId: z.string().min(1).max(80),
});

const usageLimitsSchema = z.object({
  maxStepsPerRun: z.number().int().min(1).max(100).optional(),
  maxUsdPerRun: z.number().min(0.05).max(100).optional(),
  maxUsdPerDay: z.number().min(0.1).max(1000).optional(),
});

export function getUsageLimits(userId: string) {
  const row = db.prepare('SELECT * FROM usage_limits WHERE user_id=?').get(userId) as any;
  return {
    maxStepsPerRun: row?.max_steps_per_run ?? 30,
    maxUsdPerRun: row?.max_usd_per_run ?? 2.0,
    maxUsdPerDay: row?.max_usd_per_day ?? 20.0,
  };
}

export const providersApi = new Hono<AuthVars>();
providersApi.use('*', requireUser);

providersApi.get('/', async (c) => {
  const user = c.get('user');
  const ownerCli = isSubscriptionOwner(user);
  const cliStatus = ownerCli ? await checkCliSubscriptions() : null;
  return c.json({
    catalog: PROVIDER_CATALOG,
    credentials: listCredentials(user.id),
    cliStatus,
    subscriptionCliAllowed: ownerCli,
    usageLimits: getUsageLimits(user.id),
    todayUsd: dailySpendUsd(user.id),
    envProviderKeys: isInstanceOwner(user) ? getEnvProviderKeys() : [],
  });
});

providersApi.get('/cli-status', async (c) => {
  const user = c.get('user');
  if (!isSubscriptionOwner(user)) {
    return c.json({ error: 'Local CLI subscriptions are only available to the owner in single-owner local mode.' }, 403);
  }
  const fresh = c.req.query('fresh') === '1';
  return c.json({ cliStatus: await checkCliSubscriptions({ fresh }) });
});

providersApi.post('/', async (c) => {
  const user = c.get('user');
  const body = createProviderSchema.parse(await c.req.json());
  try {
    const credential = await createCredential(user.id, body);
    return c.json({ credential }, 201);
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, 400);
  }
});

providersApi.patch('/:id', async (c) => {
  const user = c.get('user');
  const body = patchProviderSchema.parse(await c.req.json());
  try {
    const credential = await updateCredential(user.id, c.req.param('id'), body);
    if (!credential) return c.json({ error: 'not found' }, 404);
    return c.json({ credential });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, 400);
  }
});

providersApi.delete('/:id', (c) => {
  const user = c.get('user');
  const ok = deleteCredential(user.id, c.req.param('id'));
  return ok ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

providersApi.post('/:id/test', async (c) => {
  const user = c.get('user');
  try {
    const result = await testCredential(user.id, c.req.param('id'));
    return c.json(result);
  } catch (e: any) {
    return c.json({ ok: false, latencyMs: 0, error: String(e?.message ?? e) }, 404);
  }
});

providersApi.get('/:id/models', async (c) => {
  const user = c.get('user');
  const models = await discoverModels(user.id, c.req.param('id'));
  return c.json({ models });
});

providersApi.post('/minimax-oauth/start', async (c) => {
  const user = c.get('user');
  try {
    const session = await startMinimaxOAuth(user.id);
    return c.json(session);
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, 502);
  }
});

providersApi.post('/minimax-oauth/poll', async (c) => {
  const user = c.get('user');
  const { sessionId } = minimaxPollSchema.parse(await c.req.json());
  try {
    const result = await pollMinimaxOAuth(user.id, sessionId);
    return c.json(result);
  } catch (e: any) {
    return c.json({ status: 'error', error: String(e?.message ?? e) }, 502);
  }
});

providersApi.get('/usage-limits', (c) => {
  const userId = c.get('user').id;
  return c.json({ limits: getUsageLimits(userId), todayUsd: dailySpendUsd(userId) });
});

providersApi.put('/usage-limits', async (c) => {
  const user = c.get('user');
  const cur = getUsageLimits(user.id);
  const p = usageLimitsSchema.parse(await c.req.json());
  const next = {
    maxStepsPerRun: p.maxStepsPerRun ?? cur.maxStepsPerRun,
    maxUsdPerRun: p.maxUsdPerRun ?? cur.maxUsdPerRun,
    maxUsdPerDay: p.maxUsdPerDay ?? cur.maxUsdPerDay,
  };
  db.prepare(
    `INSERT INTO usage_limits(user_id, max_steps_per_run, max_usd_per_run, max_usd_per_day)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       max_steps_per_run=excluded.max_steps_per_run,
       max_usd_per_run=excluded.max_usd_per_run,
       max_usd_per_day=excluded.max_usd_per_day`,
  ).run(user.id, next.maxStepsPerRun, next.maxUsdPerRun, next.maxUsdPerDay);
  return c.json({ limits: next });
});
