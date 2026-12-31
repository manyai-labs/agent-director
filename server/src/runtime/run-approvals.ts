/**
 * Durable Approvals, `/mcp/<botId>` Tool Dispatch & Atomic CAS Approval Resolution (`run-approvals.ts`).
 *
 * Extracted from `run-engine.ts` for cohesion and zero circular imports: receives `enqueueRun`
 * and `resumeCheckpointedRun` callbacks from `run-engine.ts`.
 */

import { db, now } from '../db.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';
import { appendRow, emitBot, getBotRow, setLive } from '../store.js';
import { toolkitInfo } from '../composio.js';
import {
  checkSpendBudget,
  DRAFT_ALLOWLIST,
  escalateTaint,
  evaluatePolicy,
  fenceUntrustedData,
  formatFullArgsJson,
  outputTaintForTool,
  recordAudit,
  TAINT_EXTERNAL_UNTRUSTED,
  TAINT_UNTAINTED,
  upsertPolicy,
  validateEditedDraftArgs,
} from '../policy/broker.js';
import { buildSkillPreviewDiff, findBotSkill } from '../agent/skills.js';
import { humanizeSlug, toolMap, type ToolCtx } from '../agent/tools.js';
import { dispatchApprovalNotification } from '../notify/out-of-band.js';
import { captureCanliiToolOutput, isCanlawOrCanliiTool } from '../legal/citation-gate.js';
import { PAUSE_SENTINEL_PREFIX } from './subscription-cli.js';
import { clipOutput, describeApprovalSummary, runConcreteTool } from './run-tools.js';
import {
  activeRuns,
  activeRunsById,
  blockingApprovalWaiters,
  DEFAULT_APPROVAL_TTL_MS,
  expireOverdueApprovals,
  MCP_BLOCKING_APPROVAL_WAIT_MS,
  patchToolCallRow,
  persistCheckpoint,
  setCardStatus,
  withRunCheckpointLock,
  type McpToolCallResult,
  type PendingCallRecord,
  type ResolveApprovalResult,
  type RunTrigger,
} from './run-state.js';
import type { RuntimeMessage, TaintLevel } from './types.js';

const MCP_DECLINED = 'The user declined this action. Do not retry it. Find another way, or tell the user what you could not do.';
const MCP_SKIPPED = 'Skipped: the user did not approve this (they sent a new message or did not answer in time). Do not retry unless they ask.';

export interface ApprovalCallbacks {
  enqueueRun: (botId: string, trigger: RunTrigger) => Promise<string | null>;
  resumeCheckpointedRun: (runId: string, opts?: { draftEdited?: boolean; denied?: boolean }) => Promise<void>;
}

/**
 * Create an approval row + chat card (ApprovalCard or safe DraftCard) without blocking.
 * Used by BOTH DirectApiRuntime (parallel batch pause) and SubscriptionCliRuntime (`/mcp/<botId>` pause sentinel).
 */
