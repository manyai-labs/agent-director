import type { Memory } from '../types.js';

export const STUDIO_ACTIONS = [
  'approve_belief',
  'reject_belief',
  'edit_belief',
  'supersede_belief',
  'lock_brief_section',
  'resolve_contradiction',
  'apply_skill_draft',
  'reject_skill_draft',
] as const;

export type StudioActionType = (typeof STUDIO_ACTIONS)[number];

export interface SessionStartResult {
  coreProfile?: string | null;
  projectBrief?: string | null;
  handoff?: string | null;
}

export interface RoutedMemoryContext {
  /** Strictly cacheable ratified L3 Core Profile + L2 Project Brief (taint level 1: local_ratified). */
  prefix: string;
  cachePrefixSha256: string | null;
  /** Dynamic routed skills + cortex memories, already fenced as untrusted evidence (taint level 3). */
  dynamic: string;
  /** Names of skills routed on this turn (for run spool telemetry). */
  routedSkills: string[];
  usedFallback: boolean;
  providerId: 'ali-memory' | 'sqlite';
}

export interface MemoryRecallHit {
  id: string;
  text: string;
  score?: number;
  source?: string;
  createdAt?: number;
}

export interface StudioInboxPayload {
  available: boolean;
  dashboardUrl: string | null;
  beliefs: any[];
  contradictions: any[];
  skillDrafts: any[];
  morningDigest: any | null;
  counts: { total: number; beliefs: number; contradictions: number; skillDrafts: number };
}

export interface MemoryProvider {
  readonly id: 'ali-memory' | 'sqlite';
  isAvailable(): boolean;
  sessionStart(botId: string, sessionId?: string): Promise<SessionStartResult | null>;
  routeContext(botId: string, query: string): Promise<RoutedMemoryContext>;
  recall(botId: string, query: string, limit?: number): Promise<MemoryRecallHit[]>;
  saveRatified(botId: string, text: string, opts?: { source?: 'chat' | 'learned'; id?: string }): Promise<{ ok: boolean; memoryId?: string; error?: string }>;
  forgetRatified(botId: string, memoryId: string): Promise<{ ok: boolean; error?: string }>;
  feedback(botId: string, memoryId: string, kind: 'helpful' | 'wrong' | 'outdated'): Promise<{ ok: boolean; error?: string }>;
  listMemories(botId: string): Promise<Memory[]>;
  studioInbox(botId?: string, limit?: number): Promise<StudioInboxPayload>;
  studioAction(action: StudioActionType, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  dashboardUrl(): string | null;
}
