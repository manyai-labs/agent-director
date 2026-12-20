import fs from 'node:fs';
import { Hono } from 'hono';
import { z } from 'zod';
import { db, now } from './db.js';
import { env } from './env.js';
import { currentSessionToken, requireUser, type AuthVars } from './lib/auth.js';
import { hub } from './lib/hub.js';
import { isRootlessDockerHost, resolveDockerHost } from './compute/docker.js';
import { resetComposioClient } from './composio.js';
import { reinitTriggers } from './triggers.js';
import { recordAudit } from './policy/broker.js';
import { getEnvProviderKeys } from './providers/registry.js';
import {
  getIntegrationKeyInfo,
  getRuntimeSettingsState,
  isInstanceOwner,
  resetRuntimeSettings,
  setIntegrationKey,
  updateRuntimeSettings,
} from './runtime-settings.js';
import type { User } from './types.js';

const runtimeUpdateSchema = z.object({
  idleSuspendMin: z.number().int().min(1).max(1440).optional(),
  dvrKeyframesEnabled: z.boolean().optional(),
  retentionDays: z.number().int().min(1).max(3650).optional(),
  maxActiveContainers: z.number().int().min(1).max(32).optional(),
  allowLocalModelUrls: z.boolean().optional(),
  voiceModel: z.string().trim().min(1).max(120).optional(),
  sttModel: z.string().trim().min(1).max(120).optional(),
});

const integrationsUpdateSchema = z.object({
  composioApiKey: z.string().max(4096).nullable().optional(),
  e2bApiKey: z.string().max(4096).nullable().optional(),
});

const profileUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120),
});

function buildRuntimePayload(user: User) {
  const { settings, overrides } = getRuntimeSettingsState();
  const canEdit = isInstanceOwner(user);
  const dockerHost = resolveDockerHost();
  const rootless = isRootlessDockerHost(dockerHost);
  const socketPath = dockerHost.startsWith('unix://')
    ? dockerHost.slice('unix://'.length)
    : dockerHost.startsWith('/')
      ? dockerHost
      : '';
  const socketPresent = Boolean(socketPath && fs.existsSync(socketPath));
  const ready = Boolean(socketPresent && (rootless || env.allowRootDockerSocket));
  const e2bInfo = getIntegrationKeyInfo('E2B_API_KEY');
  const composioInfo = getIntegrationKeyInfo('COMPOSIO_API_KEY');

  return {
    settings,
    overrides,
    canEdit,
    diagnostics: {
      computeProvider: env.computeProvider,
      docker: {
        dockerHost: canEdit ? dockerHost : '',
        rootless,
        socketPresent,
        allowRootDockerSocket: env.allowRootDockerSocket,
        ready,
      },
      e2b: {
        baseUrl: env.e2bBaseUrl,
        template: env.e2bTemplate,
        keyConfigured: e2bInfo.configured,
        keySource: e2bInfo.source,
      },
      composio: {
        keyConfigured: composioInfo.configured,
        keySource: composioInfo.source,
      },
      envProviderKeys: canEdit ? getEnvProviderKeys() : [],
      localOnly: env.localOnly,
      subscriptionCliEnabled: env.subscriptionCliEnabled,
      aliMemoryConfigured: Boolean(env.aliMemoryUrl),
    },
  };
}

function buildIntegrationsPayload(user: User) {
  const canEdit = isInstanceOwner(user);
  const composio = getIntegrationKeyInfo('COMPOSIO_API_KEY');
  const e2b = getIntegrationKeyInfo('E2B_API_KEY');
  return {
    canEdit,
    integrations: {
      composio: {
        configured: composio.configured,
        source: composio.source,
        keyHint: canEdit ? composio.keyHint : null,
      },
      e2b: {
        configured: e2b.configured,
        source: e2b.source,
        keyHint: canEdit ? e2b.keyHint : null,
      },
    },
  };
}

export const settingsApi = new Hono<AuthVars>();
settingsApi.use('*', requireUser);

// ---------- Runtime / System Settings ----------

settingsApi.get('/settings/runtime', (c) => {
  return c.json(buildRuntimePayload(c.get('user')));
});

settingsApi.put('/settings/runtime', async (c) => {
  const user = c.get('user');
  if (!isInstanceOwner(user)) {
    return c.json({ error: 'Only the instance owner can modify runtime settings.' }, 403);
  }
  const body = runtimeUpdateSchema.parse(await c.req.json());
  const keys = updateRuntimeSettings(body);
  recordAudit({
    userId: user.id,
    actor: 'user',
    action: 'runtime_settings:update',
    detail: { keys },
  });
  return c.json(buildRuntimePayload(user));
});

settingsApi.delete('/settings/runtime', (c) => {
  const user = c.get('user');
  if (!isInstanceOwner(user)) {
    return c.json({ error: 'Only the instance owner can modify runtime settings.' }, 403);
  }
  resetRuntimeSettings();
  recordAudit({
    userId: user.id,
    actor: 'user',
    action: 'runtime_settings:reset',
    detail: {},
  });
  return c.json(buildRuntimePayload(user));
});

// ---------- Integration Keys ----------

settingsApi.get('/settings/integrations', (c) => {
  return c.json(buildIntegrationsPayload(c.get('user')));
});

