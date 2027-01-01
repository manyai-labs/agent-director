import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

/**
 * Deterministic Jurisdiction Rulepack Loader & Canadian Court Deadline Calculator.
 *
 * Loads YAML rulepacks from `catalog/legal/rulepacks/*.yaml` with strict Zod validation
 * and optional `extends` inheritance so adding a new province, territory, or state
 * requires only a YAML file (zero TypeScript edits).
 */

const SourceRefSchema = z.object({
  citation: z.string().min(1),
  url: z.string().url(),
});

const PracticeDirectionRefSchema = z.object({
  title: z.string().min(1),
  url: z.string().url(),
});

const FormDefSchema = z.object({
  code: z.string().min(1),
  title: z.string().min(1),
  heading_code: z.string().optional(),
  backsheet_code: z.string().optional(),
  required: z.boolean().optional(),
  rule_ref: z.string().min(1),
});

const LengthLimitSchema = z.object({
  max_pages: z.number().int().positive().nullable().default(null),
  max_words: z.number().int().positive().nullable().default(null),
  leave_override: z.boolean().default(true),
  rule_ref: z.string().min(1),
});

const PortalSpecSchema = z.object({
  name: z.string().min(1),
  max_file_mb: z.number().positive(),
  max_bundle_mb: z.number().positive().nullable().default(null),
  max_pages: z.number().int().positive().nullable().default(null),
  auto_route_case_center: z.boolean().optional(),
  require_docx_for_factum: z.boolean().optional(),
  split_level1_bookmarks: z.boolean().optional(),
});

const DeadlineRuleSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  trigger: z.enum(['hearing_date', 'service_date', 'response_service_date']),
  offset_days: z.number().int().nonnegative(),
  direction: z.enum(['before', 'after']),
  day_type: z.enum(['calendar_or_rule_3', 'business', 'calendar']),
  cutoff_time: z.string().regex(/^\d{2}:\d{2}$/).nullable().default(null),
  rule_ref: z.string().min(1),
  conferral_required: z.boolean().default(false),
  notes: z.string().default(''),
});

const SeasonalRecessSchema = z.object({
  start_mmdd: z.string().regex(/^\d{2}-\d{2}$/),
  end_mmdd: z.string().regex(/^\d{2}-\d{2}$/),
  rule_ref: z.string().min(1),
});

