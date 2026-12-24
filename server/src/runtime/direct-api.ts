import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { jsonSchema, stepCountIs, streamText, tool, type ModelMessage } from 'ai';
import { ssrfSafeFetch } from '../lib/vault.js';
import { shouldDisableAnthropicPromptCache } from '../legal/matters.js';
import { discoverModels, lookupModelMeta } from '../providers/registry.js';

export { shouldDisableAnthropicPromptCache };
import type {
  AgentRuntime,
  ModelOption,
  ResolvedModelRoute,
  RuntimeEvent,
  RuntimeMessage,
  RuntimeRunRequest,
  UnifiedToolSpec,
} from './types.js';

/**
 * Native in-process TypeScript AgentRuntime powered by Vercel AI SDK (`ai` + `@ai-sdk/anthropic` +
 * `@ai-sdk/openai-compatible`).
 *
 * Guarantees:
 * - Zero extra OS processes per bot.
 * - Strict prompt-cache hygiene: only `systemPrefix` is placed in the system message (with Anthropic
 *   ephemeral cache control); `dynamicContext` sits strictly at the turn level on step 0.
 * - Exact `call_id` tool binding via explicit step dispatch (zero name-matching race).
 * - Parallel tool batches: executes auto-allowed calls immediately, pauses only gated calls without
 *   re-executing completed ones on resume.
 * - Real context-window compaction at 75% capacity.
 * - DNS-pinned SSRF guard on custom provider endpoints + Venice `venice_parameters` + MiniMax OAuth Bearer header.
 */

export type LanguageModelFactory = (route: ResolvedModelRoute) => any;

function makeCustomFetch(route: ResolvedModelRoute): typeof fetch {
  const baseFetch: typeof fetch = (input, init) => ssrfSafeFetch(input, init);

  return async (input, init) => {
    const headers = new Headers(init?.headers);
    if (route.wireProtocol === 'anthropic' && route.bearerToken) {
      headers.delete('x-api-key');
      headers.set('authorization', `Bearer ${route.bearerToken}`);
    }
    let body = init?.body;
    if (route.extraBody && typeof body === 'string') {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = JSON.stringify({ ...parsed, ...route.extraBody });
        }
      } catch { /* leave body intact */ }
    }
    return baseFetch(input, { ...init, headers, body });
  };
}

export function defaultModelFactory(route: ResolvedModelRoute): any {
  const customFetch = makeCustomFetch(route);
  if (route.wireProtocol === 'anthropic') {
    const provider = createAnthropic({
      baseURL: route.baseUrl || 'https://api.anthropic.com/v1',
      apiKey: route.apiKey || (route.bearerToken ? 'oauth-bearer-placeholder' : ''),
      fetch: customFetch,
    });
    return provider(route.modelId);
  }
  const provider = createOpenAICompatible({
    name: route.providerId,
    baseURL: route.baseUrl || 'https://api.openai.com/v1',
    apiKey: route.apiKey || route.bearerToken || 'local-no-key',
    fetch: customFetch,
  });
  return provider.chatModel(route.modelId);
}

function estimateTokens(messages: RuntimeMessage[], systemPrefix: string): number {
  let chars = systemPrefix.length;
  for (const m of messages) {
    chars += m.content.length + (m.toolCalls ? JSON.stringify(m.toolCalls).length : 0);
  }
  return Math.ceil(chars / 4);
}

function isSafeCompactBoundary(messages: RuntimeMessage[], idx: number): boolean {
  if (idx <= 0 || idx >= messages.length) return false;
  if (messages[idx].role === 'tool') return false;
  const headCallIds = new Set<string>();
  for (let i = 0; i < idx; i++) {
    const m = messages[i];
    if (m.role === 'assistant' && m.toolCalls?.length) {
      for (const tc of m.toolCalls) {
        if (tc.callId) headCallIds.add(tc.callId);
      }
    }
  }
  for (let i = idx; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'tool' && m.toolCallId && headCallIds.has(m.toolCallId)) {
      return false;
    }
  }
  return true;
}