export async function createDurableApproval(opts: {
  userId: string;
  botId: string;
  runId: string | null;
  stepId: string | null;
  callId: string;
  toolName: string;
  args: unknown;
  rowSeq: number | null;
  taintLevel: TaintLevel;
  postCard?: boolean;
  matterId?: string | null;
}): Promise<{ approvalId: string; cardSeq: number | null; decision: ReturnType<typeof evaluatePolicy> }> {
  const decision = evaluatePolicy({
    userId: opts.userId,
    botId: opts.botId,
    toolName: opts.toolName,
    args: opts.args,
    taintLevel: opts.taintLevel,
  });

  const approvalId = newId('apr');
  const fullArgsJson = formatFullArgsJson(opts.args);
  const tk = decision.toolkit ? await toolkitInfo(decision.toolkit).catch(() => undefined) : undefined;
  let diffText: string | null = null;
  if (decision.key === 'create_skill' || decision.key === 'update_skill') {
    const a = (opts.args && typeof opts.args === 'object' ? opts.args : {}) as Record<string, unknown>;
    const callerBot = getBotRow(opts.botId);
    const targetNameInput = typeof a.target_bot_name === 'string' && a.target_bot_name.trim() ? a.target_bot_name.trim() : null;
    const canTargetOther = Boolean(callerBot?.is_primary);
    const targetBot =
      targetNameInput && canTargetOther
        ? (db.prepare("SELECT * FROM bots WHERE user_id=? AND lower(name)=lower(?) AND COALESCE(kind,'agent')<>'room'").get(opts.userId, targetNameInput) as any) ?? callerBot
        : callerBot;
    const lookupKey = String(a.skill_id ?? a.name ?? '');
    const existing = decision.key === 'update_skill' && targetBot && lookupKey ? findBotSkill(targetBot.id, lookupKey) : null;
    const nextBody = String(a.body ?? '');
    if (nextBody.trim()) {
      diffText = buildSkillPreviewDiff({
        action: decision.key === 'create_skill' ? 'create' : 'update',
        targetBotName: targetBot?.name ?? 'Bot',
        skillName: String(a.new_name ?? a.name ?? existing?.name ?? 'skill'),
        previousBody: existing?.body,
        nextBody,
        changeNote: typeof a.change_note === 'string' ? a.change_note : undefined,
      });
    }
  }

  let cardSeq: number | null = null;

  if (opts.postCard !== false) {
    const botName = getBotRow(opts.botId)?.name ?? 'Bot';
    if (decision.draft) {
      const card = appendRow(opts.botId, 'card', {
        type: 'card',
        card: 'draft',
        channel: decision.draft.channel,
        to: decision.draft.to,
        subject: decision.draft.subject,
        text: decision.draft.text,
        approvalId,
        tool: decision.draft.tool,
        fullArgsJson,
        hiddenFields: decision.draft.hasHiddenFields ? decision.draft.hiddenFields : undefined,
        taintEscalated: decision.taintEscalated,
        status: 'pending',
      } as any, { matterId: opts.matterId ?? null });
      cardSeq = card.seq;
    } else {
      const card = appendRow(opts.botId, 'card', {
        type: 'card',
        card: 'approval',
        approvalId,
        title: `Allow ${botName} to ${decision.title.split(': ')[1] ?? decision.title}?`,
        detail: describeApprovalSummary(opts.args, decision.asks),
        tool: decision.key,
        tools: decision.asks,
        toolkit: decision.toolkit,
        toolkitName: tk?.name,
        logo: tk?.logo,
        args: opts.args,
        fullArgsJson,
        ...(diffText ? { diffText } : {}),
        category: decision.category,
        taintEscalated: decision.taintEscalated,
        reason: decision.reason,
        status: 'pending',
      } as any, { matterId: opts.matterId ?? null });
      cardSeq = card.seq;
    }
    db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(opts.botId);
  }

  db.prepare(
    `INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,tools,status,created_at,run_id,step_id,category,full_args_json,diff_text,expires_at,taint_level,matter_id)
     VALUES (?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?,?)`,
  ).run(
    approvalId,
    opts.botId,
    cardSeq ?? 0,
    opts.callId,
    decision.key,
    JSON.stringify(decision.asks),
    now(),
    opts.runId,
    opts.stepId,
    decision.category,
    fullArgsJson,
    diffText,
    now() + DEFAULT_APPROVAL_TTL_MS,
    opts.taintLevel ?? 0,
    opts.matterId ?? null,
  );

  if (opts.rowSeq !== null) patchToolCallRow(opts.botId, opts.rowSeq, { status: 'awaiting-approval' });
  setLive(opts.botId, {
    isRunning: false,
    activity: { kind: 'waiting_for_you', since: now() },
    awaiting: { reason: decision.asks.length > 1 ? decision.title : humanizeSlug(decision.key), since: now() },
  });
  hub.emit(opts.userId, { type: 'tasks', botId: opts.botId });
  emitBot(opts.botId);

  const botNameForNotify = getBotRow(opts.botId)?.name ?? 'Bot';
  void dispatchApprovalNotification({
    userId: opts.userId,
    botName: botNameForNotify,
    approvalId,
    tool: decision.key,
    detail: describeApprovalSummary(opts.args, decision.asks),
  }).catch(() => {});

  return { approvalId, cardSeq, decision };
}

