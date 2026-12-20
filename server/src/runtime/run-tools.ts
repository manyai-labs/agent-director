import { getBotRow, listRows } from '../store.js';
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
import type { RuntimeMessage, UnifiedToolSpec } from './types.js';

export const MAX_STORED_OUTPUT_BYTES = 16 * 1024;

export function clipOutput(s: string): string {
  return s.length > MAX_STORED_OUTPUT_BYTES ? `${s.slice(0, MAX_STORED_OUTPUT_BYTES)}\n…[truncated to 16KB]` : s;
}

export function buildConversationMessages(botId: string, generation: number, newTriggerText: string): RuntimeMessage[] {
  const recent = listRows(botId, { generation, limit: 40 }).rows;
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

export async function buildUnifiedTools(userId: string, botId?: string): Promise<UnifiedToolSpec[]> {
  const bot = botId ? getBotRow(botId) : null;
  const allowSandbox = Boolean(activeComputeProvider()) && (!bot || (bot.compute_tier || 'headless') !== 'headless');
  const own: UnifiedToolSpec[] = TOOLS
    .filter((t) => allowSandbox || !SANDBOX_TOOLS.has(t.name))
    .map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

  const allowedToolkits = parseAllowedToolkits(bot);
  const apps: UnifiedToolSpec[] = hasComposio()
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

  const externalMcp: UnifiedToolSpec[] = botId ? await buildExternalMcpToolsForBot(userId, botId).catch(() => []) : [];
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
): Promise<{ output: string; summary?: string; endTurn?: boolean; ok: boolean }> {
  const own = toolMap.get(toolName) ?? toolMap.get(toolName.toLowerCase());
  if (own) {
    const r = await own.impl(args ?? {}, ctx);
    return { output: r.output, summary: r.summary, endTurn: r.endTurn, ok: true };
  }
  if (toolName.toLowerCase().startsWith(EXTERNAL_MCP_PREFIX)) {
    const r = await runExternalMcpTool(ctx.userId, ctx.botId, toolName, args ?? {});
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
