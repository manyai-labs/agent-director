import { db, now } from '../db.js';
import { botDailySpendUsd, evaluatePolicy, recordAudit, TAINT_UNTAINTED } from '../policy/broker.js';
import { resolveModelRoute } from '../providers/registry.js';
import { instructionsFor } from '../agent/prompt.js';
import { findBotSkill } from '../agent/skills.js';
import { appendRow, getBotRow, listBots } from '../store.js';
import { checkCatalogUpdateSummaryForBot, redactExportSecrets } from '../catalog/markdown.js';
import { runtimeFor } from './runtime-registry.js';
import { buildUnifiedTools, runConcreteTool } from './run-tools.js';
import { shouldSimulateInDryRun, simulateDryRunToolCall, type SimulatedAction } from './dry-run.js';
import { reconstructForkState } from './dvr.js';
import type { BotScorecard } from '../types.js';
import type { RuntimeMessage, TaintLevel } from './types.js';

/**
 * Wildcard Moat — Fleet Reliability Scorecards, Secret-Redacted Verified Run Receipts,
 * DVR Shadow-Replay Eval Twin, and Director Self-Healing for Circuit-Broken Routines.
 */

function median(nums: number[]): number {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

export function computeBotScorecard(botId: string, periodDays = 30): BotScorecard | null {
  const bot = getBotRow(botId);
  if (!bot || bot.kind === 'room') return null;

  const since = now() - periodDays * 24 * 3600_000;
  const runs = db
    .prepare(
      `SELECT id, status, cost_usd, steps
       FROM runs
       WHERE bot_id=? AND started_at >= ?
       ORDER BY started_at DESC`,
    )
    .all(botId, since) as { id: string; status: string; cost_usd: number; steps: number }[];

  const totalRuns = runs.length;
  const completedRuns = runs.filter((r) => r.status === 'completed').length;
  const failedRuns = runs.filter((r) => r.status === 'failed' || r.status === 'indeterminate').length;
  const terminalRuns = completedRuns + failedRuns;
  const passRate = terminalRuns > 0 ? Math.round((completedRuns / terminalRuns) * 1000) / 10 : 0;

  const costs = runs.map((r) => Number(r.cost_usd ?? 0)).filter((c) => Number.isFinite(c) && c >= 0);
  const totalCostUsd = Number(costs.reduce((acc, c) => acc + c, 0).toFixed(4));
  const medianCostUsd = Number(median(costs).toFixed(4));
  const todayCostUsd = Number(botDailySpendUsd(botId).toFixed(4));

  const aprStats = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status='denied' THEN 1 ELSE 0 END) AS denials,
         SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN edited_args_json IS NOT NULL AND edited_args_json <> '' THEN 1 ELSE 0 END) AS edited,
         SUM(CASE WHEN status IN ('allowed','always') THEN 1 ELSE 0 END) AS approved
       FROM approvals
       WHERE bot_id=? AND created_at >= ?`,
    )
    .get(botId, since) as any;

  const approvalDenials = Number(aprStats?.denials ?? 0);
  const pendingApprovals = Number(aprStats?.pending ?? 0);
  const approvedTotal = Number(aprStats?.approved ?? 0);
  const editedTotal = Number(aprStats?.edited ?? 0);
  const draftEditRate = approvedTotal > 0 ? Math.round((editedTotal / approvedTotal) * 1000) / 10 : 0;

  const brokenRow = db
    .prepare("SELECT COUNT(*) AS n FROM routines WHERE bot_id=? AND lifecycle_state='circuit_broken'")
    .get(botId) as { n: number };
  const circuitBrokenRoutines = Number(brokenRow?.n ?? 0);

  let healthTier: BotScorecard['healthTier'] = 'unverified';
  if (circuitBrokenRoutines > 0 || (terminalRuns >= 3 && passRate < 75)) {
    healthTier = 'degraded';
  } else if (terminalRuns >= 5 && passRate >= 90 && approvalDenials <= 2) {
    healthTier = 'verified';
  } else if (terminalRuns >= 1 && passRate >= 75) {
    healthTier = 'healthy';
  }

  const catalogStatus = checkCatalogUpdateSummaryForBot(bot);

  return {
    botId: bot.id,
    botName: bot.name,
    role: bot.label || '',
    periodDays,
    totalRuns,
    completedRuns,
    failedRuns,
    passRate,
    medianCostUsd,
    totalCostUsd,
    todayCostUsd,
    maxDailySpendUsd: typeof bot.max_daily_spend_usd === 'number' ? bot.max_daily_spend_usd : null,
    draftEditRate,
    approvalDenials,
    circuitBrokenRoutines,
    pendingApprovals,
    healthTier,
    sourceCatalogSlug: catalogStatus.sourceCatalogSlug,
    catalogUpdateAvailable: catalogStatus.catalogUpdateAvailable,
    catalogUpstreamVersion: catalogStatus.catalogUpstreamVersion,
  };
}

export function computeFleetHealth(userId: string, periodDays = 7): {
  summary: {
    totalBots: number;
    verifiedBots: number;
    degradedBots: number;
    totalTodayUsd: number;
    circuitBrokenRoutines: number;
    pendingApprovals: number;
    activeDelegations: number;
    availableCatalogUpdates: number;
    lastCatalogSyncAt: number | null;
  };
  scorecards: BotScorecard[];
} {
  const bots = listBots(userId).filter((b) => b.kind !== 'room');
  const scorecards = bots
    .map((b) => computeBotScorecard(b.id, periodDays))
    .filter((s): s is BotScorecard => Boolean(s));

  const activeDelegations = (
    db
      .prepare("SELECT COUNT(*) AS n FROM delegations WHERE user_id=? AND status IN ('pending','running')")
      .get(userId) as { n: number }
  ).n;

  const syncRow = db
    .prepare('SELECT MAX(last_synced_at) AS ts FROM catalog_sync_state')
    .get() as { ts?: number | null } | undefined;

  return {
    summary: {
      totalBots: scorecards.length,
      verifiedBots: scorecards.filter((s) => s.healthTier === 'verified').length,
      degradedBots: scorecards.filter((s) => s.healthTier === 'degraded').length,
      totalTodayUsd: Number(scorecards.reduce((acc, s) => acc + s.todayCostUsd, 0).toFixed(4)),
      circuitBrokenRoutines: scorecards.reduce((acc, s) => acc + s.circuitBrokenRoutines, 0),
      pendingApprovals: scorecards.reduce((acc, s) => acc + s.pendingApprovals, 0),
      activeDelegations,
      availableCatalogUpdates: scorecards.filter((s) => s.catalogUpdateAvailable).length,
      lastCatalogSyncAt: syncRow?.ts ? Number(syncRow.ts) : null,
    },
    scorecards,
  };
}

/** Build a secret-redacted Markdown Verified Run Receipt for `bots/*.md` export / `botdirectory.ai` publish. */
export function buildVerifiedReceiptMarkdown(botId: string, periodDays = 30): string {
  const sc = computeBotScorecard(botId, periodDays);
  if (!sc) return '';
  const uneditedRate = Math.max(0, Math.round((100 - sc.draftEditRate) * 10) / 10);
  const badge =
    sc.healthTier === 'verified'
      ? 'VERIFIED'
      : sc.healthTier === 'healthy'
        ? 'HEALTHY'
        : sc.healthTier === 'degraded'
          ? 'NEEDS ATTENTION'
          : 'NEW / UNVERIFIED';
  const lines = [
    `## Verified Run Receipt (Chief of Staff)`,
    ``,
    `- **Status:** \`${badge}\` (${periodDays}-day execution telemetry, secret-redacted)`,
    `- **Completed Runs:** ${sc.completedRuns}/${sc.totalRuns} (${sc.passRate}% pass rate)`,
    `- **Median Cost / Run:** $${sc.medianCostUsd.toFixed(4)} USD`,
    `- **Unedited Approval Rate:** ${uneditedRate}% (${sc.approvalDenials} denied approvals)`,
    `- **Safety Posture:** PolicyBroker 4-level taint lattice · Supervised dry-run gated`,
  ];
  return redactExportSecrets(lines.join('\n'));
}