/** Called by `/mcp/<botId>` when an ephemeral SubscriptionCliRuntime segment hits an `'ask'` policy. */
export async function pauseCliSegmentForApproval(opts: {
  runId: string;
  userId: string;
  botId: string;
  toolName: string;
  args: unknown;
  callId?: string;
  runtimeId?: string | null;
}): Promise<string> {
  const active = activeRunsById.get(opts.runId);
  const taintLevel: TaintLevel = active?.taintLevel ?? TAINT_UNTAINTED;
  const maxRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM run_steps WHERE run_id=?').get(opts.runId) as any;
  const dbNext = Number(maxRow?.m ?? 0) + 1;
  const seq = active ? Math.max(active.stepCounter + 1, dbNext) : dbNext;
  if (active) active.stepCounter = seq;
  const stepId = newId('stp');
  const callId = opts.callId || `cli_${seq}`;

  db.prepare(
    `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,taint_level,created_at)
     VALUES (?,?,?,?,?,?,'awaiting_approval',?,?)`,
  ).run(stepId, opts.runId, seq, callId, opts.toolName, formatFullArgsJson(opts.args), taintLevel, now());

  const { approvalId } = await createDurableApproval({
    userId: opts.userId,
    botId: opts.botId,
    runId: opts.runId,
    stepId,
    callId,
    toolName: opts.toolName,
    args: opts.args,
    rowSeq: null,
    taintLevel,
    matterId: active?.matterId ?? null,
  });

  if (active) {
    const rtId: 'claude-sub' | 'codex-sub' =
      opts.runtimeId === 'codex-sub'
        ? 'codex-sub'
        : opts.runtimeId === 'claude-sub'
          ? 'claude-sub'
          : active.runtimeId === 'codex-sub'
            ? 'codex-sub'
            : 'claude-sub';
    await withRunCheckpointLock(opts.runId, async () => {
      const existingCp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(opts.runId) as any;
      if (existingCp) {
        let existingPending: PendingCallRecord[] = [];
        let existingMessages: RuntimeMessage[] = [];
        try { existingPending = JSON.parse(existingCp.pending_calls_json ?? '[]'); } catch { /* empty */ }
        try { existingMessages = JSON.parse(existingCp.messages_json ?? '[]'); } catch { /* empty */ }
        const mergedByApproval = new Map(existingPending.map((p) => [p.approvalId, p]));
        for (const p of active.pendingCalls) {
          if (!mergedByApproval.has(p.approvalId)) mergedByApproval.set(p.approvalId, p);
        }
        mergedByApproval.set(approvalId, { callId, stepId, toolName: opts.toolName, args: opts.args, approvalId, rowSeq: null });
        active.pendingCalls = [...mergedByApproval.values()];
        if (existingMessages.length > active.messages.length) {
          active.messages = existingMessages;
        }
      } else {
        active.pendingCalls.push({ callId, stepId, toolName: opts.toolName, args: opts.args, approvalId, rowSeq: null });
      }
      persistCheckpoint(active, rtId);
      active.cliCheckpointCommitted = true;
    });
  }
  return `${PAUSE_SENTINEL_PREFIX}${approvalId}`;
}

