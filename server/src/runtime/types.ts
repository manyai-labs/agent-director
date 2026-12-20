// Canonical Pluggable AgentRuntime Interface & Event Types (Chief of Staff)

export interface RuntimeMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: { callId: string; name: string; args: unknown }[];
  toolCallId?: string;
  toolName?: string;
}

export interface UnifiedToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export interface ResolvedModelRoute {
  runtimeId: 'direct-api' | 'claude-sub' | 'codex-sub' | 'hermes-legacy';
  providerId: string;
  modelId: string;
  wireProtocol: 'anthropic' | 'openai-compatible' | 'cli';
  baseUrl?: string;
  apiKey?: string;
  bearerToken?: string;
  extraBody?: Record<string, unknown>; // e.g. Venice venice_parameters
  contextWindow: number;
  fallback?: Omit<ResolvedModelRoute, 'fallback'>;
}

export interface ModelOption {
  id: string;
  label: string;
  providerId: string;
  contextWindow?: number;
  pricingInputPerM?: number;
  pricingOutputPerM?: number;
}

export type TaintLevel = 0 | 1 | 2 | 3;

export interface ToolDispatchOutcome {
  status: 'done' | 'error' | 'denied' | 'paused';
  output: string;
  summary?: string;
  durationMs: number;
  taintLevel: TaintLevel;
  approvalId?: string;
  endTurn?: boolean;
}

export interface RuntimeRunRequest {
  runId: string;
  botId: string;
  userId: string;
  systemPrefix: string;           // Strictly static persona + Ali Memory L3/L2 prefix (cacheable)
  dynamicContext: string;         // Fenced dynamic skills/memories (step 0 only) + apps summary
  messages: RuntimeMessage[];     // Canonical persisted conversation + tool history
  cliSessionId?: string;          // Resumable session ID for SubscriptionCliRuntime
  tools: UnifiedToolSpec[];
  modelRoute: ResolvedModelRoute;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  maxSteps: number;               // Default 30 (hard cap)
  budgetUsd: number;              // Mandatory per-run ceiling (default from user config)
  signal: AbortSignal;
  /** Drain unconsumed mid-run steer / handback inbox messages before each model step. */
  drainInbox?: (step: number) => RuntimeMessage[];
  /** Execute one tool call through RunEngine + PolicyBroker (exact callId binding). */
  executeTool?: (call: { callId: string; name: string; args: unknown; step: number }) => Promise<ToolDispatchOutcome>;
  /** Check whether run should abort due to spend or step budget before the next step. */
  checkBudget?: (step: number) => { allowed: boolean; reason?: string };
  /** Sync mutated conversation/tool history back to RunEngine state during/at end of a segment. */
  onMessagesUpdate?: (messages: RuntimeMessage[]) => void | Promise<void>;
}

export type RuntimeEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_start'; callId: string; name: string; args: unknown }
  | { type: 'tool_result'; callId: string; status: 'done' | 'error' | 'denied' | 'paused'; summary?: string; output: string; durationMs: number; taintLevel: TaintLevel }
  | { type: 'cli_session'; sessionId: string }
  | { type: 'usage'; provider: string; model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number; estimated?: boolean }
  | { type: 'paused_for_approval'; approvalId: string; callId: string }
  | { type: 'compacted'; usedTokens: number; contextWindow: number }
  | { type: 'completed'; finalText: string }
  | { type: 'failed'; error: string; retryable: boolean; quotaExhausted?: boolean };

export interface AgentRuntime {
  readonly id: 'direct-api' | 'claude-sub' | 'codex-sub' | 'hermes-legacy';
  runSegment(req: RuntimeRunRequest): AsyncIterable<RuntimeEvent>;
  listModels(userId: string, providerId: string): Promise<ModelOption[]>;
}
