import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { env } from '../env.js';
import { mcpToken } from '../engine.js';
import { curatedModelsFor } from '../providers/registry.js';
import { outputTaintForTool } from '../policy/broker.js';
import type { AgentRuntime, ModelOption, RuntimeEvent, RuntimeRunRequest } from './types.js';

function taintForCliTool(rawToolName: string | undefined): 0 | 1 | 2 | 3 {
  if (!rawToolName) return 3;
  const bare = rawToolName.trim().replace(/^mcp_+hq_+/i, '');
  if (!bare) return 3;
  return outputTaintForTool(bare);
}

/**
 * Hardened, ephemeral single-segment SubscriptionCliRuntime (`claude` CLI for Claude Pro/Max and
 * `codex` CLI for ChatGPT Plus/Pro).
 *
 * Security & Isolation Invariants:
 * - Strictly single-owner local mode (`SUBSCRIPTION_CLI_ENABLED=1` && `env.localOnly`).
 * - Scrubbed child env: ONLY PATH, HOME, TERM, LANG, CLAUDE_CONFIG_DIR, CODEX_HOME; NEVER exposes
 *   SESSION_SECRET, VAULT_MASTER_KEY, or any *_API_KEY / *_TOKEN / *_SECRET variables.
 * - Empty isolated scratch cwd (`$DATA_DIR/cli-scratch/<runId>`, mode 0700, removed on exit).
 * - Disables native filesystem/shell/web tools (`--disallowedTools Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch`
 *   + `--strict-mcp-config --setting-sources ""` for Claude; `--sandbox read-only` for Codex) so every
 *   action routes exclusively through Chief of Staff's loopback HMAC `/mcp/<botId>` PolicyBroker!
 * - Ephemeral single-segment pause: when `/mcp/<botId>` returns `__BOTHQ_PAUSED_FOR_APPROVAL__:<approvalId>`,
 *   captures `cliSessionId`, emits `paused_for_approval`, terminates CLI cleanly, and lets RunEngine
 *   resume later via `--resume` OR fall back seamlessly to DirectApiRuntime!
 */

export const PAUSE_SENTINEL_PREFIX = '__BOTHQ_PAUSED_FOR_APPROVAL__:';

export const DISALLOWED_CLAUDE_TOOLS = 'Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch';

/** Build strictly scrubbed child environment containing ZERO Control Plane secrets. */
export function buildScrubbedCliEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {
    PATH: baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: baseEnv.HOME ?? '',
    TERM: 'dumb',
    LANG: baseEnv.LANG ?? 'C.UTF-8',
  };
  if (baseEnv.CLAUDE_CONFIG_DIR) clean.CLAUDE_CONFIG_DIR = baseEnv.CLAUDE_CONFIG_DIR;
  if (baseEnv.CODEX_HOME) clean.CODEX_HOME = baseEnv.CODEX_HOME;
  if (baseEnv.XDG_CONFIG_HOME) clean.XDG_CONFIG_HOME = baseEnv.XDG_CONFIG_HOME;
  if (baseEnv.XDG_DATA_HOME) clean.XDG_DATA_HOME = baseEnv.XDG_DATA_HOME;
  return clean;
}

