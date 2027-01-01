import { db, now } from '../db.js';
import { env } from '../env.js';
import { getRuntimeSettings } from '../runtime-settings.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';
import { appendRow, emitBot, getBotRow, getRow, setLive, updateRow } from '../store.js';
import { batchActions, MULTI_EXECUTE, toolkitInfo } from '../composio.js';
import { memoryProviderFor } from '../memory/ali-memory.js';
import {
  checkSpendBudget,
  escalateTaint,
  evaluatePolicy,
  fenceUntrustedData,
  formatFullArgsJson,
  inspectDraftCard,
  outputTaintForTool,
  recordAudit,
  TAINT_EXTERNAL_UNTRUSTED,
  TAINT_LOCAL_RATIFIED,
  TAINT_UNTAINTED,
} from '../policy/broker.js';
import { getUsageLimits } from '../providers/routes.js';
import { resolveModelRoute, resolvePrivacyCompliantRoute } from '../providers/registry.js';
import { instructionsFor } from '../agent/prompt.js';
import { activityFor, toolMap, type ToolCtx } from '../agent/tools.js';
import { noteCheckinOutcome } from '../proactive.js';
import type { ActivityKind, Matter, MessageBody, ToolCallBody } from '../types.js';
import { captureAutoKeyframe, reconstructForkState, saveRunSnapshot } from './dvr.js';
import { writeRunSpool, type SpoolTurn } from './export-spool.js';
import { configureRuntimes, runtimeFor } from './runtime-registry.js';
import { formatQuarantinedSummary, runQuarantinedReaderPrePass } from './quarantined-reader.js';
import { runRetentionSweepWith } from './retention.js';
import { recoverIndeterminateRunWith, recoverStaleRuns, type RecoverIndeterminateResult } from './recovery.js';
import {
  recordRoutineDryRun,
  recordRoutineReliabilityOutcome,
  shouldSimulateInDryRun,
  simulateDryRunToolCall,
} from './dry-run.js';
import { settleDelegation, sweepTimedOutDelegations } from './delegations.js';
import {
  buildConversationMessages,
  buildUnifiedTools,
  clipOutput,
  runConcreteTool,
} from './run-tools.js';
import {
  activeRunIdForBot,
  activeRuns,
  activeRunsById,
  cancelActiveRun,
  cancelWaitingRunsForBot,
  drainRunInbox,
  emitRunUpdate,
  enqueueRunInbox,
  expireBlockingApproval,
  expireOverdueApprovals,
  hasBlockingApprovalWaiter,
  isBotRunActive,
  noteControlHandback,
  noteControlTaken,
  patchToolCallRow,
  persistCheckpoint,
  steerActiveRun,
  triggerTextForRun,
  withBotLock,
  withRunCheckpointLock,
  type ActiveRunState,
  type McpToolCallResult,
  type PendingCallRecord,
  type ResolveApprovalResult,
  type RunTrigger,
} from './run-state.js';
import {
  createDurableApproval,
  dispatchMcpToolCallWith,
  pauseCliSegmentForApproval,
  resolveApprovalCasWith,
} from './run-approvals.js';
import {
  assertPrivacyTierModelRoute,
  assertSrlDisclaimerAcknowledged,
  getMatter,
  getMatterById,
  recordLegalAudit,
} from '../legal/matters.js';
import {
  captureCanliiToolOutput,
  isCanlawOrCanliiTool,
  scanAssistantMessageCitations,
} from '../legal/citation-gate.js';
import {
  applyLegalResponseSafetyGuard,
  shouldEscalateLegalReasoning,
} from '../legal/safety-guard.js';
import type {
  ResolvedModelRoute,
  RuntimeMessage,
  TaintLevel,
  ToolDispatchOutcome,
} from './types.js';

export {
  activeRunIdForBot,
  cancelActiveRun,
  cancelWaitingRunsForBot,
  configureRuntimes,
  createDurableApproval,
  enqueueRunInbox,
  expireBlockingApproval,
  expireOverdueApprovals,
  formatQuarantinedSummary,
  hasBlockingApprovalWaiter,
  isBotRunActive,
  noteControlHandback,
  noteControlTaken,
  pauseCliSegmentForApproval,
  recoverStaleRuns,
  runQuarantinedReaderPrePass,
  steerActiveRun,
  withBotLock,
  withRunCheckpointLock,
  type McpToolCallResult,
  type RecoverIndeterminateResult,
  type ResolveApprovalResult,
  type RunTrigger,
};

const approvalCallbacks = {
  enqueueRun: (botId: string, trigger: RunTrigger) => enqueueRun(botId, trigger),
  resumeCheckpointedRun: (runId: string, opts?: { draftEdited?: boolean; denied?: boolean }) =>
    resumeCheckpointedRun(runId, opts),
};

export function dispatchMcpToolCall(
  botId: string | null,
  rawName: string,
  args: Record<string, unknown>,
  cliMeta?: {
    isCliSegment: boolean;
    runId: string | null;
    runtimeId?: string | null;
    callId?: string | null;
  },
): Promise<McpToolCallResult> {
  return dispatchMcpToolCallWith(approvalCallbacks, botId, rawName, args, cliMeta);
}

export function resolveApprovalCas(
  userId: string,
  approvalId: string,
  decision: 'allow' | 'always' | 'deny',
  opts: {
    botScoped?: boolean;
    editedDraft?: { to?: string; subject?: string; text?: string; stripHiddenFields?: boolean };
  } = {},
): Promise<ResolveApprovalResult> {
  return resolveApprovalCasWith(approvalCallbacks, userId, approvalId, decision, opts);
}

// ---------- startup crash recovery & retention ----------

export function recoverIndeterminateRun(
  runId: string,
  action: 'verify' | 'retry',
  opts: { userId?: string } = {},
): Promise<RecoverIndeterminateResult> {
  return recoverIndeterminateRunWith(runId, action, opts, enqueueRun);
}

export { recoverIndeterminateRun as resolveIndeterminateRun };

export function runRetentionSweep(retentionDays = getRuntimeSettings().retentionDays) {
  return runRetentionSweepWith(expireOverdueApprovals, retentionDays);
}

// ---------- core execution ----------

function buildMatterContextNote(activeMatter: Matter | null): string {
  if (!activeMatter) return '';
  return `[ACTIVE LEGAL MATTER ETHICAL WALL: id=${activeMatter.id} | number=${activeMatter.matterNumber} | title="${activeMatter.title}" | jurisdiction=${activeMatter.jurisdiction} | mode=${activeMatter.workspaceMode} | privacy_tier=${activeMatter.privacyTier}. Never reference facts, evidence, or parties from any other matter. Never fabricate citations or verbatim quotes.]`;
}

async function resolveMatterCompliantRoute(opts: {
  userId: string;
  botId: string;
  activeMatter: Matter;
  baseRoute: ResolvedModelRoute;
  effort?: string | null;
}): Promise<{ ok: true; route: ResolvedModelRoute } | { ok: false; reason: string }> {
  const { userId, botId, activeMatter, baseRoute, effort } = opts;
  let effectiveRoute: ResolvedModelRoute = baseRoute;
  let privacyCheck = assertPrivacyTierModelRoute(userId, activeMatter, effectiveRoute);
  if (!privacyCheck.allowed) {
    const compliant = await resolvePrivacyCompliantRoute(userId, activeMatter.privacyTier, effort).catch(() => null);
    if (compliant) {
      const compliantCheck = assertPrivacyTierModelRoute(userId, activeMatter, compliant);
      if (compliantCheck.allowed) {
        recordLegalAudit({
          userId,
          botId,
          matterId: activeMatter.id,
          actor: 'policy',
          action: 'legal:privacy_tier_auto_routed',
          detail: {
            privacyTier: activeMatter.privacyTier,
            fromRuntime: baseRoute.runtimeId,
            fromProvider: baseRoute.providerId,
            toRuntime: compliant.runtimeId,
            toProvider: compliant.providerId,
            toModel: compliant.modelId,
          },
        });
        effectiveRoute = compliant;
        privacyCheck = compliantCheck;
      }
    }
  }
  if (!privacyCheck.allowed) {
    recordLegalAudit({
      userId,
      botId,
      matterId: activeMatter.id,
      actor: 'policy',
      action: 'legal:privacy_tier_blocked',
      detail: {
        privacyTier: activeMatter.privacyTier,
        runtimeId: effectiveRoute.runtimeId,
        providerId: effectiveRoute.providerId,
        modelId: effectiveRoute.modelId,
        reason: privacyCheck.reason,
      },
    });
    return {
      ok: false,
      reason: privacyCheck.reason || `Model route blocked by matter privacy tier (${activeMatter.privacyTier}).`,
    };
  }
  let allowedFallback = effectiveRoute.fallback;
  if (allowedFallback) {
    const fbCheck = assertPrivacyTierModelRoute(userId, activeMatter, allowedFallback);
    if (!fbCheck.allowed) allowedFallback = undefined;
  }
  effectiveRoute = {
    ...effectiveRoute,
    fallback: allowedFallback,
  };
  (effectiveRoute as any).disablePromptCache = privacyCheck.disablePromptCache;
  return { ok: true, route: effectiveRoute };
}

