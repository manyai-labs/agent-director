/**
 * Legal CRM REST API (`/api/legal/crm/*`).
 *
 * Mounted inside `server/src/legal/routes.ts` behind `requireUser`.
 * Enforces Zod validation, 2-stage conflict-first rules, By-Law 7.1 encrypted KYC uploads,
 * and Role-Based Access Control (client_viewer read-only on own portal updates & signed engagement letter).
 */

import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVars } from '../lib/auth.js';
import {
  createCrmEngagement,
  exportEngagementLetterDocx,
  exportEngagementLetterPdf,
  getCrmEngagement,
  listCrmEngagements,
  readDecryptedKycArtifact,
  storeEncryptedKycArtifact,
  updateCrmEngagementKyc,
} from './crm-engagements.js';
import {
  listCrmRechecks,
  scheduleCrmRecheck,
  sweepCrmRechecks,
  updateCrmRecheckStatus,
} from './crm-rechecks.js';
import {
  addCrmTouchpoint,
  convertLeadToMatter,
  createCrmLead,
  createCrmOrganization,
  CrmComplianceError,
  getCrmLead,
  listCrmContacts,
  listCrmLeads,
  listCrmOrganizations,
  listCrmTouchpoints,
  runLeadConflictCheck,
  updateCrmLead,
  upsertCrmContact,
} from './crm-store.js';

export const crmRoutes = new Hono<AuthVars>();

const orgCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  parentOrgId: z.string().trim().max(80).nullable().optional(),
  orgType: z.enum(['corporate_client', 'opposing_corp', 'law_firm', 'court', 'government', 'referral_partner']).optional(),
  incorporationNumber: z.string().max(80).optional(),
  incorporationJurisdiction: z.string().max(80).optional(),
  natureOfBusiness: z.string().max(160).optional(),
  domain: z.string().max(120).optional(),
  notes: z.string().max(2000).optional(),
});

const contactUpsertSchema = z.object({
  id: z.string().trim().max(80).optional(),
  organizationId: z.string().trim().max(80).nullable().optional(),
  fullName: z.string().trim().min(1).max(200),
  aliases: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  email: z.string().max(200).optional(),
  phone: z.string().max(60).optional(),
  address: z.string().max(300).optional(),
  occupation: z.string().max(120).optional(),
  preferredLanguage: z.enum(['en', 'fr']).optional(),
  contactRole: z.enum(['client', 'prospect', 'opposing_counsel', 'witness', 'referral', 'opposing_party']).optional(),
  sourceChannel: z.string().max(60).optional(),
  qcLaw25Consent: z.boolean().optional(),
});

const adversePartySchema = z.object({
  fullName: z.string().trim().min(1).max(200),
  role: z.string().trim().min(1).max(60).default('opposing_party'),
  aliases: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
});

const leadCreateSchema = z.object({
  contactId: z.string().trim().max(80).nullable().optional(),
  organizationId: z.string().trim().max(80).nullable().optional(),
  referredByContactId: z.string().trim().max(80).nullable().optional(),
  title: z.string().trim().min(1).max(200),
  jurisdiction: z.string().trim().min(1).max(64).optional(),
  practiceArea: z.string().max(80).optional(),
  adverseParties: z.array(adversePartySchema).max(30).optional(),
  incidentDateIso: z.string().max(16).optional(),
  shortNoticeFlag: z.enum(['none', 'municipal_10d', 'crown_60d', 'statutory_appeal', 'custom']).optional(),
  externalCrmSource: z.string().max(40).optional(),
  externalCrmId: z.string().max(120).optional(),
});

const leadPatchSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  stage: z
    .enum([
      'conflict_prescreen',
      'conflict_cleared',
      'consult_scheduled',
      'engagement_sent',
      'retainer_pending',
      'retained',
      'declined',
      'closed_lost',
    ])
    .optional(),
  practiceArea: z.string().max(80).optional(),
  adverseParties: z.array(adversePartySchema).max(30).optional(),
  substantiveSummary: z.string().max(8000).optional(),
  incidentDateIso: z.string().max(16).optional(),
  shortNoticeFlag: z.enum(['none', 'municipal_10d', 'crown_60d', 'statutory_appeal', 'custom']).optional(),
  conflictWaiverNote: z.string().max(1000).optional(),
  declineReason: z.string().max(1000).optional(),
  referredByContactId: z.string().trim().max(80).nullable().optional(),
  referralFeeDisclosed: z.boolean().optional(),
});

