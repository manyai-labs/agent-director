import { db } from '../db.js';
import { isLoopbackUrl } from '../env.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';
import { appendRow, getBotRow, listRows } from '../store.js';
import { batchActions, composioTools, hasComposio, MULTI_EXECUTE } from '../composio.js';
import {
  DRAFT_ALLOWLIST,
  formatFullArgsJson,
  inspectDraftCard,
  recordOutboundSignature,
} from '../policy/broker.js';
import { humanizeSlug, runComposioTool, SANDBOX_TOOLS, toolMap, TOOLS, type ToolCtx } from '../agent/tools.js';
import { activeComputeProvider } from '../compute/index.js';
import { buildExternalMcpToolsForBot, EXTERNAL_MCP_PREFIX, runExternalMcpTool } from '../mcp/client.js';
import { memoryProviderFor } from '../memory/ali-memory.js';
import {
  assertPrivacyTierToolAllowed,
  assertSkillOrPrecedentSafeForMatter,
  getMatterById,
  listMatterFilesSafe,
  lookupRunMatterId,
  readMatterFileSafe,
  recordLegalAudit,
  saveMatterDraftFileSafe,
} from '../legal/matters.js';
import { createStructuredDelegation, listDelegations } from './delegations.js';
import type { RuntimeMessage, UnifiedToolSpec } from './types.js';

export const MAX_STORED_OUTPUT_BYTES = 16 * 1024;

export function clipOutput(s: string): string {
  return s.length > MAX_STORED_OUTPUT_BYTES ? `${s.slice(0, MAX_STORED_OUTPUT_BYTES)}\n…[truncated to 16KB]` : s;
}

export function buildConversationMessages(
  botId: string,
  generation: number,
  newTriggerText: string,
  matterId?: string | null,
): RuntimeMessage[] {
  const recent = listRows(botId, { generation, limit: 40, matterId: matterId ?? null }).rows;
  const msgs: RuntimeMessage[] = [];
  for (const r of recent) {
    if (r.body.type === 'message' && !r.body.streaming && r.body.text.trim()) {
      msgs.push({ role: r.body.role, content: r.body.text });
    }
  }
  // Avoid duplicating the exact user message that routes.ts already appended right before enqueue()
  const last = msgs[msgs.length - 1];
  if (!last || last.role !== 'user' || last.content.trim() !== newTriggerText.trim()) {
    msgs.push({ role: 'user', content: newTriggerText });
  }
  return msgs;
}

export function describeApprovalSummary(args: unknown, asks: string[]): string {
  if (!args || typeof args !== 'object') return '';
  const batch = batchActions(args).actions;
  if (!batch.length) {
    return Object.entries(args as Record<string, unknown>)
      .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join('\n');
  }
  const shown = asks.length ? batch.filter((a) => asks.includes(a.slug)) : batch;
  return shown
    .map((a) => {
      const heading = shown.length > 1 ? `${humanizeSlug(a.slug)}\n` : '';
      return `${heading}${formatFullArgsJson(a.args)}`;
    })
    .join('\n\n');
}

export function parseAllowedToolkits(bot: any): Set<string> | null {
  if (!bot?.allowed_toolkits_json) return null;
  try {
    const arr = JSON.parse(bot.allowed_toolkits_json);
    if (!Array.isArray(arr)) return null;
    return new Set(arr.map((s) => String(s).trim().toLowerCase()).filter(Boolean));
  } catch {
    return null;
  }
}

function isExternalMcpToolLocal(userId: string, toolName: string): boolean {
  const lower = toolName.toLowerCase();
  if (!lower.startsWith(EXTERNAL_MCP_PREFIX)) return false;
  const rest = lower.slice(EXTERNAL_MCP_PREFIX.length);
  const sep = rest.indexOf('__');
  if (sep <= 0) return false;
  const slug = rest.slice(0, sep);
  try {
    const row = db
      .prepare('SELECT transport, url FROM mcp_servers WHERE user_id=? AND lower(slug)=lower(?) LIMIT 1')
      .get(userId, slug) as { transport?: string | null; url?: string | null } | undefined;
    if (!row) return false;
    if (row.transport === 'stdio') return true;
    return Boolean(row.url && isLoopbackUrl(row.url));
  } catch {
    return false;
  }
}

