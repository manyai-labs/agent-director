import { Hono } from 'hono';
import { z } from 'zod';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { recordAudit } from '../policy/broker.js';
import { isInstanceOwner } from '../runtime-settings.js';
import { getBotRow } from '../store.js';
import {
  createMcpServer,
  deleteMcpServer,
  getBotMcpServerIds,
  getMcpServerRow,
  installCanlawPreset,
  installExternalCrmPreset,
  installGraphitiLegalPreset,
  listMcpServers,
  refreshMcpServerTools,
  setBotMcpServerIds,
  updateMcpServer,
} from './client.js';
import {
  createMcpAccessToken,
  deleteMcpAccessToken,
  listMcpAccessTokens,
  revokeMcpAccessToken,
} from './external.js';
import { env, isLoopbackUrl } from '../env.js';

const envVarsSchema = z
  .record(z.string().min(1).max(128), z.string().max(4096))
  .refine((obj) => Object.keys(obj).length <= 64, { message: 'At most 64 environment variables are allowed' });

const createSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    slug: z.string().trim().min(1).max(40).optional(),
    transport: z.enum(['http', 'stdio']).default('http'),
    url: z.string().trim().url().max(600).optional(),
    command: z.string().trim().min(1).max(600).optional(),
    args: z.array(z.string().max(500)).max(64).optional(),
    envVars: envVarsSchema.optional(),
    timeoutMs: z.number().int().min(5_000).max(120_000).optional(),
    readOnlyTools: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
    authMode: z.enum(['none', 'bearer', 'api_key', 'header']).optional(),
    authHeaderName: z.string().trim().max(60).optional(),
    secret: z.string().max(4096).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.transport === 'http' && !data.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['url'],
        message: 'URL is required when transport is "http"',
      });
    }
    if (data.transport === 'stdio' && !data.command) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['command'],
        message: 'Absolute executable command path is required when transport is "stdio"',
      });
    }
  });

const patchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  transport: z.enum(['http', 'stdio']).optional(),
  url: z.string().trim().url().max(600).optional(),
  command: z.string().trim().min(1).max(600).optional(),
  args: z.array(z.string().max(500)).max(64).optional(),
  envVars: envVarsSchema.nullable().optional(),
  timeoutMs: z.number().int().min(5_000).max(120_000).optional(),
  readOnlyTools: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
  authMode: z.enum(['none', 'bearer', 'api_key', 'header']).optional(),
  authHeaderName: z.string().trim().max(60).optional(),
  secret: z.string().max(4096).optional(),
  status: z.enum(['active', 'disabled']).optional(),
});

const canlawPresetSchema = z
  .object({
    command: z.string().trim().min(1).max(600).optional(),
    envFile: z.string().trim().min(1).max(600).optional(),
    timeoutMs: z.number().int().min(5_000).max(120_000).optional(),
    botIds: z.array(z.string().min(1).max(60)).max(50).optional(),
  })
  .optional();

const graphitiPresetSchema = z
  .object({
    url: z.string().trim().url().max(600).optional(),
    timeoutMs: z.number().int().min(5_000).max(120_000).optional(),
    botIds: z.array(z.string().min(1).max(60)).max(50).optional(),
  })
  .optional();

const crmPresetSchema = z.object({
  preset: z.enum(['relaticle', 'twenty']),
  url: z.string().trim().url().max(600),
  authMode: z.enum(['none', 'bearer', 'api_key', 'header']).optional(),
  authHeaderName: z.string().trim().max(60).optional(),
  secret: z.string().max(4096).optional(),
  timeoutMs: z.number().int().min(5_000).max(120_000).optional(),
  botIds: z.array(z.string().min(1).max(60)).max(50).optional(),
});

const botAssignSchema = z.object({
  serverIds: z.array(z.string().min(1).max(60)).max(50),
});

const createTokenSchema = z.object({
  name: z.string().trim().min(1).max(80),
  scopeMode: z.enum(['all', 'selected']).default('selected'),
  allowedBotIds: z.array(z.string().min(1).max(60)).max(100).optional(),
  permissions: z.enum(['read_only', 'read_and_message']).default('read_and_message'),
  expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
});

