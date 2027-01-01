import fs from 'node:fs';
import { createRoom, roomMembers } from '../agent/rooms.js';
import { agentCount, UserError } from '../bots.js';
import { parseMarkdownWithFrontmatter } from '../catalog/markdown.js';
import {
  attachLegalSkillPacksToBot,
  catalogTemplateVersion,
  ensureStarterCatalogSeeded,
  extractSkillPackSlugs,
  hireMarkdownBot,
} from '../catalog/sync.js';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { hub } from '../lib/hub.js';
import {
  CANLAW_DEFAULT_COMMAND,
  CANLAW_PRESET_SLUG,
  getBotMcpServerIds,
  getMcpServerRow,
  GRAPHITI_DEFAULT_URL,
  GRAPHITI_PRESET_SLUG,
  installCanlawPreset,
  installGraphitiLegalPreset,
  setBotMcpServerIds,
  toMcpServerSummary,
} from '../mcp/client.js';
import { recordAudit } from '../policy/broker.js';
import { ensureLocalOllamaProvider, type EnsureLocalOllamaResult } from '../providers/local-ollama.js';
import { isInstanceOwner } from '../runtime-settings.js';
import { getBot } from '../store.js';
import type { Bot } from '../types.js';

/**
 * 1-Click Legal AI Team Deployment (`deployLegalTeam`).
 *
 * Idempotently provisions:
 * 1. Local CanLaw (`canlaw`) stdio MCP server when present & permitted (never fails on CI).
 * 2. Local Ollama (`custom` loopback provider) with `zdr_verified = 1` & `disable_prompt_cache = 1` when reachable.
 * 3. All 5 legal specialist bots from `catalog/legal/bots/*.md` with their `catalog/legal/skills/` `SKILL.md` packs.
 * 4. Active `canlaw` MCP bindings on `canlii-researcher`, `filing-compliance-auditor`, and `legal-director`.
 * 5. Multi-bot `"Legal War Room"` (`kind = 'room'`) containing all 5 legal specialist bot IDs.
 */

export const LEGAL_TEAM_SLUGS = [
  'legal-director',
  'canlii-researcher',
  'motion-affidavit-drafter',
  'filing-compliance-auditor',
  'dockets-deadlines-clerk',
  'legal-intake-coordinator',
] as const;

export type LegalTeamSlug = (typeof LEGAL_TEAM_SLUGS)[number];

const LEGAL_BOT_CANONICAL_NAMES: Readonly<Record<LegalTeamSlug, string>> = {
  'legal-director': 'Legal Director',
  'canlii-researcher': 'CanLII Researcher',
  'motion-affidavit-drafter': 'Motion & Affidavit Drafter',
  'filing-compliance-auditor': 'Filing Compliance Auditor',
  'dockets-deadlines-clerk': 'Dockets & Deadlines Clerk',
  'legal-intake-coordinator': 'Legal Intake & Client-Care Coordinator',
};

export const CANLAW_BOUND_LEGAL_SLUGS: ReadonlySet<string> = new Set<string>([
  'canlii-researcher',
  'filing-compliance-auditor',
  'legal-director',
]);

export const GRAPHITI_BOUND_LEGAL_SLUGS: ReadonlySet<string> = new Set<string>([
  'legal-director',
  'motion-affidavit-drafter',
  'canlii-researcher',
]);

export const LEGAL_WAR_ROOM_NAME = 'Legal War Room';

export interface DeployLegalTeamOptions {
  includeOllama?: boolean;
  includeCanlaw?: boolean;
  includeGraphiti?: boolean;
  createWarRoom?: boolean;
  syncPrompts?: boolean;
}

export interface LegalTeamCanlawStatus {
  installed: boolean;
  active: boolean;
  created: boolean;
  serverId: string | null;
  toolCount: number;
  boundBotIds: string[];
  skippedReason?: string;
  error?: string;
}

export interface LegalTeamWarRoomResult {
  id: string;
  name: string;
  created: boolean;
  memberIds: string[];
  bot: Bot | null;
}

