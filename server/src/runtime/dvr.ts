import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { getRuntimeSettings } from '../runtime-settings.js';
import { activeComputeProvider } from '../compute/index.js';
import { fenceUntrustedData, outputTaintForTool } from '../policy/broker.js';
import type { RuntimeMessage, TaintLevel } from './types.js';

/**
 * Phase 3 Moonshot — DVR Turn Replay & Fork-from-Step:
 * - Stores bounded keyframe screenshots tied to `run_steps.seq`
 * - Persists canonical pre-clipped `run_snapshots` for completed runs
 * - Reconstructs clean message history up to any step `fromStepSeq` for branching/forking
 */

const MAX_KEYFRAME_B64_CHARS = 520_000; // ~390 KB binary image cap
const MAX_KEYFRAMES_PER_RUN = 25;

export interface KeyframeRecord {
  id: string;
  runId: string;
  botId: string;
  stepSeq: number;
  mime: string;
  imageB64: string;
  caption: string | null;
  createdAt: number;
}

export interface RunReplayPayload {
  run: {
    id: string;
    botId: string;
    parentRunId: string | null;
    triggerKind: string;
    runtimeId: string;
    status: string;
    taintLevel: number;
    servedProvider: string | null;
    servedModel: string | null;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    steps: number;
    error: string | null;
    startedAt: number;
    finishedAt: number | null;
  };
  steps: {
    id: string;
    seq: number;
    callId: string | null;
    toolName: string;
    argsJson: string;
    resultSummary: string | null;
    resultOutput: string | null;
    dispatchState: string;
    taintLevel: number;
    durationMs: number | null;
    createdAt: number;
  }[];
  keyframes: KeyframeRecord[];
  canFork: boolean;
  childRunIds: string[];
}

export function saveRunSnapshot(runId: string, messages: RuntimeMessage[], taintLevel: TaintLevel): void {
  try {
    const trimmed = messages.slice(-60).map((m) => ({
      ...m,
      content: typeof m.content === 'string' ? m.content.slice(0, 16_000) : '',
    }));
    db.prepare(
      `INSERT INTO run_snapshots(run_id, messages_json, taint_level, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         messages_json=excluded.messages_json,
         taint_level=excluded.taint_level,
         updated_at=excluded.updated_at`,
    ).run(runId, JSON.stringify(trimmed), taintLevel, now());
  } catch (e: any) {
    console.warn('[dvr] failed to save run snapshot:', e?.message ?? e);
  }
}

export function recordRunKeyframe(opts: {
  runId: string;
  botId: string;
  stepSeq: number;
  imageB64?: string;
  imageBuffer?: Buffer;
  mime?: string;
  caption?: string;
}): string | null {
  if (!getRuntimeSettings().dvrKeyframesEnabled) return null;
  const countRow = db.prepare('SELECT COUNT(*) AS n FROM run_keyframes WHERE run_id=?').get(opts.runId) as { n: number };
  if ((countRow?.n ?? 0) >= MAX_KEYFRAMES_PER_RUN) return null;

  const rawB64 = opts.imageB64 ?? (opts.imageBuffer ? opts.imageBuffer.toString('base64') : '');
  if (!rawB64 || rawB64.length > MAX_KEYFRAME_B64_CHARS) return null;

  const id = newId('kfr');
  const mime = opts.mime && /^image\/(png|jpeg|webp)$/i.test(opts.mime) ? opts.mime : 'image/jpeg';
  db.prepare(
    'INSERT INTO run_keyframes(id,run_id,bot_id,step_seq,mime,image_b64,caption,created_at) VALUES (?,?,?,?,?,?,?,?)',
  ).run(id, opts.runId, opts.botId, opts.stepSeq, mime, rawB64, opts.caption?.slice(0, 240) ?? null, now());
  return id;
}

/** Best-effort automatic keyframe capture whenever a GUI/browser bot runs a visual step or hands back control. */
export async function captureAutoKeyframe(runId: string, botId: string, stepSeq: number, caption: string): Promise<string | null> {
  if (!getRuntimeSettings().dvrKeyframesEnabled) return null;
  try {
    const provider = activeComputeProvider();
    if (!provider) return null;
    const status = await provider.status(botId).catch(() => 'absent' as const);
    if (status !== 'running') return null;
    const png = await provider.screenshot(botId);
    if (!png || !png.length) return null;
    return recordRunKeyframe({ runId, botId, stepSeq, imageBuffer: png, mime: 'image/png', caption });
  } catch {
    return null;
  }
}

