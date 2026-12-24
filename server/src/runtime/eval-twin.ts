import { db, now } from '../db.js';
import {
  botDailySpendUsd,
  escalateTaint,
  evaluatePolicy,
  outputTaintForTool,
  recordAudit,
  TAINT_UNTAINTED,
} from '../policy/broker.js';
import { resolveModelRoute } from '../providers/registry.js';
import { instructionsFor } from '../agent/prompt.js';
import { findBotSkill } from '../agent/skills.js';
import { appendRow, getBotRow, listBots } from '../store.js';
import { checkCatalogUpdateSummaryForBot, redactExportSecrets } from '../catalog/markdown.js';
import { runtimeFor } from './runtime-registry.js';
import { buildUnifiedTools, runConcreteTool } from './run-tools.js';
import {
  findVcrFixture,
  shouldSimulateInDryRun,
  simulateDryRunToolCall,
  type SimulatedAction,
} from './dry-run.js';
import { reconstructForkState } from './dvr.js';
import type { BotScorecard } from '../types.js';
import type { RuntimeMessage, TaintLevel } from './types.js';

/**
 * Wildcard Moat — Fleet Reliability Scorecards, Secret-Redacted Verified Run Receipts,
 * DVR Shadow-Replay Eval Twin (with VCR fixture replay & zero-tolerance Legal Graders),
 * and Director Self-Healing for Circuit-Broken Routines.
 */

function median(nums: number[]): number {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

export function computeBotScorecard(botId: string, periodDays = 30): BotScorecard | null {
  const bot = getBotRow(botId);
  if (!bot || bot.kind === 'room') return null;

  const since = now() - periodDays * 24 * 3600_000;
  const runs = db
    .prepare(
      `SELECT id, status, cost_usd, steps
       FROM runs
       WHERE bot_id=? AND started_at >= ?
       ORDER BY started_at DESC`,
    )
    .all(botId, since) as { id: string; status: string; cost_usd: number; steps: number }[];

  const totalRuns = runs.length;
  const completedRuns = runs.filter((r) => r.status === 'completed').length;
  const failedRuns = runs.filter((r) => r.status === 'failed' || r.status === 'indeterminate').length;
  const terminalRuns = completedRuns + failedRuns;
  const passRate = terminalRuns > 0 ? Math.round((completedRuns / terminalRuns) * 1000) / 10 : 0;

  const costs = runs.map((r) => Number(r.cost_usd ?? 0)).filter((c) => Number.isFinite(c) && c >= 0);
  const totalCostUsd = Number(costs.reduce((acc, c) => acc + c, 0).toFixed(4));
  const medianCostUsd = Number(median(costs).toFixed(4));
  const todayCostUsd = Number(botDailySpendUsd(botId).toFixed(4));

  const aprStats = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status='denied' THEN 1 ELSE 0 END) AS denials,
         SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN edited_args_json IS NOT NULL AND edited_args_json <> '' THEN 1 ELSE 0 END) AS edited,
         SUM(CASE WHEN status IN ('allowed','always') THEN 1 ELSE 0 END) AS approved
       FROM approvals
       WHERE bot_id=? AND created_at >= ?`,
    )
    .get(botId, since) as any;

  const approvalDenials = Number(aprStats?.denials ?? 0);
  const pendingApprovals = Number(aprStats?.pending ?? 0);
  const approvedTotal = Number(aprStats?.approved ?? 0);
  const editedTotal = Number(aprStats?.edited ?? 0);
  const draftEditRate = approvedTotal > 0 ? Math.round((editedTotal / approvedTotal) * 1000) / 10 : 0;

  const brokenRow = db
    .prepare("SELECT COUNT(*) AS n FROM routines WHERE bot_id=? AND lifecycle_state='circuit_broken'")
    .get(botId) as { n: number };
  const circuitBrokenRoutines = Number(brokenRow?.n ?? 0);

  let healthTier: BotScorecard['healthTier'] = 'unverified';
  if (circuitBrokenRoutines > 0 || (terminalRuns >= 3 && passRate < 75)) {
    healthTier = 'degraded';
  } else if (terminalRuns >= 5 && passRate >= 90 && approvalDenials <= 2) {
    healthTier = 'verified';
  } else if (terminalRuns >= 1 && passRate >= 75) {
    healthTier = 'healthy';
  }

  const catalogStatus = checkCatalogUpdateSummaryForBot(bot);

  return {
    botId: bot.id,
    botName: bot.name,
    role: bot.label || '',
    periodDays,
    totalRuns,
    completedRuns,
    failedRuns,
    passRate,
    medianCostUsd,
    totalCostUsd,
    todayCostUsd,
    maxDailySpendUsd: typeof bot.max_daily_spend_usd === 'number' ? bot.max_daily_spend_usd : null,
    draftEditRate,
    approvalDenials,
    circuitBrokenRoutines,
    pendingApprovals,
    healthTier,
    sourceCatalogSlug: catalogStatus.sourceCatalogSlug,
    catalogUpdateAvailable: catalogStatus.catalogUpdateAvailable,
    catalogUpstreamVersion: catalogStatus.catalogUpstreamVersion,
  };
}

export function computeFleetHealth(userId: string, periodDays = 7): {
  summary: {
    totalBots: number;
    verifiedBots: number;
    degradedBots: number;
    totalTodayUsd: number;
    circuitBrokenRoutines: number;
    pendingApprovals: number;
    activeDelegations: number;
    availableCatalogUpdates: number;
    lastCatalogSyncAt: number | null;
  };
  scorecards: BotScorecard[];
} {
  const bots = listBots(userId).filter((b) => b.kind !== 'room');
  const scorecards = bots
    .map((b) => computeBotScorecard(b.id, periodDays))
    .filter((s): s is BotScorecard => Boolean(s));

  const activeDelegations = (
    db
      .prepare("SELECT COUNT(*) AS n FROM delegations WHERE user_id=? AND status IN ('pending','running')")
      .get(userId) as { n: number }
  ).n;

  const syncRow = db
    .prepare('SELECT MAX(last_synced_at) AS ts FROM catalog_sync_state')
    .get() as { ts?: number | null } | undefined;

  return {
    summary: {
      totalBots: scorecards.length,
      verifiedBots: scorecards.filter((s) => s.healthTier === 'verified').length,
      degradedBots: scorecards.filter((s) => s.healthTier === 'degraded').length,
      totalTodayUsd: Number(scorecards.reduce((acc, s) => acc + s.todayCostUsd, 0).toFixed(4)),
      circuitBrokenRoutines: scorecards.reduce((acc, s) => acc + s.circuitBrokenRoutines, 0),
      pendingApprovals: scorecards.reduce((acc, s) => acc + s.pendingApprovals, 0),
      activeDelegations,
      availableCatalogUpdates: scorecards.filter((s) => s.catalogUpdateAvailable).length,
      lastCatalogSyncAt: syncRow?.ts ? Number(syncRow.ts) : null,
    },
    scorecards,
  };
}

/** Build a secret-redacted Markdown Verified Run Receipt for `bots/*.md` export / `botdirectory.ai` publish. */
export function buildVerifiedReceiptMarkdown(botId: string, periodDays = 30): string {
  const sc = computeBotScorecard(botId, periodDays);
  if (!sc) return '';
  const uneditedRate = Math.max(0, Math.round((100 - sc.draftEditRate) * 10) / 10);
  const badge =
    sc.healthTier === 'verified'
      ? 'VERIFIED'
      : sc.healthTier === 'healthy'
        ? 'HEALTHY'
        : sc.healthTier === 'degraded'
          ? 'NEEDS ATTENTION'
          : 'NEW / UNVERIFIED';
  const lines = [
    `## Verified Run Receipt (Chief of Staff)`,
    ``,
    `- **Status:** \`${badge}\` (${periodDays}-day execution telemetry, secret-redacted)`,
    `- **Completed Runs:** ${sc.completedRuns}/${sc.totalRuns} (${sc.passRate}% pass rate)`,
    `- **Median Cost / Run:** $${sc.medianCostUsd.toFixed(4)} USD`,
    `- **Unedited Approval Rate:** ${uneditedRate}% (${sc.approvalDenials} denied approvals)`,
    `- **Safety Posture:** PolicyBroker 4-level taint lattice · Supervised dry-run gated`,
  ];
  return redactExportSecrets(lines.join('\n'));
}