export interface DeployLegalTeamResult {
  ok: true;
  bots: Bot[];
  createdBots: Bot[];
  reusedBots: Bot[];
  skillsAttached: number;
  promptsSynced: number;
  warRoom: LegalTeamWarRoomResult | null;
  canlaw: LegalTeamCanlawStatus;
  graphiti?: LegalTeamCanlawStatus;
  ollama: EnsureLocalOllamaResult;
}

function findExistingLegalBotRow(userId: string, slug: LegalTeamSlug, catalogName: string): any | null {
  const bySlug = db
    .prepare(
      `SELECT * FROM bots
       WHERE user_id=? AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0
         AND lower(COALESCE(source_catalog_slug,'')) = lower(?)
       ORDER BY created_at ASC LIMIT 1`,
    )
    .get(userId, slug) as any;
  if (bySlug) return bySlug;

  const byName = db
    .prepare(
      `SELECT * FROM bots
       WHERE user_id=? AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0
         AND (lower(name) = lower(?) OR lower(name) = lower(?))
       ORDER BY created_at ASC LIMIT 1`,
    )
    .get(userId, catalogName, LEGAL_BOT_CANONICAL_NAMES[slug]) as any;
  return byName ?? null;
}

async function ensureCanlawForTeam(userId: string, includeCanlaw: boolean): Promise<LegalTeamCanlawStatus> {
  const existing = getMcpServerRow(userId, CANLAW_PRESET_SLUG);
  if (existing && existing.status === 'active') {
    const summary = toMcpServerSummary(existing);
    return {
      installed: true,
      active: true,
      created: false,
      serverId: existing.id,
      toolCount: summary.toolCount,
      boundBotIds: [],
    };
  }

  if (!includeCanlaw) {
    return {
      installed: Boolean(existing),
      active: false,
      created: false,
      serverId: existing?.id ?? null,
      toolCount: 0,
      boundBotIds: [],
      skippedReason: 'disabled_by_option',
    };
  }

  const command = (process.env.CANLAW_BIN?.trim() || CANLAW_DEFAULT_COMMAND).trim();
  const binaryExists = (() => {
    try {
      return Boolean(command) && fs.existsSync(command) && fs.statSync(command).isFile();
    } catch {
      return false;
    }
  })();

  if (!binaryExists) {
    return {
      installed: Boolean(existing),
      active: false,
      created: false,
      serverId: existing?.id ?? null,
      toolCount: 0,
      boundBotIds: [],
      skippedReason: 'binary_not_found',
    };
  }

  const userRow = db.prepare('SELECT email FROM users WHERE id=?').get(userId) as { email?: string | null } | undefined;
  if (!env.localOnly || (userRow && !isInstanceOwner(userRow))) {
    return {
      installed: Boolean(existing),
      active: false,
      created: false,
      serverId: existing?.id ?? null,
      toolCount: 0,
      boundBotIds: [],
      skippedReason: 'local_single_owner_required',
    };
  }

  try {
    const res = await installCanlawPreset(userId, { command });
    const active = res.server.status === 'active';
    return {
      installed: true,
      active,
      created: res.created,
      serverId: res.server.id,
      toolCount: res.server.toolCount,
      boundBotIds: [],
      ...(res.testResult.error ? { error: res.testResult.error } : {}),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      installed: Boolean(existing),
      active: false,
      created: false,
      serverId: existing?.id ?? null,
      toolCount: 0,
      boundBotIds: [],
      error: msg.slice(0, 300),
    };
  }
}