function canManageLocalStdio(user: { email?: string | null }): boolean {
  return env.localOnly && isInstanceOwner(user);
}

const STDIO_FORBIDDEN_MSG =
  'Local stdio MCP servers require single-owner local mode (loopback APP_URL and instance owner account).';

export const mcpServersApi = new Hono<AuthVars>();
mcpServersApi.use('*', requireUser);

// Scoped Inbound External MCP Tokens (registered before /:id routes)
mcpServersApi.get('/tokens', (c) => {
  const user = c.get('user');
  const base = (env.serverUrl || env.appUrl || `http://127.0.0.1:${env.port}`).replace(/\/+$/, '');
  return c.json({
    tokens: listMcpAccessTokens(user.id),
    endpointUrl: `${base}/mcp/external`,
  });
});

mcpServersApi.post('/tokens', async (c) => {
  const user = c.get('user');
  const body = createTokenSchema.parse(await c.req.json());
  try {
    const res = createMcpAccessToken(user.id, body);
    return c.json(res, 201);
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

mcpServersApi.post('/tokens/:id/revoke', (c) => {
  const user = c.get('user');
  const ok = revokeMcpAccessToken(user.id, c.req.param('id'));
  if (!ok) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

mcpServersApi.delete('/tokens/:id', (c) => {
  const user = c.get('user');
  const ok = deleteMcpAccessToken(user.id, c.req.param('id'));
  if (!ok) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

// 1-click Local CanLaw (CanLII + A2AJ) Stdio MCP Preset (registered before /:id routes)
mcpServersApi.post('/presets/canlaw', async (c) => {
  const user = c.get('user');
  if (!canManageLocalStdio(user)) {
    return c.json({ error: STDIO_FORBIDDEN_MSG }, 403);
  }
  const rawBody = await c.req.json().catch(() => ({}));
  const body = canlawPresetSchema.parse(rawBody) ?? {};
  try {
    const res = await installCanlawPreset(user.id, body);
    recordAudit({
      userId: user.id,
      actor: 'user',
      action: 'mcp_server:preset_canlaw',
      detail: {
        serverId: res.server.id,
        slug: res.server.slug,
        transport: res.server.transport,
        created: res.created,
        toolCount: res.server.toolCount,
        timeoutMs: res.server.timeoutMs,
        readOnlyToolCount: res.server.readOnlyTools.length,
        ok: res.testResult.ok,
      },
    });
    return c.json({ ok: true, server: res.server, created: res.created, testResult: res.testResult }, res.created ? 201 : 200);
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

// 1-click Local Graphiti Legal Knowledge Graph MCP Preset (matter-isolated group_id wall)
mcpServersApi.post('/presets/graphiti-legal', async (c) => {
  const user = c.get('user');
  if (!canManageLocalStdio(user)) {
    return c.json({ error: STDIO_FORBIDDEN_MSG }, 403);
  }
  const rawBody = await c.req.json().catch(() => ({}));
  const body = graphitiPresetSchema.parse(rawBody) ?? {};
  try {
    const res = await installGraphitiLegalPreset(user.id, body);
    recordAudit({
      userId: user.id,
      actor: 'user',
      action: 'mcp_server:preset_graphiti_legal',
      detail: {
        serverId: res.server.id,
        slug: res.server.slug,
        url: res.server.url,
        created: res.created,
        toolCount: res.server.toolCount,
        ok: res.testResult.ok,
      },
    });
    return c.json(
      { ok: true, server: res.server, created: res.created, testResult: res.testResult },
      res.created ? 201 : 200,
    );
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

// 1-click External BD CRM MCP Preset (Relaticle #1 / Twenty #2 — pre-retention non-privileged BD only)
mcpServersApi.post('/presets/crm', async (c) => {
  const user = c.get('user');
  const body = crmPresetSchema.parse(await c.req.json());
  if (isLoopbackUrl(body.url) && !canManageLocalStdio(user)) {
    return c.json({ error: STDIO_FORBIDDEN_MSG }, 403);
  }
  try {
    const res = await installExternalCrmPreset(user.id, body);
    recordAudit({
      userId: user.id,
      actor: 'user',
      action: 'mcp_server:preset_crm',
      detail: {
        preset: body.preset,
        serverId: res.server.id,
        slug: res.server.slug,
        url: res.server.url,
        created: res.created,
        toolCount: res.server.toolCount,
        ok: res.testResult.ok,
      },
    });
    return c.json(
      { ok: true, server: res.server, created: res.created, testResult: res.testResult },
      res.created ? 201 : 200,
    );
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

mcpServersApi.get('/', (c) => {
  const user = c.get('user');
  return c.json({ servers: listMcpServers(user.id) });
});

mcpServersApi.post('/', async (c) => {
  const user = c.get('user');
  const body = createSchema.parse(await c.req.json());
  if (body.transport === 'stdio' && !canManageLocalStdio(user)) {
    return c.json({ error: STDIO_FORBIDDEN_MSG }, 403);
  }
  try {
    const server = await createMcpServer(user.id, body);
    recordAudit({
      userId: user.id,
      actor: 'user',
      action: 'mcp_server:create',
      detail: {
        serverId: server.id,
        slug: server.slug,
        transport: server.transport,
        url: server.url,
        timeoutMs: server.timeoutMs,
        readOnlyToolCount: server.readOnlyTools.length,
        hasEnvVars: server.hasEnvVars,
        toolCount: server.toolCount,
      },
    });
    return c.json({ server }, 201);
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

mcpServersApi.patch('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const body = patchSchema.parse(await c.req.json());
  const existing = getMcpServerRow(user.id, id);
  const touchesStdio =
    body.transport === 'stdio' ||
    (existing?.transport === 'stdio' &&
      (body.command !== undefined || body.args !== undefined || body.envVars !== undefined));
  if (touchesStdio && !canManageLocalStdio(user)) {
    return c.json({ error: STDIO_FORBIDDEN_MSG }, 403);
  }
  try {
    const server = await updateMcpServer(user.id, id, body);
    if (!server) return c.json({ error: 'not found' }, 404);
    recordAudit({
      userId: user.id,
      actor: 'user',
      action: 'mcp_server:update',
      detail: {
        serverId: server.id,
        transport: server.transport,
        status: server.status,
        timeoutMs: server.timeoutMs,
        readOnlyToolCount: server.readOnlyTools.length,
      },
    });
    return c.json({ server });
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

mcpServersApi.delete('/:id', (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const ok = deleteMcpServer(user.id, id);
  if (!ok) return c.json({ error: 'not found' }, 404);
  recordAudit({ userId: user.id, actor: 'user', action: 'mcp_server:delete', detail: { serverId: id } });
  return c.json({ ok: true });
});

mcpServersApi.post('/:id/test', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const existing = getMcpServerRow(user.id, id);
  if (existing?.transport === 'stdio' && !canManageLocalStdio(user)) {
    return c.json({ ok: false, latencyMs: 0, tools: [], error: STDIO_FORBIDDEN_MSG }, 403);
  }
  try {
    const result = await refreshMcpServerTools(user.id, id);
    const servers = listMcpServers(user.id);
    const server = servers.find((s) => s.id === id) ?? null;
    return c.json({ ...result, server });
  } catch (err: any) {
    return c.json({ ok: false, latencyMs: 0, tools: [], error: String(err?.message ?? err) }, 404);
  }
});

mcpServersApi.get('/bot/:botId', (c) => {
  const user = c.get('user');
  const bot = getBotRow(c.req.param('botId'));
  if (!bot || bot.user_id !== user.id) return c.json({ error: 'not found' }, 404);
  return c.json({ serverIds: getBotMcpServerIds(bot.id), servers: listMcpServers(user.id) });
});

mcpServersApi.put('/bot/:botId', async (c) => {
  const user = c.get('user');
  const bot = getBotRow(c.req.param('botId'));
  if (!bot || bot.user_id !== user.id) return c.json({ error: 'not found' }, 404);
  const body = botAssignSchema.parse(await c.req.json());
  const serverIds = setBotMcpServerIds(user.id, bot.id, body.serverIds);
  recordAudit({
    userId: user.id,
    botId: bot.id,
    actor: 'user',
    action: 'mcp_server:assign_bot',
    detail: { serverIds },
  });
  return c.json({ ok: true, serverIds });
});
