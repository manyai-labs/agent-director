/**
 * Extended Legal Workbench Agent Tools (`tools-extended.ts`).
 *
 * Exposes the deterministic legal engines already built in `server/src/legal/*`
 * as native `LEGAL_TOOLS` so Chief of Staff, Legal Director, and specialist legal
 * bots can invoke them directly inside chat—while preserving hard per-matter
 * ethical walls, RBAC permissions, PolicyBroker approval gates, and zero-LLM-math.
 */

import type { ToolCtx, ToolResult } from '../agent/tools.js';
import type { LegalToolDef } from './tools.js';
import {
  postFilingCheckCardToBot,
  resolveScopedMatter,
} from './tools.js';
import {
  generateMatterInvoice,
  getMatterTrustLedger,
  listMatterInvoices,
} from './billing-trust.js';
import { stampMatterExhibitsBates, type BatesPosition } from './bates.js';
import { assembleBookOfAuthorities } from './boa-bundler.js';
import { buildAffidavitOfDocuments, type PrivilegeCategory } from './affidavit-of-documents.js';
import {
  calculateChildSupportGuidelines,
  calculateCourtInterest,
  calculateOntarioEqualization,
  calculateSpousalSupportSsag,
} from './calculators.js';
import { validateOntarioLtbNotice } from './ltb-notice-checker.js';
import { triageServedDocument, type ServedDocumentKind } from './served-triage.js';
import {
  buildMatterCaseGuide,
  updateMatterGuideProgress,
  type ProceedingTrack,
} from './case-guide.js';
import { buildMatterContradictions } from './contradictions.js';
import { buildMatterCostsOutline, type CostsScale } from './costs-outline.js';
import { listCrmEngagements } from './crm-engagements.js';
import { convertLeadToMatter } from './crm-store.js';
import {
  fillOfficialCourtForm,
  getOfficialFormTemplate,
  inspectMatterFormTemplate,
  listOfficialFormTemplates,
} from './form-templates.js';
import { buildMatterHearingPrepPack } from './hearing-prep.js';
import { checkMatterAccess } from './matter-rbac.js';
import {
  addMatterParty,
  adjournMatterHearingDeadlines,
  createMatterDeadline,
  getMatterEvidence,
  getMatterFilingCheck,
  getUserLegalProfile,
  readMatterFileSafe,
  resolveMatterFilePath,
  updateMatter,
  updateMatterDeadline,
} from './matters.js';
import { transcribeOrAttachMediaExhibit } from './media-transcribe.js';
import { runExhibitOcrPipeline } from './ocr-pipeline.js';
import { previewCourtPortalPackage } from './portal-zip.js';
import {
  buildMatterEvidenceTimeline,
  listPrecedents,
  promoteToPrecedent,
} from './precedents-timeline.js';
import { redactMatterExhibitPdf, type RedactCategory } from './redactor.js';
import { computeRedlineDiff } from './redline-diff.js';
import { localCourtIsoToUtcMs } from './rulepacks.js';
import {
  applySrlGuidedIntake,
  type SrlSituationCategory,
} from './srl-intake.js';

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

function requireLawyerMode(userId: string, toolLabel: string): string | null {
  const profile = getUserLegalProfile(userId);
  if (profile.workspaceMode === 'srl') {
    return `${toolLabel} is available in Lawyer Mode only (switch from Self-Rep Mode if you are licensed counsel).`;
  }
  return null;
}