const convertLeadSchema = z.object({
  privacyTier: z.enum(['strict_local', 'zero_retention_cloud', 'standard_cloud']).optional(),
  courtName: z.string().max(160).optional(),
  courtFileNumber: z.string().max(80).optional(),
  provisionClientPortal: z.boolean().optional(),
  conflictWaiverNote: z.string().max(1000).optional(),
});

const engagementCreateSchema = z.object({
  leadId: z.string().trim().max(80).nullable().optional(),
  matterId: z.string().trim().max(80).nullable().optional(),
  contactId: z.string().trim().max(80).nullable().optional(),
  letterType: z.enum(['engagement', 'limited_scope', 'non_engagement', 'closing_disengagement']).optional(),
  retainerStructure: z.enum(['sole', 'joint_retainer', 'limited_scope_unbundled']).optional(),
  ilaWarningRequired: z.boolean().optional(),
  feeModel: z.enum(['hourly', 'flat_fee', 'contingency', 'legal_aid']).optional(),
  hourlyRateCad: z.number().min(0).max(5000).optional(),
  retainerTargetCad: z.number().min(0).max(1_000_000).optional(),
  evergreenFloorCad: z.number().min(0).max(500_000).optional(),
  clientUpdateCadenceDays: z.number().int().min(3).max(90).optional(),
  scopeSummary: z.string().max(4000).optional(),
});

const engagementPatchSchema = z.object({
  status: z.enum(['draft', 'sent', 'signed', 'declined', 'closed']).optional(),
  jointRetainerConsent: z.boolean().optional(),
  clientUpdateCadenceDays: z.number().int().min(3).max(90).optional(),
  evergreenFloorCad: z.number().min(0).max(500_000).optional(),
  scopeSummary: z.string().max(4000).optional(),
  kycIdentificationComplete: z.boolean().optional(),
  kycMethod: z
    .enum(['not_started', 'exempt_legal_fees', 'govt_photo_id', 'dual_process', 'credit_file', 'agent_verified'])
    .optional(),
  markKycVerified: z.boolean().optional(),
  sourceOfFundsNote: z.string().max(1000).optional(),
  beneficialOwners: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
});

const touchpointCreateSchema = z.object({
  contactId: z.string().trim().max(80).nullable().optional(),
  leadId: z.string().trim().max(80).nullable().optional(),
  matterId: z.string().trim().max(80).nullable().optional(),
  channel: z.enum(['portal', 'email_draft', 'phone', 'consult', 'letter', 'sms']).optional(),
  direction: z.enum(['inbound', 'outbound', 'internal']).optional(),
  subject: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(6000),
  clientVisible: z.boolean().optional(),
});

const recheckCreateSchema = z.object({
  leadId: z.string().trim().max(80).nullable().optional(),
  matterId: z.string().trim().max(80).nullable().optional(),
  contactId: z.string().trim().max(80).nullable().optional(),
  recheckKind: z.enum([
    'unsigned_engagement',
    'pending_kyc',
    'low_trust_retainer',
    'stale_lead',
    'client_status_update',
    'limitation_warning',
    'kyc_retention_review',
    'custom',
  ]),
  reason: z.string().trim().min(5).max(600),
  runAfterMs: z.number().optional(),
});

function handleCrmError(c: any, err: unknown) {
  if (err instanceof CrmComplianceError) {
    return c.json({ error: err.message, code: err.code }, err.statusCode);
  }
  return c.json({ error: err instanceof Error ? err.message : 'CRM request failed' }, 400);
}

// ---------- Summary Badge Counts ----------

crmRoutes.get('/summary', (c) => {
  const user = c.get('user');
  const leads = listCrmLeads(user.id);
  const rechecks = listCrmRechecks(user.id, { status: 'pending' });
  const uncheckedConflicts = leads.filter((l) => l.conflictStatus === 'unchecked' && l.stage !== 'declined').length;
  const dueRechecks = rechecks.filter((r) => r.runAfterMs <= Date.now()).length;
  return c.json({
    ok: true,
    uncheckedConflicts,
    dueRechecks,
    activeLeads: leads.filter((l) => !['retained', 'declined', 'closed_lost'].includes(l.stage)).length,
    totalContacts: listCrmContacts(user.id).length,
  });
});

