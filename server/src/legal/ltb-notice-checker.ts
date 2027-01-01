/**
 * Deterministic Ontario Residential Tenancies Act (RTA, 2006) LTB Notice-Defect Validator (`ltb-notice-checker.ts`).
 *
 * ZERO LLM MATH: Checks the exact statutory prerequisites that cause Landlord and Tenant Board
 * adjudicators to dismiss defective N4, N5, N12, and N13 eviction notices as void ab initio
 * (RTA ss. 43, 44, 48, 48.1, 49.1, 50, 59, 64).
 */

export type LtbNoticeType = 'N4' | 'N5' | 'N12' | 'N13';
export type RentPeriodType = 'monthly' | 'weekly' | 'daily';

export interface LtbNoticeCheckInput {
  noticeType: LtbNoticeType;
  servedDate: string; // YYYY-MM-DD
  terminationDate: string; // YYYY-MM-DD
  rentPeriod?: RentPeriodType;
  /** Day of the month rent is normally due (1–31, default 1, meaning rental period ends on the last day of the month). */
  rentDueDay?: number;
  /** Fixed-term lease expiry date (YYYY-MM-DD), if tenant is still within a fixed term. */
  fixedTermEndDate?: string;
  /** For N4: monthly lawful rent and claimed arrears breakdown. */
  claimedArrearsCad?: number;
  verifiedRentOwedCad?: number;
  /** For N5: whether this is a 2nd N5 within 6 months of a prior N5 (changes 20d/7d cure to 14d non-voidable). */
  isSecondN5WithinSixMonths?: boolean;
  /** For N12/N13: whether statutory compensation (1 month for N12; 1 or 3 months for N13) was paid/offered by termination date. */
  compensationPaidOrOffered?: boolean;
  /** For N13: number of residential units in the complex (>=5 requires 3 months' rent compensation). */
  complexUnitCount?: number;
  /** For N12: whether landlord is a corporation (corporations cannot give N12 for own-use unless specific individual purchaser). */
  landlordIsCorporation?: boolean;
  /** Whether notice was served by mail (adds 5 calendar days under LTB Rule 3 / RTA s. 191(2)). */
  servedByMail?: boolean;
}

export interface LtbNoticeFinding {
  code: string;
  severity: 'fatal_defect' | 'warning' | 'pass';
  rtaRef: string;
  message: string;
}

export interface LtbNoticeCheckResult {
  noticeType: LtbNoticeType;
  verdict: 'defective_void' | 'warnings_only' | 'prima_facie_valid';
  effectiveServiceDate: string;
  daysGiven: number;
  minimumDaysRequired: number;
  fatalDefectCount: number;
  warningCount: number;
  findings: LtbNoticeFinding[];
  plainEnglishSummary: string;
  disclaimer: string;
}

