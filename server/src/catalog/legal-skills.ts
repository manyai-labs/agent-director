import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMarkdownWithFrontmatter } from './markdown.js';

/**
 * Loader for Legal Workbench `catalog/legal/skills/<slug>/SKILL.md` skill packs.
 *
 * Works identically whether executed from `server/src/catalog/` (tsx / dev)
 * or compiled `server/dist/catalog/` (production / tests), and gracefully skips
 * declared slugs whose directories do not exist yet so future jurisdiction
 * rulepack skills automatically attach once added.
 */

export type LegalSkillModeScope = 'lawyer' | 'srl' | 'both';

export interface LegalSkillPack {
  slug: string;
  name: string;
  description: string;
  jurisdiction: string | null;
  mode_scope: LegalSkillModeScope;
  version: string | null;
  tags: string[];
  body: string;
}

export const DEFAULT_LEGAL_BOT_SKILL_PACKS: Readonly<Record<string, readonly string[]>> = {
  'legal-director': [
    'legal-case-coach',
    'legal-intake-kyc-conflicts',
    'legal-disclosure-folder-intake',
    'legal-evidence-ocr-redaction-bates',
    'legal-contradictions-cross-exam',
    'legal-costs-trust-calculators',
    'legal-srl-hearing-settlement-prep',
    'adversarial-legal-council',
    'ca-on-civil-motion-factum',
    'ca-on-family-motion',
    'ca-fc-motion-memo',
    'ca-bc-sc-application',
    'ca-ab-kb-application',
    'ca-qc-motion',
    'ca-criminal-charter-motion',
    'ca-on-small-claims',
    'ca-on-tribunals-ltb-hrto',
    'us-fed-motion-brief',
  ],
  'legal-intake-coordinator': [
    'legal-intake-kyc-conflicts',
    'legal-disclosure-folder-intake',
    'legal-srl-hearing-settlement-prep',
  ],
  'canlii-researcher': [
    'canlii-research-noting-up',
  ],
  'motion-affidavit-drafter': [
    'affidavit-integrity-commissioning',
    'legal-contradictions-cross-exam',
    'legal-costs-trust-calculators',
    'ca-on-civil-motion-factum',
    'ca-on-family-motion',
    'ca-fc-motion-memo',
    'ca-bc-sc-application',
    'ca-ab-kb-application',
    'ca-qc-motion',
    'ca-criminal-charter-motion',
    'ca-on-small-claims',
    'ca-on-tribunals-ltb-hrto',
    'us-fed-motion-brief',
  ],
  'filing-compliance-auditor': [
    'affidavit-integrity-commissioning',
    'canlii-research-noting-up',
    'legal-evidence-ocr-redaction-bates',
    'ca-on-civil-motion-factum',
    'ca-on-family-motion',
    'ca-fc-motion-memo',
    'ca-bc-sc-application',
    'ca-ab-kb-application',
    'ca-qc-motion',
    'ca-criminal-charter-motion',
    'ca-on-small-claims',
    'ca-on-tribunals-ltb-hrto',
    'us-fed-motion-brief',
  ],
  'dockets-deadlines-clerk': [
    'legal-disclosure-folder-intake',
    'legal-evidence-ocr-redaction-bates',
    'legal-costs-trust-calculators',
    'ca-on-civil-motion-factum',
    'ca-on-family-motion',
    'ca-fc-motion-memo',
    'ca-bc-sc-application',
    'ca-ab-kb-application',
    'ca-qc-motion',
    'ca-criminal-charter-motion',
    'ca-on-small-claims',
    'ca-on-tribunals-ltb-hrto',
    'us-fed-motion-brief',
  ],
};

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i;

export function resolveLegalSkillsDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim()) {
    return path.resolve(overrideDir.trim());
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, '../../../catalog/legal/skills'),
    path.resolve(process.cwd(), 'catalog/legal/skills'),
    path.resolve(process.cwd(), '../catalog/legal/skills'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  }
  return candidates[0];
}

function normalizeModeScope(raw: unknown): LegalSkillModeScope {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === 'lawyer' || val === 'srl' || val === 'both') return val;
  return 'both';
}

function normalizeJurisdiction(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed ? trimmed.slice(0, 64) : null;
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

function readSkillPackFromDir(skillsDir: string, slug: string): LegalSkillPack | null {
  const cleanSlug = slug.trim().toLowerCase();
  if (!cleanSlug || !SAFE_SLUG_RE.test(cleanSlug)) return null;

  const rootResolved = path.resolve(skillsDir);
  const skillFile = path.resolve(rootResolved, cleanSlug, 'SKILL.md');
  if (!skillFile.startsWith(`${rootResolved}${path.sep}`)) return null;
  if (!fs.existsSync(skillFile)) return null;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(skillFile);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  const raw = fs.readFileSync(skillFile, 'utf8');
  const { frontmatter: fm, body } = parseMarkdownWithFrontmatter(raw);
  const trimmedBody = body.trim().slice(0, 20_000);
  if (!trimmedBody) return null;

  const name =
    String(fm.name ?? extractFirstHeading(trimmedBody) ?? cleanSlug)
      .trim()
      .slice(0, 80) || cleanSlug;
  const description = String(fm.description ?? extractFirstParagraph(trimmedBody))
    .trim()
    .slice(0, 500);
  const jurisdiction = normalizeJurisdiction(fm.jurisdiction);
  const mode_scope = normalizeModeScope(fm.mode_scope ?? fm.modeScope);
  const version =
    typeof fm.version === 'string' || typeof fm.version === 'number'
      ? String(fm.version).trim().slice(0, 40) || null
      : null;
  const tags = Array.isArray(fm.tags)
    ? fm.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 30)
    : [];

  return {
    slug: cleanSlug,
    name,
    description,
    jurisdiction,
    mode_scope,
    version,
    tags,
    body: trimmedBody,
  };
}

/**
 * Load legal skill packs for the requested directory slugs from `catalog/legal/skills/<slug>/SKILL.md`.
 * Gracefully skips any slug whose directory or `SKILL.md` does not exist yet.
 */
export function loadLegalSkillPacks(slugs: readonly string[], overrideDir?: string): LegalSkillPack[] {
  if (!Array.isArray(slugs) || slugs.length === 0) return [];
  const skillsDir = resolveLegalSkillsDir(overrideDir);
  if (!fs.existsSync(skillsDir)) return [];

  const seen = new Set<string>();
  const packs: LegalSkillPack[] = [];
  for (const rawSlug of slugs) {
    const clean = String(rawSlug ?? '').trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const pack = readSkillPackFromDir(skillsDir, clean);
    if (pack) packs.push(pack);
  }
  return packs;
}

/** List every valid `SKILL.md` pack currently present in `catalog/legal/skills/`. */
export function listAllLegalSkillPacks(overrideDir?: string): LegalSkillPack[] {
  const skillsDir = resolveLegalSkillsDir(overrideDir);
  if (!fs.existsSync(skillsDir)) return [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const slugs = entries
    .filter((d) => d.isDirectory() && SAFE_SLUG_RE.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

  return loadLegalSkillPacks(slugs, skillsDir);
}