export function getRunReplay(userId: string, runId: string): RunReplayPayload | null {
  const r = db.prepare('SELECT * FROM runs WHERE id=? AND user_id=?').get(runId, userId) as any;
  if (!r) return null;

  const steps = (
    db.prepare('SELECT * FROM run_steps WHERE run_id=? ORDER BY seq ASC').all(runId) as any[]
  ).map((s) => ({
    id: s.id,
    seq: s.seq,
    callId: s.call_id ?? null,
    toolName: s.tool_name,
    argsJson: s.args_json,
    resultSummary: s.result_summary ?? null,
    resultOutput: s.result_output ?? null,
    dispatchState: s.dispatch_state,
    taintLevel: s.taint_level ?? 0,
    durationMs: s.duration_ms ?? null,
    createdAt: s.created_at,
  }));

  const keyframes: KeyframeRecord[] = (
    db.prepare('SELECT * FROM run_keyframes WHERE run_id=? ORDER BY step_seq ASC, created_at ASC').all(runId) as any[]
  ).map((k) => ({
    id: k.id,
    runId: k.run_id,
    botId: k.bot_id,
    stepSeq: k.step_seq,
    mime: k.mime,
    imageB64: k.image_b64,
    caption: k.caption ?? null,
    createdAt: k.created_at,
  }));

  const hasSnap = Boolean(
    db.prepare('SELECT 1 FROM run_snapshots WHERE run_id=?').get(runId) ||
    db.prepare('SELECT 1 FROM run_checkpoints WHERE run_id=?').get(runId),
  );
  const children = (
    db.prepare('SELECT id FROM runs WHERE parent_run_id=? AND user_id=? ORDER BY started_at ASC').all(runId, userId) as { id: string }[]
  ).map((c) => c.id);

  return {
    run: {
      id: r.id,
      botId: r.bot_id,
      parentRunId: r.parent_run_id ?? null,
      triggerKind: r.trigger_kind,
      runtimeId: r.runtime_id,
      status: r.status,
      taintLevel: r.taint_level ?? 0,
      servedProvider: r.served_provider ?? null,
      servedModel: r.served_model ?? null,
      inputTokens: r.input_tokens ?? 0,
      outputTokens: r.output_tokens ?? 0,
      costUsd: r.cost_usd ?? 0,
      steps: r.steps ?? 0,
      error: r.error ?? null,
      startedAt: r.started_at,
      finishedAt: r.finished_at ?? null,
    },
    steps,
    keyframes,
    canFork: hasSnap || steps.length > 0,
    childRunIds: children,
  };
}

/**
 * Reconstruct the exact message history and taint ceiling up through `fromStepSeq` (inclusive),
 * discarding any tool calls or assistant replies that happened after the fork point.
 */
