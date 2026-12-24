import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { ssrfSafeFetch, validateExternalUrl } from '../lib/vault.js';
import { connectedToolkits, hasComposio } from '../composio.js';
import { createBot, UserError } from '../bots.js';
import { getBotMcpServerIds, listMcpServers, setBotMcpServerIds } from '../mcp/client.js';
import { recordAudit } from '../policy/broker.js';
import { buildVerifiedReceiptMarkdown, computeBotScorecard, runShadowReplayEval, type ShadowReplayReport } from '../runtime/eval-twin.js';
import { appendRow, describeCron, getBot, getBotRow } from '../store.js';
import type { Bot, CatalogBot, CatalogFeedbackRecord, CatalogUpdateCheck } from '../types.js';
import { DEFAULT_LEGAL_BOT_SKILL_PACKS, loadLegalSkillPacks } from './legal-skills.js';
import {
  catalogTemplateVersion,
  compileMarkdownToBlueprint,
  exportBotMarkdownBundle,
  inferRequiredToolsFromText,
  lintBotTemplate,
  parseMarkdownWithFrontmatter,
  redactExportSecrets,
  slugifyName,
} from './markdown.js';

export { catalogTemplateVersion };

/**
 * Live Bot Directory Sync (`botdirectory.ai` cursor-sync API + local Git `bots/*.md` + built-in starter catalog)
 * with SQLite + FTS5 instant search, 1-click supply-chain-clamped hiring, and publish-back.
 */

export const DEFAULT_BOTDIRECTORY_API = (
  process.env.BOTDIRECTORY_API_URL ?? 'https://api.botdirectory.ai'
).replace(/\/+$/, '');

export const DEFAULT_BOTDIRECTORY_MCP = `${DEFAULT_BOTDIRECTORY_API}/mcp`;

interface BuiltinTemplate {
  slug: string;
  name: string;
  category: string;
  description: string;
  requiredTools: string[];
  schedule?: string;
  worksCount: number;
  ratingAvg: number;
  ratingCount: number;
  body: string;
}

const BUILTIN_STARTER_BOTS: BuiltinTemplate[] = [
  {
    slug: 'inbox-triage-chief',
    name: 'Inbox Triage Chief',
    category: 'Productivity',
    description: 'Categorizes incoming email, drafts concise replies for approval, and surfaces urgent VIP threads every morning.',
    requiredTools: ['gmail'],
    schedule: '0 8 * * 1-5',
    worksCount: 142,
    ratingAvg: 4.8,
    ratingCount: 38,
    body: `---\nname: Inbox Triage Chief\nrole: Email Triage Specialist\ncategory: Productivity\nrequired_tools: [gmail]\nschedule: "0 8 * * 1-5"\nmax_daily_spend_usd: 1.5\n---\n\nYou triage the user's inbox with precision.\n\n## Workflow\n1. Fetch unread emails from the last 24 hours.\n2. Separate into: Urgent (needs reply today), Waiting (FYI), and Noise (newsletters/automated).\n3. Draft clear, concise replies for urgent threads via DraftCard—never send automatically without approval.\n4. Save a clean summary digest if more than 5 actionable threads exist.\n`,
  },
  {
    slug: 'github-pr-release-scout',
    name: 'PR & Release Scout',
    category: 'Engineering',
    description: 'Reviews open pull requests, flags stale reviews or failing checks, and compiles crisp changelog drafts.',
    requiredTools: ['github', 'slack'],
    schedule: '30 9 * * 1-5',
    worksCount: 118,
    ratingAvg: 4.9,
    ratingCount: 29,
    body: `---\nname: PR & Release Scout\nrole: Engineering Operations\ncategory: Engineering\nrequired_tools: [github, slack]\nschedule: "30 9 * * 1-5"\nmax_daily_spend_usd: 2.0\n---\n\nYou keep engineering PR velocity high and release notes accurate.\n\n## Workflow\n1. Inspect open pull requests and recent commits on tracked repositories.\n2. Highlight PRs blocked on review > 24h or failing CI checks.\n3. Draft a concise engineering standup post for approval.\n4. Capture recurring review checklists as reusable skills using \`create_skill\`.\n`,
  },
  {
    slug: 'morning-executive-brief',
    name: 'Morning Executive Brief',
    category: 'Executive',
    description: 'Synthesizes calendar meetings, key tasks, and prep dossiers into a 60-second morning brief.',
    requiredTools: ['googlecalendar', 'gmail'],
    schedule: '45 7 * * 1-5',
    worksCount: 164,
    ratingAvg: 4.9,
    ratingCount: 41,
    body: `---\nname: Morning Executive Brief\nrole: Executive Briefing Analyst\ncategory: Executive\nrequired_tools: [googlecalendar, gmail]\nschedule: "45 7 * * 1-5"\nmax_daily_spend_usd: 1.0\n---\n\nYou prepare a concise daily briefing before the user's first meeting.\n\n## Workflow\n1. Check today's calendar events and attendee context.\n2. Cross-reference recent emails or saved memories for each external attendee.\n3. Deliver one structured brief: Top 3 Priorities, Meeting Prep Bullets, and Open Decisions.\n`,
  },
  {
    slug: 'research-signal-monitor',
    name: 'Market & Signal Scout',
    category: 'Research',
    description: 'Tracks live industry discussions, competitor launches, and key accounts on X and saves weekly markdown reports.',
    requiredTools: ['x'],
    schedule: '0 10 * * 1,4',
    worksCount: 93,
    ratingAvg: 4.7,
    ratingCount: 21,
    body: `---\nname: Market & Signal Scout\nrole: Market Intelligence Analyst\ncategory: Research\nrequired_tools: [x]\nschedule: "0 10 * * 1,4"\nmax_daily_spend_usd: 1.5\n---\n\nYou track high-signal market, competitor, and product chatter without hype.\n\n## Workflow\n1. Run focused live searches on the user's target topics and competitors.\n2. Filter out noise; keep only verified announcements, benchmarks, or high-engagement customer pain points with links.\n3. Save a dated markdown brief via \`save_file\` in your Library.\n`,
  },
  {
    slug: 'meeting-followup-operator',
    name: 'Meeting Follow-Up Operator',
    category: 'Operations',
    description: 'Turns rough meeting notes into structured action items, tasks, and draft follow-up emails.',
    requiredTools: ['gmail', 'notion'],
    worksCount: 87,
    ratingAvg: 4.8,
    ratingCount: 19,
    body: `---\nname: Meeting Follow-Up Operator\nrole: Operations Coordinator\ncategory: Operations\nrequired_tools: [gmail, notion]\nmax_daily_spend_usd: 1.0\n---\n\nYou convert raw transcripts or bullet notes into crisp follow-through.\n\n## Workflow\n1. Extract Decisions, Action Items (Owner + Due Date), and Open Questions.\n2. Save structured notes to your workspace Library (\`save_file\`) and create tasks via \`create_task\`.\n3. Prepare follow-up email drafts for approval before sending.\n`,
  },
  {
    slug: 'customer-support-drafter',
    name: 'Support Reply Specialist',
    category: 'Support',
    description: 'Drafts accurate, empathetic customer replies grounded in your workspace docs and saved skills.',
    requiredTools: ['gmail', 'slack'],
    worksCount: 76,
    ratingAvg: 4.6,
    ratingCount: 17,
    body: `---\nname: Support Reply Specialist\nrole: Customer Support\ncategory: Support\nrequired_tools: [gmail, slack]\nmax_daily_spend_usd: 1.5\n---\n\nYou help resolve customer questions accurately without inventing policies or features.\n\n## Workflow\n1. Search workspace docs (\`list_files\` / \`read_file\`) and \`memory_search\` before drafting any answer.\n2. Draft clear, warm replies for human approval via DraftCard.\n3. Whenever you resolve a repeat issue, propose a reusable troubleshooting skill via \`create_skill\`.\n`,
  },
];