export const JurisdictionRulepackSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  extends: z.string().regex(/^[a-z0-9-]+$/).optional(),
  name: z.string().min(1),
  short_name: z.string().min(1),
  country: z.string().min(2).max(4),
  province_or_scope: z.string().min(2).max(16),
  court_name: z.string().min(1),
  court_system: z.string().min(1),
  effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  governing_rules: z.array(SourceRefSchema).min(1),
  practice_directions: z.array(PracticeDirectionRefSchema).default([]),
  forms: z.record(z.string(), FormDefSchema),
  typography: z.object({
    page_size: z.enum(['letter', 'legal', 'a4']).default('letter'),
    width_mm: z.number().positive().default(215.9),
    height_mm: z.number().positive().default(279.4),
    min_font_pt: z.number().positive().default(12),
    default_font: z.string().min(1).default('Times New Roman'),
    allowed_fonts: z.array(z.string().min(1)).min(1),
    forbidden_fonts: z.array(z.string()).default([]),
    line_spacing: z.number().positive().default(2.0),
    block_quote_min_lines: z.number().int().positive().default(4),
    margins_mm: z.object({
      top: z.number().nonnegative(),
      bottom: z.number().nonnegative(),
      left: z.number().nonnegative(),
      right: z.number().nonnegative(),
    }),
    max_lines_per_page: z.number().int().positive().nullable().default(null),
    consecutive_paragraph_numbers: z.boolean().default(true),
    originating_party_bold_caps: z.boolean().default(false),
    affidavit_corner_endorsement: z.boolean().default(false),
    consecutive_exhibit_pagination: z.boolean().default(false),
    rule_ref: z.string().min(1),
  }),
  limits: z.record(z.string(), LengthLimitSchema).default({}),
  pdf_technical: z.object({
    portals: z.record(z.string(), PortalSpecSchema),
    pdf_standard: z.string().default('PDF/A-2b'),
    require_pdfa: z.boolean().default(false),
    require_ocr_searchable: z.boolean().default(true),
    min_scan_dpi: z.number().int().positive().default(300),
    forbid_encryption: z.boolean().default(true),
    forbid_javascript: z.boolean().default(true),
    forbid_xfa: z.boolean().default(true),
    require_embedded_fonts: z.boolean().default(true),
    flatten_form_fields: z.boolean().default(true),
    require_bookmarks: z.array(z.string()).default(['toc', 'sections', 'exhibits']),
    sync_pdf_page_labels: z.boolean().default(true),
    require_docx_for_factum: z.boolean().default(false),
    naming_pattern: z.string().min(1),
    naming_example: z.string().min(1),
  }),
  deadlines: z.object({
    calendar: z.enum([
      'ca-on-court-holidays',
      'ca-fc-court-holidays',
      'ca-bc-court-holidays',
      'ca-ab-court-holidays',
      'ca-qc-court-holidays',
      'us-fed-court-holidays',
    ]),
    exclude_weekends_holidays_under_days: z.number().int().nonnegative().default(7),
    exclude_inclusive: z.boolean().default(false),
    all_business_days: z.boolean().default(false),
    seasonal_recess: SeasonalRecessSchema.nullable().default(null),
    rules: z.array(DeadlineRuleSchema).default([]),
  }),
  redaction: z.object({
    mandatory_before_filing: z.array(z.string()).default([]),
    permanent_text_removal_required: z.boolean().default(true),
    dual_copy_required: z.boolean().default(false),
    rule_ref: z.string().min(1),
    notes: z.string().default(''),
  }),
  citations_and_ai: z.object({
    citation_standard: z.string().default('canadian-neutral-mcgill'),
    require_canlii_hyperlinks: z.boolean().default(true),
    factum_authenticity_cert: z.object({
      required: z.boolean().default(false),
      rule_ref: z.string().min(1),
      covers_quotes: z.boolean().default(true),
      binds_srl: z.boolean().default(true),
      boilerplate: z.string().nullable().default(null),
    }),
    ai_declaration: z.object({
      required: z.boolean().default(false),
      placement: z.enum(['paragraph_1', 'cover', 'end']).nullable().default(null),
      rule_ref: z.string().min(1),
      boilerplate: z.string().nullable().default(null),
    }),
  }),
  affidavit_rules: z.object({
    allow_info_and_belief_on_motions: z.boolean().default(true),
    allow_info_and_belief_on_applications: z.boolean().default(false),
    strict_personal_knowledge: z.boolean().default(false),
    hearsay_rule_ref: z.string().min(1),
    forbid_legal_argument_rule_ref: z.string().min(1),
    prohibit_party_personal_service: z.boolean().default(false),
    service_rule_ref: z.string().min(1),
  }),
  commissioning: z.object({
    draft_watermark: z.string().min(1),
    require_exhibit_cover_stamp: z.boolean().default(true),
    exhibit_endorsement_template: z.string().min(1),
    in_person_jurat_template: z.string().min(1),
    remote_commissioning_reg: z.string().min(1),
    remote_jurat_template: z.string().min(1),
    remote_commissioning_fields: z.array(z.string()).default([]),
  }),
});

export type JurisdictionRulepack = z.infer<typeof JurisdictionRulepackSchema>;

export interface JurisdictionSummary {
  id: string;
  name: string;
  shortName: string;
  country: string;
  provinceOrScope: string;
  courtName: string;
  courtSystem: string;
  effectiveDate: string;
  dualCopyRedaction: boolean;
  requiresAiDeclaration: boolean;
  requiresAuthenticityCert: boolean;
  requiresPdfA: boolean;
  forms: Record<string, { code: string; title: string; ruleRef: string }>;
}

const DEFAULT_RULEPACKS_DIR = path.resolve(
  new URL('../../../catalog/legal/rulepacks', import.meta.url).pathname,
);