settingsApi.put('/settings/integrations', async (c) => {
  const user = c.get('user');
  if (!isInstanceOwner(user)) {
    return c.json({ error: 'Only the instance owner can modify integration keys.' }, 403);
  }
  const body = integrationsUpdateSchema.parse(await c.req.json());
  const updated: string[] = [];
  if (body.composioApiKey !== undefined) {
    setIntegrationKey('COMPOSIO_API_KEY', body.composioApiKey);
    resetComposioClient();
    void reinitTriggers();
    updated.push('COMPOSIO_API_KEY');
  }
  if (body.e2bApiKey !== undefined) {
    setIntegrationKey('E2B_API_KEY', body.e2bApiKey);
    updated.push('E2B_API_KEY');
  }
  recordAudit({
    userId: user.id,
    actor: 'user',
    action: 'integrations:update',
    detail: { keys: updated },
  });
  hub.emit(user.id, { type: 'connections' });
  return c.json(buildIntegrationsPayload(user));
});

// ---------- Audit Log Viewer ----------

settingsApi.get('/audit', (c) => {
  const user = c.get('user');
  const botId = c.req.query('botId')?.trim() || undefined;
  const actor = c.req.query('actor')?.trim() || undefined;
  const action = c.req.query('action')?.trim() || undefined;
  const before = c.req.query('before')?.trim() || undefined;
  const rawLimit = Number(c.req.query('limit') ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50;

  const where = ['a.user_id = ?'];
  const params: unknown[] = [user.id];

  if (botId) {
    where.push('a.bot_id = ?');
    params.push(botId);
  }
  if (actor) {
    where.push('a.actor = ?');
    params.push(actor);
  }
  if (action) {
    where.push('INSTR(LOWER(a.action), LOWER(?)) > 0');
    params.push(action);
  }
  if (before) {
    const sep = before.indexOf(':');
    if (sep > 0) {
      const ts = Number(before.slice(0, sep));
      const id = before.slice(sep + 1);
      if (Number.isFinite(ts) && id) {
        where.push('(a.created_at < ? OR (a.created_at = ? AND a.id < ?))');
        params.push(ts, ts, id);
      }
    } else if (Number.isFinite(Number(before))) {
      where.push('a.created_at < ?');
      params.push(Number(before));
    }
  }

  const rows = db
    .prepare(
      `SELECT a.id, a.bot_id, b.name AS bot_name, a.run_id, a.actor, a.action, a.detail_json, a.created_at
       FROM audit_log a
       LEFT JOIN bots b ON b.id = a.bot_id
       WHERE ${where.join(' AND ')}
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT ?`,
    )
    .all(...params, limit + 1) as any[];

  const hasMore = rows.length > limit;
  const sliced = rows.slice(0, limit);
  const entries = sliced.map((r) => {
    let detail: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(r.detail_json || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed;
    } catch {
      detail = {};
    }
    return {
      id: String(r.id),
      botId: r.bot_id ?? null,
      botName: r.bot_name ?? null,
      runId: r.run_id ?? null,
      actor: String(r.actor),
      action: String(r.action),
      detail,
      createdAt: Number(r.created_at),
    };
  });

  const last = entries[entries.length - 1];
  const nextCursor = hasMore && last ? `${last.createdAt}:${last.id}` : null;

  return c.json({ entries, hasMore, nextCursor });
});

// ---------- Account Profile, Identities & Session Revocation ----------

function readUser(userId: string): User | null {
  const r = db.prepare('SELECT id, email, name, avatar_url FROM users WHERE id=?').get(userId) as any;
  if (!r) return null;
  return { id: r.id, email: r.email, name: r.name, avatarUrl: r.avatar_url ?? null };
}

settingsApi.get('/account', (c) => {
  const user = c.get('user');
  const freshUser = readUser(user.id) ?? user;
  const identities = (
    db
      .prepare('SELECT provider, subject, email, created_at FROM auth_identities WHERE user_id=? ORDER BY created_at ASC')
      .all(user.id) as any[]
  ).map((i) => ({
    provider: String(i.provider),
    subject: String(i.subject),
    email: i.email ?? null,
    createdAt: Number(i.created_at),
  }));
  const countRow = db
    .prepare('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id=? AND expires_at > ?')
    .get(user.id, now()) as { n: number } | undefined;

  return c.json({
    user: freshUser,
    identities,
    sessionsCount: Number(countRow?.n ?? 0),
  });
});

settingsApi.patch('/account/profile', async (c) => {
  const user = c.get('user');
  const body = profileUpdateSchema.parse(await c.req.json());
  db.prepare('UPDATE users SET name=? WHERE id=?').run(body.name, user.id);
  recordAudit({
    userId: user.id,
    actor: 'user',
    action: 'account:profile_update',
    detail: { name: body.name },
  });
  return c.json({ user: readUser(user.id) ?? { ...user, name: body.name } });
});

settingsApi.post('/account/sessions/revoke-others', (c) => {
  const user = c.get('user');
  const curToken = currentSessionToken(c);
  if (!curToken) {
    return c.json({ error: 'No active session token' }, 400);
  }
  const res = db.prepare('DELETE FROM auth_sessions WHERE user_id=? AND token<>?').run(user.id, curToken);
  recordAudit({
    userId: user.id,
    actor: 'user',
    action: 'account:sessions_revoked',
    detail: { revoked: res.changes },
  });
  return c.json({ ok: true, revoked: res.changes });
});
