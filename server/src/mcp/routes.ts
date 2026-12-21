import { Hono } from 'hono';
import { z } from 'zod';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { recordAudit } from '../policy/broker.js';
import { getBotRow } from '../store.js';
import {
  createMcpServer,
  deleteMcpServer,
  getBotMcpServerIds,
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
import { env } from '../env.js';

const createSchema = z.object({
  name: z.string().trim().min(1).max(80),
  slug: z.string().trim().min(1).max(40).optional(),
  url: z.string().trim().url().max(600),
  authMode: z.enum(['none', 'bearer', 'api_key', 'header']).optional(),
  authHeaderName: z.string().trim().max(60).optional(),
  secret: z.string().max(4096).optional(),
});

const patchSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  url: z.string().trim().url().max(600).optional(),
  authMode: z.enum(['none', 'bearer', 'api_key', 'header']).optional(),
  authHeaderName: z.string().trim().max(60).optional(),
  secret: z.string().max(4096).optional(),
  status: z.enum(['active', 'disabled']).optional(),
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

mcpServersApi.get('/', (c) => {
  const user = c.get('user');
  return c.json({ servers: listMcpServers(user.id) });
});

mcpServersApi.post('/', async (c) => {
  const user = c.get('user');
  const body = createSchema.parse(await c.req.json());
  try {
    const server = await createMcpServer(user.id, body);
    recordAudit({
      userId: user.id,
      actor: 'user',
      action: 'mcp_server:create',
      detail: { serverId: server.id, slug: server.slug, url: server.url, toolCount: server.toolCount },
    });
    return c.json({ server }, 201);
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

mcpServersApi.patch('/:id', async (c) => {
  const user = c.get('user');
  const body = patchSchema.parse(await c.req.json());
  try {
    const server = await updateMcpServer(user.id, c.req.param('id'), body);
    if (!server) return c.json({ error: 'not found' }, 404);
    recordAudit({
      userId: user.id,
      actor: 'user',
      action: 'mcp_server:update',
      detail: { serverId: server.id, status: server.status },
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
  try {
    const result = await refreshMcpServerTools(user.id, c.req.param('id'));
    const servers = listMcpServers(user.id);
    const server = servers.find((s) => s.id === c.req.param('id')) ?? null;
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
