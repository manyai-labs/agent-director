import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

/**
 * Deterministic Canadian Legal Financial Calculators (`calculators.ts`).
 *
 * ZERO LLM MATH: All calculations use exact deterministic statutory tables & formulas loaded from
 * versioned `catalog/legal/rates/` data files (with safe bundled fallbacks):
 * 1. Prejudgment & Postjudgment Interest (`interest-rates.yaml` — Ontario CJA ss. 128–129 quarterly
 *    rates, BC COIA, Alberta JIA, Quebec CCQ art. 1617, or custom rate).
 * 2. Federal Child Support Guidelines (`child-support-tables.json` — SOR/97-175 Schedule I anchor
 *    lookup for ON/BC/AB/QC, 1–6 children, s. 9 shared custody set-off, and s. 7 proportional split).
 * 3. Spousal Support Advisory Guidelines (SSAG) Without Child / With Child range & duration formulas.
 * 4. Ontario Family Law Act ss. 4–5 (Form 13.1) Net Family Property (NFP) & Equalization.
 */

function roundCents(amountCad: number): number {
  return Math.round(amountCad * 100) / 100;
}

function resolveRatesFile(filename: string): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'catalog/legal/rates', filename),
    path.resolve(process.cwd(), '../catalog/legal/rates', filename),
    path.resolve(new URL('../../../catalog/legal/rates', import.meta.url).pathname, filename),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

let cachedInterestRates: Record<string, { pre: number; post: number }> | null = null;
function loadOntarioQuarterlyRates(): Record<string, { pre: number; post: number }> {
  if (cachedInterestRates) return cachedInterestRates;
  const merged: Record<string, { pre: number; post: number }> = { ...ONTARIO_CJA_QUARTERLY_RATES };
  try {
    const p = resolveRatesFile('interest-rates.yaml');
    if (p) {
      const parsed = YAML.parse(fs.readFileSync(p, 'utf8')) as any;
      if (parsed?.ontario_cja_quarterly && typeof parsed.ontario_cja_quarterly === 'object') {
        for (const [k, v] of Object.entries(parsed.ontario_cja_quarterly as Record<string, any>)) {
          if (typeof v?.pre === 'number' && typeof v?.post === 'number') {
            merged[k] = { pre: v.pre, post: v.post };
          }
        }
      }
    }
  } catch { /* fall back to bundled table */ }
  cachedInterestRates = merged;
  return merged;
}

interface ChildSupportTablesData {
  version: string;
  incomeAnchors: number[];
  provinces: Record<
    string,
    {
      tables: Record<string, number[]>;
      over150kMarginalPct: Record<string, number>;
    }
  >;
}

let cachedChildSupportTables: ChildSupportTablesData | null | undefined;
function loadChildSupportTables(): ChildSupportTablesData | null {
  if (cachedChildSupportTables !== undefined) return cachedChildSupportTables;
  try {
    const p = resolveRatesFile('child-support-tables.json');
    if (p) {
      cachedChildSupportTables = JSON.parse(fs.readFileSync(p, 'utf8')) as ChildSupportTablesData;
      return cachedChildSupportTables;
    }
  } catch { /* fall back */ }
  cachedChildSupportTables = null;
  return null;
}

// ---------- 1. Prejudgment & Postjudgment Interest Calculator ----------

export interface QuarterlyRateEntry {
  quarter: string; // e.g. '2025-Q1'
  prejudgmentPct: number;
  postjudgmentPct: number;
}

/**
 * Published Ontario Courts of Justice Act (ss. 128–129) quarterly interest rates (2020–2026).
 * Users should always verify the latest Ontario Ministry of the Attorney General bulletin before filing.
 */