export async function buildUnifiedTools(
  userId: string,
  botId?: string,
  opts?: { matterId?: string | null },
): Promise<UnifiedToolSpec[]> {
  const bot = botId ? getBotRow(botId) : null;
  const matter = opts?.matterId ? getMatterById(opts.matterId) : null;
  const allowSandbox = Boolean(activeComputeProvider()) && (!bot || (bot.compute_tier || 'headless') !== 'headless');
  const own: UnifiedToolSpec[] = TOOLS
    .filter((t) => allowSandbox || !SANDBOX_TOOLS.has(t.name))
    .filter((t) => assertPrivacyTierToolAllowed(matter, t.name, { isOwnTool: true }).allowed)
    .map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

  const allowedToolkits = parseAllowedToolkits(bot);
  const allowComposioApps = hasComposio() && matter?.privacyTier !== 'strict_local';
  const apps: UnifiedToolSpec[] = allowComposioApps
    ? (await composioTools(userId))
        .filter((t: any) => {
          if (typeof t?.name !== 'string' || toolMap.has(t.name)) return false;
          if (!allowedToolkits) return true;
          const upper = t.name.toUpperCase();
          if (upper.startsWith('COMPOSIO_')) return allowedToolkits.size > 0;
          const tk = upper.split('_')[0].toLowerCase();
          return allowedToolkits.has(tk);
        })
        .map((t: any) => ({
          name: String(t.name),
          description: String(t.description ?? ''),
          parameters: (t.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>,
        }))
    : [];

  const rawExternalMcp: UnifiedToolSpec[] = botId ? await buildExternalMcpToolsForBot(userId, botId).catch(() => []) : [];
  const externalMcp =
    matter?.privacyTier === 'strict_local'
      ? rawExternalMcp.filter((t) => isExternalMcpToolLocal(userId, t.name))
      : rawExternalMcp;
  return [...own, ...apps, ...externalMcp];
}

const OUTBOUND_TEXT_KEYS = ['text', 'body', 'message', 'markdown_text', 'comment', 'content', 'html_body', 'plain_body', 'snippet'] as const;
const OUTBOUND_NESTED_KEYS = ['payload', 'message', 'email', 'comment', 'data', 'input', 'params', 'arguments', 'request'] as const;

function collectOutboundTexts(value: unknown, depth = 0, seen = new WeakSet<object>()): string[] {
  if (!value || typeof value !== 'object' || depth > 8) return [];
  if (seen.has(value)) return [];
  seen.add(value);
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectOutboundTexts(item, depth + 1, seen));
  }
  const rec = value as Record<string, unknown>;
  const texts: string[] = [];
  for (const key of OUTBOUND_TEXT_KEYS) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length >= 8) {
      texts.push(val);
    }
  }
  for (const key of OUTBOUND_NESTED_KEYS) {
    const nested = rec[key];
    if (nested && typeof nested === 'object') {
      texts.push(...collectOutboundTexts(nested, depth + 1, seen));
    }
  }
  return texts;
}

export function recordOutboundSignaturesForTool(botId: string, toolName: string, args: unknown) {
  const upper = toolName.trim().toUpperCase();
  if (upper === MULTI_EXECUTE) {
    for (const action of batchActions(args).actions) {
      recordOutboundSignaturesForTool(botId, action.slug, action.args);
    }
    return;
  }
  const draft = inspectDraftCard(upper, args);
  if (draft?.text) recordOutboundSignature(botId, draft.text);

  if (
    DRAFT_ALLOWLIST.has(upper) ||
    /^(GMAIL|SLACK|GITHUB|DISCORD|TEAMS|LINEAR|NOTION|OUTLOOK|TELEGRAM)_/.test(upper) ||
    /(SEND|POST|REPLY|COMMENT|MESSAGE|EMAIL|CREATE_ISSUE|UPDATE_ISSUE)/.test(upper)
  ) {
    for (const txt of collectOutboundTexts(args)) {
      recordOutboundSignature(botId, txt);
    }
  }
}