export function enqueueRun(botId: string, trigger: RunTrigger): Promise<string | null> {
  return withBotLock(botId, () => executeNewRun(botId, trigger));
}

async function executeNewRun(botId: string, trigger: RunTrigger): Promise<string | null> {
  const bot = getBotRow(botId);
  if (!bot || bot.kind === 'room') return null;
  const user = db.prepare('SELECT id, email, name FROM users WHERE id=?').get(bot.user_id) as any;
  if (!user) return null;

  const matterId = trigger.matterId?.trim() || null;
  const activeMatter = matterId ? getMatter(user.id, matterId) : null;
  if (matterId && !activeMatter) {
    appendRow(botId, 'notice', {
      type: 'notice',
      text: `Cannot start run: legal matter "${matterId}" was not found or is not accessible.`,
      tone: 'error',
    });
    emitBot(botId);
    return null;
  }

  if (activeMatter?.workspaceMode === 'srl') {
    const ack = assertSrlDisclaimerAcknowledged(user.id);
    if (!ack.ok) {
      appendRow(
        botId,
        'notice',
        {
          type: 'notice',
          text: ack.reason || 'Self-Represented Litigant disclaimer must be acknowledged before continuing.',
          tone: 'warn',
        },
        { matterId },
      );
      emitBot(botId);
      return null;
    }
  }

  const promptTextForEscalation = triggerTextForRun(trigger);
  const escalation = activeMatter
    ? shouldEscalateLegalReasoning(promptTextForEscalation, {
        workspaceMode: activeMatter.workspaceMode,
        hasMatter: true,
      })
    : { escalate: false, reasons: [] as string[] };
  const routeBot =
    escalation.escalate && (!bot.effort || bot.effort === 'low' || bot.effort === 'medium')
      ? { ...bot, effort: 'high' }
      : bot;

  const route = await resolveModelRoute(user, routeBot);
  if (!route) {
    appendRow(
      botId,
      'notice',
      {
        type: 'notice',
        text: 'No model provider configured. Open Settings → Model Providers to connect a local CLI subscription or add an API key (Venice AI, MiniMax, Anthropic, OpenAI, etc.).',
        tone: 'warn',
      },
      { matterId },
    );
    emitBot(botId);
    return null;
  }

  let effectiveRoute: ResolvedModelRoute = route;
  if (activeMatter) {
    const resolved = await resolveMatterCompliantRoute({
      userId: user.id,
      botId,
      activeMatter,
      baseRoute: effectiveRoute,
      effort: routeBot.effort,
    });
    if (!resolved.ok) {
      appendRow(
        botId,
        'notice',
        {
          type: 'notice',
          text: resolved.reason,
          tone: 'error',
        },
        { matterId: activeMatter.id },
      );
      emitBot(botId);
      return null;
    }
    effectiveRoute = resolved.route;
  }

  // Quarantined Reader zero-tool pre-pass for untrusted triggers (when not already pre-passed by triggers.ts)
  let effectiveTrigger: RunTrigger = trigger;
  const needsQrPrePass =
    (trigger.type === 'routine' && trigger.isEvent && !trigger.quarantinedSummary) ||
    (Boolean(trigger.quarantinedReader) && !(trigger.type === 'routine' && trigger.quarantinedSummary));

  if (needsQrPrePass) {
    const slug =
      trigger.type === 'routine'
        ? (trigger.triggerSlug ?? trigger.name)
        : trigger.type;
    const rawPayload =
      trigger.type === 'routine' && trigger.triggerPayload !== undefined
        ? trigger.triggerPayload
        : triggerTextForRun(trigger);
    const qr = await runQuarantinedReaderPrePass({
      userId: user.id,
      botId,
      triggerSlug: slug,
      rawPayload,
      route: effectiveRoute,
    });
    if (qr.summary) {
      if (!qr.summary.shouldAct || qr.summary.category === 'spam') {
        recordAudit({
          userId: user.id,
          botId,
          actor: 'policy',
          action: 'quarantined_reader:filtered',
          detail: { slug, category: qr.summary.category, shouldAct: qr.summary.shouldAct, sender: qr.summary.sender },
        });
        return null;
      }
      if (trigger.type === 'routine') {
        effectiveTrigger = {
          ...trigger,
          quarantinedSummary: qr.summary,
          prompt: `${trigger.prompt}\n\n[Event: ${slug}]\n${qr.sanitizedText}`,
        };
      } else if (trigger.type === 'user' || trigger.type === 'system') {
        effectiveTrigger = {
          ...trigger,
          text: `${trigger.text}\n\n${qr.sanitizedText}`,
        };
      } else if (trigger.type === 'bot') {
        effectiveTrigger = {
          ...trigger,
          text: qr.sanitizedText,
        };
      }
    }
  }

  const runId = newId('run');
  const startedAt = now();
  const isRoutine = effectiveTrigger.type === 'routine';
  let routineRunId: string | null = null;
  if (effectiveTrigger.type === 'routine') {
    routineRunId = newId('rrn');
    db.prepare(
      'INSERT INTO routine_runs(id,routine_id,bot_id,user_id,run_id,status,trigger_payload_json,started_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(
      routineRunId,
      effectiveTrigger.routineId,
      botId,
      user.id,
      runId,
      'running',
      effectiveTrigger.triggerPayload ? JSON.stringify(effectiveTrigger.triggerPayload).slice(0, 8000) : null,
      startedAt,
    );
  }

  const triggerKind =
    effectiveTrigger.type === 'routine'
      ? (effectiveTrigger.isEvent ? 'event' : 'routine')
      : effectiveTrigger.type === 'bot'
        ? 'bot'
        : effectiveTrigger.type === 'user'
          ? (effectiveTrigger.triggerKind ?? 'user')
          : (effectiveTrigger.triggerKind ?? 'routine');

  // Event triggers & untrusted system triggers start with external taint; peer bot & room triggers propagate caller/room taint
  let initialTaint: TaintLevel =
    (effectiveTrigger.type === 'routine' && effectiveTrigger.isEvent) || effectiveTrigger.quarantinedReader
      ? TAINT_EXTERNAL_UNTRUSTED
      : effectiveTrigger.type === 'bot'
        ? escalateTaint(2, effectiveTrigger.sourceTaint ?? TAINT_UNTAINTED)
        : effectiveTrigger.type === 'system'
          ? (effectiveTrigger.sourceTaint ?? TAINT_UNTAINTED)
          : TAINT_UNTAINTED;

  const triggerText = triggerTextForRun(effectiveTrigger);
  const memProvider = memoryProviderFor(user);
  const routedMem = await memProvider.routeContext(botId, triggerText, matterId);
  if (routedMem.prefix) initialTaint = escalateTaint(initialTaint, TAINT_LOCAL_RATIFIED);
  if (routedMem.dynamic && routedMem.dynamic.trim()) {
    initialTaint = escalateTaint(initialTaint, TAINT_EXTERNAL_UNTRUSTED);
  }

  const staticInstructions = await instructionsFor(user.id, botId, matterId);
  const systemPrefix = routedMem.prefix ? `${staticInstructions}\n\n${routedMem.prefix}` : staticInstructions;
  const lastRun = !isRoutine
    ? ((matterId
        ? db.prepare('SELECT status, error FROM runs WHERE bot_id=? AND matter_id=? ORDER BY started_at DESC LIMIT 1').get(botId, matterId)
        : db.prepare('SELECT status, error FROM runs WHERE bot_id=? AND matter_id IS NULL ORDER BY started_at DESC LIMIT 1').get(botId)) as
        | { status?: string; error?: string | null }
        | undefined)
    : undefined;
  const evolutionHint =
    lastRun && (lastRun.status === 'failed' || lastRun.status === 'indeterminate')
      ? `[Self-evolution note: Your previous run ended with status "${lastRun.status}"${lastRun.error ? ` (${String(lastRun.error).slice(0, 140)})` : ''}. If you resolve a recurring issue or learn a durable procedure on this turn, propose creating or evolving a skill with create_skill or update_skill.]`
      : '';
  const isDryRun = (effectiveTrigger.type === 'routine' || effectiveTrigger.type === 'user') && Boolean(effectiveTrigger.dryRun);
  const dryRunNote = isDryRun
    ? '[SUPERVISED DRY-RUN MODE: Read-only tools execute normally. All side-effecting writes (emails, Slack posts, shell/browser mutations, MCP writes) are automatically intercepted and simulated without executing. Complete your full workflow and clearly summarize the exact actions you would take.]'
    : '';
  const matterContextNote = buildMatterContextNote(activeMatter);
  const dynamicContext = [matterContextNote, routedMem.dynamic || '', evolutionHint, dryRunNote].filter(Boolean).join('\n\n');
  const messages = isRoutine
    ? [{ role: 'user' as const, content: triggerText }]
    : buildConversationMessages(botId, bot.generation, triggerText, matterId);

  db.prepare(
    `INSERT INTO runs(id,bot_id,user_id,routine_run_id,trigger_kind,runtime_id,status,taint_level,initial_taint_level,served_provider,served_model,started_at,matter_id)
     VALUES (?,?,?,?,?,?,'running',?,?,?,?,?,?)`,
  ).run(runId, botId, user.id, routineRunId, triggerKind, effectiveRoute.runtimeId, initialTaint, initialTaint, effectiveRoute.providerId, effectiveRoute.modelId, startedAt, matterId);

  const state: ActiveRunState = {
    runId,
    botId,
    userId: user.id,
    ctrl: new AbortController(),
    startedAt,
    runtimeId: effectiveRoute.runtimeId,
    depth: effectiveTrigger.type === 'bot' ? effectiveTrigger.depth : effectiveTrigger.type === 'system' ? (effectiveTrigger.depth ?? 0) : 0,
    silent: false,
    taintLevel: initialTaint,
    stepCounter: 0,
    costUsd: 0,
    costEstimated: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    toolFailures: 0,
    retries: 0,
    takeControlInterventions: 0,
    draftCardEdits: 0,
    approvalDenials: 0,
    usedSkills: routedMem.routedSkills,
    messages,
    pendingCalls: [],
    routineRunId,
    routineId: effectiveTrigger.type === 'routine' ? effectiveTrigger.routineId : null,
    routineName: effectiveTrigger.type === 'routine' ? effectiveTrigger.name : null,
    isDryRun,
    simulatedActions: [],
    delegationId: effectiveTrigger.type === 'bot' ? (effectiveTrigger.delegationId ?? null) : null,
    matterId,
  };

  await driveRunSegment(state, bot, effectiveRoute, systemPrefix, dynamicContext, { isRoutine, trigger: effectiveTrigger });
  return runId;
}