export const LEGAL_EXTENDED_TOOLS: LegalToolDef[] = [
  // ---------- 1. Deterministic Financial Calculators (Zero LLM Math) ----------
  {
    name: 'calculate_legal_financials',
    description:
      'Run deterministic Canadian legal financial calculations (ZERO LLM math): "interest" (ON CJA ss. 128-129 quarterly rates, BC, AB, QC, federal), "child_support" (Federal Guidelines SOR/97-175 1-6 children, s. 9 set-off, s. 7 expenses), or "equalization" (Ontario Family Law Act ss. 4-5 Net Family Property & Form 13.1 equalization). Always use this instead of mental arithmetic.',
    parameters: obj(
      {
        kind: {
          type: 'string',
          enum: ['interest', 'child_support', 'equalization'],
          description: 'Calculator type to run.',
        },
        principal_cad: { type: 'number' },
        start_date: { type: 'string', description: 'YYYY-MM-DD' },
        end_date: { type: 'string', description: 'YYYY-MM-DD' },
        mode: { type: 'string', enum: ['prejudgment', 'postjudgment'] },
        jurisdiction: { type: 'string' },
        non_pecuniary_personal_injury: { type: 'boolean' },
        custom_annual_rate_pct: { type: 'number' },
        payor_annual_income_cad: { type: 'number' },
        recipient_annual_income_cad: { type: 'number' },
        number_of_children: { type: 'number' },
        province: { type: 'string', enum: ['ON', 'BC', 'AB', 'QC'] },
        shared_parenting: { type: 'boolean' },
        annual_section7_expenses_cad: { type: 'number' },
        spouse_a: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            valuationDateAssetsCad: { type: 'number' },
            valuationDateDebtsCad: { type: 'number' },
            dateOfMarriageNetAssetsExclMatrimonialHomeCad: { type: 'number' },
            excludedPropertyCad: { type: 'number' },
          },
        },
        spouse_b: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            valuationDateAssetsCad: { type: 'number' },
            valuationDateDebtsCad: { type: 'number' },
            dateOfMarriageNetAssetsExclMatrimonialHomeCad: { type: 'number' },
            excludedPropertyCad: { type: 'number' },
          },
        },
      },
      ['kind'],
    ),
    activity: 'working',
    label: 'Running legal calculator',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        const kind = String(a?.kind ?? '').trim();
        if (kind === 'interest') {
          const result = calculateCourtInterest({
            principalCad: Number(a?.principal_cad ?? 0),
            startDate: String(a?.start_date ?? ''),
            endDate: String(a?.end_date ?? ''),
            mode: a?.mode === 'postjudgment' ? 'postjudgment' : 'prejudgment',
            jurisdiction: String(a?.jurisdiction || matter?.jurisdiction || 'ca-on-scj-civil'),
            nonPecuniaryPersonalInjury: Boolean(a?.non_pecuniary_personal_injury),
            customAnnualRatePct:
              typeof a?.custom_annual_rate_pct === 'number' ? a.custom_annual_rate_pct : undefined,
          });
          return {
            output: JSON.stringify({ ok: true, kind, result }),
            summary: `Interest: $${result.interestAccruedCad.toFixed(2)} (${result.annualRatePct}% over ${result.daysElapsed}d)`,
          };
        }
        if (kind === 'child_support') {
          const result = calculateChildSupportGuidelines({
            payorAnnualIncomeCad: Number(a?.payor_annual_income_cad ?? 0),
            recipientAnnualIncomeCad: Number(a?.recipient_annual_income_cad ?? 0),
            numberOfChildren: Number(a?.number_of_children ?? 1),
            province: (a?.province || 'ON') as 'ON' | 'BC' | 'AB' | 'QC',
            sharedParenting: Boolean(a?.shared_parenting),
            annualSection7ExpensesCad: Number(a?.annual_section7_expenses_cad ?? 0),
          });
          return {
            output: JSON.stringify({ ok: true, kind, result }),
            summary: `Child Support: $${result.totalEstimatedMonthlyCad.toFixed(2)}/mo (${result.province})`,
          };
        }
        if (kind === 'equalization') {
          if (!a?.spouse_a || !a?.spouse_b) {
            return { output: JSON.stringify({ ok: false, error: 'spouse_a and spouse_b objects are required for equalization.' }) };
          }
          const result = calculateOntarioEqualization({
            spouseA: {
              name: String(a.spouse_a.name ?? 'Spouse A'),
              valuationDateAssetsCad: Number(a.spouse_a.valuationDateAssetsCad ?? 0),
              valuationDateDebtsCad: Number(a.spouse_a.valuationDateDebtsCad ?? 0),
              dateOfMarriageNetAssetsExclMatrimonialHomeCad: Number(
                a.spouse_a.dateOfMarriageNetAssetsExclMatrimonialHomeCad ?? 0,
              ),
              excludedPropertyCad: Number(a.spouse_a.excludedPropertyCad ?? 0),
            },
            spouseB: {
              name: String(a.spouse_b.name ?? 'Spouse B'),
              valuationDateAssetsCad: Number(a.spouse_b.valuationDateAssetsCad ?? 0),
              valuationDateDebtsCad: Number(a.spouse_b.valuationDateDebtsCad ?? 0),
              dateOfMarriageNetAssetsExclMatrimonialHomeCad: Number(
                a.spouse_b.dateOfMarriageNetAssetsExclMatrimonialHomeCad ?? 0,
              ),
              excludedPropertyCad: Number(a.spouse_b.excludedPropertyCad ?? 0),
            },
          });
          return {
            output: JSON.stringify({ ok: true, kind, result }),
            summary: `Equalization: $${result.equalizationPaymentCad.toFixed(2)}`,
          };
        }
        return { output: JSON.stringify({ ok: false, error: `Unknown calculator kind "${kind}".` }) };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },

  // ---------- 2–4. Official Government Court Forms ----------
  {
    name: 'list_official_forms',
    description:
      'List built-in official court & tribunal form templates (Ontario Civil/Family/Small Claims/LTB/HRTO, BC, AB, Federal Court, Quebec, Criminal, US FRCP) with their template IDs, field schemas, rule refs, and official government URLs.',
    parameters: obj({
      jurisdiction: { type: 'string', description: 'Optional jurisdiction ID (defaults to active matter jurisdiction).' },
    }),
    activity: 'working',
    label: 'Listing official court forms',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        const jur = typeof a?.jurisdiction === 'string' && a.jurisdiction.trim()
          ? a.jurisdiction.trim()
          : matter?.jurisdiction;
        const forms = listOfficialFormTemplates(jur).map((f) => ({
          id: f.id,
          jurisdiction: f.jurisdiction,
          formCode: f.formCode,
          title: f.title,
          ruleRef: f.ruleRef,
          documentType: f.documentType,
          officialSourceUrl: f.officialSourceUrl,
          requiredFields: f.fields.filter((x) => x.required).map((x) => ({ id: x.id, label: x.label, type: x.type })),
          optionalFields: f.fields.filter((x) => !x.required).map((x) => ({ id: x.id, label: x.label, type: x.type })),
        }));
        return {
          output: JSON.stringify({ ok: true, jurisdiction: jur ?? 'all', count: forms.length, forms }),
          summary: `Listed ${forms.length} official form(s)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'inspect_official_form',
    description:
      'Inspect a built-in official form template (by `template_id`) OR an uploaded government fillable AcroForm PDF / `.docx` template (by `evidence_id` in the active matter) to obtain exact fillable field IDs, types, and options before calling `fill_official_form`.',
    parameters: obj({
      template_id: { type: 'string', description: 'Built-in template ID from list_official_forms.' },
      evidence_id: { type: 'string', description: 'Uploaded PDF/DOCX evidence ID inside the active matter.' },
    }),
    activity: 'working',
    label: 'Inspecting court form fields',
    impl: async (a, ctx) => {
      try {
        if (typeof a?.template_id === 'string' && a.template_id.trim()) {
          const tpl = getOfficialFormTemplate(a.template_id.trim());
          if (!tpl) return { output: JSON.stringify({ ok: false, error: `Template "${a.template_id}" not found.` }) };
          return {
            output: JSON.stringify({ ok: true, mode: 'builtin_template', template: tpl }),
            summary: `Inspected ${tpl.formCode} (${tpl.fields.length} fields)`,
          };
        }
        if (typeof a?.evidence_id === 'string' && a.evidence_id.trim()) {
          const matter = resolveScopedMatter(ctx);
          if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required to inspect an uploaded form.' }) };
          const inspected = await inspectMatterFormTemplate(ctx.userId, matter.id, a.evidence_id.trim());
          return {
            output: JSON.stringify({ ok: true, mode: 'uploaded_template', inspected }),
            summary: `Inspected uploaded form (${inspected.fieldCount} fields)`,
          };
        }
        return { output: JSON.stringify({ ok: false, error: 'Provide either template_id or evidence_id.' }) };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'fill_official_form',
    description:
      'Fill a built-in official court form (`template_id`) OR an uploaded government AcroForm PDF / `.docx` template (`evidence_id`), flatten to archival PDF/A-2b, run the 3-layer Pre-Filing Validator, and post a FilingCheckCard in chat for human inspection & attestation.',
    parameters: obj(
      {
        template_id: { type: 'string', description: 'Built-in template ID (mutually exclusive with evidence_id).' },
        evidence_id: { type: 'string', description: 'Uploaded PDF/DOCX evidence ID (mutually exclusive with template_id).' },
        title: { type: 'string', description: 'Optional filing document title.' },
        values: { type: 'object', description: 'Map of field ID -> value matching inspect_official_form.' },
        ai_used: { type: 'boolean', description: 'Whether AI assisted in drafting (default true).' },
      },
      ['values'],
    ),
    activity: 'drafting_file',
    label: 'Filling official court form',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'draft_filing');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };

        const res = await fillOfficialCourtForm({
          userId: ctx.userId,
          matterId: matter.id,
          templateId: typeof a?.template_id === 'string' && a.template_id.trim() ? a.template_id.trim() : undefined,
          evidenceId: typeof a?.evidence_id === 'string' && a.evidence_id.trim() ? a.evidence_id.trim() : undefined,
          title: typeof a?.title === 'string' ? a.title.trim() : undefined,
          values: (a?.values && typeof a.values === 'object' ? a.values : {}) as Record<string, unknown>,
          aiUsed: a?.ai_used !== false,
        });

        const stored = getMatterFilingCheck(matter.id, res.filingCheck.id);
        if (stored) {
          postFilingCheckCardToBot(ctx.botId, ctx.userId, stored, []);
        }
        return {
          output: JSON.stringify({
            ok: true,
            mode: res.mode,
            filingCheckId: res.filingCheck.id,
            verdict: res.filingCheck.verdict,
            formCode: res.filingCheck.formCode,
            filledFields: res.filledFields,
            flattened: res.flattened ?? true,
            isPdfA: res.isPdfA ?? true,
            note: 'FilingCheckCard posted to chat. Human visual inspection and attestation are required before export.',
          }),
          summary: `Filled ${res.filingCheck.formCode} (${res.filingCheck.verdict.toUpperCase()})`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },

  // ---------- 5–6. Step-by-Step Case Coach ----------
  {
    name: 'get_case_guide',
    description:
      'Retrieve the live state-aware 8-step Case Coach guide for the active matter (completed steps, blockers, recommended next step, court portal links, proceeding track, and plain-English glossary).',
    parameters: obj({}),
    activity: 'working',
    label: 'Loading step-by-step case guide',
    impl: async (_a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const guide = buildMatterCaseGuide(ctx.userId, matter.id);
        if (!guide) return { output: JSON.stringify({ ok: false, error: 'Could not build case guide.' }) };
        return {
          output: JSON.stringify({ ok: true, guide }),
          summary: `Case Guide: ${guide.completedCount}/${guide.totalCount} (${guide.percentComplete}%)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'update_case_guide_step',
    description:
      'Update the active matter’s Case Coach proceeding track (`bring_motion`, `respond_motion`, `start_claim`, `defend_claim`, `judicial_review`, `appeal`) or mark off-app real-world checklist steps (`commission`, `serve`, `file_portal`) as done/undone.',
    parameters: obj({
      proceeding_track: {
        type: 'string',
        enum: ['bring_motion', 'respond_motion', 'start_claim', 'defend_claim', 'judicial_review', 'appeal'],
      },
      manual_steps: {
        type: 'object',
        properties: {
          commission: { type: 'boolean' },
          serve: { type: 'boolean' },
          file_portal: { type: 'boolean' },
        },
      },
    }),
    activity: 'working',
    label: 'Updating case guide progress',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'write_evidence');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };

        const updated = updateMatterGuideProgress(ctx.userId, matter.id, {
          proceedingTrack: a?.proceeding_track as ProceedingTrack | undefined,
          manualSteps: a?.manual_steps && typeof a.manual_steps === 'object' ? a.manual_steps : undefined,
        });
        if (!updated) return { output: JSON.stringify({ ok: false, error: 'Matter not found.' }) };
        return {
          output: JSON.stringify({
            ok: true,
            proceedingTrack: updated.proceedingTrack,
            completedCount: updated.completedCount,
            totalCount: updated.totalCount,
            percentComplete: updated.percentComplete,
            nextStepId: updated.nextStepId,
          }),
          summary: `Guide updated (${updated.percentComplete}% complete)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },

  // ---------- 7–8. Scrubbed Firm Precedent Library ----------
  {
    name: 'search_firm_precedents',
    description:
      'Search the user’s PII-scrubbed Firm Precedent Library for reusable motion, factum, affidavit, or letter templates (safe cross-matter because R. 30.1 discovery, Crown disclosure, publication-banned exhibits, and client identifiers are strictly excluded/scrubbed).',
    parameters: obj({
      query: { type: 'string', description: 'Optional keyword search.' },
      jurisdiction: { type: 'string', description: 'Optional jurisdiction filter.' },
      category: { type: 'string', description: 'Optional category (e.g., motion, factum, affidavit, letter).' },
    }),
    activity: 'working',
    label: 'Searching firm precedents',
    impl: async (a, ctx) => {
      try {
        const list = listPrecedents(ctx.userId, {
          query: typeof a?.query === 'string' ? a.query : undefined,
          jurisdiction: typeof a?.jurisdiction === 'string' ? a.jurisdiction : undefined,
          category: typeof a?.category === 'string' ? a.category : undefined,
        });
        return {
          output: JSON.stringify({
            ok: true,
            count: list.length,
            precedents: list.slice(0, 25).map((p) => ({
              id: p.id,
              title: p.title,
              category: p.category,
              jurisdiction: p.jurisdiction,
              formCode: p.formCode,
              tags: p.tags,
              bodyPreview: p.bodyMarkdown.slice(0, 1200),
            })),
          }),
          summary: `Found ${list.length} firm precedent(s)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'promote_to_precedent',
    description:
      'Promote a client-originated draft or exhibit into the PII-scrubbed Firm Precedent Library. Deterministically scrubs all client names, SINs, emails, and file numbers, and HARD-BLOCKS opposing discovery (R. 30.1), Crown disclosure, and active publication-banned exhibits.',
    parameters: obj(
      {
        title: { type: 'string', description: 'Precedent template title.' },
        category: { type: 'string', description: 'Category (motion, factum, affidavit, letter, clause).' },
        form_code: { type: 'string', description: 'Optional court form code.' },
        evidence_id: { type: 'string', description: 'Optional client-provided exhibit ID to promote.' },
        raw_text: { type: 'string', description: 'Optional draft text to scrub and save.' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      ['title'],
    ),
    activity: 'drafting_file',
    label: 'Promoting scrubbed precedent',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        const res = promoteToPrecedent({
          userId: ctx.userId,
          title: String(a.title).trim(),
          category: typeof a?.category === 'string' ? a.category : undefined,
          jurisdiction: matter?.jurisdiction,
          formCode: typeof a?.form_code === 'string' ? a.form_code : undefined,
          matterId: matter?.id ?? null,
          evidenceId: typeof a?.evidence_id === 'string' ? a.evidence_id.trim() : null,
          rawText: typeof a?.raw_text === 'string' ? a.raw_text : undefined,
          tags: Array.isArray(a?.tags) ? a.tags.map(String) : undefined,
        });
        return {
          output: JSON.stringify({
            ok: true,
            precedentId: res.precedent.id,
            title: res.precedent.title,
            scrubbedCount: res.scrub.replacementsCount,
            scrubbedCategories: res.scrub.redactedCategories,
          }),
          summary: `Promoted precedent "${res.precedent.title}" (${res.scrub.replacementsCount} identifier(s) scrubbed)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },

  // ---------- 9–13. Evidence Timeline, Contradictions, Hearing Prep, Costs, Redline ----------
  {
    name: 'build_evidence_timeline',
    description:
      'Deterministically extract a chronological event timeline from the active matter’s OCR-processed exhibits, emails (.eml/.msg), chat logs, and deadlines, with source exhibit & page citations.',
    parameters: obj({
      limit: { type: 'number', description: 'Max events to return (default 80, max 200).' },
    }),
    activity: 'working',
    label: 'Building evidence chronology',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const tl = buildMatterEvidenceTimeline(ctx.userId, matter.id);
        if (!tl) return { output: JSON.stringify({ ok: false, error: 'Matter not found.' }) };
        const lim = Math.min(200, Math.max(10, Number(a?.limit) || 80));
        return {
          output: JSON.stringify({
            ok: true,
            totalEvents: tl.events.length,
            events: tl.events.slice(0, lim),
          }),
          summary: `Extracted ${tl.events.length} chronological event(s)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'find_contradictions',
    description:
      'Run the deterministic Contradiction & Impeachment Matrix across all exhibits and drafts in the active matter to detect conflicting dollar amounts, conflicting dates, affirmative-vs-denial polarity clashes, and referenced-but-missing exhibits.',
    parameters: obj({}),
    activity: 'working',
    label: 'Running contradiction matrix',
    impl: async (_a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const report = buildMatterContradictions(ctx.userId, matter.id);
        return {
          output: JSON.stringify({ ok: true, report }),
          summary: `Found ${report.findings.length} contradiction(s) & ${report.missingExhibits.length} missing exhibit gap(s)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'generate_hearing_prep',
    description:
      'Generate a complete, matter-scoped Hearing Prep Pack: time-boxed oral argument roadmap, Commit->Confront cross-examination impeachment scripts from detected contradictions, verified-only authorities bench card, exhibit index, and upcoming deadlines.',
    parameters: obj({
      time_budget_minutes: { type: 'number', description: 'Oral argument duration in minutes (default 30, range 10-240).' },
    }),
    activity: 'drafting_file',
    label: 'Building hearing prep pack',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const pack = buildMatterHearingPrepPack(ctx.userId, matter.id, {
          timeBudgetMinutes: typeof a?.time_budget_minutes === 'number' ? a.time_budget_minutes : 30,
        });
        return {
          output: JSON.stringify({ ok: true, pack }),
          summary: `Hearing Prep (${pack.timeBudgetMinutes}m): ${pack.oralOutline.length} sections, ${pack.crossExamScripts.length} cross-exam scripts`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'generate_costs_outline',
    description:
      'Generate a deterministic Ontario Rule 57.01 / Form 57B Costs Outline & Bill of Costs across Partial (60%), Substantial (90%), and Full (100%) indemnity scales plus taxable/non-taxable disbursements and HST.',
    parameters: obj({
      hourly_rate_cad: { type: 'number', description: 'Hourly rate in CAD (default 350; SRLs may set 0 or reference Fong v. Chan).' },
      scale: { type: 'string', enum: ['partial', 'substantial', 'full'] },
      hst_rate: { type: 'number', description: 'Tax rate decimal (e.g., 0.13 for Ontario HST).' },
      party_seeking: { type: 'string' },
      counsel_name: { type: 'string' },
      year_of_call: { type: 'string' },
      offer_to_settle_note: { type: 'string' },
      disbursements: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            amountCad: { type: 'number' },
            taxable: { type: 'boolean' },
          },
          required: ['description', 'amountCad'],
        },
      },
    }),
    activity: 'working',
    label: 'Calculating Form 57B Costs Outline',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const pack = buildMatterCostsOutline({
          userId: ctx.userId,
          matterId: matter.id,
          hourlyRateCad: typeof a?.hourly_rate_cad === 'number' ? a.hourly_rate_cad : undefined,
          scale: (a?.scale as CostsScale | undefined) ?? 'partial',
          hstRate: typeof a?.hst_rate === 'number' ? a.hst_rate : undefined,
          partySeeking: typeof a?.party_seeking === 'string' ? a.party_seeking : undefined,
          counselName: typeof a?.counsel_name === 'string' ? a.counsel_name : undefined,
          yearOfCall: typeof a?.year_of_call === 'string' ? a.year_of_call : undefined,
          offerToSettleNote: typeof a?.offer_to_settle_note === 'string' ? a.offer_to_settle_note : undefined,
          disbursements: Array.isArray(a?.disbursements) ? a.disbursements : undefined,
        });
        return {
          output: JSON.stringify({ ok: true, pack }),
          summary: `Costs Outline: Partial $${pack.scales.partial.grandTotalCad.toFixed(2)} / Substantial $${pack.scales.substantial.grandTotalCad.toFixed(2)}`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'diff_document_versions',
    description:
      'Compare two versions of a court draft, settlement agreement, or order (supply raw text OR matter-relative draft paths like `drafts/v1.md` and `drafts/v2.md`) and return structured word/line redline statistics and changed hunks.',
    parameters: obj({
      title: { type: 'string' },
      original_label: { type: 'string' },
      revised_label: { type: 'string' },
      original_text: { type: 'string' },
      revised_text: { type: 'string' },
      original_rel_path: { type: 'string', description: 'Optional matter-relative path to read original text.' },
      revised_rel_path: { type: 'string', description: 'Optional matter-relative path to read revised text.' },
    }),
    activity: 'working',
    label: 'Computing legal redline diff',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        let originalText = typeof a?.original_text === 'string' ? a.original_text : '';
        let revisedText = typeof a?.revised_text === 'string' ? a.revised_text : '';

        if (!originalText && typeof a?.original_rel_path === 'string' && a.original_rel_path.trim()) {
          if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required to read relative file paths.' }) };
          const f = await readMatterFileSafe(matter.id, a.original_rel_path.trim(), 200_000);
          originalText = f.content;
        }
        if (!revisedText && typeof a?.revised_rel_path === 'string' && a.revised_rel_path.trim()) {
          if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required to read relative file paths.' }) };
          const f = await readMatterFileSafe(matter.id, a.revised_rel_path.trim(), 200_000);
          revisedText = f.content;
        }
        if (!originalText && !revisedText) {
          return { output: JSON.stringify({ ok: false, error: 'Provide original_text/revised_text or matter-relative paths.' }) };
        }
        const diff = computeRedlineDiff({
          title: typeof a?.title === 'string' ? a.title : 'Legal Redline Comparison',
          originalLabel: typeof a?.original_label === 'string' ? a.original_label : (a?.original_rel_path || 'Original'),
          revisedLabel: typeof a?.revised_label === 'string' ? a.revised_label : (a?.revised_rel_path || 'Revised'),
          originalText,
          revisedText,
        });
        const changedLines = diff.lines.filter((l) => l.kind !== 'equal').slice(0, 120);
        return {
          output: JSON.stringify({ ok: true, title: diff.title, stats: diff.stats, changedLines }),
          summary: `Redline: +${diff.stats.addedLines}/-${diff.stats.removedLines}/~${diff.stats.modifiedLines} lines`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },

  // ---------- 14–17. Destructive PDF Redaction, Bates Stamping, OCR, Audio/Video Transcription ----------
  {
    name: 'redact_exhibit_pdf',
    description:
      'Permanently destructively raster-redact PII (SIN, OHIP, RAMQ, SSN, credit card, bank account, email, phone, DOB, matter minor/protected names) and/or custom terms from a PDF exhibit in the active matter. Verifies zero surviving text via `pdftotext`, preserves the immutable `0444` SERVICE_COPY, and posts a FilingCheckCard.',
    parameters: obj(
      {
        evidence_id: { type: 'string', description: 'PDF exhibit evidence ID inside the active matter.' },
        auto_detect: {
          type: 'array',
          items: { type: 'string', enum: ['sin', 'ohip', 'credit_card', 'account', 'email', 'phone', 'dob', 'postal_code'] },
        },
        custom_terms: { type: 'array', items: { type: 'string' }, description: 'Extra literal terms/names to black out.' },
        include_matter_minors_and_parties: { type: 'boolean', description: 'Automatically black out protected/minor party names (default true).' },
        dpi: { type: 'number', description: 'Rasterization DPI (150-300, default 200).' },
      },
      ['evidence_id'],
    ),
    activity: 'drafting_file',
    label: 'Redacting PDF exhibit',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'draft_filing');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };

        const res = await redactMatterExhibitPdf({
          userId: ctx.userId,
          matterId: matter.id,
          evidenceId: String(a.evidence_id).trim(),
          autoDetect: Array.isArray(a?.auto_detect) ? (a.auto_detect as RedactCategory[]) : undefined,
          customTerms: Array.isArray(a?.custom_terms) ? a.custom_terms.map(String) : undefined,
          includeMatterMinorsAndParties: a?.include_matter_minors_and_parties !== false,
          dpi: typeof a?.dpi === 'number' ? a.dpi : undefined,
        });
        const stored = getMatterFilingCheck(matter.id, res.filingCheckId);
        if (stored) postFilingCheckCardToBot(ctx.botId, ctx.userId, stored, []);

        return {
          output: JSON.stringify({
            ok: true,
            filingCheckId: res.filingCheckId,
            receipt: res.receipt,
          }),
          summary: `Redacted ${res.receipt.redactionCount} hit(s) across ${res.receipt.pagesRedacted.length} page(s) (zero-leak: ${res.receipt.verifiedZeroLeak})`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'bates_stamp_exhibits',
    description:
      'Stamp sequential Bates numbers onto PDF exhibits in the active matter (preserving immutable `0444` originals), generating stamped PDFs, `00_Bates_Index.csv`, an optional merged PDF/A production, and a downloadable ZIP.',
    parameters: obj({
      evidence_ids: { type: 'array', items: { type: 'string' }, description: 'Optional ordered subset of PDF evidence IDs (defaults to all PDF exhibits).' },
      prefix: { type: 'string', description: 'Bates prefix (e.g., "PLF-", "DEF-", "DISC-").' },
      start_number: { type: 'number', description: 'Starting sequential number (default 1).' },
      pad_width: { type: 'number', description: 'Zero-padding digits (default 6).' },
      position: { type: 'string', enum: ['bottom-right', 'bottom-center', 'top-right'] },
      include_merged_pdf: { type: 'boolean' },
    }),
    activity: 'drafting_file',
    label: 'Bates-stamping exhibits',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'draft_filing');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };

        const res = await stampMatterExhibitsBates({
          userId: ctx.userId,
          matterId: matter.id,
          evidenceIds: Array.isArray(a?.evidence_ids) ? a.evidence_ids.map(String) : undefined,
          prefix: typeof a?.prefix === 'string' ? a.prefix : undefined,
          startNumber: typeof a?.start_number === 'number' ? a.start_number : undefined,
          padWidth: typeof a?.pad_width === 'number' ? a.pad_width : undefined,
          position: (a?.position as BatesPosition | undefined) ?? 'bottom-right',
          includeMergedPdf: a?.include_merged_pdf !== false,
        });
        return {
          output: JSON.stringify({
            ok: true,
            batchId: res.batchId,
            range: `${res.startBates} – ${res.endBates}`,
            exhibitCount: res.exhibitCount,
            totalPages: res.totalPages,
            originalsIntact: res.originalsIntact,
            indexCsvRelPath: res.indexCsvRelPath,
            mergedPdfRelPath: res.mergedPdfRelPath,
            zipRelPath: res.zipRelPath,
            downloadZipUrl: `/api/legal/matters/${matter.id}/bates/${res.batchId}/download?file=zip`,
          }),
          summary: `Bates stamped ${res.startBates}–${res.endBates} (${res.totalPages} pp)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'ocr_evidence',
    description:
      'Run the offline 300 DPI OCR pipeline on a PDF or image exhibit in the active matter (preserving the immutable `0444` original), making scanned exhibits searchable for Timeline, Contradictions, and full-text reading.',
    parameters: obj(
      {
        evidence_id: { type: 'string', description: 'Evidence ID inside the active matter.' },
        force_ocr: { type: 'boolean', description: 'Re-run OCR even if text layer exists.' },
        lang: { type: 'string', description: 'Tesseract language code (default "eng").' },
      },
      ['evidence_id'],
    ),
    activity: 'working',
    label: 'Running offline OCR',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'write_evidence');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };

        const ev = getMatterEvidence(matter.id, String(a.evidence_id).trim());
        if (!ev) return { output: JSON.stringify({ ok: false, error: 'Exhibit not found in active matter.' }) };

        const res = await runExhibitOcrPipeline({
          matterId: matter.id,
          evidenceId: ev.id,
          originalAbsPath: resolveMatterFilePath(matter.id, ev.relPath),
          mimeType: ev.mimeType,
          forceOcr: Boolean(a?.force_ocr),
          lang: typeof a?.lang === 'string' && a.lang.trim() ? a.lang.trim() : undefined,
        });
        return {
          output: JSON.stringify({ ok: true, result: res }),
          summary: `OCR complete (${res.pageCount ?? '?'} pp, ${res.textChars ?? 0} chars)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'transcribe_media_evidence',
    description:
      'Transcribe an audio or video exhibit in the active matter offline using local Whisper (strict_local-safe, never cloud) OR attach a human-verified manual transcript into `evidence/ocr/` so it feeds Timeline and Contradictions.',
    parameters: obj(
      {
        evidence_id: { type: 'string', description: 'Audio/video exhibit ID inside the active matter.' },
        language: { type: 'string', description: 'Optional language hint (e.g., "en", "fr").' },
        manual_transcript: { type: 'string', description: 'Optional verified transcript text to attach directly.' },
      },
      ['evidence_id'],
    ),
    activity: 'working',
    label: 'Transcribing media exhibit',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'write_evidence');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };

        const ev = getMatterEvidence(matter.id, String(a.evidence_id).trim());
        if (!ev) return { output: JSON.stringify({ ok: false, error: 'Exhibit not found in active matter.' }) };

        const res = await transcribeOrAttachMediaExhibit({
          userId: ctx.userId,
          matterId: matter.id,
          evidence: ev,
          language: typeof a?.language === 'string' ? a.language : undefined,
          manualTranscript: typeof a?.manual_transcript === 'string' ? a.manual_transcript : undefined,
        });
        return {
          output: JSON.stringify(res),
          summary: res.ok
            ? `Transcribed via ${res.engine} (${res.transcriptChars} chars)`
            : `Transcription unavailable: ${res.warning ?? 'install local whisper or paste transcript'}`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },

  // ---------- 18–19. By-Law 9 Trust & Billing (Lawyer Mode) ----------
  {
    name: 'get_trust_and_billing_summary',
    description:
      'Read the active matter’s LSO By-Law 9 Trust Retainer balance, recent trust transactions, and issued Statements of Account (Lawyer Mode only).',
    parameters: obj({}),
    activity: 'working',
    label: 'Reading trust & billing summary',
    impl: async (_a, ctx) => {
      try {
        const blocked = requireLawyerMode(ctx.userId, 'Trust & billing summary');
        if (blocked) return { output: JSON.stringify({ ok: false, error: blocked }) };
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'read');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };

        const ledger = getMatterTrustLedger(ctx.userId, matter.id);
        const invoices = listMatterInvoices(ctx.userId, matter.id);
        return {
          output: JSON.stringify({
            ok: true,
            currentBalanceCad: ledger.currentBalanceCad,
            totalDepositsCad: Number((ledger.totalDepositsCents / 100).toFixed(2)),
            totalWithdrawalsCad: Number((ledger.totalWithdrawalsCents / 100).toFixed(2)),
            recentEntries: ledger.entries.slice(-15),
            invoiceCount: invoices.length,
            invoices: invoices.slice(0, 10).map((inv) => ({
              id: inv.id,
              invoiceNumber: inv.invoiceNumber,
              issueDate: inv.issueDate,
              dueDate: inv.dueDate,
              totalCad: Number((inv.totalCents / 100).toFixed(2)),
              balanceDueCad: Number((inv.balanceDueCents / 100).toFixed(2)),
              status: inv.status,
            })),
          }),
          summary: `Trust $${ledger.currentBalanceCad.toFixed(2)} · ${invoices.length} invoice(s)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'draft_matter_invoice',
    description:
      'Generate a deterministic Legal Statement of Account invoice from the active matter’s billable time entries and disbursements (Lawyer Mode only; optionally applies available By-Law 9 trust balance).',
    parameters: obj({
      hourly_rate_cad: { type: 'number', description: 'Hourly rate in CAD (default 350).' },
      hst_rate: { type: 'number', description: 'Optional tax rate decimal override (auto-defaults by province).' },
      client_name: { type: 'string' },
      counsel_name: { type: 'string' },
      due_days: { type: 'number', description: 'Net payment days (default 30).' },
      apply_from_trust: { type: 'boolean', description: 'Apply available trust retainer toward balance (default false).' },
      notes: { type: 'string' },
      disbursements: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            amountCad: { type: 'number' },
            taxable: { type: 'boolean' },
          },
          required: ['description', 'amountCad'],
        },
      },
    }),
    activity: 'drafting_file',
    label: 'Drafting legal invoice',
    impl: async (a, ctx) => {
      try {
        const blocked = requireLawyerMode(ctx.userId, 'Drafting legal invoices');
        if (blocked) return { output: JSON.stringify({ ok: false, error: blocked }) };
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'manage_billing');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };

        const inv = generateMatterInvoice({
          userId: ctx.userId,
          matterId: matter.id,
          hourlyRateCad: typeof a?.hourly_rate_cad === 'number' ? a.hourly_rate_cad : undefined,
          hstRate: typeof a?.hst_rate === 'number' ? a.hst_rate : undefined,
          clientName: typeof a?.client_name === 'string' ? a.client_name : undefined,
          counselName: typeof a?.counsel_name === 'string' ? a.counsel_name : undefined,
          dueDays: typeof a?.due_days === 'number' ? a.due_days : undefined,
          applyFromTrust: Boolean(a?.apply_from_trust),
          notes: typeof a?.notes === 'string' ? a.notes : undefined,
          disbursements: Array.isArray(a?.disbursements) ? a.disbursements : undefined,
        });
        return {
          output: JSON.stringify({
            ok: true,
            invoice: inv,
            pdfUrl: `/api/legal/matters/${matter.id}/invoices/${inv.id}/export?format=pdf`,
            docxUrl: `/api/legal/matters/${matter.id}/invoices/${inv.id}/export?format=docx`,
          }),
          summary: `Issued ${inv.invoiceNumber} ($${(inv.totalCents / 100).toFixed(2)})`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },

  // ---------- 20. Guided Plain-English SRL Intake ----------
  {
    name: 'apply_srl_guided_intake',
    description:
      'Set up or populate a Self-Represented Litigant (SRL) case folder from plain-English facts: creates/updates the isolated matter, adds parties & auto-flags minors for Rule 1.2(1) redaction, computes holiday-adjusted deadlines, and writes a starter plain-English intake brief.',
    parameters: obj(
      {
        situation_category: {
          type: 'string',
          enum: [
            'small_claims',
            'landlord_tenant',
            'human_rights',
            'civil_motion',
            'family',
            'federal_jr',
            'criminal_charter',
          ],
        },
        jurisdiction_id: { type: 'string' },
        court_file_number: { type: 'string' },
        my_full_name: { type: 'string' },
        my_role: { type: 'string' },
        opposing_names: { type: 'array', items: { type: 'string' } },
        minor_names: { type: 'array', items: { type: 'string' } },
        summary_plain_english: { type: 'string' },
        relief_sought: { type: 'string' },
        hearing_date: { type: 'string', description: 'Optional YYYY-MM-DD' },
        service_date: { type: 'string', description: 'Optional YYYY-MM-DD' },
        key_events: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              date: { type: 'string' },
              description: { type: 'string' },
            },
          },
        },
      },
      ['situation_category', 'my_full_name', 'opposing_names', 'summary_plain_english', 'relief_sought'],
    ),
    activity: 'drafting_file',
    label: 'Applying guided SRL intake',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        const res = await applySrlGuidedIntake({
          userId: ctx.userId,
          matterId: matter?.id ?? null,
          situationCategory: String(a.situation_category) as SrlSituationCategory,
          jurisdictionId: typeof a?.jurisdiction_id === 'string' ? a.jurisdiction_id : undefined,
          courtFileNumber: typeof a?.court_file_number === 'string' ? a.court_file_number : undefined,
          myFullName: String(a.my_full_name).trim(),
          myRole: typeof a?.my_role === 'string' ? a.my_role : undefined,
          opposingNames: Array.isArray(a.opposing_names) ? a.opposing_names.map(String) : [],
          minorNames: Array.isArray(a?.minor_names) ? a.minor_names.map(String) : undefined,
          summaryPlainEnglish: String(a.summary_plain_english),
          reliefSought: String(a.relief_sought),
          hearingDate: typeof a?.hearing_date === 'string' ? a.hearing_date : undefined,
          serviceDate: typeof a?.service_date === 'string' ? a.service_date : undefined,
          keyEvents: Array.isArray(a?.key_events) ? a.key_events : undefined,
        });
        return {
          output: JSON.stringify(res),
          summary: `SRL case ready: ${res.matter.title} (+${res.partiesAdded} parties, +${res.deadlinesAdded} deadlines)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },

  // ---------- 21–22. Legal CRM Engagement KYC Status & Lead Conversion ----------
  {
    name: 'crm_get_engagement_kyc_status',
    description:
      'Inspect By-Law 7.1 Client ID/KYC verification status, retainer structure, evergreen trust floor, 6-year retention date, and engagement letters for the active matter or a CRM lead.',
    parameters: obj({
      lead_id: { type: 'string', description: 'Optional CRM lead ID (defaults to active matter).' },
    }),
    activity: 'working',
    label: 'Checking engagement & KYC status',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        const leadId = typeof a?.lead_id === 'string' && a.lead_id.trim() ? a.lead_id.trim() : undefined;
        const engagements = listCrmEngagements(ctx.userId, {
          matterId: leadId ? undefined : matter?.id,
          leadId,
        });
        return {
          output: JSON.stringify({ ok: true, count: engagements.length, engagements }),
          summary: `Found ${engagements.length} engagement/KYC record(s)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'crm_convert_lead_to_matter',
    description:
      'Atomically convert a conflict-cleared Legal CRM lead into an ethically walled active Matter, migrating all parties & engagement records, provisioning an optional read-only Client Portal, and seeding the 14-day anti-ghosting check (Lawyer Mode only; blocks if conflict is unchecked or blind-escalated).',
    parameters: obj(
      {
        lead_id: { type: 'string', description: 'CRM lead ID to convert.' },
        court_name: { type: 'string' },
        court_file_number: { type: 'string' },
        privacy_tier: { type: 'string', enum: ['strict_local', 'zero_retention_cloud', 'standard_cloud'] },
        provision_client_portal: { type: 'boolean', description: 'Provision read-only Client Portal if contact has email (default true).' },
        conflict_waiver_note: { type: 'string', description: 'Required only if proceeding on a waived conflict.' },
      },
      ['lead_id'],
    ),
    activity: 'drafting_file',
    label: 'Converting CRM lead to matter',
    impl: async (a, ctx) => {
      try {
        const blocked = requireLawyerMode(ctx.userId, 'CRM Lead conversion');
        if (blocked) return { output: JSON.stringify({ ok: false, error: blocked }) };
        const res = convertLeadToMatter(ctx.userId, String(a.lead_id).trim(), {
          courtName: typeof a?.court_name === 'string' ? a.court_name : undefined,
          courtFileNumber: typeof a?.court_file_number === 'string' ? a.court_file_number : undefined,
          privacyTier: a?.privacy_tier,
          provisionClientPortal: a?.provision_client_portal !== false,
          conflictWaiverNote: typeof a?.conflict_waiver_note === 'string' ? a.conflict_waiver_note : undefined,
        });
        return {
          output: JSON.stringify({
            ok: true,
            matterId: res.matterId,
            matterNumber: res.matter?.matterNumber,
            title: res.matter?.title,
            clientPortalProvisioned: res.clientPortalProvisioned,
          }),
          summary: `Converted lead to matter ${res.matter?.matterNumber ?? res.matterId}`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },

  // ---------- 23–25. Matter Deadlines, Parties/Metadata & Portal Package Preview ----------
  {
    name: 'save_matter_deadline',
    description:
      'Create a new court deadline OR update an existing deadline (`deadline_id`) on the active matter using court-local IANA timezone timestamps, and return the anonymized `.ics` calendar export link.',
    parameters: obj({
      deadline_id: { type: 'string', description: 'Existing deadline ID to update (omit to create new).' },
      title: { type: 'string', description: 'Deadline title (required when creating).' },
      due_date: { type: 'string', description: 'Court-local ISO date YYYY-MM-DD (required when creating).' },
      cutoff_time: { type: 'string', description: 'Optional HH:MM court-local cutoff (default 14:00).' },
      rule_ref: { type: 'string', description: 'Court rule reference (e.g., "ON R. 37.10.1").' },
      status: { type: 'string', enum: ['open', 'completed', 'missed'] },
      notes: { type: 'string' },
    }),
    activity: 'working',
    label: 'Saving court deadline',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'write_evidence');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };

        const timePart = typeof a?.cutoff_time === 'string' && /^\d{2}:\d{2}$/.test(a.cutoff_time.trim())
          ? a.cutoff_time.trim()
          : '14:00';
        const parsedDueAt =
          typeof a?.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(a.due_date.trim())
            ? localCourtIsoToUtcMs(`${a.due_date.trim()}T${timePart}:00`, matter.jurisdiction)
            : undefined;

        if (typeof a?.deadline_id === 'string' && a.deadline_id.trim()) {
          const updated = updateMatterDeadline(ctx.userId, matter.id, a.deadline_id.trim(), {
            title: typeof a?.title === 'string' ? a.title : undefined,
            dueAt: parsedDueAt,
            ruleRef: typeof a?.rule_ref === 'string' ? a.rule_ref : undefined,
            status: a?.status,
            notes: typeof a?.notes === 'string' ? a.notes : undefined,
          });
          if (!updated) return { output: JSON.stringify({ ok: false, error: 'Deadline not found in active matter.' }) };
          return {
            output: JSON.stringify({
              ok: true,
              action: 'updated',
              deadline: updated,
              icsUrl: `/api/legal/matters/${matter.id}/deadlines.ics`,
            }),
            summary: `Updated deadline "${updated.title}"`,
          };
        }

        if (!a?.title || !parsedDueAt) {
          return { output: JSON.stringify({ ok: false, error: 'Creating a deadline requires title and due_date (YYYY-MM-DD).' }) };
        }
        const created = createMatterDeadline(ctx.userId, matter.id, {
          title: String(a.title).trim(),
          dueAt: parsedDueAt,
          ruleRef: typeof a?.rule_ref === 'string' ? a.rule_ref : '',
          notes: typeof a?.notes === 'string' ? a.notes : '',
        });
        return {
          output: JSON.stringify({
            ok: true,
            action: 'created',
            deadline: created,
            icsUrl: `/api/legal/matters/${matter.id}/deadlines.ics`,
          }),
          summary: `Docketed "${created.title}" (${a.due_date})`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'update_matter_record',
    description:
      'Add a party to the active matter (with optional `is_minor` / `redact_in_filings` flags) and/or update matter metadata (title, court_name, court_file_number, practice_area, jurisdiction). Never weakens privacyTier or legalHold.',
    parameters: obj({
      add_party: {
        type: 'object',
        properties: {
          fullName: { type: 'string' },
          role: { type: 'string' },
          aliases: { type: 'array', items: { type: 'string' } },
          isMinor: { type: 'boolean' },
          redactInFilings: { type: 'boolean' },
        },
        required: ['fullName', 'role'],
      },
      metadata_patch: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          courtName: { type: 'string' },
          courtFileNumber: { type: 'string' },
          practiceArea: { type: 'string' },
          jurisdiction: { type: 'string' },
        },
      },
    }),
    activity: 'working',
    label: 'Updating matter record',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'write_evidence');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };

        let addedParty = null;
        if (a?.add_party && typeof a.add_party === 'object') {
          addedParty = addMatterParty(ctx.userId, matter.id, {
            fullName: String(a.add_party.fullName ?? '').trim(),
            role: String(a.add_party.role ?? 'party').trim(),
            aliases: Array.isArray(a.add_party.aliases) ? a.add_party.aliases.map(String) : undefined,
            isMinor: Boolean(a.add_party.isMinor),
            redactInFilings: Boolean(a.add_party.redactInFilings),
          });
        }
        let updatedMatter = matter;
        if (a?.metadata_patch && typeof a.metadata_patch === 'object') {
          const mp = a.metadata_patch;
          const patched = updateMatter(ctx.userId, matter.id, {
            ...(typeof mp.title === 'string' && mp.title.trim() ? { title: mp.title.trim() } : {}),
            ...(typeof mp.courtName === 'string' ? { courtName: mp.courtName.trim() } : {}),
            ...(typeof mp.courtFileNumber === 'string' ? { courtFileNumber: mp.courtFileNumber.trim() } : {}),
            ...(typeof mp.practiceArea === 'string' ? { practiceArea: mp.practiceArea.trim() } : {}),
            ...(typeof mp.jurisdiction === 'string' && mp.jurisdiction.trim() ? { jurisdiction: mp.jurisdiction.trim() } : {}),
          });
          if (patched) updatedMatter = patched;
        }
        return {
          output: JSON.stringify({
            ok: true,
            matter: {
              id: updatedMatter.id,
              title: updatedMatter.title,
              jurisdiction: updatedMatter.jurisdiction,
              courtName: updatedMatter.courtName,
              courtFileNumber: updatedMatter.courtFileNumber,
              practiceArea: updatedMatter.practiceArea,
            },
            addedParty,
          }),
          summary: addedParty
            ? `Added party "${addedParty.fullName}"`
            : `Updated matter ${updatedMatter.matterNumber}`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'preview_portal_package',
    description:
      'Preview the active matter’s Court E-Filing Portal ZIP package readiness (attested vs unattested/blocked filings, included filenames, total size, and direct download/ICS links).',
    parameters: obj({
      filing_check_ids: { type: 'array', items: { type: 'string' }, description: 'Optional subset of filing check IDs.' },
    }),
    activity: 'working',
    label: 'Previewing court portal package',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const preview = previewCourtPortalPackage(
          ctx.userId,
          matter.id,
          Array.isArray(a?.filing_check_ids) ? a.filing_check_ids.map(String) : undefined,
        );
        return {
          output: JSON.stringify({
            ok: true,
            preview,
            deadlinesIcsUrl: `/api/legal/matters/${matter.id}/deadlines.ics`,
            portalZipEndpoint: `/api/legal/matters/${matter.id}/portal-package`,
          }),
          summary: `Portal package: ${preview.readyCount} ready file(s), ${preview.blockedCount} blocked, ${preview.unattestedCount} unattested`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'assemble_book_of_authorities',
    description:
      'Compile a court-ready Book of Authorities PDF/A-2b strictly from verified `matter_citations` (excluding unverified citations, flagging overturned cases, marking cited pinpoint paragraphs with side-bar callouts, and generating hyperlinked Index + bookmarks + volume splits). Export stays gated behind human attestation.',
    parameters: obj({
      title: { type: 'string', description: 'Optional Book of Authorities title.' },
      citation_ids: { type: 'array', items: { type: 'string' }, description: 'Optional subset of verified citation IDs.' },
      include_metadata_only_stubs: { type: 'boolean', description: 'Include placeholder tabs for METADATA_ONLY authorities (default true).' },
      include_backsheet: { type: 'boolean', description: 'Include court Backsheet (default true).' },
    }),
    activity: 'drafting_file',
    label: 'Assembling Book of Authorities',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'draft_filing');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };
        const res = await assembleBookOfAuthorities({
          userId: ctx.userId,
          matterId: matter.id,
          title: typeof a?.title === 'string' ? a.title : undefined,
          citationIds: Array.isArray(a?.citation_ids) ? a.citation_ids.map(String) : undefined,
          includeMetadataOnlyStubs: a?.include_metadata_only_stubs !== false,
          includeBacksheet: a?.include_backsheet !== false,
        });
        return {
          output: JSON.stringify({
            ok: true,
            filingCheckId: res.filingCheckId,
            verdict: res.filingCheck.verdict,
            includedCount: res.includedCount,
            fullTextCount: res.fullTextCount,
            metadataOnlyCount: res.metadataOnlyCount,
            excludedUnverifiedCount: res.excludedUnverifiedCount,
            totalPages: res.totalPages,
            volumes: res.volumes.map((v) => ({
              volumeNumber: v.volumeNumber,
              relPath: v.relPath,
              pageCount: v.pageCount,
              isPdfA: v.isPdfA,
            })),
            warnings: res.warnings,
          }),
          summary: `Assembled Book of Authorities (${res.includedCount} tabs, ${res.totalPages} pp, verdict: ${res.filingCheck.verdict})`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  // ---------- Phase 4 Tools: Served Triage, LTB Notice Checker, SSAG, Form 30A & Adjourn Cascade ----------
  {
    name: 'triage_served_document',
    description:
      'Classify a court/tribunal document just served on a client or SRL (from pasted text or document kind), compute the exact response deadline & default-judgment risk, recommend the matching official response form, and optionally docket the deadline.',
    parameters: obj(
      {
        served_date: { type: 'string', description: 'Date served (YYYY-MM-DD).' },
        hearing_date: { type: 'string', description: 'Optional hearing date stated on notice (YYYY-MM-DD).' },
        document_kind: { type: 'string', description: 'Optional explicit kind (e.g., on_small_claims_7a, on_civil_statement_of_claim, on_ltb_notice, on_hrto_application, bc_notice_of_application).' },
        pasted_text: { type: 'string', description: 'Optional text/caption pasted from the served document.' },
        save_deadline: { type: 'boolean', description: 'If true, saves the response deadline to the active matter.' },
      },
      ['served_date'],
    ),
    activity: 'working',
    label: 'Triaging served document',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        const res = triageServedDocument({
          userId: ctx.userId,
          matterId: matter?.id,
          jurisdiction: matter?.jurisdiction,
          documentKind: typeof a?.document_kind === 'string' ? (a.document_kind as ServedDocumentKind) : undefined,
          pastedText: typeof a?.pasted_text === 'string' ? a.pasted_text : undefined,
          servedDate: String(a?.served_date ?? ''),
          hearingDate: typeof a?.hearing_date === 'string' ? a.hearing_date : undefined,
          saveDeadline: Boolean(a?.save_deadline && matter),
        });
        return {
          output: JSON.stringify({ ok: true, result: res }),
          summary: `Triaged "${res.detectedLabel}" — response due ${res.responseDueDateIso}`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'validate_ltb_notice',
    description:
      'Deterministically check an Ontario LTB eviction notice (N4, N5, N12, N13) for fatal statutory defects under the Residential Tenancies Act, 2006 (notice days, mail service +5 days, rental period ending, fixed-term expiry, arrears math, corporate N12 bar, mandatory compensation).',
    parameters: obj(
      {
        notice_type: { type: 'string', enum: ['N4', 'N5', 'N12', 'N13'] },
        served_date: { type: 'string', description: 'YYYY-MM-DD' },
        termination_date: { type: 'string', description: 'YYYY-MM-DD' },
        rent_period: { type: 'string', enum: ['monthly', 'weekly', 'daily'] },
        rent_due_day: { type: 'number' },
        fixed_term_end_date: { type: 'string' },
        claimed_arrears_cad: { type: 'number' },
        verified_rent_owed_cad: { type: 'number' },
        is_second_n5: { type: 'boolean' },
        compensation_paid_or_offered: { type: 'boolean' },
        complex_unit_count: { type: 'number' },
        landlord_is_corporation: { type: 'boolean' },
        served_by_mail: { type: 'boolean' },
      },
      ['notice_type', 'served_date', 'termination_date'],
    ),
    activity: 'working',
    label: 'Validating Ontario LTB notice',
    impl: async (a) => {
      try {
        const res = validateOntarioLtbNotice({
          noticeType: a.notice_type,
          servedDate: String(a.served_date),
          terminationDate: String(a.termination_date),
          rentPeriod: a.rent_period,
          rentDueDay: typeof a.rent_due_day === 'number' ? a.rent_due_day : undefined,
          fixedTermEndDate: typeof a.fixed_term_end_date === 'string' ? a.fixed_term_end_date : undefined,
          claimedArrearsCad: typeof a.claimed_arrears_cad === 'number' ? a.claimed_arrears_cad : undefined,
          verifiedRentOwedCad: typeof a.verified_rent_owed_cad === 'number' ? a.verified_rent_owed_cad : undefined,
          isSecondN5WithinSixMonths: Boolean(a.is_second_n5),
          compensationPaidOrOffered: typeof a.compensation_paid_or_offered === 'boolean' ? a.compensation_paid_or_offered : undefined,
          complexUnitCount: typeof a.complex_unit_count === 'number' ? a.complex_unit_count : undefined,
          landlordIsCorporation: Boolean(a.landlord_is_corporation),
          servedByMail: Boolean(a.served_by_mail),
        });
        return {
          output: JSON.stringify({ ok: true, result: res }),
          summary: `LTB ${res.noticeType}: ${res.verdict} (${res.fatalDefectCount} fatal defect(s))`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'calculate_spousal_support_ssag',
    description:
      'Compute deterministic Canadian Spousal Support Advisory Guidelines (SSAG) monthly low/mid/high ranges and duration (Without Child / With Child formulas, Rule of 65 & 20-year indefinite check). Zero LLM math.',
    parameters: obj(
      {
        payor_annual_income_cad: { type: 'number' },
        recipient_annual_income_cad: { type: 'number' },
        years_of_cohabitation: { type: 'number' },
        recipient_age_at_separation: { type: 'number' },
        number_of_children: { type: 'number' },
        province: { type: 'string', enum: ['ON', 'BC', 'AB', 'QC'] },
      },
      ['payor_annual_income_cad', 'years_of_cohabitation'],
    ),
    activity: 'working',
    label: 'Computing SSAG spousal support range',
    impl: async (a) => {
      try {
        const res = calculateSpousalSupportSsag({
          payorAnnualIncomeCad: Number(a.payor_annual_income_cad) || 0,
          recipientAnnualIncomeCad: Number(a.recipient_annual_income_cad ?? 0) || 0,
          yearsOfCohabitation: Number(a.years_of_cohabitation) || 0,
          recipientAgeAtSeparation: Number(a.recipient_age_at_separation ?? 40) || 40,
          numberOfChildren: typeof a.number_of_children === 'number' ? a.number_of_children : 0,
          province: a.province,
        });
        return {
          output: JSON.stringify({ ok: true, result: res }),
          summary: res.summary,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'generate_affidavit_of_documents',
    description:
      'Build an Ontario Form 30A / Rule 30.03 Affidavit of Documents & Privilege Log strictly from the active matter’s exhibits, classifying Schedule A (produce), Schedule B (privileged — without leaking privileged contents), and Schedule C (formerly in possession).',
    parameters: obj({
      deponent_party_name: { type: 'string' },
      privileged_overrides: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            evidenceId: { type: 'string' },
            category: { type: 'string', enum: ['solicitor_client_privilege', 'litigation_privilege', 'settlement_privilege', 'statutory_publication_ban'] },
          },
          required: ['evidenceId', 'category'],
        },
      },
      schedule_c_items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            lastKnownCustodian: { type: 'string' },
            whenLostOrTransferred: { type: 'string' },
          },
          required: ['description'],
        },
      },
    }),
    activity: 'working',
    label: 'Generating Form 30A Affidavit of Documents',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const pack = buildAffidavitOfDocuments({
          userId: ctx.userId,
          matterId: matter.id,
          deponentPartyName: typeof a?.deponent_party_name === 'string' ? a.deponent_party_name : undefined,
          privilegedOverrides: Array.isArray(a?.privileged_overrides)
            ? (a.privileged_overrides as { evidenceId: string; category: PrivilegeCategory }[])
            : undefined,
          scheduleCItems: Array.isArray(a?.schedule_c_items) ? a.schedule_c_items : undefined,
        });
        return {
          output: JSON.stringify({ ok: true, pack }),
          summary: `Form ${pack.formCode}: ${pack.summary.scheduleACount} Schedule A, ${pack.summary.scheduleBCount} Schedule B (privileged), ${pack.summary.scheduleCCount} Schedule C`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'adjourn_hearing_deadlines',
    description:
      'Shift all open deadlines on the active matter in one atomic operation when a motion/trial hearing date is adjourned (preserving completed deadlines, avoiding weekend due dates, and recording an audit trail).',
    parameters: obj(
      {
        old_hearing_date: { type: 'string', description: 'Previous hearing date (YYYY-MM-DD).' },
        new_hearing_date: { type: 'string', description: 'New adjourned hearing date (YYYY-MM-DD).' },
        reason: { type: 'string', description: 'Optional adjournment reason / consent order note.' },
      },
      ['old_hearing_date', 'new_hearing_date'],
    ),
    activity: 'working',
    label: 'Adjourning matter hearing deadlines',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const access = checkMatterAccess(ctx.userId, matter.id, 'write_evidence');
        if (!access.ok) return { output: JSON.stringify({ ok: false, error: access.error }) };
        const res = adjournMatterHearingDeadlines(ctx.userId, matter.id, {
          oldHearingDate: String(a.old_hearing_date),
          newHearingDate: String(a.new_hearing_date),
          reason: typeof a.reason === 'string' ? a.reason : undefined,
        });
        return {
          output: JSON.stringify(res),
          summary: `Adjourned ${res.updatedDeadlines.length} open deadline(s) by ${res.deltaDays > 0 ? '+' : ''}${res.deltaDays}d`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
];