// ---------- Organizations ----------

crmRoutes.get('/organizations', (c) => {
  const user = c.get('user');
  return c.json({ organizations: listCrmOrganizations(user.id, c.req.query('q')) });
});

crmRoutes.post('/organizations', async (c) => {
  const user = c.get('user');
  try {
    const body = orgCreateSchema.parse(await c.req.json());
    const organization = createCrmOrganization(user.id, body);
    return c.json({ organization }, 201);
  } catch (err) {
    return handleCrmError(c, err);
  }
});

// ---------- Contacts ----------

crmRoutes.get('/contacts', (c) => {
  const user = c.get('user');
  return c.json({ contacts: listCrmContacts(user.id, c.req.query('q')) });
});

crmRoutes.post('/contacts', async (c) => {
  const user = c.get('user');
  try {
    const body = contactUpsertSchema.parse(await c.req.json());
    const contact = upsertCrmContact(user.id, body);
    return c.json({ contact }, 201);
  } catch (err) {
    return handleCrmError(c, err);
  }
});

// ---------- Leads & 2-Stage Conflict Screening ----------

crmRoutes.get('/leads', (c) => {
  const user = c.get('user');
  return c.json({ leads: listCrmLeads(user.id, { stage: c.req.query('stage') }) });
});

crmRoutes.post('/leads', async (c) => {
  const user = c.get('user');
  try {
    const body = leadCreateSchema.parse(await c.req.json());
    const lead = createCrmLead(user.id, body);
    return c.json({ lead }, 201);
  } catch (err) {
    return handleCrmError(c, err);
  }
});

crmRoutes.patch('/leads/:id', async (c) => {
  const user = c.get('user');
  try {
    const body = leadPatchSchema.parse(await c.req.json());
    const lead = updateCrmLead(user.id, c.req.param('id'), body);
    return c.json({ lead });
  } catch (err) {
    return handleCrmError(c, err);
  }
});

crmRoutes.post('/leads/:id/conflict-check', (c) => {
  const user = c.get('user');
  try {
    const res = runLeadConflictCheck(user.id, c.req.param('id'));
    return c.json({ ok: true, ...res });
  } catch (err) {
    return handleCrmError(c, err);
  }
});

crmRoutes.post('/leads/:id/convert', async (c) => {
  const user = c.get('user');
  try {
    const body = convertLeadSchema.parse(await c.req.json().catch(() => ({})));
    const res = convertLeadToMatter(user.id, c.req.param('id'), body);
    return c.json({ ok: true, ...res }, 201);
  } catch (err) {
    return handleCrmError(c, err);
  }
});

// ---------- Engagements, Letters & Encrypted By-Law 7.1 KYC ----------

crmRoutes.get('/engagements', (c) => {
  const user = c.get('user');
  return c.json({
    engagements: listCrmEngagements(user.id, {
      matterId: c.req.query('matterId'),
      leadId: c.req.query('leadId'),
    }),
  });
});

crmRoutes.post('/engagements', async (c) => {
  const user = c.get('user');
  try {
    const body = engagementCreateSchema.parse(await c.req.json());
    const engagement = createCrmEngagement(user.id, body);
    return c.json({ engagement }, 201);
  } catch (err) {
    return handleCrmError(c, err);
  }
});

crmRoutes.patch('/engagements/:id', async (c) => {
  const user = c.get('user');
  try {
    const body = engagementPatchSchema.parse(await c.req.json());
    const engagement = updateCrmEngagementKyc(user.id, c.req.param('id'), body);
    return c.json({ engagement });
  } catch (err) {
    return handleCrmError(c, err);
  }
});