/** Enqueue a supervised dry-run for a routine (executes read-only tools; simulates all external writes). */
export function enqueueRoutineDryRun(userId: string, routineId: string): Promise<string | null> {
  const r = db
    .prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?')
    .get(routineId, userId) as any;
  if (!r) return Promise.resolve(null);
  return enqueueRun(r.bot_id, {
    type: 'routine',
    routineId: r.id,
    name: r.name,
    prompt: r.prompt,
    dryRun: true,
  });
}

/** Sweep overdue delegations and wake parent batches cleanly. */
export function sweepOverdueDelegations(): number {
  return sweepTimedOutDelegations((botId, trig) => {
    void enqueueRun(botId, trig);
  });
}

/**
 * Phase 3 DVR Fork-from-Step: reconstructs canonical messages & taint up through `fromStepSeq`
 * and launches a new branched run linked via `parent_run_id = sourceRunId`.
 */
export async function enqueueForkedRun(
  userId: string,
  sourceRunId: string,
  fromStepSeq: number,
  revisedPrompt?: string,
): Promise<{ runId: string; botId: string } | null> {
  const reconstructed = reconstructForkState(userId, sourceRunId, fromStepSeq, revisedPrompt);
  if (!reconstructed) return null;

  const bot = getBotRow(reconstructed.botId);
  if (!bot || bot.user_id !== userId || bot.kind === 'room') return null;
  const user = db.prepare('SELECT id, email, name FROM users WHERE id=?').get(userId) as any;
  if (!user) return null;

  const baseRoute = await resolveModelRoute(user, bot);
  if (!baseRoute) return null;

  const sourceRunRow = db.prepare('SELECT matter_id FROM runs WHERE id=?').get(sourceRunId) as { matter_id?: string | null } | undefined;
  const matterId = sourceRunRow?.matter_id ? String(sourceRunRow.matter_id) : null;
  const activeMatter = matterId ? getMatter(userId, matterId) : null;
  if (matterId && !activeMatter) return null;
  let route: ResolvedModelRoute = baseRoute;
  if (activeMatter) {
    const resolved = await resolveMatterCompliantRoute({
      userId,
      botId: bot.id,
      activeMatter,
      baseRoute,
      effort: bot.effort,
    });
    if (!resolved.ok) return null;
    route = resolved.route;
  }

  const memProvider = memoryProviderFor(user);
  const routedMem = await memProvider.routeContext(bot.id, revisedPrompt ?? '', matterId);
  let forkTaint: TaintLevel = reconstructed.taintLevel;
  if (routedMem.prefix) forkTaint = escalateTaint(forkTaint, TAINT_LOCAL_RATIFIED);
  if (routedMem.dynamic && routedMem.dynamic.trim()) {
    forkTaint = escalateTaint(forkTaint, TAINT_EXTERNAL_UNTRUSTED);
  }
  const staticInstructions = await instructionsFor(user.id, bot.id, matterId);
  const systemPrefix = routedMem.prefix ? `${staticInstructions}\n\n${routedMem.prefix}` : staticInstructions;

  const runId = newId('run');
  const startedAt = now();
  db.prepare(
    `INSERT INTO runs(id,bot_id,user_id,parent_run_id,trigger_kind,runtime_id,status,taint_level,initial_taint_level,served_provider,served_model,started_at,matter_id)
     VALUES (?,?,?,?,'user',?,'running',?,?,?,?,?,?)`,
  ).run(runId, bot.id, userId, sourceRunId, route.runtimeId, forkTaint, forkTaint, route.providerId, route.modelId, startedAt, matterId);

  appendRow(
    bot.id,
    'notice',
    {
      type: 'notice',
      text: `Forked run ${sourceRunId.slice(-8)} from step #${fromStepSeq}${revisedPrompt?.trim() ? `: "${revisedPrompt.trim().slice(0, 100)}"` : ''}`,
      tone: 'info',
    },
    { matterId },
  );
  emitBot(bot.id);

  const state: ActiveRunState = {
    runId,
    botId: bot.id,
    userId: user.id,
    ctrl: new AbortController(),
    startedAt,
    runtimeId: route.runtimeId,
    depth: 0,
    silent: false,
    taintLevel: forkTaint,
    stepCounter: 0,
    costUsd: 0,
    costEstimated: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    toolFailures: 0,
    retries: 0,
    takeControlInterventions: 0,
    draftCardEdits: 0,
    approvalDenials: 0,
    usedSkills: routedMem.routedSkills,
    messages: reconstructed.messages,
    pendingCalls: [],
    routineRunId: null,
    matterId,
  };

  const forkDynamicContext = [buildMatterContextNote(activeMatter), routedMem.dynamic || ''].filter(Boolean).join('\n\n');
  void withBotLock(bot.id, () =>
    driveRunSegment(state, bot, route, systemPrefix, forkDynamicContext, { isRoutine: false }),
  );
  return { runId, botId: bot.id };
}

