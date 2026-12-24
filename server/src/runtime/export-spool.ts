import fs from 'node:fs';
import path from 'node:path';
import { env } from '../env.js';
import { isSpoolAllowedForMatter, lookupRunMatterId } from '../legal/matters.js';
import { botProjectKey } from '../memory/ali-memory.js';

/**
 * Pre-redacted, credential-free NDJSON run spool writer for Ali Memory's closed-loop self-evolution
 * pipeline (`$DATA_DIR/exports/bothq-runs/<YYYY-MM-DD>/<runId>.jsonl`).
 *
 * Ensures Ali Memory never opens `bothq.db` directly and no secrets/tokens ever reach the spool.
 */

const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, '$1 [REDACTED_TOKEN]'],
  [/\b(sk-[a-zA-Z0-9_-]{16,}|xai-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_API_KEY]'],
  [/\b(bothq-(?:runtime|studio):(?:ro|rw):[^\s"']+)/gi, '[REDACTED_ALI_TOKEN]'],
  [/([?&](?:api_key|token|access_token|secret|key|password)=)[^&\s"']+/gi, '$1[REDACTED]'],
];

export function redactForSpool(text: string): string {
  let out = String(text ?? '');
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  // Also strip active process session/vault secrets verbatim if somehow echoed
  if (env.sessionSecret && env.sessionSecret.length >= 16) {
    out = out.split(env.sessionSecret).join('[REDACTED_SESSION_SECRET]');
  }
  if (env.vaultMasterKey && env.vaultMasterKey.length >= 16) {
    out = out.split(env.vaultMasterKey).join('[REDACTED_VAULT_KEY]');
  }
  return out;
}

export interface SpoolTurn {
  role: 'user' | 'assistant' | 'tool';
  text: string;
  toolName?: string;
  status?: string;
}

export interface RunSpoolRecord {
  schema_version: 1;
  source: 'bothq';
  run_id: string;
  bot_id: string;
  matter_id?: string | null;
  project: string;
  trigger_kind: string;
  status: string;
  served_provider: string | null;
  served_model: string | null;
  started_at: number;
  finished_at: number;
  turns: SpoolTurn[];
  tool_failures: number;
  retries: number;
  take_control_interventions: number;
  draft_card_edits: number;
  approval_denials: number;
  used_skills: string[];
}

export function writeRunSpool(record: Omit<RunSpoolRecord, 'schema_version' | 'source' | 'project'>, exportDir = env.aliMemoryExportDir): string | null {
  try {
    // Legal privilege wall: never spool runs from strict_local matters or any matter with spool_enabled = 0
    const effectiveMatterId = record.matter_id ?? lookupRunMatterId(record.run_id);
    if (effectiveMatterId && !isSpoolAllowedForMatter(effectiveMatterId)) {
      return null;
    }

    const day = new Date(record.finished_at || Date.now()).toISOString().slice(0, 10);
    const dir = path.join(exportDir, day);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safeRunId = record.run_id.replace(/[^a-zA-Z0-9._-]/g, '_');
    const filePath = path.join(dir, `${safeRunId}.jsonl`);

    const sanitized: RunSpoolRecord = {
      schema_version: 1,
      source: 'bothq',
      project: botProjectKey(record.bot_id),
      ...record,
      turns: record.turns.map((t) => ({
        role: t.role,
        text: redactForSpool(t.text).slice(0, 12_000),
        ...(t.toolName ? { toolName: t.toolName } : {}),
        ...(t.status ? { status: t.status } : {}),
      })),
    };

    fs.writeFileSync(filePath, JSON.stringify(sanitized) + '\n', { mode: 0o600 });
    return filePath;
  } catch (e: any) {
    console.warn('[spool] failed to write run spool:', e?.message ?? e);
    return null;
  }
}

/** Delete spool day directories older than `maxAgeDays` (default 14 days). */
export function pruneRunSpool(maxAgeDays = 14, exportDir = env.aliMemoryExportDir): number {
  let removed = 0;
  try {
    if (!fs.existsSync(exportDir)) return 0;
    const cutoff = Date.now() - maxAgeDays * 86_400_000;
    for (const entry of fs.readdirSync(exportDir)) {
      const full = path.join(exportDir, entry);
      const stat = fs.statSync(full);
      if (stat.mtimeMs < cutoff) {
        fs.rmSync(full, { recursive: true, force: true });
        removed++;
      }
    }
  } catch (e: any) {
    console.warn('[spool] prune failed:', e?.message ?? e);
  }
  return removed;
}