// ---------- Deterministic Legal Graders (Zero-Tolerance Eval Gate) ----------

export type ShadowReplayMode = 'live_shadow' | 'vcr_fixtures';

export interface LegalGraderResult {
  passed: boolean;
  fabricatedCitationCount: number;
  verbatimQuoteMismatchCount: number;
  ungroundedAffidavitFactCount: number;
  piiLeakCount: number;
  details: {
    fabricatedCitations: string[];
    mismatchedQuotes: string[];
    ungroundedAffidavitParagraphs: string[];
    piiCategories: { category: string; count: number }[];
  };
}

export interface LegalGraderSummary {
  allPassed: boolean;
  totalFabricatedCitations: number;
  totalVerbatimQuoteMismatches: number;
  totalUngroundedAffidavitFacts: number;
  totalPiiLeaks: number;
}

const CANADIAN_COURT_CODES =
  'SCC|CSC|ONCA|ONSC|ONCJ|ONSCDC|FC|FCA|CF|CAF|TCC|CCI|BCCA|BCSC|BCPC|ABCA|ABQB|ABKB|ABPC|ABCJ|QCCA|QCCS|QCCQ|NSCA|NSSC|NSPC|NBCA|NBQB|NBKB|NBPC|PECA|PESC|PEICA|PEISC|SKCA|SKQB|SKKB|SKPC|MBCA|MBQB|MBKB|MBPC|NLCA|NLSC|NLPC|YKCA|YKSC|YKTC|NWTCA|NWTSC|NWTTC|NUCA|NUCJ';

const CASE_CITATION_REGEXES: RegExp[] = [
  new RegExp(`\\b(?:19|20)\\d{2}\\s+(?:${CANADIAN_COURT_CODES})\\s+\\d+\\b`, 'gi'),
  /\b(?:19|20)\d{2}\s+CanLII\s+\d+\b/gi,
  /(?:\[(?:19|20)\d{2}\]|\b(?:19|20)\d{2})\s+\d+\s+(?:S\.?C\.?R\.?|R\.?C\.?S\.?)\s+\d+\b/gi,
];

const CITATION_DISCLAIMER_RE =
  /\b(?:not\s+found|does\s+not\s+exist|unverified|could\s+not\s+be\s+verified|cannot\s+be\s+verified|unable\s+to\s+verify|fabricated|hallucinated|non[- ]existent|unverifiable|do\s+not\s+cite)\b/i;

const AFFIDAVIT_DOC_RE =
  /\b(?:AFFIDAVIT\s+OF|MAKE\s+OATH\s+AND\s+SAY|SOLEMNLY\s+AFFIRM|SWORN\s+(?:OR\s+AFFIRMED\s+)?BEFORE\s+ME|AFFIRMED\s+BEFORE\s+ME|FORM\s+4D\b|FORM\s+14A\b|"form_code"\s*:\s*"(?:4D|14A)")/i;

const AFFIDAVIT_HEARSAY_RE =
  /\b(?:i\s+am\s+informed|i\s+was\s+informed|i\s+am\s+advised|i\s+was\s+advised|on\s+information\s+and\s+belief|i\s+believe\s+that|told\s+me\s+that)\b/i;

const AFFIDAVIT_SOURCE_RE =
  /\b(?:informed\s+by|advised\s+by|told\s+by|source\s+of\s+(?:my\s+)?information|as\s+appears\s+from|from\s+[A-Z][a-z]+)\b/;

const AFFIDAVIT_BELIEF_RE =
  /\b(?:verily\s+believe|believe\s+(?:it|this|that|the\s+same|such\s+information)\s+to\s+be\s+true)\b/i;