function parseIsoUtc(iso: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((iso || '').trim());
  if (!m) throw new Error(`Invalid ISO date (expected YYYY-MM-DD): ${iso}`);
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

function formatIsoUtc(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function daysBetween(start: Date, end: Date): number {
  return Math.round((end.getTime() - start.getTime()) / 86_400_000);
}

function isEndOfMonthlyRentalPeriod(termDate: Date, rentDueDay: number): boolean {
  const due = Math.max(1, Math.min(28, Math.round(rentDueDay || 1)));
  if (due === 1) {
    // Next day must be the 1st of the following month (handles 28/29/30/31-day months!)
    const next = new Date(termDate.getTime() + 86_400_000);
    return next.getUTCDate() === 1;
  }
  return termDate.getUTCDate() === due - 1;
}

export function validateOntarioLtbNotice(input: LtbNoticeCheckInput): LtbNoticeCheckResult {
  const rawServed = parseIsoUtc(input.servedDate);
  const effectiveService = new Date(rawServed.getTime() + (input.servedByMail ? 5 * 86_400_000 : 0));
  const termDate = parseIsoUtc(input.terminationDate);
  const daysGiven = daysBetween(effectiveService, termDate);
  const rentPeriod: RentPeriodType = input.rentPeriod ?? 'monthly';
  const rentDueDay = input.rentDueDay ?? 1;

  const findings: LtbNoticeFinding[] = [];
  let minimumDaysRequired = 14;

  if (input.servedByMail) {
    findings.push({
      code: 'mail_service_5_days',
      severity: 'warning',
      rtaRef: 'RTA s. 191(2) & LTB Rule 3',
      message: `Service by regular mail is deemed effective 5 calendar days after mailing (${formatIsoUtc(effectiveService)}), reducing countable notice days to ${daysGiven}.`,
    });
  }

  if (input.noticeType === 'N4') {
    minimumDaysRequired = rentPeriod === 'monthly' ? 14 : 7;
    if (daysGiven < minimumDaysRequired) {
      findings.push({
        code: 'n4_insufficient_days',
        severity: 'fatal_defect',
        rtaRef: 'RTA s. 59(1)',
        message: `N4 requires at least ${minimumDaysRequired} full days after service (${rentPeriod} tenancy), excluding the service date. Notice only gave ${daysGiven} day(s) — strictly void at LTB.`,
      });
    } else {
      findings.push({
        code: 'n4_days_ok',
        severity: 'pass',
        rtaRef: 'RTA s. 59(1)',
        message: `N4 notice period (${daysGiven} days) meets the ${minimumDaysRequired}-day statutory minimum.`,
      });
    }

    if (
      typeof input.claimedArrearsCad === 'number' &&
      typeof input.verifiedRentOwedCad === 'number'
    ) {
      const diff = Math.round((input.claimedArrearsCad - input.verifiedRentOwedCad) * 100) / 100;
      if (diff > 0.01) {
        findings.push({
          code: 'n4_overstated_arrears',
          severity: 'fatal_defect',
          rtaRef: 'RTA s. 59(2) & s. 43',
          message: `N4 claims $${input.claimedArrearsCad.toFixed(2)} in arrears, exceeding verified lawful rent owed ($${input.verifiedRentOwedCad.toFixed(2)}) by $${diff.toFixed(2)}. Including illegal fees, utilities not in rent, or math errors renders an N4 defective.`,
        });
      } else if (input.verifiedRentOwedCad <= 0) {
        findings.push({
          code: 'n4_zero_arrears',
          severity: 'fatal_defect',
          rtaRef: 'RTA s. 59(3)',
          message: 'No lawful rent arrears are owed (or arrears were paid before termination date), which voids the N4 automatically.',
        });
      }
    }
  } else if (input.noticeType === 'N5') {
    minimumDaysRequired = input.isSecondN5WithinSixMonths ? 14 : 20;
    if (daysGiven < minimumDaysRequired) {
      findings.push({
        code: 'n5_insufficient_days',
        severity: 'fatal_defect',
        rtaRef: input.isSecondN5WithinSixMonths ? 'RTA s. 68(1)' : 'RTA s. 64(2)',
        message: `${input.isSecondN5WithinSixMonths ? 'Second N5 within 6 months' : 'First N5 notice'} requires at least ${minimumDaysRequired} full days' notice; only ${daysGiven} day(s) given — fatal defect.`,
      });
    } else {
      findings.push({
        code: 'n5_days_ok',
        severity: 'pass',
        rtaRef: input.isSecondN5WithinSixMonths ? 'RTA s. 68(1)' : 'RTA s. 64(2)',
        message: `N5 notice period (${daysGiven} days) meets the ${minimumDaysRequired}-day minimum.${
          input.isSecondN5WithinSixMonths
            ? ''
            : ' Reminder: a first N5 is automatically voided if the tenant corrects the conduct within 7 days (RTA s. 64(3)).'
        }`,
      });
    }
  } else if (input.noticeType === 'N12') {
    minimumDaysRequired = 60;
    if (daysGiven < 60) {
      findings.push({
        code: 'n12_insufficient_days',
        severity: 'fatal_defect',
        rtaRef: 'RTA s. 48(2) / s. 49(3)',
        message: `N12 requires at least 60 full days' notice; notice only provided ${daysGiven} day(s) — fatally defective.`,
      });
    } else {
      findings.push({
        code: 'n12_days_ok',
        severity: 'pass',
        rtaRef: 'RTA s. 48(2)',
        message: `N12 notice period (${daysGiven} days) meets the 60-day minimum.`,
      });
    }

    if (rentPeriod === 'monthly' && !isEndOfMonthlyRentalPeriod(termDate, rentDueDay)) {
      findings.push({
        code: 'n12_wrong_period_end',
        severity: 'fatal_defect',
        rtaRef: 'RTA s. 44(2)',
        message: `N12 termination date (${input.terminationDate}) is NOT the last day of a monthly rental period (for rent due on day ${rentDueDay}). RTA s. 44(2) is strictly enforced — notice is void.`,
      });
    }

    if (input.fixedTermEndDate) {
      const ftEnd = parseIsoUtc(input.fixedTermEndDate);
      if (termDate.getTime() < ftEnd.getTime()) {
        findings.push({
          code: 'n12_before_fixed_term_end',
          severity: 'fatal_defect',
          rtaRef: 'RTA s. 48(2)',
          message: `N12 termination date (${input.terminationDate}) is earlier than the fixed-term lease end date (${input.fixedTermEndDate}) — strictly invalid.`,
        });
      }
    }

    if (input.landlordIsCorporation) {
      findings.push({
        code: 'n12_corporate_landlord',
        severity: 'fatal_defect',
        rtaRef: 'RTA s. 48(5)',
        message: 'A corporate landlord CANNOT serve an N12 for landlord’s own residential use under RTA s. 48(5) (only individual owners or individual purchasers under s. 49 qualify).',
      });
    }

    if (input.compensationPaidOrOffered === false) {
      findings.push({
        code: 'n12_missing_compensation',
        severity: 'fatal_defect',
        rtaRef: 'RTA s. 48.1 / s. 49.1 / s. 55.1',
        message: 'Landlord MUST pay 1 full month’s rent compensation (or offer another acceptable unit) ON OR BEFORE the N12 termination date. Failure to pay by the termination date is a mandatory dismissal ground at the LTB.',
      });
    }
  } else if (input.noticeType === 'N13') {
    minimumDaysRequired = 120;
    if (daysGiven < 120) {
      findings.push({
        code: 'n13_insufficient_days',
        severity: 'fatal_defect',
        rtaRef: 'RTA s. 50(2)',
        message: `N13 (demolition / conversion / extensive repairs) requires at least 120 full days' notice; notice gave ${daysGiven} day(s) — fatally defective.`,
      });
    } else {
      findings.push({
        code: 'n13_days_ok',
        severity: 'pass',
        rtaRef: 'RTA s. 50(2)',
        message: `N13 notice period (${daysGiven} days) meets the 120-day minimum.`,
      });
    }

    if (rentPeriod === 'monthly' && !isEndOfMonthlyRentalPeriod(termDate, rentDueDay)) {
      findings.push({
        code: 'n13_wrong_period_end',
        severity: 'fatal_defect',
        rtaRef: 'RTA s. 44(2) & s. 50(2)',
        message: `N13 termination date (${input.terminationDate}) must be the last day of a rental period — fatal defect.`,
      });
    }

    if (input.fixedTermEndDate) {
      const ftEnd = parseIsoUtc(input.fixedTermEndDate);
      if (termDate.getTime() < ftEnd.getTime()) {
        findings.push({
          code: 'n13_before_fixed_term_end',
          severity: 'fatal_defect',
          rtaRef: 'RTA s. 50(2)',
          message: `N13 termination date (${input.terminationDate}) precedes fixed-term lease end (${input.fixedTermEndDate}) — invalid.`,
        });
      }
    }

    const reqMonths = (input.complexUnitCount ?? 1) >= 5 ? 3 : 1;
    if (input.compensationPaidOrOffered === false) {
      findings.push({
        code: 'n13_missing_compensation',
        severity: 'fatal_defect',
        rtaRef: 'RTA ss. 52–54',
        message: `N13 requires mandatory compensation (${reqMonths} month${reqMonths > 1 ? 's' : ''}’ rent for a complex with ${input.complexUnitCount ?? '<5'} unit(s)) on or before the termination date, plus statutory right of first refusal (s. 53) for repairs/renovations.`,
      });
    }
  }

  const fatalDefectCount = findings.filter((f) => f.severity === 'fatal_defect').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;
  const verdict: LtbNoticeCheckResult['verdict'] =
    fatalDefectCount > 0 ? 'defective_void' : warningCount > 0 ? 'warnings_only' : 'prima_facie_valid';

  const plainEnglishSummary =
    fatalDefectCount > 0
      ? `Found ${fatalDefectCount} fatal statutory defect(s) on this ${input.noticeType} notice. At the LTB, strict compliance with RTA notice dates, rental period endings, and mandatory compensation is required — raise these defects as a preliminary motion to dismiss at your hearing.`
      : `No fatal timing/statutory defect detected from the dates entered on this ${input.noticeType}. Still inspect the notice for exact unit address, landlord signature, detailed particulars (for N5), building permits (for N13), and good-faith intention (for N12).`;

  return {
    noticeType: input.noticeType,
    verdict,
    effectiveServiceDate: formatIsoUtc(effectiveService),
    daysGiven,
    minimumDaysRequired,
    fatalDefectCount,
    warningCount,
    findings,
    plainEnglishSummary,
    disclaimer:
      'General Ontario RTA procedural information only (not legal advice). Verify against the actual signed notice and consult a Community Legal Clinic or licensed paralegal/lawyer before your LTB hearing.',
  };
}
