import { db, now } from '../db.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';
import { recordAudit } from '../policy/broker.js';
import { getBotRow } from '../store.js';
import type { Skill, SkillSource } from '../types.js';

export const MAX_SKILL_NAME_LEN = 80;
export const MAX_SKILL_DESC_LEN = 300;
export const MAX_SKILL_BODY_LEN = 20_000;

export function toSkill(s: any): Skill {
  return {
    id: String(s.id),
    botId: String(s.bot_id),
    name: String(s.name),
    description: String(s.description ?? ''),
    body: String(s.body),
    version: Math.max(1, Number(s.version ?? 1) || 1),
    source: (s.source || 'manual') as SkillSource,
    createdAt: Number(s.created_at),
    updatedAt: Number(s.updated_at ?? s.created_at),
  };
}

export function listBotSkills(botId: string): Skill[] {
  return (db.prepare('SELECT * FROM skills WHERE bot_id=? ORDER BY created_at ASC').all(botId) as any[]).map(toSkill);
}

export function findBotSkill(botId: string, idOrName: string): Skill | null {
  const key = idOrName.trim();
  if (!key) return null;
  const row = (
    db.prepare('SELECT * FROM skills WHERE bot_id=? AND id=?').get(botId, key) ??
    db.prepare('SELECT * FROM skills WHERE bot_id=? AND lower(name)=lower(?)').get(botId, key)
  ) as any;
  return row ? toSkill(row) : null;
}

export function createBotSkill(opts: {
  userId: string;
  botId: string;
  name: string;
  description?: string;
  body: string;
  source?: SkillSource;
  actor?: 'user' | 'bot' | 'system';
  actorBotId?: string;
}): { ok: true; skill: Skill } | { ok: false; error: string; existingSkillId?: string } {
  const name = opts.name.trim().slice(0, MAX_SKILL_NAME_LEN);
  const body = opts.body.trim().slice(0, MAX_SKILL_BODY_LEN);
  const description = (opts.description ?? '').trim().slice(0, MAX_SKILL_DESC_LEN);
  if (!name) return { ok: false, error: 'Give the skill a non-empty name.' };
  if (!body) return { ok: false, error: 'Write the step-by-step instructions (body) for this skill.' };

  const existing = db
    .prepare('SELECT id, name FROM skills WHERE bot_id=? AND lower(name)=lower(?)')
    .get(opts.botId, name) as { id: string; name: string } | undefined;
  if (existing) {
    return {
      ok: false,
      existingSkillId: existing.id,
      error: `Skill "${existing.name}" already exists on this bot (id: ${existing.id}). Use update_skill to evolve it instead of duplicating.`,
    };
  }

  const id = newId('skl');
  const ts = now();
  const source: SkillSource = opts.source ?? 'manual';
  db.prepare(
    'INSERT INTO skills(id,bot_id,name,description,body,version,source,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?,?)',
  ).run(id, opts.botId, name, description, body, source, ts, ts);

  const skill = toSkill(db.prepare('SELECT * FROM skills WHERE id=?').get(id));
  recordAudit({
    userId: opts.userId,
    botId: opts.botId,
    actor: opts.actor ?? 'bot',
    action: 'skill:create',
    detail: {
      skillId: skill.id,
      name: skill.name,
      source: skill.source,
      version: skill.version,
      ...(opts.actorBotId && opts.actorBotId !== opts.botId ? { createdByBotId: opts.actorBotId } : {}),
    },
  });
  hub.emit(opts.userId, { type: 'skills', botId: opts.botId });
  return { ok: true, skill };
}

export function updateBotSkill(opts: {
  userId: string;
  botId: string;
  skillId?: string;
  name?: string;
  newName?: string;
  description?: string;
  body: string;
  changeNote?: string;
  source?: SkillSource;
  actor?: 'user' | 'bot' | 'system';
  actorBotId?: string;
}): { ok: true; skill: Skill; previousVersion: number } | { ok: false; error: string } {
  const lookup = (opts.skillId?.trim() || opts.name?.trim() || '');
  if (!lookup) return { ok: false, error: 'Provide either skill_id or name to identify the skill to update.' };
  const existing = findBotSkill(opts.botId, lookup);
  if (!existing) {
    return { ok: false, error: `No skill matching "${lookup}" found on this bot. Use list_skills to inspect existing skills or create_skill to add a new one.` };
  }

  const nextName = (opts.newName !== undefined ? opts.newName.trim() : existing.name).slice(0, MAX_SKILL_NAME_LEN);
  const nextBody = opts.body.trim().slice(0, MAX_SKILL_BODY_LEN);
  const nextDesc = (opts.description !== undefined ? opts.description.trim() : existing.description).slice(0, MAX_SKILL_DESC_LEN);
  if (!nextName) return { ok: false, error: 'Skill name cannot be empty.' };
  if (!nextBody) return { ok: false, error: 'Updated skill body cannot be empty.' };

  if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
    const clash = db
      .prepare('SELECT id FROM skills WHERE bot_id=? AND lower(name)=lower(?) AND id<>?')
      .get(opts.botId, nextName, existing.id) as { id: string } | undefined;
    if (clash) return { ok: false, error: `Another skill named "${nextName}" already exists on this bot.` };
  }

  const prevVersion = existing.version ?? 1;
  const nextVersion = prevVersion + 1;
  const nextSource: SkillSource = opts.source ?? existing.source ?? 'manual';
  db.prepare(
    'UPDATE skills SET name=?, description=?, body=?, version=?, source=?, updated_at=? WHERE id=?',
  ).run(nextName, nextDesc, nextBody, nextVersion, nextSource, now(), existing.id);

  const skill = toSkill(db.prepare('SELECT * FROM skills WHERE id=?').get(existing.id));
  recordAudit({
    userId: opts.userId,
    botId: opts.botId,
    actor: opts.actor ?? 'bot',
    action: 'skill:evolve',
    detail: {
      skillId: skill.id,
      name: skill.name,
      previousVersion: prevVersion,
      version: skill.version,
      source: skill.source,
      ...(opts.changeNote ? { changeNote: opts.changeNote.slice(0, 300) } : {}),
      ...(opts.actorBotId && opts.actorBotId !== opts.botId ? { updatedByBotId: opts.actorBotId } : {}),
    },
  });
  hub.emit(opts.userId, { type: 'skills', botId: opts.botId });
  return { ok: true, skill, previousVersion: prevVersion };
}

