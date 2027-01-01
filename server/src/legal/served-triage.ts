/**
 * "I Just Got Served" 1-Click SRL & Litigant Triage Engine (`served-triage.ts`).
 *
 * Classifies court or tribunal documents served on a party (from pasted text or explicit
 * document kind), computes the exact deterministic response deadline (never LLM date math),
 * flags default-judgment / eviction / limitation hazards, and identifies the exact matching
 * official response form template to launch immediately.
 */

import { createMatterDeadline, getMatter, recordLegalAudit } from './matters.js';
import { computeCourtDeadlines } from './rulepacks.js';

export type ServedDocumentKind =
  | 'on_civil_statement_of_claim'
  | 'on_civil_motion'
  | 'on_family_application'
  | 'on_small_claims_7a'
  | 'on_ltb_notice'
  | 'on_hrto_application'
  | 'bc_notice_of_application'
  | 'ab_application'
  | 'fc_judicial_review'
  | 'qc_demande'
  | 'us_complaint'
  | 'unknown';

export interface ServedTriageInput {
  userId: string;
  matterId?: string;
  jurisdiction?: string;
  documentKind?: ServedDocumentKind;
  pastedText?: string;
  servedDate: string; // YYYY-MM-DD
  hearingDate?: string; // YYYY-MM-DD (optional if notice of motion/application gives hearing date)
  saveDeadline?: boolean;
}

export interface ServedTriageResult {
  detectedKind: ServedDocumentKind;
  detectedLabel: string;
  jurisdiction: string;
  servedDate: string;
  responseDueDateIso: string;
  responseDaysCount: number;
  responseRuleRef: string;
  urgencyLevel: 'critical' | 'high' | 'normal';
  defaultRiskWarning: string;
  recommendedFormTemplateId: string | null;
  recommendedFormTitle: string;
  immediateChecklist: string[];
  savedDeadlineId: string | null;
  disclaimer: string;
}

function addCalendarDaysIso(isoDate: string, days: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) throw new Error(`Invalid ISO date (expected YYYY-MM-DD): ${isoDate}`);
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return dt.toISOString().slice(0, 10);
}

function addBusinessDaysIso(isoDate: string, businessDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) throw new Error(`Invalid ISO date (expected YYYY-MM-DD): ${isoDate}`);
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  let remaining = Math.abs(businessDays);
  const step = businessDays >= 0 ? 1 : -1;
  while (remaining > 0) {
    dt.setUTCDate(dt.getUTCDate() + step);
    const dow = dt.getUTCDay();
    if (dow !== 0 && dow !== 6) remaining--;
  }
  return dt.toISOString().slice(0, 10);
}