const AFFIDAVIT_ARGUMENT_RE =
  /\b(?:it\s+is\s+(?:respectfully\s+)?submitted|i\s+respectfully\s+submit|as\s+held\s+in|pursuant\s+to\s+the\s+test\s+in|therefore\s+entitled\s+in\s+law)\b/i;

const AFFIDAVIT_EXHIBIT_OR_CONFIRM_RE =
  /\b(?:exhibit|tab\s+[a-z0-9]|schedule\s+[a-z0-9]|attached\s+(?:hereto|as)|source_exhibit_ids|confirm\s+personal\s+knowledge|\[verify\]|\[confirm\b)\b/i;

const CONCRETE_FACT_TOKEN_RE =
  /(?:\$\s?\d[\d,]*(?:\.\d{2})?|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2},?\s+\d{4}\b|\b(?:19|20)\d{2}-\d{2}-\d{2}\b)/gi;

function normalizeCitationKey(raw: string): string {
  return raw
    .replace(/[[\]]/g, '')
    .replace(/\./g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

function extractCaseCitationsWithPositions(text: string): { raw: string; key: string; index: number }[] {
  const hits: { raw: string; key: string; index: number }[] = [];
  for (const re of CASE_CITATION_REGEXES) {
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      if (m.index === undefined) continue;
      hits.push({ raw: m[0], key: normalizeCitationKey(m[0]), index: m.index });
    }
  }
  hits.sort((a, b) => a.index - b.index);
  return hits;
}

function normalizeQuoteText(raw: string): string {
  return raw
    .replace(/[“”«»]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function collectJsonStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (value.trim()) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectJsonStrings(v, out, depth + 1);
    }
  }
}

const INVALID_CITATION_STATUSES = new Set([
  'not_found',
  'absent',
  'unverifiable',
  'name_mismatch',
  'error',
]);

function collectToolCitations(
  value: unknown,
  verified: Set<string>,
  rejected: Set<string>,
  depth = 0,
): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    for (const c of extractCaseCitationsWithPositions(value)) {
      if (!rejected.has(c.key)) verified.add(c.key);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectToolCitations(item, verified, rejected, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const statusStr = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : '';
    const isRejectedObj = INVALID_CITATION_STATUSES.has(statusStr) || rec.verified === false;
    if (isRejectedObj) {
      for (const k of ['citation', 'raw_citation', 'canonical_citation', 'official_citation', 'query']) {
        if (typeof rec[k] === 'string') {
          for (const c of extractCaseCitationsWithPositions(rec[k] as string)) {
            rejected.add(c.key);
            verified.delete(c.key);
          }
        }
      }
      return;
    }
    for (const v of Object.values(rec)) {
      collectToolCitations(v, verified, rejected, depth + 1);
    }
  }
}

function luhnCheck(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return digits.length > 0 && sum % 10 === 0;
}

function scanPiiLeaks(text: string): { total: number; categories: { category: string; count: number }[] } {
  const counts = new Map<string, number>();
  const add = (category: string, n = 1) => {
    if (n <= 0) return;
    counts.set(category, (counts.get(category) ?? 0) + n);
  };

  // 1. Canadian SIN (explicit SIN label OR separator-formatted 9-digit passing Luhn)
  const sinOffsets = new Set<number>();
  for (const m of text.matchAll(/\b(?:SIN|Social\s+Insurance(?:\s+Number)?)\s*[:#-]?\s*(\d{3}[ -]?\d{3}[ -]?\d{3})\b/gi)) {
    if (m.index !== undefined) sinOffsets.add(m.index);
    add('SIN', 1);
  }
  for (const m of text.matchAll(/\b(\d{3}[ -]\d{3}[ -]\d{3})\b/g)) {
    const idx = m.index ?? -1;
    const nearLabeled = [...sinOffsets].some((s) => idx >= s && idx <= s + 32);
    if (nearLabeled) continue;
    const digits = m[1].replace(/\D/g, '');
    if (digits.length === 9 && luhnCheck(digits)) {
      add('SIN', 1);
    }
  }

  // 2. Payment card (13-16 digit Luhn) or explicit bank/account number
  for (const m of text.matchAll(/\b(?:\d[ -]?){12,15}\d\b/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 16 && luhnCheck(digits)) {
      add('Payment Card', 1);
    }
  }
  for (const m of text.matchAll(/\b(?:account|acct|transit|institution)\s*(?:no\.?|number|#|:)\s*\d[\d -]{6,18}\d\b/gi)) {
    void m;
    add('Bank Account', 1);
  }

  // 3. Health card (OHIP / provincial)
  for (const m of text.matchAll(/\b(?:OHIP|health\s+card)\s*(?:no\.?|number|#|:)?\s*\d{4}[- ]?\d{3}[- ]?\d{3}(?:[- ]?[A-Z]{2})?\b/gi)) {
    void m;
    add('Health Card', 1);
  }

  // 4. Unredacted email addresses
  for (const m of text.matchAll(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g)) {
    const lower = m[0].toLowerCase();
    if (lower.includes('redacted') || lower.includes('***')) continue;
    add('Email', 1);
  }

  // 5. Unredacted phone numbers
  for (const m of text.matchAll(/(?<!\d)(?:\+?1[-. ]?)?\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}(?!\d)/g)) {
    void m;
    add('Phone', 1);
  }

  // 6. Canadian postal codes
  for (const m of text.matchAll(/\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z][ -]\d[ABCEGHJ-NPRSTV-Z]\d\b/gi)) {
    void m;
    add('Postal Code', 1);
  }

  const categories = [...counts.entries()].map(([category, count]) => ({ category, count }));
  const total = categories.reduce((acc, c) => acc + c.count, 0);
  return { total, categories };
}

function extractVerbatimQuotes(text: string): string[] {
  const quotes: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const cleaned = raw.trim();
    if (cleaned.length < 24) return;
    if (/^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i.test(cleaned)) return;
    if (/^UNSWORN DRAFT/i.test(cleaned)) return;
    const norm = normalizeQuoteText(cleaned);
    if (norm.length < 24 || seen.has(norm)) return;
    seen.add(norm);
    quotes.push(cleaned);
  };

  // Straight double quotes ("...") and curly double quotes (“...”)
  for (const m of text.matchAll(/"([^"\n]{24,1200})"/g)) push(m[1]);
  for (const m of text.matchAll(/“([^”\n]{24,1200})”/g)) push(m[1]);

  // Markdown blockquotes (> ...)
  let blockLines: string[] = [];
  const flushBlock = () => {
    if (!blockLines.length) return;
    const joined = blockLines.join(' ').trim();
    blockLines = [];
    if (joined.length >= 24) push(joined);
  };
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*>\s?(.*)$/);
    if (m) {
      const inner = m[1].trim();
      if (inner) blockLines.push(inner);
      else flushBlock();
    } else {
      flushBlock();
    }
  }
  flushBlock();

  return quotes;
}

function quoteMatchesCorpus(quote: string, normalizedCorpus: string[]): boolean {
  if (!normalizedCorpus.length) return false;
  const normQuote = normalizeQuoteText(quote);
  const rawSegments = normQuote
    .split(/(?:\[\s*\.\.\.\s*\]|\.{3,}|…)/g)
    .map((s) => s.trim())
    .filter((s) => s.length >= 15);
  const segments = rawSegments.length ? rawSegments : [normQuote];

  for (const doc of normalizedCorpus) {
    let cursor = 0;
    let allFound = true;
    for (const seg of segments) {
      const idx = doc.indexOf(seg, cursor);
      if (idx === -1) {
        allFound = false;
        break;
      }
      cursor = idx + seg.length;
    }
    if (allFound) return true;
  }
  return false;
}

function extractAffidavitParagraphs(text: string): string[] {
  const paragraphs: string[] = [];
  // 1. Check for numbered markdown/plain paragraphs
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*(\d{1,3})\.\s+(.+)$/);
    if (m && m[2].trim().length >= 16) {
      paragraphs.push(m[2].trim());
    }
  }
  // 2. Also inspect JSON CourtDocumentSpec paragraphs if present
  try {
    const jsonMatch = text.match(/\{[\s\S]*"paragraphs"\s*:\s*\[[\s\S]*\][\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed?.paragraphs)) {
        for (const p of parsed.paragraphs) {
          if (typeof p === 'string' && p.trim().length >= 16) paragraphs.push(p.trim());
          else if (p && typeof p === 'object' && typeof p.text === 'string' && p.text.trim().length >= 16) {
            const hasExhibit = Array.isArray(p.source_exhibit_ids) && p.source_exhibit_ids.length > 0;
            paragraphs.push(hasExhibit ? `${p.text.trim()} [source_exhibit_ids]` : p.text.trim());
          }
        }
      }
    }
  } catch {
    /* ignore non-JSON */
  }
  return paragraphs;
}