/** Produce a compact line-level preview diff for ApprovalCard `diffText` when evolving a skill. */
export function buildSkillPreviewDiff(opts: {
  action: 'create' | 'update';
  targetBotName: string;
  skillName: string;
  previousBody?: string;
  nextBody: string;
  changeNote?: string;
}): string {
  const header =
    opts.action === 'create'
      ? `+++ ${opts.targetBotName} / skill: ${opts.skillName} (new v1)`
      : `--- ${opts.targetBotName} / skill: ${opts.skillName} (current)\n+++ ${opts.targetBotName} / skill: ${opts.skillName} (evolved)`;
  const noteLine = opts.changeNote ? `\n# Note: ${opts.changeNote.trim().slice(0, 240)}` : '';
  if (opts.action === 'create' || !opts.previousBody) {
    const added = opts.nextBody
      .split('\n')
      .slice(0, 40)
      .map((l) => `+ ${l}`)
      .join('\n');
    return `${header}${noteLine}\n${added}`.slice(0, 4000);
  }
  const prevLines = opts.previousBody.split('\n');
  const nextLines = opts.nextBody.split('\n');
  const prevSet = new Set(prevLines);
  const nextSet = new Set(nextLines);
  const diffLines: string[] = [];
  for (const l of prevLines) {
    if (!nextSet.has(l)) diffLines.push(`- ${l}`);
  }
  for (const l of nextLines) {
    if (!prevSet.has(l)) diffLines.push(`+ ${l}`);
  }
  if (!diffLines.length) diffLines.push('  (content unchanged)');
  return `${header}${noteLine}\n${diffLines.slice(0, 60).join('\n')}`.slice(0, 4000);
}

/** Extract `botId` from an Ali Memory project key like `bothq:bot:<botId>`. */
export function botIdFromProjectKey(project?: string | null): string | null {
  if (!project || typeof project !== 'string') return null;
  const trimmed = project.trim();
  if (trimmed.startsWith('bothq:bot:')) {
    const id = trimmed.slice('bothq:bot:'.length).trim();
    return id || null;
  }
  return null;
}

/**
 * Mirror an approved Ali Memory `skill_draft` into the target bot's SQLite `skills` table
 * so evolved skills show up immediately in Bot Settings -> Skills and deterministic prompt prefixes.
 */
export function syncAliMemorySkillDraft(
  userId: string,
  payload: Record<string, unknown>,
  actionResult?: unknown,
): { synced: boolean; botId?: string; skill?: Skill } {
  const resObj = actionResult && typeof actionResult === 'object' ? (actionResult as Record<string, unknown>) : {};
  const draftObj =
    resObj.skill && typeof resObj.skill === 'object'
      ? (resObj.skill as Record<string, unknown>)
      : resObj.draft && typeof resObj.draft === 'object'
        ? (resObj.draft as Record<string, unknown>)
        : resObj;

  const projectRaw =
    (typeof payload.project === 'string' && payload.project) ||
    (typeof draftObj.project === 'string' && draftObj.project) ||
    (typeof resObj.project === 'string' && resObj.project) ||
    null;

  const rawBotId =
    botIdFromProjectKey(projectRaw) ||
    (typeof payload.botId === 'string' && payload.botId.trim()) ||
    (typeof draftObj.bot_id === 'string' && draftObj.bot_id.trim()) ||
    (typeof resObj.bot_id === 'string' && resObj.bot_id.trim()) ||
    null;

  if (!rawBotId) return { synced: false };
  const bot = getBotRow(rawBotId);
  if (!bot || bot.user_id !== userId || bot.kind === 'room') return { synced: false };

  const skillName = String(
    payload.skill_name ??
      payload.name ??
      payload.title ??
      draftObj.skill_name ??
      draftObj.name ??
      draftObj.title ??
      '',
  ).trim();
  const skillBody = String(
    payload.body ??
      payload.content ??
      payload.statement ??
      draftObj.body ??
      draftObj.content ??
      draftObj.skill_body ??
      payload.diff_text ??
      payload.diff ??
      draftObj.diff_text ??
      draftObj.diff ??
      '',
  ).trim();
  const skillDesc = String(payload.description ?? draftObj.description ?? 'Evolved via Ali Memory Studio').trim();

  if (!skillName || !skillBody) return { synced: false };

  const existing = findBotSkill(bot.id, skillName);
  if (existing) {
    const updated = updateBotSkill({
      userId,
      botId: bot.id,
      skillId: existing.id,
      description: skillDesc || existing.description,
      body: skillBody,
      changeNote: 'Applied Ali Memory skill draft',
      source: 'ali-memory',
      actor: 'user',
    });
    return updated.ok ? { synced: true, botId: bot.id, skill: updated.skill } : { synced: false };
  }

  const created = createBotSkill({
    userId,
    botId: bot.id,
    name: skillName,
    description: skillDesc,
    body: skillBody,
    source: 'ali-memory',
    actor: 'user',
  });
  return created.ok ? { synced: true, botId: bot.id, skill: created.skill } : { synced: false };
}
