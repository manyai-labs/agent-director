import { Cron } from 'croner';
import YAML from 'yaml';
import { z } from 'zod';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';
import { listPolicies, upsertPolicy } from '../policy/broker.js';
import { scheduleRoutine } from '../routines.js';
import { getBotRow, listRoutines, toBot } from '../store.js';

/**
 * Phase 3 Moonshot — Portable `.bot.yaml` Teammate Blueprints:
 * Export/import complete bots (persona, model routing, compute tier, policy profile,
 * starter routines, ratified skills & memories) in a clean, secret-free YAML format.
 *
 * Security invariants:
 * - Exports NEVER include API keys, OAuth tokens, user IDs, or private session credentials.
 * - Strict zero-eval safe YAML parser (supports mappings, sequences, block scalars `|`, scalars).
 * - Imports default to safe supply-chain clamps (`allow` policies clamped to `ask` unless
 *   `trustAllowPolicies=true`, imported routines created disabled unless `enableRoutines=true`).
 */

const BlueprintSchema = z.object({
  schema_version: z.number().int().min(1).max(2).default(1),
  kind: z.enum(['chief-of-staff-teammate', 'bot-hq-teammate']).default('chief-of-staff-teammate'),
  bot: z.object({
    name: z.string().trim().min(1).max(80),
    role: z.string().max(120).optional().default(''),
    description: z.string().max(1000).optional().default(''),
    instructions: z.string().max(20_000).optional().default(''),
    provider: z.string().max(60).optional().nullable(),
    model: z.string().max(120).optional().nullable(),
    auth_preference: z.enum(['subscription_first', 'api_key_only', 'subscription_only']).optional().default('subscription_first'),
    fallback_provider: z.string().max(60).optional().nullable(),
    fallback_model: z.string().max(120).optional().nullable(),
    compute_tier: z.enum(['headless', 'browser', 'desktop']).optional().default('headless'),
    voice: z.string().max(40).optional().default('luna'),
    voice_speed: z.number().min(0.7).max(1.5).optional().default(1),
    voice_language: z.string().max(24).optional().default('auto'),
  }),
  policies: z
    .array(
      z.object({
        tool_pattern: z.string().trim().min(1).max(120),
        mode: z.enum(['allow', 'ask', 'block']).default('ask'),
        require_max_taint: z.number().int().min(0).max(3).optional().default(2),
      }),
    )
    .max(100)
    .optional()
    .default([]),
  routines: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(120),
        schedule: z.string().trim().min(1).max(120),
        prompt: z.string().trim().min(1).max(8000),
        enabled: z.boolean().optional().default(false),
      }),
    )
    .max(30)
    .optional()
    .default([]),
  skills: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100),
        description: z.string().max(500).optional().default(''),
        content: z.string().max(20_000),
      }),
    )
    .max(50)
    .optional()
    .default([]),
  memories: z
    .array(
      z.object({
        text: z.string().trim().min(1).max(2000),
      }),
    )
    .max(100)
    .optional()
    .default([]),
});

export type BotBlueprint = z.infer<typeof BlueprintSchema>;

// ---------- safe YAML serializer & parser (yaml@2.9.1) ----------

export function serializeYaml(obj: unknown, _indent = 0): string {
  return YAML.stringify(obj, { lineWidth: 0 }).trimEnd();
}

function stripUnsafeKeys(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(stripUnsafeKeys);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = stripUnsafeKeys(v);
    }
    return out;
  }
  return val;
}

export function parseSafeYaml(yamlText: string): Record<string, unknown> {
  const root = YAML.parse(yamlText, {
    schema: 'core',
    maxAliasCount: 25,
    prettyErrors: true,
  });
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    throw new Error('Invalid YAML blueprint: expected top-level mapping');
  }
  return stripUnsafeKeys(root) as Record<string, unknown>;
}

// ---------- export & import ----------

export function exportBotBlueprintYaml(userId: string, botId: string): { filename: string; yaml: string; blueprint: BotBlueprint } | null {
  const b = getBotRow(botId);
  if (!b || b.user_id !== userId || b.kind === 'room') return null;

  const botPolicies = listPolicies(userId)
    .filter((p) => p.botId === botId)
    .map((p) => ({
      tool_pattern: p.toolPattern,
      mode: p.mode,
      require_max_taint: p.requireMaxTaint,
    }));

  const routines = listRoutines(botId)
    .filter((r) => !r.schedule.startsWith('event:'))
    .map((r) => ({
      name: r.name,
      schedule: r.schedule,
      prompt: r.prompt,
      enabled: false, // Exported disabled by default so importing never auto-fires background jobs silently
    }));

  const skills = (
    db.prepare('SELECT name, description, body FROM skills WHERE bot_id=? ORDER BY name ASC').all(botId) as any[]
  ).map((s) => ({
    name: s.name,
    description: s.description ?? '',
    content: s.body ?? '',
  }));

  const memories = (
    db.prepare('SELECT text FROM memories WHERE bot_id=? ORDER BY created_at DESC LIMIT 50').all(botId) as any[]
  ).map((m) => ({ text: String(m.text) }));

  const blueprint: BotBlueprint = {
    schema_version: 1,
    kind: 'chief-of-staff-teammate',
    bot: {
      name: b.name,
      role: b.label ?? '',
      description: b.description ?? '',
      instructions: b.instructions ?? '',
      provider: b.provider ?? null,
      model: b.model ?? null,
      auth_preference: (b.auth_preference || 'subscription_first') as any,
      fallback_provider: b.fallback_provider_id ?? null,
      fallback_model: b.fallback_model_id ?? null,
      compute_tier: (b.compute_tier || 'headless') as any,
      voice: b.voice || 'luna',
      voice_speed: Number(b.voice_speed ?? 1),
      voice_language: b.voice_language || 'auto',
    },
    policies: botPolicies,
    routines,
    skills,
    memories,
  };

  const slug = b.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'teammate';
  const header = `# Chief of Staff Portable Teammate Blueprint (secret-free)\n# Exported: ${new Date().toISOString()}\n`;
  return {
    filename: `${slug}.bot.yaml`,
    yaml: `${header}${serializeYaml(blueprint)}\n`,
    blueprint,
  };
}

