import crypto from 'node:crypto';
import { Cron } from 'croner';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { db, now } from './db.js';
import { env, hasGithubOAuth, hasGoogleOidc } from './env.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { createSession, destroySession, isLocalRequest, isOwnerKey, peerAddress, rateLimit, requireUser, userFromCookieHeader, type AuthVars } from './lib/auth.js';
import { consumeOAuthState, createOAuthState, finishGitHubOAuth, finishGoogleOidc, startGitHubOAuth, startGoogleOidc, type VerifiedIdentity } from './lib/oidc.js';
import { appendRow, clearConversation, deleteLive, emitBot, getBot, getBotRow, getLive, getRow, listBots, listRoutines, listRows, listTasks, searchRows, toRoutine, updateRow } from './store.js';
import { enqueue, interrupt, resolveApproval } from './agent/loop.js';
import { computerState, forgetBotFiles, refreshComputer, releaseScreen } from './computer.js';
import { activeComputeProvider } from './compute/index.js';
import { provisionEngine, removeEngine, syncPersona } from './engine.js';
import { COLORS, createBot, insertBotRow, SHAPES, UserError } from './bots.js';
import { memoryProviderFor } from './memory/ali-memory.js';
import { deletePolicy, listPolicies, recordAudit, toLegacyMode, upsertPolicy } from './policy/broker.js';
import { isSubscriptionOwner } from './providers/registry.js';
import { activeRunIdForBot, recoverIndeterminateRun, steerActiveRun, enqueueRoutineDryRun } from './runtime/run-engine.js';
import { checkMatterAccess } from './legal/matter-rbac.js';
import { getMatter, lookupRunMatterId } from './legal/matters.js';
import { activateRoutine } from './runtime/dry-run.js';
import { triggerDirectorSelfHeal } from './runtime/eval-twin.js';
import { updateEgressProxyAllowlist } from './compute/egress-proxy.js';
import { catalog, ComposioAuthError, ComposioUnavailableError, connectedToolkits, disconnect, hasComposio, invalidateConnectedCache, startConnect, toolkitInfo } from './composio.js';
import { runRoutine, scheduleRoutine, unscheduleRoutine } from './routines.js';
import { deleteEventTrigger } from './triggers.js';
import { dispatchRoomMessage } from './agent/rooms.js';
import { voiceApi } from './voice.js';
import type { AvatarColor, AvatarShape, Toolkit } from './types.js';

export const api = new Hono<AuthVars>();

// ---------- Zod input schemas ----------

const emailLoginSchema = z.object({
  email: z.string().trim().email().max(254),
  name: z.string().trim().max(120).optional(),
});

const ownerLoginSchema = emailLoginSchema.extend({
  link: z.boolean().optional(),
});

const createBotSchema = z.object({
  name: z.string().trim().min(1).max(60),
  label: z.string().trim().max(80).optional(),
  description: z.string().max(1000).optional(),
  instructions: z.string().max(20_000).optional(),
  avatarShape: z.string().optional(),
  avatarColor: z.string().optional(),
  computeTier: z.enum(['headless', 'browser', 'desktop']).optional(),
});

const patchBotSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  label: z.string().trim().max(80).optional(),
  description: z.string().max(1000).optional(),
  instructions: z.string().max(20_000).optional(),
  avatarShape: z.enum(SHAPES as [AvatarShape, ...AvatarShape[]]).optional(),
  avatarColor: z.enum(COLORS as [AvatarColor, ...AvatarColor[]]).optional(),
  effort: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),
  pinned: z.boolean().optional(),
  voice: z.string().trim().min(1).max(80).optional(),
  voiceSpeed: z.number().min(0.7).max(1.5).optional(),
  voiceLanguage: z.string().trim().min(1).max(20).optional(),
  allowedToolkits: z.array(z.string().trim().min(1).max(60)).max(50).nullable().optional(),
  maxDailySpendUsd: z.number().min(0.01).max(1000).nullable().optional(),
  maxMonthlySpendUsd: z.number().min(0.05).max(10000).nullable().optional(),
  egressAllowlist: z.array(z.string().trim().min(1).max(200)).max(100).nullable().optional(),
});

const messageSchema = z.object({
  text: z.string().trim().min(1).max(40_000),
  matterId: z.string().trim().min(1).max(80).nullable().optional(),
});

const approvalDecisionSchema = z.object({
  decision: z.enum(['allow', 'always', 'deny']),
  botScoped: z.boolean().optional(),
  editedDraft: z.object({
    to: z.string().max(300).optional(),
    subject: z.string().max(300).optional(),
    text: z.string().max(40_000).optional(),
    stripHiddenFields: z.boolean().optional(),
  }).optional(),
});

const policyPutSchema = z.object({
  tool: z.string().min(1).max(160),
  mode: z.enum(['allow', 'ask', 'block', 'always_allow', 'needs_approval', 'blocked']),
  botId: z.string().max(80).nullable().optional(),
  requireMaxTaint: z.number().int().min(0).max(3).optional(),
});

const cardAnswerSchema = z.object({
  answer: z.string().trim().min(1).max(10_000),
});

const createRoutineSchema = z.object({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(8000),
  schedule: z.string().trim().min(1).max(120),
  timezone: z.string().trim().min(1).max(80).default('UTC'),
  enabled: z.boolean().default(true),
});

const patchRoutineSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(8000).optional(),
  schedule: z.string().trim().min(1).max(120).optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  skipDryRun: z.boolean().optional(),
});

const connectAppSchema = z.object({
  botId: z.string().min(1).max(80).optional(),
  seq: z.number().int().positive().optional(),
});

const recoverRunSchema = z.object({
  action: z.enum(['verify', 'retry']),
});

const ensureComputerSchema = z.object({
  botId: z.string().min(1).max(80).optional(),
  tier: z.enum(['browser', 'desktop']).optional(),
});