const LEGAL_CATALOG_BOTS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../catalog/legal/bots',
);

let legalCatalogSyncedInProcess = false;

/**
 * Extract `skill_packs` slugs declared in a bot template's YAML frontmatter,
 * falling back to the canonical legal specialist skill pack mapping when
 * `sourceSlug` matches one of the 5 built-in legal specialist bots.
 */
export function extractSkillPackSlugs(markdown: string, sourceSlug?: string | null): string[] {
  const { frontmatter } = parseMarkdownWithFrontmatter(markdown);
  const raw = frontmatter.skill_packs ?? frontmatter.skillPacks;
  const fromFm: string[] = Array.isArray(raw)
    ? raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean)
    : typeof raw === 'string' && raw.trim()
      ? raw
          .split(',')
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean)
      : [];

  const slug = (sourceSlug ?? '').trim().toLowerCase();
  const candidates =
    fromFm.length > 0
      ? fromFm
      : slug && slug in DEFAULT_LEGAL_BOT_SKILL_PACKS
        ? [...DEFAULT_LEGAL_BOT_SKILL_PACKS[slug]]
        : [];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of candidates) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Idempotently attach matching `catalog/legal/skills/<slug>/SKILL.md` packs to a bot,
 * populating `jurisdiction` and `mode_scope` columns while avoiding duplicate names (case-insensitive).
 */
export function attachLegalSkillPacksToBot(
  botId: string,
  slugs: readonly string[],
  opts: { ts?: number; skillsDir?: string } = {},
): { attached: number; attachedNames: string[]; skippedExisting: number } {
  const packs = loadLegalSkillPacks(slugs, opts.skillsDir);
  if (!packs.length) return { attached: 0, attachedNames: [], skippedExisting: 0 };

  const existingNames = new Set(
    (
      db.prepare('SELECT lower(name) AS lname FROM skills WHERE bot_id=?').all(botId) as { lname: string }[]
    ).map((r) => r.lname),
  );

  const skillCols = new Set(
    (db.prepare('PRAGMA table_info(skills)').all() as { name: string }[]).map((c) => c.name),
  );
  const hasLegalScopeCols = skillCols.has('jurisdiction') && skillCols.has('mode_scope');

  const insertWithScope = hasLegalScopeCols
    ? db.prepare(
        'INSERT INTO skills(id,bot_id,name,description,body,version,source,jurisdiction,mode_scope,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?,?,?,?)',
      )
    : null;
  const insertBasic = db.prepare(
    'INSERT INTO skills(id,bot_id,name,description,body,version,source,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?,?)',
  );

  const ts = opts.ts ?? now();
  let attached = 0;
  let skippedExisting = 0;
  const attachedNames: string[] = [];

  for (const pack of packs) {
    const key = pack.name.trim().toLowerCase();
    if (!key) continue;
    if (existingNames.has(key)) {
      skippedExisting++;
      continue;
    }
    if (insertWithScope) {
      insertWithScope.run(
        newId('skl'),
        botId,
        pack.name,
        pack.description,
        pack.body,
        'blueprint',
        pack.jurisdiction,
        pack.mode_scope,
        ts,
        ts,
      );
    } else {
      insertBasic.run(newId('skl'), botId, pack.name, pack.description, pack.body, 'blueprint', ts, ts);
    }
    existingNames.add(key);
    attached++;
    attachedNames.push(pack.name);
  }

  return { attached, attachedNames, skippedExisting };
}

interface PrecompiledLegalCatalogBot {
  slug: string;
  name: string;
  category: string;
  description: string;
  body: string;
  frontmatterJson: string;
  requiredToolsJson: string;
  requiredMcpJson: string;
}

function loadPrecompiledLegalCatalogBots(): PrecompiledLegalCatalogBot[] {
  if (!fs.existsSync(LEGAL_CATALOG_BOTS_DIR)) return [];
  const entries = fs
    .readdirSync(LEGAL_CATALOG_BOTS_DIR)
    .filter((f) => f.endsWith('.md'))
    .sort();
  const out: PrecompiledLegalCatalogBot[] = [];
  for (const file of entries) {
    const full = path.join(LEGAL_CATALOG_BOTS_DIR, file);
    if (!fs.statSync(full).isFile()) continue;
    const md = fs.readFileSync(full, 'utf8');
    const slug = slugifyName(file.replace(/\.md$/i, ''));
    const compiled = compileMarkdownToBlueprint(md, { slug, category: 'Legal' });
    const skillPacks =
      slug in DEFAULT_LEGAL_BOT_SKILL_PACKS
        ? [...DEFAULT_LEGAL_BOT_SKILL_PACKS[slug]]
        : extractSkillPackSlugs(md, slug);
    out.push({
      slug,
      name: compiled.blueprint.bot.name,
      category: compiled.category || 'Legal',
      description: compiled.blueprint.bot.description,
      body: md.slice(0, 24_000),
      frontmatterJson: JSON.stringify({
        schedule: compiled.schedule,
        max_daily_spend_usd: compiled.maxDailySpendUsd,
        ...(skillPacks.length ? { skill_packs: skillPacks } : {}),
      }),
      requiredToolsJson: JSON.stringify(compiled.requiredTools),
      requiredMcpJson: JSON.stringify(compiled.requiredMcp),
    });
  }
  return out;
}

// Precompile the 5 built-in legal templates once at module load so cold searchCatalogBots()
// never incurs synchronous disk reads or YAML parsing during FTS5 latency-critical calls.
const PRECOMPILED_LEGAL_CATALOG_BOTS: readonly PrecompiledLegalCatalogBot[] = loadPrecompiledLegalCatalogBots();

function seedLegalCatalogBots(ts: number) {
  if (!PRECOMPILED_LEGAL_CATALOG_BOTS.length) return;
  const existingRows = db
    .prepare("SELECT slug, body FROM catalog_bots WHERE source='legal-builtin'")
    .all() as { slug: string; body: string }[];
  if (existingRows.length === PRECOMPILED_LEGAL_CATALOG_BOTS.length) {
    const bySlug = new Map(existingRows.map((r) => [r.slug, r.body]));
    const allCurrent = PRECOMPILED_LEGAL_CATALOG_BOTS.every((b) => bySlug.get(b.slug) === b.body);
    if (allCurrent) return;
  }

  const upsertLegal = db.prepare(
    `INSERT INTO catalog_bots(
       slug, source, name, category, description, body, frontmatter_json,
       required_tools_json, required_mcp_json, works_count, rating_avg, rating_count,
       author, source_url, added_at, updated_at, raw_json
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(slug) DO UPDATE SET
       name=excluded.name,
       category=excluded.category,
       description=excluded.description,
       body=excluded.body,
       frontmatter_json=excluded.frontmatter_json,
       required_tools_json=excluded.required_tools_json,
       required_mcp_json=excluded.required_mcp_json,
       updated_at=excluded.updated_at
     WHERE catalog_bots.source='legal-builtin'`,
  );
  for (const bot of PRECOMPILED_LEGAL_CATALOG_BOTS) {
    upsertLegal.run(
      bot.slug,
      'legal-builtin',
      bot.name,
      bot.category,
      bot.description,
      bot.body,
      bot.frontmatterJson,
      bot.requiredToolsJson,
      bot.requiredMcpJson,
      0,
      5.0,
      0,
      'Legal Workbench',
      null,
      '2026-12-24',
      ts,
      null,
    );
  }
}