crmRoutes.get('/engagements/:id/letter.docx', (c) => {
  const user = c.get('user');
  const eng = getCrmEngagement(user.id, c.req.param('id'));
  if (!eng) return c.json({ error: 'Engagement letter not found' }, 404);
  const docx = exportEngagementLetterDocx(user.id, eng);
  return new Response(new Uint8Array(docx), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="${eng.letterType}-${eng.id}.docx"`,
      'Cache-Control': 'no-store',
    },
  });
});

crmRoutes.get('/engagements/:id/letter.pdf', (c) => {
  const user = c.get('user');
  const eng = getCrmEngagement(user.id, c.req.param('id'));
  if (!eng) return c.json({ error: 'Engagement letter not found' }, 404);
  const pdf = exportEngagementLetterPdf(user.id, eng);
  return new Response(new Uint8Array(pdf), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${eng.letterType}-${eng.id}.pdf"`,
      'Cache-Control': 'no-store',
    },
  });
});

crmRoutes.post('/engagements/:id/kyc-artifact', async (c) => {
  const user = c.get('user');
  try {
    const rawMime = c.req.header('Content-Type') || 'application/octet-stream';
    let bytes: Buffer;
    let filename = 'kyc_id_scan.pdf';
    let mimeType = rawMime;

    if (rawMime.includes('application/json')) {
      const json = await c.req.json();
      const b64 = String(json?.base64 || '');
      filename = String(json?.filename || filename);
      mimeType = String(json?.mimeType || 'application/pdf');
      bytes = Buffer.from(b64, 'base64');
    } else {
      const ab = await c.req.arrayBuffer();
      bytes = Buffer.from(ab);
      const hdrName = c.req.header('X-Filename');
      if (hdrName) filename = decodeURIComponent(hdrName);
    }

    const engagement = storeEncryptedKycArtifact({
      userId: user.id,
      engagementId: c.req.param('id'),
      filename,
      mimeType,
      bytes,
    });
    return c.json({ ok: true, engagement }, 201);
  } catch (err) {
    return handleCrmError(c, err);
  }
});

crmRoutes.get('/engagements/:id/kyc-artifact', (c) => {
  const user = c.get('user');
  try {
    const dec = readDecryptedKycArtifact(user.id, c.req.param('id'));
    return new Response(new Uint8Array(dec.bytes), {
      status: 200,
      headers: {
        'Content-Type': dec.mimeType,
        'Content-Disposition': `attachment; filename="${dec.filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    return handleCrmError(c, err);
  }
});

// ---------- Touchpoints & Client Portal Updates ----------

crmRoutes.get('/touchpoints', (c) => {
  const user = c.get('user');
  return c.json({
    touchpoints: listCrmTouchpoints(user.id, {
      matterId: c.req.query('matterId'),
      leadId: c.req.query('leadId'),
      contactId: c.req.query('contactId'),
    }),
  });
});

crmRoutes.post('/touchpoints', async (c) => {
  const user = c.get('user');
  try {
    const body = touchpointCreateSchema.parse(await c.req.json());
    const touchpoint = addCrmTouchpoint(user.id, body);
    return c.json({ touchpoint }, 201);
  } catch (err) {
    return handleCrmError(c, err);
  }
});

// ---------- Offline Agent Recheck Queue ----------

crmRoutes.get('/rechecks', (c) => {
  const user = c.get('user');
  return c.json({
    rechecks: listCrmRechecks(user.id, {
      status: c.req.query('status'),
      matterId: c.req.query('matterId'),
      leadId: c.req.query('leadId'),
    }),
  });
});

crmRoutes.post('/rechecks', async (c) => {
  const user = c.get('user');
  try {
    const body = recheckCreateSchema.parse(await c.req.json());
    const recheck = scheduleCrmRecheck({ userId: user.id, ...body });
    return c.json({ recheck }, 201);
  } catch (err) {
    return handleCrmError(c, err);
  }
});

crmRoutes.patch('/rechecks/:id', async (c) => {
  const user = c.get('user');
  const body = z.object({ status: z.enum(['completed', 'dismissed', 'pending']) }).parse(await c.req.json());
  const recheck = updateCrmRecheckStatus(user.id, c.req.param('id'), body.status);
  if (!recheck) return c.json({ error: 'Recheck item not found' }, 404);
  return c.json({ recheck });
});

crmRoutes.post('/rechecks/sweep', async (c) => {
  const user = c.get('user');
  const res = await sweepCrmRechecks({ userId: user.id });
  return c.json({ ok: true, ...res });
});
