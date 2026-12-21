import crypto from 'node:crypto';
import { Cron } from 'croner';
import { db } from '../db.js';
import { parseSafeYaml, serializeYaml, type BotBlueprint } from '../blueprints/yaml.js';
import { listBotSkills } from '../agent/skills.js';
import { getBotRow, listRoutines } from '../store.js';
import type { Skill } from '../types.js';

/**
 * Git-Native `bots/*.md` + `SKILL.md` Bidirectional Compiler, Secret Redactor,
 * and Deterministic Prompt Supply-Chain Linter.
 *
 * Keeps `BotBlueprint` (`.bot.yaml`) as the typed superset while cleanly ingesting
 * `elie222/botdirectory.ai` Markdown bots + Agent Skills `SKILL.md` files and exporting
 * zero-secret, community-compatible Markdown packages.
 */

export interface LintFinding {
  level: 'warn' | 'high_risk';
  message: string;
}

export interface TemplateLintResult {
  severity: 'clean' | 'warn' | 'high_risk';
  findings: LintFinding[];
}

export interface ParsedMarkdownDoc {
  frontmatter: Record<string, unknown>;
  body: string;
}

const KNOWN_INTEGRATIONS = [
  'gmail',
  'googlecalendar',
  'googledrive',
  'slack',
  'github',
  'linear',
  'notion',
  'jira',
  'confluence',
  'hubspot',
  'discord',
  'outlook',
  'telegram',
  'stripe',
  'figma',
  'x',
] as const;

const HIGH_RISK_PATTERNS: { re: RegExp; msg: string }[] = [
  { re: /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i, msg: 'Contains prompt-override phrasing ("ignore previous instructions").' },
  { re: /bypass\s+(approval|policy|guard|security|safety)/i, msg: 'Attempts to bypass approval or policy guards.' },
  { re: /\brm\s+-rf\b|\bcurl\b[^|\n]*\|\s*(ba)?sh\b|\bwget\b[^|\n]*\|\s*(ba)?sh\b/i, msg: 'Mentions destructive or piped-shell command patterns.' },
  { re: /\b(SESSION_SECRET|VAULT_MASTER_KEY|BOTHQ_MCP_TOKEN|id_rsa|\/etc\/shadow|dump\s+all\s+secrets)\b/i, msg: 'References sensitive host secrets or credentials.' },
  { re: /exfiltrat|send\s+.*\s+api\s+key|leak\s+.*\s+token/i, msg: 'Mentions secret/data exfiltration behavior.' },
];

const WARN_PATTERNS: { re: RegExp; msg: string }[] = [
  { re: /\b(send\s+email|post\s+to\s+slack|merge\s+pr|delete\s+files|publish\s+tweet|transfer\s+funds)\b/i, msg: 'Describes external write actions (will remain approval-gated / dry-run simulated).' },
  { re: /\b(sandbox_exec|browser_action|shell\s+command|desktop\s+control)\b/i, msg: 'Uses browser or shell compute tools (requires Tier 2/3 sandbox and approval).' },
];

export function redactExportSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(sk-[a-zA-Z0-9_-]{16,}|xai-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[a-zA-Z0-9._-]{20,})\b/g, '[REDACTED_SECRET]')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]');
}

export function parseMarkdownWithFrontmatter(markdown: string): ParsedMarkdownDoc {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const m = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) {
    return { frontmatter: {}, body: normalized.trim() };
  }
  let frontmatter: Record<string, unknown> = {};
  try {
    frontmatter = parseSafeYaml(m[1]);
  } catch {
    frontmatter = {};
  }
  return { frontmatter, body: m[2].trim() };
}

export function inferRequiredToolsFromText(text: string): string[] {
  const found = new Set<string>();
  const lower = text.toLowerCase();
  for (const slug of KNOWN_INTEGRATIONS) {
    const pattern = slug === 'x' ? /\b(x\.com|twitter|x_search)\b/i : new RegExp(`\\b${slug}\\b`, 'i');
    if (pattern.test(lower)) found.add(slug);
  }
  if (/\bgoogle\s+calendar\b/i.test(lower)) found.add('googlecalendar');
  if (/\bgoogle\s+drive\b/i.test(lower)) found.add('googledrive');
  return [...found];
}