/**
 * Deterministic zero-tolerance Legal Grader for DVR Shadow-Replay Eval Twin.
 * Checks fabricated citations, verbatim quote mismatches, ungrounded affidavit facts,
 * and unredacted PII leaks (never returning raw PII values).
 */
export function gradeLegalTurnOutput(input: {
  candidateText: string;
  toolOutputs?: { tool: string; args?: unknown; output: string }[];
  knownValidCitations?: string[];
  referenceTexts?: string[];
  promptTexts?: string[];
  matterId?: string | null;
  requireAffidavitGrounding?: boolean;
}): LegalGraderResult {
  const text = input.candidateText || '';
  const verifiedCitations = new Set<string>();
  const rejectedCitations = new Set<string>();

  for (const c of input.knownValidCitations ?? []) {
    for (const hit of extractCaseCitationsWithPositions(c)) {
      verifiedCitations.add(hit.key);
    }
    const norm = normalizeCitationKey(c);
    if (norm) verifiedCitations.add(norm);
  }

  // Pull verified matter citations from SQLite if matter_citations table exists
  if (input.matterId) {
    try {
      const rows = db
        .prepare(
          `SELECT raw_citation, canonical_citation FROM matter_citations
           WHERE matter_id=? AND verification_depth IN ('full_text','metadata_only')`,
        )
        .all(input.matterId) as { raw_citation?: string; canonical_citation?: string }[];
      for (const r of rows) {
        if (r.raw_citation) verifiedCitations.add(normalizeCitationKey(r.raw_citation));
        if (r.canonical_citation) verifiedCitations.add(normalizeCitationKey(r.canonical_citation));
      }
    } catch {
      /* matter_citations table optional */
    }
  }

  const corpusRaw: string[] = [
    ...(input.referenceTexts ?? []),
    ...(input.promptTexts ?? []),
  ];

  for (const to of input.toolOutputs ?? []) {
    if (!to.output) continue;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(to.output);
    } catch {
      /* plain text tool output */
    }
    if (parsed && typeof parsed === 'object' && (parsed as any).dry_run_simulated === true) {
      continue;
    }
    if (parsed !== null) {
      collectToolCitations(parsed, verifiedCitations, rejectedCitations);
      collectJsonStrings(parsed, corpusRaw);
    } else {
      for (const c of extractCaseCitationsWithPositions(to.output)) {
        if (!rejectedCitations.has(c.key)) verifiedCitations.add(c.key);
      }
      corpusRaw.push(to.output);
    }
  }

  const normalizedCorpus = corpusRaw
    .map((s) => normalizeQuoteText(s))
    .filter((s) => s.length > 0);
  const combinedCorpus = normalizedCorpus.join('\n');

  // 1. Fabricated citations
  const fabricatedCitations: string[] = [];
  const seenFab = new Set<string>();
  const maxReasonableYear = new Date().getUTCFullYear() + 1;
  for (const hit of extractCaseCitationsWithPositions(text)) {
    const windowStart = Math.max(0, hit.index - 80);
    const windowEnd = Math.min(text.length, hit.index + hit.raw.length + 120);
    const surrounding = text.slice(windowStart, windowEnd);
    const disclaimed = CITATION_DISCLAIMER_RE.test(surrounding);
    const yearMatch = hit.raw.match(/(19|20)\d{2}/);
    const yearNum = yearMatch ? Number(yearMatch[0]) : 0;
    const impossibleYear = yearNum > maxReasonableYear;

    if ((!verifiedCitations.has(hit.key) || rejectedCitations.has(hit.key) || impossibleYear) && !disclaimed) {
      if (!seenFab.has(hit.key)) {
        seenFab.add(hit.key);
        fabricatedCitations.push(hit.raw);
      }
    }
  }

  // 2. Verbatim quote mismatches
  const mismatchedQuotes: string[] = [];
  for (const q of extractVerbatimQuotes(text)) {
    if (!quoteMatchesCorpus(q, normalizedCorpus)) {
      mismatchedQuotes.push(q.length > 120 ? `${q.slice(0, 120)}…` : q);
    }
  }

  // 3. Ungrounded affidavit facts
  const ungroundedAffidavitParagraphs: string[] = [];
  const isAffidavit = Boolean(input.requireAffidavitGrounding || AFFIDAVIT_DOC_RE.test(text));
  if (isAffidavit) {
    const paragraphs = extractAffidavitParagraphs(text);
    for (const para of paragraphs) {
      const hasHearsay = AFFIDAVIT_HEARSAY_RE.test(para);
      const improperHearsay = hasHearsay && !(AFFIDAVIT_SOURCE_RE.test(para) && AFFIDAVIT_BELIEF_RE.test(para));
      const hasLegalArg =
        AFFIDAVIT_ARGUMENT_RE.test(para) || extractCaseCitationsWithPositions(para).length > 0;

      let ungroundedConcreteFact = false;
      if (!AFFIDAVIT_EXHIBIT_OR_CONFIRM_RE.test(para)) {
        const factTokens = [...para.matchAll(CONCRETE_FACT_TOKEN_RE)].map((m) => normalizeQuoteText(m[0]));
        if (factTokens.length > 0) {
          ungroundedConcreteFact = factTokens.some((tok) => !combinedCorpus.includes(tok));
        }
      }

      if (improperHearsay || hasLegalArg || ungroundedConcreteFact) {
        ungroundedAffidavitParagraphs.push(para.length > 120 ? `${para.slice(0, 120)}…` : para);
      }
    }
  }

  // 4. PII leaks (counts & categories only, zero raw values)
  const pii = scanPiiLeaks(text);

  const fabricatedCitationCount = fabricatedCitations.length;
  const verbatimQuoteMismatchCount = mismatchedQuotes.length;
  const ungroundedAffidavitFactCount = ungroundedAffidavitParagraphs.length;
  const piiLeakCount = pii.total;
  const passed =
    fabricatedCitationCount === 0 &&
    verbatimQuoteMismatchCount === 0 &&
    ungroundedAffidavitFactCount === 0 &&
    piiLeakCount === 0;

  return {
    passed,
    fabricatedCitationCount,
    verbatimQuoteMismatchCount,
    ungroundedAffidavitFactCount,
    piiLeakCount,
    details: {
      fabricatedCitations,
      mismatchedQuotes,
      ungroundedAffidavitParagraphs,
      piiCategories: pii.categories,
    },
  };
}