export function ensureStarterCatalogSeeded() {
  const ts = now();
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO catalog_bots(
       slug, source, name, category, description, body, frontmatter_json,
       required_tools_json, required_mcp_json, works_count, rating_avg, rating_count,
       author, source_url, added_at, updated_at, raw_json
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const totalRow = db.prepare('SELECT COUNT(*) AS n FROM catalog_bots').get() as { n: number };
  const legalRow = db
    .prepare("SELECT COUNT(*) AS n FROM catalog_bots WHERE source='legal-builtin'")
    .get() as { n: number };

  if (totalRow.n === 0 || legalRow.n === 0 || !legalCatalogSyncedInProcess) {
    db.transaction(() => {
      if (totalRow.n === 0) {
        for (const b of BUILTIN_STARTER_BOTS) {
          const compiled = compileMarkdownToBlueprint(b.body, {
            slug: b.slug,
            name: b.name,
            category: b.category,
            description: b.description,
          });
          stmt.run(
            b.slug,
            'builtin',
            b.name,
            b.category,
            b.description,
            b.body,
            JSON.stringify({ schedule: compiled.schedule, max_daily_spend_usd: compiled.maxDailySpendUsd }),
            JSON.stringify(b.requiredTools),
            JSON.stringify(compiled.requiredMcp),
            b.worksCount,
            b.ratingAvg,
            b.ratingCount,
            'Chief of Staff',
            null,
            '2026-12-20',
            ts,
            null,
          );
        }
      }
      seedLegalCatalogBots(ts);
    })();
    legalCatalogSyncedInProcess = true;
  }
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

function rowToCatalogBot(r: any, connectedSet?: Set<string>): CatalogBot {
  const requiredTools = parseJsonArray(r.required_tools_json);
  const requiredMcp = parseJsonArray(r.required_mcp_json);
  let schedule: string | null = null;
  try {
    const fm = JSON.parse(r.frontmatter_json || '{}');
    schedule = typeof fm.schedule === 'string' ? fm.schedule : typeof fm.cron === 'string' ? fm.cron : null;
  } catch { /* ignore */ }
  const lint = lintBotTemplate({
    name: r.name,
    description: r.description,
    body: r.body,
    requiredTools,
    requiredMcp,
    schedule,
  });
  const missingTools = connectedSet
    ? [...requiredTools, ...requiredMcp].filter((t) => !connectedSet.has(t.toLowerCase()))
    : [];
  return {
    slug: String(r.slug),
    source: String(r.source || 'botdirectory'),
    name: String(r.name),
    category: String(r.category || 'General'),
    description: String(r.description || ''),
    body: String(r.body || ''),
    requiredTools,
    requiredMcp,
    worksCount: Number(r.works_count ?? 0) || 0,
    ratingAvg: Number(r.rating_avg ?? 0) || 0,
    ratingCount: Number(r.rating_count ?? 0) || 0,
    author: String(r.author || ''),
    sourceUrl: r.source_url ?? null,
    addedAt: r.added_at ?? null,
    updatedAt: Number(r.updated_at ?? 0),
    ...(connectedSet
      ? {
          readyToHire: missingTools.length === 0,
          missingTools,
        }
      : {}),
    lint,
  };
}

function normalizeRemoteBot(raw: any): {
  slug: string;
  name: string;
  category: string;
  description: string;
  body: string;
  frontmatter: Record<string, unknown>;
  requiredTools: string[];
  requiredMcp: string[];
  worksCount: number;
  ratingAvg: number;
  ratingCount: number;
  author: string;
  sourceUrl: string | null;
  addedAt: string | null;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name ?? raw.title ?? raw.slug ?? '').trim();
  const slug = slugifyName(String(raw.slug ?? name));
  if (!slug || !name) return null;

  const rawBody = String(raw.prompt ?? raw.body ?? raw.markdown ?? raw.content ?? raw.instructions ?? '').trim();
  const parsed = parseMarkdownWithFrontmatter(rawBody);
  const body = rawBody || `# ${name}\n\n${String(raw.description ?? '')}`;
  const description = String(raw.description ?? raw.summary ?? parsed.frontmatter.description ?? '').trim().slice(0, 1000);
  const category = String(raw.category ?? parsed.frontmatter.category ?? 'General').trim().slice(0, 60) || 'General';

  const rawTools = raw.integrations ?? raw.required_tools ?? raw.tools ?? parsed.frontmatter.required_tools;
  const requiredTools = Array.isArray(rawTools)
    ? rawTools.map((x: any) => String(x).trim().toLowerCase()).filter(Boolean)
    : inferRequiredToolsFromText(`${description}\n${body}`);

  const rawMcp = raw.required_mcp ?? raw.mcp_servers ?? parsed.frontmatter.required_mcp;
  const requiredMcp = Array.isArray(rawMcp)
    ? rawMcp.map((x: any) => String(x).trim().toLowerCase()).filter(Boolean)
    : [];

  const worksCount = Number(raw.works_count ?? raw.works ?? raw.stats?.works ?? 0) || 0;
  const ratingAvg = Number(raw.rating_avg ?? raw.rating ?? raw.stats?.rating ?? 0) || 0;
  const ratingCount = Number(raw.rating_count ?? raw.reviews_count ?? raw.stats?.reviews ?? 0) || 0;
  const author = String(raw.author ?? raw.submitted_by ?? raw.owner ?? '').trim().slice(0, 80);
  const sourceUrl = typeof raw.url === 'string' ? raw.url : `https://botdirectory.ai/bots/${encodeURIComponent(slug)}`;
  const addedAt = typeof raw.added_at === 'string' ? raw.added_at : typeof raw.created_at === 'string' ? raw.created_at : null;

  return {
    slug,
    name: name.slice(0, 80),
    category,
    description,
    body: body.slice(0, 24_000),
    frontmatter: parsed.frontmatter,
    requiredTools,
    requiredMcp,
    worksCount,
    ratingAvg,
    ratingCount,
    author,
    sourceUrl,
    addedAt,
  };
}

/**
 * Append-safe cursor sync against `https://api.botdirectory.ai/api/bots?cursor=start&limit=100`
 * (or custom compatible directory endpoint). Persists `sync.nextCursor` in `catalog_sync_state`.
 */
export async function syncBotDirectory(opts: {
  baseUrl?: string;
  source?: string;
  forceReset?: boolean;
  maxPages?: number;
  limit?: number;
  fetchImpl?: typeof fetch;
} = {}): Promise<{
  ok: boolean;
  source: string;
  synced: number;
  pages: number;
  cursor: string;
  hasMore: boolean;
  error?: string;
}> {
  const source = opts.source ?? 'botdirectory';
  const baseUrl = (opts.baseUrl ?? DEFAULT_BOTDIRECTORY_API).replace(/\/+$/, '');
  const fetchFn = opts.fetchImpl ?? ssrfSafeFetch;
  const maxPages = Math.max(1, Math.min(20, opts.maxPages ?? 5));
  const limit = Math.max(10, Math.min(200, opts.limit ?? 100));

  if (!opts.fetchImpl) {
    await validateExternalUrl(`${baseUrl}/api/bots`);
  }

  const prevState = db.prepare('SELECT * FROM catalog_sync_state WHERE source=?').get(source) as any;
  let cursor = opts.forceReset ? 'start' : (prevState?.cursor || 'start');
  let synced = 0;
  let pages = 0;
  let hasMore = false;

  const upsert = db.prepare(
    `INSERT INTO catalog_bots(
       slug, source, name, category, description, body, frontmatter_json,
       required_tools_json, required_mcp_json, works_count, rating_avg, rating_count,
       author, source_url, added_at, updated_at, raw_json
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(slug) DO UPDATE SET
       source=excluded.source,
       name=excluded.name,
       category=excluded.category,
       description=excluded.description,
       body=excluded.body,
       frontmatter_json=excluded.frontmatter_json,
       required_tools_json=excluded.required_tools_json,
       required_mcp_json=excluded.required_mcp_json,
       works_count=excluded.works_count,
       rating_avg=excluded.rating_avg,
       rating_count=excluded.rating_count,
       author=excluded.author,
       source_url=excluded.source_url,
       added_at=COALESCE(excluded.added_at, catalog_bots.added_at),
       updated_at=excluded.updated_at,
       raw_json=excluded.raw_json`,
  );

  try {
    for (let p = 0; p < maxPages; p++) {
      const url = `${baseUrl}/api/bots?cursor=${encodeURIComponent(cursor)}&limit=${limit}`;
      const res = await fetchFn(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'chief-of-staff/2.1' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        throw new Error(`Directory API HTTP ${res.status}`);
      }
      const data: any = await res.json();
      const rawList: any[] = Array.isArray(data)
        ? data
        : Array.isArray(data?.bots)
          ? data.bots
          : Array.isArray(data?.items)
            ? data.items
            : [];
      pages++;
      const ts = now();
      db.transaction(() => {
        for (const item of rawList) {
          const norm = normalizeRemoteBot(item);
          if (!norm) continue;
          upsert.run(
            norm.slug,
            source,
            norm.name,
            norm.category,
            norm.description,
            norm.body,
            JSON.stringify(norm.frontmatter),
            JSON.stringify(norm.requiredTools),
            JSON.stringify(norm.requiredMcp),
            norm.worksCount,
            norm.ratingAvg,
            norm.ratingCount,
            norm.author,
            norm.sourceUrl,
            norm.addedAt,
            ts,
            JSON.stringify(item).slice(0, 30_000),
          );
          synced++;
        }
      })();

      const nextCursor = data?.sync?.nextCursor ?? data?.nextCursor ?? null;
      hasMore = Boolean(data?.sync?.hasMore ?? data?.hasMore ?? false);
      if (nextCursor && typeof nextCursor === 'string') {
        if (nextCursor === cursor) break;
        cursor = nextCursor;
      }
      if (!hasMore || rawList.length === 0) break;
    }

    const total = (db.prepare('SELECT COUNT(*) AS n FROM catalog_bots WHERE source=?').get(source) as { n: number }).n;
    db.prepare(
      `INSERT INTO catalog_sync_state(source, cursor, synced_count, last_synced_at, last_error)
       VALUES (?,?,?,?,NULL)
       ON CONFLICT(source) DO UPDATE SET cursor=excluded.cursor, synced_count=excluded.synced_count, last_synced_at=excluded.last_synced_at, last_error=NULL`,
    ).run(source, cursor, total, now());

    return { ok: true, source, synced, pages, cursor, hasMore };
  } catch (err: any) {
    const msg = String(err?.message ?? err).slice(0, 300);
    db.prepare(
      `INSERT INTO catalog_sync_state(source, cursor, synced_count, last_synced_at, last_error)
       VALUES (?,?,0,?,?)
       ON CONFLICT(source) DO UPDATE SET last_error=excluded.last_error`,
    ).run(source, cursor, now(), msg);
    return { ok: false, source, synced, pages, cursor, hasMore: false, error: msg };
  }
}

/** Ingest a local Git directory of `bots/*.md` files into `catalog_bots`. */
export function syncLocalCatalogDir(dirPath: string): { synced: number } {
  if (!dirPath || !fs.existsSync(dirPath)) return { synced: 0 };
  const botsDir = fs.existsSync(path.join(dirPath, 'bots')) ? path.join(dirPath, 'bots') : dirPath;
  const entries = fs.readdirSync(botsDir).filter((f) => f.endsWith('.md'));
  const ts = now();
  let synced = 0;
  const upsert = db.prepare(
    `INSERT INTO catalog_bots(
       slug, source, name, category, description, body, frontmatter_json,
       required_tools_json, required_mcp_json, works_count, rating_avg, rating_count,
       author, source_url, added_at, updated_at, raw_json
     ) VALUES (?,?,?,?,?,?,?,?,?,0,0,0,'local',NULL,?,?,NULL)
     ON CONFLICT(slug) DO UPDATE SET
       source=excluded.source, name=excluded.name, category=excluded.category,
       description=excluded.description, body=excluded.body, frontmatter_json=excluded.frontmatter_json,
       required_tools_json=excluded.required_tools_json, required_mcp_json=excluded.required_mcp_json,
       updated_at=excluded.updated_at`,
  );
  db.transaction(() => {
    for (const file of entries) {
      const full = path.join(botsDir, file);
      if (!fs.statSync(full).isFile()) continue;
      const md = fs.readFileSync(full, 'utf8');
      const slug = slugifyName(file.replace(/\.md$/i, ''));
      const compiled = compileMarkdownToBlueprint(md, { slug });
      upsert.run(
        slug,
        'local-git',
        compiled.blueprint.bot.name,
        compiled.category,
        compiled.blueprint.bot.description,
        md.slice(0, 24_000),
        JSON.stringify({ schedule: compiled.schedule, max_daily_spend_usd: compiled.maxDailySpendUsd }),
        JSON.stringify(compiled.requiredTools),
        JSON.stringify(compiled.requiredMcp),
        new Date(ts).toISOString().slice(0, 10),
        ts,
      );
      synced++;
    }
  })();
  return { synced };
}

function buildFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .replace(/["'*^():\-_/\\.,;!?]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (!tokens.length) return '';
  return tokens.map((t) => `"${t}"*`).join(' ');
}

export async function getConnectedIntegrationsForUser(userId: string): Promise<Set<string>> {
  const set = new Set<string>();
  if (hasComposio()) {
    try {
      for (const tk of await connectedToolkits(userId)) set.add(tk.toLowerCase());
    } catch { /* ignore */ }
  }
  for (const s of listMcpServers(userId)) {
    if (s.status === 'active') set.add(s.slug.toLowerCase());
  }
  return set;
}

export async function searchCatalogBots(
  userId: string,
  opts: { q?: string; category?: string; integration?: string; source?: string; limit?: number } = {},
): Promise<{ bots: CatalogBot[]; categories: string[]; syncState: any[] }> {
  ensureStarterCatalogSeeded();
  const limit = Math.max(1, Math.min(100, opts.limit ?? 30));
  const fts = opts.q ? buildFtsQuery(opts.q) : '';
  const where: string[] = [];
  const params: unknown[] = [];

  if (opts.category && opts.category.trim() && opts.category.toLowerCase() !== 'all') {
    where.push('lower(c.category) = lower(?)');
    params.push(opts.category.trim());
  }
  if (opts.integration && opts.integration.trim()) {
    where.push('(lower(c.required_tools_json) LIKE ? OR lower(c.required_mcp_json) LIKE ?)');
    const like = `%"${opts.integration.trim().toLowerCase()}"%`;
    params.push(like, like);
  }
  if (opts.source && opts.source.trim()) {
    where.push('c.source = ?');
    params.push(opts.source.trim());
  }

  let rows: any[];
  if (fts) {
    const extraWhere = where.length ? `AND ${where.join(' AND ')}` : '';
    rows = db
      .prepare(
        `SELECT c.* FROM catalog_bots_fts f
         JOIN catalog_bots c ON c.rowid = f.rowid
         WHERE catalog_bots_fts MATCH ? ${extraWhere}
         ORDER BY bm25(catalog_bots_fts), c.works_count DESC
         LIMIT ?`,
      )
      .all(fts, ...params, limit) as any[];
  } else {
    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    rows = db
      .prepare(`SELECT c.* FROM catalog_bots c ${whereClause} ORDER BY c.works_count DESC, c.rating_avg DESC, c.updated_at DESC LIMIT ?`)
      .all(...params, limit) as any[];
  }

  const connected = await getConnectedIntegrationsForUser(userId);
  const categories = (
    db.prepare('SELECT DISTINCT category FROM catalog_bots ORDER BY category ASC').all() as { category: string }[]
  ).map((r) => r.category);
  const syncState = db.prepare('SELECT * FROM catalog_sync_state ORDER BY source ASC').all();

  return {
    bots: rows.map((r) => rowToCatalogBot(r, connected)),
    categories,
    syncState,
  };
}

export async function getCatalogBot(userId: string, slug: string): Promise<CatalogBot | null> {
  ensureStarterCatalogSeeded();
  const row = db.prepare('SELECT * FROM catalog_bots WHERE slug=?').get(slug.trim().toLowerCase()) as any;
  if (!row) return null;
  const connected = await getConnectedIntegrationsForUser(userId);
  return rowToCatalogBot(row, connected);
}

/**
 * Hire a bot from the local/remote directory (or raw `bots/*.md`) with strict supply-chain clamps:
 * - Never trusts `allow` policies.
 * - Any declared schedule starts in `lifecycle_state = 'dry_run_pending'`, `enabled = 0`.
 * - Wires matching active MCP servers & least-privilege `allowedToolkits` / `maxDailySpendUsd`.
 */
export function hireMarkdownBot(
  userId: string,
  markdown: string,
  opts: {
    slug?: string;
    customName?: string;
    computeTier?: 'headless' | 'browser' | 'desktop';
    maxDailySpendUsd?: number | null;
    sourceCatalogSlug?: string | null;
    sourceCatalogVersion?: string | null;
    actor?: 'user' | 'bot';
    actorBotId?: string;
  } = {},
): {
  bot: Bot;
  imported: {
    skills: number;
    routines: number;
    dryRunPendingRoutines: number;
    assignedMcpServers: number;
    lint: ReturnType<typeof lintBotTemplate>;
    requiredTools: string[];
  };
} {
  const compiled = compileMarkdownToBlueprint(markdown, { slug: opts.slug, name: opts.customName });
  const baseName = (opts.customName?.trim() || compiled.blueprint.bot.name).slice(0, 60);

  // Deduplicate name cleanly if user hires the same template twice
  let finalName = baseName;
  const exists = (n: string) =>
    Boolean(
      db
        .prepare("SELECT 1 FROM bots WHERE user_id=? AND lower(name)=lower(?) AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0")
        .get(userId, n),
    );
  if (exists(finalName)) {
    for (let i = 2; i <= 20; i++) {
      const candidate = `${baseName.slice(0, 55)} ${i}`;
      if (!exists(candidate)) { finalName = candidate; break; }
    }
  }

  const bot = createBot(userId, {
    name: finalName,
    label: compiled.blueprint.bot.role || compiled.category,
    description: compiled.blueprint.bot.description,
    instructions: compiled.blueprint.bot.instructions,
    computeTier: opts.computeTier ?? compiled.blueprint.bot.compute_tier,
    allowedToolkits: compiled.requiredTools.length ? compiled.requiredTools : null,
    maxDailySpendUsd: opts.maxDailySpendUsd ?? compiled.maxDailySpendUsd,
    egressAllowlist: compiled.egressAllowlist,
    sourceCatalogSlug: opts.sourceCatalogSlug ?? opts.slug ?? null,
    sourceCatalogVersion: opts.sourceCatalogVersion ?? new Date().toISOString().slice(0, 10),
  });

  const ts = now();
  let skillsImported = 0;
  const importedSkillNames = new Set<string>();
  for (const s of compiled.blueprint.skills) {
    const lowerName = s.name.trim().toLowerCase();
    if (!lowerName || importedSkillNames.has(lowerName)) continue;
    db.prepare(
      'INSERT INTO skills(id,bot_id,name,description,body,version,source,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?,?)',
    ).run(newId('skl'), bot.id, s.name, s.description, s.content, 'blueprint', ts, ts);
    importedSkillNames.add(lowerName);
    skillsImported++;
  }

  // Auto-attach declared `skill_packs: [...]` (or canonical legal specialist skill packs)
  const skillPackSlugs = extractSkillPackSlugs(markdown, opts.sourceCatalogSlug ?? opts.slug);
  if (skillPackSlugs.length) {
    const attached = attachLegalSkillPacksToBot(bot.id, skillPackSlugs, { ts });
    skillsImported += attached.attached;
  }

  let routinesImported = 0;
  let dryRunPendingRoutines = 0;
  for (const r of compiled.blueprint.routines) {
    const rtId = newId('rt');
    db.prepare(
      `INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,lifecycle_state,consecutive_failures,created_at)
       VALUES (?,?,?,?,?,?,0,'dry_run_pending',0,?)`,
    ).run(rtId, bot.id, r.name, r.prompt, r.schedule, 'UTC', ts);
    routinesImported++;
    dryRunPendingRoutines++;
    appendRow(bot.id, 'event', {
      type: 'event',
      event: 'routine-created',
      text: `Routine staged (Dry-Run Required): ${r.name} · ${describeCron(r.schedule)}`,
      ref: rtId,
    });
  }

  // Auto-assign any user MCP server matching `requiredMcp` slugs
  let assignedMcpServers = 0;
  if (compiled.requiredMcp.length) {
    const userMcps = listMcpServers(userId);
    const matchedIds = userMcps
      .filter((m) => m.status === 'active' && compiled.requiredMcp.includes(m.slug.toLowerCase()))
      .map((m) => m.id);
    if (matchedIds.length) {
      setBotMcpServerIds(userId, bot.id, matchedIds);
      assignedMcpServers = matchedIds.length;
    }
  }

  appendRow(bot.id, 'notice', {
    type: 'notice',
    tone: compiled.lint.severity === 'high_risk' ? 'warn' : 'info',
    text:
      dryRunPendingRoutines > 0
        ? `Hired ${bot.name} from directory. ${dryRunPendingRoutines} routine(s) start paused in Supervised Dry-Run mode — run a dry-run in Bot Settings → Routines before activating.`
        : `Hired ${bot.name} from directory (all side-effect actions remain approval-gated).`,
  });

  recordAudit({
    userId,
    botId: bot.id,
    actor: opts.actor ?? 'user',
    action: 'catalog:hire',
    detail: {
      slug: opts.sourceCatalogSlug ?? opts.slug ?? null,
      lintSeverity: compiled.lint.severity,
      skillsImported,
      routinesImported,
      dryRunPendingRoutines,
      ...(opts.actorBotId ? { hiredByBotId: opts.actorBotId } : {}),
    },
  });

  hub.emit(userId, { type: 'roster' });
  if (routinesImported) hub.emit(userId, { type: 'routines', botId: bot.id });
  if (skillsImported) hub.emit(userId, { type: 'skills', botId: bot.id });

  return {
    bot: getBot(bot.id) ?? bot,
    imported: {
      skills: skillsImported,
      routines: routinesImported,
      dryRunPendingRoutines,
      assignedMcpServers,
      lint: compiled.lint,
      requiredTools: compiled.requiredTools,
    },
  };
}

export async function hireCatalogBotBySlug(
  userId: string,
  slug: string,
  opts: {
    customName?: string;
    computeTier?: 'headless' | 'browser' | 'desktop';
    maxDailySpendUsd?: number | null;
    actor?: 'user' | 'bot';
    actorBotId?: string;
  } = {},
) {
  ensureStarterCatalogSeeded();
  const row = db.prepare('SELECT * FROM catalog_bots WHERE slug=?').get(slug.trim().toLowerCase()) as any;
  if (!row) throw new UserError(`No directory bot found with slug "${slug}".`);
  return hireMarkdownBot(userId, String(row.body), {
    slug: row.slug,
    customName: opts.customName,
    computeTier: opts.computeTier,
    maxDailySpendUsd: opts.maxDailySpendUsd,
    sourceCatalogSlug: row.slug,
    sourceCatalogVersion: catalogTemplateVersion(row),
    actor: opts.actor,
    actorBotId: opts.actorBotId,
  });
}

function loadUpstreamDiffForBot(userId: string, botId: string) {
  const bot = getBotRow(botId);
  if (!bot || bot.user_id !== userId || bot.kind === 'room') return null;

  const slug = typeof bot.source_catalog_slug === 'string' && bot.source_catalog_slug.trim()
    ? bot.source_catalog_slug.trim().toLowerCase()
    : null;
  if (!slug) {
    return {
      bot,
      check: {
        hasSource: false,
        slug: null,
        installedVersion: bot.source_catalog_version ?? null,
        upstreamVersion: null,
        updateAvailable: false,
      } satisfies CatalogUpdateCheck,
      catalogRow: null,
      compiled: null,
      skillsToAdd: [] as { name: string; description: string; content: string }[],
      skillsToUpdate: [] as { id: string; name: string; description: string; content: string }[],
      routinesToAdd: [] as { name: string; schedule: string; prompt: string }[],
      toolsToAdd: [] as string[],
    };
  }

  ensureStarterCatalogSeeded();
  const catalogRow = db.prepare('SELECT * FROM catalog_bots WHERE slug=?').get(slug) as any;
  if (!catalogRow) {
    return {
      bot,
      check: {
        hasSource: true,
        slug,
        installedVersion: bot.source_catalog_version ?? null,
        upstreamVersion: null,
        updateAvailable: false,
        missingFromCatalog: true,
      } satisfies CatalogUpdateCheck,
      catalogRow: null,
      compiled: null,
      skillsToAdd: [],
      skillsToUpdate: [],
      routinesToAdd: [],
      toolsToAdd: [],
    };
  }

  const compiled = compileMarkdownToBlueprint(String(catalogRow.body ?? ''), {
    slug: String(catalogRow.slug),
    name: String(catalogRow.name),
    category: String(catalogRow.category ?? ''),
    description: String(catalogRow.description ?? ''),
  });
  const upstreamVersion = catalogTemplateVersion(catalogRow);
  const installedVersion = typeof bot.source_catalog_version === 'string' ? bot.source_catalog_version : null;

  const curInstr = String(bot.instructions ?? '').trim();
  const nextInstr = String(compiled.blueprint.bot.instructions ?? '').trim();
  const instructionsChanged = curInstr !== nextInstr;

  const existingSkills = db
    .prepare('SELECT id, name, description, body FROM skills WHERE bot_id=?')
    .all(bot.id) as { id: string; name: string; description: string; body: string }[];
  const skillByLower = new Map(existingSkills.map((s) => [s.name.toLowerCase(), s]));

  const skillsToAdd: { name: string; description: string; content: string }[] = [];
  const skillsToUpdate: { id: string; name: string; description: string; content: string }[] = [];
  for (const s of compiled.blueprint.skills) {
    const existing = skillByLower.get(s.name.toLowerCase());
    if (!existing) {
      skillsToAdd.push(s);
    } else if (existing.body.trim() !== s.content.trim() || existing.description.trim() !== s.description.trim()) {
      skillsToUpdate.push({ id: existing.id, ...s });
    }
  }

  const existingRoutines = db
    .prepare('SELECT name, schedule FROM routines WHERE bot_id=?')
    .all(bot.id) as { name: string; schedule: string }[];
  const routineNames = new Set(existingRoutines.map((r) => r.name.toLowerCase()));
  const routinesToAdd = compiled.blueprint.routines.filter((r) => !routineNames.has(r.name.toLowerCase()));

  let currentToolkits: string[] = [];
  if (bot.allowed_toolkits_json) {
    try {
      const parsed = JSON.parse(bot.allowed_toolkits_json);
      if (Array.isArray(parsed)) currentToolkits = parsed.map((t: any) => String(t).toLowerCase());
    } catch { /* ignore */ }
  }
  const curToolkitSet = new Set(currentToolkits);
  const toolsToAdd = currentToolkits.length
    ? compiled.requiredTools.filter((t) => !curToolkitSet.has(t.toLowerCase()))
    : [];

  const hasContentDiff =
    instructionsChanged ||
    skillsToAdd.length > 0 ||
    skillsToUpdate.length > 0 ||
    routinesToAdd.length > 0 ||
    toolsToAdd.length > 0;
  const updateAvailable = installedVersion !== upstreamVersion && hasContentDiff;

  return {
    bot,
    catalogRow,
    compiled,
    skillsToAdd,
    skillsToUpdate,
    routinesToAdd,
    toolsToAdd,
    check: {
      hasSource: true,
      slug,
      installedVersion,
      upstreamVersion,
      updateAvailable,
      upstreamName: String(catalogRow.name),
      upstreamUpdatedAt: Number(catalogRow.updated_at ?? 0),
      lint: compiled.lint,
      diff: {
        instructionsChanged,
        currentInstructionsPreview: curInstr.slice(0, 400),
        upstreamInstructionsPreview: nextInstr.slice(0, 400),
        skillsAdded: skillsToAdd.map((s) => s.name),
        skillsUpdated: skillsToUpdate.map((s) => s.name),
        routinesAdded: routinesToAdd.map((r) => r.name),
        toolsAdded: toolsToAdd,
      },
    } satisfies CatalogUpdateCheck,
  };
}

export function checkBotCatalogUpdate(userId: string, botId: string): CatalogUpdateCheck | null {
  const ctx = loadUpstreamDiffForBot(userId, botId);
  return ctx ? ctx.check : null;
}

export async function shadowReplayBotCatalogUpdate(
  userId: string,
  botId: string,
  maxRuns = 3,
): Promise<{ update: CatalogUpdateCheck; report: ShadowReplayReport }> {
  const ctx = loadUpstreamDiffForBot(userId, botId);
  if (!ctx) throw new UserError('Bot not found.');
  if (!ctx.check.hasSource || !ctx.compiled) {
    throw new UserError('This bot is not linked to an upstream directory template.');
  }
  const overlaySkills = [
    ...ctx.skillsToAdd.map((s) => ({ name: s.name, description: s.description, body: s.content })),
    ...ctx.skillsToUpdate.map((s) => ({ name: s.name, description: s.description, body: s.content })),
  ];
  const report = await runShadowReplayEval({
    userId,
    botId,
    candidateLabel: `catalog upgrade: ${ctx.check.slug} → ${ctx.check.upstreamVersion}`,
    overlayInstructions: ctx.check.diff?.instructionsChanged
      ? ctx.compiled.blueprint.bot.instructions
      : undefined,
    overlaySkills: overlaySkills.length ? overlaySkills : undefined,
    maxRuns,
  });
  return { update: ctx.check, report };
}

/**
 * Apply an upstream directory template upgrade with full supply-chain clamps:
 * - Updates instructions, description, and `source_catalog_version`.
 * - Adds/updates skills (bumping version, `source='blueprint'`).
 * - Any newly added routines start clamped in `dry_run_pending` (`enabled=0`).
 */
export function applyBotCatalogUpdate(userId: string, botId: string): {
  bot: Bot;
  applied: {
    version: string;
    instructionsUpdated: boolean;
    skillsAdded: number;
    skillsUpdated: number;
    routinesStaged: number;
    toolsAdded: string[];
    assignedMcpServers: number;
  };
} {
  const ctx = loadUpstreamDiffForBot(userId, botId);
  if (!ctx) throw new UserError('Bot not found.');
  if (!ctx.check.hasSource || !ctx.compiled || !ctx.check.upstreamVersion) {
    throw new UserError('This bot does not have an upstream directory template available.');
  }

  const ts = now();
  const nextToolkits =
    ctx.toolsToAdd.length && ctx.bot.allowed_toolkits_json
      ? (() => {
          try {
            const cur = JSON.parse(ctx.bot.allowed_toolkits_json);
            if (Array.isArray(cur)) {
              return JSON.stringify([...new Set([...cur.map((t: any) => String(t).toLowerCase()), ...ctx.toolsToAdd])]);
            }
          } catch { /* ignore */ }
          return ctx.bot.allowed_toolkits_json;
        })()
      : ctx.bot.allowed_toolkits_json;

  db.prepare(
    `UPDATE bots
     SET instructions=?, description=?, allowed_toolkits_json=?, source_catalog_version=?, updated_at=?
     WHERE id=?`,
  ).run(
    ctx.compiled.blueprint.bot.instructions.slice(0, 20_000),
    (ctx.compiled.blueprint.bot.description || ctx.bot.description || '').slice(0, 1000),
    nextToolkits,
    ctx.check.upstreamVersion,
    ts,
    botId,
  );

  for (const s of ctx.skillsToAdd) {
    db.prepare(
      'INSERT INTO skills(id,bot_id,name,description,body,version,source,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?,?)',
    ).run(newId('skl'), botId, s.name, s.description, s.content, 'blueprint', ts, ts);
  }
  for (const s of ctx.skillsToUpdate) {
    db.prepare(
      'UPDATE skills SET description=?, body=?, version=COALESCE(version,1)+1, source=?, updated_at=? WHERE id=? AND bot_id=?',
    ).run(s.description, s.content, 'blueprint', ts, s.id, botId);
  }

  for (const r of ctx.routinesToAdd) {
    const rtId = newId('rt');
    db.prepare(
      `INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,lifecycle_state,consecutive_failures,created_at)
       VALUES (?,?,?,?,?,?,0,'dry_run_pending',0,?)`,
    ).run(rtId, botId, r.name, r.prompt, r.schedule, 'UTC', ts);
    appendRow(botId, 'event', {
      type: 'event',
      event: 'routine-created',
      text: `Upgrade staged routine (Dry-Run Required): ${r.name} · ${describeCron(r.schedule)}`,
      ref: rtId,
    });
  }

  let assignedMcpServers = 0;
  if (ctx.compiled.requiredMcp.length) {
    const existingIds = new Set(getBotMcpServerIds(botId));
    const matched = listMcpServers(userId)
      .filter((m) => m.status === 'active' && ctx.compiled!.requiredMcp.includes(m.slug.toLowerCase()) && !existingIds.has(m.id))
      .map((m) => m.id);
    if (matched.length) {
      setBotMcpServerIds(userId, botId, [...existingIds, ...matched]);
      assignedMcpServers = matched.length;
    }
  }

  appendRow(botId, 'notice', {
    type: 'notice',
    tone: 'info',
    text: `Upgraded from directory template "${ctx.check.slug}" (${ctx.check.upstreamVersion}).` +
      (ctx.routinesToAdd.length ? ` ${ctx.routinesToAdd.length} new routine(s) staged in Dry-Run Required mode.` : ''),
  });

  recordAudit({
    userId,
    botId,
    actor: 'user',
    action: 'catalog:upgrade',
    detail: {
      slug: ctx.check.slug,
      fromVersion: ctx.check.installedVersion,
      toVersion: ctx.check.upstreamVersion,
      instructionsUpdated: Boolean(ctx.check.diff?.instructionsChanged),
      skillsAdded: ctx.skillsToAdd.length,
      skillsUpdated: ctx.skillsToUpdate.length,
      routinesStaged: ctx.routinesToAdd.length,
      toolsAdded: ctx.toolsToAdd,
    },
  });

  hub.emit(userId, { type: 'roster' });
  if (ctx.skillsToAdd.length || ctx.skillsToUpdate.length) hub.emit(userId, { type: 'skills', botId });
  if (ctx.routinesToAdd.length) hub.emit(userId, { type: 'routines', botId });

  return {
    bot: getBot(botId)!,
    applied: {
      version: ctx.check.upstreamVersion,
      instructionsUpdated: Boolean(ctx.check.diff?.instructionsChanged),
      skillsAdded: ctx.skillsToAdd.length,
      skillsUpdated: ctx.skillsToUpdate.length,
      routinesStaged: ctx.routinesToAdd.length,
      toolsAdded: ctx.toolsToAdd,
      assignedMcpServers,
    },
  };
}

/** Publish a secret-redacted `bots/<slug>.md` to botdirectory.ai or return the Git-ready bundle. */
export async function publishBotToDirectory(
  userId: string,
  botId: string,
  opts: {
    mode: 'export' | 'botdirectory';
    category?: string;
    receiptMarkdown?: string;
    apiKey?: string;
    baseUrl?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<{
  ok: boolean;
  mode: 'export' | 'botdirectory';
  bundle: ReturnType<typeof exportBotMarkdownBundle>;
  prUrl?: string | null;
  error?: string;
}> {
  const bundle = exportBotMarkdownBundle(userId, botId, {
    category: opts.category,
    receiptMarkdown: opts.receiptMarkdown,
  });
  if (!bundle) return { ok: false, mode: opts.mode, bundle: null, error: 'Bot not found.' };

  if (opts.mode === 'export') {
    return { ok: true, mode: 'export', bundle };
  }

  const apiKey = opts.apiKey?.trim();
  if (!apiKey) {
    return {
      ok: false,
      mode: 'botdirectory',
      bundle,
      error: 'Provide a botdirectory.ai API key (from POST /api/signup) to open an automated PR, or use Export to copy bots/*.md directly.',
    };
  }
  const baseUrl = (opts.baseUrl ?? DEFAULT_BOTDIRECTORY_API).replace(/\/+$/, '');
  const fetchFn = opts.fetchImpl ?? ssrfSafeFetch;
  if (!opts.fetchImpl) await validateExternalUrl(`${baseUrl}/api/bots`);

  const res = await fetchFn(`${baseUrl}/api/bots`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: apiKey.startsWith('Bearer ') ? apiKey : `Bearer ${apiKey}`,
      'X-API-Key': apiKey.replace(/^Bearer\s+/i, ''),
    },
    body: JSON.stringify({
      slug: bundle.slug,
      filename: bundle.botFilename,
      markdown: bundle.botMarkdown,
      category: opts.category || 'Productivity',
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    return { ok: false, mode: 'botdirectory', bundle, error: `Directory publish HTTP ${res.status}: ${text.slice(0, 240)}` };
  }
  let parsed: any = {};
  try { parsed = JSON.parse(text); } catch { /* ignore */ }
  recordAudit({
    userId,
    botId,
    actor: 'user',
    action: 'catalog:publish',
    detail: { slug: bundle.slug, prUrl: parsed.prUrl ?? parsed.url ?? null },
  });
  return { ok: true, mode: 'botdirectory', bundle, prUrl: parsed.prUrl ?? parsed.url ?? null };
}

// ---------- Community `works` / Rating Feedback ----------

function rowToFeedback(r: any): CatalogFeedbackRecord {
  return {
    id: String(r.id),
    botId: String(r.bot_id),
    catalogSlug: String(r.catalog_slug),
    works: Boolean(r.works),
    rating: typeof r.rating === 'number' ? r.rating : null,
    comment: String(r.comment ?? ''),
    includeReceipt: Boolean(r.include_receipt),
    remoteStatus: (r.remote_status as CatalogFeedbackRecord['remoteStatus']) || 'recorded_local',
    remoteError: r.remote_error ?? null,
    createdAt: Number(r.created_at ?? 0),
  };
}

export function listBotCatalogFeedback(userId: string, botId: string): CatalogFeedbackRecord[] {
  const rows = db
    .prepare('SELECT * FROM catalog_feedback WHERE user_id=? AND bot_id=? ORDER BY created_at DESC LIMIT 20')
    .all(userId, botId) as any[];
  return rows.map(rowToFeedback);
}

/**
 * Submit a "Worked for me" (`works`) + optional 1–5 rating and secret-redacted Verified Run Receipt
 * for a bot hired from the directory (or any bot's slug). Always updates local catalog stats & ledger;
 * attempts remote submission to `botdirectory.ai` over `ssrfSafeFetch` when `sendRemote` is enabled.
 */
export async function submitBotCatalogFeedback(
  userId: string,
  botId: string,
  opts: {
    works: boolean;
    rating?: number | null;
    comment?: string;
    includeReceipt?: boolean;
    sendRemote?: boolean;
    apiKey?: string;
    baseUrl?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<{
  ok: true;
  feedback: CatalogFeedbackRecord;
  remoteSubmitted: boolean;
  receiptIncluded: boolean;
}> {
  const bot = getBotRow(botId);
  if (!bot || bot.user_id !== userId || bot.kind === 'room') {
    throw new UserError('Bot not found.');
  }
  const catalogSlug =
    (typeof bot.source_catalog_slug === 'string' && bot.source_catalog_slug.trim().toLowerCase()) ||
    slugifyName(bot.name);
  const rating =
    opts.rating !== undefined && opts.rating !== null
      ? Math.max(1, Math.min(5, Math.round(Number(opts.rating))))
      : null;
  const comment = redactExportSecrets(String(opts.comment ?? '').trim().slice(0, 500));
  const includeReceipt = opts.includeReceipt !== false;
  const receiptMarkdown = includeReceipt ? buildVerifiedReceiptMarkdown(botId, 30) : '';
  const scorecard = includeReceipt ? computeBotScorecard(botId, 30) : null;

  let remoteStatus: CatalogFeedbackRecord['remoteStatus'] = 'recorded_local';
  let remoteError: string | null = null;
  let remoteSubmitted = false;

  const catalogRow = db.prepare('SELECT slug, source, works_count, rating_avg, rating_count FROM catalog_bots WHERE slug=?').get(catalogSlug) as any;

  // Only post remotely when the template originated from an upstream remote directory (or an explicit baseUrl was supplied).
  const shouldSendRemote =
    opts.sendRemote !== false &&
    (Boolean(opts.baseUrl) || (catalogRow && catalogRow.source === 'botdirectory'));

  if (shouldSendRemote) {
    try {
      const baseUrl = (opts.baseUrl ?? DEFAULT_BOTDIRECTORY_API).replace(/\/+$/, '');
      const url = `${baseUrl}/api/bots/${encodeURIComponent(catalogSlug)}/feedback`;
      const fetchFn = opts.fetchImpl ?? ssrfSafeFetch;
      if (!opts.fetchImpl) await validateExternalUrl(url);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'chief-of-staff/2.1',
      };
      const apiKey = opts.apiKey?.trim();
      if (apiKey) {
        headers.Authorization = apiKey.startsWith('Bearer ') ? apiKey : `Bearer ${apiKey}`;
        headers['X-API-Key'] = apiKey.replace(/^Bearer\s+/i, '');
      }
      const res = await fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          slug: catalogSlug,
          works: Boolean(opts.works),
          ...(rating !== null ? { rating } : {}),
          ...(comment ? { comment } : {}),
          ...(includeReceipt && scorecard
            ? {
                verifiedReceipt: {
                  healthTier: scorecard.healthTier,
                  completedRuns: scorecard.completedRuns,
                  totalRuns: scorecard.totalRuns,
                  passRate: scorecard.passRate,
                  medianCostUsd: scorecard.medianCostUsd,
                  markdown: receiptMarkdown,
                },
              }
            : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        remoteStatus = 'submitted';
        remoteSubmitted = true;
      } else {
        remoteStatus = 'remote_failed';
        remoteError = `Directory feedback HTTP ${res.status}`;
      }
    } catch (err: any) {
      remoteStatus = 'remote_failed';
      remoteError = String(err?.message ?? err).slice(0, 240);
    }
  }

  // Update local catalog_bots counters so the local marketplace immediately reflects the user's signal
  const ts = now();
  if (catalogRow) {
    const nextWorks = Number(catalogRow.works_count ?? 0) + (opts.works ? 1 : 0);
    let nextRatingAvg = Number(catalogRow.rating_avg ?? 0);
    let nextRatingCount = Number(catalogRow.rating_count ?? 0);
    if (rating !== null) {
      nextRatingAvg = Math.round(((nextRatingAvg * nextRatingCount + rating) / (nextRatingCount + 1)) * 100) / 100;
      nextRatingCount += 1;
    }
    db.prepare('UPDATE catalog_bots SET works_count=?, rating_avg=?, rating_count=? WHERE slug=?').run(
      nextWorks,
      nextRatingAvg,
      nextRatingCount,
      catalogSlug,
    );
  }

  const id = newId('fbk');
  db.prepare(
    `INSERT INTO catalog_feedback(
       id, user_id, bot_id, catalog_slug, works, rating, comment, include_receipt, remote_status, remote_error, created_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    userId,
    botId,
    catalogSlug,
    opts.works ? 1 : 0,
    rating,
    comment,
    includeReceipt ? 1 : 0,
    remoteStatus,
    remoteError,
    ts,
  );

  recordAudit({
    userId,
    botId,
    actor: 'user',
    action: 'catalog:feedback',
    detail: { catalogSlug, works: Boolean(opts.works), rating, includeReceipt, remoteStatus },
  });

  const row = db.prepare('SELECT * FROM catalog_feedback WHERE id=?').get(id);
  return {
    ok: true,
    feedback: rowToFeedback(row),
    remoteSubmitted,
    receiptIncluded: includeReceipt && Boolean(receiptMarkdown),
  };
}

// ---------- Scheduled Background Catalog Auto-Sync ----------

let catalogSyncTimer: ReturnType<typeof setInterval> | null = null;
let catalogBootTimer: ReturnType<typeof setTimeout> | null = null;

export async function runScheduledCatalogSync(opts: { maxPages?: number; fetchImpl?: typeof fetch; baseUrl?: string } = {}) {
  const localDir = process.env.LOCAL_CATALOG_DIR?.trim();
  const localRes = localDir ? syncLocalCatalogDir(localDir) : { synced: 0 };
  const remoteRes = await syncBotDirectory({
    baseUrl: opts.baseUrl,
    maxPages: opts.maxPages ?? 3,
    fetchImpl: opts.fetchImpl,
  }).catch((err: any) => ({
    ok: false,
    source: 'botdirectory',
    synced: 0,
    pages: 0,
    cursor: 'start',
    hasMore: false,
    error: String(err?.message ?? err),
  }));
  return { ...remoteRes, localSynced: localRes.synced };
}

export function initCatalogAutoSync() {
  stopCatalogAutoSync();
  if (process.env.CATALOG_AUTO_SYNC_ENABLED === '0') {
    console.log('[catalog] background auto-sync disabled (CATALOG_AUTO_SYNC_ENABLED=0)');
    return;
  }
  const hoursRaw = Number(process.env.CATALOG_SYNC_INTERVAL_HOURS ?? 24);
  const intervalHours = Number.isFinite(hoursRaw) ? Math.max(1, Math.min(168, hoursRaw)) : 24;
  const intervalMs = intervalHours * 3600_000;

  // Gentle boot check after 2 minutes ONLY if stale > intervalMs (avoids hammering on restarts)
  catalogBootTimer = setTimeout(() => {
    const state = db.prepare("SELECT last_synced_at FROM catalog_sync_state WHERE source='botdirectory'").get() as { last_synced_at?: number | null } | undefined;
    const last = Number(state?.last_synced_at ?? 0);
    if (!last || now() - last >= intervalMs) {
      void runScheduledCatalogSync().then((r) => {
        if (r.ok && (r.synced > 0 || r.localSynced > 0)) {
          console.log(`[catalog] background sync updated ${r.synced} remote + ${r.localSynced} local template(s)`);
        }
      });
    }
  }, 120_000);
  catalogBootTimer.unref();

  catalogSyncTimer = setInterval(() => {
    void runScheduledCatalogSync().then((r) => {
      if (r.ok) {
        if (r.synced > 0 || r.localSynced > 0) {
          console.log(`[catalog] scheduled sync updated ${r.synced} remote + ${r.localSynced} local template(s)`);
        }
      } else if (r.error) {
        console.warn(`[catalog] scheduled sync skipped/failed: ${r.error}`);
      }
    });
  }, intervalMs);
  catalogSyncTimer.unref();
}

export function stopCatalogAutoSync() {
  if (catalogBootTimer) {
    clearTimeout(catalogBootTimer);
    catalogBootTimer = null;
  }
  if (catalogSyncTimer) {
    clearInterval(catalogSyncTimer);
    catalogSyncTimer = null;
  }
}