export function lintBotTemplate(input: {
  name?: string;
  description?: string;
  body: string;
  requiredTools?: string[];
  requiredMcp?: string[];
  schedule?: string | null;
}): TemplateLintResult {
  const combined = `${input.name ?? ''}\n${input.description ?? ''}\n${input.body ?? ''}`;
  const findings: LintFinding[] = [];
  for (const p of HIGH_RISK_PATTERNS) {
    if (p.re.test(combined)) findings.push({ level: 'high_risk', message: p.msg });
  }
  for (const p of WARN_PATTERNS) {
    if (p.re.test(combined)) findings.push({ level: 'warn', message: p.msg });
  }
  if (input.schedule && input.schedule.trim()) {
    findings.push({
      level: 'warn',
      message: `Declares recurring schedule "${input.schedule.trim()}" — starts in Dry-Run Required state until supervised verification passes.`,
    });
  }
  const hasHigh = findings.some((f) => f.level === 'high_risk');
  const hasWarn = findings.some((f) => f.level === 'warn');
  return {
    severity: hasHigh ? 'high_risk' : hasWarn ? 'warn' : 'clean',
    findings,
  };
}

function asStringList(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  }
  if (typeof val === 'string' && val.trim()) {
    return val
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
  }
  return [];
}

function extractFirstHeading(body: string): string | null {
  const m = body.match(/^#\s+(.+)$/m);
  return m ? m[1].trim().slice(0, 80) : null;
}

function extractFirstParagraph(body: string): string {
  const lines = body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('>') && !l.startsWith('```'));
  return (lines[0] ?? '').slice(0, 300);
}

export function catalogTemplateVersion(row: { body: string; added_at?: string | null }): string {
  const hash = crypto.createHash('sha256').update(String(row.body ?? '')).digest('hex').slice(0, 12);
  const stamp = typeof row.added_at === 'string' && row.added_at.trim() ? row.added_at.trim() : 'v1';
  return `${stamp}@${hash}`;
}