const cacheByDir = new Map<string, Map<string, JurisdictionRulepack>>();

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

function deepMerge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(override)) {
    if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      out[key] &&
      typeof out[key] === 'object' &&
      !Array.isArray(out[key])
    ) {
      out[key] = deepMerge(out[key] as Record<string, unknown>, val as Record<string, unknown>);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function loadRawYamlMap(dir: string): Map<string, Record<string, unknown>> {
  const rawMap = new Map<string, Record<string, unknown>>();
  if (!fs.existsSync(dir)) return rawMap;
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
    .sort();
  for (const file of files) {
    const fullPath = path.join(dir, file);
    const text = fs.readFileSync(fullPath, 'utf8');
    const parsed = YAML.parse(text, { schema: 'core', maxAliasCount: 25, prettyErrors: true });
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid rulepack YAML in ${fullPath}: expected mapping`);
    }
    const clean = stripUnsafeKeys(parsed) as Record<string, unknown>;
    const id = typeof clean.id === 'string' && clean.id.trim() ? clean.id.trim() : file.replace(/\.ya?ml$/, '');
    rawMap.set(id, { ...clean, id });
  }
  return rawMap;
}

function resolveDir(dir?: string): Map<string, JurisdictionRulepack> {
  const targetDir = path.resolve(dir ?? DEFAULT_RULEPACKS_DIR);
  const cached = cacheByDir.get(targetDir);
  if (cached) return cached;

  const rawMap = loadRawYamlMap(targetDir);
  const resolved = new Map<string, JurisdictionRulepack>();

  const resolveOne = (id: string, trail: Set<string>): JurisdictionRulepack => {
    const existing = resolved.get(id);
    if (existing) return existing;
    if (trail.has(id)) {
      throw new Error(`Circular rulepack inheritance detected at "${id}"`);
    }
    const raw = rawMap.get(id);
    if (!raw) {
      throw new Error(`Unknown parent rulepack "${id}" referenced via extends`);
    }
    trail.add(id);
    let merged = raw;
    if (typeof raw.extends === 'string' && raw.extends.trim()) {
      const parentId = raw.extends.trim();
      const parentRaw = resolveRaw(parentId, trail);
      merged = deepMerge(parentRaw, raw);
    }
    const parsed = JurisdictionRulepackSchema.parse(merged);
    resolved.set(id, parsed);
    return parsed;
  };

  const resolveRaw = (id: string, trail: Set<string>): Record<string, unknown> => {
    if (trail.has(id)) throw new Error(`Circular rulepack inheritance detected at "${id}"`);
    const raw = rawMap.get(id);
    if (!raw) throw new Error(`Unknown parent rulepack "${id}" referenced via extends`);
    trail.add(id);
    if (typeof raw.extends === 'string' && raw.extends.trim()) {
      return deepMerge(resolveRaw(raw.extends.trim(), trail), raw);
    }
    return raw;
  };

  for (const id of rawMap.keys()) {
    resolveOne(id, new Set());
  }

  cacheByDir.set(targetDir, resolved);
  return resolved;
}

export function clearRulepackCache(): void {
  cacheByDir.clear();
}

export function listJurisdictionRulepacks(dir?: string): JurisdictionRulepack[] {
  return [...resolveDir(dir).values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function getJurisdictionRulepack(id: string, dir?: string): JurisdictionRulepack | null {
  const normalized = id.trim().toLowerCase();
  return resolveDir(dir).get(normalized) ?? null;
}

export function listJurisdictionSummaries(dir?: string): JurisdictionSummary[] {
  return listJurisdictionRulepacks(dir).map((rp) => ({
    id: rp.id,
    name: rp.name,
    shortName: rp.short_name,
    country: rp.country,
    provinceOrScope: rp.province_or_scope,
    courtName: rp.court_name,
    courtSystem: rp.court_system,
    effectiveDate: rp.effective_date,
    dualCopyRedaction: rp.redaction.dual_copy_required,
    requiresAiDeclaration: rp.citations_and_ai.ai_declaration.required,
    requiresAuthenticityCert: rp.citations_and_ai.factum_authenticity_cert.required,
    requiresPdfA: rp.pdf_technical.require_pdfa,
    forms: Object.fromEntries(
      Object.entries(rp.forms).map(([k, f]) => [
        k,
        { code: f.code, title: f.title, ruleRef: f.rule_ref },
      ]),
    ),
  }));
}

// ---------- Deterministic Canadian Court Holiday & Business-Day Engine ----------

export type CourtHolidayCalendarId = JurisdictionRulepack['deadlines']['calendar'];

export interface CourtHoliday {
  date: string; // YYYY-MM-DD
  name: string;
}

function parseIsoDate(iso: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) throw new Error(`Invalid ISO date "${iso}" (expected YYYY-MM-DD)`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${iso}"`);
  }
  return d;
}

function formatIsoDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addDaysUtc(d: Date, delta: number): Date {
  return new Date(d.getTime() + delta * 86_400_000);
}

/** Meeus/Jones/Butcher Gregorian Easter Sunday algorithm (UTC). */
function easterSundayUtc(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31); // 3=March, 4=April
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

/** Nth occurrence (1-indexed) of weekday (0=Sun..6=Sat) in month (1-indexed). */
function nthWeekdayOfMonthUtc(year: number, month: number, weekday: number, n: number): Date {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const offset = (weekday - first.getUTCDay() + 7) % 7;
  return new Date(Date.UTC(year, month - 1, 1 + offset + (n - 1) * 7));
}

/** Victoria Day: Monday immediately preceding May 25. */
function victoriaDayUtc(year: number): Date {
  const may24 = new Date(Date.UTC(year, 4, 24));
  const diff = (may24.getUTCDay() - 1 + 7) % 7;
  return addDaysUtc(may24, -diff);
}

/** Add a fixed-date holiday plus Monday observed substitute when it falls on Sat/Sun. */
function addFixedHoliday(
  out: Map<string, string>,
  year: number,
  month: number,
  day: number,
  name: string,
  observeWeekend = true,
): void {
  const actual = new Date(Date.UTC(year, month - 1, day));
  out.set(formatIsoDate(actual), name);
  if (!observeWeekend) return;
  const dow = actual.getUTCDay();
  if (dow === 6) {
    // Saturday -> Monday observed
    const obs = addDaysUtc(actual, 2);
    const key = formatIsoDate(obs);
    if (!out.has(key)) out.set(key, `${name} (Observed)`);
  } else if (dow === 0) {
    // Sunday -> Monday observed (or Tuesday if Monday already occupied, e.g., Dec 25 Sun + Dec 26 Mon)
    let obs = addDaysUtc(actual, 1);
    while (out.has(formatIsoDate(obs))) obs = addDaysUtc(obs, 1);
    out.set(formatIsoDate(obs), `${name} (Observed)`);
  }
}

function lastWeekdayOfMonthUtc(year: number, month: number, weekday: number): Date {
  const last = new Date(Date.UTC(year, month, 0));
  const back = (last.getUTCDay() - weekday + 7) % 7;
  return addDaysUtc(last, -back);
}

/** Add a US Federal FRCP Rule 6(a)(6) fixed holiday (Sat -> Fri observed, Sun -> Mon observed). */
function addUsFederalHoliday(out: Map<string, string>, year: number, month: number, day: number, name: string): void {
  const actual = new Date(Date.UTC(year, month - 1, day));
  out.set(formatIsoDate(actual), name);
  const dow = actual.getUTCDay();
  if (dow === 6) {
    out.set(formatIsoDate(addDaysUtc(actual, -1)), `${name} (Observed)`);
  } else if (dow === 0) {
    out.set(formatIsoDate(addDaysUtc(actual, 1)), `${name} (Observed)`);
  }
}

export function jurisdictionTimezone(jurisdictionId: string): string {
  const id = (jurisdictionId || '').trim().toLowerCase();
  if (id.startsWith('ca-bc')) return 'America/Vancouver';
  if (id.startsWith('ca-ab')) return 'America/Edmonton';
  if (id.startsWith('ca-qc')) return 'America/Montreal';
  if (id.startsWith('us-fed')) return 'America/New_York';
  return 'America/Toronto';
}