export function compactHistory(messages: RuntimeMessage[], maxKeep = 8): RuntimeMessage[] {
  if (messages.length <= maxKeep + 2) return messages;
  const targetIdx = Math.max(1, messages.length - maxKeep);

  let splitIdx = -1;
  for (let i = targetIdx; i >= 1; i--) {
    if (isSafeCompactBoundary(messages, i)) {
      splitIdx = i;
      break;
    }
  }
  if (splitIdx === -1) {
    for (let i = targetIdx + 1; i < messages.length; i++) {
      if (isSafeCompactBoundary(messages, i)) {
        splitIdx = i;
        break;
      }
    }
  }
  if (splitIdx <= 0) return messages;

  const head = messages.slice(0, splitIdx);
  const tail = messages.slice(splitIdx);
  const summaryLines = head
    .filter((m) => m.content.trim())
    .slice(-16)
    .map((m) => `- [${m.role}${m.toolName ? `:${m.toolName}` : ''}] ${m.content.replace(/\s+/g, ' ').slice(0, 220)}`);
  const summaryMsg: RuntimeMessage = {
    role: 'user',
    content: `[Earlier conversation compacted to preserve context window]\n${summaryLines.join('\n')}`,
  };
  return [summaryMsg, ...tail];
}

function toCoreMessages(messages: RuntimeMessage[], dynamicContext: string): ModelMessage[] {
  const out: ModelMessage[] = [];
  if (dynamicContext.trim()) {
    out.push({ role: 'user', content: dynamicContext.trim() });
  }
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content });
    } else if (m.role === 'assistant') {
      if (m.toolCalls && m.toolCalls.length > 0) {
        const parts: any[] = [];
        if (m.content.trim()) parts.push({ type: 'text', text: m.content });
        for (const tc of m.toolCalls) {
          parts.push({ type: 'tool-call', toolCallId: tc.callId, toolName: tc.name, input: tc.args ?? {} });
        }
        out.push({ role: 'assistant', content: parts });
      } else {
        out.push({ role: 'assistant', content: m.content });
      }
    } else if (m.role === 'tool') {
      out.push({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: m.toolCallId || 'unknown',
            toolName: m.toolName || 'tool',
            output: { type: 'text', value: m.content },
          },
        ],
      });
    }
  }
  return out;
}

function buildSdkTools(specs: UnifiedToolSpec[]): Record<string, any> {
  const map: Record<string, any> = {};
  for (const spec of specs) {
    const schema = spec.parameters && typeof spec.parameters === 'object'
      ? { type: 'object', properties: {}, ...spec.parameters }
      : { type: 'object', properties: {} };
    // Omit `execute` so streamText emits toolCalls cleanly and RunEngine dispatches them with PolicyBroker + durability.
    map[spec.name] = tool({
      description: spec.description || spec.name,
      inputSchema: jsonSchema(schema as any),
    });
  }
  return map;
}

function isQuotaError(err: any): boolean {
  const status = Number(err?.statusCode ?? err?.status ?? err?.cause?.statusCode ?? 0);
  if (status === 429) return true;
  const msg = String(err?.message ?? err ?? '');
  return /\b429\b|rate.?limit|quota|credit|insufficient_quota|overloaded/i.test(msg);
}

function computeCostUsd(
  providerId: string,
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens = 0,
): { costUsd: number; estimated: boolean } {
  const meta = lookupModelMeta(providerId, modelId);
  if (meta.pricingInputPerM === undefined || meta.pricingOutputPerM === undefined) {
    // Unknown pricing: conservative rough estimate and mark `estimated: true` so token cap enforces safety.
    return { costUsd: ((inputTokens * 1.5 + cacheWriteTokens * 1.875 + outputTokens * 6) / 1_000_000), estimated: true };
  }
  const billableInput = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
  const cost =
    (billableInput * meta.pricingInputPerM +
      cacheReadTokens * (meta.pricingInputPerM * 0.1) +
      cacheWriteTokens * (meta.pricingInputPerM * 1.25) +
      outputTokens * meta.pricingOutputPerM) /
    1_000_000;
  return { costUsd: Math.round(cost * 1_000_000) / 1_000_000, estimated: false };
}