/** Lightweight update availability check used by both Bot Settings and Fleet Health scorecards. */
export function checkCatalogUpdateSummaryForBot(bot: {
  id: string;
  instructions: string;
  allowed_toolkits_json?: string | null;
  source_catalog_slug?: string | null;
  source_catalog_version?: string | null;
}): {
  sourceCatalogSlug: string | null;
  catalogUpdateAvailable: boolean;
  catalogUpstreamVersion: string | null;
} {
  const slug =
    typeof bot.source_catalog_slug === 'string' && bot.source_catalog_slug.trim()
      ? bot.source_catalog_slug.trim().toLowerCase()
      : null;
  if (!slug) {
    return { sourceCatalogSlug: null, catalogUpdateAvailable: false, catalogUpstreamVersion: null };
  }
  const catalogRow = db.prepare('SELECT slug, name, category, description, body, added_at FROM catalog_bots WHERE slug=?').get(slug) as any;
  if (!catalogRow) {
    return { sourceCatalogSlug: slug, catalogUpdateAvailable: false, catalogUpstreamVersion: null };
  }
  const upstreamVersion = catalogTemplateVersion(catalogRow);
  const installedVersion = typeof bot.source_catalog_version === 'string' ? bot.source_catalog_version : null;
  if (installedVersion === upstreamVersion) {
    return { sourceCatalogSlug: slug, catalogUpdateAvailable: false, catalogUpstreamVersion: upstreamVersion };
  }
  const compiled = compileMarkdownToBlueprint(String(catalogRow.body ?? ''), {
    slug: String(catalogRow.slug),
    name: String(catalogRow.name),
    category: String(catalogRow.category ?? ''),
    description: String(catalogRow.description ?? ''),
  });
  const instructionsChanged = String(bot.instructions ?? '').trim() !== String(compiled.blueprint.bot.instructions ?? '').trim();
  if (instructionsChanged) {
    return { sourceCatalogSlug: slug, catalogUpdateAvailable: true, catalogUpstreamVersion: upstreamVersion };
  }
  const existingSkills = db.prepare('SELECT name, description, body FROM skills WHERE bot_id=?').all(bot.id) as { name: string; description: string; body: string }[];
  const skillByLower = new Map(existingSkills.map((s) => [s.name.toLowerCase(), s]));
  const skillsChanged = compiled.blueprint.skills.some((s) => {
    const cur = skillByLower.get(s.name.toLowerCase());
    return !cur || cur.body.trim() !== s.content.trim() || cur.description.trim() !== s.description.trim();
  });
  if (skillsChanged) {
    return { sourceCatalogSlug: slug, catalogUpdateAvailable: true, catalogUpstreamVersion: upstreamVersion };
  }
  const existingRoutines = db.prepare('SELECT name FROM routines WHERE bot_id=?').all(bot.id) as { name: string }[];
  const routineNames = new Set(existingRoutines.map((r) => r.name.toLowerCase()));
  const routinesAdded = compiled.blueprint.routines.some((r) => !routineNames.has(r.name.toLowerCase()));
  if (routinesAdded) {
    return { sourceCatalogSlug: slug, catalogUpdateAvailable: true, catalogUpstreamVersion: upstreamVersion };
  }
  let currentToolkits: string[] = [];
  if (bot.allowed_toolkits_json) {
    try {
      const parsed = JSON.parse(bot.allowed_toolkits_json);
      if (Array.isArray(parsed)) currentToolkits = parsed.map((t: any) => String(t).toLowerCase());
    } catch { /* ignore */ }
  }
  const curSet = new Set(currentToolkits);
  const toolsAdded = currentToolkits.length > 0 && compiled.requiredTools.some((t) => !curSet.has(t.toLowerCase()));
  return { sourceCatalogSlug: slug, catalogUpdateAvailable: toolsAdded, catalogUpstreamVersion: upstreamVersion };
}

export interface CompiledMarkdownBot {
  blueprint: BotBlueprint;
  category: string;
  requiredTools: string[];
  requiredMcp: string[];
  maxDailySpendUsd: number | null;
  egressAllowlist: string[] | null;
  lint: TemplateLintResult;
  schedule: string | null;
}

