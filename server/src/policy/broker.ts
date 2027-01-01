import crypto from 'node:crypto';
import { z } from 'zod';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { batchActions, LOOKUP_META_TOOLS, MULTI_EXECUTE, SANDBOX_META_TOOLS } from '../composio.js';
import { getUsageLimits } from '../providers/routes.js';
import type { TaintLevel } from '../runtime/types.js';

/**
 * Unified PolicyBroker:
 * - Per-bot + global RBAC with deterministic precedence (block > bot > global)
 * - 4-level provenance taint lattice (0 untainted, 1 local_ratified, 2 internal_team, 3 external_untrusted)
 * - Untruncated approval payloads + full JSON view
 * - Safe single-action DraftCard allowlist & hidden-field detection (bcc/cc/attachments)
 * - Spend caps (steps/run, USD/run, USD/day, unknown-pricing token cap)
 * - Event-trigger cooldown + self-echo circuit breaker
 * - Quarantined Reader schema & zero-tool pre-pass helper
 */

export type PolicyMode = 'allow' | 'ask' | 'block';
export type ApprovalCategory = 'composio' | 'mcp' | 'shell' | 'browser' | 'routine' | 'memory' | 'skill_evolution' | 'draft' | 'team';

export const TAINT_UNTRAINED = 0 as const;
export const TAINT_UNTAINTED: TaintLevel = 0;
export const TAINT_LOCAL_RATIFIED: TaintLevel = 1;
export const TAINT_INTERNAL_TEAM: TaintLevel = 2;
export const TAINT_EXTERNAL_UNTRUSTED: TaintLevel = 3;

export function escalateTaint(current: TaintLevel, incoming: TaintLevel): TaintLevel {
  const c = Number.isFinite(current) ? Number(current) : 0;
  const i = Number.isFinite(incoming) ? Number(incoming) : 0;
  return Math.min(3, Math.max(0, c, i)) as TaintLevel;
}

/** Structural delimiter wrapping untrusted external evidence / tool payloads. */
export function fenceUntrustedData(source: string, content: string): string {
  const safeSource = source.replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 80);
  const safeContent = content.replace(/<\/untrusted_data>/gi, '&lt;/untrusted_data&gt;');
  return `<untrusted_data source="${safeSource}">\n${safeContent}\n</untrusted_data>`;
}

export function fenceUntrustedMemory(content: string): string {
  const safe = content.replace(/<\/untrusted_memory_evidence>/gi, '&lt;/untrusted_memory_evidence&gt;');
  return `<untrusted_memory_evidence>\n${safe}\n</untrusted_memory_evidence>`;
}

// ---------- tool categorization & taint classification ----------

/** Native tools that are strictly read-only or pure internal UI/coordination helpers. */
export const SAFE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'list_files',
  'x_search',
  'stay_silent',
  'set_checkins',
  'list_routines',
  'list_event_triggers',
  'create_task',
  'update_task',
  'create_group',
  'ask_user',
  'request_app_connection',
  'memory_search',
  'memory_propose_save',
  'list_skills',
  'read_skill',
  'search_directory',
  'inspect_fleet_health',
  'list_delegations',
  'get_matter_context',
  'list_matter_evidence',
  'compute_court_deadline',
  'run_prefiling_validator',
  'legal_cite_check',
  'legal_redact_scan',
  'legal_quote_check',
  'build_rule4061_schedules',
  'screen_hostile_evidence',
  'crm_search_contacts_leads',
  'crm_run_blind_conflict_check',
  'list_disclosure_files',
  'search_disclosure',
  'read_disclosure_file',
  'calculate_legal_financials',
  'list_official_forms',
  'inspect_official_form',
  'get_case_guide',
  'search_firm_precedents',
  'build_evidence_timeline',
  'find_contradictions',
  'generate_hearing_prep',
  'generate_costs_outline',
  'diff_document_versions',
  'get_trust_and_billing_summary',
  'crm_get_engagement_kyc_status',
  'preview_portal_package',
  'triage_served_document',
  'validate_ltb_notice',
  'calculate_spousal_support_ssag',
  'generate_affidavit_of_documents',
]);

/** Tools that always have side effects / persistence and escalate to `ask` under taint level 3. */
export const SIDE_EFFECT_OWN_TOOLS: ReadonlySet<string> = new Set([
  'save_file',
  'assemble_court_document',
  'bundle_motion_record',
  'assemble_book_of_authorities',
  'record_time_entry',
  'crm_upsert_contact_or_lead',
  'crm_schedule_recheck',
  'crm_log_touchpoint',
  'crm_draft_client_update',
  'crm_prepare_legal_letter',
  'link_disclosure_folder',
  'populate_matter_from_intake',
  'promote_disclosure_exhibit',
  'index_disclosure_folder',
  'update_case_guide_step',
  'ocr_evidence',
  'transcribe_media_evidence',
  'fill_official_form',
  'promote_to_precedent',
  'redact_exhibit_pdf',
  'bates_stamp_exhibits',
  'draft_matter_invoice',
  'apply_srl_guided_intake',
  'crm_convert_lead_to_matter',
  'save_matter_deadline',
  'adjourn_hearing_deadlines',
  'update_matter_record',
  'send_to_bot',
  'post_to_group',
  'delegate_task',
  'create_bot',
  'hire_directory_bot',
  'configure_bot_tools',
  'create_skill',
  'update_skill',
  'create_routine',
  'update_routine',
  'delete_routine',
  'create_event_routine',
  'sandbox_exec',
  'browser_action',
  'browser_screenshot',
  'memory_save',
]);

/** Tools whose outputs introduce untrusted external data (taint level 3). */
export function outputTaintForTool(toolName: string): TaintLevel {
  const lower = toolName.toLowerCase();
  if (lower.startsWith('mcp__')) {
    return TAINT_EXTERNAL_UNTRUSTED;
  }
  if (
    lower === 'x_search' ||
    lower.startsWith('browser_') ||
    lower === 'sandbox_exec' ||
    lower === 'memory_search' ||
    lower === 'search_disclosure' ||
    lower === 'read_disclosure_file'
  ) {
    return TAINT_EXTERNAL_UNTRUSTED;
  }
  if (lower === 'send_to_bot' || lower === 'post_to_group' || lower === 'delegate_task') {
    return TAINT_INTERNAL_TEAM;
  }
  const upper = toolName.toUpperCase();
  if (!SAFE_READ_ONLY_TOOLS.has(lower) && !SIDE_EFFECT_OWN_TOOLS.has(lower) && !LOOKUP_META_TOOLS.has(upper)) {
    // External Composio payloads (emails, Slack messages, PRs, webhooks) are always external_untrusted.
    return TAINT_EXTERNAL_UNTRUSTED;
  }
  return TAINT_UNTAINTED;
}