/**
 * Convert a court-local ISO datetime string (`YYYY-MM-DDTHH:MM:00`) in the jurisdiction's IANA timezone
 * into an accurate UTC epoch millisecond timestamp (DST-aware, zero external dependencies).
 */
export function localCourtIsoToUtcMs(dueAtIso: string, jurisdictionId: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec((dueAtIso || '').trim());
  if (!m) return Date.parse(dueAtIso);
  const [, yStr, moStr, dStr, hStr, miStr, sStr] = m;
  const tz = jurisdictionTimezone(jurisdictionId);
  const naiveUtc = Date.UTC(Number(yStr), Number(moStr) - 1, Number(dStr), Number(hStr), Number(miStr), Number(sStr ?? '0'));
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(naiveUtc)).map((p) => [p.type, p.value]));
    const hh = parts.hour === '24' ? 0 : Number(parts.hour);
    const renderedAsUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      hh,
      Number(parts.minute),
      Number(parts.second),
    );
    const offsetMs = renderedAsUtc - naiveUtc;
    return naiveUtc - offsetMs;
  } catch {
    return naiveUtc;
  }
}

const holidayYearCache = new Map<string, Map<string, string>>();

/**
 * Compute statutory & court-rule holidays for a given year and court calendar.
 * Covers ON R. 1.03(1), FC R. 2, BC R. 1-1(1), AB R. 13.4, QC C.C.P. art. 82, and US FRCP Rule 6(a)(6).
 */