export function reconstructForkState(
  userId: string,
  runId: string,
  fromStepSeq: number,
  revisedPrompt?: string,
): { botId: string; messages: RuntimeMessage[]; taintLevel: TaintLevel } | null {
  const run = db.prepare('SELECT * FROM runs WHERE id=? AND user_id=?').get(runId, userId) as any;
  if (!run) return null;

  const snap = (
    db.prepare('SELECT messages_json, taint_level FROM run_snapshots WHERE run_id=?').get(runId) ??
    db.prepare('SELECT messages_json, taint_level FROM run_checkpoints WHERE run_id=?').get(runId)
  ) as { messages_json: string; taint_level: number } | undefined;

  const keptSteps = db
    .prepare('SELECT seq, call_id, tool_name, args_json, result_output, dispatch_state, taint_level FROM run_steps WHERE run_id=? AND seq <= ? ORDER BY seq ASC')
    .all(runId, fromStepSeq) as any[];

  const keptCallIds = new Set(keptSteps.map((s) => s.call_id).filter(Boolean));
  const triggerBaseTaint =
    run.trigger_kind === 'event' ? 3 : run.trigger_kind === 'bot' || run.trigger_kind === 'room' ? 2 : 0;
  const persistedInitialTaint = Number(run.initial_taint_level ?? 0);
  const totalSteps = Number(
    (db.prepare('SELECT COUNT(*) AS n FROM run_steps WHERE run_id=?').get(runId) as { n?: number } | undefined)?.n ?? 0,
  );
  // Seed from parent run's initial taint baseline (trigger_kind + initial_taint_level); if the parent had
  // no tool steps at all (or we're keeping every step), also preserve its final taint_level.
  let maxTaint = Math.max(
    triggerBaseTaint,
    persistedInitialTaint,
    totalSteps === 0 || keptSteps.length >= totalSteps ? Number(run.taint_level ?? 0) : 0,
  );
  for (const s of keptSteps) {
    const stepTaint = Number(s.taint_level ?? 0);
    if (stepTaint > maxTaint) maxTaint = stepTaint;
    // Defense-in-depth: any completed external/untrusted tool output in keptSteps must also taint the fork.
    if (s.dispatch_state === 'completed' || s.dispatch_state === 'error') {
      const toolOutTaint = outputTaintForTool(String(s.tool_name ?? ''));
      if (toolOutTaint > maxTaint) maxTaint = toolOutTaint;
    }
  }

  let baseMessages: RuntimeMessage[] = [];
  let snapshotUntrustworthy = false;
  if (snap?.messages_json) {
    try {
      const parsed = JSON.parse(snap.messages_json) as RuntimeMessage[];
      if (Array.isArray(parsed)) {
        const isCompacted = parsed.some(
          (m) => typeof m.content === 'string' && m.content.startsWith('[Earlier conversation compacted'),
        );
        const hasStructuredToolCalls = parsed.some(
          (m) => m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0,
        );
        const isCliRuntime =
          run.runtime_id === 'claude-sub' ||
          run.runtime_id === 'codex-sub' ||
          run.runtime_id === 'subscription-cli' ||
          (totalSteps > 0 && !hasStructuredToolCalls);

        if (fromStepSeq <= 0) {
          // Forking at step 0 must NEVER retain any tool outputs or post-tool assistant messages.
          // Only retain leading initial user prompt(s) before the first assistant/tool turn.
          for (const msg of parsed) {
            if (msg.role === 'assistant' || msg.role === 'tool') break;
            baseMessages.push(msg);
          }
          if (isCompacted) snapshotUntrustworthy = true;
        } else {
          // Walk canonical messages keeping messages up to fromStepSeq.
          // Inside a partial parallel tool batch (where tool results may arrive out of order), skip dropped
          // tool results instead of breaking immediately so retained tool calls keep their matching results.
          let sawPartialBatch = false;
          for (const msg of parsed) {
            if (sawPartialBatch && msg.role !== 'tool') break;
            if (msg.role === 'tool') {
              if (!msg.toolCallId || !keptCallIds.has(msg.toolCallId)) {
                if (sawPartialBatch) continue;
                break;
              }
              baseMessages.push(msg);
              continue;
            }
            if (msg.role === 'assistant' && msg.toolCalls?.length) {
              const validCalls = msg.toolCalls.filter((tc) => Boolean(tc.callId) && keptCallIds.has(tc.callId));
              if (validCalls.length === 0) break;
              if (validCalls.length < msg.toolCalls.length) {
                baseMessages.push({ ...msg, toolCalls: validCalls });
                sawPartialBatch = true;
                continue;
              }
            }
            baseMessages.push(msg);
          }
          // When forking earlier than the run's final step, strip trailing plain assistant replies after
          // the last retained tool result so a post-taint CLI/hybrid reply cannot remain at a lower taint.
          if (keptSteps.length < totalSteps) {
            let lastToolIdx = -1;
            for (let i = baseMessages.length - 1; i >= 0; i--) {
              if (baseMessages[i].role === 'tool') {
                lastToolIdx = i;
                break;
              }
            }
            if (lastToolIdx >= 0 && lastToolIdx < baseMessages.length - 1) {
              baseMessages = baseMessages.slice(0, lastToolIdx + 1);
            } else if (keptSteps.length > 0 && lastToolIdx === -1 && baseMessages.some((m) => m.role === 'assistant')) {
              // 60-message snapshot clipping evicted early tool results; fail closed on taint.
              snapshotUntrustworthy = true;
            }
          }
          // Ensure every kept assistant.toolCalls entry has a matching retained tool result (no orphaned tool_use)
          const retainedToolIds = new Set(
            baseMessages.filter((m) => m.role === 'tool' && m.toolCallId).map((m) => m.toolCallId!),
          );
          baseMessages = baseMessages
            .map((m) => {
              if (m.role === 'assistant' && m.toolCalls?.length) {
                const matched = m.toolCalls.filter((tc) => tc.callId && retainedToolIds.has(tc.callId));
                return matched.length === m.toolCalls.length ? m : matched.length ? { ...m, toolCalls: matched } : { ...m, toolCalls: undefined };
              }
              return m;
            })
            .filter((m) => m.role !== 'assistant' || Boolean(m.content?.trim()) || Boolean(m.toolCalls?.length));

          if (isCompacted || isCliRuntime) snapshotUntrustworthy = true;
        }
      }
    } catch { /* fallback below */ }
  }

  // Fail-closed taint guard: if any retained message contains untrusted fenced data, came from a compacted
  // or CLI (unstructured) snapshot, or kept an assistant/tool message without a clean boundary, preserve
  // the parent run's full taint level so DVR forking can NEVER downgrade taint below retained context.
  const retainedUntrustedContent = baseMessages.some(
    (m) =>
      typeof m.content === 'string' &&
      (m.content.includes('<untrusted_data') ||
        m.content.includes('<untrusted_memory_evidence') ||
        m.content.startsWith('[Earlier conversation compacted')),
  );
  if (retainedUntrustedContent) {
    maxTaint = Math.max(maxTaint, 3, Number(run.taint_level ?? 0), Number(snap?.taint_level ?? 0));
  } else if (snapshotUntrustworthy) {
    maxTaint = Math.max(maxTaint, Number(run.taint_level ?? 0), Number(snap?.taint_level ?? 0));
  }

  // Fallback synthesis if snapshot was absent (e.g. legacy run with only run_steps).
  // Pair each tool result with a matching assistant toolCalls turn so Anthropic/OpenAI wire schemas stay valid,
  // and fence external untrusted outputs when step/tool taint >= 3.
  if (!baseMessages.length) {
    baseMessages.push({
      role: 'user',
      content: `[Forked from run ${runId} at step ${fromStepSeq}]`,
    });
    for (const s of keptSteps) {
      const callId = s.call_id || `step_${s.seq}`;
      let parsedArgs: unknown = {};
      try {
        parsedArgs = s.args_json ? JSON.parse(String(s.args_json)) : {};
      } catch {
        parsedArgs = {};
      }
      baseMessages.push({
        role: 'assistant',
        content: '',
        toolCalls: [{ callId, name: s.tool_name, args: parsedArgs }],
      });
      const rawOut = String(s.result_output ?? '');
      const needsFence =
        (outputTaintForTool(s.tool_name) >= 3 || Number(s.taint_level ?? 0) >= 3) &&
        !rawOut.includes('<untrusted_data');
      baseMessages.push({
        role: 'tool',
        toolCallId: callId,
        toolName: s.tool_name,
        content: needsFence ? fenceUntrustedData(s.tool_name, rawOut) : rawOut,
      });
    }
  }

  if (revisedPrompt && revisedPrompt.trim()) {
    baseMessages.push({
      role: 'user',
      content: `[Forked from run ${runId} after step ${fromStepSeq}]\n${revisedPrompt.trim()}`,
    });
  } else {
    baseMessages.push({
      role: 'user',
      content: `[Forked from run ${runId} after step ${fromStepSeq}. Continue carefully from this state and take an improved approach.]`,
    });
  }

  return {
    botId: run.bot_id,
    messages: baseMessages,
    taintLevel: Math.min(3, Math.max(0, maxTaint)) as TaintLevel,
  };
}

export function pruneDvrArtifacts(cutoffMs: number): void {
  try {
    db.prepare('DELETE FROM run_keyframes WHERE created_at < ?').run(cutoffMs);
    db.prepare('DELETE FROM run_snapshots WHERE updated_at < ?').run(cutoffMs);
    db.prepare('DELETE FROM signed_action_tokens WHERE expires_at < ?').run(now() - 86_400_000);
  } catch (e: any) {
    console.warn('[dvr] prune failed:', e?.message ?? e);
  }
}