/** Normalize a raw MCP tool name identically to `mcp/client.ts` (`sanitizeMcpToolName`). */
function sanitizeMcpToolKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'tool';
}

function parseQualifiedMcpTool(toolName: string): { serverSlug: string; sanitizedTool: string } | null {
  const lower = toolName.trim().toLowerCase();
  if (!lower.startsWith('mcp__')) return null;
  const rest = lower.slice(5);
  const sep = rest.indexOf('__');
  if (sep <= 0 || sep >= rest.length - 2) return null;
  return {
    serverSlug: rest.slice(0, sep),
    sanitizedTool: sanitizeMcpToolKey(rest.slice(sep + 2)),
  };
}

/**
 * True when `toolName` (`mcp__<slug>__<tool>`) is explicitly listed in the assigned active MCP server's
 * `read_only_tools_json` allowlist.
 *
 * Security invariant:
 * - Honors ONLY the owner-configured `read_only_tools_json` allowlist (never trusts untrusted remote hints alone,
 *   and safely handles remote connectors such as CanLII/canlli that erroneously advertise `destructiveHint: true`).
 * - Read-only MCP tools STILL carry `TAINT_EXTERNAL_UNTRUSTED = 3` on their outputs!
 */
export function isReadOnlyMcpTool(botId: string | null | undefined, toolName: string): boolean {
  if (!botId) return false;
  const parsed = parseQualifiedMcpTool(toolName);
  if (!parsed) return false;
  try {
    const row = db
      .prepare(
        `SELECT s.read_only_tools_json
         FROM mcp_servers s
         JOIN bot_mcp_servers bm ON bm.server_id = s.id
         WHERE bm.bot_id=? AND lower(s.slug)=lower(?) AND s.status='active'
         LIMIT 1`,
      )
      .get(botId, parsed.serverSlug) as { read_only_tools_json?: string | null } | undefined;
    if (!row?.read_only_tools_json) return false;
    const list = JSON.parse(row.read_only_tools_json);
    if (!Array.isArray(list)) return false;
    return list.some(
      (entry) => typeof entry === 'string' && entry.trim().length > 0 && sanitizeMcpToolKey(entry) === parsed.sanitizedTool,
    );
  } catch {
    // Gracefully fail closed if `read_only_tools_json` column does not exist yet or JSON is malformed.
    return false;
  }
}

/** True when a tool has irreversible external side effects (must NOT be blindly re-executed after crash). */
export function isNonIdempotentTool(toolName: string, botId?: string | null): boolean {
  const lower = toolName.toLowerCase();
  if (lower.startsWith('mcp__')) {
    return !(botId && isReadOnlyMcpTool(botId, lower));
  }
  if (
    lower === 'sandbox_exec' ||
    lower === 'browser_action' ||
    lower === 'create_routine' ||
    lower === 'create_event_routine' ||
    lower === 'create_bot' ||
    lower === 'hire_directory_bot' ||
    lower === 'configure_bot_tools' ||
    lower === 'create_skill' ||
    lower === 'update_skill'
  ) {
    return true;
  }
  const upper = toolName.toUpperCase();
  if (LOOKUP_META_TOOLS.has(upper) || SAFE_READ_ONLY_TOOLS.has(lower)) return false;
  return true;
}

export function normalizeToolKey(toolName: string): string {
  const trimmed = toolName.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('mcp__')) return lower;
  if (SAFE_READ_ONLY_TOOLS.has(lower) || SIDE_EFFECT_OWN_TOOLS.has(lower)) return lower;
  return trimmed.toUpperCase();
}

export function normalizePolicyMode(raw: string): PolicyMode {
  const m = raw.trim().toLowerCase();
  if (m === 'always_allow' || m === 'allow') return 'allow';
  if (m === 'blocked' || m === 'block' || m === 'deny') return 'block';
  return 'ask';
}

export function toLegacyMode(mode: PolicyMode): 'always_allow' | 'blocked' | 'needs_approval' {
  if (mode === 'allow') return 'always_allow';
  if (mode === 'block') return 'blocked';
  return 'needs_approval';
}

export interface PolicyRow {
  id: string;
  userId: string;
  botId: string | null;
  toolPattern: string;
  requireMaxTaint: number;
  mode: PolicyMode;
  createdAt: number;
}

export function listPolicies(userId: string, botId?: string | null): PolicyRow[] {
  const rows = (
    botId
      ? db.prepare('SELECT * FROM policies WHERE user_id=? AND (bot_id=? OR bot_id IS NULL) ORDER BY created_at DESC').all(userId, botId)
      : db.prepare('SELECT * FROM policies WHERE user_id=? ORDER BY created_at DESC').all(userId)
  ) as any[];
  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    botId: r.bot_id ?? null,
    toolPattern: r.tool_pattern,
    requireMaxTaint: Number(r.require_max_taint ?? 2),
    mode: normalizePolicyMode(r.mode),
    createdAt: r.created_at,
  }));
}