export function getCanadianCourtHolidays(
  year: number,
  calendar: CourtHolidayCalendarId,
): CourtHoliday[] {
  const cacheKey = `${calendar}:${year}`;
  let map = holidayYearCache.get(cacheKey);
  if (!map) {
    map = new Map<string, string>();

    if (calendar === 'us-fed-court-holidays') {
      addUsFederalHoliday(map, year, 1, 1, "New Year's Day");
      map.set(formatIsoDate(nthWeekdayOfMonthUtc(year, 1, 1, 3)), 'Birthday of Martin Luther King, Jr.');
      map.set(formatIsoDate(nthWeekdayOfMonthUtc(year, 2, 1, 3)), "Washington's Birthday");
      map.set(formatIsoDate(lastWeekdayOfMonthUtc(year, 5, 1)), 'Memorial Day');
      addUsFederalHoliday(map, year, 6, 19, 'Juneteenth National Independence Day');
      addUsFederalHoliday(map, year, 7, 4, 'Independence Day');
      map.set(formatIsoDate(nthWeekdayOfMonthUtc(year, 9, 1, 1)), 'Labor Day');
      map.set(formatIsoDate(nthWeekdayOfMonthUtc(year, 10, 1, 2)), 'Columbus Day');
      addUsFederalHoliday(map, year, 11, 11, 'Veterans Day');
      map.set(formatIsoDate(nthWeekdayOfMonthUtc(year, 11, 4, 4)), 'Thanksgiving Day');
      addUsFederalHoliday(map, year, 12, 25, 'Christmas Day');
    } else if (calendar === 'ca-qc-court-holidays') {
      const easter = easterSundayUtc(year);
      addFixedHoliday(map, year, 1, 1, "Jour de l'An (New Year's Day)");
      map.set(`${year}-01-02`, 'Lendemain du Jour de l’An (C.C.P. art. 82)');
      map.set(formatIsoDate(addDaysUtc(easter, -2)), 'Vendredi saint (Good Friday)');
      map.set(formatIsoDate(addDaysUtc(easter, 1)), 'Lundi de Pâques (Easter Monday)');
      map.set(formatIsoDate(victoriaDayUtc(year)), 'Journée nationale des patriotes');
      addFixedHoliday(map, year, 6, 24, 'Fête nationale du Québec (Saint-Jean-Baptiste)');
      addFixedHoliday(map, year, 7, 1, 'Fête du Canada (Canada Day)');
      map.set(formatIsoDate(nthWeekdayOfMonthUtc(year, 9, 1, 1)), 'Fête du Travail (Labour Day)');
      map.set(formatIsoDate(nthWeekdayOfMonthUtc(year, 10, 1, 2)), 'Action de grâce (Thanksgiving)');
      map.set(`${year}-12-24`, 'Veille de Noël (C.C.P. art. 82)');
      map.set(`${year}-12-25`, 'Noël (Christmas Day)');
      map.set(`${year}-12-26`, 'Lendemain de Noël (C.C.P. art. 82)');
      map.set(`${year}-12-31`, 'Veille du Jour de l’An (C.C.P. art. 82)');
    } else {
      const easter = easterSundayUtc(year);

      addFixedHoliday(map, year, 1, 1, "New Year's Day");

      if (calendar !== 'ca-fc-court-holidays') {
        map.set(formatIsoDate(nthWeekdayOfMonthUtc(year, 2, 1, 3)), 'Family Day');
      }

      map.set(formatIsoDate(addDaysUtc(easter, -2)), 'Good Friday');
      map.set(formatIsoDate(addDaysUtc(easter, 1)), 'Easter Monday');
      map.set(formatIsoDate(victoriaDayUtc(year)), 'Victoria Day');
      addFixedHoliday(map, year, 7, 1, 'Canada Day');

      const augLabel =
        calendar === 'ca-bc-court-holidays'
          ? 'British Columbia Day'
          : calendar === 'ca-ab-court-holidays'
            ? 'Heritage Day'
            : 'Civic Holiday';
      map.set(formatIsoDate(nthWeekdayOfMonthUtc(year, 8, 1, 1)), augLabel);
      map.set(formatIsoDate(nthWeekdayOfMonthUtc(year, 9, 1, 1)), 'Labour Day');
      addFixedHoliday(map, year, 9, 30, 'National Day for Truth and Reconciliation');
      map.set(formatIsoDate(nthWeekdayOfMonthUtc(year, 10, 1, 2)), 'Thanksgiving Day');
      addFixedHoliday(map, year, 11, 11, 'Remembrance Day');

      const dec25 = new Date(Date.UTC(year, 11, 25));
      const dec26 = new Date(Date.UTC(year, 11, 26));
      map.set(formatIsoDate(dec25), 'Christmas Day');
      map.set(formatIsoDate(dec26), 'Boxing Day');
      const dow25 = dec25.getUTCDay();
      if (dow25 === 5) {
        map.set(`${year}-12-28`, 'Boxing Day (Observed)');
      } else if (dow25 === 6) {
        map.set(`${year}-12-27`, 'Christmas Day (Observed)');
        map.set(`${year}-12-28`, 'Boxing Day (Observed)');
      } else if (dow25 === 0) {
        map.set(`${year}-12-27`, 'Christmas Day (Observed)');
      }
    }

    holidayYearCache.set(cacheKey, map);
  }

  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, name]) => ({ date, name }));
}

export function getCourtHolidayName(
  isoDate: string,
  calendar: CourtHolidayCalendarId,
): string | null {
  const d = parseIsoDate(isoDate);
  const year = d.getUTCFullYear();
  getCanadianCourtHolidays(year, calendar);
  const map = holidayYearCache.get(`${calendar}:${year}`);
  return map?.get(formatIsoDate(d)) ?? null;
}

export function isCourtHoliday(isoDate: string, calendar: CourtHolidayCalendarId): boolean {
  return getCourtHolidayName(isoDate, calendar) !== null;
}

export function isWeekend(isoDate: string): boolean {
  const dow = parseIsoDate(isoDate).getUTCDay();
  return dow === 0 || dow === 6;
}

export function isInSeasonalRecess(
  isoDate: string,
  recess: JurisdictionRulepack['deadlines']['seasonal_recess'],
): boolean {
  if (!recess) return false;
  const mmdd = isoDate.slice(5, 10);
  if (recess.start_mmdd <= recess.end_mmdd) {
    return mmdd >= recess.start_mmdd && mmdd <= recess.end_mmdd;
  }
  // Wraps across year boundary (e.g., Dec 21 to Jan 7)
  return mmdd >= recess.start_mmdd || mmdd <= recess.end_mmdd;
}