/** JSON that is safe to embed inside an inline <script>: `<` can't close the tag and line separators can't break the statement. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/**
 * Who may sign in. On a public URL only ALLOWED_EMAILS get in, and with an empty list nobody does.
 * `owner` (the key that only exists on the server's machine) is always let in.
 */
function maySignIn(email: string, owner: boolean): boolean {
  if (owner) return true;
  if (env.allowedEmails.length) return env.allowedEmails.includes(email.toLowerCase());
  return env.localOnly;
}

/**
 * Transactional user + identity + initial primary bot creation.
 * If primary bot creation fails (e.g. maxBots exceeded), the user row rolls back cleanly (BUG-6).
 */
function findOrCreateUser(
  email: string,
  name?: string,
  opts: { owner?: boolean; avatarUrl?: string | null; identity?: Pick<VerifiedIdentity, 'provider' | 'subject'> } = {},
) {
  const normalizedEmail = email.trim().toLowerCase();
  const result = db.transaction(() => {
    let existing: any = null;
    if (opts.identity) {
      existing = db
        .prepare('SELECT u.* FROM auth_identities ai JOIN users u ON u.id=ai.user_id WHERE ai.provider=? AND ai.subject=?')
        .get(opts.identity.provider, opts.identity.subject);
    }
    if (!existing) {
      existing = db.prepare('SELECT * FROM users WHERE lower(email)=lower(?)').get(normalizedEmail);
    }

    const emailToCheck = existing ? String(existing.email).toLowerCase() : normalizedEmail;
    if (!maySignIn(emailToCheck, !!opts.owner)) throw new UserError('This account is not allowed to sign in here.');

    if (existing) {
      if (opts.identity) {
        db.prepare('INSERT OR IGNORE INTO auth_identities(provider,subject,user_id,email,created_at) VALUES (?,?,?,?,?)')
          .run(opts.identity.provider, opts.identity.subject, existing.id, normalizedEmail, now());
      }
      if (opts.avatarUrl && !existing.avatar_url) {
        db.prepare('UPDATE users SET avatar_url=? WHERE id=?').run(opts.avatarUrl, existing.id);
      }
      return { id: existing.id as string, isNew: false, provisionedBot: null as { id: string; kind: string } | null };
    }

    const id = newId('usr');
    db.prepare('INSERT INTO users(id,email,name,avatar_url,created_at) VALUES (?,?,?,?,?)')
      .run(id, normalizedEmail, (name?.trim() || normalizedEmail.split('@')[0]).slice(0, 120), opts.avatarUrl ?? null, now());
    if (opts.identity) {
      db.prepare('INSERT INTO auth_identities(provider,subject,user_id,email,created_at) VALUES (?,?,?,?,?)')
        .run(opts.identity.provider, opts.identity.subject, id, normalizedEmail, now());
    }
    const provisionedBot = insertBotRow(id, {
      name: env.primaryBotName,
      label: env.primaryBotLabel,
      description: 'Your main point of contact. Checks in proactively and coordinates work with your other Bots.',
      avatarShape: 'blob',
      avatarColor: 'black',
      isPrimary: true,
    });
    return { id, isNew: true, provisionedBot };
  })();

  if (result.provisionedBot) {
    if (result.provisionedBot.kind === 'managed') provisionEngine(result.provisionedBot.id);
    hub.emit(result.id, { type: 'roster' });
  }
  return { id: result.id, isNew: result.isNew };
}

// ---------- auth ----------

api.get('/auth/me', (c) => {
  const user = userFromCookieHeader(c.req.header('cookie'));
  return c.json({
    user,
    devLogin: env.devLogin,
    subscriptionCliAllowed: isSubscriptionOwner(user),
    auth: {
      google: hasGoogleOidc(),
      github: hasGithubOAuth(),
      devLogin: env.devLogin,
    },
  });
});

const TEN_MINUTES = 10 * 60_000;
const oauthStarts = rateLimit(10, TEN_MINUTES);
const devSignIns = rateLimit(10, TEN_MINUTES);
const ownerFailures = rateLimit(5, TEN_MINUTES);
const linkFailures = rateLimit(5, TEN_MINUTES);
const tooMany = (c: Context, limit: ReturnType<typeof rateLimit>, peer: string) => {
  c.header('Retry-After', String(limit.retryAfter(peer)));
  return c.text('Too many sign-in attempts from this address. Try again in a few minutes.', 429);
};

api.get('/auth/google/start', (c) => {
  if (!hasGoogleOidc()) return c.json({ error: 'Google sign-in is not configured.' }, 503);
  const peer = peerAddress(c);
  if (oauthStarts.full(peer)) return tooMany(c, oauthStarts, peer);
  oauthStarts.count(peer);
  return c.redirect(startGoogleOidc(c));
});

api.get('/auth/google/callback', async (c) => {
  try {
    const id = await finishGoogleOidc(c);
    const { id: userId } = findOrCreateUser(id.email, id.name, {
      avatarUrl: id.avatarUrl,
      identity: { provider: id.provider, subject: id.subject },
    });
    createSession(c, userId);
    return c.redirect(`${env.appUrl}/`);
  } catch (e: any) {
    if (!(e instanceof UserError)) console.error('[auth] google callback failed:', e?.message ?? e);
    return c.redirect(`${env.appUrl}/?login=failed`);
  }
});

api.get('/auth/github/start', (c) => {
  if (!hasGithubOAuth()) return c.json({ error: 'GitHub sign-in is not configured.' }, 503);
  const peer = peerAddress(c);
  if (oauthStarts.full(peer)) return tooMany(c, oauthStarts, peer);
  oauthStarts.count(peer);
  return c.redirect(startGitHubOAuth(c));
});