export function classifyServedDocumentText(text: string, fallbackJur?: string): ServedDocumentKind {
  const t = (text || '').toLowerCase();
  if (/\b(?:form\s*7a|plaintiff['’]?s\s+claim|small\s+claims\s+court)\b/.test(t)) {
    return 'on_small_claims_7a';
  }
  if (/\b(?:landlord\s+and\s+tenant\s+board|\bltb\b|\bform\s*n4\b|\bform\s*n5\b|\bform\s*n12\b|\bform\s*n13\b|\bform\s*l1\b|\bform\s*l2\b)\b/.test(t)) {
    return 'on_ltb_notice';
  }
  if (/\b(?:human\s+rights\s+tribunal|\bhrto\b|form\s*1\s*[-—]\s*application)\b/.test(t)) {
    return 'on_hrto_application';
  }
  if (/\b(?:form\s*8\b|family\s+law\s+rules|application\s*\(general\)|form\s*14\b)\b/.test(t)) {
    return 'on_family_application';
  }
  if (/\b(?:form\s*32\b|supreme\s+court\s+of\s+british\s+columbia|b\.?c\.?\s*reg\.?\s*168\/2009)\b/.test(t)) {
    return 'bc_notice_of_application';
  }
  if (/\b(?:court\s+of\s+king['’]?s\s+bench\s+of\s+alberta|form\s*27\b|alta\.?\s*reg\.?\s*124\/2010)\b/.test(t)) {
    return 'ab_application';
  }
  if (/\b(?:federal\s+court|judicial\s+review|sor\/98-106|form\s*301\b|form\s*359\b)\b/.test(t)) {
    return 'fc_judicial_review';
  }
  if (/\b(?:cour\s+sup[ée]rieure|code\s+de\s+proc[ée]dure\s+civile|demande\s+introductive|avis\s+de\s+pr[ée]sentation)\b/.test(t)) {
    return 'qc_demande';
  }
  if (/\b(?:united\s+states\s+district\s+court|summons\s+in\s+a\s+civil\s+action|fed\.?\s*r\.?\s*civ\.?\s*p\.?)\b/.test(t)) {
    return 'us_complaint';
  }
  if (/\b(?:notice\s+of\s+motion|form\s*37a|motion\s+record)\b/.test(t)) {
    return 'on_civil_motion';
  }
  if (/\b(?:statement\s+of\s+claim|form\s*14a|rules\s+of\s+civil\s+procedure)\b/.test(t)) {
    return 'on_civil_statement_of_claim';
  }
  const j = (fallbackJur || '').toLowerCase();
  if (j === 'ca-on-small-claims') return 'on_small_claims_7a';
  if (j === 'ca-on-tribunals') return 'on_ltb_notice';
  if (j === 'ca-on-scj-family') return 'on_family_application';
  if (j === 'ca-bc-sc') return 'bc_notice_of_application';
  if (j === 'ca-ab-kb') return 'ab_application';
  if (j === 'ca-fc') return 'fc_judicial_review';
  if (j === 'ca-qc-cs') return 'qc_demande';
  if (j === 'us-fed-frcp') return 'us_complaint';
  return 'on_civil_statement_of_claim';
}

export function triageServedDocument(input: ServedTriageInput): ServedTriageResult {
  const matter = input.matterId ? getMatter(input.userId, input.matterId) : null;
  const fallbackJur = input.jurisdiction || matter?.jurisdiction || 'ca-on-scj-civil';
  const kind: ServedDocumentKind =
    input.documentKind && input.documentKind !== 'unknown'
      ? input.documentKind
      : classifyServedDocumentText(input.pastedText || '', fallbackJur);

  let jurisdiction = fallbackJur;
  let detectedLabel = 'Statement of Claim (Ontario Civil)';
  let responseDueDateIso = addCalendarDaysIso(input.servedDate, 20);
  let responseRuleRef = 'Ont. R. Civ. P. r. 18.01 (20 days within Ontario; 40 days elsewhere in Canada; 60 days outside)';
  let defaultRiskWarning =
    'If you do not serve and file a Statement of Defence (or Notice of Intent to Defend, which adds 10 days) in time, the plaintiff can note you in default and seek default judgment without further notice.';
  let recommendedFormTemplateId: string | null = 'on-civil-4d';
  let recommendedFormTitle = 'Statement of Defence / Notice of Intent to Defend (Form 18A/18B) & Form 4D Affidavit';
  let immediateChecklist: string[] = [
    'Verify the exact date and method of service (personal, email, mail/courier) — defective service can affect deadlines.',
    'If you need 10 extra days in Ontario SCJ Civil, serve and file a Notice of Intent to Defend (Form 18B) before Day 20.',
    'Preserve all emails, contracts, invoices, and text messages immediately (do NOT delete anything).',
    'Upload the served document into Evidence and tag it as "Opposing Discovery / Filing" so quarantine screening runs.',
  ];

  if (kind === 'on_small_claims_7a') {
    jurisdiction = 'ca-on-small-claims';
    detectedLabel = "Ontario Small Claims Plaintiff's Claim (Form 7A)";
    responseDueDateIso = addCalendarDaysIso(input.servedDate, 20);
    responseRuleRef = 'Small Claims Rules, O. Reg. 258/98 r. 9.01 (20 calendar days)';
    defaultRiskWarning =
      'Strict 20-day clock: if Form 9A Defence is not filed within 20 calendar days of service, the plaintiff can note you in default and obtain judgment.';
    recommendedFormTemplateId = 'on-small-claims-9a';
    recommendedFormTitle = 'Form 9A — Defence (Ontario Small Claims)';
    immediateChecklist = [
      'Complete and file Form 9A (Defence) within 20 calendar days — attach any supporting contracts/receipts (r. 9.02).',
      'If the plaintiff owes YOU money from the same dispute, prepare Form 10A (Defendant’s Claim) within 20 days after filing Form 9A.',
      'Serve Form 9A on the plaintiff and complete Form 8A (Affidavit of Service).',
    ];
  } else if (kind === 'on_civil_motion') {
    jurisdiction = 'ca-on-scj-civil';
    detectedLabel = 'Ontario Civil Notice of Motion (Form 37A)';
    if (input.hearingDate) {
      try {
        const comp = computeCourtDeadlines({
          jurisdictionId: 'ca-on-scj-civil',
          hearingDate: input.hearingDate,
          serviceDate: input.servedDate,
        });
        const resp = comp.deadlines.find((d) => /responding/i.test(d.label));
        if (resp) responseDueDateIso = resp.dueDate;
      } catch {
        responseDueDateIso = addCalendarDaysIso(input.hearingDate, -4);
      }
    } else {
      responseDueDateIso = addBusinessDaysIso(input.servedDate, 4);
    }
    responseRuleRef = 'Ont. R. Civ. P. r. 37.10(3) (Responding Motion Record ≥4 days before hearing; Form 37B ≥5 days 2:00 p.m.)';
    defaultRiskWarning =
      'If you do not serve a Responding Motion Record (Form 4D Affidavit) and file Form 37B Confirmation, the judge may grant the moving party’s order unopposed.';
    recommendedFormTemplateId = 'on-civil-4d';
    recommendedFormTitle = 'Form 4D — Responding Affidavit + Form 37B Confirmation';
    immediateChecklist = [
      'Check the exact hearing date and courtroom / Zoom link on Page 1 of the Notice of Motion.',
      'Draft your Form 4D Responding Affidavit sticking strictly to personal-knowledge facts (no legal argument inside an affidavit).',
      'Serve your Responding Motion Record and file Form 37B Confirmation by 2:00 p.m., 5 days before the hearing.',
    ];
  } else if (kind === 'on_family_application') {
    jurisdiction = 'ca-on-scj-family';
    detectedLabel = 'Ontario Family Court Application / Motion';
    responseDueDateIso = addCalendarDaysIso(input.servedDate, 30);
    responseRuleRef = 'Ontario Family Law Rules r. 10(1) (30 days in Canada/US; 60 days outside; 4 business days for motions)';
    defaultRiskWarning =
      'Missing the 30-day Answer deadline (or 4-business-day motion deadline) allows the case to proceed as an uncontested trial without further notice.';
    recommendedFormTemplateId = 'on-family-14a';
    recommendedFormTitle = 'Form 14A Affidavit + Form 13/13.1 Financial Statement (Rule 1.2 Dual-Copy)';
    immediateChecklist = [
      'CRITICAL (Family Rule 6): Never hand special-service documents directly to your ex-partner — use an adult (18+) non-party server and Form 6B.',
      'If support or property is claimed, you MUST serve a sworn Form 13 or Form 13.1 Financial Statement.',
      'Always file permanently redacted FILING_COPY (Rule 1.2) on JSO and serve unredacted SERVICE_COPY.',
    ];
  } else if (kind === 'on_ltb_notice') {
    jurisdiction = 'ca-on-tribunals';
    detectedLabel = 'Ontario LTB Eviction Notice / Landlord Application (N4 / N5 / N12 / N13 / L1 / L2)';
    responseDueDateIso = addCalendarDaysIso(input.servedDate, 14);
    responseRuleRef = 'Residential Tenancies Act, 2006 (N4: 14d; N5: 7d void / 20d; N12: 60d; N13: 120d; LTB Evidence ≥7d before hearing)';
    defaultRiskWarning =
      'You do NOT have to move out on the termination date of an N4/N5/N12/N13 notice — ONLY an LTB eviction order enforced by the Sheriff can end a tenancy. Check the notice for fatal statutory defects immediately!';
    recommendedFormTemplateId = 'on-tribunal-ltb-t2-t6';
    recommendedFormTitle = 'Run LTB Notice-Defect Checker first (and prepare T2/T6 or LTB Hearing Evidence)';
    immediateChecklist = [
      'Open Calculators → LTB Notice Checker to check if the N4/N5/N12/N13 notice has a fatal technical defect (wrong days, wrong rental period end, missing N12 compensation).',
      'Do NOT vacate simply because a landlord gave an N-notice unless you choose to; wait for your LTB hearing.',
      'Upload your lease, rent receipts, and landlord messages into Evidence and serve hearing evidence at least 7 calendar days before your LTB hearing (Rule 19.2).',
    ];
  } else if (kind === 'on_hrto_application') {
    jurisdiction = 'ca-on-tribunals';
    detectedLabel = 'HRTO Human Rights Application (Form 1)';
    responseDueDateIso = addCalendarDaysIso(input.servedDate, 35);
    responseRuleRef = 'HRTO Rules of Procedure r. 8.1 (35 calendar days from Tribunal delivery)';
    defaultRiskWarning =
      'Failing to file Form 2 Response within 35 calendar days can result in the Tribunal deeming you to have accepted all allegations in Form 1.';
    recommendedFormTemplateId = 'on-tribunal-hrto-f2';
    recommendedFormTitle = 'HRTO Form 2 — Response to Human Rights Application';
    immediateChecklist = [
      'Check whether the most recent alleged incident is >1 year old (Ontario Human Rights Code s. 34 limitation defence).',
      'Complete HRTO Form 2 Response addressing every allegation and any accommodation steps taken.',
      'Deliver Form 2 to the Applicant and upload via Tribunals Ontario Portal with Certificate of Service.',
    ];
  } else if (kind === 'bc_notice_of_application') {
    jurisdiction = 'ca-bc-sc';
    detectedLabel = 'BC Supreme Court Notice of Application (Form 32)';
    responseDueDateIso = addBusinessDaysIso(input.servedDate, 5);
    responseRuleRef = 'BC Supreme Court Civil Rules r. 8-1(9) (5 business days; 8 business days for summary trial/judgment)';
    defaultRiskWarning =
      'Very tight 5-business-day response deadline in BC Supreme Court Chambers — prepare Form 33 Application Response (max 10 pages) and responding Form 109 Affidavit right away.';
    recommendedFormTemplateId = 'bc-sc-33';
    recommendedFormTitle = 'Form 33 — Application Response (BC Supreme Court)';
    immediateChecklist = [
      'Keep Form 33 Application Response strictly <= 10 pages (R. 8-1(10)) using Parts 1–5.',
      'Serve Form 33 + responding Form 109 Affidavit within 5 business days of receiving Form 32.',
      'Watch for BC R. 8-1(15) Application Record delivery to the registry by 4:00 p.m., 1 full business day before hearing.',
    ];
  } else if (kind === 'ab_application') {
    jurisdiction = 'ca-ab-kb';
    detectedLabel = 'Alberta Court of King’s Bench Application (Form 27)';
    responseDueDateIso = input.hearingDate
      ? addCalendarDaysIso(input.hearingDate, -2)
      : addBusinessDaysIso(input.servedDate, 3);
    responseRuleRef = 'Alberta Rules of Court, Alta Reg 124/2010 r. 6.6 (reasonable time before Chambers hearing)';
    defaultRiskWarning =
      'Regular Chambers hearings in Alberta move quickly (minimum 5 days notice) — file your responding Form 49 Affidavit and concise Brief (<=10 pp) promptly.';
    recommendedFormTemplateId = 'ab-kb-49';
    recommendedFormTitle = 'Form 49 — Responding Affidavit (Alberta King’s Bench)';
    immediateChecklist = [
      'Verify whether the matter is Regular Chambers (<=20 min) or Special Chambers.',
      'Swear and serve Form 49 Responding Affidavit with endorsed exhibits.',
      'File bookmarked PDF/A via Alberta King’s Bench Digital Filing Service.',
    ];
  } else if (kind === 'fc_judicial_review') {
    jurisdiction = 'ca-fc';
    detectedLabel = 'Federal Court Notice of Application / Motion';
    responseDueDateIso = addCalendarDaysIso(input.servedDate, 10);
    responseRuleRef = 'Federal Courts Rules, SOR/98-106 r. 305 (Notice of Appearance within 10 days; Rule 369 written motion response 10 days)';
    defaultRiskWarning =
      'Strict 10-day deadline to serve and file a Notice of Appearance (Form 305) or Rule 369 responding motion record in Federal Court.';
    recommendedFormTemplateId = 'fc-359';
    recommendedFormTitle = 'Federal Court Notice of Appearance / Responding Motion Record (<=30 lines/page)';
    immediateChecklist = [
      'Serve and file Notice of Appearance (Form 305) within 10 days.',
      'Remember Federal Court typography traps: >=12pt Times New Roman / Arial / Tahoma (NEVER Calibri), <=30 lines/page, and mandatory Paragraph 1 AI Declaration if AI assisted.',
    ];
  } else if (kind === 'qc_demande') {
    jurisdiction = 'ca-qc-cs';
    detectedLabel = 'Cour supérieure du Québec — Demande / Procédure signifiée';
    responseDueDateIso = addCalendarDaysIso(input.servedDate, 15);
    responseRuleRef = 'Code de procédure civile (C.p.c., art. 145 — Réponse dans les 15 jours de la signification)';
    defaultRiskWarning =
      'Si vous ne produisez pas votre réponse (comparution) dans les 15 jours de la signification, un jugement par défaut pourra être rendu contre vous (art. 180 C.p.c.).';
    recommendedFormTemplateId = 'qc-cs-dss';
    recommendedFormTitle = 'Réponse (art. 145 C.p.c.) & Déclaration sous serment (art. 105 C.p.c.)';
    immediateChecklist = [
      'Déposez votre réponse au greffe (GNJQ) et notifiez-la à la partie demanderesse dans les 15 jours.',
      'Numérotez vos pièces de défense D-1, D-2, D-3 (les pièces du demandeur sont P-1, P-2).',
      'Vérifiez la conformité Loi 25 (ÉFVP) avant tout recours à un modèle infonuagique.',
    ];
  } else if (kind === 'us_complaint') {
    jurisdiction = 'us-fed-frcp';
    detectedLabel = 'U.S. Federal Civil Complaint & Summons';
    responseDueDateIso = addCalendarDaysIso(input.servedDate, 21);
    responseRuleRef = 'Fed. R. Civ. P. 12(a)(1)(A)(i) (21 days after service; 60 days if service waived under Rule 4(d))';
    defaultRiskWarning =
      'Failure to file an Answer or Rule 12(b) Motion to Dismiss within 21 days risks Clerk’s Entry of Default under FRCP Rule 55.';
    recommendedFormTemplateId = 'us-fed-7b';
    recommendedFormTitle = 'FRCP Rule 12 Motion / Answer & 28 U.S.C. § 1746 Declaration';
    immediateChecklist = [
      'Check if a Rule 12(b) motion (lack of jurisdiction, improper venue, failure to state a claim) must be raised BEFORE answering.',
      'Observe Local Rule meet-and-confer requirements and FRCP Rule 5.2 redaction rules (SSN last 4, DOB year only, minor initials).',
    ];
  }

  const dueMs = Date.parse(`${responseDueDateIso}T17:00:00Z`);
  const daysFromNow = Math.ceil((dueMs - Date.now()) / 86_400_000);
  const responseDaysCount = Math.round(
    (Date.parse(`${responseDueDateIso}T00:00:00Z`) - Date.parse(`${input.servedDate}T00:00:00Z`)) / 86_400_000,
  );
  const urgencyLevel: ServedTriageResult['urgencyLevel'] =
    daysFromNow <= 5 ? 'critical' : daysFromNow <= 14 ? 'high' : 'normal';

  let savedDeadlineId: string | null = null;
  if (input.saveDeadline && matter) {
    const dl = createMatterDeadline(input.userId, matter.id, {
      title: `Response Deadline — ${detectedLabel}`,
      dueAt: dueMs,
      ruleRef: responseRuleRef.slice(0, 115),
      notes: `Auto-triaged from service date ${input.servedDate}. ${defaultRiskWarning}`.slice(0, 1500),
    });
    savedDeadlineId = dl.id;
  }

  recordLegalAudit({
    userId: input.userId,
    matterId: matter?.id ?? null,
    actor: 'user',
    action: 'legal:served_document_triaged',
    detail: { detectedKind: kind, jurisdiction, servedDate: input.servedDate, responseDueDateIso, savedDeadlineId },
  });

  return {
    detectedKind: kind,
    detectedLabel,
    jurisdiction,
    servedDate: input.servedDate,
    responseDueDateIso,
    responseDaysCount,
    responseRuleRef,
    urgencyLevel,
    defaultRiskWarning,
    recommendedFormTemplateId,
    recommendedFormTitle,
    immediateChecklist,
    savedDeadlineId,
    disclaimer:
      'Procedural information only (not legal advice). Confirm service-date counting rules (e.g., 5 extra days for mail service or statutory holidays) and seek advice from Duty Counsel / Legal Aid before your deadline expires.',
  };
}