export function resumeCheckpointedRun(
  runId: string,
  meta: { draftEdited?: boolean; denied?: boolean } = {},
): Promise<void> {
  const run = db.prepare('SELECT * FROM runs WHERE id=?').get(runId) as any;
  if (!run) return Promise.resolve();
  return withBotLock(run.bot_id, async () => {
    const freshRun = db.prepare('SELECT * FROM runs WHERE id=?').get(runId) as any;
    const cp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(runId) as any;
    const bot = getBotRow(run.bot_id);
    const user = bot ? (db.prepare('SELECT id, email, name FROM users WHERE id=?').get(bot.user_id) as any) : null;
    if (!freshRun || !cp || !bot || !user) return;

    const baseRoute = await resolveModelRoute(user, bot);
    if (!baseRoute) return;

    const matterId: string | null = freshRun.matter_id ? String(freshRun.matter_id) : null;
    const activeMatter = matterId ? getMatter(user.id, matterId) : null;
    let route: ResolvedModelRoute = baseRoute;
    if (activeMatter) {
      const resolved = await resolveMatterCompliantRoute({
        userId: user.id,
        botId: bot.id,
        activeMatter,
        baseRoute,
        effort: bot.effort,
      });
      if (!resolved.ok) {
        db.prepare("UPDATE runs SET status='failed', error=?, finished_at=? WHERE id=?").run(
          resolved.reason,
          now(),
          runId,
        );
        appendRow(
          bot.id,
          'notice',
          { type: 'notice', text: resolved.reason, tone: 'error' },
          { matterId: activeMatter.id },
        );
        setLive(bot.id, { isRunning: false, activity: null, awaiting: null });
        emitRunUpdate(user.id, bot.id, runId, 'failed');
        emitBot(bot.id);
        return;
      }
      route = resolved.route;
    }

    let messages: RuntimeMessage[] = [];
    try { messages = JSON.parse(cp.messages_json ?? '[]'); } catch { /* empty */ }

    const memProvider = memoryProviderFor(user);
    const routedMem = await memProvider.routeContext(bot.id, '', matterId);
    const staticInstructions = await instructionsFor(user.id, bot.id, matterId);
    const systemPrefix = routedMem.prefix ? `${staticInstructions}\n\n${routedMem.prefix}` : staticInstructions;

    db.prepare("UPDATE runs SET status='running', runtime_id=? WHERE id=?").run(route.runtimeId, runId);

    const state: ActiveRunState = {
      runId,
      botId: bot.id,
      userId: user.id,
      ctrl: new AbortController(),
      startedAt: Number(freshRun.started_at ?? now()),
      runtimeId: route.runtimeId,
      depth: 0,
      silent: false,
      taintLevel: (cp.taint_level ?? 0) as TaintLevel,
      stepCounter: Number(cp.step_count ?? 0),
      costUsd: Number(cp.cost_usd ?? 0),
      costEstimated: Boolean(freshRun.cost_estimated),
      inputTokens: Number(freshRun.input_tokens ?? 0),
      outputTokens: Number(freshRun.output_tokens ?? 0),
      cacheReadTokens: Number(freshRun.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(freshRun.cache_write_tokens ?? 0),
      toolFailures: 0,
      retries: 0,
      takeControlInterventions: 0,
      draftCardEdits: meta.draftEdited ? 1 : 0,
      approvalDenials: meta.denied ? 1 : 0,
      usedSkills: routedMem.routedSkills,
      messages,
      pendingCalls: [],
      cliSessionId: cp.cli_session_id ?? undefined,
      routineRunId: freshRun.routine_run_id ?? null,
      matterId,
    };

    await driveRunSegment(state, bot, route, systemPrefix, buildMatterContextNote(activeMatter), {
      isRoutine: Boolean(freshRun.routine_run_id),
    });
  });
}

async function driveRunSegment(
  state: ActiveRunState,
  bot: any,
  initialRoute: ResolvedModelRoute,
  systemPrefix: string,
  dynamicContext: string,
  meta: { isRoutine?: boolean; trigger?: RunTrigger } = {},
): Promise<void> {
  const { botId, userId, runId } = state;
  activeRuns.set(botId, state);
  activeRunsById.set(runId, state);
  setLive(botId, { isRunning: true, activity: { kind: 'thinking', since: now() }, awaiting: null, startedAt: now(), caption: null, steps: state.stepCounter });
  emitRunUpdate(userId, botId, runId, 'running');

  const limits = getUsageLimits(userId);
  const tools = await buildUnifiedTools(userId, botId, { matterId: state.matterId });
  const toolRowByCallId = new Map<string, number>();

  let msgSeq: number | null = null;
  let text = '';
  let lastFlush = 0;
  let wroteText = false;
  let finalStatus: 'completed' | 'waiting_approval' | 'failed' | 'cancelled' = 'completed';
  let finalError: string | null = null;
  let currentRoute: ResolvedModelRoute = initialRoute;

  const activeMatterForGuard = state.matterId ? getMatter(userId, state.matterId) : null;
  const triggerPromptForGuard = meta.trigger ? triggerTextForRun(meta.trigger) : '';

  const applyLegalGuardOnText = (rawText: string) => {
    const citationAudit =
      state.matterId && rawText.trim()
        ? scanAssistantMessageCitations(rawText, state.matterId)
        : undefined;
    if (!state.matterId || !rawText.trim()) {
      return { text: rawText, citationAudit };
    }
    const unverified = (citationAudit ?? [])
      .filter((c) => c.status === 'unverified')
      .map((c) => c.raw || c.canonical);
    const guarded = applyLegalResponseSafetyGuard({
      responseText: rawText,
      userPrompt: triggerPromptForGuard,
      workspaceMode: activeMatterForGuard?.workspaceMode ?? null,
      unverifiedCitationsFromAudit: unverified,
    });
    if (guarded.modified) {
      recordLegalAudit({
        userId,
        botId,
        matterId: state.matterId,
        actor: 'policy',
        action: 'legal:safety_guard_applied',
        detail: {
          runId,
          warnings: guarded.warnings,
          flaggedCitations: guarded.strippedOrFlaggedCitations,
        },
      });
    }
    return { text: guarded.text, citationAudit };
  };

  const flush = (streaming: boolean) => {
    if (meta.isRoutine) return; // Isolate routine chatter from main DM transcript!
    const finalRes = !streaming ? applyLegalGuardOnText(text) : { text, citationAudit: undefined };
    if (!streaming) text = finalRes.text;
    const citationAudit = finalRes.citationAudit;
    const b: MessageBody = {
      type: 'message',
      role: 'assistant',
      text,
      streaming,
      ...(citationAudit && citationAudit.length > 0 ? { citationAudit } : {}),
    };
    if (msgSeq === null) msgSeq = appendRow(botId, 'message', b, { matterId: state.matterId }).seq;
    else updateRow(botId, msgSeq, b);
    lastFlush = Date.now();
  };
  const closeMessage = () => {
    if (msgSeq === null) return;
    if (text.trim()) {
      flush(false);
      db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(botId);
    } else {
      updateRow(botId, msgSeq, { type: 'message', role: 'assistant', text: '', streaming: false });
    }
    msgSeq = null;
    text = '';
  };

  try {
    // Allow 1 automatic fallback pass if primary route exhausts quota
    for (let attempt = 0; attempt < 2; attempt++) {
      state.runtimeId = currentRoute.runtimeId;
      const runtime = runtimeFor(currentRoute.runtimeId);
      let shouldFallback = false;

      const stream = runtime.runSegment({
        runId,
        botId,
        userId,
        systemPrefix,
        dynamicContext: attempt === 0 ? dynamicContext : '',
        messages: state.messages,
        cliSessionId: state.cliSessionId,
        tools,
        modelRoute: currentRoute,
        effort: (bot.effort ?? 'medium') as any,
        maxSteps: limits.maxStepsPerRun,
        budgetUsd: limits.maxUsdPerRun,
        signal: state.ctrl.signal,
        drainInbox: (step) => drainRunInbox(runId, step),
        onMessagesUpdate: (msgs) => {
          state.messages = msgs;
        },
        checkBudget: (step) =>
          checkSpendBudget({
            userId,
            botId,
            runId,
            step: Math.max(step, state.stepCounter),
            runCostUsd: state.costUsd,
            runTokens: state.inputTokens + state.outputTokens,
            costEstimated: state.costEstimated,
          }),
        executeTool: async ({ callId, name, args, step }) => {
          const seq = ++state.stepCounter;
          const stepId = newId('stp');
          const rowSeq = toolRowByCallId.get(callId) ?? null;

          // Structural Supervised Dry-Run interception: ZERO external/persistent mutations ever fire!
          if (state.isDryRun && shouldSimulateInDryRun(name)) {
            const sim = simulateDryRunToolCall({
              userId,
              botId,
              toolName: name,
              args,
              taintLevel: state.taintLevel,
            });
            state.simulatedActions = state.simulatedActions ?? [];
            state.simulatedActions.push(sim.action);
            db.prepare(
              `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,result_summary,result_output,dispatch_state,taint_level,duration_ms,created_at)
               VALUES (?,?,?,?,?,?,'Dry-run simulated',?,'completed',?,0,?)`,
            ).run(stepId, runId, seq, callId, name, formatFullArgsJson(args), clipOutput(sim.modelOutput), state.taintLevel, now());
            patchToolCallRow(botId, rowSeq, { status: 'done', summary: `Simulated (${sim.action.category})` });
            return {
              status: 'done',
              output: sim.modelOutput,
              summary: `Simulated (${sim.action.category})`,
              durationMs: 0,
              taintLevel: 0,
            };
          }

          const pol = evaluatePolicy({ userId, botId, toolName: name, args, taintLevel: state.taintLevel });

          if (pol.decision === 'block') {
            db.prepare(
              `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,result_summary,result_output,dispatch_state,taint_level,duration_ms,created_at)
               VALUES (?,?,?,?,?,?,'Blocked by policy','Action blocked by policy.','denied',?,0,?)`,
            ).run(stepId, runId, seq, callId, name, formatFullArgsJson(args), state.taintLevel, now());
            state.approvalDenials++;
            patchToolCallRow(botId, rowSeq, { status: 'denied', summary: 'Blocked by policy' });
            return { status: 'denied', output: 'This action is blocked by user policy. Do not retry.', summary: 'Blocked', durationMs: 0, taintLevel: 0 };
          }

          if (pol.decision === 'ask') {
            db.prepare(
              `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,taint_level,created_at)
               VALUES (?,?,?,?,?,?,'awaiting_approval',?,?)`,
            ).run(stepId, runId, seq, callId, name, formatFullArgsJson(args), state.taintLevel, now());

            const { approvalId } = await createDurableApproval({
              userId,
              botId,
              runId,
              stepId,
              callId,
              toolName: name,
              args,
              rowSeq,
              taintLevel: state.taintLevel,
              matterId: state.matterId,
            });
            state.pendingCalls.push({ callId, stepId, toolName: name, args, approvalId, rowSeq });
            return { status: 'paused', output: '', durationMs: 0, taintLevel: 0, approvalId };
          }

          // Commit 'dispatched' BEFORE invoking tool for crash-safe idempotency
          db.prepare(
            `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,taint_level,created_at)
             VALUES (?,?,?,?,?,?,'dispatched',?,?)`,
          ).run(stepId, runId, seq, callId, name, formatFullArgsJson(args), state.taintLevel, now());

          const t0 = Date.now();
          try {
            const ctx: ToolCtx = {
              userId,
              botId,
              runId,
              delegationBatchId: `delb_${runId}_s${step}`,
              enqueueBotMessage: (fromId, toId, txt, d) => {
                const from = getBotRow(fromId);
                appendRow(
                  toId,
                  'message',
                  { type: 'message', role: 'user', text: txt, from: { kind: 'bot', id: fromId, name: from.name } },
                  { matterId: state.matterId },
                );
                void enqueueRun(toId, {
                  type: 'bot',
                  fromBotId: fromId,
                  fromName: from.name,
                  text: txt,
                  depth: d,
                  sourceTaint: state.taintLevel,
                  ...(state.matterId ? { matterId: state.matterId } : {}),
                });
              },
              enqueueRoomTrigger: (toId, trig) => {
                void enqueueRun(toId, state.matterId ? { ...trig, matterId: state.matterId } : trig);
              },
              enqueueDelegation: (toId, trig) => {
                void enqueueRun(toId, state.matterId ? { ...trig, matterId: state.matterId } : trig);
              },
              depth: state.depth,
              taintLevel: state.taintLevel,
            };
            const r = await runConcreteTool(ctx, name, args, { matterId: state.matterId });
            // Persist full CanLII / A2AJ authority text into matter_citations + evidence/authorities/ BEFORE 16KB clipOutput!
            if (state.matterId && r.ok && isCanlawOrCanliiTool(name)) {
              try {
                captureCanliiToolOutput({
                  matterId: state.matterId,
                  runId,
                  stepId,
                  toolName: name,
                  args,
                  rawOutput: r.output,
                });
              } catch { /* non-fatal citation capture */ }
            }
            if ((name === 'create_skill' || name === 'update_skill') && r.ok) {
              const skName = typeof (args as any)?.new_name === 'string' && (args as any).new_name.trim()
                ? (args as any).new_name.trim()
                : typeof (args as any)?.name === 'string'
                  ? (args as any).name.trim()
                  : '';
              if (skName && !state.usedSkills.includes(skName)) state.usedSkills.push(skName);
            }
            const durationMs = Date.now() - t0;
            const outTaint = outputTaintForTool(name);
            state.taintLevel = escalateTaint(state.taintLevel, outTaint);
            if (!r.ok) state.toolFailures++;
            if (r.endTurn) state.silent = true;

            const safeOutput = outTaint >= TAINT_EXTERNAL_UNTRUSTED ? fenceUntrustedData(name, r.output) : r.output;
            db.prepare("UPDATE run_steps SET dispatch_state=?, result_summary=?, result_output=?, taint_level=?, duration_ms=? WHERE id=?")
              .run(r.ok ? 'completed' : 'error', r.summary ?? null, clipOutput(r.output), state.taintLevel, durationMs, stepId);
            patchToolCallRow(botId, rowSeq, { status: r.ok ? 'done' : 'error', summary: r.summary });

            return {
              status: r.ok ? 'done' : 'error',
              output: safeOutput,
              summary: r.summary,
              durationMs,
              taintLevel: outTaint,
              endTurn: r.endTurn,
            };
          } catch (e: any) {
            const durationMs = Date.now() - t0;
            const msg = String(e?.message ?? e);
            state.toolFailures++;
            db.prepare("UPDATE run_steps SET dispatch_state='error', result_summary=?, result_output=?, duration_ms=? WHERE id=?")
              .run(msg.slice(0, 200), clipOutput(msg), durationMs, stepId);
            patchToolCallRow(botId, rowSeq, { status: 'error', summary: msg.slice(0, 200) });
            return { status: 'error', output: `Tool error: ${msg}`, summary: msg.slice(0, 200), durationMs, taintLevel: 0 };
          }
        },
      });

      for await (const ev of stream) {
        switch (ev.type) {
          case 'text_delta': {
            if (state.silent) break;
            const piece = text ? ev.text : ev.text.trimStart();
            if (!piece) break;
            text += piece;
            wroteText = true;
            if (!meta.isRoutine && (msgSeq === null || Date.now() - lastFlush > 120)) {
              if (msgSeq === null) setLive(botId, { activity: { kind: 'working', since: now() } });
              flush(true);
            }
            break;
          }
          case 'reasoning_delta': {
            const line = ev.text.trim().split('\n').pop()?.slice(0, 84);
            if (line) setLive(botId, { caption: line });
            break;
          }
          case 'tool_start': {
            closeMessage();
            const act = activityFor(ev.name);
            if (!meta.isRoutine) {
              const row = appendRow(
                botId,
                'tool-call',
                {
                  type: 'tool-call',
                  callId: ev.callId,
                  name: ev.name,
                  label: act.label,
                  status: 'running',
                  args: ev.args,
                } satisfies ToolCallBody,
                { matterId: state.matterId },
              );
              toolRowByCallId.set(ev.callId, row.seq);
            }
            const kind: ActivityKind = ev.name === 'send_to_bot' ? 'messaging_named' : act.kind;
            setLive(botId, { isRunning: true, activity: { kind, detail: act.detail, since: now() }, steps: state.stepCounter + 1, caption: null });
            break;
          }
          case 'tool_result': {
            state.taintLevel = escalateTaint(state.taintLevel, ev.taintLevel);
            const rowSeq = toolRowByCallId.get(ev.callId) ?? null;
            if (rowSeq !== null) {
              const rowStatus: ToolCallBody['status'] =
                ev.status === 'paused'
                  ? 'awaiting-approval'
                  : ev.status === 'denied'
                    ? 'denied'
                    : ev.status === 'error'
                      ? 'error'
                      : 'done';
              patchToolCallRow(botId, rowSeq, {
                status: rowStatus,
                ...(ev.summary ? { summary: ev.summary } : {}),
              });
            }
            if (ev.status !== 'paused') {
              setLive(botId, { activity: { kind: 'thinking', since: now() } });
              void captureAutoKeyframe(runId, botId, state.stepCounter, ev.summary ?? `Step #${state.stepCounter}`).catch(() => {});
            }
            break;
          }
          case 'cli_session': {
            state.cliSessionId = ev.sessionId;
            break;
          }
          case 'usage': {
            state.inputTokens += ev.inputTokens;
            state.outputTokens += ev.outputTokens;
            state.cacheReadTokens += ev.cacheReadTokens;
            state.cacheWriteTokens += ev.cacheWriteTokens;
            state.costUsd += ev.costUsd;
            if (ev.estimated) state.costEstimated = true;
            db.prepare('UPDATE bots SET context_used_tokens=?, context_window=? WHERE id=?')
              .run(ev.inputTokens + ev.outputTokens, currentRoute.contextWindow || 128_000, botId);
            break;
          }
          case 'compacted': {
            db.prepare('UPDATE bots SET context_used_tokens=?, context_window=? WHERE id=?')
              .run(ev.usedTokens, ev.contextWindow, botId);
            break;
          }
          case 'paused_for_approval': {
            closeMessage();
            finalStatus = 'waiting_approval';
            const pausedRowSeq = toolRowByCallId.get(ev.callId) ?? null;
            if (pausedRowSeq !== null) {
              patchToolCallRow(botId, pausedRowSeq, { status: 'awaiting-approval' });
            }

            // Reconcile against any existing checkpoint (e.g. CLI segment already checkpointed and resolved by resolveApprovalCas)
            // and any early approvals resolved during a parallel batch before run_checkpoints existed.
            const cpPrep = await withRunCheckpointLock(runId, async () => {
              const existingCp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(runId) as any;
              const freshRun = db.prepare('SELECT status FROM runs WHERE id=?').get(runId) as any;

              // If CLI checkpoint was already committed and subsequently consumed/cleared, or run is already terminal, skip.
              if (
                (state.cliCheckpointCommitted && !existingCp) ||
                (freshRun && freshRun.status !== 'running' && freshRun.status !== 'waiting_approval')
              ) {
                return {
                  skipWaitUpdate: true,
                  earlyApproved: [] as {
                    approvalId: string;
                    callId: string;
                    stepId: string;
                    toolName: string;
                    rowSeq: number | null;
                    execArgs: unknown;
                  }[],
                  allResolvedAlready: false,
                  alreadyResumedByCas: true,
                  anyDenied: false,
                };
              }

              let existingPending: PendingCallRecord[] = [];
              let existingMessages: RuntimeMessage[] = [];
              if (existingCp) {
                try { existingPending = JSON.parse(existingCp.pending_calls_json ?? '[]'); } catch { /* empty */ }
                try { existingMessages = JSON.parse(existingCp.messages_json ?? '[]'); } catch { /* empty */ }
                state.taintLevel = Math.max(state.taintLevel, Number(existingCp.taint_level ?? 0)) as TaintLevel;
              }

              const existingByApprovalId = new Map(existingPending.map((p) => [p.approvalId, p]));
              const mergedPendingMap = new Map<string, PendingCallRecord>(existingPending.map((p) => [p.approvalId, p]));
              for (const p of state.pendingCalls) {
                if (!mergedPendingMap.has(p.approvalId)) {
                  mergedPendingMap.set(p.approvalId, p);
                }
              }
              const mergedPending = [...mergedPendingMap.values()];
              const baseMessages = existingCp && existingMessages.length > 0 ? [...existingMessages] : [...state.messages];

              // If an existing checkpoint already has every call resolved, resolveApprovalCas already executed & triggered resume!
              const existingAllResolved =
                Boolean(existingCp) &&
                existingPending.length > 0 &&
                existingPending.every((p) => p.resolved) &&
                mergedPending.length === existingPending.length;
              if (existingAllResolved) {
                if (state.cliSessionId && !existingCp.cli_session_id) {
                  db.prepare('UPDATE run_checkpoints SET cli_session_id=COALESCE(cli_session_id, ?), updated_at=? WHERE run_id=?')
                    .run(state.cliSessionId, now(), runId);
                }
                return {
                  skipWaitUpdate: false,
                  earlyApproved: [] as {
                    approvalId: string;
                    callId: string;
                    stepId: string;
                    toolName: string;
                    rowSeq: number | null;
                    execArgs: unknown;
                  }[],
                  allResolvedAlready: false,
                  alreadyResumedByCas: true,
                  anyDenied: existingPending.some((p) => p.status === 'denied'),
                };
              }

              const earlyApproved: {
                approvalId: string;
                callId: string;
                stepId: string;
                toolName: string;
                rowSeq: number | null;
                execArgs: unknown;
              }[] = [];

              for (const p of mergedPending) {
                const existing = existingByApprovalId.get(p.approvalId);
                if (existing?.resolved || p.resolved) {
                  p.resolved = true;
                  p.status = existing?.status ?? p.status;
                  p.output = existing?.output ?? p.output;
                  continue;
                }

                const apRow = db.prepare('SELECT status, edited_args_json FROM approvals WHERE id=?').get(p.approvalId) as any;
                if (!apRow || apRow.status === 'pending') continue;

                const stepRow = p.stepId
                  ? (db.prepare('SELECT dispatch_state FROM run_steps WHERE id=?').get(p.stepId) as any)
                  : null;
                if (stepRow && stepRow.dispatch_state !== 'awaiting_approval') {
                  // Already dispatched/completed/denied by resolveApprovalCas
                  continue;
                }

                if (apRow.status === 'denied' || apRow.status === 'expired') {
                  p.resolved = true;
                  p.status = 'denied';
                  p.output = 'The user declined this action. Do not retry it.';
                  if (p.stepId) {
                    db.prepare("UPDATE run_steps SET dispatch_state='denied', result_summary='Not allowed', result_output=? WHERE id=?")
                      .run(p.output, p.stepId);
                  }
                  patchToolCallRow(botId, p.rowSeq, { status: 'denied', summary: 'Not allowed' });
                  baseMessages.push({ role: 'tool', toolCallId: p.callId, toolName: p.toolName, content: p.output });
                } else if (apRow.status === 'allowed' || apRow.status === 'always') {
                  let execArgs = p.args;
                  if (apRow.edited_args_json) {
                    try { execArgs = JSON.parse(apRow.edited_args_json); } catch { /* keep original args */ }
                  }
                  if (p.stepId) {
                    db.prepare("UPDATE run_steps SET dispatch_state='dispatched', args_json=? WHERE id=?")
                      .run(formatFullArgsJson(execArgs), p.stepId);
                  }
                  earlyApproved.push({
                    approvalId: p.approvalId,
                    callId: p.callId,
                    stepId: p.stepId,
                    toolName: p.toolName,
                    rowSeq: p.rowSeq,
                    execArgs,
                  });
                }
              }

              state.pendingCalls = mergedPending;
              state.messages = baseMessages;
              persistCheckpoint(state, currentRoute.runtimeId);
              return {
                skipWaitUpdate: false,
                earlyApproved,
                allResolvedAlready: mergedPending.length > 0 && mergedPending.every((p) => p.resolved),
                alreadyResumedByCas: false,
                anyDenied: mergedPending.some((p) => p.status === 'denied'),
              };
            });

            if (cpPrep.skipWaitUpdate) {
              break;
            }

            let shouldResumeAfterEarly = !cpPrep.alreadyResumedByCas && cpPrep.allResolvedAlready;
            let anyDeniedAfterEarly = cpPrep.anyDenied;

            if (cpPrep.earlyApproved.length > 0) {
              const earlyResults: {
                approvalId: string;
                callId: string;
                toolName: string;
                status: 'done' | 'error';
                output: string;
              }[] = [];

              for (const item of cpPrep.earlyApproved) {
                patchToolCallRow(botId, item.rowSeq, { status: 'running' });
                const t0 = Date.now();
                try {
                  const ctx: ToolCtx = {
                    userId,
                    botId,
                    enqueueBotMessage: (fromId, toId, txt, d) => {
                      const from = getBotRow(fromId);
                      appendRow(
                        toId,
                        'message',
                        { type: 'message', role: 'user', text: txt, from: { kind: 'bot', id: fromId, name: from.name } },
                        { matterId: state.matterId },
                      );
                      void enqueueRun(toId, {
                        type: 'bot',
                        fromBotId: fromId,
                        fromName: from.name,
                        text: txt,
                        depth: d,
                        sourceTaint: state.taintLevel,
                        ...(state.matterId ? { matterId: state.matterId } : {}),
                      });
                    },
                    enqueueRoomTrigger: (toId, trig) => {
                      void enqueueRun(toId, state.matterId ? { ...trig, matterId: state.matterId } : trig);
                    },
                    enqueueDelegation: (toId, trig) => {
                      void enqueueRun(toId, state.matterId ? { ...trig, matterId: state.matterId } : trig);
                    },
                    runId,
                    delegationBatchId: `delb_${runId}_early`,
                    depth: state.depth,
                    taintLevel: state.taintLevel,
                  };
                  const res = await runConcreteTool(ctx, item.toolName, item.execArgs, { matterId: state.matterId });
                  const durationMs = Date.now() - t0;
                  if (state.matterId && res.ok && isCanlawOrCanliiTool(item.toolName)) {
                    try {
                      captureCanliiToolOutput({
                        matterId: state.matterId,
                        runId,
                        stepId: item.stepId ?? null,
                        toolName: item.toolName,
                        args: item.execArgs,
                        rawOutput: res.output,
                      });
                    } catch { /* non-fatal citation capture */ }
                  }
                  if (item.stepId) {
                    db.prepare("UPDATE run_steps SET dispatch_state=?, result_summary=?, result_output=?, duration_ms=? WHERE id=?")
                      .run(res.ok ? 'completed' : 'error', res.summary ?? null, clipOutput(res.output), durationMs, item.stepId);
                  }
                  patchToolCallRow(botId, item.rowSeq, { status: res.ok ? 'done' : 'error', summary: res.summary });
                  earlyResults.push({
                    approvalId: item.approvalId,
                    callId: item.callId,
                    toolName: item.toolName,
                    status: res.ok ? 'done' : 'error',
                    output: res.output,
                  });
                } catch (e: any) {
                  const msg = String(e?.message ?? e);
                  const errOut = `Tool error: ${msg}`;
                  if (item.stepId) {
                    db.prepare("UPDATE run_steps SET dispatch_state='error', result_summary=?, result_output=?, duration_ms=? WHERE id=?")
                      .run(msg.slice(0, 200), clipOutput(errOut), Date.now() - t0, item.stepId);
                  }
                  patchToolCallRow(botId, item.rowSeq, { status: 'error', summary: msg.slice(0, 200) });
                  earlyResults.push({
                    approvalId: item.approvalId,
                    callId: item.callId,
                    toolName: item.toolName,
                    status: 'error',
                    output: errOut,
                  });
                }
              }

              const committedEarly = await withRunCheckpointLock(runId, async () => {
                const cp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(runId) as any;
                if (!cp) return { allDone: false, anyDenied: false };
                let pendingCalls: PendingCallRecord[] = [];
                let messages: RuntimeMessage[] = [];
                try { pendingCalls = JSON.parse(cp.pending_calls_json ?? '[]'); } catch { /* empty */ }
                try { messages = JSON.parse(cp.messages_json ?? '[]'); } catch { /* empty */ }
                let nextTaint = (cp.taint_level ?? 0) as TaintLevel;

                for (const er of earlyResults) {
                  const target = pendingCalls.find((p) => p.approvalId === er.approvalId);
                  if (!target || target.resolved) continue;
                  target.resolved = true;
                  target.status = er.status;
                  target.output = er.output;
                  const outTaint = outputTaintForTool(er.toolName);
                  const content = outTaint >= TAINT_EXTERNAL_UNTRUSTED
                    ? fenceUntrustedData(er.toolName, er.output)
                    : er.output;
                  messages.push({ role: 'tool', toolCallId: er.callId, toolName: er.toolName, content });
                  nextTaint = escalateTaint(nextTaint, outTaint);
                  if (target.stepId) {
                    db.prepare('UPDATE run_steps SET taint_level=MAX(COALESCE(taint_level,0), ?) WHERE id=?')
                      .run(nextTaint, target.stepId);
                  }
                }

                state.taintLevel = escalateTaint(state.taintLevel, nextTaint);
                db.prepare('UPDATE run_checkpoints SET messages_json=?, pending_calls_json=?, taint_level=?, updated_at=? WHERE run_id=?')
                  .run(JSON.stringify(messages), JSON.stringify(pendingCalls), nextTaint, now(), runId);
                return {
                  allDone: pendingCalls.length > 0 && pendingCalls.every((p) => p.resolved),
                  anyDenied: pendingCalls.some((p) => p.status === 'denied'),
                };
              });

              shouldResumeAfterEarly = committedEarly.allDone;
              anyDeniedAfterEarly = committedEarly.anyDenied;
            }

            db.prepare(
              `UPDATE runs SET status='waiting_approval', taint_level=?, served_provider=?, served_model=?,
                 input_tokens=?, output_tokens=?, cache_read_tokens=?, cache_write_tokens=?, cost_usd=?, cost_estimated=?, steps=?
               WHERE id=?`,
            ).run(
              state.taintLevel,
              currentRoute.providerId,
              currentRoute.modelId,
              state.inputTokens,
              state.outputTokens,
              state.cacheReadTokens,
              state.cacheWriteTokens,
              state.costUsd,
              state.costEstimated ? 1 : 0,
              state.stepCounter,
              runId,
            );
            emitRunUpdate(userId, botId, runId, 'waiting_approval');
            if (shouldResumeAfterEarly) {
              void resumeCheckpointedRun(runId, { denied: anyDeniedAfterEarly });
            }
            break;
          }
          case 'completed': {
            closeMessage();
            finalStatus = 'completed';
            if (ev.finalText && !wroteText && !state.silent && !meta.isRoutine) {
              const guardedFinal = applyLegalGuardOnText(ev.finalText);
              const citationAudit = guardedFinal.citationAudit;
              appendRow(
                botId,
                'message',
                {
                  type: 'message',
                  role: 'assistant',
                  text: guardedFinal.text,
                  streaming: false,
                  ...(citationAudit && citationAudit.length > 0 ? { citationAudit } : {}),
                },
                { matterId: state.matterId },
              );
              db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(botId);
              wroteText = true;
            }
            if (meta.isRoutine && state.routineRunId) {
              const summary = (ev.finalText || text || 'Completed cleanly.').trim().slice(0, 600);
              db.prepare("UPDATE routine_runs SET status='completed', summary=?, dm_notified=?, finished_at=? WHERE id=?")
                .run(summary, state.silent ? 0 : 1, now(), state.routineRunId);
              if (!state.silent && summary) {
                const rName = meta.trigger?.type === 'routine' ? meta.trigger.name : 'Routine';
                appendRow(
                  botId,
                  'event',
                  { type: 'event', event: 'routine-run', text: `${rName}: ${summary.slice(0, 260)}`, ref: state.routineRunId },
                  { matterId: state.matterId },
                );
                db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(botId);
              }
            }
            break;
          }
          case 'failed': {
            if (ev.quotaExhausted && currentRoute.fallback && attempt === 0) {
              const fb = currentRoute.fallback;
              const fbMatter = state.matterId ? getMatterById(state.matterId) : null;
              const fbCheck = assertPrivacyTierModelRoute(userId, fbMatter, fb);
              if (fbCheck.allowed) {
                shouldFallback = true;
                state.retries++;
                currentRoute = { ...fb };
                (currentRoute as any).disablePromptCache = fbCheck.disablePromptCache;
                if (!meta.isRoutine) {
                  appendRow(
                    botId,
                    'notice',
                    {
                      type: 'notice',
                      text: `Switched to fallback provider ${fb.providerId} (${fb.modelId}) after rate limit.`,
                      tone: 'info',
                    },
                    { matterId: state.matterId },
                  );
                }
                break;
              }
            }
            closeMessage();
            finalStatus = state.ctrl.signal.aborted ? 'cancelled' : 'failed';
            finalError = ev.error;
            if (!meta.isRoutine) {
              appendRow(
                botId,
                'notice',
                {
                  type: 'notice',
                  text: finalStatus === 'cancelled' ? 'Stopped.' : `Run failed: ${ev.error}`,
                  tone: finalStatus === 'cancelled' ? 'info' : 'error',
                },
                { matterId: state.matterId },
              );
            }
            break;
          }
        }
      }

      if (!shouldFallback) break;
    }
  } catch (e: any) {
    closeMessage();
    finalStatus = state.ctrl.signal.aborted ? 'cancelled' : 'failed';
    finalError = String(e?.message ?? e);
    if (!meta.isRoutine) {
      appendRow(
        botId,
        'notice',
        {
          type: 'notice',
          text: finalStatus === 'cancelled' ? 'Stopped.' : `Something went wrong: ${finalError}`,
          tone: finalStatus === 'cancelled' ? 'info' : 'error',
        },
        { matterId: state.matterId },
      );
    }
  } finally {
    closeMessage();
    if (activeRuns.get(botId) === state) activeRuns.delete(botId);
    activeRunsById.delete(runId);

    if (finalStatus !== 'waiting_approval') {
      const finishedAt = now();
      if (finalStatus === 'failed' || finalStatus === 'cancelled') {
        for (const seq of toolRowByCallId.values()) {
          const row = getRow(botId, seq);
          if (row?.body.type === 'tool-call' && row.body.status === 'running') {
            patchToolCallRow(botId, seq, {
              status: 'error',
              summary: finalStatus === 'cancelled' ? 'Stopped' : 'Did not finish',
            });
          }
        }
      }
      db.prepare(
        `UPDATE runs SET status=?, taint_level=?, served_provider=?, served_model=?,
           input_tokens=?, output_tokens=?, cache_read_tokens=?, cache_write_tokens=?,
           cost_usd=?, cost_estimated=?, steps=?, error=?, finished_at=?
         WHERE id=?`,
      ).run(
        finalStatus,
        state.taintLevel,
        currentRoute.providerId,
        currentRoute.modelId,
        state.inputTokens,
        state.outputTokens,
        state.cacheReadTokens,
        state.cacheWriteTokens,
        state.costUsd,
        state.costEstimated ? 1 : 0,
        state.stepCounter,
        finalError,
        finishedAt,
        runId,
      );
      if (state.routineRunId && finalStatus !== 'completed') {
        db.prepare('UPDATE routine_runs SET status=?, summary=?, finished_at=? WHERE id=?')
          .run(finalStatus, finalError?.slice(0, 300) ?? finalStatus, finishedAt, state.routineRunId);
      }
      if (state.isDryRun && state.routineId) {
        recordRoutineDryRun({
          userId,
          botId,
          routineId: state.routineId,
          routineName: state.routineName || 'Routine',
          runId,
          estimatedCostUsd: state.costUsd,
          simulatedActions: state.simulatedActions ?? [],
          ok: finalStatus === 'completed',
          error: finalError,
        });
      } else if (meta.isRoutine && state.routineId) {
        recordRoutineReliabilityOutcome({
          userId,
          botId,
          routineId: state.routineId,
          runId,
          ok: finalStatus === 'completed',
          error: finalError,
        });
      }
      if (state.delegationId) {
        const finalMsg = [...state.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim())?.content || text || finalError || '(completed)';
        settleDelegation({
          delegationId: state.delegationId,
          childRunId: runId,
          ok: finalStatus === 'completed',
          outputText: finalMsg,
          taintLevel: state.taintLevel,
          enqueue: (targetBotId, trig) => {
            void enqueueRun(targetBotId, trig);
          },
        });
      }
      db.prepare('DELETE FROM run_checkpoints WHERE run_id=?').run(runId);
      // Persist DVR Replay & Fork snapshot for completed/failed runs (pruned by retention sweep)
      saveRunSnapshot(runId, state.messages, state.taintLevel);

      // Export pre-redacted NDJSON spool for Ali Memory self-evolution pipeline
      const spoolTurns: SpoolTurn[] = state.messages.slice(-30).map((m) => ({
        role: m.role,
        text: m.content,
        ...(m.toolName ? { toolName: m.toolName } : {}),
      }));
      const runMeta = db.prepare('SELECT trigger_kind FROM runs WHERE id=?').get(runId) as { trigger_kind?: string } | undefined;
      writeRunSpool({
        run_id: runId,
        bot_id: botId,
        matter_id: state.matterId,
        trigger_kind: String(runMeta?.trigger_kind ?? (meta.isRoutine ? 'routine' : 'user')),
        status: finalStatus,
        served_provider: currentRoute.providerId,
        served_model: currentRoute.modelId,
        started_at: state.startedAt,
        finished_at: finishedAt,
        turns: spoolTurns,
        tool_failures: state.toolFailures,
        retries: state.retries,
        take_control_interventions: state.takeControlInterventions,
        draft_card_edits: state.draftCardEdits,
        approval_denials: state.approvalDenials,
        used_skills: state.usedSkills,
      });

      setLive(botId, { isRunning: false, activity: null, awaiting: null, startedAt: null, caption: null });
      emitRunUpdate(userId, botId, runId, finalStatus, finalError ?? undefined);
      if (finalStatus === 'completed' && meta.trigger?.type === 'system' && meta.trigger.text.startsWith('[check-in]')) {
        noteCheckinOutcome(userId, wroteText && !state.silent);
      }
    }
    emitBot(botId);
  }
}