api.get('/auth/github/callback', async (c) => {
  try {
    const id = await finishGitHubOAuth(c);
    const { id: userId } = findOrCreateUser(id.email, id.name, {
      avatarUrl: id.avatarUrl,
      identity: { provider: id.provider, subject: id.subject },
    });
    createSession(c, userId);
    return c.redirect(`${env.appUrl}/`);
  } catch (e: any) {
    if (!(e instanceof UserError)) console.error('[auth] github callback failed:', e?.message ?? e);
    return c.redirect(`${env.appUrl}/?login=failed`);
  }
});

api.post('/auth/dev', async (c) => {
  if (!env.devLogin || !isLocalRequest(c)) return c.json({ error: 'disabled' }, 403);
  const peer = peerAddress(c);
  if (devSignIns.full(peer)) return tooMany(c, devSignIns, peer);
  devSignIns.count(peer);
  const { email, name } = emailLoginSchema.parse(await c.req.json());
  try {
    const { id } = findOrCreateUser(email, name);
    createSession(c, id);
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: e instanceof UserError ? e.message : 'could not sign in' }, 403);
  }
});

/** One-time sign-in links made by the owner endpoint. Kept in memory: a restart drops them. */
const signInLinks = new Map<string, { userId: string; expires: number }>();

api.post('/auth/owner', async (c) => {
  if (!isLocalRequest(c)) return c.json({ error: 'forbidden' }, 403);
  const peer = peerAddress(c);
  if (ownerFailures.full(peer)) return tooMany(c, ownerFailures, peer);
  if (!isOwnerKey((c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, ''))) {
    ownerFailures.count(peer);
    return c.json({ error: 'forbidden' }, 403);
  }
  const { email, name, link } = ownerLoginSchema.parse(await c.req.json());
  try {
    const { id } = findOrCreateUser(email, name, { owner: true });
    if (link) {
      const tsNow = Date.now();
      for (const [k, v] of signInLinks) if (v.expires < tsNow) signInLinks.delete(k);
      const token = crypto.randomBytes(24).toString('base64url');
      signInLinks.set(token, { userId: id, expires: tsNow + 15 * 60_000 });
      return c.json({ ok: true, url: `${env.appUrl}/api/auth/link/${token}` });
    }
    createSession(c, id, { owner: true });
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: e instanceof UserError ? e.message : 'could not sign in' }, 403);
  }
});

api.get('/auth/link/:token', (c) => {
  const peer = peerAddress(c);
  if (linkFailures.full(peer)) return tooMany(c, linkFailures, peer);
  const token = c.req.param('token');
  const l = signInLinks.get(token);
  signInLinks.delete(token);
  if (!l || l.expires < Date.now()) {
    linkFailures.count(peer);
    return c.text('This sign-in link was already used or has expired. Ask for a new one.', 410);
  }
  createSession(c, l.userId, { owner: true });
  return c.redirect('/');
});

api.post('/auth/logout', (c) => { destroySession(c); return c.json({ ok: true }); });

// Everything below requires a session, except the exact GET callback for app connections.
api.use('/*', async (c, next) => {
  const open = c.req.path.startsWith('/api/auth/') || (c.req.method === 'GET' && c.req.path === '/api/apps/callback') || c.req.path === '/api/health';
  return open ? next() : requireUser(c, next);
});

// ---------- events (SSE) ----------

const MAX_SSE_PER_USER = 12;
const MAX_SSE_QUEUE = 512;
const activeSseByUser = new Map<string, number>();

api.get('/events', (c) => {
  const user = c.get('user');
  const curCount = activeSseByUser.get(user.id) ?? 0;
  if (curCount >= MAX_SSE_PER_USER) {
    return c.json({ error: 'Too many open event streams.' }, 429);
  }
  activeSseByUser.set(user.id, curCount + 1);
  return streamSSE(c, async (stream) => {
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    const unsub = hub.subscribe(user.id, (ev) => {
      if (closed) return;
      if (queue.length >= MAX_SSE_QUEUE) {
        // Drop oldest burst frame and keep connection bounded instead of OOMing on a stalled tab.
        queue.shift();
      }
      queue.push(JSON.stringify(ev));
      wake?.();
    });
    const finish = () => {
      if (closed) return;
      closed = true;
      unsub();
      wake?.();
      const rem = (activeSseByUser.get(user.id) ?? 1) - 1;
      if (rem <= 0) activeSseByUser.delete(user.id);
      else activeSseByUser.set(user.id, rem);
    };
    stream.onAbort(finish);
    try {
      await stream.writeSSE({ data: JSON.stringify({ type: 'hello', serverTime: now() }) });
      while (!stream.aborted && !closed) {
        if (!queue.length) {
          let hbTimer: NodeJS.Timeout | undefined;
          await new Promise<void>((resolve) => {
            const done = () => {
              if (hbTimer) clearTimeout(hbTimer);
              wake = null;
              resolve();
            };
            wake = done;
            hbTimer = setTimeout(done, 20_000);
          });
          if (stream.aborted || closed) break;
          if (!queue.length) {
            await stream.writeSSE({ data: JSON.stringify({ type: 'ping' }) });
            continue;
          }
        }
        while (queue.length && !stream.aborted && !closed) {
          await stream.writeSSE({ data: queue.shift()! });
        }
      }
    } finally {
      finish();
    }
  });
});

// ---------- search (FTS5) ----------

function resolveOwnedMatterId(
  userId: string,
  raw: string | null | undefined,
): { ok: true; matterId: string | null } | { ok: false; error: string } {
  const clean = typeof raw === 'string' ? raw.trim() : '';
  if (!clean) return { ok: true, matterId: null };
  const matter = getMatter(userId, clean);
  if (!matter) return { ok: false, error: 'Matter not found.' };
  return { ok: true, matterId: matter.id };
}

api.get('/search', (c) => {
  const user = c.get('user');
  const q = (c.req.query('q') ?? '').trim();
  const botId = c.req.query('botId')?.trim() || undefined;
  const mRes = resolveOwnedMatterId(user.id, c.req.query('matterId'));
  if (!mRes.ok) return c.json({ error: mRes.error }, 404);
  const rawLimit = Number(c.req.query('limit') ?? 30);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.floor(rawLimit)), 100) : 30;
  if (!q) return c.json({ hits: [] });
  return c.json({ hits: searchRows(user.id, q, { botId, limit, matterId: mRes.matterId }) });
});