export function isCourtBusinessDay(
  isoDate: string,
  calendar: CourtHolidayCalendarId,
  recess: JurisdictionRulepack['deadlines']['seasonal_recess'] = null,
): boolean {
  if (isWeekend(isoDate)) return false;
  if (isCourtHoliday(isoDate, calendar)) return false;
  if (isInSeasonalRecess(isoDate, recess)) return false;
  return true;
}

export interface ComputeDeadlinesInput {
  jurisdictionId: string;
  hearingDate?: string; // YYYY-MM-DD
  serviceDate?: string; // YYYY-MM-DD
  responseServiceDate?: string; // YYYY-MM-DD
  ruleIds?: string[];
  rulepacksDir?: string;
}

export interface ComputedDeadlineItem {
  id: string;
  label: string;
  trigger: 'hearing_date' | 'service_date' | 'response_service_date';
  triggerDate: string;
  dueDate: string; // YYYY-MM-DD
  dueTime: string | null; // HH:MM local court time
  dueAtIso: string; // YYYY-MM-DDTHH:MM:00
  ruleRef: string;
  conferralRequired: boolean;
  dayMode: 'business_days' | 'rule_3_excluded_days' | 'calendar_days';
  skippedHolidays: string[];
  crossedSeasonalRecess: boolean;
  calculationNote: string;
  notes: string;
}

export interface ComputeDeadlinesResult {
  jurisdictionId: string;
  jurisdictionName: string;
  calendar: CourtHolidayCalendarId;
  basis: 'deterministic_rulepack';
  deadlines: ComputedDeadlineItem[];
  warnings: string[];
}