async function ensureGraphitiForTeam(userId: string, includeGraphiti: boolean): Promise<LegalTeamCanlawStatus> {
  const existing = getMcpServerRow(userId, GRAPHITI_PRESET_SLUG);
  if (existing && existing.status === 'active') {
    const summary = toMcpServerSummary(existing);
    return {
      installed: true,
      active: true,
      created: false,
      serverId: existing.id,
      toolCount: summary.toolCount,
      boundBotIds: [],
    };
  }
  if (!includeGraphiti) {
    return {
      installed: Boolean(existing),
      active: false,
      created: false,
      serverId: existing?.id ?? null,
      toolCount: 0,
      boundBotIds: [],
      skippedReason: 'disabled_by_option',
    };
  }
  const userRow = db.prepare('SELECT email FROM users WHERE id=?').get(userId) as { email?: string | null } | undefined;
  if (!env.localOnly || (userRow && !isInstanceOwner(userRow))) {
    return {
      installed: Boolean(existing),
      active: false,
      created: false,
      serverId: existing?.id ?? null,
      toolCount: 0,
      boundBotIds: [],
      skippedReason: 'local_single_owner_required',
    };
  }
  const url = (process.env.GRAPHITI_MCP_URL?.trim() || GRAPHITI_DEFAULT_URL).trim();
  let reachable = false;
  try {
    const probe = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bothq-probe', version: '1.0' } },
      }),
      signal: AbortSignal.timeout(1_500),
    });
    reachable = probe.ok;
    await probe.body?.cancel().catch(() => {});
  } catch {
    reachable = false;
  }
  if (!reachable) {
    return {
      installed: Boolean(existing),
      active: false,
      created: false,
      serverId: existing?.id ?? null,
      toolCount: 0,
      boundBotIds: [],
      skippedReason: 'unreachable',
    };
  }
  try {
    const res = await installGraphitiLegalPreset(userId, { url });
    return {
      installed: true,
      active: res.server.status === 'active' && res.testResult.ok,
      created: res.created,
      serverId: res.server.id,
      toolCount: res.server.toolCount,
      boundBotIds: [],
      ...(res.testResult.error ? { error: res.testResult.error } : {}),
    };
  } catch (err: unknown) {
    return {
      installed: Boolean(existing),
      active: false,
      created: false,
      serverId: existing?.id ?? null,
      toolCount: 0,
      boundBotIds: [],
      error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    };
  }
}

function ensureLegalWarRoom(userId: string, legalBotIds: string[]): LegalTeamWarRoomResult {
  const uniqueLegalIds = [...new Set(legalBotIds)];
  const existing = db
    .prepare("SELECT * FROM bots WHERE user_id=? AND kind='room' AND lower(name)=lower(?) ORDER BY created_at ASC LIMIT 1")
    .get(userId, LEGAL_WAR_ROOM_NAME) as any;

  if (existing) {
    const currentMemberIds = roomMembers(existing.id).map((m) => m.id);
    const mergedIds = [...new Set([...currentMemberIds, ...uniqueLegalIds])];
    const changed =
      mergedIds.length !== currentMemberIds.length ||
      mergedIds.some((id, idx) => currentMemberIds[idx] !== id);
    if (changed) {
      db.prepare('UPDATE bots SET members=?, description=?, updated_at=? WHERE id=?').run(
        JSON.stringify(mergedIds),
        `Group chat with ${mergedIds.length} Bots`,
        now(),
        existing.id,
      );
    }
    return {
      id: String(existing.id),
      name: String(existing.name),
      created: false,
      memberIds: mergedIds,
      bot: getBot(String(existing.id)),
    };
  }

  const roomId = createRoom(userId, LEGAL_WAR_ROOM_NAME, uniqueLegalIds);
  return {
    id: roomId,
    name: LEGAL_WAR_ROOM_NAME,
    created: true,
    memberIds: uniqueLegalIds,
    bot: getBot(roomId),
  };
}

/**
 * Idempotently deploy the complete 5-specialist Legal AI Team, attach all matching
 * `catalog/legal/skills/` `SKILL.md` packs, configure local Ollama & CanLaw MCP when
 * available, and create/update the `"Legal War Room"` group chat.
 */