// ---------- bots ----------

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

api.get('/bots', (c) => {
  const bots = listBots(c.get('user').id);
  return c.json({ bots, live: bots.map((b) => getLive(b.id)) });
});

api.post('/bots', async (c) => {
  const body = createBotSchema.parse(await c.req.json());
  try {
    return c.json({ bot: createBot(c.get('user').id, body) });
  } catch (e: any) {
    if (e instanceof UserError) return c.json({ error: e.message }, 409);
    throw e;
  }
});

api.patch('/bots/:id', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = patchBotSchema.parse(await c.req.json());
  const cols: Record<string, string> = {
    name: 'name', label: 'label', description: 'description', instructions: 'instructions',
    avatarShape: 'avatar_shape', avatarColor: 'avatar_color', effort: 'effort',
    pinned: 'pinned', voice: 'voice', voiceSpeed: 'voice_speed', voiceLanguage: 'voice_language',
    maxDailySpendUsd: 'max_daily_spend_usd', maxMonthlySpendUsd: 'max_monthly_spend_usd',
  };
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [k, col] of Object.entries(cols)) {
    const val = (p as Record<string, unknown>)[k];
    if (val !== undefined) {
      sets.push(`${col}=?`);
      params.push(typeof val === 'boolean' ? (val ? 1 : 0) : val);
    }
  }
  if (p.allowedToolkits !== undefined) {
    sets.push('allowed_toolkits_json=?');
    params.push(p.allowedToolkits === null ? null : JSON.stringify(p.allowedToolkits.map((s) => s.toLowerCase())));
  }
  if (p.egressAllowlist !== undefined) {
    sets.push('egress_allowlist_json=?');
    params.push(p.egressAllowlist === null ? null : JSON.stringify(p.egressAllowlist.map((s) => s.toLowerCase())));
    updateEgressProxyAllowlist(b.id, p.egressAllowlist);
  }
  if (sets.length) {
    params.push(now(), b.id);
    db.prepare(`UPDATE bots SET ${sets.join(', ')}, updated_at=? WHERE id=?`).run(...params);
  }
  if (b.kind !== 'room') {
    if (['name', 'label', 'description'].some((k) => (p as Record<string, unknown>)[k] !== undefined)) syncPersona(b.id);
  }
  emitBot(b.id);
  return c.json({ bot: getBot(b.id) });
});

api.delete('/bots/:id', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  for (const r of listRoutines(b.id)) {
    unscheduleRoutine(r.id);
    await deleteEventTrigger(r.id).catch(() => {});
  }
  if (b.kind !== 'room') {
    const compute = activeComputeProvider();
    if (compute) {
      await compute.destroy(b.id).catch((e) => console.warn('[compute] destroy failed', e?.message ?? e));
    }
    await removeEngine(b.id).catch((e) => console.warn('[engine] remove failed', e?.message ?? e));
    await releaseScreen(b.id).catch((e) => console.warn('[computer] release failed', e?.message ?? e));
    await forgetBotFiles(b.id).catch((e) => console.warn('[computer] cleanup failed', e?.message ?? e));
  }
  deleteLive(b.id);
  db.prepare('DELETE FROM screens WHERE bot_id=?').run(b.id);
  db.prepare('DELETE FROM bots WHERE id=?').run(b.id);
  hub.emit(c.get('user').id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/primary', (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (b.kind === 'room') return c.json({ error: 'A group chat cannot be the primary bot.' }, 400);
  db.prepare('UPDATE bots SET is_primary = (id = ?) WHERE user_id=?').run(b.id, user.id);
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/read', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET unread=0 WHERE id=?').run(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

// ---------- conversation ----------

function parseOptInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

api.get('/bots/:id/rows', (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const mRes = resolveOwnedMatterId(user.id, c.req.query('matterId'));
  if (!mRes.ok) return c.json({ error: mRes.error }, 404);
  const beforeSeq = parseOptInt(c.req.query('beforeSeq'));
  const afterRev = parseOptInt(c.req.query('afterRev'));
  const generation = parseOptInt(c.req.query('generation'));
  const rawLimit = parseOptInt(c.req.query('limit')) ?? 200;
  const limit = Math.min(Math.max(1, rawLimit), 500);
  const result = listRows(b.id, { beforeSeq, afterRev, generation, limit, matterId: mRes.matterId });
  return c.json(result);
});

api.post('/bots/:id/messages', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { text, matterId: rawMatterId } = messageSchema.parse(await c.req.json());
  const mRes = resolveOwnedMatterId(user.id, rawMatterId);
  if (!mRes.ok) return c.json({ error: mRes.error }, 404);
  const matterId = mRes.matterId;
  if (matterId) {
    const access = checkMatterAccess(user.id, matterId, 'write_evidence');
    if (!access.ok) return c.json({ error: access.error }, access.status);
  }
  const row = appendRow(b.id, 'message', { type: 'message', role: 'user', text }, { matterId });
  if (b.kind === 'room') dispatchRoomMessage(b.id, text, enqueue, { matterId });
  else enqueue(b.id, { type: 'user', text, ...(matterId ? { matterId } : {}) });
  return c.json({ row });
});

api.post('/bots/:id/interrupt', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  return c.json({ ok: true });
});