export async function dispatchMcpToolCallWith(
  callbacks: ApprovalCallbacks,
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
  const mcpText = (t: string, isError = false): McpToolCallResult => ({
    content: [{ type: 'text', text: t }],
    ...(isError ? { isError: true } : {}),
  });

  const bot = botId ? getBotRow(botId) : null;
  if (!botId || !bot) {
    return mcpText('The team app has no bot for this agent yet. Ask the user to open the app once, then try again.', true);
  }
  if (cliMeta?.runId && cliMeta.runId.startsWith('qr_')) {
    recordAudit({
      userId: bot.user_id,
      botId,
      runId: cliMeta.runId,
      actor: 'policy',
      action: 'quarantined_reader:tool_blocked',
      detail: { tool: rawName },
    });
    return mcpText('Tool execution is strictly forbidden during Quarantined Reader pre-pass.', true);
  }
  const userId: string = bot.user_id;
  const name = [...toolMap.keys()].find((k) => k.toLowerCase() === rawName.toLowerCase()) ?? rawName.toUpperCase();

  const candidateActive = cliMeta?.runId ? activeRunsById.get(cliMeta.runId) : activeRuns.get(botId);
  const active = candidateActive && candidateActive.botId === botId ? candidateActive : undefined;
  const runRow = !active && cliMeta?.runId
    ? (db.prepare('SELECT id, taint_level, steps, cost_usd, input_tokens, output_tokens, cost_estimated, matter_id FROM runs WHERE id=? AND bot_id=?').get(cliMeta.runId, botId) as any)
    : null;
  const runIdForLedger = active?.runId ?? (runRow ? String(runRow.id) : null);
  const matterIdForMcp: string | null = active?.matterId ?? (runRow?.matter_id ? String(runRow.matter_id) : null);

  const taintLevel: TaintLevel = active
    ? active.taintLevel
    : runRow
      ? (Math.max(0, Math.min(3, Number(runRow.taint_level ?? 0))) as TaintLevel)
      : TAINT_UNTAINTED;

  if (active || runRow) {
    const budget = checkSpendBudget({
      userId,
      botId,
      runId: runIdForLedger ?? undefined,
      step: active ? active.stepCounter : Number(runRow?.steps ?? 0),
      runCostUsd: active ? active.costUsd : Number(runRow?.cost_usd ?? 0),
      runTokens: active
        ? active.inputTokens + active.outputTokens
        : Number(runRow?.input_tokens ?? 0) + Number(runRow?.output_tokens ?? 0),
      costEstimated: active ? active.costEstimated : Boolean(runRow?.cost_estimated),
    });
    if (!budget.allowed) {
      return mcpText(budget.reason || 'Run budget exceeded.', true);
    }
  }

  const pol = evaluatePolicy({ userId, botId, toolName: name, args, taintLevel });
  const nextSeq = () => {
    if (active) return ++active.stepCounter;
    if (!runIdForLedger) return 1;
    const maxSeq = (db.prepare('SELECT COALESCE(MAX(seq),0) AS m FROM run_steps WHERE run_id=?').get(runIdForLedger) as any)?.m ?? 0;
    return Number(maxSeq) + 1;
  };

  if (pol.decision === 'block') {
    if (runIdForLedger) {
      const seq = nextSeq();
      db.prepare(
        `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,result_summary,result_output,dispatch_state,taint_level,duration_ms,created_at)
         VALUES (?,?,?,?,?,?,'Blocked by policy','Action blocked by policy.','denied',?,0,?)`,
      ).run(newId('stp'), runIdForLedger, seq, cliMeta?.callId || `mcp_${seq}`, name, formatFullArgsJson(args), taintLevel, now());
    }
    if (active) active.approvalDenials++;
    recordAudit({
      userId,
      botId,
      runId: runIdForLedger,
      actor: 'policy',
      action: 'mcp_tool:blocked',
      detail: { tool: name, taintLevel },
    });
    return mcpText(MCP_DECLINED);
  }

  let execArgs: any = args;
  let ledgerStepId: string | null = null;
  let ledgerSeq: number | null = null;
  let ledgerCallId = cliMeta?.callId || '';

  if (pol.decision === 'ask') {
    if (cliMeta?.isCliSegment && cliMeta.runId) {
      const sentinel = await pauseCliSegmentForApproval({
        runId: cliMeta.runId,
        userId,
        botId,
        toolName: name,
        args,
        callId: cliMeta.callId ?? undefined,
        runtimeId: cliMeta.runtimeId ?? undefined,
      });
      return mcpText(sentinel);
    }

    if (runIdForLedger) {
      ledgerSeq = nextSeq();
      ledgerStepId = newId('stp');
      ledgerCallId = ledgerCallId || `mcp_${ledgerSeq}`;
      db.prepare(
        `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,taint_level,created_at)
         VALUES (?,?,?,?,?,?,'awaiting_approval',?,?)`,
      ).run(ledgerStepId, runIdForLedger, ledgerSeq, ledgerCallId, name, formatFullArgsJson(args), taintLevel, now());
    } else {
      ledgerCallId = ledgerCallId || newId('call');
    }

    const { approvalId } = await createDurableApproval({
      userId,
      botId,
      runId: null,
      stepId: null,
      callId: ledgerCallId,
      toolName: name,
      args,
      rowSeq: null,
      taintLevel,
      matterId: matterIdForMcp,
    });

    const decision = await new Promise<'allow' | 'always' | 'deny' | 'expired'>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (d: 'allow' | 'always' | 'deny' | 'expired') => {
        if (timer) clearTimeout(timer);
        blockingApprovalWaiters.delete(approvalId);
        resolve(d);
      };
      blockingApprovalWaiters.set(approvalId, { botId, resolve: done });
      timer = setTimeout(() => {
        const ap = db.prepare('SELECT * FROM approvals WHERE id=?').get(approvalId) as any;
        if (ap?.status === 'pending') {
          db.prepare("UPDATE approvals SET status='expired', resolved_at=? WHERE id=?").run(now(), approvalId);
          setCardStatus(botId, ap.row_seq || null, approvalId, 'expired');
        }
        done('expired');
      }, MCP_BLOCKING_APPROVAL_WAIT_MS);
    });

    if (decision !== 'allow' && decision !== 'always') {
      if (ledgerStepId) {
        db.prepare("UPDATE run_steps SET dispatch_state='denied', result_summary=?, result_output=? WHERE id=?")
          .run(decision === 'deny' ? 'Not allowed' : 'Expired', decision === 'deny' ? MCP_DECLINED : MCP_SKIPPED, ledgerStepId);
      }
      if (active && decision === 'deny') active.approvalDenials++;
      const remPending = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE bot_id=? AND status='pending'").get(botId) as { n: number };
      if ((remPending?.n ?? 0) === 0) {
        setLive(botId, { awaiting: null, ...(active ? { isRunning: true } : { isRunning: false, activity: null }) });
      }
      return mcpText(decision === 'deny' ? MCP_DECLINED : MCP_SKIPPED);
    }

    const remPending = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE bot_id=? AND status='pending'").get(botId) as { n: number };
    if ((remPending?.n ?? 0) === 0) {
      setLive(botId, { awaiting: null });
    }

    const approvedRow = db.prepare('SELECT edited_args_json FROM approvals WHERE id=?').get(approvalId) as any;
    if (approvedRow?.edited_args_json) {
      try { execArgs = JSON.parse(approvedRow.edited_args_json); } catch { /* keep original args */ }
    }
  }

  if (runIdForLedger) {
    if (ledgerStepId) {
      db.prepare("UPDATE run_steps SET dispatch_state='dispatched', args_json=? WHERE id=?")
        .run(formatFullArgsJson(execArgs), ledgerStepId);
    } else {
      ledgerSeq = nextSeq();
      ledgerStepId = newId('stp');
      ledgerCallId = ledgerCallId || `mcp_${ledgerSeq}`;
      db.prepare(
        `INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,taint_level,created_at)
         VALUES (?,?,?,?,?,?,'dispatched',?,?)`,
      ).run(ledgerStepId, runIdForLedger, ledgerSeq, ledgerCallId, name, formatFullArgsJson(execArgs), taintLevel, now());
    }
  }

  const ctx: ToolCtx = {
    userId,
    botId,
    runId: runIdForLedger ?? undefined,
    delegationBatchId: `delb_${runIdForLedger ?? newId('mcp')}_${active?.stepCounter ?? 0}`,
    enqueueBotMessage: (fromId, toId, txt, d) => {
      const from = getBotRow(fromId);
      appendRow(toId, 'message', { type: 'message', role: 'user', text: txt, from: { kind: 'bot', id: fromId, name: from.name } });
      void callbacks.enqueueRun(toId, { type: 'bot', fromBotId: fromId, fromName: from.name, text: txt, depth: d, sourceTaint: taintLevel });
    },
    enqueueRoomTrigger: (toId, trig) => {
      void callbacks.enqueueRun(toId, trig);
    },
    enqueueDelegation: (toId, trig) => {
      void callbacks.enqueueRun(toId, trig);
    },
    depth: active?.depth ?? 0,
    taintLevel,
  };

  const t0 = Date.now();
  try {
    const r = await runConcreteTool(ctx, name, execArgs, { matterId: matterIdForMcp });
    const durationMs = Date.now() - t0;
    const outTaint = outputTaintForTool(name);
    if (matterIdForMcp && r.ok && isCanlawOrCanliiTool(name)) {
      try {
        captureCanliiToolOutput({
          matterId: matterIdForMcp,
          runId: runIdForLedger,
          stepId: ledgerStepId,
          toolName: name,
          args: execArgs,
          rawOutput: r.output,
        });
      } catch { /* non-fatal capture */ }
    }
    if (active) {
      active.taintLevel = escalateTaint(active.taintLevel, outTaint);
      if (!r.ok) active.toolFailures++;
      if (r.endTurn) active.silent = true;
    } else if (runIdForLedger && outTaint > taintLevel) {
      db.prepare('UPDATE runs SET taint_level = MAX(taint_level, ?) WHERE id=?').run(outTaint, runIdForLedger);
    }

    const cumulativeTaint = active ? active.taintLevel : escalateTaint(taintLevel, outTaint);
    if (ledgerStepId) {
      db.prepare("UPDATE run_steps SET dispatch_state=?, result_summary=?, result_output=?, taint_level=?, duration_ms=? WHERE id=?")
        .run(r.ok ? 'completed' : 'error', r.summary ?? null, clipOutput(r.output), cumulativeTaint, durationMs, ledgerStepId);
    }
    const safeOutput = outTaint >= TAINT_EXTERNAL_UNTRUSTED ? fenceUntrustedData(name, r.output) : r.output;
    return mcpText(safeOutput);
  } catch (e: any) {
    const durationMs = Date.now() - t0;
    const msg = String(e?.message ?? e);
    if (active) active.toolFailures++;
    if (ledgerStepId) {
      db.prepare("UPDATE run_steps SET dispatch_state='error', result_summary=?, result_output=?, duration_ms=? WHERE id=?")
        .run(msg.slice(0, 200), clipOutput(msg), durationMs, ledgerStepId);
    }
    return mcpText(`Tool error: ${msg}`, true);
  }
}

