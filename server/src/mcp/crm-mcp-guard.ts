/**
 * Stage 2 Fail-Closed External BD CRM MCP Guard (`crm-mcp-guard.ts`).
 *
 * Security & Ethics Invariants (*MacDonald Estate*, ON R. 30.1, By-Law 7.1, strict_local):
 * - External CRMs (Relaticle #1 via irrevocable AGPLv3 §7 MCP exception; Twenty #2 for standard_cloud)
 *   are strictly for PRE-RETENTION, NON-PRIVILEGED business development leads.
 * - Read tools (`list_*`, `search_*`, `get_*`, `fetch_*`, `whoami`, `schema`) are allowed with
 *   TAINT_EXTERNAL_UNTRUSTED (3) fencing so bots can pull BD leads into Chief of Staff's `crm_leads`.
 * - Outbound writes/mutations are HARD-BLOCKED whenever:
 *   1. The run is attached to a `strict_local` matter, OR
 *   2. The active matter contains `opposing_discovery_r30_1` or `crown_disclosure`, OR
 *   3. The arguments contain restricted discovery / publication-ban / By-Law 7.1 KYC / SIN markers.
 * - Provides deterministic SHA-256 tool-schema fingerprinting (MIT pattern from Comp AI CRM) so silent
 *   remote MCP tool-schema changes are flagged in `audit_log`.
 */

import crypto from 'node:crypto';
import { recordAudit } from '../policy/broker.js';
import { getMatterById, matterHasRestrictedDiscoveryEvidence } from '../legal/matters.js';
import type { McpServerRow } from './client.js';

export const RELATICLE_BD_PRESET_SLUG = 'relaticle_bd';
export const TWENTY_BD_PRESET_SLUG = 'twenty_bd';

export const RELATICLE_READ_ONLY_TOOLS = [
  'list_companies',
  'get_company',
  'list_people',
  'get_person',
  'list_opportunities',
  'get_opportunity',
  'list_tasks',
  'list_notes',
  'search',
  'fetch',
  'get_schema',
  'get_summary',
  'list_activity',
  'whoami',
] as const;

export const TWENTY_READ_ONLY_TOOLS = [
  'find_many_people',
  'find_one_person',
  'find_many_companies',
  'find_one_company',
  'find_many_opportunities',
  'find_one_opportunity',
  'search_records',
  'get_metadata',
] as const;

const READ_ONLY_NAME_RE = /^(list|get|find|search|fetch|read|describe|schema|summary|whoami|ping)/i;
const SENSITIVE_LEGAL_PAYLOAD_RE =
  /\b(opposing_discovery_r30_1|crown_disclosure|publication\s+ban|solicitor[\s-]client\s+privileged|by-?law\s*7\.1|passport\s+number|driver'?s?\s+licen[cs]e|social\s+insurance|sin[:\s#]*\d{3}[-\s]?\d{3}[-\s]?\d{3})\b/i;

export function isExternalCrmMcpServer(server: Pick<McpServerRow, 'slug' | 'name' | 'url'>): boolean {
  const slug = String(server.slug ?? '').toLowerCase();
  const name = String(server.name ?? '').toLowerCase();
  return (
    slug === RELATICLE_BD_PRESET_SLUG ||
    slug === TWENTY_BD_PRESET_SLUG ||
    slug.includes('relaticle') ||
    slug.includes('twenty') ||
    name.includes('relaticle') ||
    name.includes('twenty crm')
  );
}

/** Deterministic SHA-256 fingerprint of an MCP server's exposed tool names & schemas. */
export function computeToolsFingerprintSha256(
  tools: { name: string; description?: string; inputSchema?: unknown }[],
): string {
  const canonical = [...tools]
    .map((t) => ({
      name: String(t.name || ''),
      description: String(t.description || ''),
      inputSchema: t.inputSchema ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export type CrmMcpGuardResult = { ok: true; args: Record<string, unknown> } | { ok: false; error: string };

/**
 * Fail-closed privilege containment guard before invoking an external BD CRM MCP server.
 */
export function enforceCrmMcpGuard(opts: {
  server: McpServerRow;
  toolName: string;
  args: Record<string, unknown>;
  matterId?: string | null;
  userId: string;
  botId: string;
  runId?: string | null;
}): CrmMcpGuardResult {
  if (!isExternalCrmMcpServer(opts.server)) {
    return { ok: true, args: opts.args };
  }

  const tool = opts.toolName.trim();
  const isRead = READ_ONLY_NAME_RE.test(tool);
  const serialized = JSON.stringify(opts.args ?? {});

  // 1. NEVER allow restricted legal discovery, KYC IDs, or privilege markers to leave to any external CRM
  if (SENSITIVE_LEGAL_PAYLOAD_RE.test(serialized)) {
    recordAudit({
      userId: opts.userId,
      botId: opts.botId,
      runId: opts.runId ?? null,
      actor: 'policy',
      action: 'legal:crm_mcp_wall_blocked',
      detail: { matterId: opts.matterId ?? null, serverSlug: opts.server.slug, toolName: tool, reason: 'sensitive_legal_payload' },
    });
    return {
      ok: false,
      error: `Blocked by Legal CRM Ethical Wall: refusing to transmit privileged, discovery (R. 30.1 / Crown), publication-ban, or By-Law 7.1 KYC data to external BD CRM "${opts.server.name}".`,
    };
  }

  // 2. If an active matter is attached, block ALL outbound writes for strict_local or restricted-discovery matters
  if (!isRead && opts.matterId) {
    const matter = getMatterById(opts.matterId);
    if (matter?.privacyTier === 'strict_local') {
      recordAudit({
        userId: opts.userId,
        botId: opts.botId,
        runId: opts.runId ?? null,
        actor: 'policy',
        action: 'legal:crm_mcp_wall_blocked',
        detail: { matterId: opts.matterId, serverSlug: opts.server.slug, toolName: tool, reason: 'strict_local_matter_write' },
      });
      return {
        ok: false,
        error: `Blocked by strict_local Privacy Tier: cannot push outbound writes to external CRM "${opts.server.name}" from a strict_local matter.`,
      };
    }
    const restricted = matterHasRestrictedDiscoveryEvidence(opts.matterId);
    if (restricted.hasOpposingDiscovery || restricted.hasCrownDisclosure) {
      recordAudit({
        userId: opts.userId,
        botId: opts.botId,
        runId: opts.runId ?? null,
        actor: 'policy',
        action: 'legal:crm_mcp_wall_blocked',
        detail: { matterId: opts.matterId, serverSlug: opts.server.slug, toolName: tool, reason: 'restricted_discovery_matter_write' },
      });
      return {
        ok: false,
        error: `Blocked by Deemed Undertaking (R. 30.1) / Crown Disclosure wall: cannot push writes to external CRM "${opts.server.name}" from a matter holding restricted discovery.`,
      };
    }
  }

  return { ok: true, args: opts.args };
}
