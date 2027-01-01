import fs from 'node:fs/promises';
import type { LegalPrivacyTier, Matter } from '../types.js';
import { updateMatterGuideProgress, type ProceedingTrack } from './case-guide.js';
import {
  addMatterParty,
  checkMatterConflicts,
  createMatter,
  createMatterDeadline,
  ensureMatterDirectories,
  getMatter,
  recordLegalAudit,
  resolveMatterFilePath,
} from './matters.js';
import { computeCourtDeadlines, getJurisdictionRulepack, localCourtIsoToUtcMs } from './rulepacks.js';

/**
 * Guided Plain-English Self-Represented Litigant (SRL) Intake Engine (`srl-intake.ts`).
 *
 * Converts plain-English answers (zero court jargon required) into:
 * - An ethically walled matter (or updates an existing matter),
 * - Populated `matter_parties` (auto-marking minors for Rule 1.2(1) redaction) + conflict check,
 * - Deterministically computed holiday-adjusted court deadlines (via `computeCourtDeadlines`),
 * - A structured `UNSWORN DRAFT` plain-English starter intake brief (`drafts/srl-intake-summary.md`)
 *   with mandatory Law Society Act s. 26.1 / non-privilege notices, and
 * - The exact recommended official court form template ID + next Case Coach step.
 */

export type SrlSituationCategory =
  | 'small_claims'
  | 'landlord_tenant'
  | 'human_rights'
  | 'civil_motion'
  | 'family'
  | 'federal_jr'
  | 'criminal_charter';

export interface SrlIntakeInput {
  userId: string;
  matterId?: string | null;
  situationCategory: SrlSituationCategory;
  jurisdictionId?: string;
  matterTitle?: string;
  courtFileNumber?: string;
  privacyTier?: LegalPrivacyTier;
  myFullName: string;
  myRole?: string;
  opposingNames: string[];
  minorNames?: string[];
  summaryPlainEnglish: string;
  reliefSought: string;
  keyEvents?: { date: string; description: string }[];
  hearingDate?: string;
  serviceDate?: string;
}

export interface SrlIntakeResult {
  ok: true;
  matter: Matter;
  createdNewMatter: boolean;
  recommendedJurisdiction: string;
  recommendedFormId: string;
  recommendedTrack: ProceedingTrack;
  partiesAdded: number;
  deadlinesAdded: number;
  conflictMatches: number;
  starterDraftRelPath: string;
  nextSteps: string[];
}

const SITUATION_DEFAULTS: Record<
  SrlSituationCategory,
  {
    jurisdictionId: string;
    track: ProceedingTrack;
    formId: string;
    proceedingType: string;
    privacyDefault: LegalPrivacyTier;
    defaultRole: string;
    opposingRole: string;
  }
> = {
  small_claims: {
    jurisdictionId: 'ca-on-small-claims',
    track: 'start_claim',
    formId: 'on-small-claims-7a',
    proceedingType: 'Small Claims Court Action (≤ $50,000)',
    privacyDefault: 'zero_retention_cloud',
    defaultRole: 'Plaintiff',
    opposingRole: 'Defendant',
  },
  landlord_tenant: {
    jurisdictionId: 'ca-on-tribunals',
    track: 'start_claim',
    formId: 'on-tribunal-ltb-t2-t6',
    proceedingType: 'Landlord and Tenant Board Application (T2 / T6)',
    privacyDefault: 'zero_retention_cloud',
    defaultRole: 'Tenant / Applicant',
    opposingRole: 'Landlord / Respondent',
  },
  human_rights: {
    jurisdictionId: 'ca-on-tribunals',
    track: 'start_claim',
    formId: 'on-tribunal-hrto-f1',
    proceedingType: 'Human Rights Tribunal of Ontario Application (Form 1)',
    privacyDefault: 'strict_local',
    defaultRole: 'Applicant',
    opposingRole: 'Respondent',
  },
  civil_motion: {
    jurisdictionId: 'ca-on-scj-civil',
    track: 'bring_motion',
    formId: 'on-civil-37a',
    proceedingType: 'Superior Court Civil Motion',
    privacyDefault: 'zero_retention_cloud',
    defaultRole: 'Moving Party',
    opposingRole: 'Responding Party',
  },
  family: {
    jurisdictionId: 'ca-on-scj-family',
    track: 'bring_motion',
    formId: 'on-family-14',
    proceedingType: 'Family Court Motion (Rule 1.2(1) Dual-Copy Redaction)',
    privacyDefault: 'strict_local',
    defaultRole: 'Applicant',
    opposingRole: 'Respondent',
  },
  federal_jr: {
    jurisdictionId: 'ca-fc',
    track: 'judicial_review',
    formId: 'fc-359',
    proceedingType: 'Federal Court Application for Judicial Review',
    privacyDefault: 'zero_retention_cloud',
    defaultRole: 'Applicant',
    opposingRole: 'Respondent',
  },
  criminal_charter: {
    jurisdictionId: 'ca-criminal',
    track: 'bring_motion',
    formId: 'ca-criminal-charter-notice',
    proceedingType: 'Criminal Charter / Pre-Trial Application (Strict Local)',
    privacyDefault: 'strict_local',
    defaultRole: 'Applicant / Accused',
    opposingRole: 'Crown / Respondent',
  },
};

