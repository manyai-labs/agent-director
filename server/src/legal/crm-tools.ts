/**
 * Native Legal CRM Agent Tools (`crm-tools.ts`).
 *
 * Registered into `LEGAL_TOOLS` (`server/src/legal/tools.ts`) and governed by `PolicyBroker`:
 * - Read-only (`SAFE_READ_ONLY_TOOLS`): `crm_search_contacts_leads`, `crm_run_blind_conflict_check`
 * - Controlled writes (`SIDE_EFFECT_OWN_TOOLS`, escalate to `ask` on taint 3):
 *     `crm_upsert_contact_or_lead`, `crm_schedule_recheck`, `crm_log_touchpoint`
 * - Mandatory `DraftCard` human approval (`DRAFT_ALLOWLIST`, ALWAYS `ask` — never auto-sent):
 *     `crm_draft_client_update`, `crm_prepare_legal_letter`
 */

import type { ToolCtx, ToolResult } from '../agent/tools.js';
import type { LegalToolDef } from './tools.js';
import {
  addCrmTouchpoint,
  computeStatutoryLimitation,
  createCrmLead,
  createCrmOrganization,
  getCrmLead,
  listCrmContacts,
  listCrmLeads,
  listCrmOrganizations,
  runLeadConflictCheck,
  upsertCrmContact,
} from './crm-store.js';
import { createCrmEngagement } from './crm-engagements.js';
import { scheduleCrmRecheck } from './crm-rechecks.js';
import { checkMatterConflicts, getMatter, lookupRunMatterId } from './matters.js';
import { resolveMatterRole } from './matter-rbac.js';