export class DirectApiRuntime implements AgentRuntime {
  readonly id = 'direct-api' as const;
  private readonly modelFactory: LanguageModelFactory;

  constructor(opts: { modelFactory?: LanguageModelFactory } = {}) {
    this.modelFactory = opts.modelFactory ?? defaultModelFactory;
  }

  async listModels(userId: string, providerId: string): Promise<ModelOption[]> {
    return discoverModels(userId, providerId);
  }

  async *runSegment(req: RuntimeRunRequest): AsyncIterable<RuntimeEvent> {
    const model = this.modelFactory(req.modelRoute);
    const sdkTools = buildSdkTools(req.tools);
    const hasTools = Object.keys(sdkTools).length > 0;
    const contextWindow = req.modelRoute.contextWindow || 128_000;
    let messages: RuntimeMessage[] = [...req.messages];
    let finalText = '';
    const syncMessages = async () => {
      req.messages.length = 0;
      req.messages.push(...messages);
      await req.onMessagesUpdate?.([...messages]);
    };

    for (let step = 0; step < req.maxSteps; step++) {
      if (req.signal.aborted) {
        await syncMessages();
        yield { type: 'failed', error: 'Cancelled by user.', retryable: false };
        return;
      }

      // 1. Spend & step guardrail before each step
      const budget = req.checkBudget?.(step);
      if (budget && !budget.allowed) {
        await syncMessages();
        yield { type: 'failed', error: budget.reason || 'Run budget exceeded.', retryable: false };
        return;
      }

      // 2. Drain durable mid-run inbox (steer / handback / cancel) before each step
      const inboxMsgs = req.drainInbox?.(step) ?? [];
      if (inboxMsgs.length) {
        messages.push(...inboxMsgs);
        await syncMessages();
      }

      // 3. Real 75% context compaction
      const estimated = estimateTokens(messages, req.systemPrefix);
      if (estimated >= Math.floor(contextWindow * 0.75) && messages.length > 8) {
        const compacted = compactHistory(messages, 8);
        if (compacted !== messages) {
          messages = compacted;
          await syncMessages();
          yield { type: 'compacted', usedTokens: estimateTokens(messages, req.systemPrefix), contextWindow };
        }
      }

      const coreMessages = toCoreMessages(messages, step === 0 ? req.dynamicContext : '');
      const disablePromptCache = shouldDisableAnthropicPromptCache(req.userId, req.runId, req.modelRoute as any);
      const systemParam: any =
        req.modelRoute.wireProtocol === 'anthropic' && !disablePromptCache
          ? {
              role: 'system',
              content: req.systemPrefix,
              providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
            }
          : req.systemPrefix;

      let stepText = '';
      const stepToolCalls: { callId: string; name: string; args: unknown }[] = [];

      try {
        const result = streamText({
          model,
          system: systemParam,
          messages: coreMessages,
          ...(hasTools ? { tools: sdkTools } : {}),
          stopWhen: stepCountIs(1),
          abortSignal: req.signal,
        });

        for await (const part of result.fullStream as AsyncIterable<any>) {
          if (part.type === 'text-delta') {
            const delta = String(part.text ?? part.textDelta ?? '');
            if (delta) {
              stepText += delta;
              yield { type: 'text_delta', text: delta };
            }
          } else if (part.type === 'reasoning-delta' || part.type === 'reasoning') {
            const delta = String(part.text ?? part.textDelta ?? '');
            if (delta) yield { type: 'reasoning_delta', text: delta };
          } else if (part.type === 'tool-call') {
            const callId = String(part.toolCallId ?? `call_${step}_${stepToolCalls.length}`);
            const name = String(part.toolName ?? '');
            const args = part.input ?? part.args ?? {};
            stepToolCalls.push({ callId, name, args });
            yield { type: 'tool_start', callId, name, args };
          } else if (part.type === 'error') {
            throw part.error ?? new Error('Model stream error');
          }
        }

        const usage = await Promise.resolve(result.usage).catch(() => undefined as any);
        const inputTokens = Number(usage?.inputTokens ?? usage?.promptTokens ?? estimateTokens(messages, req.systemPrefix));
        const outputTokens = Number(usage?.outputTokens ?? usage?.completionTokens ?? Math.ceil(stepText.length / 4));
        const cacheReadTokens = Number(usage?.inputTokenDetails?.cacheReadTokens ?? usage?.cachedInputTokens ?? 0);
        const cacheWriteTokens = Number(usage?.inputTokenDetails?.cacheWriteTokens ?? 0);
        const { costUsd, estimated: costEst } = computeCostUsd(
          req.modelRoute.providerId,
          req.modelRoute.modelId,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        );

        yield {
          type: 'usage',
          provider: req.modelRoute.providerId,
          model: req.modelRoute.modelId,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          costUsd,
          estimated: costEst,
        };
      } catch (err: any) {
        await syncMessages();
        const quota = isQuotaError(err);
        yield {
          type: 'failed',
          error: String(err?.message ?? err),
          retryable: quota || /timeout|econnreset|502|503|504/i.test(String(err?.message ?? '')),
          quotaExhausted: quota,
        };
        return;
      }

      if (stepText.trim()) finalText = stepText.trim();

      // No tool calls -> turn completed!
      if (stepToolCalls.length === 0) {
        messages.push({ role: 'assistant', content: stepText });
        await syncMessages();
        yield { type: 'completed', finalText };
        return;
      }

      // Append assistant tool-call message
      messages.push({ role: 'assistant', content: stepText, toolCalls: stepToolCalls });
      await syncMessages();

      if (!req.executeTool) {
        yield { type: 'failed', error: 'Tool executor not configured for DirectApiRuntime.', retryable: false };
        return;
      }

      // Dispatch parallel batch via RunEngine + PolicyBroker (auto tools execute now; gated tools return paused!)
      const outcomes = await Promise.all(
        stepToolCalls.map(async (tc) => ({
          tc,
          outcome: await req.executeTool!({ callId: tc.callId, name: tc.name, args: tc.args, step }),
        })),
      );

      let pausedEvent: { approvalId: string; callId: string } | null = null;
      let shouldEndTurn = false;

      for (const { tc, outcome } of outcomes) {
        if (outcome.status === 'paused' && outcome.approvalId) {
          if (!pausedEvent) pausedEvent = { approvalId: outcome.approvalId, callId: tc.callId };
        } else {
          messages.push({ role: 'tool', toolCallId: tc.callId, toolName: tc.name, content: outcome.output });
          if (outcome.endTurn) shouldEndTurn = true;
          await syncMessages();
        }
        yield {
          type: 'tool_result',
          callId: tc.callId,
          status: outcome.status,
          summary: outcome.summary,
          output: outcome.output,
          durationMs: outcome.durationMs,
          taintLevel: outcome.taintLevel,
        };
      }

      await syncMessages();

      if (pausedEvent) {
        yield { type: 'paused_for_approval', approvalId: pausedEvent.approvalId, callId: pausedEvent.callId };
        return;
      }
      if (shouldEndTurn) {
        yield { type: 'completed', finalText: '' };
        return;
      }
    }

    await syncMessages();
    yield { type: 'failed', error: `Reached maximum step limit (${req.maxSteps}).`, retryable: false };
  }
}