export async function runConcreteTool(
  ctx: ToolCtx,
  toolName: string,
  args: any,
  opts?: { matterId?: string | null },
): Promise<{ output: string; summary?: string; endTurn?: boolean; ok: boolean }> {
  const effectiveMatterId = opts?.matterId?.trim() || lookupRunMatterId(ctx.runId) || null;
  const matter = effectiveMatterId ? getMatterById(effectiveMatterId) : null;

  const own = toolMap.get(toolName) ?? toolMap.get(toolName.toLowerCase());
  const isExtMcp = toolName.toLowerCase().startsWith(EXTERNAL_MCP_PREFIX);
  if (matter) {
    const isLocalMcp = isExtMcp ? isExternalMcpToolLocal(ctx.userId, toolName) : undefined;
    const tierCheck = assertPrivacyTierToolAllowed(matter, toolName, {
      isOwnTool: Boolean(own),
      isExternalMcp: isExtMcp,
      isLocalMcp,
    });
    if (!tierCheck.allowed) {
      recordLegalAudit({
        userId: ctx.userId,
        botId: ctx.botId,
        runId: ctx.runId ?? null,
        matterId: matter.id,
        actor: 'policy',
        action: 'legal:privacy_tier_tool_blocked',
        detail: { toolName, privacyTier: matter.privacyTier, reason: tierCheck.reason },
      });
      return {
        output: tierCheck.reason || `Tool "${toolName}" is blocked by privacy tier (${matter.privacyTier}).`,
        summary: 'blocked by privacy tier',
        ok: false,
      };
    }
  }

  // Matter Ethical Wall interception for workspace files, memory, delegations & skill/precedent exports
  if (effectiveMatterId && own) {
    const lowerName = own.name.toLowerCase();
    if (lowerName === 'list_files') {
      const res = await listMatterFilesSafe(effectiveMatterId, typeof args?.path === 'string' ? args.path : undefined);
      return { output: JSON.stringify({ ok: true, matterId: effectiveMatterId, ...res }), summary: `Listed ${res.files.length} matter item(s)`, ok: true };
    }
    if (lowerName === 'read_file') {
      const maxBytes = Math.min(200_000, Math.max(1024, Number(args?.max_bytes) || 64_000));
      const res = await readMatterFileSafe(effectiveMatterId, String(args?.path ?? ''), maxBytes);
      return { output: JSON.stringify({ ok: true, matterId: effectiveMatterId, ...res }), summary: `Read ${res.path}`, ok: true };
    }
    if (lowerName === 'save_file') {
      const saved = await saveMatterDraftFileSafe(effectiveMatterId, String(args?.filename ?? 'draft.md'), String(args?.content ?? ''));
      return { output: JSON.stringify({ ok: true, matterId: effectiveMatterId, filename: saved.filename, path: saved.path }), summary: `Saved ${saved.filename}`, ok: true };
    }
    if (lowerName === 'memory_search') {
      const user = db.prepare('SELECT id, email FROM users WHERE id=?').get(ctx.userId) as any;
      const provider = memoryProviderFor(user);
      const hits = await provider.recall(ctx.botId, String(args?.query ?? ''), Math.min(10, Math.max(1, Number(args?.limit) || 5)), effectiveMatterId);
      return { output: JSON.stringify({ provider: provider.id, matterId: effectiveMatterId, hits }), summary: `Found ${hits.length} matter memory hit(s)`, ok: true };
    }
    if (lowerName === 'memory_propose_save') {
      const text = String(args?.text ?? '').trim().slice(0, 2000);
      if (!text) return { output: 'Memory text cannot be empty.', ok: true };
      appendRow(ctx.botId, 'card', { type: 'card', card: 'memory', botId: ctx.botId, text, status: 'pending' } as any, { matterId: effectiveMatterId });
      hub.emit(ctx.userId, { type: 'tasks', botId: ctx.botId });
      return { output: 'Proposed matter-scoped memory card shown to the user for ratification.', summary: 'Proposed memory', ok: true };
    }
    if (lowerName === 'delegate_task') {
      const enqueueFn =
        ctx.enqueueDelegation ??
        ((toId: string, trig: any) => {
          ctx.enqueueBotMessage(ctx.botId, toId, String(trig?.text ?? ''), trig?.depth ?? ctx.depth + 1);
        });
      const res = await createStructuredDelegation({
        userId: ctx.userId,
        parentBotId: ctx.botId,
        parentRunId: ctx.runId ?? null,
        batchId: ctx.delegationBatchId ?? newId('delb'),
        toBotName: String(args?.to_bot ?? ''),
        objective: String(args?.objective ?? ''),
        expectedOutputSchema: typeof args?.expected_output_schema === 'string' ? args.expected_output_schema : undefined,
        attachFiles: Array.isArray(args?.attach_files) ? args.attach_files.map(String) : undefined,
        timeoutSec: typeof args?.timeout_sec === 'number' ? args.timeout_sec : undefined,
        depth: ctx.depth,
        sourceTaint: ctx.taintLevel ?? 2,
        matterId: effectiveMatterId,
        targetMatterId: typeof args?.matter_id === 'string' ? args.matter_id : undefined,
        enqueue: enqueueFn,
      });
      return {
        output: JSON.stringify(res),
        summary: res.ok ? `Delegated to ${res.targetBotName}` : 'Delegation blocked/failed',
        ok: res.ok,
      };
    }
    if (lowerName === 'list_delegations') {
      const items = listDelegations(ctx.userId, {
        botId: ctx.botId,
        limit: typeof args?.limit === 'number' ? args.limit : 20,
        matterId: effectiveMatterId,
      });
      return { output: JSON.stringify({ ok: true, matterId: effectiveMatterId, delegations: items }), summary: `${items.length} delegations`, ok: true };
    }
    if (lowerName === 'create_skill' || lowerName === 'update_skill') {
      const guard = assertSkillOrPrecedentSafeForMatter(effectiveMatterId, Boolean(args?.is_firm_precedent));
      if (!guard.allowed) {
        recordLegalAudit({
          userId: ctx.userId,
          botId: ctx.botId,
          runId: ctx.runId ?? null,
          matterId: effectiveMatterId,
          actor: 'policy',
          action: 'legal:deemed_undertaking_skill_blocked',
          detail: { toolName: own.name, reason: guard.reason },
        });
        return { output: guard.reason || 'Blocked by Deemed Undertaking / Crown Disclosure guard.', summary: 'blocked by disclosure rule', ok: false };
      }
    }
  }

  if (own) {
    const r = await own.impl(args ?? {}, { ...ctx, matterId: effectiveMatterId });
    return { output: r.output, summary: r.summary, endTurn: r.endTurn, ok: true };
  }
  if (isExtMcp) {
    const r = await runExternalMcpTool(ctx.userId, ctx.botId, toolName, args ?? {}, {
      matterId: effectiveMatterId,
      runId: ctx.runId ?? null,
    });
    return { output: r.output, summary: r.summary, ok: r.ok };
  }
  const upper = toolName.toUpperCase();
  // Enforce per-bot allowedToolkits scope at execution time too (defense in depth!)
  const bot = getBotRow(ctx.botId);
  const allowedToolkits = parseAllowedToolkits(bot);
  if (allowedToolkits && !upper.startsWith('COMPOSIO_')) {
    const tk = upper.split('_')[0].toLowerCase();
    if (!allowedToolkits.has(tk)) {
      return { output: `Toolkit "${tk}" is not enabled in this bot's allowed toolkits.`, summary: 'blocked by scope', ok: false };
    }
  }
  // Record outbound text signatures (including COMPOSIO_MULTI_EXECUTE_TOOL batches & nested Gmail/Slack/GitHub payloads)
  recordOutboundSignaturesForTool(ctx.botId, upper, args);

  const r = await runComposioTool(ctx, upper, args ?? {});
  return { output: r.output, summary: r.summary, ok: r.summary !== 'failed' };
}
