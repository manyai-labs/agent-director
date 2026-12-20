import fs from 'node:fs';
import path from 'node:path';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { ssrfSafeFetch, validateExternalUrl } from '../lib/vault.js';
import { connectedToolkits, hasComposio } from '../composio.js';
import { createBot, UserError } from '../bots.js';
import { listMcpServers, setBotMcpServerIds } from '../mcp/client.js';
import { recordAudit } from '../policy/broker.js';
import { appendRow, describeCron, getBot } from '../store.js';
import type { Bot, CatalogBot } from '../types.js';
import {
  compileMarkdownToBlueprint,
  exportBotMarkdownBundle,
  inferRequiredToolsFromText,
  lintBotTemplate,
  parseMarkdownWithFrontmatter,
  slugifyName,
} from './markdown.js';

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

export function ensureStarterCatalogSeeded() {
  const row = db.prepare('SELECT COUNT(*) AS n FROM catalog_bots').get() as { n: number };
  if (row.n > 0) return;
  const ts = now();
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO catalog_bots(
       slug, source, name, category, description, body, frontmatter_json,
       required_tools_json, required_mcp_json, works_count, rating_avg, rating_count,
       author, source_url, added_at, updated_at, raw_json
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  db.transaction(() => {
    for (const b of BUILTIN_STARTER_BOTS) {
      const compiled = compileMarkdownToBlueprint(b.body, { slug: b.slug, name: b.name, category: b.category, description: b.description });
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
  })();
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
  for (const s of compiled.blueprint.skills) {
    db.prepare(
      'INSERT INTO skills(id,bot_id,name,description,body,version,source,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?,?)',
    ).run(newId('skl'), bot.id, s.name, s.description, s.content, 'blueprint', ts, ts);
    skillsImported++;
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
    sourceCatalogVersion: row.added_at ?? String(row.updated_at),
    actor: opts.actor,
    actorBotId: opts.actorBotId,
  });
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