api.post('/bots/:id/steer', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (b.kind === 'room') return c.json({ error: 'Group chats cannot be steered directly.' }, 400);
  const { text, matterId: rawMatterId } = messageSchema.parse(await c.req.json());
  const mRes = resolveOwnedMatterId(user.id, rawMatterId);
  if (!mRes.ok) return c.json({ error: mRes.error }, 404);
  const matterId = mRes.matterId;
  if (matterId) {
    const access = checkMatterAccess(user.id, matterId, 'write_evidence');
    if (!access.ok) return c.json({ error: access.error }, access.status);
  }
  const activeRunId = activeRunIdForBot(b.id);
  if (activeRunId) {
    const activeRunMatterId = lookupRunMatterId(activeRunId);
    if ((activeRunMatterId ?? null) !== (matterId ?? null)) {
      return c.json({ error: 'Cannot steer an active run belonging to a different matter.' }, 409);
    }
  }
  const r = steerActiveRun(b.id, text);
  if (!r.steered) {
    // If the bot already finished its turn, treat steer seamlessly as a normal message.
    const row = appendRow(b.id, 'message', { type: 'message', role: 'user', text }, { matterId });
    enqueue(b.id, { type: 'user', text, ...(matterId ? { matterId } : {}) });
    return c.json({ ok: true, steered: false, row });
  }
  return c.json({ ok: true, steered: true, runId: r.runId });
});

api.get('/bots/:id/runs', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const runs = db
    .prepare('SELECT * FROM runs WHERE bot_id=? ORDER BY started_at DESC LIMIT 30')
    .all(b.id) as any[];
  const stepsByRun = new Map<string, any[]>();
  if (runs.length) {
    const ids = runs.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(',');
    const allSteps = db
      .prepare(
        `SELECT id, run_id, seq, call_id, tool_name, dispatch_state, result_summary, taint_level, duration_ms, created_at
         FROM run_steps
         WHERE run_id IN (${placeholders})
         ORDER BY seq ASC`,
      )
      .all(...ids) as any[];
    for (const s of allSteps) {
      const list = stepsByRun.get(s.run_id) ?? [];
      if (list.length < 40) {
        const { run_id: _rid, ...rest } = s;
        list.push(rest);
        stepsByRun.set(s.run_id, list);
      }
    }
  }
  return c.json({
    runs: runs.map((r) => ({
      id: r.id,
      botId: r.bot_id,
      routineRunId: r.routine_run_id,
      triggerKind: r.trigger_kind,
      runtimeId: r.runtime_id,
      status: r.status,
      taintLevel: r.taint_level,
      servedProvider: r.served_provider,
      servedModel: r.served_model,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens,
      costUsd: r.cost_usd,
      costEstimated: !!r.cost_estimated,
      steps: r.steps,
      error: r.error,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      stepLog: stepsByRun.get(r.id) ?? [],
    })),
  });
});

api.post('/runs/:id/recover', async (c) => {
  const { action } = recoverRunSchema.parse(await c.req.json());
  const res = await recoverIndeterminateRun(c.req.param('id'), action, { userId: c.get('user').id });
  if (!res.ok) return c.json({ error: res.error }, res.status as any);
  return c.json({ ok: true, status: res.status, runId: res.runId, retryRunId: res.retryRunId ?? null });
});

api.get('/bots/:id/routine-runs', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rows = db
    .prepare('SELECT rr.*, rt.name AS routine_name FROM routine_runs rr LEFT JOIN routines rt ON rt.id=rr.routine_id WHERE rr.bot_id=? ORDER BY rr.started_at DESC LIMIT 30')
    .all(b.id) as any[];
  return c.json({
    routineRuns: rows.map((r) => ({
      id: r.id,
      routineId: r.routine_id,
      routineName: r.routine_name ?? 'Routine',
      runId: r.run_id,
      status: r.status,
      summary: r.summary,
      dmNotified: !!r.dm_notified,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
    })),
  });
});

api.get('/attention', async (c) => {
  const user = c.get('user');
  const approvals = db
    .prepare(
      `SELECT a.*, b.name AS bot_name FROM approvals a JOIN bots b ON b.id=a.bot_id
       WHERE b.user_id=? AND a.status='pending' ORDER BY a.created_at DESC LIMIT 50`,
    )
    .all(user.id) as any[];
  const indeterminate = db
    .prepare(
      `SELECT r.*, b.name AS bot_name FROM runs r JOIN bots b ON b.id=r.bot_id
       WHERE r.user_id=? AND r.status='indeterminate' ORDER BY r.started_at DESC LIMIT 20`,
    )
    .all(user.id) as any[];
  const tasks = db
    .prepare('SELECT t.* FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? ORDER BY t.updated_at DESC LIMIT 100')
    .all(user.id) as any[];
  const mem = memoryProviderFor(user);
  const memoryInbox = await mem.studioInbox(undefined, 20).catch(() => ({
    available: false,
    dashboardUrl: mem.dashboardUrl(),
    beliefs: [],
    contradictions: [],
    skillDrafts: [],
    morningDigest: null,
    counts: { total: 0, beliefs: 0, contradictions: 0, skillDrafts: 0 },
  }));
  return c.json({
    approvals: approvals.map((a) => ({
      id: a.id,
      botId: a.bot_id,
      botName: a.bot_name,
      rowSeq: a.row_seq,
      tool: a.tool,
      tools: (() => { try { return JSON.parse(a.tools ?? '[]'); } catch { return []; } })(),
      category: a.category ?? 'composio',
      fullArgsJson: a.full_args_json ?? null,
      createdAt: a.created_at,
    })),
    indeterminateRuns: indeterminate.map((r) => ({
      id: r.id,
      botId: r.bot_id,
      botName: r.bot_name,
      error: r.error,
      startedAt: r.started_at,
    })),
    tasks: tasks.map((t) => ({ id: t.id, botId: t.bot_id, title: t.title, state: t.state, note: t.note, updatedAt: t.updated_at })),
    memoryInbox,
  });
});