export function computeCourtDeadlines(input: ComputeDeadlinesInput): ComputeDeadlinesResult {
  const rp = getJurisdictionRulepack(input.jurisdictionId, input.rulepacksDir);
  if (!rp) {
    throw new Error(`Unknown jurisdiction rulepack "${input.jurisdictionId}"`);
  }

  const triggerMap: Record<'hearing_date' | 'service_date' | 'response_service_date', string | undefined> = {
    hearing_date: input.hearingDate,
    service_date: input.serviceDate,
    response_service_date: input.responseServiceDate,
  };

  // Validate any supplied ISO dates up front
  for (const [k, v] of Object.entries(triggerMap)) {
    if (v) parseIsoDate(v);
    void k;
  }

  const filterSet = input.ruleIds?.length ? new Set(input.ruleIds) : null;
  const calendar = rp.deadlines.calendar;
  const recess = rp.deadlines.seasonal_recess;
  const warnings: string[] = [];
  const deadlines: ComputedDeadlineItem[] = [];

  for (const rule of rp.deadlines.rules) {
    if (filterSet && !filterSet.has(rule.id)) continue;
    const triggerIso = triggerMap[rule.trigger];
    if (!triggerIso) continue;

    const step = rule.direction === 'before' ? -1 : 1;
    let cursor = parseIsoDate(triggerIso);
    const skippedHolidays: string[] = [];
    let crossedSeasonalRecess = false;

    const useStrictBusinessDays = rule.day_type === 'business' || rp.deadlines.all_business_days;
    const useRule3Exclusion =
      !useStrictBusinessDays &&
      rule.day_type === 'calendar_or_rule_3' &&
      (rp.deadlines.exclude_inclusive
        ? rule.offset_days <= rp.deadlines.exclude_weekends_holidays_under_days
        : rule.offset_days < rp.deadlines.exclude_weekends_holidays_under_days);

    let dayMode: ComputedDeadlineItem['dayMode'];

    if (useStrictBusinessDays || useRule3Exclusion) {
      dayMode = useStrictBusinessDays ? 'business_days' : 'rule_3_excluded_days';
      let remaining = rule.offset_days;
      while (remaining > 0) {
        cursor = addDaysUtc(cursor, step);
        const iso = formatIsoDate(cursor);
        if (isInSeasonalRecess(iso, recess)) {
          crossedSeasonalRecess = true;
          continue;
        }
        const holName = getCourtHolidayName(iso, calendar);
        if (holName) {
          skippedHolidays.push(`${iso} (${holName})`);
          continue;
        }
        if (isWeekend(iso)) {
          continue;
        }
        remaining -= 1;
      }
    } else {
      dayMode = 'calendar_days';
      let remaining = rule.offset_days;
      while (remaining > 0) {
        cursor = addDaysUtc(cursor, step);
        const iso = formatIsoDate(cursor);
        if (isInSeasonalRecess(iso, recess)) {
          crossedSeasonalRecess = true;
          continue;
        }
        remaining -= 1;
      }
      // If landing date falls on weekend, court holiday, or recess, roll cleanly
      // ('before' rolls earlier to preserve full notice; 'after' rolls forward to next business day)
      while (!isCourtBusinessDay(formatIsoDate(cursor), calendar, recess)) {
        const iso = formatIsoDate(cursor);
        if (isInSeasonalRecess(iso, recess)) crossedSeasonalRecess = true;
        const holName = getCourtHolidayName(iso, calendar);
        if (holName) skippedHolidays.push(`${iso} (${holName})`);
        cursor = addDaysUtc(cursor, step);
      }
    }

    const dueDate = formatIsoDate(cursor);
    const dueTime = rule.cutoff_time;
    const dueAtIso = `${dueDate}T${dueTime ?? '17:00'}:00`;

    const modeDesc =
      dayMode === 'business_days'
        ? `${rule.offset_days} business days ${rule.direction} ${triggerIso}`
        : dayMode === 'rule_3_excluded_days'
          ? `${rule.offset_days} days (<${rp.deadlines.exclude_weekends_holidays_under_days}d excludes weekends & holidays) ${rule.direction} ${triggerIso}`
          : `${rule.offset_days} calendar days ${rule.direction} ${triggerIso} (adjusted to business day if landing on non-court day)`;

    const extraParts: string[] = [modeDesc];
    if (skippedHolidays.length) {
      extraParts.push(`skipped holidays: ${skippedHolidays.join(', ')}`);
    }
    if (crossedSeasonalRecess && recess) {
      extraParts.push(`excluded seasonal recess (${recess.start_mmdd}..${recess.end_mmdd} per ${recess.rule_ref})`);
      warnings.push(
        `Deadline "${rule.label}" crossed seasonal recess (${recess.start_mmdd} to ${recess.end_mmdd}); verify against ${recess.rule_ref}.`,
      );
    }

    deadlines.push({
      id: rule.id,
      label: rule.label,
      trigger: rule.trigger,
      triggerDate: triggerIso,
      dueDate,
      dueTime,
      dueAtIso,
      ruleRef: rule.rule_ref,
      conferralRequired: rule.conferral_required,
      dayMode,
      skippedHolidays,
      crossedSeasonalRecess,
      calculationNote: extraParts.join('; '),
      notes: rule.notes,
    });
  }

  if (deadlines.length === 0) {
    warnings.push(
      `No matching deadline rules triggered for ${rp.id}; supply hearingDate, serviceDate, or responseServiceDate.`,
    );
  }
  if (rp.affidavit_rules.prohibit_party_personal_service) {
    warnings.push(
      `Service restriction (${rp.affidavit_rules.service_rule_ref}): A party CANNOT personally serve motion documents in ${rp.short_name}.`,
    );
  }
  if (rp.redaction.dual_copy_required) {
    warnings.push(
      `Mandatory dual-copy filing (${rp.redaction.rule_ref}): Serve unredacted SERVICE_COPY and file permanently redacted FILING_COPY.`,
    );
  }
  warnings.push(
    'ARITHMETIC_ONLY baseline under standard court rules; verify local Practice Directions (e.g., Toronto Region) and any judge-ordered timetable.',
  );

  return {
    jurisdictionId: rp.id,
    jurisdictionName: rp.name,
    calendar,
    basis: 'deterministic_rulepack',
    deadlines,
    warnings: [...new Set(warnings)],
  };
}