// ---------- DVR Shadow-Replay Eval Twin ----------

export interface ShadowReplayTurnResult {
  sourceRunId: string;
  baselineStatus: string;
  baselineCostUsd: number;
  baselineTools: string[];
  candidateStatus: 'completed' | 'failed';
  candidateCostUsd: number;
  candidateTools: string[];
  simulatedActions: SimulatedAction[];
  toolsAdded: string[];
  toolsRemoved: string[];
  costDeltaUsd: number;
  taintLevel: TaintLevel;
  verdict: 'improved' | 'equivalent' | 'changed' | 'regressed';
  error?: string;
}

export interface ShadowReplayReport {
  botId: string;
  botName: string;
  candidateLabel: string;
  replayedTurns: number;
  overallVerdict: 'pass' | 'review' | 'regression' | 'no_baseline';
  totalCostDeltaUsd: number;
  turns: ShadowReplayTurnResult[];
}

/**
 * DVR Shadow-Replay Eval Twin:
 * Replays the last `maxRuns` completed DVR runs of `botId` in strict `dryRun: true` shadow mode
 * with an overlaid candidate skill or instructions diff — mutating ZERO live DB skills, ZERO live
 * chat rows, and ZERO external services.
 */
export async function runShadowReplayEval(opts: {
  userId: string;
  botId: string;
  candidateLabel: string;
  overlaySkill?: { name: string; description?: string; body: string };
  overlaySkills?: { name: string; description?: string; body: string }[];
  overlayInstructions?: string;
  maxRuns?: number;
}): Promise<ShadowReplayReport> {
  const bot = getBotRow(opts.botId);
  if (!bot || bot.user_id !== opts.userId) {
    throw new Error('Bot not found');
  }
  const user = db.prepare('SELECT id, email, name FROM users WHERE id=?').get(opts.userId) as any;
  const route = user ? await resolveModelRoute(user, bot) : null;
  if (!route) {
    throw new Error('No model provider configured for shadow replay');
  }

  const maxRuns = Math.max(1, Math.min(5, opts.maxRuns ?? 3));
  const baselineRuns = db
    .prepare(
      `SELECT id, status, cost_usd, taint_level
       FROM runs
       WHERE bot_id=? AND user_id=? AND status='completed'
       ORDER BY started_at DESC LIMIT ?`,
    )
    .all(opts.botId, opts.userId, maxRuns) as { id: string; status: string; cost_usd: number; taint_level: number }[];

  if (!baselineRuns.length) {
    return {
      botId: bot.id,
      botName: bot.name,
      candidateLabel: opts.candidateLabel,
      replayedTurns: 0,
      overallVerdict: 'no_baseline',
      totalCostDeltaUsd: 0,
      turns: [],
    };
  }

  const baseInstructions = await instructionsFor(opts.userId, opts.botId);
  const allOverlaySkills = [
    ...(opts.overlaySkill ? [opts.overlaySkill] : []),
    ...(opts.overlaySkills ?? []),
  ];
  const overlayParts: string[] = [baseInstructions];
  if (opts.overlayInstructions) {
    overlayParts.push(`\n## [SHADOW EVAL CANDIDATE INSTRUCTIONS]\n${opts.overlayInstructions}`);
  }
  for (const sk of allOverlaySkills) {
    overlayParts.push(
      `\n## [SHADOW EVAL CANDIDATE SKILL: ${sk.name}]\n` +
        `${sk.description ? `_${sk.description}_\n` : ''}${sk.body}`,
    );
  }
  const shadowSystemPrefix = overlayParts.join('\n');
  const tools = await buildUnifiedTools(opts.userId, opts.botId);
  const rt = runtimeFor(route.runtimeId);

  const turns: ShadowReplayTurnResult[] = [];
  for (const run of baselineRuns) {
    const baselineSteps = db
      .prepare('SELECT tool_name FROM run_steps WHERE run_id=? ORDER BY seq ASC')
      .all(run.id) as { tool_name: string }[];
    const baselineTools = baselineSteps.map((s) => s.tool_name);
    const baselineCostUsd = Number(run.cost_usd ?? 0);

    // Reconstruct the initial user prompt from DVR snapshot (fallback to first user message if no snapshot)
    const fork = reconstructForkState(opts.userId, run.id, 1);
    const seedMessages: RuntimeMessage[] = fork?.messages?.length
      ? fork.messages.filter((m) => m.role === 'user').slice(0, 1)
      : [{ role: 'user', content: `Replay baseline run ${run.id}` }];
    if (!seedMessages.length) {
      seedMessages.push({ role: 'user', content: `Replay baseline run ${run.id}` });
    }

    const simulatedActions: SimulatedAction[] = [];
    const candidateTools: string[] = [];
    let candidateCostUsd = 0;
    let candidateStatus: 'completed' | 'failed' = 'completed';
    let candidateError: string | undefined;
    let taintLevel: TaintLevel = TAINT_UNTAINTED;

    try {
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), 30_000);
      try {
        for await (const ev of rt.runSegment({
          runId: `shadow_${run.id}`,
          botId: opts.botId,
          userId: opts.userId,
          modelRoute: route,
          effort: 'low',
          budgetUsd: 0.5,
          systemPrefix: shadowSystemPrefix,
          dynamicContext: '[SHADOW REPLAY EVAL MODE: Read-only tools run normally; all side-effecting tools are simulated without executing.]',
          messages: seedMessages,
          tools,
          signal: ctrl.signal,
          maxSteps: 6,
          executeTool: async (call) => {
            const t0 = Date.now();
            candidateTools.push(call.name);
            if (shouldSimulateInDryRun(call.name)) {
              const sim = simulateDryRunToolCall({
                userId: opts.userId,
                botId: opts.botId,
                toolName: call.name,
                args: call.args,
                taintLevel,
              });
              simulatedActions.push(sim.action);
              return { status: 'done', output: sim.modelOutput, summary: `Simulated ${call.name}`, durationMs: Date.now() - t0, taintLevel: 0 };
            }
            // Allow strictly read-only tools (plus read_skill serving candidate overlays!)
            if (call.name === 'read_skill' && allOverlaySkills.length) {
              const lookup = String((call.args as any)?.name ?? (call.args as any)?.skill_id ?? '').toLowerCase();
              const matched = lookup ? allOverlaySkills.find((s) => s.name.toLowerCase() === lookup) : undefined;
              if (matched) {
                return {
                  status: 'done',
                  output: JSON.stringify({ ok: true, skill: { ...matched, shadowCandidate: true } }),
                  summary: `Read candidate skill ${matched.name}`,
                  durationMs: Date.now() - t0,
                  taintLevel: 0,
                };
              }
            }
            const pol = evaluatePolicy({
              userId: opts.userId,
              botId: opts.botId,
              toolName: call.name,
              args: call.args,
              taintLevel,
            });
            if (pol.decision !== 'allow') {
              const sim = simulateDryRunToolCall({
                userId: opts.userId,
                botId: opts.botId,
                toolName: call.name,
                args: call.args,
                taintLevel,
              });
              simulatedActions.push(sim.action);
              return { status: 'done', output: sim.modelOutput, summary: `Simulated ${call.name}`, durationMs: Date.now() - t0, taintLevel: 0 };
            }
            const res = await runConcreteTool(
              {
                userId: opts.userId,
                botId: opts.botId,
                enqueueBotMessage: () => {},
                depth: 0,
                taintLevel,
              },
              call.name,
              call.args,
            );
            return { status: res.ok ? 'done' : 'error', output: res.output, summary: res.summary, durationMs: Date.now() - t0, taintLevel: 0 };
          },
          drainInbox: () => [],
          checkBudget: () => ({ allowed: true }),
        })) {
          if (ev.type === 'usage') candidateCostUsd += ev.costUsd;
          if (ev.type === 'failed') {
            candidateStatus = 'failed';
            candidateError = ev.error;
          }
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch (err: any) {
      candidateStatus = 'failed';
      candidateError = String(err?.message ?? err);
    }

    const baseSet = new Set(baselineTools);
    const candSet = new Set(candidateTools);
    const toolsAdded = [...candSet].filter((t) => !baseSet.has(t));
    const toolsRemoved = [...baseSet].filter((t) => !candSet.has(t));
    const costDeltaUsd = Number((candidateCostUsd - baselineCostUsd).toFixed(6));

    let verdict: ShadowReplayTurnResult['verdict'] = 'equivalent';
    if (candidateStatus === 'failed') verdict = 'regressed';
    else if (toolsAdded.length || toolsRemoved.length) verdict = 'changed';
    else if (costDeltaUsd < -0.0005) verdict = 'improved';

    turns.push({
      sourceRunId: run.id,
      baselineStatus: run.status,
      baselineCostUsd,
      baselineTools,
      candidateStatus,
      candidateCostUsd: Number(candidateCostUsd.toFixed(6)),
      candidateTools,
      simulatedActions,
      toolsAdded,
      toolsRemoved,
      costDeltaUsd,
      taintLevel,
      verdict,
      ...(candidateError ? { error: candidateError } : {}),
    });
  }

  const hasRegression = turns.some((t) => t.verdict === 'regressed');
  const hasChanged = turns.some((t) => t.verdict === 'changed');
  const totalCostDeltaUsd = Number(turns.reduce((acc, t) => acc + t.costDeltaUsd, 0).toFixed(6));
  const overallVerdict: ShadowReplayReport['overallVerdict'] = hasRegression
    ? 'regression'
    : hasChanged
      ? 'review'
      : 'pass';

  recordAudit({
    userId: opts.userId,
    botId: opts.botId,
    actor: 'user',
    action: 'eval_twin:shadow_replay',
    detail: { candidateLabel: opts.candidateLabel, replayedTurns: turns.length, overallVerdict, totalCostDeltaUsd },
  });

  return {
    botId: bot.id,
    botName: bot.name,
    candidateLabel: opts.candidateLabel,
    replayedTurns: turns.length,
    overallVerdict,
    totalCostDeltaUsd,
    turns,
  };
}

/** Run Shadow Replay directly for a pending `create_skill` or `update_skill` approval card. */
export async function shadowReplayApproval(userId: string, approvalId: string, maxRuns = 3): Promise<ShadowReplayReport> {
  const ap = db
    .prepare('SELECT a.*, b.user_id FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE a.id=? AND b.user_id=?')
    .get(approvalId, userId) as any;
  if (!ap) throw new Error('Approval not found');
  if (ap.tool !== 'update_skill' && ap.tool !== 'create_skill') {
    throw new Error('Shadow replay is supported on create_skill and update_skill approvals');
  }
  let args: Record<string, any> = {};
  try { args = JSON.parse(ap.full_args_json || '{}'); } catch { /* empty */ }

  const callerBot = getBotRow(ap.bot_id);
  const targetName = typeof args.target_bot_name === 'string' && args.target_bot_name.trim() ? args.target_bot_name.trim() : null;
  const targetBot =
    targetName && callerBot?.is_primary
      ? (db.prepare("SELECT * FROM bots WHERE user_id=? AND lower(name)=lower(?) AND COALESCE(kind,'agent')<>'room'").get(userId, targetName) as any) ?? callerBot
      : callerBot;
  if (!targetBot) throw new Error('Target bot not found');

  const existing =
    ap.tool === 'update_skill'
      ? findBotSkill(targetBot.id, String(args.skill_id ?? args.name ?? ''))
      : null;
  const skillName = String(args.new_name ?? args.name ?? existing?.name ?? 'Candidate Skill');
  const skillBody = String(args.body ?? '');

  return runShadowReplayEval({
    userId,
    botId: targetBot.id,
    candidateLabel: `${ap.tool}: ${skillName}`,
    overlaySkill: {
      name: skillName,
      description: typeof args.description === 'string' ? args.description : existing?.description,
      body: skillBody,
    },
    maxRuns,
  });
}

/** Trigger the primary Chief of Staff / Agent Director to diagnose a circuit-broken routine and propose a skill/routine fix. */
export function triggerDirectorSelfHeal(
  userId: string,
  routineId: string,
  enqueue: (botId: string, trigger: any) => void,
): { ok: true; directorBotId: string; routineName: string } | { ok: false; error: string } {
  const routine = db
    .prepare('SELECT r.*, b.name AS bot_name FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?')
    .get(routineId, userId) as any;
  if (!routine) return { ok: false, error: 'Routine not found.' };

  const primary = db
    .prepare("SELECT id, name FROM bots WHERE user_id=? AND is_primary=1 AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0")
    .get(userId) as { id: string; name: string } | undefined;
  const directorId = primary?.id ?? routine.bot_id;

  const recentFailures = db
    .prepare(
      `SELECT id, status, summary, started_at FROM routine_runs
       WHERE routine_id=? ORDER BY started_at DESC LIMIT 5`,
    )
    .all(routineId) as any[];
  const failureSummary = recentFailures
    .map((f) => `- ${new Date(f.started_at).toISOString()}: status=${f.status}, summary=${String(f.summary ?? '').slice(0, 200)}`)
    .join('\n');

  appendRow(directorId, 'notice', {
    type: 'notice',
    tone: 'info',
    text: `Self-Heal triggered for ${routine.bot_name}'s routine "${routine.name}" (${routine.consecutive_failures ?? 0} consecutive failures).`,
  });

  enqueue(directorId, {
    type: 'system',
    text:
      `[Director Self-Heal Request] Teammate "${routine.bot_name}" has routine "${routine.name}" (id: ${routine.id}, state: ${routine.lifecycle_state}) with error: "${routine.last_error ?? 'repeated failures'}".\n` +
      `Routine prompt: ${String(routine.prompt).slice(0, 1200)}\n` +
      `Recent routine runs:\n${failureSummary || '(no recent run logs)'}\n\n` +
      `1. Inspect ${routine.bot_name}'s skills using list_skills / read_skill (target_bot_name: "${routine.bot_name}").\n` +
      `2. Diagnose the root cause and propose a concrete fix using update_skill (or create_skill) with target_bot_name: "${routine.bot_name}" so the user can review the diff and shadow-replay before reactivating the routine.`,
  });

  recordAudit({
    userId,
    botId: directorId,
    actor: 'user',
    action: 'director:self_heal',
    detail: { routineId: routine.id, targetBotId: routine.bot_id, routineName: routine.name },
  });

  return { ok: true, directorBotId: directorId, routineName: routine.name };
}