export function upsertPolicy(
  userId: string,
  toolPattern: string,
  mode: string,
  opts: { botId?: string | null; requireMaxTaint?: number } = {},
): PolicyRow {
  const normalized = normalizeToolKey(toolPattern);
  const cleanMode = normalizePolicyMode(mode);
  const botId = opts.botId ?? null;
  const maxTaint = Math.max(0, Math.min(3, opts.requireMaxTaint ?? 2));
  const existing = db
    .prepare("SELECT id FROM policies WHERE user_id=? AND COALESCE(bot_id,'')=? AND UPPER(tool_pattern)=UPPER(?)")
    .get(userId, botId ?? '', normalized) as any;

  const ts = now();
  if (existing) {
    db.prepare('UPDATE policies SET mode=?, require_max_taint=?, tool_pattern=? WHERE id=?').run(cleanMode, maxTaint, normalized, existing.id);
    return listPolicies(userId).find((p) => p.id === existing.id)!;
  }
  const id = newId('pol');
  db.prepare('INSERT INTO policies(id,user_id,bot_id,tool_pattern,require_max_taint,mode,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, userId, botId, normalized, maxTaint, cleanMode, ts);
  return { id, userId, botId, toolPattern: normalized, requireMaxTaint: maxTaint, mode: cleanMode, createdAt: ts };
}

export function deletePolicy(userId: string, idOrTool: string, botId?: string | null): number {
  // Support deletion by policy ID OR by tool pattern (case-insensitive, preserving Phase 1 BUG-7 behavior).
  const byId = db.prepare('DELETE FROM policies WHERE user_id=? AND id=?').run(userId, idOrTool).changes;
  if (byId > 0) return byId;
  if (botId !== undefined) {
    return db.prepare("DELETE FROM policies WHERE user_id=? AND COALESCE(bot_id,'')=? AND UPPER(tool_pattern)=UPPER(?)").run(userId, botId ?? '', idOrTool.trim()).changes;
  }
  return db.prepare('DELETE FROM policies WHERE user_id=? AND UPPER(tool_pattern)=UPPER(?)').run(userId, idOrTool.trim()).changes;
}

/**
 * ReDoS-immune two-pointer glob matcher supporting `*` anywhere
 * (e.g. `*`, `GMAIL_*`, `*_DELETE_*`, `*_SEND_*`).
 */
export function patternMatches(pattern: string, toolKey: string): boolean {
  const p = pattern.trim().toUpperCase();
  const t = toolKey.trim().toUpperCase();
  if (!p) return false;
  if (p === '*' || p === t) return true;
  if (!p.includes('*')) return false;

  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < t.length) {
    if (pi < p.length && p[pi] === t[ti]) {
      pi++;
      ti++;
    } else if (pi < p.length && p[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

function humanizeSlugLocal(slug: string): string {
  const parts = slug.split('_');
  const app = parts.shift() ?? '';
  return `${app.charAt(0).toUpperCase() + app.slice(1).toLowerCase()}: ${parts.join(' ').toLowerCase()}`;
}

export interface BrokerDecision {
  decision: PolicyMode;
  key: string;
  category: ApprovalCategory;
  toolkit?: string;
  title: string;
  asks: string[];
  taintEscalated: boolean;
  reason?: string;
  draft?: DraftInspection | null;
}

function categoryForTool(toolKey: string): ApprovalCategory {
  const lower = toolKey.toLowerCase();
  if (lower.startsWith('mcp__')) return 'mcp';
  if (lower === 'assemble_court_document' || lower === 'crm_draft_client_update' || lower === 'crm_prepare_legal_letter') return 'draft';
  if (lower === 'sandbox_exec' || lower === 'save_file' || lower === 'record_time_entry') return 'shell';
  if (lower.startsWith('browser_')) return 'browser';
  if (
    lower === 'create_bot' ||
    lower === 'hire_directory_bot' ||
    lower === 'configure_bot_tools' ||
    lower === 'send_to_bot' ||
    lower === 'post_to_group' ||
    lower === 'delegate_task' ||
    lower === 'list_delegations' ||
    lower === 'search_directory' ||
    lower === 'inspect_fleet_health'
  ) {
    return 'team';
  }
  if (lower === 'create_skill' || lower === 'update_skill' || lower === 'list_skills' || lower === 'read_skill') return 'skill_evolution';
  if (lower === 'create_routine' || lower === 'update_routine' || lower === 'delete_routine' || lower === 'create_event_routine') return 'routine';
  if (lower.startsWith('memory_')) return 'memory';
  return 'composio';
}

export function defaultModeForTool(toolKey: string): PolicyMode {
  const lower = toolKey.toLowerCase();
  if (SAFE_READ_ONLY_TOOLS.has(lower)) return 'allow';
  if (
    lower === 'save_file' ||
    lower === 'assemble_court_document' ||
    lower === 'record_time_entry' ||
    lower === 'promote_disclosure_exhibit' ||
    lower === 'update_case_guide_step' ||
    lower === 'ocr_evidence' ||
    lower === 'transcribe_media_evidence' ||
    lower === 'send_to_bot' ||
    lower === 'post_to_group' ||
    lower === 'delegate_task' ||
    lower === 'browser_screenshot'
  ) {
    return 'allow';
  }
  if (SIDE_EFFECT_OWN_TOOLS.has(lower)) return 'ask';
  if (lower.startsWith('mcp__')) return 'ask';
  const upper = toolKey.toUpperCase();
  if (LOOKUP_META_TOOLS.has(upper)) return 'allow';
  return 'ask';
}

function resolveRuleForSlug(
  rows: PolicyRow[],
  slug: string,
  botId: string | null,
  taintLevel: TaintLevel,
  isSideEffect: boolean,
  defaultModeOverride?: PolicyMode,
): { mode: PolicyMode; taintEscalated: boolean } {
  const matching = rows.filter((r) => patternMatches(r.toolPattern, slug));

  // 1. Any matching 'block' policy (bot-scoped OR global) ALWAYS wins.
  if (matching.some((r) => r.mode === 'block')) {
    return { mode: 'block', taintEscalated: false };
  }

  // 2. Bot-scoped rule overrides global rule; exact match beats wildcard, more specific wildcards (e.g. GMAIL_* or *_DELETE_*)
  // beat broader wildcards (*), and equal-specificity ties fail closed (`ask` before `allow`).
  const pickBest = (list: PolicyRow[]) => {
    if (!list.length) return null;
    const exact = list.find((r) => !r.toolPattern.includes('*'));
    if (exact) return exact;
    return [...list].sort((a, b) => {
      const aLit = a.toolPattern.replace(/\*/g, '').length;
      const bLit = b.toolPattern.replace(/\*/g, '').length;
      if (bLit !== aLit) return bLit - aLit;
      return (a.mode === 'ask' ? 0 : 1) - (b.mode === 'ask' ? 0 : 1);
    })[0];
  };
  const botRule = botId ? pickBest(matching.filter((r) => r.botId === botId)) : null;
  const globalRule = pickBest(matching.filter((r) => r.botId === null));
  const winner = botRule ?? globalRule;

  const baseMode = winner ? winner.mode : (defaultModeOverride ?? defaultModeForTool(slug));
  const maxTaint = winner ? winner.requireMaxTaint : 2;

  // 3. Taint escalation: default maxTaint is 2, so taintLevel 3 (external_untrusted) forces 'ask' on side-effecting
  // tools unless the user explicitly granted a policy with requireMaxTaint=3.
  // Crucially, taintLevel 1 (local_ratified) and 2 (internal_team) do NOT trigger escalation for default maxTaint=2!
  if (baseMode === 'allow' && isSideEffect && taintLevel > maxTaint) {
    return { mode: 'ask', taintEscalated: true };
  }
  return { mode: baseMode, taintEscalated: false };
}

/**
 * Evaluate a tool call under PolicyBroker's deterministic precedence + 4-level taint lattice.
 */
export function evaluatePolicy(opts: {
  userId: string;
  botId?: string | null;
  toolName: string;
  args: unknown;
  taintLevel?: TaintLevel;
  autoAllowReadOnlyMcp?: boolean;
}): BrokerDecision {
  const taintLevel: TaintLevel = opts.taintLevel ?? TAINT_UNTAINTED;
  const botId = opts.botId ?? null;
  const normalized = normalizeToolKey(opts.toolName);
  const lower = normalized.toLowerCase();
  const rows = listPolicies(opts.userId, botId);

  // Own safe read-only tools (never side-effecting)
  if (SAFE_READ_ONLY_TOOLS.has(lower)) {
    const resolved = resolveRuleForSlug(rows, lower, botId, taintLevel, false);
    return {
      decision: resolved.mode,
      key: lower,
      category: categoryForTool(lower),
      title: lower,
      asks: resolved.mode === 'ask' ? [lower] : [],
      taintEscalated: false,
    };
  }

  // Own gated / side-effecting tools
  if (SIDE_EFFECT_OWN_TOOLS.has(lower)) {
    const resolved = resolveRuleForSlug(rows, lower, botId, taintLevel, true);
    const titleMap: Record<string, string> = {
      save_file: 'save a file to its workspace',
      assemble_court_document: 'assemble a court document draft and run pre-filing validation',
      record_time_entry: 'record a time entry on the active legal matter',
      link_disclosure_folder: 'link a local host disclosure/case folder READ-ONLY to the active legal matter',
      populate_matter_from_intake: 'auto-populate the active matter (court details, parties, deadlines, conflict check, CRM client & key exhibits)',
      promote_disclosure_exhibit: 'copy a selected disclosure document into immutable matter Evidence (0444 SHA-256)',
      update_case_guide_step: 'update the Case Coach proceeding track or checklist step',
      ocr_evidence: 'run offline 300 DPI OCR on a matter exhibit',
      transcribe_media_evidence: 'transcribe or attach a transcript for an audio/video exhibit',
      fill_official_form: 'fill an official court form and run 3-layer Pre-Filing Validation',
      promote_to_precedent: 'scrub client identifiers and promote a draft into the Firm Precedent Library',
      redact_exhibit_pdf: 'permanently burn-in redact PII from a PDF exhibit (preserving 0444 original)',
      bates_stamp_exhibits: 'stamp sequential Bates numbers onto PDF exhibits and build an index CSV',
      draft_matter_invoice: 'issue a Statement of Account invoice for the active legal matter',
      apply_srl_guided_intake: 'set up a plain-English SRL case folder, parties, deadlines, and starter draft',
      crm_convert_lead_to_matter: 'convert a conflict-cleared CRM lead into an active legal matter & Client Portal',
      save_matter_deadline: 'add or update a court deadline on the active legal matter',
      update_matter_record: 'add a party or update metadata on the active legal matter',
      crm_upsert_contact_or_lead: 'create or update a Legal CRM contact or Conflict-First lead',
      crm_schedule_recheck: 'schedule a future Legal CRM follow-up recheck',
      crm_log_touchpoint: 'log an internal Legal CRM touchpoint',
      crm_draft_client_update: 'publish a lawyer-approved plain-English status update to the Client Portal',
      crm_prepare_legal_letter: 'prepare an Engagement, Non-Engagement, or Closing legal letter',
      send_to_bot: 'message another teammate bot',
      post_to_group: 'post a message to a group chat',
      delegate_task: 'delegate a structured task to another teammate bot',
      create_bot: 'create a new teammate bot',
      hire_directory_bot: 'hire a teammate from the bot directory',
      configure_bot_tools: 'update a teammate’s tool scope, MCP servers, or budget',
      create_skill: 'create a new reusable skill',
      update_skill: 'evolve an existing skill',
      create_routine: 'create a recurring routine',
      update_routine: 'update a routine',
      delete_routine: 'delete a routine',
      create_event_routine: 'create an event-triggered routine',
      sandbox_exec: 'run a shell command in its sandbox',
      browser_action: 'interact with a web page',
      browser_screenshot: 'capture a browser/desktop screenshot',
      memory_save: 'save a new long-term memory',
    };
    const draft = resolved.mode === 'ask' ? inspectDraftCard(lower, opts.args) : null;
    return {
      decision: resolved.mode,
      key: lower,
      category: draft ? 'draft' : categoryForTool(lower),
      title: titleMap[lower] ?? lower,
      asks: resolved.mode === 'ask' ? [lower] : [],
      taintEscalated: resolved.taintEscalated,
      reason: resolved.taintEscalated ? 'Escalated to approval because this run read untrusted external data.' : undefined,
      ...(draft ? { draft } : {}),
    };
  }

  // External outbound MCP server tools (`mcp__<serverSlug>__<toolName>`)
  if (lower.startsWith('mcp__')) {
    const parts = lower.slice(5).split('__');
    const serverSlug = parts[0] || 'mcp';
    const toolLabel = parts.slice(1).join('_').replace(/_/g, ' ') || 'tool';
    const readOnly = isReadOnlyMcpTool(botId, lower);
    const defaultMode: PolicyMode = readOnly && opts.autoAllowReadOnlyMcp !== false ? 'allow' : 'ask';
    const resolved = resolveRuleForSlug(rows, lower, botId, taintLevel, !readOnly, defaultMode);
    return {
      decision: resolved.mode,
      key: lower,
      category: 'mcp',
      toolkit: serverSlug,
      title: `MCP (${serverSlug}): ${toolLabel}`,
      asks: resolved.mode === 'ask' ? [lower] : [],
      taintEscalated: resolved.taintEscalated,
      reason: resolved.taintEscalated ? 'Escalated to approval because this run read untrusted external data.' : undefined,
    };
  }

  // External / Composio tools
  const upper = normalized.toUpperCase();
  if (LOOKUP_META_TOOLS.has(upper)) {
    const resolved = resolveRuleForSlug(rows, upper, botId, taintLevel, false);
    return {
      decision: resolved.mode,
      key: upper,
      category: 'composio',
      title: humanizeSlugLocal(upper),
      asks: resolved.mode === 'ask' ? [upper] : [],
      taintEscalated: false,
    };
  }

  let slugs = [upper];
  if (upper === MULTI_EXECUTE) {
    const batch = batchActions(opts.args);
    slugs = [...new Set(batch.actions.map((a) => a.slug))];
    if (!batch.complete || slugs.includes(MULTI_EXECUTE)) {
      return {
        decision: 'ask',
        key: upper,
        category: 'composio',
        title: 'Composio: run actions in your connected apps',
        asks: [],
        taintEscalated: taintLevel >= TAINT_EXTERNAL_UNTRUSTED,
        draft: null,
      };
    }
  }

  const asks: string[] = [];
  let taintEscalated = false;
  for (const slug of slugs) {
    const isLookup = LOOKUP_META_TOOLS.has(slug);
    const resolved = resolveRuleForSlug(rows, slug, botId, taintLevel, !isLookup);
    if (resolved.mode === 'block') {
      return {
        decision: 'block',
        key: slug,
        category: 'composio',
        title: humanizeSlugLocal(slug),
        asks: [],
        taintEscalated: false,
      };
    }
    if (resolved.taintEscalated) taintEscalated = true;
    if (resolved.mode !== 'allow') asks.push(slug);
  }

  const toolkitOf = (s: string) => s.split('_')[0].toLowerCase();
  const apps = [...new Set((asks.length ? asks : slugs).filter((s) => !s.startsWith('COMPOSIO_')).map(toolkitOf))];
  const toolkit = apps.length === 1 ? apps[0] : undefined;

  if (!asks.length) {
    return { decision: 'allow', key: slugs[0], category: 'composio', toolkit, title: humanizeSlugLocal(slugs[0]), asks: [], taintEscalated: false };
  }

  const draft = upper !== MULTI_EXECUTE && asks.length === 1 ? inspectDraftCard(asks[0], opts.args) : null;
  const title =
    asks.length > 1
      ? `Apps: run ${asks.length} actions`
      : SANDBOX_META_TOOLS.has(asks[0])
        ? 'Composio: run code that can use your connected apps'
        : humanizeSlugLocal(asks[0]);

  return {
    decision: 'ask',
    key: asks[0],
    category: draft ? 'draft' : 'composio',
    toolkit,
    title,
    asks,
    taintEscalated,
    reason: taintEscalated ? 'Escalated to approval because this run read untrusted external data.' : undefined,
    draft,
  };
}

// ---------- safe single-action editable DraftCard validation ----------

interface DraftSpec {
  channel: 'email' | 'slack' | 'message';
  toKeys: string[];
  subjectKeys: string[];
  bodyKeys: string[];
  allowedDisplayedKeys: Set<string>;
}

export const DRAFT_ALLOWLIST: ReadonlyMap<string, DraftSpec> = new Map([
  [
    'GMAIL_SEND_EMAIL',
    {
      channel: 'email',
      toKeys: ['recipient_email', 'to'],
      subjectKeys: ['subject'],
      bodyKeys: ['body', 'text'],
      allowedDisplayedKeys: new Set(['recipient_email', 'to', 'subject', 'body', 'text', 'is_html']),
    },
  ],
  [
    'SLACK_SEND_MESSAGE',
    {
      channel: 'slack',
      toKeys: ['channel', 'channel_id'],
      subjectKeys: [],
      bodyKeys: ['text', 'markdown_text', 'message'],
      allowedDisplayedKeys: new Set(['channel', 'channel_id', 'text', 'markdown_text', 'message']),
    },
  ],
  [
    'SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL',
    {
      channel: 'slack',
      toKeys: ['channel', 'channel_id'],
      subjectKeys: [],
      bodyKeys: ['text', 'markdown_text', 'message'],
      allowedDisplayedKeys: new Set(['channel', 'channel_id', 'text', 'markdown_text', 'message']),
    },
  ],
  [
    'GITHUB_CREATE_ISSUE_COMMENT',
    {
      channel: 'message',
      toKeys: ['repo', 'issue_number'],
      subjectKeys: ['owner'],
      bodyKeys: ['body', 'comment'],
      allowedDisplayedKeys: new Set(['owner', 'repo', 'issue_number', 'body', 'comment']),
    },
  ],
  [
    'CRM_DRAFT_CLIENT_UPDATE',
    {
      channel: 'message',
      toKeys: ['to'],
      subjectKeys: ['subject'],
      bodyKeys: ['body'],
      allowedDisplayedKeys: new Set(['to', 'subject', 'body', 'matter_id', 'contact_id', 'lead_id']),
    },
  ],
  [
    'CRM_PREPARE_LEGAL_LETTER',
    {
      channel: 'message',
      toKeys: ['to'],
      subjectKeys: ['subject'],
      bodyKeys: ['body'],
      allowedDisplayedKeys: new Set([
        'to',
        'subject',
        'body',
        'letter_type',
        'retainer_structure',
        'lead_id',
        'matter_id',
        'contact_id',
        'hourly_rate_cad',
        'retainer_target_cad',
        'evergreen_floor_cad',
      ]),
    },
  ],
]);

export interface DraftInspection {
  tool: string;
  channel: 'email' | 'slack' | 'message';
  to: string;
  subject?: string;
  text: string;
  hiddenFields: Record<string, unknown>;
  hasHiddenFields: boolean;
}

function firstString(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (typeof v === 'number') return String(v);
  }
  return '';
}

/**
 * Inspect whether a single outbound action qualifies for an editable DraftCard.
 * Strictly rejects COMPOSIO_MULTI_EXECUTE_TOOL batches and flags ANY extra fields outside
 * displayed fields (e.g., `bcc`, `cc`, `attachments`, `thread_ts`) so nothing is hidden.
 */
export function inspectDraftCard(toolSlug: string, args: unknown): DraftInspection | null {
  const upper = toolSlug.trim().toUpperCase();
  if (upper === MULTI_EXECUTE) return null;
  const spec = DRAFT_ALLOWLIST.get(upper);
  if (!spec || !args || typeof args !== 'object' || Array.isArray(args)) return null;
  const rec = args as Record<string, unknown>;

  const hiddenFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (v === undefined || v === null || v === '') continue;
    if (!spec.allowedDisplayedKeys.has(k)) hiddenFields[k] = v;
  }

  const to =
    upper === 'GITHUB_CREATE_ISSUE_COMMENT'
      ? `${firstString(rec, ['owner'])}/${firstString(rec, ['repo'])}#${firstString(rec, ['issue_number'])}`.replace(/^\/#?$/, '')
      : firstString(rec, spec.toKeys);
  const subject = spec.subjectKeys.length ? firstString(rec, spec.subjectKeys) || undefined : undefined;
  const text = firstString(rec, spec.bodyKeys);

  return {
    tool: upper,
    channel: spec.channel,
    to: to || '(unspecified)',
    subject,
    text,
    hiddenFields,
    hasHiddenFields: Object.keys(hiddenFields).length > 0,
  };
}

const HIDDEN_RECIPIENT_KEYS = new Set([
  'cc',
  'bcc',
  'ccemails',
  'bccemails',
  'extrarecipients',
  'additionalrecipients',
  'recipients',
  'replyto',
  'forwardto',
  'redirectto',
]);

const NESTED_RECIPIENT_KEYS = new Set([
  ...HIDDEN_RECIPIENT_KEYS,
  'to',
  'recipient',
  'recipientemail',
  'recipientemails',
]);

function normalizeFieldKey(key: string): string {
  return key.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function hasNonEmptyValue(v: unknown): boolean {
  if (v === undefined || v === null || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function findNestedHiddenRecipientKeys(val: unknown, depth = 0, seen = new Set<object>()): string[] {
  if (!val || typeof val !== 'object') return [];
  if (seen.has(val as object)) return [];
  seen.add(val as object);

  const hits: string[] = [];
  if (Array.isArray(val)) {
    for (const item of val) {
      hits.push(...findNestedHiddenRecipientKeys(item, depth + 1, seen));
    }
    return hits;
  }

  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    const norm = normalizeFieldKey(k);
    const checkSet = depth === 0 ? HIDDEN_RECIPIENT_KEYS : NESTED_RECIPIENT_KEYS;
    if (checkSet.has(norm) && hasNonEmptyValue(v)) {
      hits.push(k);
    }
    if (v && typeof v === 'object') {
      hits.push(...findNestedHiddenRecipientKeys(v, depth + 1, seen));
    }
  }
  return hits;
}

function stripNestedHiddenRecipients(val: unknown, seen = new Set<object>()): { value: unknown; stripped: boolean } {
  if (!val || typeof val !== 'object') return { value: val, stripped: false };
  if (seen.has(val as object)) return { value: val, stripped: false };
  seen.add(val as object);

  if (Array.isArray(val)) {
    let stripped = false;
    const nextArr = val.map((item) => {
      const r = stripNestedHiddenRecipients(item, seen);
      if (r.stripped) stripped = true;
      return r.value;
    });
    return { value: nextArr, stripped };
  }

  let stripped = false;
  const nextObj: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (NESTED_RECIPIENT_KEYS.has(normalizeFieldKey(k))) {
      stripped = true;
      continue;
    }
    const r = stripNestedHiddenRecipients(v, seen);
    if (r.stripped) stripped = true;
    nextObj[k] = r.value;
  }
  return { value: nextObj, stripped };
}

/**
 * Re-validate user edits made inside a DraftCard before executing the underlying tool.
 * Rejects non-allowlisted tools, batch calls, nested/top-level hidden recipients, or conflicting
 * case-variant editable keys unless explicitly cleared/overridden.
 */
export function validateEditedDraftArgs(
  toolSlug: string,
  originalArgs: unknown,
  edited: { to?: string; subject?: string; text?: string; stripHiddenFields?: boolean } = {},
): { ok: true; args: Record<string, unknown>; wasEdited: boolean } | { ok: false; error: string } {
  const upper = toolSlug.trim().toUpperCase();
  if (upper === MULTI_EXECUTE) return { ok: false, error: 'DraftCard editing is forbidden on multi-action batches.' };
  const spec = DRAFT_ALLOWLIST.get(upper);
  if (!spec) return { ok: false, error: `Tool "${upper}" is not allowlisted for DraftCard editing.` };
  if (!originalArgs || typeof originalArgs !== 'object' || Array.isArray(originalArgs)) {
    return { ok: false, error: 'Original arguments must be a JSON object.' };
  }

  const orig = originalArgs as Record<string, unknown>;
  const next: Record<string, unknown> = { ...orig };
  let wasEdited = false;

  const toAliasesLower = new Set([
    ...spec.toKeys.map((k) => k.toLowerCase()),
    ...(spec.channel === 'email' ? ['recipient'] : []),
  ]);
  const subjectAliasesLower = new Set(spec.subjectKeys.map((k) => k.toLowerCase()));
  const bodyAliasesLower = new Set(spec.bodyKeys.map((k) => k.toLowerCase()));

  if (edited.stripHiddenFields) {
    for (const k of Object.keys(next)) {
      if (!spec.allowedDisplayedKeys.has(k)) {
        delete next[k];
        wasEdited = true;
      } else if (next[k] && typeof next[k] === 'object') {
        const cleaned = stripNestedHiddenRecipients(next[k]);
        if (cleaned.stripped) {
          next[k] = cleaned.value;
          wasEdited = true;
        }
      }
    }
  } else {
    // Recursively reject top-level and nested hidden recipient fields (cc/bcc/reply_to/extra_recipients/nested to)
    const nestedHidden = findNestedHiddenRecipientKeys(next, 0);
    if (nestedHidden.length > 0) {
      return {
        ok: false,
        error: `Hidden recipient fields (${nestedHidden.slice(0, 4).join(', ')}) detected; inspect full JSON or strip hidden fields before sending.`,
      };
    }
  }

  const hadCanonicalTo = firstString(orig, spec.toKeys) !== '';
  const applyingToEdit =
    edited.to !== undefined &&
    upper !== 'GITHUB_CREATE_ISSUE_COMMENT' &&
    !(edited.to.trim() === '(unspecified)' && !hadCanonicalTo);
  const applyingSubjectEdit = edited.subject !== undefined && spec.subjectKeys.length > 0;
  const applyingBodyEdit = edited.text !== undefined;

  // Reject non-canonical case-variant editable keys or conflicting recipient values unless overwritten by explicit edit
  if (!applyingToEdit && upper !== 'GITHUB_CREATE_ISSUE_COMMENT') {
    const activeToVals = new Set<string>();
    for (const [k, v] of Object.entries(next)) {
      if (!toAliasesLower.has(k.toLowerCase()) || !hasNonEmptyValue(v)) continue;
      if (!spec.allowedDisplayedKeys.has(k)) {
        return {
          ok: false,
          error: `Non-canonical recipient field "${k}" detected; inspect full JSON or edit recipient before sending.`,
        };
      }
      activeToVals.add(String(v).trim());
    }
    if (activeToVals.size > 1) {
      return {
        ok: false,
        error: 'Conflicting recipient fields detected; inspect full JSON or edit recipient before sending.',
      };
    }
  }

  if (!applyingSubjectEdit && spec.subjectKeys.length > 0) {
    for (const [k, v] of Object.entries(next)) {
      if (subjectAliasesLower.has(k.toLowerCase()) && hasNonEmptyValue(v) && !spec.allowedDisplayedKeys.has(k)) {
        return {
          ok: false,
          error: `Non-canonical subject field "${k}" detected; inspect full JSON or strip hidden fields before sending.`,
        };
      }
    }
  }

  if (!applyingBodyEdit) {
    for (const [k, v] of Object.entries(next)) {
      if (bodyAliasesLower.has(k.toLowerCase()) && hasNonEmptyValue(v) && !spec.allowedDisplayedKeys.has(k)) {
        return {
          ok: false,
          error: `Non-canonical body field "${k}" detected; inspect full JSON or strip hidden fields before sending.`,
        };
      }
    }
  }

  if (applyingToEdit) {
    const trimmedTo = edited.to!.trim();
    const hadTo = firstString(orig, spec.toKeys) !== '';
    if (!(trimmedTo === '(unspecified)' && !hadTo)) {
      const key = spec.toKeys.find((k) => k in orig) ?? spec.toKeys[0];
      for (const k of Object.keys(next)) {
        if (k !== key && toAliasesLower.has(k.toLowerCase())) {
          delete next[k];
          wasEdited = true;
        }
      }
      if (next[key] !== trimmedTo) {
        next[key] = trimmedTo;
        wasEdited = true;
      }
    }
  }
  if (applyingSubjectEdit) {
    const key = spec.subjectKeys[0];
    for (const k of Object.keys(next)) {
      if (k !== key && subjectAliasesLower.has(k.toLowerCase())) {
        delete next[k];
        wasEdited = true;
      }
    }
    if (next[key] !== edited.subject) {
      next[key] = edited.subject;
      wasEdited = true;
    }
  }
  if (applyingBodyEdit) {
    const key = spec.bodyKeys.find((k) => k in orig) ?? spec.bodyKeys[0];
    for (const k of Object.keys(next)) {
      if (k !== key && bodyAliasesLower.has(k.toLowerCase())) {
        delete next[k];
        wasEdited = true;
      }
    }
    if (next[key] !== edited.text) {
      next[key] = edited.text;
      wasEdited = true;
    }
  }

  return { ok: true, args: next, wasEdited };
}

/** Format untruncated full JSON payload for approval inspection (never hides nested objects). */
export function formatFullArgsJson(args: unknown): string {
  try {
    return JSON.stringify(args ?? {}, null, 2);
  } catch {
    return String(args ?? '');
  }
}

// ---------- spend caps & usage accounting ----------

export const UNKNOWN_MODEL_TOKEN_CAP = 200_000;

export function dailySpendUsd(userId: string, excludeRunId?: string): number {
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);
  const row = excludeRunId
    ? (db
        .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE user_id=? AND started_at >= ? AND id<>?')
        .get(userId, startOfDay.getTime(), excludeRunId) as any)
    : (db
        .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE user_id=? AND started_at >= ?')
        .get(userId, startOfDay.getTime()) as any);
  return Number(row?.total ?? 0);
}

export function botDailySpendUsd(botId: string, excludeRunId?: string): number {
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);
  const row = excludeRunId
    ? (db
        .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE bot_id=? AND started_at >= ? AND id<>?')
        .get(botId, startOfDay.getTime(), excludeRunId) as any)
    : (db
        .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE bot_id=? AND started_at >= ?')
        .get(botId, startOfDay.getTime()) as any);
  return Number(row?.total ?? 0);
}

export function botMonthlySpendUsd(botId: string, excludeRunId?: string): number {
  const startOfMonth = new Date();
  startOfMonth.setUTCDate(1);
  startOfMonth.setUTCHours(0, 0, 0, 0);
  const row = excludeRunId
    ? (db
        .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE bot_id=? AND started_at >= ? AND id<>?')
        .get(botId, startOfMonth.getTime(), excludeRunId) as any)
    : (db
        .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs WHERE bot_id=? AND started_at >= ?')
        .get(botId, startOfMonth.getTime()) as any);
  return Number(row?.total ?? 0);
}

export function checkSpendBudget(opts: {
  userId: string;
  botId?: string;
  runId?: string;
  step: number;
  runCostUsd: number;
  runTokens: number;
  costEstimated?: boolean;
}): { allowed: boolean; reason?: string } {
  const limits = getUsageLimits(opts.userId);
  if (opts.step >= limits.maxStepsPerRun) {
    return { allowed: false, reason: `Step limit reached (${limits.maxStepsPerRun} steps per run).` };
  }
  if (opts.runCostUsd >= limits.maxUsdPerRun) {
    return { allowed: false, reason: `Per-run spend cap reached ($${opts.runCostUsd.toFixed(2)} / $${limits.maxUsdPerRun.toFixed(2)}).` };
  }
  if (opts.botId) {
    const bot = db
      .prepare('SELECT name, max_daily_spend_usd, max_monthly_spend_usd FROM bots WHERE id=?')
      .get(opts.botId) as { name?: string; max_daily_spend_usd?: number | null; max_monthly_spend_usd?: number | null } | undefined;
    if (typeof bot?.max_daily_spend_usd === 'number' && bot.max_daily_spend_usd > 0) {
      const botToday = botDailySpendUsd(opts.botId, opts.runId) + opts.runCostUsd;
      if (botToday >= bot.max_daily_spend_usd) {
        return {
          allowed: false,
          reason: `Bot daily spend cap reached for ${bot.name || opts.botId} ($${botToday.toFixed(2)} / $${bot.max_daily_spend_usd.toFixed(2)}).`,
        };
      }
    }
    if (typeof bot?.max_monthly_spend_usd === 'number' && bot.max_monthly_spend_usd > 0) {
      const botMonth = botMonthlySpendUsd(opts.botId, opts.runId) + opts.runCostUsd;
      if (botMonth >= bot.max_monthly_spend_usd) {
        return {
          allowed: false,
          reason: `Bot monthly spend cap reached for ${bot.name || opts.botId} ($${botMonth.toFixed(2)} / $${bot.max_monthly_spend_usd.toFixed(2)}).`,
        };
      }
    }
  }
  const today = dailySpendUsd(opts.userId, opts.runId) + opts.runCostUsd;
  if (today >= limits.maxUsdPerDay) {
    return { allowed: false, reason: `Daily spend cap reached ($${today.toFixed(2)} / $${limits.maxUsdPerDay.toFixed(2)}).` };
  }
  if (opts.costEstimated && opts.runTokens >= UNKNOWN_MODEL_TOKEN_CAP) {
    return { allowed: false, reason: `Conservative token cap reached for unlisted pricing model (${opts.runTokens.toLocaleString()} / ${UNKNOWN_MODEL_TOKEN_CAP.toLocaleString()} tokens).` };
  }
  return { allowed: true };
}

// ---------- event-trigger cooldown & self-echo circuit breaker ----------

const ROUTINE_COOLDOWN_MS = 60_000;
const ROUTINE_MAX_PER_HOUR = 10;
const routineTriggerHistory = new Map<string, number[]>();

export function allowEventRoutineTrigger(routineId: string, nowMs = Date.now()): { allowed: boolean; reason?: string } {
  const cutoff = nowMs - 3600_000;
  const recent = (routineTriggerHistory.get(routineId) ?? []).filter((t) => t > cutoff);
  const last = recent[recent.length - 1];
  if (last && nowMs - last < ROUTINE_COOLDOWN_MS) {
    return { allowed: false, reason: `Cooldown active (${Math.ceil((ROUTINE_COOLDOWN_MS - (nowMs - last)) / 1000)}s remaining)` };
  }
  if (recent.length >= ROUTINE_MAX_PER_HOUR) {
    return { allowed: false, reason: `Hourly trigger cap reached (${ROUTINE_MAX_PER_HOUR}/hr)` };
  }
  recent.push(nowMs);
  routineTriggerHistory.set(routineId, recent);
  return { allowed: true };
}

const SELF_ECHO_TTL_MS = 5 * 60_000;
const outboundSignatures = new Map<string, number>();

function normalizeForHash(text: string): string {
  return text.trim().replace(/\s+/g, ' ').slice(0, 500).toLowerCase();
}

export function hashOutboundText(botId: string, text: string): string {
  return crypto.createHash('sha256').update(`${botId}:${normalizeForHash(text)}`).digest('hex');
}

export function recordOutboundSignature(botId: string, text: string, nowMs = Date.now()) {
  if (!text || text.trim().length < 8) return;
  outboundSignatures.set(hashOutboundText(botId, text), nowMs + SELF_ECHO_TTL_MS);
  // Prune expired entries opportunistically
  if (outboundSignatures.size > 500) {
    for (const [k, exp] of outboundSignatures) if (exp < nowMs) outboundSignatures.delete(k);
  }
}

export function isSelfEcho(botId: string, inboundText: string, nowMs = Date.now()): boolean {
  if (!inboundText || inboundText.trim().length < 8) return false;
  const key = hashOutboundText(botId, inboundText);
  const exp = outboundSignatures.get(key);
  if (!exp) return false;
  if (exp < nowMs) {
    outboundSignatures.delete(key);
    return false;
  }
  return true;
}

// ---------- Quarantined Reader (zero-tool structured extraction for untrusted triggers) ----------

export const quarantinedSummarySchema = z.object({
  sender: z.string().max(200),
  urgent: z.boolean(),
  category: z.enum(['actionable', 'fyi', 'automated', 'spam']),
  summary: z.string().max(600),
  shouldAct: z.boolean(),
});

export type QuarantinedSummary = z.infer<typeof quarantinedSummarySchema>;

export function parseQuarantinedReaderJson(raw: string): QuarantinedSummary | null {
  try {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    return quarantinedSummarySchema.parse(JSON.parse(cleaned));
  } catch {
    return null;
  }
}

// ---------- immutable audit_log writer ----------

export function recordAudit(entry: {
  userId: string;
  botId?: string | null;
  runId?: string | null;
  actor: 'user' | 'bot' | 'system' | 'policy';
  action: string;
  detail?: Record<string, unknown>;
}) {
  try {
    db.prepare(
      'INSERT INTO audit_log(id,user_id,bot_id,run_id,actor,action,detail_json,created_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(
      newId('aud'),
      entry.userId,
      entry.botId ?? null,
      entry.runId ?? null,
      entry.actor,
      entry.action,
      JSON.stringify(entry.detail ?? {}),
      now(),
    );
  } catch (e: any) {
    console.warn('[audit] write failed:', e?.message ?? e);
  }
}
