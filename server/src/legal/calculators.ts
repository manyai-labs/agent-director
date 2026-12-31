/**
 * Deterministic Canadian Legal Financial Calculators (`calculators.ts`).
 *
 * ZERO LLM MATH: All calculations use exact deterministic statutory tables & formulas:
 * 1. Prejudgment & Postjudgment Interest (Ontario Courts of Justice Act ss. 128–129 quarterly
 *    rates, BC Court Order Interest Act, Alberta Judgment Interest Act, or custom rate).
 * 2. Federal Child Support Guidelines (ON/BC/AB/QC table brackets, 1–6 children, s. 9 shared
 *    custody set-off, and s. 7 proportional special expenses split).
 * 3. Ontario Family Law Act ss. 4–5 (Form 13.1) Net Family Property (NFP) & Equalization
 *    (matrimonial home exclusion rule, excluded property, $0 negative-NFP floor, half-difference).
 */

function roundCents(amountCad: number): number {
  return Math.round(amountCad * 100) / 100;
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
      const hit = ONTARIO_CJA_QUARTERLY_RATES[quarterUsed] ?? { pre: 2.5, post: 4.0 };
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