function parseIsoDateMs(iso: string | undefined, jurisdictionId: string): number | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso.trim())) return null;
  const ms = localCourtIsoToUtcMs(`${iso.trim()}T17:00:00`, jurisdictionId);
  return Number.isFinite(ms) ? ms : null;
}

export async function applySrlGuidedIntake(opts: SrlIntakeInput): Promise<SrlIntakeResult> {
  const defaults = SITUATION_DEFAULTS[opts.situationCategory] ?? SITUATION_DEFAULTS.civil_motion;
  const jurisdictionId =
    opts.jurisdictionId && getJurisdictionRulepack(opts.jurisdictionId)
      ? opts.jurisdictionId
      : defaults.jurisdictionId;
  const rulepack = getJurisdictionRulepack(jurisdictionId);

  const myName = opts.myFullName.trim().slice(0, 140);
  if (myName.length < 2) {
    throw new Error('Please enter your name (at least 2 characters).');
  }
  const cleanOpposing = (opts.opposingNames ?? [])
    .map((s) => s.trim().slice(0, 140))
    .filter((s) => s.length >= 2);
  const cleanMinors = (opts.minorNames ?? [])
    .map((s) => s.trim().slice(0, 140))
    .filter((s) => s.length >= 2);

  // Run cross-matter conflict screening before creating/mutating
  const conflict = checkMatterConflicts(opts.userId, {
    matterId: opts.matterId || undefined,
    candidateParties: [
      { role: 'client', fullName: myName },
      ...cleanOpposing.map((fullName) => ({ role: 'opposing_party', fullName })),
    ],
  });

  let matter: Matter | null = null;
  let createdNewMatter = false;
  if (opts.matterId) {
    matter = getMatter(opts.userId, opts.matterId);
  }
  if (!matter) {
    const title =
      (opts.matterTitle || '').trim().slice(0, 160) ||
      `${myName} v. ${cleanOpposing[0] || 'Opposing Party'} (${rulepack?.short_name || jurisdictionId})`;
    const privacyTier: LegalPrivacyTier =
      cleanMinors.length > 0 ? 'strict_local' : opts.privacyTier || defaults.privacyDefault;

    matter = createMatter(opts.userId, {
      title,
      jurisdiction: jurisdictionId,
      courtFileNumber: opts.courtFileNumber?.trim() || undefined,
      practiceArea: defaults.proceedingType,
      workspaceMode: 'srl',
      privacyTier,
      metadata: {
        srlIntakeSummary: opts.summaryPlainEnglish.trim().slice(0, 2000),
        srlReliefSought: opts.reliefSought.trim().slice(0, 1000),
      },
    });
    createdNewMatter = true;
  }

  ensureMatterDirectories(matter.id);

  // Populate matter_parties cleanly
  let partiesAdded = 0;
  addMatterParty(opts.userId, matter.id, {
    role: 'client',
    fullName: myName,
  });
  partiesAdded += 1;

  for (const opp of cleanOpposing) {
    addMatterParty(opts.userId, matter.id, {
      role: 'opposing_party',
      fullName: opp,
    });
    partiesAdded += 1;
  }

  for (const child of cleanMinors) {
    addMatterParty(opts.userId, matter.id, {
      role: 'minor_child',
      fullName: child,
      isMinor: true,
      redactInFilings: true,
    });
    partiesAdded += 1;
  }

  // Compute deterministic court deadlines when hearing/service date supplied
  let deadlinesAdded = 0;
  if (opts.hearingDate || opts.serviceDate) {
    try {
      const calc = computeCourtDeadlines({
        jurisdictionId,
        hearingDate: opts.hearingDate?.trim() || undefined,
        serviceDate: opts.serviceDate?.trim() || undefined,
      });
      for (const dl of calc.deadlines) {
        const dueMs = parseIsoDateMs(dl.dueDate, jurisdictionId);
        if (!dueMs) continue;
        createMatterDeadline(opts.userId, matter.id, {
          title: `${dl.label}${dl.dueTime ? ` (${dl.dueTime})` : ''}`,
          dueAt: dueMs,
          ruleRef: dl.ruleRef,
          notes: dl.notes || 'Auto-computed by jurisdiction rulepack during SRL Guided Intake.',
        });
        deadlinesAdded += 1;
      }
    } catch {
      // Non-fatal if trigger date format was unsupported by rulepack
    }
  }

  // Save Case Coach track
  updateMatterGuideProgress(opts.userId, matter.id, { proceedingTrack: defaults.track });

  // Write starter plain-English intake brief into drafts/
  const eventsLines = (opts.keyEvents ?? [])
    .filter((e) => e.date?.trim() || e.description?.trim())
    .map((e) => `- **${e.date?.trim() || 'Date TBD'}:** ${e.description?.trim() || ''}`);

  const draftMd = [
    `# UNSWORN DRAFT — Plain-English Case Intake Summary`,
    '',
    `> **IMPORTANT NOTICE (Self-Represented Litigant Mode — Law Society Act, s. 26.1):**`,
    `> This document is an organizational draft prepared from your answers. It is **NOT legal advice**,`,
    `> carries **ZERO solicitor-client privilege** (AI chats and drafts may be discoverable), and MUST`,
    `> be reviewed, verified for personal knowledge, and signed/filed by you personally.`,
    '',
    `- **Matter:** ${matter.title}`,
    `- **Forum:** ${rulepack?.court_name ?? jurisdictionId} (\`${jurisdictionId}\`)`,
    `- **Court File No.:** ${matter.courtFileNumber || '[TO BE ASSIGNED BY COURT CLERK]'}`,
    `- **Your Name & Role:** ${myName} (${opts.myRole || defaults.defaultRole})`,
    `- **Other Side:** ${cleanOpposing.length ? cleanOpposing.join(', ') : '[CONFIRM NAME]'}`,
    ...(cleanMinors.length
      ? [`- **Protected Minors (Use Initials Only in Public Filings):** ${cleanMinors.length} registered in matter parties`]
      : []),
    `- **Recommended Starter Form:** \`${defaults.formId}\``,
    '',
    '## 1. What Happened (Plain-English Facts to Verify)',
    opts.summaryPlainEnglish.trim() || '[CONFIRM PERSONAL KNOWLEDGE: Describe what happened in chronological order.]',
    '',
    '## 2. Key Dates & Chronology',
    ...(eventsLines.length ? eventsLines : ['- [CONFIRM PERSONAL KNOWLEDGE: Add dates and supporting documents/exhibits.]']),
    '',
    '## 3. What You Are Asking the Court / Tribunal to Order',
    opts.reliefSought.trim() || '[SPECIFY THE EXACT ORDER OR AMOUNT REQUESTED.]',
    '',
    '## 4. Next Practical Steps',
    `1. Upload your supporting documents (contracts, receipts, texts, emails \`.eml\`, photos) in the **Evidence** tab.`,
    `2. Open **Assemble Filing / Motion Record → Official Forms** and select starter template **\`${defaults.formId}\`**.`,
    `3. Check the **Deadlines** tab for your service and filing cutoffs.`,
    `4. Review every page visually, redact any personal/minor identifiers using **Redact PDF**, attest, and file via the official court portal.`,
    '',
  ].join('\n');

  const starterDraftRelPath = 'drafts/srl-intake-summary.md';
  await fs.writeFile(resolveMatterFilePath(matter.id, starterDraftRelPath), draftMd, {
    encoding: 'utf8',
    mode: 0o600,
  });

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:srl_guided_intake_applied',
    detail: {
      situationCategory: opts.situationCategory,
      jurisdictionId,
      createdNewMatter,
      partiesAdded,
      deadlinesAdded,
      conflictMatches: conflict.matches.length,
      recommendedFormId: defaults.formId,
    },
  });

  return {
    ok: true,
    matter,
    createdNewMatter,
    recommendedJurisdiction: jurisdictionId,
    recommendedFormId: defaults.formId,
    recommendedTrack: defaults.track,
    partiesAdded,
    deadlinesAdded,
    conflictMatches: conflict.matches.length,
    starterDraftRelPath,
    nextSteps: [
      'Upload your supporting documents or .eml emails in the Evidence tab.',
      `Open Official Forms and start with template "${defaults.formId}".`,
      deadlinesAdded > 0
        ? `Review the ${deadlinesAdded} computed court deadline(s) in the Deadlines tab.`
        : 'Add your hearing or service date in the Deadlines tab once assigned.',
      'Use "Redact PDF" before filing if any document contains SINs, bank numbers, or children’s names.',
    ],
  };
}