export async function deployLegalTeam(
  userId: string,
  opts: DeployLegalTeamOptions = {},
): Promise<DeployLegalTeamResult> {
  const includeCanlaw = opts.includeCanlaw !== false;
  const includeGraphiti = opts.includeGraphiti !== false;
  const includeOllama = opts.includeOllama !== false;
  const createWarRoomOpt = opts.createWarRoom !== false;
  const syncPromptsOpt = opts.syncPrompts === true;

  // 1. Seed / refresh built-in legal catalog templates before inspecting headroom
  ensureStarterCatalogSeeded();

  const catalogRows = new Map<LegalTeamSlug, any>();
  for (const slug of LEGAL_TEAM_SLUGS) {
    const row = db.prepare('SELECT * FROM catalog_bots WHERE slug=?').get(slug) as any;
    if (!row) {
      throw new UserError(`Legal catalog template "${slug}" is missing from catalog_bots.`);
    }
    catalogRows.set(slug, row);
  }

  // 2. Pre-flight MAX_BOTS headroom check so we fail cleanly instead of creating a partial team
  const existingBySlug = new Map<LegalTeamSlug, any>();
  let neededToCreate = 0;
  for (const slug of LEGAL_TEAM_SLUGS) {
    const catRow = catalogRows.get(slug)!;
    const existing = findExistingLegalBotRow(userId, slug, String(catRow.name));
    if (existing) {
      existingBySlug.set(slug, existing);
    } else {
      neededToCreate++;
    }
  }

  if (neededToCreate > 0) {
    const currentTotal = agentCount();
    const headroom = Math.max(0, env.maxBots - currentTotal);
    if (neededToCreate > headroom) {
      throw new UserError(
        `Cannot deploy the 5-bot Legal Team: ${neededToCreate} new bot slot(s) required, but host MAX_BOTS=${env.maxBots} currently has ${currentTotal} active bot(s) (${headroom} slot(s) free). Increase MAX_BOTS (e.g. MAX_BOTS=${Math.max(10, currentTotal + neededToCreate)}) or remove unused bots and try again.`,
      );
    }
  }

  // 3. Idempotently ensure CanLaw MCP preset, Graphiti Legal Graph & Local Ollama provider (none fail deployment if absent)
  const canlaw = await ensureCanlawForTeam(userId, includeCanlaw);
  const graphiti = await ensureGraphitiForTeam(userId, includeGraphiti);
  const ollama: EnsureLocalOllamaResult = includeOllama
    ? await ensureLocalOllamaProvider(userId).catch((err: unknown) => ({
        ok: false,
        created: false,
        credentialId: null,
        baseUrl: null,
        models: [],
        recommendedModel: null,
        error: err instanceof Error ? err.message : String(err),
      }))
    : {
        ok: false,
        created: false,
        credentialId: null,
        baseUrl: null,
        models: [],
        recommendedModel: null,
      };

  // 4. Hire or reuse all 5 legal specialists, attach SKILL.md packs, bind active CanLaw MCP
  const bots: Bot[] = [];
  const createdBots: Bot[] = [];
  const reusedBots: Bot[] = [];
  let skillsAttached = 0;
  let promptsSynced = 0;

  for (const slug of LEGAL_TEAM_SLUGS) {
    const catRow = catalogRows.get(slug)!;
    const existing = existingBySlug.get(slug);
    let bot: Bot;
    let wasCreated = false;

    if (existing) {
      const botId = String(existing.id);
      if (!existing.source_catalog_slug) {
        db.prepare('UPDATE bots SET source_catalog_slug=?, updated_at=? WHERE id=?').run(slug, now(), botId);
      }
      if (syncPromptsOpt) {
        const parsed = parseMarkdownWithFrontmatter(String(catRow.body ?? ''));
        const nextInstructions = parsed.body.trim();
        const nextVer = catalogTemplateVersion(catRow);
        if (nextInstructions && String(existing.instructions ?? '').trim() !== nextInstructions) {
          db.prepare(
            'UPDATE bots SET instructions=?, source_catalog_slug=?, source_catalog_version=?, updated_at=? WHERE id=?',
          ).run(nextInstructions, slug, nextVer, now(), botId);
          promptsSynced++;
        }
      }
      const packSlugs = extractSkillPackSlugs(String(catRow.body ?? ''), slug);
      const attached = attachLegalSkillPacksToBot(botId, packSlugs);
      skillsAttached += attached.attached;
      if (attached.attached > 0) {
        hub.emit(userId, { type: 'skills', botId });
      }
      bot = getBot(botId)!;
    } else {
      const hired = hireMarkdownBot(userId, String(catRow.body ?? ''), {
        slug,
        sourceCatalogSlug: slug,
        sourceCatalogVersion: catalogTemplateVersion(catRow),
        actor: 'user',
      });
      bot = hired.bot;
      wasCreated = true;
      skillsAttached += hired.imported.skills;
    }

    // Bind newly deployed (or unconfigured) legal specialists:
    // Prefer active ZDR-verified Venice Private AI (deepseek-v4-1-flash-1214-unrestricted)
    // with Local Ollama fallback when configured; otherwise bind directly to Local Ollama
    // so `strict_local` matters work out-of-the-box without hitting cloud/CLI privacy blocks.
    if (!bot.provider && !bot.model) {
      const veniceZdr = db
        .prepare(
          "SELECT id FROM provider_credentials WHERE user_id=? AND provider_id='venice' AND status='active' AND zdr_verified=1 LIMIT 1",
        )
        .get(userId) as { id: string } | undefined;
      if (veniceZdr) {
        db.prepare(
          "UPDATE bots SET provider='venice', model='deepseek-v4-1-flash-1214-unrestricted', auth_preference='api_key_only', fallback_provider_id=?, fallback_model_id=?, updated_at=? WHERE id=?",
        ).run(
          ollama.ok && ollama.recommendedModel ? 'custom' : null,
          ollama.ok && ollama.recommendedModel ? ollama.recommendedModel : null,
          now(),
          bot.id,
        );
        bot = getBot(bot.id) ?? bot;
      } else if (ollama.ok && ollama.recommendedModel) {
        db.prepare("UPDATE bots SET provider='custom', model=?, auth_preference='api_key_only', updated_at=? WHERE id=?").run(
          ollama.recommendedModel,
          now(),
          bot.id,
        );
        bot = getBot(bot.id) ?? bot;
      }
    }

    // Bind active CanLaw & Graphiti Legal Graph MCP servers to matching legal specialists
    const mcpIdsToAdd: string[] = [];
    if (canlaw.active && canlaw.serverId && CANLAW_BOUND_LEGAL_SLUGS.has(slug)) {
      mcpIdsToAdd.push(canlaw.serverId);
      if (!canlaw.boundBotIds.includes(bot.id)) canlaw.boundBotIds.push(bot.id);
    }
    if (graphiti.active && graphiti.serverId && GRAPHITI_BOUND_LEGAL_SLUGS.has(slug)) {
      mcpIdsToAdd.push(graphiti.serverId);
      if (!graphiti.boundBotIds.includes(bot.id)) graphiti.boundBotIds.push(bot.id);
    }
    if (mcpIdsToAdd.length > 0) {
      const currentMcpIds = getBotMcpServerIds(bot.id);
      const merged = [...new Set([...currentMcpIds, ...mcpIdsToAdd])];
      if (merged.length !== currentMcpIds.length) {
        setBotMcpServerIds(userId, bot.id, merged);
      }
    }

    bots.push(bot);
    if (wasCreated) createdBots.push(bot);
    else reusedBots.push(bot);
  }

  // 5. Create or reuse "Legal War Room" group containing all 5 legal specialist bot IDs
  const warRoom = createWarRoomOpt
    ? ensureLegalWarRoom(
        userId,
        bots.map((b) => b.id),
      )
    : null;

  // 6. Audit log & SSE roster notification
  recordAudit({
    userId,
    actor: 'user',
    action: 'legal:deploy_team',
    detail: {
      totalBots: bots.length,
      createdBotIds: createdBots.map((b) => b.id),
      reusedBotIds: reusedBots.map((b) => b.id),
      skillsAttached,
      promptsSynced,
      warRoomId: warRoom?.id ?? null,
      warRoomCreated: warRoom?.created ?? false,
      canlawActive: canlaw.active,
      canlawServerId: canlaw.serverId,
      canlawBoundBotIds: canlaw.boundBotIds,
      graphitiActive: graphiti.active,
      graphitiServerId: graphiti.serverId,
      graphitiBoundBotIds: graphiti.boundBotIds,
      ollamaOk: ollama.ok,
      ollamaCreated: ollama.created,
      ollamaBaseUrl: ollama.baseUrl,
      ollamaRecommendedModel: ollama.recommendedModel,
    },
  });

  hub.emit(userId, { type: 'roster' });

  return {
    ok: true,
    bots,
    createdBots,
    reusedBots,
    skillsAttached,
    promptsSynced,
    warRoom,
    canlaw,
    graphiti,
    ollama,
  };
}