api.post('/bots/:id/fresh', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  clearConversation(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

api.post('/approvals/:id', async (c) => {
  const { decision, botScoped, editedDraft } = approvalDecisionSchema.parse(await c.req.json());
  try {
    const res = await resolveApproval(c.get('user').id, c.req.param('id'), decision, { botScoped, editedDraft });
    if (res.status !== 200) return c.json({ error: res.error ?? 'Conflict' }, res.status as any);
  } catch {
    return c.json({ error: 'not found' }, 404);
  }
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/answer', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  const { answer } = cardAnswerSchema.parse(await c.req.json());
  if (!row || row.body.type !== 'card' || row.body.card !== 'question') return c.json({ error: 'not a question' }, 400);
  updateRow(b.id, row.seq, { ...row.body, status: 'answered', answer });
  const rowMatterId = row.matterId ?? null;
  appendRow(b.id, 'message', { type: 'message', role: 'user', text: answer }, { matterId: rowMatterId });
  enqueue(b.id, { type: 'user', text: `[Answer to "${row.body.question}"] ${answer}`, ...(rowMatterId ? { matterId: rowMatterId } : {}) });
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/dismiss', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  if (!row || row.body.type !== 'card') return c.json({ error: 'not a card' }, 400);
  const body: any = { ...row.body, status: row.body.card === 'connect' ? 'skipped' : 'dismissed' };
  updateRow(b.id, row.seq, body);
  if (row.body.card === 'connect') enqueue(b.id, { type: 'system', text: `The user skipped connecting ${row.body.toolkitName}. Continue without it.` });
  return c.json({ ok: true });
});

// ---------- routines / tasks / memories ----------

api.get('/bots/:id/routines', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ routines: listRoutines(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.post('/bots/:id/routines', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (b.kind === 'room') return c.json({ error: 'Group chats cannot have routines.' }, 400);

  const p = createRoutineSchema.parse(await c.req.json());
  if (p.schedule.startsWith('event:')) {
    return c.json({ error: 'Event routines must be created with a trigger via tool/connect.' }, 400);
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: p.timezone });
  } catch {
    return c.json({ error: 'Invalid timezone' }, 400);
  }
  try {
    new Cron(p.schedule, { timezone: p.timezone, paused: true });
  } catch {
    return c.json({ error: 'Invalid cron schedule' }, 400);
  }

  const id = newId('rtn');
  db.prepare(
    'INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,?,?)',
  ).run(id, b.id, p.name, p.prompt, p.schedule, p.timezone, p.enabled ? 1 : 0, now());

  const routine = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id));
  if (routine.enabled) scheduleRoutine(routine);
  hub.emit(user.id, { type: 'routines', botId: b.id });
  recordAudit({
    userId: user.id,
    botId: b.id,
    actor: 'user',
    action: 'routine:create',
    detail: { routineId: routine.id, name: routine.name, schedule: routine.schedule, timezone: routine.timezone, enabled: routine.enabled },
  });
  return c.json({ routine }, 201);
});

api.patch('/routines/:id', async (c) => {
  const user = c.get('user');
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), user.id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  const p = patchRoutineSchema.parse(await c.req.json());

  const currentSchedule = String(r.schedule ?? '');
  if (currentSchedule.startsWith('event:') && p.schedule !== undefined && p.schedule !== currentSchedule) {
    return c.json({ error: 'Cannot change schedule of an event routine.' }, 400);
  }
  if (p.schedule !== undefined && p.schedule.startsWith('event:') && p.schedule !== currentSchedule) {
    return c.json({ error: 'Cannot change a routine schedule to an event trigger.' }, 400);
  }

  const nextName = p.name ?? r.name;
  const nextPrompt = p.prompt ?? r.prompt;
  const nextSchedule = p.schedule ?? currentSchedule;
  const nextTimezone = p.timezone ?? (r.timezone || 'UTC');
  const nextEnabled = p.enabled !== undefined ? p.enabled : Boolean(r.enabled);

  if (p.timezone !== undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: nextTimezone });
    } catch {
      return c.json({ error: 'Invalid timezone' }, 400);
    }
  }
  if (!nextSchedule.startsWith('event:') && (p.schedule !== undefined || p.timezone !== undefined)) {
    try {
      new Cron(nextSchedule, { timezone: nextTimezone, paused: true });
    } catch {
      return c.json({ error: 'Invalid cron schedule' }, 400);
    }
  }

  if (p.enabled === true && r.lifecycle_state === 'dry_run_pending' && !r.last_dry_run_json && !p.skipDryRun) {
    return c.json({ error: 'Run a supervised dry-run before activating this routine (or pass skipDryRun: true).' }, 400);
  }

  const nextLifecycle = nextEnabled
    ? 'active'
    : r.lifecycle_state === 'dry_run_pending'
      ? 'dry_run_pending'
      : r.lifecycle_state === 'circuit_broken'
        ? 'circuit_broken'
        : 'paused';

  db.prepare(
    `UPDATE routines
     SET name=?, prompt=?, schedule=?, timezone=?, enabled=?, lifecycle_state=?,
         consecutive_failures=CASE WHEN ?=1 THEN 0 ELSE consecutive_failures END,
         dry_run_verified_at=CASE WHEN ?=1 THEN COALESCE(dry_run_verified_at, ?) ELSE dry_run_verified_at END
     WHERE id=?`,
  ).run(nextName, nextPrompt, nextSchedule, nextTimezone, nextEnabled ? 1 : 0, nextLifecycle, nextEnabled ? 1 : 0, nextEnabled ? 1 : 0, now(), r.id);
  const next = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(r.id));
  next.enabled ? scheduleRoutine(next) : unscheduleRoutine(r.id);
  hub.emit(user.id, { type: 'routines', botId: r.bot_id });
  recordAudit({
    userId: user.id,
    botId: r.bot_id,
    actor: 'user',
    action: 'routine:update',
    detail: { routineId: r.id, enabled: next.enabled, lifecycleState: next.lifecycleState, schedule: next.schedule, timezone: next.timezone },
  });
  return c.json({ routine: next });
});

api.post('/routines/:id/run', (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  runRoutine(r.id);
  return c.json({ ok: true });
});