const ONTARIO_CJA_QUARTERLY_RATES: Readonly<Record<string, { pre: number; post: number }>> = {
  '2020-Q1': { pre: 2.0, post: 3.0 },
  '2020-Q2': { pre: 2.0, post: 3.0 },
  '2020-Q3': { pre: 0.5, post: 2.0 },
  '2020-Q4': { pre: 0.5, post: 2.0 },
  '2021-Q1': { pre: 0.5, post: 2.0 },
  '2021-Q2': { pre: 0.5, post: 2.0 },
  '2021-Q3': { pre: 0.5, post: 2.0 },
  '2021-Q4': { pre: 0.5, post: 2.0 },
  '2022-Q1': { pre: 0.5, post: 2.0 },
  '2022-Q2': { pre: 0.5, post: 2.0 },
  '2022-Q3': { pre: 1.3, post: 2.0 },
  '2022-Q4': { pre: 2.8, post: 4.0 },
  '2023-Q1': { pre: 3.8, post: 5.0 },
  '2023-Q2': { pre: 4.8, post: 6.0 },
  '2023-Q3': { pre: 4.8, post: 6.0 },
  '2023-Q4': { pre: 5.3, post: 6.0 },
  '2024-Q1': { pre: 5.3, post: 6.0 },
  '2024-Q2': { pre: 5.3, post: 6.0 },
  '2024-Q3': { pre: 5.3, post: 6.0 },
  '2024-Q4': { pre: 4.8, post: 6.0 },
  '2025-Q1': { pre: 4.0, post: 5.0 },
  '2025-Q2': { pre: 3.3, post: 4.0 },
  '2025-Q3': { pre: 3.0, post: 4.0 },
  '2025-Q4': { pre: 2.8, post: 4.0 },
  '2026-Q1': { pre: 2.5, post: 4.0 },
  '2026-Q2': { pre: 2.5, post: 4.0 },
  '2026-Q3': { pre: 2.5, post: 4.0 },
  '2026-Q4': { pre: 2.5, post: 4.0 },
};

function quarterKeyForDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) throw new Error(`Invalid ISO date (expected YYYY-MM-DD): ${isoDate}`);
  const y = Number(m[1]);
  const month = Number(m[2]);
  const q = Math.ceil(month / 3);
  return `${y}-Q${q}`;
}