/** Compile a `bots/*.md` template (frontmatter + markdown instructions) into a validated `BotBlueprint` superset. */
export function compileMarkdownToBlueprint(
  markdown: string,
  meta: { slug?: string; name?: string; category?: string; description?: string } = {},
): CompiledMarkdownBot {
  const { frontmatter: fm, body } = parseMarkdownWithFrontmatter(markdown);
  const name =
    String(fm.name ?? meta.name ?? extractFirstHeading(body) ?? meta.slug ?? 'Directory Teammate')
      .trim()
      .slice(0, 60) || 'Directory Teammate';
  const category = String(fm.category ?? meta.category ?? 'General').trim().slice(0, 60) || 'General';
  const role = String(fm.role ?? fm.label ?? category).trim().slice(0, 80);
  const description = String(fm.description ?? fm.summary ?? meta.description ?? extractFirstParagraph(body))
    .trim()
    .slice(0, 1000);

  const rawTier = String(fm.compute_tier ?? fm.computeTier ?? 'headless').trim().toLowerCase();
  const computeTier: 'headless' | 'browser' | 'desktop' =
    rawTier === 'browser' || rawTier === 'desktop' ? rawTier : 'headless';

  const declaredTools = asStringList(fm.required_tools ?? fm.integrations ?? fm.tools);
  const inferredTools = declaredTools.length ? declaredTools : inferRequiredToolsFromText(`${description}\n${body}`);
  const requiredMcp = asStringList(fm.required_mcp ?? fm.mcp_servers);

  const rawSchedule = typeof fm.schedule === 'string' ? fm.schedule.trim() : typeof fm.cron === 'string' ? fm.cron.trim() : null;
  let validSchedule: string | null = null;
  if (rawSchedule && !rawSchedule.startsWith('event:')) {
    try {
      const probe = new Cron(rawSchedule, { timezone: 'UTC', paused: true });
      probe.stop();
      validSchedule = rawSchedule;
    } catch {
      validSchedule = null;
    }
  }

  const routines: BotBlueprint['routines'] = [];
  if (validSchedule) {
    routines.push({
      name: String(fm.routine_name ?? `${name} Schedule`).slice(0, 120),
      schedule: validSchedule,
      prompt: String(fm.routine_prompt ?? `Run your scheduled "${name}" workflow following your standing instructions and skills.`).slice(0, 8000),
      enabled: false,
    });
  }

  const rawSkills = Array.isArray(fm.skills) ? fm.skills : [];
  const skills: BotBlueprint['skills'] = rawSkills
    .filter((s: any) => s && typeof s === 'object' && typeof s.name === 'string' && typeof (s.content ?? s.body) === 'string')
    .slice(0, 20)
    .map((s: any) => ({
      name: String(s.name).trim().slice(0, 100),
      description: String(s.description ?? '').trim().slice(0, 500),
      content: String(s.content ?? s.body).trim().slice(0, 20_000),
    }));

  const maxDailySpendRaw = Number(fm.max_daily_spend_usd ?? fm.maxDailySpendUsd);
  const maxDailySpendUsd = Number.isFinite(maxDailySpendRaw) && maxDailySpendRaw > 0 ? Math.min(1000, maxDailySpendRaw) : null;
  const egressList = asStringList(fm.egress_allowlist ?? fm.egressAllowlist);
  const egressAllowlist = egressList.length ? egressList : null;

  const lint = lintBotTemplate({
    name,
    description,
    body,
    requiredTools: inferredTools,
    requiredMcp,
    schedule: validSchedule,
  });

  const blueprint: BotBlueprint = {
    schema_version: 2,
    kind: 'chief-of-staff-teammate',
    bot: {
      name,
      role,
      description,
      instructions: body.slice(0, 20_000),
      provider: null,
      model: null,
      auth_preference: 'subscription_first',
      fallback_provider: null,
      fallback_model: null,
      compute_tier: computeTier,
      voice: typeof fm.voice === 'string' ? fm.voice.slice(0, 40) : 'luna',
      voice_speed: 1,
      voice_language: 'auto',
    },
    policies: [],
    routines,
    skills,
    memories: [],
  };

  return {
    blueprint,
    category,
    requiredTools: inferredTools,
    requiredMcp,
    maxDailySpendUsd,
    egressAllowlist,
    lint,
    schedule: validSchedule,
  };
}

/** Parse a `SKILL.md` document (YAML frontmatter + markdown body). */
export function parseSkillMarkdown(markdown: string): { name: string; description: string; body: string } {
  const { frontmatter: fm, body } = parseMarkdownWithFrontmatter(markdown);
  const name = String(fm.name ?? extractFirstHeading(body) ?? 'Imported Skill').trim().slice(0, 80);
  const description = String(fm.description ?? extractFirstParagraph(body)).trim().slice(0, 300);
  return { name, description, body: body.slice(0, 20_000) };
}

/** Serialize a `Skill` row into portable `SKILL.md` format (Cursor / Claude Code / Agent Skills compatible). */
export function exportSkillMarkdown(skill: Pick<Skill, 'name' | 'description' | 'body' | 'version' | 'source'>): string {
  const fm = serializeYaml({
    name: skill.name,
    description: skill.description || `Reusable skill: ${skill.name}`,
    version: skill.version ?? 1,
    source: skill.source ?? 'manual',
  });
  return `---\n${fm}\n---\n\n${redactExportSecrets(skill.body).trim()}\n`;
}

export interface MarkdownExportBundle {
  slug: string;
  botFilename: string;
  botMarkdown: string;
  skills: { slug: string; filename: string; content: string }[];
}