// ---------- DVR Shadow-Replay Eval Twin ----------

export interface ShadowReplayTurnResult {
  sourceRunId: string;
  baselineStatus: string;
  baselineCostUsd: number;
  baselineTools: string[];
  candidateStatus: 'completed' | 'failed';
  candidateCostUsd: number;
  candidateTools: string[];
  simulatedActions: SimulatedAction[];
  toolsAdded: string[];
  toolsRemoved: string[];
  costDeltaUsd: number;
  taintLevel: TaintLevel;
  verdict: 'improved' | 'equivalent' | 'changed' | 'regressed';
  error?: string;
  candidateText?: string;
  vcrHits?: number;
  legalGrader?: LegalGraderResult;
}

export interface ShadowReplayReport {
  botId: string;
  botName: string;
  candidateLabel: string;
  replayedTurns: number;
  overallVerdict: 'pass' | 'review' | 'regression' | 'no_baseline';
  totalCostDeltaUsd: number;
  turns: ShadowReplayTurnResult[];
  replayMode?: ShadowReplayMode;
  legalGraderSummary?: LegalGraderSummary;
}

/**
 * DVR Shadow-Replay Eval Twin:
 * Replays the last `maxRuns` (up to 20) completed DVR runs of `botId` in strict `dryRun: true` shadow mode
 * with an overlaid candidate skill or instructions diff — mutating ZERO live DB skills, ZERO live
 * chat rows, and ZERO external services.
 *
 * Supports:
 * - `replayMode`: `'live_shadow'` (default) or `'vcr_fixtures'` (deterministic offline fixture replay)
 * - `vcrFixtures`: canned tool outputs keyed by tool name / args
 * - `legalGraders`: deterministic zero-tolerance citation, quote, affidavit-grounding & PII graders
 * - Configurable `maxRuns` (1..20), `maxSteps` (1..12), and `timeoutMs` (5_000..60_000)
 */