export function extractPauseApprovalId(text: string): string | null {
  const idx = text.indexOf(PAUSE_SENTINEL_PREFIX);
  if (idx < 0) return null;
  const tail = text.slice(idx + PAUSE_SENTINEL_PREFIX.length).trim();
  const match = tail.match(/^([a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

function isCliQuotaError(text: string): boolean {
  return /rate.?limit|usage limit|5.?hour|quota|overloaded|429|hit your limit|try again at/i.test(text);
}

export interface CliSpawnSpec {
  command: string;
  args: string[];
  stdinPrompt: string;
  mcpConfigPath?: string;
  extraEnv?: Record<string, string>;
}

export function buildCliSpawnSpec(
  kind: 'claude-sub' | 'codex-sub',
  req: RuntimeRunRequest,
  scratchDir: string,
): CliSpawnSpec {
  const mcpUrl = `${env.mcpBaseUrl}/mcp/${req.botId}`;
  const token = mcpToken(req.botId);

  const filtered = req.messages.filter((m) => (m.role === 'user' || m.role === 'tool') && m.content.trim());
  const isResume = Boolean(req.cliSessionId);
  let sliceSource = filtered;
  if (isResume) {
    // On resume after approval, feed only the newly resolved tool-result block (and any steer messages
    // arriving after it) so the CLI continues cleanly without re-executing the original request.
    let lastToolIdx = -1;
    for (let i = filtered.length - 1; i >= 0; i--) {
      if (filtered[i].role === 'tool') { lastToolIdx = i; break; }
    }
    if (lastToolIdx >= 0) {
      let blockStart = lastToolIdx;
      while (blockStart > 0 && filtered[blockStart - 1].role === 'tool') blockStart--;
      sliceSource = filtered.slice(blockStart);
    }
  }
  const relevantMessages = sliceSource
    .slice(-8)
    .map((m) => {
      if (m.role === 'tool') {
        const label = m.toolName || 'tool';
        const idNote = m.toolCallId ? ` (${m.toolCallId})` : '';
        return `[Tool result: ${label}${idNote}]\n${m.content}`;
      }
      return m.content;
    });
  if (isResume && sliceSource.some((m) => m.role === 'tool')) {
    relevantMessages.push('The approved tool call(s) above have now been executed by Chief of Staff. Continue and reply to the user without repeating already-executed actions.');
  }
  const promptParts = [
    isResume ? '' : req.dynamicContext.trim(),
    ...relevantMessages,
  ].filter(Boolean);
  const stdinPrompt = promptParts.join('\n\n') || 'Continue.';

  const hasTools = req.tools.length > 0;

  if (kind === 'claude-sub') {
    const mcpConfigPath = path.join(scratchDir, 'mcp.json');
    const mcpConfig = hasTools
      ? {
          mcpServers: {
            hq: {
              type: 'http',
              url: mcpUrl,
              headers: {
                Authorization: `Bearer ${token}`,
                'x-bothq-run-id': req.runId,
                'x-bothq-cli-segment': '1',
                'x-bothq-runtime-id': kind,
              },
            },
          },
        }
      : { mcpServers: {} };
    fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), { mode: 0o600 });

    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--strict-mcp-config',
      '--mcp-config',
      mcpConfigPath,
      '--tools',
      '',
      '--disallowedTools',
      DISALLOWED_CLAUDE_TOOLS,
      '--setting-sources',
      '',
    ];
    if (req.systemPrefix.trim()) {
      args.push('--append-system-prompt', req.systemPrefix.trim());
    }
    if (req.modelRoute.modelId && req.modelRoute.modelId !== 'default') {
      args.push('--model', req.modelRoute.modelId);
    }
    if (req.cliSessionId) {
      args.push('--resume', req.cliSessionId);
    }
    return { command: env.claudeBin, args, stdinPrompt, mcpConfigPath };
  }

  // codex-sub
  const args = [
    '--no-daemon',
    'exec',
    '--json',
    '--sandbox',
    'read-only',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--disable',
    'apps',
    '-c',
    'cli_auth_credentials_store="file"',
    '-c',
    'approval_policy="never"',
  ];
  const extraEnv: Record<string, string> = {};
  if (hasTools) {
    extraEnv.BOTHQ_MCP_TOKEN = token;
    args.push(
      '-c',
      `mcp_servers.hq.url=${JSON.stringify(mcpUrl)}`,
      '-c',
      'mcp_servers.hq.bearer_token_env_var="BOTHQ_MCP_TOKEN"',
      '-c',
      `mcp_servers.hq.http_headers.x-bothq-run-id=${JSON.stringify(req.runId)}`,
      '-c',
      `mcp_servers.hq.http_headers.x-bothq-cli-segment="1"`,
      '-c',
      `mcp_servers.hq.http_headers.x-bothq-runtime-id=${JSON.stringify(kind)}`,
    );
  }
  if (req.modelRoute.modelId && req.modelRoute.modelId !== 'default') {
    args.push('-m', req.modelRoute.modelId);
  }
  if (req.cliSessionId) {
    args.push('resume', req.cliSessionId);
  }
  args.push('-');

  const codexPrompt = !isResume && req.systemPrefix.trim() ? `${req.systemPrefix.trim()}\n\n${stdinPrompt}` : stdinPrompt;
  return { command: env.codexBin, args, stdinPrompt: codexPrompt, extraEnv };
}

export class SubscriptionCliRuntime implements AgentRuntime {
  readonly id: 'claude-sub' | 'codex-sub';
  private readonly spawnFn: typeof spawn;

  constructor(kind: 'claude-sub' | 'codex-sub', opts: { spawnFn?: typeof spawn } = {}) {
    this.id = kind;
    this.spawnFn = opts.spawnFn ?? spawn;
  }

  async listModels(_userId: string, providerId: string): Promise<ModelOption[]> {
    return curatedModelsFor(providerId);
  }

  async *runSegment(req: RuntimeRunRequest): AsyncIterable<RuntimeEvent> {
    if (!env.subscriptionCliEnabled || !env.localOnly) {
      yield {
        type: 'failed',
        error: 'Local CLI subscriptions are disabled outside single-owner local mode.',
        retryable: true,
        quotaExhausted: true,
      };
      return;
    }

    const cliUid =
      env.subscriptionCliUid !== undefined && Number.isInteger(env.subscriptionCliUid) && process.getuid?.() === 0
        ? env.subscriptionCliUid
        : undefined;
    const resolveNonRootGid = (uid: number): number => {
      const explicit = process.env.SUBSCRIPTION_CLI_GID ? Number(process.env.SUBSCRIPTION_CLI_GID) : NaN;
      if (Number.isInteger(explicit) && explicit > 0) return explicit;
      try {
        const passwd = fs.readFileSync('/etc/passwd', 'utf8');
        for (const line of passwd.split('\n')) {
          const parts = line.split(':');
          if (parts.length >= 4 && Number(parts[2]) === uid) {
            const parsedGid = Number(parts[3]);
            if (Number.isInteger(parsedGid) && parsedGid > 0) return parsedGid;
          }
        }
      } catch { /* ignore */ }
      return uid;
    };
    const cliGid = cliUid !== undefined ? resolveNonRootGid(cliUid) : undefined;

    const scratchRoot = path.join(env.dataDir, 'cli-scratch');
    const scratchDir = path.join(scratchRoot, req.runId.replace(/[^a-zA-Z0-9._-]/g, '_'));
    fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o711 });
    if (cliUid !== undefined) {
      try { fs.chmodSync(scratchRoot, 0o711); } catch { /* ignore */ }
    }
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    if (cliUid !== undefined && cliGid !== undefined) {
      fs.chownSync(scratchDir, cliUid, cliGid);
    }

    let child: ChildProcess | null = null;
    let stderrBuf = '';
    let cliErrorMsg = '';
    let finalText = '';
    let pausedApproval: { approvalId: string; callId: string } | null = null;
    const startedCodexCalls = new Set<string>();
    const callToolNames = new Map<string, string>();

    const killChild = () => {
      if (child && child.exitCode === null && !child.killed) {
        const target = child;
        try { target.kill('SIGTERM'); } catch { /* ignore */ }
        const forceTimer = setTimeout(() => {
          if (target.exitCode === null) {
            try { target.kill('SIGKILL'); } catch { /* ignore */ }
          }
        }, 2000);
        forceTimer.unref?.();
      }
    };

    const onAbort = () => killChild();
    req.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const spec = buildCliSpawnSpec(this.id, req, scratchDir);
      const spawnOpts: any = {
        cwd: scratchDir,
        env: { ...buildScrubbedCliEnv(), ...(spec.extraEnv ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      };
      if (cliUid !== undefined && cliGid !== undefined) {
        if (spec.mcpConfigPath && fs.existsSync(spec.mcpConfigPath)) {
          fs.chownSync(spec.mcpConfigPath, cliUid, cliGid);
          fs.chmodSync(spec.mcpConfigPath, 0o600);
        }
        spawnOpts.uid = cliUid;
        spawnOpts.gid = cliGid;
      }

      let spawnErr: Error | null = null;
      let rl: readline.Interface | null = null;

      child = this.spawnFn(spec.command, spec.args, spawnOpts);
      child.on('error', (err) => {
        spawnErr = err instanceof Error ? err : new Error(String(err));
        try { rl?.close(); } catch { /* ignore */ }
        try { child?.stdout?.destroy(); } catch { /* ignore */ }
      });
      child.stdin?.on('error', () => {});
      child.stdout?.on('error', () => {});
      child.stderr?.on('error', () => {});
      child.stderr?.on('data', (chunk) => {
        stderrBuf = (stderrBuf + String(chunk)).slice(-4000);
      });

      if (child.stdin) {
        child.stdin.write(spec.stdinPrompt);
        child.stdin.end();
      }

      if (!child.stdout) throw new Error('CLI stdout unavailable');
      rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        let ev: any = null;
        try { ev = JSON.parse(trimmed); } catch { ev = null; }

        if (!ev || typeof ev !== 'object') {
          const directPause = extractPauseApprovalId(trimmed);
          if (directPause) {
            pausedApproval = { approvalId: directPause, callId: 'cli_tool' };
            killChild();
            break;
          }
          continue;
        }

        // Always emit cli_session before checking/breaking on pause sentinels
        const sid = ev.session_id ?? ev.thread_id ?? ev.sessionId;
        if (typeof sid === 'string' && sid) {
          yield { type: 'cli_session', sessionId: sid };
        }

        // Claude stream-json assistant/content_block/tool_result parsing
        if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
          for (const block of ev.message.content) {
            if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
              finalText += block.text;
              yield { type: 'text_delta', text: block.text };
            } else if (block?.type === 'tool_use') {
              const callId = String(block.id ?? 'cli_tool');
              const toolName = String(block.name ?? '');
              if (toolName) callToolNames.set(callId, toolName);
              yield {
                type: 'tool_start',
                callId,
                name: toolName,
                args: block.input ?? {},
              };
            }
          }
        } else if (ev.type === 'content_block_delta' && typeof ev.delta?.text === 'string') {
          finalText += ev.delta.text;
          yield { type: 'text_delta', text: ev.delta.text };
        } else if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
          for (const block of ev.message.content) {
            if (block?.type === 'tool_result') {
              const callId = String(block.tool_use_id ?? 'cli_tool');
              const outStr = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
              const pauseId = extractPauseApprovalId(outStr);
              if (pauseId) {
                pausedApproval = { approvalId: pauseId, callId };
                yield { type: 'tool_result', callId, status: 'paused', output: '', durationMs: 0, taintLevel: 0 };
                killChild();
                break;
              }
              yield {
                type: 'tool_result',
                callId,
                status: block.is_error ? 'error' : 'done',
                output: outStr,
                durationMs: 0,
                taintLevel: taintForCliTool(callToolNames.get(callId)),
              };
            }
          }
          if (pausedApproval) break;
        } else if (ev.type === 'item.started' && ev.item) {
          // Codex --json item.started event format
          const item = ev.item;
          if (item.type === 'mcp_tool_call') {
            const callId = String(item.id ?? 'cli_tool');
            const rawName = typeof item.tool === 'string' && item.tool.trim()
              ? item.tool.trim()
              : typeof item.name === 'string' && item.name.trim()
                ? item.name.trim()
                : '';
            const toolName = rawName || 'mcp_tool';
            startedCodexCalls.add(callId);
            if (rawName) callToolNames.set(callId, rawName);
            yield {
              type: 'tool_start',
              callId,
              name: toolName,
              args: item.arguments ?? item.args ?? {},
            };
          }
        } else if (ev.type === 'item.completed' && ev.item) {
          // Codex --json item.completed event format
          const item = ev.item;
          if ((item.type === 'agent_message' || item.type === 'message') && typeof item.text === 'string') {
            finalText += item.text;
            yield { type: 'text_delta', text: item.text };
          } else if (item.type === 'mcp_tool_call') {
            const callId = String(item.id ?? 'cli_tool');
            const rawName = typeof item.tool === 'string' && item.tool.trim()
              ? item.tool.trim()
              : typeof item.name === 'string' && item.name.trim()
                ? item.name.trim()
                : '';
            const resolvedName = rawName || callToolNames.get(callId) || '';
            const toolName = resolvedName || 'mcp_tool';
            if (rawName) callToolNames.set(callId, rawName);
            if (!startedCodexCalls.has(callId)) {
              startedCodexCalls.add(callId);
              yield {
                type: 'tool_start',
                callId,
                name: toolName,
                args: item.arguments ?? item.args ?? {},
              };
            }
            const rawRes = item.result ?? item.output ?? item.error ?? '';
            const outStr = typeof rawRes === 'string' ? rawRes : JSON.stringify(rawRes);
            const pauseId = extractPauseApprovalId(outStr);
            if (pauseId) {
              pausedApproval = { approvalId: pauseId, callId };
              yield { type: 'tool_result', callId, status: 'paused', output: '', durationMs: 0, taintLevel: 0 };
              killChild();
              break;
            }
            const isErr = Boolean(item.error) || item.status === 'failed' || item.status === 'error';
            yield {
              type: 'tool_result',
              callId,
              status: isErr ? 'error' : 'done',
              output: outStr,
              durationMs: 0,
              taintLevel: taintForCliTool(resolvedName || undefined),
            };
          }
        } else if (ev.type === 'turn.completed' && ev.usage) {
          yield {
            type: 'usage',
            provider: req.modelRoute.providerId,
            model: req.modelRoute.modelId,
            inputTokens: Number(ev.usage.input_tokens ?? 0),
            outputTokens: Number(ev.usage.output_tokens ?? 0),
            cacheReadTokens: Number(ev.usage.cached_input_tokens ?? ev.usage.cache_read_input_tokens ?? 0),
            cacheWriteTokens: Number(ev.usage.cache_write_input_tokens ?? 0),
            costUsd: 0,
          };
        } else if (ev.type === 'turn.failed') {
          const errText = String(ev.error?.message ?? ev.message ?? 'CLI turn failed');
          cliErrorMsg = errText;
          const quota = isCliQuotaError(errText);
          yield { type: 'failed', error: errText, retryable: quota, quotaExhausted: quota };
          return;
        } else if (ev.type === 'error' && typeof ev.message === 'string' && ev.message.trim()) {
          cliErrorMsg = ev.message.trim();
        } else if (ev.type === 'result') {
          if (typeof ev.result === 'string' && ev.result.trim() && !finalText.trim()) {
            finalText = ev.result.trim();
            yield { type: 'text_delta', text: finalText };
          }
          if (ev.usage) {
            yield {
              type: 'usage',
              provider: req.modelRoute.providerId,
              model: req.modelRoute.modelId,
              inputTokens: Number(ev.usage.input_tokens ?? 0),
              outputTokens: Number(ev.usage.output_tokens ?? 0),
              cacheReadTokens: Number(ev.usage.cache_read_input_tokens ?? 0),
              cacheWriteTokens: Number(ev.usage.cache_creation_input_tokens ?? 0),
              costUsd: 0, // Covered by subscription
            };
          }
          if (ev.is_error) {
            const errText = String(ev.result ?? ev.error ?? 'CLI run error');
            const quota = isCliQuotaError(errText);
            yield { type: 'failed', error: errText, retryable: quota, quotaExhausted: quota };
            return;
          }
        }

        // Fallback raw sentinel detection in unexpected JSON shapes (after session_id already emitted)
        if (!pausedApproval) {
          const directPause = extractPauseApprovalId(trimmed);
          if (directPause) {
            pausedApproval = { approvalId: directPause, callId: 'cli_tool' };
            killChild();
            break;
          }
        }
      }

      const exitCode = await new Promise<number | null>((resolve) => {
        if (spawnErr) return resolve(1);
        if (!child || child.exitCode !== null) return resolve(child?.exitCode ?? 0);
        child.once('close', (code) => resolve(code));
        child.once('error', () => resolve(1));
      });

      if (spawnErr) throw spawnErr;

      if (pausedApproval) {
        yield { type: 'paused_for_approval', approvalId: pausedApproval.approvalId, callId: pausedApproval.callId };
        return;
      }

      if (req.signal.aborted) {
        yield { type: 'failed', error: 'Cancelled by user.', retryable: false };
        return;
      }

      if (exitCode && exitCode !== 0) {
        const msg = cliErrorMsg || stderrBuf.trim() || `${this.id} exited with code ${exitCode}`;
        const quota = isCliQuotaError(msg);
        yield { type: 'failed', error: msg, retryable: quota, quotaExhausted: quota };
        return;
      }

      const trimmedFinal = finalText.trim();
      if (trimmedFinal) {
        await req.onMessagesUpdate?.([...req.messages, { role: 'assistant', content: trimmedFinal }]);
      }
      yield { type: 'completed', finalText: trimmedFinal };
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      const quota = isCliQuotaError(msg) || (err as NodeJS.ErrnoException)?.code === 'ENOENT';
      yield { type: 'failed', error: msg, retryable: quota, quotaExhausted: quota };
    } finally {
      req.signal.removeEventListener('abort', onAbort);
      killChild();
      try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}
