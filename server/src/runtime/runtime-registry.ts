import { DirectApiRuntime } from './direct-api.js';
import { SubscriptionCliRuntime } from './subscription-cli.js';
import type { AgentRuntime, ResolvedModelRoute } from './types.js';

// Runtime registry (lazy-initialized to avoid ESM circular-init TDZ; injectable in tests).
let directRuntime: AgentRuntime | null = null;
let claudeCliRuntime: AgentRuntime | null = null;
let codexCliRuntime: AgentRuntime | null = null;

export function configureRuntimes(overrides: {
  direct?: AgentRuntime;
  claude?: AgentRuntime;
  codex?: AgentRuntime;
}) {
  if (overrides.direct) directRuntime = overrides.direct;
  if (overrides.claude) claudeCliRuntime = overrides.claude;
  if (overrides.codex) codexCliRuntime = overrides.codex;
}

export function runtimeFor(id: ResolvedModelRoute['runtimeId']): AgentRuntime {
  if (id === 'claude-sub') return (claudeCliRuntime ??= new SubscriptionCliRuntime('claude-sub'));
  if (id === 'codex-sub') return (codexCliRuntime ??= new SubscriptionCliRuntime('codex-sub'));
  return (directRuntime ??= new DirectApiRuntime());
}