export async function resolveApprovalCasWith(
  callbacks: ApprovalCallbacks,
  userId: string,
  approvalId: string,
  decision: 'allow' | 'always' | 'deny',
  opts: {
    botScoped?: boolean;
    editedDraft?: { to?: string; subject?: string; text?: string; stripHiddenFields?: boolean };
  } = {},
): Promise<ResolveApprovalResult> {
  const ap = db
    .prepare('SELECT a.*, b.user_id FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE a.id=?')
    .get(approvalId) as any;
  if (!ap || ap.user_id !== userId) return { ok: false, status: 404, error: 'Approval not found.' };

  let listed: string[] = [];
  try {
    listed = (JSON.parse(ap.tools ?? '[]') as unknown[]).filter((t): t is string => typeof t === 'string');
  } catch { /* empty */ }

  let editedArgsJson: string | null = null;
  let finalArgs: any = undefined;
  let wasDraftEdited = false;

  if (ap.full_args_json) {
    try { finalArgs = JSON.parse(ap.full_args_json); } catch { /* ignore */ }
  }

  const upperTool = String(ap.tool ?? '').trim().toUpperCase();
  const shouldValidateDraft =
    decision !== 'deny' &&
    (Boolean(opts.editedDraft) || (DRAFT_ALLOWLIST.has(upperTool) && finalArgs !== undefined));
  if (shouldValidateDraft) {
    const check = validateEditedDraftArgs(ap.tool, finalArgs, opts.editedDraft ?? {});
    if (!check.ok) return { ok: false, status: 400, error: check.error };
    finalArgs = check.args;
    wasDraftEdited = check.wasEdited;
    if (opts.editedDraft || wasDraftEdited) {
      editedArgsJson = JSON.stringify(finalArgs);
    }
  }

  const nextStatus = decision === 'deny' ? 'denied' : decision === 'always' && listed.length ? 'always' : 'allowed';

  const tsNow = now();
  const updated = db
    .prepare("UPDATE approvals SET status=?, edited_args_json=COALESCE(?, edited_args_json), resolved_at=? WHERE id=? AND status='pending' AND (expires_at IS NULL OR expires_at > ?) RETURNING *")
    .get(nextStatus, editedArgsJson, tsNow, approvalId, tsNow) as any;

  if (!updated) {
    if (ap.status === 'pending' && ap.expires_at && ap.expires_at <= tsNow) {
      expireOverdueApprovals();
    }
    return { ok: false, status: 409, error: 'Approval already resolved or expired.' };
  }

  if (nextStatus === 'always') {
    for (const tool of listed) {
      upsertPolicy(userId, tool, 'allow', { botId: opts.botScoped ? ap.bot_id : null });
    }
  }

  setCardStatus(ap.bot_id, ap.row_seq || null, approvalId, nextStatus);
  recordAudit({
    userId,
    botId: ap.bot_id,
    runId: ap.run_id ?? null,
    actor: 'user',
    action: `approval:${nextStatus}`,
    detail: { approvalId, tool: ap.tool, edited: wasDraftEdited },
  });
  hub.emit(userId, { type: 'tasks', botId: ap.bot_id });
  emitBot(ap.bot_id);

  if (!ap.run_id) {
    const waiter = blockingApprovalWaiters.get(approvalId);
    if (waiter) {
      blockingApprovalWaiters.delete(approvalId);
      waiter.resolve(decision);
    }
    return { ok: true, status: nextStatus, resumed: false };
  }

  const prep = await withRunCheckpointLock(ap.run_id, async () => {
    const cp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(ap.run_id) as any;
    if (!cp) return null;
    let pendingCalls: PendingCallRecord[] = [];
    try { pendingCalls = JSON.parse(cp.pending_calls_json ?? '[]'); } catch { /* empty */ }
    const target = pendingCalls.find((p) => p.approvalId === approvalId);
    if (!target) return null;

    const execArgs = finalArgs !== undefined ? finalArgs : target.args;
    if (decision !== 'deny' && target.stepId) {
      db.prepare("UPDATE run_steps SET dispatch_state='dispatched', args_json=? WHERE id=?")
        .run(formatFullArgsJson(execArgs), target.stepId);
    }
    return { target, execArgs };
  });

  if (!prep) {
    return { ok: true, status: nextStatus, resumed: false };
  }

  let resolvedStatus: 'done' | 'denied' | 'error' = 'done';
  let resolvedOutput = '';

  if (decision === 'deny') {
    resolvedStatus = 'denied';
    resolvedOutput = 'The user declined this action. Do not retry it.';
    if (prep.target.stepId) {
      db.prepare("UPDATE run_steps SET dispatch_state='denied', result_summary='Not allowed', result_output=? WHERE id=?")
        .run(resolvedOutput, prep.target.stepId);
    }
    patchToolCallRow(ap.bot_id, prep.target.rowSeq, { status: 'denied', summary: 'Not allowed' });
  } else {
    patchToolCallRow(ap.bot_id, prep.target.rowSeq, { status: 'running' });
    const t0 = Date.now();
    try {
      const apTaint = (Number(ap.taint_level ?? 0) as TaintLevel) || TAINT_UNTAINTED;
      const apMatterId: string | null = ap.matter_id ? String(ap.matter_id) : null;
      const ctx: ToolCtx = {
        userId,
        botId: ap.bot_id,
        enqueueBotMessage: (fromId, toId, txt, d) => {
          const from = getBotRow(fromId);
          appendRow(
            toId,
            'message',
            { type: 'message', role: 'user', text: txt, from: { kind: 'bot', id: fromId, name: from.name } },
            { matterId: apMatterId },
          );
          void callbacks.enqueueRun(toId, {
            type: 'bot',
            fromBotId: fromId,
            fromName: from.name,
            text: txt,
            depth: d,
            sourceTaint: apTaint,
            ...(apMatterId ? { matterId: apMatterId } : {}),
          });
        },
        enqueueRoomTrigger: (toId, trig) => {
          void callbacks.enqueueRun(toId, apMatterId ? { ...trig, matterId: apMatterId } : trig);
        },
        enqueueDelegation: (toId, trig) => {
          void callbacks.enqueueRun(toId, apMatterId ? { ...trig, matterId: apMatterId } : trig);
        },
        runId: ap.run_id ?? undefined,
        delegationBatchId: `delb_${ap.run_id ?? ap.id}`,
        depth: 0,
        taintLevel: apTaint,
      };
      const res = await runConcreteTool(ctx, prep.target.toolName, prep.execArgs, { matterId: apMatterId });
      const durationMs = Date.now() - t0;
      if (apMatterId && res.ok && isCanlawOrCanliiTool(prep.target.toolName)) {
        try {
          captureCanliiToolOutput({
            matterId: apMatterId,
            runId: ap.run_id ?? null,
            stepId: prep.target.stepId ?? null,
            toolName: prep.target.toolName,
            args: prep.execArgs,
            rawOutput: res.output,
          });
        } catch { /* non-fatal capture */ }
      }
      resolvedStatus = res.ok ? 'done' : 'error';
      resolvedOutput = res.output;
      if (prep.target.stepId) {
        db.prepare("UPDATE run_steps SET dispatch_state=?, result_summary=?, result_output=?, duration_ms=? WHERE id=?")
          .run(res.ok ? 'completed' : 'error', res.summary ?? null, clipOutput(res.output), durationMs, prep.target.stepId);
      }
      patchToolCallRow(ap.bot_id, prep.target.rowSeq, { status: res.ok ? 'done' : 'error', summary: res.summary });
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      resolvedStatus = 'error';
      resolvedOutput = `Tool error: ${msg}`;
      if (prep.target.stepId) {
        db.prepare("UPDATE run_steps SET dispatch_state='error', result_summary=?, result_output=?, duration_ms=? WHERE id=?")
          .run(msg.slice(0, 200), clipOutput(resolvedOutput), Date.now() - t0, prep.target.stepId);
      }
      patchToolCallRow(ap.bot_id, prep.target.rowSeq, { status: 'error', summary: msg.slice(0, 200) });
    }
  }

  const commit = await withRunCheckpointLock(ap.run_id, async () => {
    const cp = db.prepare('SELECT * FROM run_checkpoints WHERE run_id=?').get(ap.run_id) as any;
    if (!cp) return { allDone: false, anyDenied: false };

    let pendingCalls: PendingCallRecord[] = [];
    let messages: RuntimeMessage[] = [];
    try { pendingCalls = JSON.parse(cp.pending_calls_json ?? '[]'); } catch { /* empty */ }
    try { messages = JSON.parse(cp.messages_json ?? '[]'); } catch { /* empty */ }

    const target = pendingCalls.find((p) => p.approvalId === approvalId);
    if (!target) return { allDone: false, anyDenied: false };

    target.resolved = true;
    target.status = resolvedStatus;
    target.output = resolvedOutput;

    const outTaint = outputTaintForTool(target.toolName);
    const content = outTaint >= TAINT_EXTERNAL_UNTRUSTED
      ? fenceUntrustedData(target.toolName, resolvedOutput)
      : resolvedOutput;
    messages.push({ role: 'tool', toolCallId: target.callId, toolName: target.toolName, content });

    const allDone = pendingCalls.every((p) => p.resolved);
    const nextTaint = escalateTaint((cp.taint_level ?? 0) as TaintLevel, decision === 'deny' ? 0 : outTaint);
    if (target.stepId && decision !== 'deny') {
      db.prepare('UPDATE run_steps SET taint_level=MAX(COALESCE(taint_level,0), ?) WHERE id=?')
        .run(nextTaint, target.stepId);
    }
    db.prepare('UPDATE runs SET taint_level=MAX(COALESCE(taint_level,0), ?) WHERE id=?').run(nextTaint, ap.run_id);
    db.prepare('UPDATE run_checkpoints SET messages_json=?, pending_calls_json=?, taint_level=?, updated_at=? WHERE run_id=?')
      .run(JSON.stringify(messages), JSON.stringify(pendingCalls), nextTaint, now(), ap.run_id);

    return { allDone, anyDenied: pendingCalls.some((p) => p.status === 'denied') };
  });

  if (commit.allDone) {
    void callbacks.resumeCheckpointedRun(ap.run_id, { draftEdited: wasDraftEdited, denied: commit.anyDenied || decision === 'deny' });
    return { ok: true, status: nextStatus, resumed: true };
  }

  return { ok: true, status: nextStatus, resumed: false };
}