export function importBotBlueprintYaml(
  userId: string,
  yamlText: string,
  opts: { trustAllowPolicies?: boolean; enableRoutines?: boolean; enqueue?: (botId: string, trigger: any) => void } = {},
): {
  bot: ReturnType<typeof toBot>;
  imported: {
    policies: number;
    routines: number;
    skills: number;
    memories: number;
    clampedAllowPolicies: number;
    pausedRoutines: number;
    enabledRoutines: number;
  };
} {
  const raw = parseSafeYaml(yamlText);
  const bp = BlueprintSchema.parse(raw);

  // Validate routine schedules before touching the database so invalid cron / event: schedules fail cleanly with 400.
  for (const r of bp.routines) {
    if (r.schedule.startsWith('event:')) {
      throw new Error(`Routine "${r.name}": event-triggered schedules cannot be imported from portable blueprints.`);
    }
    try {
      const probe = new Cron(r.schedule, { timezone: 'UTC', paused: true });
      probe.stop();
    } catch (err: any) {
      throw new Error(`Routine "${r.name}" has an invalid cron schedule "${r.schedule}": ${err?.message ?? err}`);
    }
  }

  const count = (db.prepare("SELECT COUNT(*) AS n FROM bots WHERE user_id=? AND hidden=0 AND kind!='room'").get(userId) as { n: number }).n;
  if (count >= env.maxBots) {
    throw new Error(`Maximum bot limit (${env.maxBots}) reached.`);
  }

  const botId = newId('bot');
  const ts = now();
  let clampedAllowPolicies = 0;
  let pausedRoutines = 0;
  let enabledRoutines = 0;

  const createdRoutines: { id: string; name: string; prompt: string; schedule: string }[] = [];

  db.transaction(() => {
    db.prepare(
      `INSERT INTO bots(
         id, user_id, name, label, description, instructions, is_primary, avatar_color,
         voice, voice_speed, voice_language, provider, model,
         auth_preference, fallback_provider_id, fallback_model_id, compute_tier,
         created_at, updated_at
       ) VALUES (?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      botId,
      userId,
      bp.bot.name,
      bp.bot.role,
      bp.bot.description,
      bp.bot.instructions,
      'blue',
      bp.bot.voice,
      bp.bot.voice_speed,
      bp.bot.voice_language,
      bp.bot.provider ?? null,
      bp.bot.model ?? null,
      bp.bot.auth_preference,
      bp.bot.fallback_provider ?? null,
      bp.bot.fallback_model ?? null,
      bp.bot.compute_tier,
      ts,
      ts,
    );

    for (const pol of bp.policies) {
      let mode = pol.mode;
      if (mode === 'allow' && !opts.trustAllowPolicies) {
        mode = 'ask';
        clampedAllowPolicies++;
      }
      upsertPolicy(userId, pol.tool_pattern, mode, {
        botId,
        requireMaxTaint: opts.trustAllowPolicies ? pol.require_max_taint : Math.min(pol.require_max_taint, 2),
      });
    }

    for (const r of bp.routines) {
      const rid = newId('rtn');
      const enabled = opts.enableRoutines && r.enabled ? 1 : 0;
      const lifecycleState = enabled ? 'active' : 'dry_run_pending';
      db.prepare(
        'INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,lifecycle_state,consecutive_failures,created_at) VALUES (?,?,?,?,?,?,?,0,?)',
      ).run(rid, botId, r.name, r.prompt, r.schedule, enabled, lifecycleState, ts);
      if (enabled) {
        enabledRoutines++;
        createdRoutines.push({ id: rid, name: r.name, prompt: r.prompt, schedule: r.schedule });
      } else {
        pausedRoutines++;
      }
    }

    for (const s of bp.skills) {
      db.prepare(
        "INSERT INTO skills(id,bot_id,name,description,body,version,source,created_at,updated_at) VALUES (?,?,?,?,?,1,'blueprint',?,?)",
      ).run(newId('skl'), botId, s.name, s.description, s.content, ts, ts);
    }

    for (const m of bp.memories) {
      db.prepare('INSERT INTO memories(id,bot_id,text,source,created_at) VALUES (?,?,?,?,?)')
        .run(newId('mem'), botId, m.text, 'blueprint', ts);
    }
  })();

  for (const r of createdRoutines) {
    scheduleRoutine({ id: r.id, botId, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: 'UTC' });
  }

  hub.emit(userId, { type: 'roster' });

  return {
    bot: toBot(getBotRow(botId)),
    imported: {
      policies: bp.policies.length,
      routines: bp.routines.length,
      skills: bp.skills.length,
      memories: bp.memories.length,
      clampedAllowPolicies,
      pausedRoutines,
      enabledRoutines,
    },
  };
}