api.post('/routines/:id/dry-run', async (c) => {
  const user = c.get('user');
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), user.id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  void enqueueRoutineDryRun(user.id, r.id);
  return c.json({ ok: true, routineId: r.id, mode: 'dry_run' });
});

api.post('/routines/:id/activate', async (c) => {
  const user = c.get('user');
  const body = (await c.req.json().catch(() => ({}))) as { skipDryRun?: boolean };
  const res = activateRoutine(user.id, c.req.param('id'), { skipDryRun: Boolean(body?.skipDryRun) });
  if (!res.ok) return c.json({ error: res.error }, 400);
  return c.json({ ok: true, routine: res.routine });
});

api.post('/routines/:id/self-heal', (c) => {
  const user = c.get('user');
  const res = triggerDirectorSelfHeal(user.id, c.req.param('id'), enqueue);
  if (!res.ok) return c.json({ error: res.error }, 404);
  return c.json(res);
});

api.delete('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  unscheduleRoutine(r.id);
  await deleteEventTrigger(r.id);
  db.prepare('DELETE FROM routines WHERE id=?').run(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ ok: true });
});

api.get('/bots/:id/tasks', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ tasks: listTasks(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.get('/tasks', (c) => {
  const rows = db.prepare('SELECT t.* FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? ORDER BY t.updated_at DESC LIMIT 200').all(c.get('user').id) as any[];
  return c.json({ tasks: rows.map((r) => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, updatedAt: r.updated_at })) });
});

api.get('/bots/:id/memories', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const provider = memoryProviderFor(user);
  const memories = await provider.listMemories(b.id);
  return c.json({ memories, provider: provider.id, dashboardUrl: provider.dashboardUrl() });
});

api.delete('/memories/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const row = db.prepare('SELECT m.bot_id FROM memories m JOIN bots b ON b.id=m.bot_id WHERE m.id=? AND b.user_id=?').get(id, user.id) as any;
  if (!row) return c.json({ error: 'not found' }, 404);
  const res = await memoryProviderFor(user).forgetRatified(row.bot_id, id);
  if (!res.ok) return c.json({ ok: false, error: 'Could not delete memory.' }, 502);
  return c.json({ ok: true });
});

// ---------- computer ----------

api.get('/computer', async (c) => c.json({ computer: await refreshComputer(c.get('user').id) }));

api.post('/computer/ensure', async (c) => {
  const userId = c.get('user').id;
  const compute = activeComputeProvider();
  if (!compute) {
    return c.json({ computer: computerState(userId), error: 'Compute sandbox is not configured.' }, 503);
  }
  const body = ensureComputerSchema.parse(await c.req.json().catch(() => ({})));
  const bot = body.botId
    ? ownBot(userId, body.botId)
    : (db
        .prepare(
          "SELECT * FROM bots WHERE user_id=? AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0 ORDER BY (compute_tier='desktop') DESC, is_primary DESC, created_at ASC LIMIT 1",
        )
        .get(userId) as any);
  if (!bot) {
    return c.json({ computer: computerState(userId), error: 'No eligible bot found to wake.' }, 404);
  }
  const tier: 'browser' | 'desktop' = body.tier ?? (bot.compute_tier === 'desktop' ? 'desktop' : 'browser');
  try {
    await compute.acquire(bot.id, userId, tier);
    if (bot.compute_tier !== tier) {
      db.prepare('UPDATE bots SET compute_tier=?, updated_at=? WHERE id=?').run(tier, now(), bot.id);
      emitBot(bot.id);
    }
    const state = computerState(userId);
    hub.emit(userId, { type: 'computer', state });
    return c.json({ computer: state });
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 300);
    console.warn('[computer] ensure failed', msg);
    return c.json({ computer: computerState(userId), error: msg }, 502);
  }
});

api.post('/computer/suspend', async (c) => {
  const userId = c.get('user').id;
  const compute = activeComputeProvider();
  if (compute) {
    const running = db.prepare("SELECT bot_id FROM sandboxes WHERE user_id=? AND status='running'").all(userId) as { bot_id: string }[];
    for (const s of running) {
      await compute.sleep(s.bot_id).catch((e) => console.warn('[computer] suspend failed', e?.message ?? e));
    }
  }
  const state = computerState(userId);
  hub.emit(userId, { type: 'computer', state });
  return c.json({ computer: state });
});

api.get('/bots/:id/screenshot', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (b.kind === 'room') return c.json({ error: 'Group chats have no computer screen.' }, 400);
  const compute = activeComputeProvider();
  if (!compute) return c.body(null, 204);
  try {
    const png = await compute.screenshot(b.id);
    return c.body(new Uint8Array(png), 200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
  } catch {
    return c.body(null, 204);
  }
});

// ---------- apps (Composio marketplace) ----------

api.get('/apps', async (c) => {
  if (!hasComposio()) {
    return c.json({ apps: [], connected: [], connectedApps: [], categories: [], total: 0, configured: false });
  }
  const user = c.get('user');
  const search = (c.req.query('search') ?? '').toLowerCase();
  const category = c.req.query('category') ?? '';
  const rawLimit = parseOptInt(c.req.query('limit')) ?? 120;
  const limit = Math.min(Math.max(1, rawLimit), 500);
  let all: Awaited<ReturnType<typeof catalog>>;
  let connected: Set<string>;
  try {
    [all, connected] = await Promise.all([catalog(), connectedToolkits(user.id).catch(() => new Set<string>())]);
  } catch (err) {
    if (err instanceof ComposioAuthError) return c.json({ error: err.message }, 400);
    if (err instanceof ComposioUnavailableError) {
      return c.json({ apps: [], connected: [], connectedApps: [], categories: [], total: 0, configured: false });
    }
    return c.json({ error: (err as Error).message || 'Could not reach Composio.' }, 502);
  }
  let items: Toolkit[] = all.map((t) => ({ ...t, connected: connected.has(t.slug) }));
  if (search) items = items.filter((t) => t.name.toLowerCase().includes(search) || t.slug.includes(search) || t.description?.toLowerCase().includes(search));
  if (category) items = items.filter((t) => t.categories.some((x) => x.toLowerCase() === category.toLowerCase()));
  const categories = [...new Set(all.flatMap((t) => t.categories))].sort();
  const connectedApps = all.filter((t) => connected.has(t.slug)).map((t) => ({ ...t, connected: true }));
  return c.json({ apps: items.slice(0, limit), connected: [...connected], connectedApps, categories, total: items.length, configured: true });
});