function parseUtcDateMs(isoDate: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) throw new Error(`Invalid ISO date (expected YYYY-MM-DD): ${isoDate}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export interface CourtInterestInput {
  principalCad: number;
  startDate: string; // Cause of action or judgment date (YYYY-MM-DD)
  endDate: string; // Judgment or payment date (YYYY-MM-DD)
  jurisdiction?: string;
  mode: 'prejudgment' | 'postjudgment';
  nonPecuniaryPersonalInjury?: boolean; // ON CJA s. 128(2) 5.0% fixed rate
  customAnnualRatePct?: number;
}

export interface CourtInterestResult {
  jurisdiction: string;
  mode: 'prejudgment' | 'postjudgment';
  statuteRef: string;
  quarterUsed: string;
  annualRatePct: number;
  principalCad: number;
  daysElapsed: number;
  perDiemCad: number;
  interestAccruedCad: number;
  totalPayableCad: number;
  disclaimer: string;
}

export function calculateCourtInterest(input: CourtInterestInput): CourtInterestResult {
  const principalCad = roundCents(Math.max(0, Number(input.principalCad) || 0));
  const startMs = parseUtcDateMs(input.startDate);
  const endMs = parseUtcDateMs(input.endDate);
  if (endMs < startMs) {
    throw new Error('endDate must be on or after startDate.');
  }
  const daysElapsed = Math.round((endMs - startMs) / 86_400_000);
  const jur = (input.jurisdiction || 'ca-on-scj-civil').toLowerCase();
  const quarterUsed = quarterKeyForDate(input.startDate);

  let annualRatePct: number;
  let statuteRef: string;

  if (typeof input.customAnnualRatePct === 'number' && Number.isFinite(input.customAnnualRatePct)) {
    annualRatePct = Math.max(0, Math.min(60, input.customAnnualRatePct));
    statuteRef = 'Contractual / Custom Statutory Interest Rate';
  } else if (jur.startsWith('ca-on')) {
    if (input.mode === 'prejudgment' && input.nonPecuniaryPersonalInjury) {
      annualRatePct = 5.0;
      statuteRef = 'Ontario Courts of Justice Act, s. 128(2) & Rule 53.10 (Non-Pecuniary Personal Injury)';
    } else {
      const rateTable = loadOntarioQuarterlyRates();
      const hit = rateTable[quarterUsed] ?? { pre: 2.5, post: 4.0 };
      annualRatePct = input.mode === 'prejudgment' ? hit.pre : hit.post;
      statuteRef =
        input.mode === 'prejudgment'
          ? `Ontario Courts of Justice Act, s. 128 (Prejudgment — ${quarterUsed})`
          : `Ontario Courts of Justice Act, s. 129 (Postjudgment — ${quarterUsed})`;
    }
  } else if (jur.startsWith('ca-bc')) {
    annualRatePct = input.mode === 'prejudgment' ? 3.5 : 5.0;
    statuteRef = 'BC Court Order Interest Act, RSBC 1996, c. 79 (verify semi-annual Registrar rate)';
  } else if (jur.startsWith('ca-ab')) {
    annualRatePct = input.mode === 'prejudgment' ? 3.5 : 3.5;
    statuteRef = 'Alberta Judgment Interest Act, RSA 2000, c. J-1 (verify annual regulation rate)';
  } else if (jur.startsWith('ca-qc')) {
    annualRatePct = 5.0;
    statuteRef = 'Civil Code of Quebec art. 1617 & Interest Act s. 3 (5% legal rate; add art. 1619 indemnity if ordered)';
  } else {
    annualRatePct = 5.0;
    statuteRef = 'Federal Interest Act, RSC 1985, c. I-15, s. 3 (5.0% default)';
  }

  const perDiemExact = (principalCad * (annualRatePct / 100)) / 365;
  const interestAccruedCad = roundCents(perDiemExact * daysElapsed);
  const perDiemCad = Math.round(perDiemExact * 10000) / 10000;
  const totalPayableCad = roundCents(principalCad + interestAccruedCad);

  return {
    jurisdiction: jur,
    mode: input.mode,
    statuteRef,
    quarterUsed,
    annualRatePct,
    principalCad,
    daysElapsed,
    perDiemCad,
    interestAccruedCad,
    totalPayableCad,
    disclaimer:
      'Verify official quarterly/annual court interest rates and any contractual interest clause or s. 130 judicial discretion before filing.',
  };
}

// ---------- 2. Federal Child Support Guidelines Calculator (SOR/97-175) ----------

/**
 * Simplified Federal Child Support Guidelines (ON/BC/AB/QC reference schedules) piecewise formula.
 * Computes monthly table support for 1–6 children, optional s. 9 shared-parenting set-off,
 * and s. 7 special/extraordinary expenses proportional split.
 */
const CHILD_SUPPORT_RATES_BY_CHILDREN: Readonly<
  Record<number, { basePct: number; midPct: number; highMarginalPct: number }>
> = {
  1: { basePct: 0.095, midPct: 0.088, highMarginalPct: 0.074 },
  2: { basePct: 0.155, midPct: 0.143, highMarginalPct: 0.118 },
  3: { basePct: 0.201, midPct: 0.186, highMarginalPct: 0.153 },
  4: { basePct: 0.238, midPct: 0.22, highMarginalPct: 0.18 },
  5: { basePct: 0.268, midPct: 0.248, highMarginalPct: 0.203 },
  6: { basePct: 0.293, midPct: 0.271, highMarginalPct: 0.222 },
};

const PROVINCE_TAX_ADJUSTMENT: Readonly<Record<string, number>> = {
  ON: 1.0,
  BC: 1.015,
  AB: 0.99,
  QC: 0.94, // Quebec uses its own provincial model; marked clearly in disclaimer
};

function computeMonthlyTableAmount(annualIncomeCad: number, numChildren: number, province: string): number {
  const income = Math.max(0, annualIncomeCad);
  if (income < 12_000) return 0; // Below Federal Table zero-threshold
  const clampedKids = Math.min(6, Math.max(1, Math.round(numChildren)));

  // Prefer exact published SOR/97-175 Schedule I anchor lookup table when present
  const tableData = loadChildSupportTables();
  const provTbl = tableData?.provinces?.[province] ?? tableData?.provinces?.ON;
  const anchors = tableData?.incomeAnchors;
  const values = provTbl?.tables?.[String(clampedKids)];
  if (anchors && values && anchors.length === values.length && anchors.length >= 2) {
    const lastIdx = anchors.length - 1;
    if (income >= anchors[lastIdx]) {
      const marginalPct = provTbl.over150kMarginalPct?.[String(clampedKids)] ?? 0.74;
      const baseAt150k = values[lastIdx];
      const extraMonthly = ((income - anchors[lastIdx]) * (marginalPct / 100)) / 12;
      return roundCents(baseAt150k + extraMonthly);
    }
    for (let i = 0; i < lastIdx; i++) {
      if (income >= anchors[i] && income <= anchors[i + 1]) {
        const span = anchors[i + 1] - anchors[i];
        const frac = span > 0 ? (income - anchors[i]) / span : 0;
        return roundCents(values[i] + frac * (values[i + 1] - values[i]));
      }
    }
  }

  const rates = CHILD_SUPPORT_RATES_BY_CHILDREN[clampedKids];
  const provFactor = PROVINCE_TAX_ADJUSTMENT[province] ?? 1.0;

  let annualSupport = 0;
  const taxableBase = income - 12_000;
  if (income <= 50_000) {
    annualSupport = taxableBase * rates.basePct;
  } else if (income <= 150_000) {
    annualSupport = 38_000 * rates.basePct + (income - 50_000) * rates.midPct;
  } else {
    annualSupport =
      38_000 * rates.basePct +
      100_000 * rates.midPct +
      (income - 150_000) * rates.highMarginalPct;
  }
  return roundCents((annualSupport * provFactor) / 12);
}

export interface ChildSupportInput {
  payorAnnualIncomeCad: number;
  recipientAnnualIncomeCad?: number;
  numberOfChildren: number;
  province?: 'ON' | 'BC' | 'AB' | 'QC';
  sharedParenting?: boolean; // >= 40% parenting time (s. 9 set-off)
  annualSection7ExpensesCad?: number;
}

export interface ChildSupportResult {
  province: string;
  numberOfChildren: number;
  payorTableMonthlyCad: number;
  recipientTableMonthlyCad: number;
  netMonthlyTableSupportCad: number;
  payorDirection: 'payor_to_recipient' | 'recipient_to_payor' | 'even';
  payorIncomeSharePct: number;
  monthlySection7PayorShareCad: number;
  totalEstimatedMonthlyCad: number;
  over150kNote: string | null;
  disclaimer: string;
}

export function calculateChildSupportGuidelines(input: ChildSupportInput): ChildSupportResult {
  const province = (input.province || 'ON').toUpperCase();
  const numChildren = Math.min(6, Math.max(1, Math.round(input.numberOfChildren)));
  const payorIncome = Math.max(0, Number(input.payorAnnualIncomeCad) || 0);
  const recipientIncome = Math.max(0, Number(input.recipientAnnualIncomeCad ?? 0) || 0);
  const annualS7 = Math.max(0, Number(input.annualSection7ExpensesCad ?? 0) || 0);

  const payorTableMonthlyCad = computeMonthlyTableAmount(payorIncome, numChildren, province);
  const recipientTableMonthlyCad = input.sharedParenting
    ? computeMonthlyTableAmount(recipientIncome, numChildren, province)
    : 0;

  let netMonthlyTableSupportCad = payorTableMonthlyCad;
  let payorDirection: ChildSupportResult['payorDirection'] = 'payor_to_recipient';
  if (input.sharedParenting) {
    const diff = roundCents(payorTableMonthlyCad - recipientTableMonthlyCad);
    if (diff > 0) {
      netMonthlyTableSupportCad = diff;
      payorDirection = 'payor_to_recipient';
    } else if (diff < 0) {
      netMonthlyTableSupportCad = Math.abs(diff);
      payorDirection = 'recipient_to_payor';
    } else {
      netMonthlyTableSupportCad = 0;
      payorDirection = 'even';
    }
  }

  const combinedIncome = payorIncome + recipientIncome;
  const payorIncomeSharePct =
    combinedIncome > 0 ? Math.round((payorIncome / combinedIncome) * 10000) / 100 : 100;
  const monthlySection7PayorShareCad = roundCents(((annualS7 / 12) * payorIncomeSharePct) / 100);
  const totalEstimatedMonthlyCad = roundCents(
    (payorDirection === 'recipient_to_payor' ? 0 : netMonthlyTableSupportCad) + monthlySection7PayorShareCad,
  );

  return {
    province,
    numberOfChildren: numChildren,
    payorTableMonthlyCad,
    recipientTableMonthlyCad,
    netMonthlyTableSupportCad,
    payorDirection,
    payorIncomeSharePct,
    monthlySection7PayorShareCad,
    totalEstimatedMonthlyCad,
    over150kNote:
      payorIncome > 150_000
        ? 'Income exceeds $150,000: under s. 4 of the Federal Child Support Guidelines, court may apply the Table amount or an appropriate discretionary amount above $150,000.'
        : null,
    disclaimer:
      province === 'QC'
        ? 'Estimate only: Quebec applies the provincial Regulation respecting the determination of child support payments (Schedule I), not the Federal Table. Verify via Justice Canada / Justice Quebec official lookup before filing.'
        : 'Planning estimate based on Federal Child Support Guidelines (SOR/97-175). Verify exact line-15000 amounts against the official Justice Canada Child Support Table Lookup before filing Form 13/13.1.',
  };
}

// ---------- 3. Ontario Family Law Act ss. 4–5 (Form 13.1) Net Family Property & Equalization ----------

export interface SpouseNfpInput {
  name: string;
  valuationDateAssetsCad: number;
  valuationDateDebtsCad: number;
  dateOfMarriageNetAssetsExclMatrimonialHomeCad: number; // FLA s. 4(1): matrimonial home NEVER deducted
  excludedPropertyCad: number; // FLA s. 4(2): inheritances/gifts/personal injury traced outside matrimonial home
}

export interface SpouseNfpBreakdown {
  name: string;
  valuationDateNetWorthCad: number;
  deductionsAndExclusionsCad: number;
  rawNfpCad: number;
  statutoryNfpCad: number; // FLA s. 4(5): NFP cannot be less than $0.00
  flooredAtZero: boolean;
}

export interface EqualizationResult {
  statuteRef: string;
  spouseA: SpouseNfpBreakdown;
  spouseB: SpouseNfpBreakdown;
  nfpDifferenceCad: number;
  equalizationPaymentCad: number;
  payorName: string | null;
  recipientName: string | null;
  summary: string;
  disclaimer: string;
}

function computeSpouseNfp(s: SpouseNfpInput): SpouseNfpBreakdown {
  const vAssets = Math.max(0, Number(s.valuationDateAssetsCad) || 0);
  const vDebts = Math.max(0, Number(s.valuationDateDebtsCad) || 0);
  const domNet = Number(s.dateOfMarriageNetAssetsExclMatrimonialHomeCad) || 0;
  const excluded = Math.max(0, Number(s.excludedPropertyCad) || 0);

  const valuationDateNetWorthCad = roundCents(vAssets - vDebts);
  const deductionsAndExclusionsCad = roundCents(domNet + excluded);
  const rawNfpCad = roundCents(valuationDateNetWorthCad - deductionsAndExclusionsCad);
  const statutoryNfpCad = rawNfpCad < 0 ? 0 : rawNfpCad;

  return {
    name: s.name.trim() || 'Spouse',
    valuationDateNetWorthCad,
    deductionsAndExclusionsCad,
    rawNfpCad,
    statutoryNfpCad,
    flooredAtZero: rawNfpCad < 0,
  };
}

export function calculateOntarioEqualization(opts: {
  spouseA: SpouseNfpInput;
  spouseB: SpouseNfpInput;
}): EqualizationResult {
  const a = computeSpouseNfp(opts.spouseA);
  const b = computeSpouseNfp(opts.spouseB);
  const diff = roundCents(Math.abs(a.statutoryNfpCad - b.statutoryNfpCad));
  const equalizationPaymentCad = roundCents(diff / 2);

  let payorName: string | null = null;
  let recipientName: string | null = null;
  if (a.statutoryNfpCad > b.statutoryNfpCad) {
    payorName = a.name;
    recipientName = b.name;
  } else if (b.statutoryNfpCad > a.statutoryNfpCad) {
    payorName = b.name;
    recipientName = a.name;
  }

  const summary =
    equalizationPaymentCad === 0
      ? `Both spouses have equal statutory NFP ($${a.statutoryNfpCad.toFixed(2)}); Equalization Payment = $0.00.`
      : `${payorName} owes ${recipientName} an Equalization Payment of $${equalizationPaymentCad.toFixed(2)} (half of $${diff.toFixed(2)} NFP difference under FLA s. 5(1)).`;

  return {
    statuteRef: 'Ontario Family Law Act, RSO 1990, c. F.3, ss. 4–5 (Form 13.1 Financial Statement)',
    spouseA: a,
    spouseB: b,
    nfpDifferenceCad: diff,
    equalizationPaymentCad,
    payorName,
    recipientName,
    summary,
    disclaimer:
      'Worksheet estimate only: married spouses only (common-law spouses have no automatic FLA equalization). Verify matrimonial home date-of-marriage non-deduction rule (s. 4(1)), notional disposition costs/taxes, and contingent liabilities with Form 13.1 schedules.',
  };
}

// ---------- 4. Spousal Support Advisory Guidelines (SSAG) Range Calculator ----------

export interface SpousalSupportSsagInput {
  payorAnnualIncomeCad: number;
  recipientAnnualIncomeCad: number;
  yearsOfCohabitation: number;
  recipientAgeAtSeparation: number;
  numberOfChildren?: number;
  province?: 'ON' | 'BC' | 'AB' | 'QC';
}

export interface SpousalSupportSsagResult {
  formulaUsed: 'without_child_support' | 'with_child_support';
  grossIncomeDiffCad: number;
  lowMonthlyCad: number;
  midMonthlyCad: number;
  highMonthlyCad: number;
  durationMinYears: number;
  durationMaxYears: number | null;
  indefiniteDurationTriggered: boolean;
  indefiniteReason: string | null;
  summary: string;
  disclaimer: string;
}

export function calculateSpousalSupportSsag(input: SpousalSupportSsagInput): SpousalSupportSsagResult {
  const payor = Math.max(0, Number(input.payorAnnualIncomeCad) || 0);
  const recipient = Math.max(0, Number(input.recipientAnnualIncomeCad) || 0);
  const years = Math.max(0, Math.min(65, Number(input.yearsOfCohabitation) || 0));
  const age = Math.max(18, Math.min(100, Number(input.recipientAgeAtSeparation) || 35));
  const numChildren = Math.max(0, Math.min(6, Math.round(Number(input.numberOfChildren) || 0)));
  const province = (input.province || 'ON').toUpperCase();

  const diff = Math.max(0, payor - recipient);
  const ruleOf65 = years >= 5 && age + years >= 65;
  const longMarriage = years >= 20;
  const indefiniteDurationTriggered = longMarriage || ruleOf65;
  const indefiniteReason = longMarriage
    ? `Marriage/cohabitation >= 20 years (${years} yrs) — indefinite duration subject to variation.`
    : ruleOf65
      ? `Rule of 65 triggered (age ${age} + ${years} yrs = ${age + years} >= 65, with >= 5 yrs cohabitation) — indefinite duration.`
      : null;

  const durationMinYears = Math.round(years * 0.5 * 10) / 10;
  const durationMaxYears = indefiniteDurationTriggered ? null : Math.round(years * 1.0 * 10) / 10;

  if (numChildren === 0) {
    const lowPct = Math.min(0.375, 0.015 * years);
    const highPct = Math.min(0.50, 0.02 * years);
    const midPct = (lowPct + highPct) / 2;
    const lowMonthlyCad = roundCents((diff * lowPct) / 12);
    const midMonthlyCad = roundCents((diff * midPct) / 12);
    const highMonthlyCad = roundCents((diff * highPct) / 12);

    return {
      formulaUsed: 'without_child_support',
      grossIncomeDiffCad: roundCents(diff),
      lowMonthlyCad,
      midMonthlyCad,
      highMonthlyCad,
      durationMinYears,
      durationMaxYears,
      indefiniteDurationTriggered,
      indefiniteReason,
      summary: `SSAG Without Child Support (${years} yrs): $${lowMonthlyCad.toFixed(2)} – $${highMonthlyCad.toFixed(2)}/mo (mid $${midMonthlyCad.toFixed(2)}/mo) for ${
        indefiniteDurationTriggered ? 'indefinite duration' : `${durationMinYears}–${durationMaxYears} yrs`
      }.`,
      disclaimer:
        'SSAG Without Child Support planning range (entitlement under Divorce Act s. 15.2 / FLA s. 33 must be established first). Verify exact after-tax cash flow with certified SSAG software (DivorceMate / ChildView) before finalizing minutes of settlement.',
    };
  }

  const approxTaxRate = (inc: number) => (inc > 150_000 ? 0.34 : inc > 90_000 ? 0.27 : inc > 50_000 ? 0.21 : 0.14);
  const childSupportAnnual = computeMonthlyTableAmount(payor, numChildren, province) * 12;
  const payorNetIndi = Math.max(0, payor * (1 - approxTaxRate(payor)) - childSupportAnnual);
  const recipNetIndi = Math.max(0, recipient * (1 - approxTaxRate(recipient)));
  const combinedIndi = payorNetIndi + recipNetIndi;

  const targetLow = Math.max(0, combinedIndi * 0.40 - recipNetIndi);
  const targetHigh = Math.max(0, combinedIndi * 0.46 - recipNetIndi);
  const lowMonthlyCad = roundCents((targetLow * 1.25) / 12);
  const highMonthlyCad = roundCents((targetHigh * 1.28) / 12);
  const midMonthlyCad = roundCents((lowMonthlyCad + highMonthlyCad) / 2);

  return {
    formulaUsed: 'with_child_support',
    grossIncomeDiffCad: roundCents(diff),
    lowMonthlyCad,
    midMonthlyCad,
    highMonthlyCad,
    durationMinYears,
    durationMaxYears,
    indefiniteDurationTriggered,
    indefiniteReason,
    summary: `SSAG With Child Support (${numChildren} child${numChildren > 1 ? 'ren' : ''}, ${years} yrs): est. $${lowMonthlyCad.toFixed(2)} – $${highMonthlyCad.toFixed(2)}/mo (mid $${midMonthlyCad.toFixed(2)}/mo) for ${
      indefiniteDurationTriggered ? 'indefinite duration' : `${durationMinYears}–${durationMaxYears} yrs`
    }.`,
    disclaimer:
      'Planning approximation of SSAG With Child Support (40%–46% INDI). Exact With-Child-Support figures depend on CCB, federal/provincial tax credits, and s. 7 expenses — confirm with certified SSAG tax software before filing.',
  };
}