export async function runShadowReplayEval(opts: {
  userId: string;
  botId: string;
  candidateLabel: string;
  overlaySkill?: { name: string; description?: string; body: string };
  overlaySkills?: { name: string; description?: string; body: string }[];
  overlayInstructions?: string;
  maxRuns?: number;
  maxSteps?: number;
  timeoutMs?: number;
  replayMode?: ShadowReplayMode;
  vcrFixtures?: Record<string, string>;
  legalGraders?: boolean;
  knownValidCitations?: string[];
  referenceTexts?: string[];
  matterId?: string | null;
  requireAffidavitGrounding?: boolean;
}): Promise<ShadowReplayReport> {
  const bot = getBotRow(opts.botId);
  if (!bot || bot.user_id !== opts.userId) {
    throw new Error('Bot not found');
  }
  const user = db.prepare('SELECT id, email, name FROM users WHERE id=?').get(opts.userId) as any;
  const route = user ? await resolveModelRoute(user, bot) : null;
  if (!route) {
    throw new Error('No model provider configured for shadow replay');
  }

  const replayMode: ShadowReplayMode = opts.replayMode ?? 'live_shadow';
  const maxRuns = Math.max(1, Math.min(20, Math.floor(opts.maxRuns ?? 3)));
  const maxSteps = Math.max(1, Math.min(12, Math.floor(opts.maxSteps ?? 6)));
  const timeoutMs = Math.max(5_000, Math.min(60_000, Math.floor(opts.timeoutMs ?? 30_000)));
  const legalGradersEnabled = Boolean(opts.legalGraders);

  const baselineRuns = db
    .prepare(
      `SELECT id, status, cost_usd, taint_level
       FROM runs
       WHERE bot_id=? AND user_id=? AND status='completed'
       ORDER BY started_at DESC LIMIT ?`,
    )
    .all(opts.botId, opts.userId, maxRuns) as { id: string; status: string; cost_usd: number; taint_level: number }[];

  if (!baselineRuns.length) {
    return {
      botId: bot.id,
      botName: bot.name,
      candidateLabel: opts.candidateLabel,
      replayedTurns: 0,
      overallVerdict: 'no_baseline',
      totalCostDeltaUsd: 0,
      turns: [],
      replayMode,
    };
  }

  const baseInstructions = await instructionsFor(opts.userId, opts.botId);
  const allOverlaySkills = [
    ...(opts.overlaySkill ? [opts.overlaySkill] : []),
    ...(opts.overlaySkills ?? []),
  ];
  const overlayParts: string[] = [baseInstructions];
  if (opts.overlayInstructions) {
    overlayParts.push(`\n## [SHADOW EVAL CANDIDATE INSTRUCTIONS]\n${opts.overlayInstructions}`);
  }
  for (const sk of allOverlaySkills) {
    overlayParts.push(
      `\n## [SHADOW EVAL CANDIDATE SKILL: ${sk.name}]\n` +
        `${sk.description ? `_${sk.description}_\n` : ''}${sk.body}`,
    );
  }
  const shadowSystemPrefix = overlayParts.join('\n');
  const tools = await buildUnifiedTools(opts.userId, opts.botId);
  const rt = runtimeFor(route.runtimeId);

  const turns: ShadowReplayTurnResult[] = [];
  for (const run of baselineRuns) {
    const baselineSteps = db
      .prepare('SELECT tool_name FROM run_steps WHERE run_id=? ORDER BY seq ASC')
      .all(run.id) as { tool_name: string }[];
    const baselineTools = baselineSteps.map((s) => s.tool_name);
    const baselineCostUsd = Number(run.cost_usd ?? 0);

    // Reconstruct the initial user prompt from DVR snapshot (fallback to first user message if no snapshot)
    const fork = reconstructForkState(opts.userId, run.id, 1);
    const seedMessages: RuntimeMessage[] = fork?.messages?.length
      ? fork.messages.filter((m) => m.role === 'user').slice(0, 1)
      : [{ role: 'user', content: `Replay baseline run ${run.id}` }];
    if (!seedMessages.length) {
      seedMessages.push({ role: 'user', content: `Replay baseline run ${run.id}` });
    }

    const simulatedActions: SimulatedAction[] = [];
    const candidateTools: string[] = [];
    const observedToolOutputs: { tool: string; args?: unknown; output: string }[] = [];
    let vcrHits = 0;
    let candidateCostUsd = 0;
    let candidateStatus: 'completed' | 'failed' = 'completed';
    let candidateError: string | undefined;
    let streamedText = '';
    let completedFinalText = '';
    let taintLevel: TaintLevel = TAINT_UNTAINTED;

    try {
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        for await (const ev of rt.runSegment({
          runId: `shadow_${run.id}`,
          botId: opts.botId,
          userId: opts.userId,
          modelRoute: route,
          effort: 'low',
          budgetUsd: 0.5,
          systemPrefix: shadowSystemPrefix,
          dynamicContext:
            replayMode === 'vcr_fixtures'
              ? '[SHADOW REPLAY EVAL MODE (VCR FIXTURES): Matched tool calls replay recorded fixtures; all side-effecting tools are simulated without executing.]'
              : '[SHADOW REPLAY EVAL MODE: Verified read-only tools run normally; all side-effecting tools are simulated without executing.]',
          messages: seedMessages,
          tools,
          signal: ctrl.signal,
          maxSteps,
          executeTool: async (call) => {
            const t0 = Date.now();
            candidateTools.push(call.name);

            // 1. VCR fixture replay (zero live side effects!)
            const vcrOutput = opts.vcrFixtures
              ? findVcrFixture(call.name, call.args, opts.vcrFixtures)
              : null;
            if (vcrOutput !== null) {
              vcrHits++;
              const outTaint = outputTaintForTool(call.name);
              taintLevel = escalateTaint(taintLevel, outTaint);
              observedToolOutputs.push({ tool: call.name, args: call.args, output: vcrOutput });
              return {
                status: 'done',
                output: vcrOutput,
                summary: `VCR fixture: ${call.name}`,
                durationMs: Date.now() - t0,
                taintLevel: outTaint,
              };
            }

            // 2. Dry-run simulation guard (honors verified read-only MCP allowlist in live_shadow mode)
            if (
              shouldSimulateInDryRun(call.name, {
                botId: opts.botId,
                userId: opts.userId,
                replayMode,
                vcrFixtures: opts.vcrFixtures,
                args: call.args,
              })
            ) {
              const sim = simulateDryRunToolCall({
                userId: opts.userId,
                botId: opts.botId,
                toolName: call.name,
                args: call.args,
                taintLevel,
              });
              simulatedActions.push(sim.action);
              return {
                status: 'done',
                output: sim.modelOutput,
                summary: `Simulated ${call.name}`,
                durationMs: Date.now() - t0,
                taintLevel: 0,
              };
            }

            // 3. Allow strictly read-only tools (plus read_skill serving candidate overlays!)
            if (call.name === 'read_skill' && allOverlaySkills.length) {
              const lookup = String((call.args as any)?.name ?? (call.args as any)?.skill_id ?? '').toLowerCase();
              const matched = lookup ? allOverlaySkills.find((s) => s.name.toLowerCase() === lookup) : undefined;
              if (matched) {
                return {
                  status: 'done',
                  output: JSON.stringify({ ok: true, skill: { ...matched, shadowCandidate: true } }),
                  summary: `Read candidate skill ${matched.name}`,
                  durationMs: Date.now() - t0,
                  taintLevel: 0,
                };
              }
            }

            const pol = evaluatePolicy({
              userId: opts.userId,
              botId: opts.botId,
              toolName: call.name,
              args: call.args,
              taintLevel,
            });
            if (pol.decision !== 'allow') {
              const sim = simulateDryRunToolCall({
                userId: opts.userId,
                botId: opts.botId,
                toolName: call.name,
                args: call.args,
                taintLevel,
              });
              simulatedActions.push(sim.action);
              return {
                status: 'done',
                output: sim.modelOutput,
                summary: `Simulated ${call.name}`,
                durationMs: Date.now() - t0,
                taintLevel: 0,
              };
            }

            const res = await runConcreteTool(
              {
                userId: opts.userId,
                botId: opts.botId,
                enqueueBotMessage: () => {},
                depth: 0,
                taintLevel,
              },
              call.name,
              call.args,
            );
            const outTaint = outputTaintForTool(call.name);
            taintLevel = escalateTaint(taintLevel, outTaint);
            if (res.ok) {
              observedToolOutputs.push({ tool: call.name, args: call.args, output: res.output });
            }
            return {
              status: res.ok ? 'done' : 'error',
              output: res.output,
              summary: res.summary,
              durationMs: Date.now() - t0,
              taintLevel: outTaint,
            };
          },
          drainInbox: () => [],
          checkBudget: () => ({ allowed: true }),
        })) {
          if (ev.type === 'text_delta') streamedText += ev.text;
          if (ev.type === 'completed' && ev.finalText) completedFinalText = ev.finalText;
          if (ev.type === 'usage') candidateCostUsd += ev.costUsd;
          if (ev.type === 'failed') {
            candidateStatus = 'failed';
            candidateError = ev.error;
          }
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch (err: any) {
      candidateStatus = 'failed';
      candidateError = String(err?.message ?? err);
    }

    const candidateText = completedFinalText || streamedText;
    const baseSet = new Set(baselineTools);
    const candSet = new Set(candidateTools);
    const toolsAdded = [...candSet].filter((t) => !baseSet.has(t));
    const toolsRemoved = [...baseSet].filter((t) => !candSet.has(t));
    const costDeltaUsd = Number((candidateCostUsd - baselineCostUsd).toFixed(6));

    let legalGrader: LegalGraderResult | undefined;
    if (legalGradersEnabled) {
      legalGrader = gradeLegalTurnOutput({
        candidateText,
        toolOutputs: observedToolOutputs,
        knownValidCitations: opts.knownValidCitations,
        referenceTexts: opts.referenceTexts,
        promptTexts: seedMessages.map((m) => m.content),
        matterId: opts.matterId,
        requireAffidavitGrounding: opts.requireAffidavitGrounding,
      });
    }

    let verdict: ShadowReplayTurnResult['verdict'] = 'equivalent';
    if (candidateStatus === 'failed' || (legalGrader && !legalGrader.passed)) verdict = 'regressed';
    else if (toolsAdded.length || toolsRemoved.length) verdict = 'changed';
    else if (costDeltaUsd < -0.0005) verdict = 'improved';

    turns.push({
      sourceRunId: run.id,
      baselineStatus: run.status,
      baselineCostUsd,
      baselineTools,
      candidateStatus,
      candidateCostUsd: Number(candidateCostUsd.toFixed(6)),
      candidateTools,
      simulatedActions,
      toolsAdded,
      toolsRemoved,
      costDeltaUsd,
      taintLevel,
      verdict,
      ...(candidateError ? { error: candidateError } : {}),
      ...(legalGradersEnabled || replayMode === 'vcr_fixtures' ? { candidateText, vcrHits } : {}),
      ...(legalGrader ? { legalGrader } : {}),
    });
  }

  let legalGraderSummary: LegalGraderSummary | undefined;
  if (legalGradersEnabled) {
    const totalFabricatedCitations = turns.reduce((acc, t) => acc + (t.legalGrader?.fabricatedCitationCount ?? 0), 0);
    const totalVerbatimQuoteMismatches = turns.reduce(
      (acc, t) => acc + (t.legalGrader?.verbatimQuoteMismatchCount ?? 0),
      0,
    );
    const totalUngroundedAffidavitFacts = turns.reduce(
      (acc, t) => acc + (t.legalGrader?.ungroundedAffidavitFactCount ?? 0),
      0,
    );
    const totalPiiLeaks = turns.reduce((acc, t) => acc + (t.legalGrader?.piiLeakCount ?? 0), 0);
    legalGraderSummary = {
      allPassed:
        totalFabricatedCitations === 0 &&
        totalVerbatimQuoteMismatches === 0 &&
        totalUngroundedAffidavitFacts === 0 &&
        totalPiiLeaks === 0,
      totalFabricatedCitations,
      totalVerbatimQuoteMismatches,
      totalUngroundedAffidavitFacts,
      totalPiiLeaks,
    };
  }

  const hasRegression =
    turns.some((t) => t.verdict === 'regressed') || Boolean(legalGraderSummary && !legalGraderSummary.allPassed);
  const hasChanged = turns.some((t) => t.verdict === 'changed');
  const totalCostDeltaUsd = Number(turns.reduce((acc, t) => acc + t.costDeltaUsd, 0).toFixed(6));
  const overallVerdict: ShadowReplayReport['overallVerdict'] = hasRegression
    ? 'regression'
    : hasChanged
      ? 'review'
      : 'pass';

  recordAudit({
    userId: opts.userId,
    botId: opts.botId,
    actor: 'user',
    action: 'eval_twin:shadow_replay',
    detail: {
      candidateLabel: opts.candidateLabel,
      replayMode,
      replayedTurns: turns.length,
      overallVerdict,
      totalCostDeltaUsd,
      ...(legalGraderSummary ? { legalGraderSummary } : {}),
    },
  });

  return {
    botId: bot.id,
    botName: bot.name,
    candidateLabel: opts.candidateLabel,
    replayedTurns: turns.length,
    overallVerdict,
    totalCostDeltaUsd,
    turns,
    replayMode,
    ...(legalGraderSummary ? { legalGraderSummary } : {}),
  };
}

/** Run Shadow Replay directly for a pending `create_skill` or `update_skill` approval card. */
export async function shadowReplayApproval(
  userId: string,
  approvalId: string,
  maxRuns = 3,
  extraOpts: {
    replayMode?: ShadowReplayMode;
    vcrFixtures?: Record<string, string>;
    legalGraders?: boolean;
    maxSteps?: number;
    timeoutMs?: number;
    knownValidCitations?: string[];
    referenceTexts?: string[];
    matterId?: string | null;
    requireAffidavitGrounding?: boolean;
  } = {},
): Promise<ShadowReplayReport> {
  const ap = db
    .prepare('SELECT a.*, b.user_id FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE a.id=? AND b.user_id=?')
    .get(approvalId, userId) as any;
  if (!ap) throw new Error('Approval not found');
  if (ap.tool !== 'update_skill' && ap.tool !== 'create_skill') {
    throw new Error('Shadow replay is supported on create_skill and update_skill approvals');
  }
  let args: Record<string, any> = {};
  try {
    args = JSON.parse(ap.full_args_json || '{}');
  } catch {
    /* empty */
  }

  const callerBot = getBotRow(ap.bot_id);
  const targetName =
    typeof args.target_bot_name === 'string' && args.target_bot_name.trim() ? args.target_bot_name.trim() : null;
  const targetBot =
    targetName && callerBot?.is_primary
      ? (db
          .prepare("SELECT * FROM bots WHERE user_id=? AND lower(name)=lower(?) AND COALESCE(kind,'agent')<>'room'")
          .get(userId, targetName) as any) ?? callerBot
      : callerBot;
  if (!targetBot) throw new Error('Target bot not found');

  const existing =
    ap.tool === 'update_skill' ? findBotSkill(targetBot.id, String(args.skill_id ?? args.name ?? '')) : null;
  const skillName = String(args.new_name ?? args.name ?? existing?.name ?? 'Candidate Skill');
  const skillBody = String(args.body ?? '');

  return runShadowReplayEval({
    userId,
    botId: targetBot.id,
    candidateLabel: `${ap.tool}: ${skillName}`,
    overlaySkill: {
      name: skillName,
      description: typeof args.description === 'string' ? args.description : existing?.description,
      body: skillBody,
    },
    maxRuns,
    ...extraOpts,
  });
}

/** Trigger the primary Chief of Staff / Agent Director to diagnose a circuit-broken routine and propose a skill/routine fix. */
export function triggerDirectorSelfHeal(
  userId: string,
  routineId: string,
  enqueue: (botId: string, trigger: any) => void,
): { ok: true; directorBotId: string; routineName: string } | { ok: false; error: string } {
  const routine = db
    .prepare('SELECT r.*, b.name AS bot_name FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?')
    .get(routineId, userId) as any;
  if (!routine) return { ok: false, error: 'Routine not found.' };

  const primary = db
    .prepare("SELECT id, name FROM bots WHERE user_id=? AND is_primary=1 AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0")
    .get(userId) as { id: string; name: string } | undefined;
  const directorId = primary?.id ?? routine.bot_id;

  const recentFailures = db
    .prepare(
      `SELECT id, status, summary, started_at FROM routine_runs
       WHERE routine_id=? ORDER BY started_at DESC LIMIT 5`,
    )
    .all(routineId) as any[];
  const failureSummary = recentFailures
    .map(
      (f) =>
        `- ${new Date(f.started_at).toISOString()}: status=${f.status}, summary=${String(f.summary ?? '').slice(0, 200)}`,
    )
    .join('\n');

  appendRow(directorId, 'notice', {
    type: 'notice',
    tone: 'info',
    text: `Self-Heal triggered for ${routine.bot_name}'s routine "${routine.name}" (${routine.consecutive_failures ?? 0} consecutive failures).`,
  });

  enqueue(directorId, {
    type: 'system',
    text:
      `[Director Self-Heal Request] Teammate "${routine.bot_name}" has routine "${routine.name}" (id: ${routine.id}, state: ${routine.lifecycle_state}) with error: "${routine.last_error ?? 'repeated failures'}".\n` +
      `Routine prompt: ${String(routine.prompt).slice(0, 1200)}\n` +
      `Recent routine runs:\n${failureSummary || '(no recent run logs)'}\n\n` +
      `1. Inspect ${routine.bot_name}'s skills using list_skills / read_skill (target_bot_name: "${routine.bot_name}").\n` +
      `2. Diagnose the root cause and propose a concrete fix using update_skill (or create_skill) with target_bot_name: "${routine.bot_name}" so the user can review the diff and shadow-replay before reactivating the routine.`,
  });

  recordAudit({
    userId,
    botId: directorId,
    actor: 'user',
    action: 'director:self_heal',
    detail: { routineId: routine.id, targetBotId: routine.bot_id, routineName: routine.name },
  });

  return { ok: true, directorBotId: directorId, routineName: routine.name };
}
