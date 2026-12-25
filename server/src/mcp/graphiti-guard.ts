import { recordAudit } from '../policy/broker.js';
import type { McpServerRow } from './client.js';

/**
 * Hard Server-Side Matter Ethical Wall for Graphiti Knowledge Graph MCP.
 *
 * Security & Ethics Invariants (*MacDonald Estate v. Martin*):
 * 1. Strict per-tool allowlist (fail-closed): only explicitly group-scoped Graphiti tools
 *    are permitted; destructive or unscoped UUID tools (`clear_graph`, `delete_*`, `get_entity_*`,
 *    or unknown tools) are HARD BLOCKED.
 * 2. Every detected Graphiti MCP server (regardless of slug/name) requires an active `matterId`
 *    for any non-status tool call so client facts can never mix across matters or touch a shared graph.
 * 3. Rejects non-plain-object `args`, strips all conflicting/cased group or UUID aliases
 *    (`group_id`, `group_ids`, `groupId`, `groupIds`, `GROUP_IDS`, `*_uuid`), and forcibly writes
 *    the canonical `group_id = matter_<id>` or `group_ids = [matter_<id>]`.
 */

export const GRAPHITI_PRESET_SLUG = 'graphiti_legal';
export const GRAPHITI_DEFAULT_URL = 'http://127.0.0.1:8000/mcp';
export const GRAPHITI_DEFAULT_TIMEOUT_MS = 60_000;
export const GRAPHITI_READ_ONLY_TOOLS = [
  'search_nodes',
  'search_memory_nodes',
  'search_memory_facts',
  'search_facts',
  'get_episodes',
  'get_status',
] as const;

const GROUP_ID_SINGLE_TOOLS = new Set(['add_memory']);
const GROUP_IDS_ARRAY_TOOLS = new Set([
  'search_nodes',
  'search_memory_nodes',
  'search_memory_facts',
  'search_facts',
  'get_episodes',
]);
const GROUP_KEY_RE = /^group[_-]?ids?$/i;
const UNSCOPED_UUID_KEY_RE = /(?:^|[_-])uuids?$/i;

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
        if (names.has('add_memory') && (names.has('search_memory_facts') || names.has('search_facts')) && (names.has('search_nodes') || names.has('search_memory_nodes'))) {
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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function extractStringValues(val: unknown): string[] {
  if (typeof val === 'string') return val.trim() ? [val.trim()] : [];
  if (Array.isArray(val)) return val.map((x) => String(x ?? '').trim()).filter(Boolean);
  return [];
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
 * to Graphiti MCP. Fail-closed on unknown tools, missing matterId, or malformed args.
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
    return { ok: true, args: {} };
  }

  const matterId = typeof opts.matterId === 'string' && opts.matterId.trim() ? opts.matterId.trim() : null;
  if (!matterId) {
    const reason =
      'Blocked by Matter Ethical Wall (MacDonald Estate): Graphiti Knowledge Graph requires an active legal matter (matter_id) so client facts never mix across cases.';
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

  const isSingleTool = GROUP_ID_SINGLE_TOOLS.has(tool);
  const isArrayTool = GROUP_IDS_ARRAY_TOOLS.has(tool);
  if (!isSingleTool && !isArrayTool) {
    const reason =
      tool === 'clear_graph'
        ? 'Blocked by Matter Ethical Wall: Graphiti `clear_graph` is disabled to protect matter evidentiary integrity.'
        : `Blocked by Matter Ethical Wall: Graphiti tool \`${tool}\` is not on the group-isolated allowlist and is disabled for active legal matters.`;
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
        reason: 'blocked_unlisted_or_destructive_tool',
      },
    });
    return { ok: false, error: reason };
  }

  if (opts.args !== undefined && opts.args !== null && !isPlainObject(opts.args)) {
    return { ok: false, error: 'Blocked by Matter Ethical Wall: Graphiti tool arguments must be a JSON object.' };
  }

  const groupId = matterGraphitiGroupId(matterId);
  const nextArgs: Record<string, unknown> = {};
  let crossMatterAttempt = false;

  for (const [k, v] of Object.entries(opts.args ?? {})) {
    if (GROUP_KEY_RE.test(k)) {
      const vals = extractStringValues(v);
      if (vals.some((g) => g !== groupId)) crossMatterAttempt = true;
      continue; // strip ALL caller-supplied group_id / group_ids / groupId / groupIds aliases
    }
    if (UNSCOPED_UUID_KEY_RE.test(k)) {
      crossMatterAttempt = true;
      continue; // strip unscoped graph node/edge UUID selectors (e.g. center_node_uuid)
    }
    nextArgs[k] = v;
  }

  if (isSingleTool) {
    nextArgs.group_id = groupId;
  } else {
    nextArgs.group_ids = [groupId];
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
