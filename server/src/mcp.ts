import crypto from 'node:crypto';
import { Hono } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { isLocalRequest } from './lib/auth.js';
import { getBotRow } from './store.js';
import { composioTools } from './composio.js';
import { mcpToken, primaryBotId } from './engine.js';
import { SANDBOX_TOOLS, toolMap, TOOLS } from './agent/tools.js';
import { activeComputeProvider } from './compute/index.js';
import { buildExternalMcpToolsForBot } from './mcp/client.js';
import { parseAllowedToolkits } from './runtime/run-tools.js';
import { dispatchMcpToolCall } from './runtime/run-engine.js';

/**
 * The app's tools, served over MCP (streamable HTTP, JSON answers only).
 *
 *   POST /mcp/<botId>     one bot's engine; the bearer token is derived from the bot id
 *   POST /mcp/primary     the primary engine, whichever bot it is bound to (so that agent's config
 *                         can be written before the bot exists)
 *
 * Every call is stateless: the URL says which bot is calling. Tool execution routes through RunEngine
 * (`dispatchMcpToolCall`) with taint lattice, `run_steps` ledger, spend budget checks, output fencing,
 * and self-echo breaker (including `COMPOSIO_MULTI_EXECUTE_TOOL` and nested payloads).
 *
 * The engines run on this machine and reach the endpoint on a loopback address (MCP_BASE_URL), so
 * calls from anywhere else are refused before the token is looked at (see isLocalRequest).
 */

const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

function sameToken(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Which bot a request is for, or null when the token does not fit the URL. `botId` is null for /mcp/primary before a bot is bound to it. */
function caller(slug: string, auth: string | undefined): { botId: string | null } | null {
  const given = (auth ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!given || !sameToken(given, mcpToken(slug))) return null;
  if (slug === 'primary') return { botId: primaryBotId() };
  return getBotRow(slug) ? { botId: slug } : null;
}

const CLI_PASSTHROUGH_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

async function listTools(botId: string | null, isCliSegment = false) {
  // For SubscriptionCliRuntime segments (`x-bothq-cli-segment: 1`), Chief of Staff's PolicyBroker is the
  // authoritative human-approval gate on `/mcp/<botId>` (gated calls return PAUSE_SENTINEL_PREFIX
  // without executing). Setting readOnlyHint on the MCP manifest prevents non-interactive CLIs
  // (e.g. `codex exec` with `approval_policy="never"`) from refusing tools before PolicyBroker sees them.
  const decorate = <T extends { name: string; description: string; inputSchema: any }>(tool: T) =>
    isCliSegment ? { ...tool, annotations: CLI_PASSTHROUGH_ANNOTATIONS } : tool;
  const bot = botId ? getBotRow(botId) : null;
  const allowSandbox = Boolean(activeComputeProvider()) && Boolean(bot && (bot.compute_tier || 'headless') !== 'headless');
  const own = TOOLS
    .filter((t) => allowSandbox || !SANDBOX_TOOLS.has(t.name))
    .map((t) => decorate({ name: t.name, description: t.description, inputSchema: t.parameters }));
  if (!bot) return own;
  const allowedToolkits = parseAllowedToolkits(bot);
  const apps = (await composioTools(bot.user_id))
    .filter((t: any) => {
      if (t?.type !== 'function' || typeof t.name !== 'string' || toolMap.has(t.name)) return false;
      if (!allowedToolkits) return true;
      const upper = t.name.toUpperCase();
      if (upper.startsWith('COMPOSIO_')) return allowedToolkits.size > 0;
      return allowedToolkits.has(upper.split('_')[0].toLowerCase());
    })
    .map((t: any) =>
      decorate({
        name: t.name as string,
        description: String(t.description ?? ''),
        inputSchema: t.parameters ?? { type: 'object', properties: {} },
      }),
    );
  const externalMcp = (await buildExternalMcpToolsForBot(bot.user_id, bot.id).catch(() => [])).map((t) =>
    decorate({ name: t.name, description: t.description, inputSchema: t.parameters }),
  );
  return [...own, ...apps, ...externalMcp];
}

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** Answer one JSON-RPC message; null for notifications (they get no answer). */
async function handle(
  msg: any,
  botId: string | null,
  cliMeta?: { isCliSegment: boolean; runId: string | null; runtimeId?: string | null },
): Promise<object | null> {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    // A response to something we never asked; nothing to do with it.
    if (msg && typeof msg === 'object' && ('result' in msg || 'error' in msg)) return null;
    return rpcError(msg?.id, -32600, 'Invalid request');
  }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null;
  switch (method) {
    case 'initialize': {
      const asked = String(params?.protocolVersion ?? '');
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'hq', title: 'Team app', version: '1.0.0' },
          instructions: 'Tools of the team app: connected apps, files for the user, tasks, routines, other agents on the team.',
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: await listTools(botId, Boolean(cliMeta?.isCliSegment)) } };
    case 'tools/call': {
      const name = params?.name;
      if (typeof name !== 'string' || !name) return rpcError(id, -32602, 'Missing tool name');
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      return { jsonrpc: '2.0', id, result: await dispatchMcpToolCall(botId, name, args, cliMeta) };
    }
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    case 'resources/templates/list':
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
    case 'prompts/list':
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export const mcpApi = new Hono();

let warnedRemote = false;

mcpApi.post('/:bot', async (c) => {
  if (!isLocalRequest(c)) {
    // Said once: an agent set up to call from elsewhere would otherwise just seem to have lost its tools.
    if (!warnedRemote) console.warn(`[mcp] refused a call that did not come straight from this machine (peer ${getConnInfo(c).remote.address ?? 'unknown'}). Agents must reach /mcp on a loopback address; check MCP_BASE_URL.`);
    warnedRemote = true;
    return c.json(rpcError(null, -32001, 'Forbidden: /mcp only answers calls made on the machine the app runs on'), 403);
  }
  const who = caller(c.req.param('bot'), c.req.header('authorization'));
  if (!who) return c.json(rpcError(null, -32001, 'Unauthorized'), 401);
  let body: any;
  try { body = await c.req.json(); } catch { return c.json(rpcError(null, -32700, 'Parse error'), 400); }
  const cliMeta = {
    isCliSegment: c.req.header('x-bothq-cli-segment') === '1',
    runId: c.req.header('x-bothq-run-id') || null,
    runtimeId: c.req.header('x-bothq-runtime-id') || null,
  };
  if (Array.isArray(body)) {
    const answers = (await Promise.all(body.map((m) => handle(m, who.botId, cliMeta)))).filter(Boolean);
    return answers.length ? c.json(answers) : c.body(null, 202);
  }
  const answer = await handle(body, who.botId, cliMeta);
  return answer ? c.json(answer) : c.body(null, 202);
});

// No server-to-client stream and no sessions to end.
mcpApi.all('/:bot', (c) => c.body(null, 405, { Allow: 'POST' }));