api.post('/apps/:slug/connect', async (c) => {
  if (!hasComposio()) return c.json({ error: 'Connected apps require COMPOSIO_API_KEY.' }, 503);
  const user = c.get('user');
  const slug = c.req.param('slug');
  if (!/^[a-z0-9_-]{1,64}$/i.test(slug)) return c.json({ error: 'Invalid app slug' }, 400);
  const { botId, seq } = connectAppSchema.parse(await c.req.json().catch(() => ({})));
  const { state } = createOAuthState({
    purpose: 'composio_app',
    userId: user.id,
    metadata: { slug, botId: botId ?? null, seq: seq ?? null },
  });
  const cb = new URL(`${env.serverUrl}/api/apps/callback`);
  cb.searchParams.set('state', state);
  const r = await startConnect(user.id, slug, cb.toString());
  return c.json(r);
});

api.get('/apps/callback', async (c) => {
  const stateParam = c.req.query('state');
  const saved = consumeOAuthState(stateParam, 'composio_app');
  if (!saved || !saved.userId) {
    return c.text('Invalid or expired connection state.', 403);
  }
  const cookieUser = userFromCookieHeader(c.req.header('cookie'));
  // If a session cookie is present in this browser, it must match the user who initiated the connection.
  if (cookieUser && cookieUser.id !== saved.userId) {
    return c.text('Session user mismatch.', 403);
  }
  const userId = saved.userId;
  const slug = String(saved.metadata.slug ?? '');
  if (!/^[a-z0-9_-]{1,64}$/i.test(slug)) return c.text('Invalid app.', 400);
  const botId = typeof saved.metadata.botId === 'string' ? saved.metadata.botId : undefined;
  const seq = typeof saved.metadata.seq === 'number' ? saved.metadata.seq : 0;
  const ok = c.req.query('status') !== 'failed';
  const userExists = db.prepare('SELECT 1 FROM users WHERE id=?').get(userId);
  if (userExists && ok && hasComposio()) {
    invalidateConnectedCache(userId);
    const connected = await connectedToolkits(userId, { fresh: true }).catch(() => new Set<string>());
    if (connected.has(slug)) {
      hub.emit(userId, { type: 'connections' });
      if (botId && ownBot(userId, botId)) {
        const info = await toolkitInfo(slug);
        if (seq) {
          const row = getRow(botId, seq);
          if (row?.body.type === 'card' && row.body.card === 'connect') updateRow(botId, seq, { ...row.body, status: 'connected' });
        }
        enqueue(botId, { type: 'system', text: `The user connected ${info?.name ?? slug}. Continue with what you were doing.` });
      }
    }
  }
  const nonce = crypto.randomBytes(16).toString('base64');
  const payload = jsonForScript({ type: 'bothq-connected', slug, ok });
  const target = jsonForScript(new URL(env.appUrl).origin);
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Content-Security-Policy', `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; frame-ancestors 'none'`);
  return c.html(`<!doctype html><meta charset="utf-8"><title>Connected</title><body style="font-family:system-ui;padding:40px;text-align:center">${ok ? 'Connected. You can close this window.' : 'Connection failed.'}<script nonce="${nonce}">try{window.opener&&window.opener.postMessage(${payload},${target})}catch(e){};try{var ch=new BroadcastChannel('bothq-connected');ch.postMessage(${payload});ch.close()}catch(e){};setTimeout(()=>window.close(),800)</script></body>`);
});

api.delete('/apps/:slug', async (c) => {
  if (!hasComposio()) return c.json({ error: 'Connected apps require COMPOSIO_API_KEY.' }, 503);
  try {
    await disconnect(c.get('user').id, c.req.param('slug'));
  } catch (e) {
    if (e instanceof ComposioUnavailableError) return c.json({ error: e.message }, 503);
    throw e;
  }
  hub.emit(c.get('user').id, { type: 'connections' });
  return c.json({ ok: true });
});

api.get('/policies', (c) => {
  const botId = c.req.query('botId') || undefined;
  const rows = listPolicies(c.get('user').id, botId);
  return c.json({
    policies: rows.map((p) => ({
      id: p.id,
      tool: p.toolPattern,
      toolPattern: p.toolPattern,
      botId: p.botId,
      mode: toLegacyMode(p.mode),
      v2Mode: p.mode,
      requireMaxTaint: p.requireMaxTaint,
      createdAt: p.createdAt,
    })),
  });
});

api.put('/policies', async (c) => {
  const user = c.get('user');
  const body = policyPutSchema.parse(await c.req.json());
  if (body.botId && !ownBot(user.id, body.botId)) return c.json({ error: 'not found' }, 404);
  const policy = upsertPolicy(user.id, body.tool, body.mode, { botId: body.botId ?? null, requireMaxTaint: body.requireMaxTaint });
  return c.json({
    policy: {
      id: policy.id,
      tool: policy.toolPattern,
      toolPattern: policy.toolPattern,
      botId: policy.botId,
      mode: toLegacyMode(policy.mode),
      v2Mode: policy.mode,
      requireMaxTaint: policy.requireMaxTaint,
    },
  });
});

api.delete('/policies/:tool', (c) => {
  const botId = c.req.query('botId');
  deletePolicy(c.get('user').id, c.req.param('tool'), botId !== undefined ? (botId || null) : undefined);
  return c.json({ ok: true });
});

api.route('/voice', voiceApi);