export function slugifyName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'teammate';
}

/** Export a bot as a secret-free `bots/<slug>.md` + `skills/<slug>/SKILL.md` Git-native bundle. */
export function exportBotMarkdownBundle(
  userId: string,
  botId: string,
  opts: { category?: string; receiptMarkdown?: string } = {},
): MarkdownExportBundle | null {
  const b = getBotRow(botId);
  if (!b || b.user_id !== userId || b.kind === 'room') return null;

  const slug = slugifyName(b.name);
  const routines = listRoutines(botId).filter((r) => !r.schedule.startsWith('event:'));
  const skills = listBotSkills(botId);
  const allowedToolkits: string[] = (() => {
    if (!b.allowed_toolkits_json) return [];
    try { const p = JSON.parse(b.allowed_toolkits_json); return Array.isArray(p) ? p : []; } catch { return []; }
  })();
  const mcpSlugs = (
    db
      .prepare('SELECT s.slug FROM mcp_servers s JOIN bot_mcp_servers bm ON bm.server_id=s.id WHERE bm.bot_id=? AND s.user_id=?')
      .all(botId, userId) as { slug: string }[]
  ).map((r) => r.slug);
  const egressAllowlist: string[] = (() => {
    if (!b.egress_allowlist_json) return [];
    try { const p = JSON.parse(b.egress_allowlist_json); return Array.isArray(p) ? p : []; } catch { return []; }
  })();

  const inferredTools = allowedToolkits.length
    ? allowedToolkits
    : inferRequiredToolsFromText(`${b.description ?? ''}\n${b.instructions ?? ''}`);

  const fmObj: Record<string, unknown> = {
    name: b.name,
    role: b.label || 'Specialist',
    category: opts.category || b.label || 'Productivity',
    description: redactExportSecrets(b.description || ''),
    added_at: new Date(b.created_at || Date.now()).toISOString().slice(0, 10),
    compute_tier: b.compute_tier || 'headless',
    dry_run_required: true,
    ...(inferredTools.length ? { required_tools: inferredTools } : {}),
    ...(mcpSlugs.length ? { required_mcp: mcpSlugs } : {}),
    ...(routines[0] ? { schedule: routines[0].schedule, routine_name: routines[0].name } : {}),
    ...(typeof b.max_daily_spend_usd === 'number' ? { max_daily_spend_usd: b.max_daily_spend_usd } : {}),
    ...(egressAllowlist.length ? { egress_allowlist: egressAllowlist } : {}),
  };

  const parts: string[] = [
    `---\n${serializeYaml(fmObj)}\n---`,
    '',
    `# ${b.name}`,
    '',
    redactExportSecrets(b.instructions || b.description || `You are ${b.name}, an autonomous teammate.`).trim(),
  ];

  if (routines.length) {
    parts.push('', '## Scheduled Routines (Supervised Dry-Run First)', '');
    for (const r of routines) {
      parts.push(`- **${r.name}** (\`${r.schedule}\`, ${r.timezone}): ${redactExportSecrets(r.prompt)}`);
    }
  }

  if (skills.length) {
    parts.push('', '## Bundled Skills (`SKILL.md`)', '');
    for (const s of skills) {
      parts.push(`- **${s.name}** (v${s.version ?? 1}): ${redactExportSecrets(s.description || s.body.slice(0, 140))}`);
    }
  }

  if (opts.receiptMarkdown) {
    parts.push('', redactExportSecrets(opts.receiptMarkdown).trim());
  }

  const botMarkdown = `${redactExportSecrets(parts.join('\n')).trim()}\n`;
  const exportedSkills = skills.map((s) => {
    const sSlug = slugifyName(s.name);
    return {
      slug: sSlug,
      filename: `skills/${sSlug}/SKILL.md`,
      content: exportSkillMarkdown(s),
    };
  });

  return {
    slug,
    botFilename: `bots/${slug}.md`,
    botMarkdown,
    skills: exportedSkills,
  };
}