export const LEGAL_CRM_TOOLS: LegalToolDef[] = [
  {
    name: 'crm_search_contacts_leads',
    description:
      'Search the firm Legal CRM for contacts, corporate organizations, and leads/inquiries (never reveals screened-out matter details).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional name, email, domain, or title search filter.' },
        stage: { type: 'string', description: 'Optional lead pipeline stage filter.' },
      },
    },
    activity: 'working',
    label: 'Search Legal CRM',
    impl: async (a, ctx: ToolCtx): Promise<ToolResult> => {
      const q = typeof a?.query === 'string' ? a.query.trim() : '';
      const contacts = listCrmContacts(ctx.userId, q).slice(0, 25);
      const organizations = listCrmOrganizations(ctx.userId, q).slice(0, 25);
      const leads = listCrmLeads(ctx.userId, {
        stage: typeof a?.stage === 'string' && a.stage.trim() ? a.stage.trim() : undefined,
      })
        .filter((l) => !q || l.title.toLowerCase().includes(q.toLowerCase()))
        .slice(0, 25);
      return {
        output: JSON.stringify({ ok: true, contacts, organizations, leads }),
        summary: `Found ${contacts.length} contact(s), ${organizations.length} org(s), ${leads.length} lead(s)`,
      };
    },
  },
  {
    name: 'crm_run_blind_conflict_check',
    description:
      'Run the mandatory firm-wide blind conflict check (FLSC r. 3.4-1 / MacDonald Estate) across ALL active firm matters, declined leads, and corporate affiliate trees BEFORE collecting substantive confidential facts.',
    parameters: {
      type: 'object',
      properties: {
        lead_id: { type: 'string', description: 'Optional existing CRM lead ID to conflict-check and update.' },
        candidate_parties: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              fullName: { type: 'string' },
              role: { type: 'string' },
              aliases: { type: 'array', items: { type: 'string' } },
            },
            required: ['fullName', 'role'],
          },
          description: 'List of prospect/client and adverse party names (names only — no confidential facts).',
        },
      },
    },
    activity: 'working',
    label: 'Run Blind Conflict Check',
    impl: async (a, ctx: ToolCtx): Promise<ToolResult> => {
      try {
        if (typeof a?.lead_id === 'string' && a.lead_id.trim()) {
          const res = runLeadConflictCheck(ctx.userId, a.lead_id.trim());
          return {
            output: JSON.stringify({ ok: true, leadId: res.lead.id, ...res.conflict }),
            summary: `Lead conflict check: ${res.conflict.status} (${res.conflict.matches.length} hit(s))`,
          };
        }
        const parties = Array.isArray(a?.candidate_parties) ? a.candidate_parties : [];
        const conflict = checkMatterConflicts(ctx.userId, { candidateParties: parties });
        return {
          output: JSON.stringify({ ok: true, ...conflict }),
          summary: `Firm-wide conflict check: ${conflict.status} (${conflict.matches.length} hit(s))`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'crm_upsert_contact_or_lead',
    description:
      'Create or update a CRM contact/organization and optionally open a 2-stage Conflict-First lead inquiry. Respects deterministic evidence bands (never overwrites human-verified contact fields) and computes provincial limitation dates.',
    parameters: {
      type: 'object',
      properties: {
        full_name: { type: 'string', description: 'Prospective client or contact full name.' },
        email: { type: 'string' },
        phone: { type: 'string' },
        address: { type: 'string' },
        occupation: { type: 'string' },
        preferred_language: { type: 'string', enum: ['en', 'fr'] },
        organization_name: { type: 'string' },
        lead_title: { type: 'string', description: 'If set, opens a new Conflict-First lead in stage=conflict_prescreen.' },
        jurisdiction: { type: 'string', description: 'e.g. ca-on-scj-civil, ca-on-scj-family, ca-bc-sc, ca-ab-kb, ca-qc-cs' },
        practice_area: { type: 'string' },
        adverse_parties: {
          type: 'array',
          items: {
            type: 'object',
            properties: { fullName: { type: 'string' }, role: { type: 'string' } },
            required: ['fullName'],
          },
        },
        incident_date_iso: { type: 'string', description: 'YYYY-MM-DD incident/discovery date for deterministic limitation calculation.' },
        short_notice_flag: { type: 'string', enum: ['none', 'municipal_10d', 'crown_60d', 'statutory_appeal', 'custom'] },
      },
      required: ['full_name'],
    },
    activity: 'drafting_file',
    label: 'Upsert CRM Contact / Lead',
    impl: async (a, ctx: ToolCtx): Promise<ToolResult> => {
      try {
        let orgId: string | null = null;
        if (typeof a?.organization_name === 'string' && a.organization_name.trim()) {
          const org = createCrmOrganization(ctx.userId, {
            name: a.organization_name.trim(),
            evidenceSource: 'intake_parse',
          });
          orgId = org.id;
        }
        const contact = upsertCrmContact(ctx.userId, {
          organizationId: orgId,
          fullName: String(a.full_name),
          email: typeof a?.email === 'string' ? a.email : undefined,
          phone: typeof a?.phone === 'string' ? a.phone : undefined,
          address: typeof a?.address === 'string' ? a.address : undefined,
          occupation: typeof a?.occupation === 'string' ? a.occupation : undefined,
          preferredLanguage: a?.preferred_language === 'fr' ? 'fr' : 'en',
          evidenceSource: 'intake_parse',
          isAgentWrite: true,
        });

        let lead = null;
        let limitationNote: string | null = null;
        if (typeof a?.lead_title === 'string' && a.lead_title.trim()) {
          const jur = typeof a?.jurisdiction === 'string' && a.jurisdiction.trim() ? a.jurisdiction.trim() : 'ca-on-scj-civil';
          const inc = typeof a?.incident_date_iso === 'string' ? a.incident_date_iso.trim() : '';
          const snf = a?.short_notice_flag || 'none';
          lead = createCrmLead(ctx.userId, {
            contactId: contact.id,
            organizationId: orgId,
            title: a.lead_title.trim(),
            jurisdiction: jur,
            practiceArea: typeof a?.practice_area === 'string' ? a.practice_area : '',
            adverseParties: Array.isArray(a?.adverse_parties) ? a.adverse_parties : [],
            incidentDateIso: inc,
            shortNoticeFlag: snf,
          });
          if (inc) {
            limitationNote = computeStatutoryLimitation(jur, inc, snf).statuteNote;
          }
        }
        return {
          output: JSON.stringify({
            ok: true,
            contact,
            lead,
            limitationNote,
            nextRequiredStep: lead
              ? 'Run crm_run_blind_conflict_check BEFORE gathering any substantive confidential facts.'
              : null,
          }),
          summary: lead ? `Created contact & Conflict-First lead "${lead.title}"` : `Upserted CRM contact "${contact.fullName}"`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'crm_schedule_recheck',
    description:
      'Schedule a future offline follow-up in crm_recheck_queue (e.g., unsigned engagement, pending By-Law 7.1 KYC, stale lead, low retainer, client update). Requires a clear human-visible reason.',
    parameters: {
      type: 'object',
      properties: {
        recheck_kind: {
          type: 'string',
          enum: [
            'unsigned_engagement',
            'pending_kyc',
            'low_trust_retainer',
            'stale_lead',
            'client_status_update',
            'limitation_warning',
            'kyc_retention_review',
            'custom',
          ],
        },
        reason: { type: 'string', description: 'Mandatory clear explanation of why this contact/lead/matter should be revisited.' },
        delay_hours: { type: 'number', description: 'Hours from now before the recheck becomes due (default 24).' },
        lead_id: { type: 'string' },
        matter_id: { type: 'string' },
        contact_id: { type: 'string' },
      },
      required: ['recheck_kind', 'reason'],
    },
    activity: 'drafting_file',
    label: 'Schedule CRM Recheck',
    impl: async (a, ctx: ToolCtx): Promise<ToolResult> => {
      try {
        const delayHrs = typeof a?.delay_hours === 'number' && Number.isFinite(a.delay_hours) ? Math.max(0, a.delay_hours) : 24;
        const matterId =
          (typeof a?.matter_id === 'string' && a.matter_id.trim()) ||
          ctx.matterId ||
          (ctx.runId ? lookupRunMatterId(ctx.runId) : null);
        const recheck = scheduleCrmRecheck({
          userId: ctx.userId,
          leadId: typeof a?.lead_id === 'string' ? a.lead_id.trim() : null,
          matterId: matterId || null,
          contactId: typeof a?.contact_id === 'string' ? a.contact_id.trim() : null,
          recheckKind: a.recheck_kind,
          reason: String(a.reason),
          runAfterMs: Date.now() + delayHrs * 3600_000,
        });
        return {
          output: JSON.stringify({ ok: true, recheck }),
          summary: `Scheduled ${recheck.recheckKind} recheck in ${delayHrs}h`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'crm_log_touchpoint',
    description:
      'Log an internal CRM touchpoint (call, consultation note, letter record). Blocks copying restricted opposing discovery (R. 30.1) or Crown disclosure into CRM notes.',
    parameters: {
      type: 'object',
      properties: {
        subject: { type: 'string' },
        summary: { type: 'string' },
        channel: { type: 'string', enum: ['portal', 'email_draft', 'phone', 'consult', 'letter', 'sms'] },
        direction: { type: 'string', enum: ['inbound', 'outbound', 'internal'] },
        matter_id: { type: 'string' },
        lead_id: { type: 'string' },
        contact_id: { type: 'string' },
      },
      required: ['subject', 'summary'],
    },
    activity: 'drafting_file',
    label: 'Log CRM Touchpoint',
    impl: async (a, ctx: ToolCtx): Promise<ToolResult> => {
      try {
        const matterId =
          (typeof a?.matter_id === 'string' && a.matter_id.trim()) ||
          ctx.matterId ||
          (ctx.runId ? lookupRunMatterId(ctx.runId) : null);
        const touchpoint = addCrmTouchpoint(ctx.userId, {
          matterId: matterId || null,
          leadId: typeof a?.lead_id === 'string' ? a.lead_id.trim() : null,
          contactId: typeof a?.contact_id === 'string' ? a.contact_id.trim() : null,
          channel: a?.channel || 'consult',
          direction: a?.direction || 'internal',
          subject: String(a.subject),
          summary: String(a.summary),
          clientVisible: false, // Client-visible updates MUST go through human-approved crm_draft_client_update DraftCard!
          evidenceSource: 'intake_parse',
        });
        return {
          output: JSON.stringify({ ok: true, touchpoint }),
          summary: `Logged internal CRM touchpoint: ${touchpoint.subject}`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'crm_draft_client_update',
    description:
      'Publish a lawyer-approved plain-English client status update or retainer replenishment message to the read-only Client Portal (ALWAYS human-approval-gated via DraftCard; never expose opposing discovery or internal strategy).',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Client name or email for DraftCard display.' },
        subject: { type: 'string', description: 'Concise client-friendly update subject.' },
        body: { type: 'string', description: 'Plain-English status update text (no privileged strategy or R. 30.1 discovery).' },
        matter_id: { type: 'string' },
        contact_id: { type: 'string' },
        lead_id: { type: 'string' },
      },
      required: ['to', 'subject', 'body'],
    },
    activity: 'drafting_file',
    label: 'Publish Approved Client Update',
    impl: async (a, ctx: ToolCtx): Promise<ToolResult> => {
      try {
        const matterId =
          (typeof a?.matter_id === 'string' && a.matter_id.trim()) ||
          ctx.matterId ||
          (ctx.runId ? lookupRunMatterId(ctx.runId) : null);
        if (matterId) {
          const role = resolveMatterRole(ctx.userId, matterId);
          if (!role || role === 'client_viewer') {
            return { output: JSON.stringify({ ok: false, error: 'Insufficient matter permissions to publish client updates.' }) };
          }
          if (!getMatter(ctx.userId, matterId)) {
            return { output: JSON.stringify({ ok: false, error: 'Matter not found.' }) };
          }
        }
        const touchpoint = addCrmTouchpoint(ctx.userId, {
          matterId: matterId || null,
          leadId: typeof a?.lead_id === 'string' ? a.lead_id.trim() : null,
          contactId: typeof a?.contact_id === 'string' ? a.contact_id.trim() : null,
          channel: 'portal',
          direction: 'outbound',
          subject: String(a.subject),
          summary: String(a.body),
          clientVisible: true,
          evidenceSource: 'lawyer_verified',
        });
        return {
          output: JSON.stringify({
            ok: true,
            touchpoint,
            note: 'Lawyer-approved update published to Client Portal and last_client_contact_at stamped.',
          }),
          summary: `Published approved Client Portal update: ${touchpoint.subject}`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'crm_prepare_legal_letter',
    description:
      'Prepare an Engagement (Sole/Joint/Limited-Scope), Non-Engagement ("I Am Not Your Lawyer" with limitation warning), or Closing/Disengagement letter record for lawyer review via DraftCard.',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient client/prospect name for DraftCard.' },
        subject: { type: 'string', description: 'Letter title/subject for DraftCard.' },
        body: { type: 'string', description: 'Scope summary or decline/closing note to embed in the generated letter.' },
        letter_type: { type: 'string', enum: ['engagement', 'limited_scope', 'non_engagement', 'closing_disengagement'] },
        retainer_structure: { type: 'string', enum: ['sole', 'joint_retainer', 'limited_scope_unbundled'] },
        lead_id: { type: 'string' },
        matter_id: { type: 'string' },
        contact_id: { type: 'string' },
        hourly_rate_cad: { type: 'number' },
        retainer_target_cad: { type: 'number' },
        evergreen_floor_cad: { type: 'number' },
      },
      required: ['to', 'subject', 'body', 'letter_type'],
    },
    activity: 'drafting_file',
    label: 'Prepare Legal Retainer / Non-Engagement Letter',
    impl: async (a, ctx: ToolCtx): Promise<ToolResult> => {
      try {
        const matterId =
          (typeof a?.matter_id === 'string' && a.matter_id.trim()) ||
          ctx.matterId ||
          (ctx.runId ? lookupRunMatterId(ctx.runId) : null);
        const leadId = typeof a?.lead_id === 'string' && a.lead_id.trim() ? a.lead_id.trim() : null;
        if (leadId && !getCrmLead(ctx.userId, leadId)) {
          return { output: JSON.stringify({ ok: false, error: 'Lead not found.' }) };
        }
        const engagement = createCrmEngagement(ctx.userId, {
          leadId,
          matterId: matterId || null,
          contactId: typeof a?.contact_id === 'string' ? a.contact_id.trim() : null,
          letterType: a.letter_type,
          retainerStructure: a?.retainer_structure || 'sole',
          scopeSummary: String(a.body),
          hourlyRateCad: typeof a?.hourly_rate_cad === 'number' ? a.hourly_rate_cad : undefined,
          retainerTargetCad: typeof a?.retainer_target_cad === 'number' ? a.retainer_target_cad : undefined,
          evergreenFloorCad: typeof a?.evergreen_floor_cad === 'number' ? a.evergreen_floor_cad : undefined,
        });
        return {
          output: JSON.stringify({
            ok: true,
            engagement,
            docxUrl: `/api/legal/crm/engagements/${engagement.id}/letter.docx`,
            pdfUrl: `/api/legal/crm/engagements/${engagement.id}/letter.pdf`,
          }),
          summary: `Prepared ${engagement.letterType} letter (${engagement.id})`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
];
