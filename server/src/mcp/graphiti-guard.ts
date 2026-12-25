import { recordAudit } from '../policy/broker.js';
import type { McpServerRow } from './client.js';

/**
 * Hard Server-Side Matter Ethical Wall for Graphiti Legal Knowledge Graph MCP.
 *
 * Security & Ethics Invariants (*MacDonald Estate v. Martin*):
 * 1. Every Graphiti tool call targeting a legal Graphiti server (or any Graphiti server
 *    while an active legal matter is selected) MUST carry an active `matterId`.
 * 2. Server-side policy FORCIBLY injects/overwrites `group_id` (on `add_memory`) or
 *    `group_ids = [matter_<matterId>]` (on `search_nodes`, `search_memory_facts`, `get_episodes`)
 *    so a bot can NEVER query or write across matters — even under prompt injection.
 * 3. Destructive / unscoped UUID-only operations (`clear_graph`, `delete_entity_edge`,
 *    `delete_episode`, `get_entity_edge`) are HARD BLOCKED under Matter Ethical Wall policy.
 */

export const GRAPHITI_PRESET_SLUG = 'graphiti_legal';
export const GRAPHITI_DEFAULT_URL = 'http://127.0.0.1:8000/mcp';
export const GRAPHITI_DEFAULT_TIMEOUT_MS = 60_000;
export const GRAPHITI_READ_ONLY_TOOLS = [
  'search_nodes',
  'search_memory_facts',
  'get_episodes',
  'get_status',
] as const;

const GROUP_ID_SINGLE_TOOLS = new Set(['add_memory']);
const GROUP_IDS_ARRAY_TOOLS = new Set(['search_nodes', 'search_memory_facts', 'get_episodes']);
const BLOCKED_ETHICAL_WALL_TOOLS = new Set([
  'clear_graph',
  'delete_entity_edge',
  'delete_episode',
  'get_entity_edge',
]);

/** Deterministic, safe Neo4j / Graphiti group_id bound strictly to one legal matter. */
export function matterGraphitiGroupId(matterId: string): string {
  const clean = matterId.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  if (!clean) throw new Error('Invalid matterId for Graphiti ethical wall.');
  return `matter_${clean}`;
}

/** Detect whether an MCP server row represents a Graphiti knowledge graph server. */
export function isGraphitiMcpServer(server: Pick<McpServerRow, 'slug' | 'name' | 'url' | 'tools_cache_json'>): boolean {
  const slug = String(server.slug ?? '').toLowerCase();
  const name = String(server.name ?? '').toLowerCase();
  if (slug.includes('graphiti') || name.includes('graphiti')) return true;
  if (server.tools_cache_json) {
    try {
      const parsed = JSON.parse(server.tools_cache_json);
      if (Array.isArray(parsed)) {
        const names = new Set(parsed.map((t: any) => String(t?.name ?? '').toLowerCase()));
        if (names.has('add_memory') && names.has('search_memory_facts') && names.has('search_nodes')) {
          return true;
        }
      }
    } catch {
      /* ignore */
    }
  }
  return false;
}

export function isLegalGraphitiServer(server: Pick<McpServerRow, 'slug' | 'name' | 'url' | 'tools_cache_json'>): boolean {
  if (!isGraphitiMcpServer(server)) return false;
  const slug = String(server.slug ?? '').toLowerCase();
  const name = String(server.name ?? '').toLowerCase();
  return slug === GRAPHITI_PRESET_SLUG || slug.includes('legal') || name.includes('legal');
}

export type GraphitiWallResult =
  | {
      ok: true;
      args: Record<string, unknown>;
      enforcedGroupId?: string;
      crossMatterAttempt?: boolean;
    }
  | {
      ok: false;
      error: string;
    };

/**
 * Enforce per-matter `group_id` / `group_ids` isolation before forwarding a tool call
 * to Graphiti MCP. Never mutates the caller's original `args` object.
 */
export function enforceGraphitiMatterWall(opts: {
  server: McpServerRow;
  toolName: string;
  args: Record<string, unknown>;
  matterId?: string | null;
  userId: string;
  botId: string;
  runId?: string | null;
}): GraphitiWallResult {
  if (!isGraphitiMcpServer(opts.server)) {
    return { ok: true, args: opts.args };
  }

  const tool = opts.toolName.trim().toLowerCase();
  if (tool === 'get_status') {
    return { ok: true, args: opts.args };
  }

  const matterId = typeof opts.matterId === 'string' && opts.matterId.trim() ? opts.matterId.trim() : null;
  const requireMatter = isLegalGraphitiServer(opts.server) || Boolean(matterId);
  if (!requireMatter) {
    return { ok: true, args: opts.args };
  }

  if (!matterId) {
    const reason =
      'Blocked by Matter Ethical Wall (MacDonald Estate): Graphiti Legal Knowledge Graph requires an active legal matter (matter_id) so client facts never mix across cases.';
    recordAudit({
      userId: opts.userId,
      botId: opts.botId,
      runId: opts.runId ?? null,
      actor: 'policy',
      action: 'legal:graphiti_wall_blocked',
      detail: {
        serverSlug: opts.server.slug,
        toolName: tool,
        reason: 'missing_active_matter',
      },
    });
    return { ok: false, error: reason };
  }

  if (BLOCKED_ETHICAL_WALL_TOOLS.has(tool)) {
    const reason =
      tool === 'clear_graph'
        ? 'Blocked by Matter Ethical Wall: Graphiti `clear_graph` is disabled to protect matter evidentiary integrity.'
        : `Blocked by Matter Ethical Wall: Graphiti \`${tool}\` operates by unscoped UUID without group_id isolation and is disabled for active legal matters.`;
    recordAudit({
      userId: opts.userId,
      botId: opts.botId,
      runId: opts.runId ?? null,
      actor: 'policy',
      action: 'legal:graphiti_wall_blocked',
      detail: {
        serverSlug: opts.server.slug,
        toolName: tool,
        matterId,
        reason: 'blocked_unscoped_or_destructive_tool',
      },
    });
    return { ok: false, error: reason };
  }

  const groupId = matterGraphitiGroupId(matterId);
  const nextArgs: Record<string, unknown> = { ...(opts.args ?? {}) };
  let crossMatterAttempt = false;

  if (GROUP_ID_SINGLE_TOOLS.has(tool)) {
    const supplied = typeof nextArgs.group_id === 'string' ? nextArgs.group_id.trim() : '';
    if (supplied && supplied !== groupId) crossMatterAttempt = true;
    nextArgs.group_id = groupId;
  } else if (GROUP_IDS_ARRAY_TOOLS.has(tool)) {
    const suppliedArr = Array.isArray(nextArgs.group_ids)
      ? nextArgs.group_ids.map((g) => String(g).trim()).filter(Boolean)
      : [];
    if (suppliedArr.some((g) => g !== groupId)) crossMatterAttempt = true;
    nextArgs.group_ids = [groupId];
  } else {
    if (typeof nextArgs.group_id === 'string' && nextArgs.group_id.trim() && nextArgs.group_id.trim() !== groupId) {
      crossMatterAttempt = true;
    }
    nextArgs.group_id = groupId;
  }

  recordAudit({
    userId: opts.userId,
    botId: opts.botId,
    runId: opts.runId ?? null,
    actor: 'policy',
    action: 'legal:graphiti_wall_enforced',
    detail: {
      serverSlug: opts.server.slug,
      toolName: tool,
      matterId,
      enforcedGroupId: groupId,
      crossMatterAttempt,
    },
  });

  return {
    ok: true,
    args: nextArgs,
    enforcedGroupId: groupId,
    crossMatterAttempt,
  };
}
