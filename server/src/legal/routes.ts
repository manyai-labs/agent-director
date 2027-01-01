import { Hono } from 'hono';
import { z } from 'zod';
import { UserError } from '../bots.js';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { buildRule4061Schedules } from './bundler.js';
import {
  buildMatterCaseGuide,
  updateMatterGuideProgress,
  type ProceedingTrack,
} from './case-guide.js';
import { listMatterCitations } from './citation-gate.js';
import { exportAnonymizedDeadlinesIcs } from './local-tools.js';
import {
  addMatterParty,
  addMatterTimeEntry,
  adjournMatterHearingDeadlines,
  checkMatterConflicts,
  createMatter,
  createMatterDeadline,
  deleteMatter,
  deleteMatterDeadline,
  exportTimeEntriesCsv,
  getMatter,
  getUserLegalProfile,
  listMatterDeadlines,
  listMatterEvidence,
  listMatterParties,
  listMatters,
  listMatterTimeEntries,
  updateMatter,
  updateMatterDeadline,
  upsertUserLegalProfile,
} from './matters.js';
import { checkMatterAccess, listPermissionsForRole, resolveMatterRole } from './matter-rbac.js';
import { computeCourtDeadlines, listJurisdictionRulepacks, localCourtIsoToUtcMs } from './rulepacks.js';
import { analysisRoutes } from './routes-analysis.js';
import { citationResearchRoutes } from './routes-citations.js';
import { disclosureRoutes } from './routes-disclosure.js';
import { enrichEvidenceForApi, evidenceRoutes } from './routes-evidence.js';
import { filingsRoutes } from './routes-filings.js';
import { firmRoutes } from './routes-firm.js';
import { litigationRoutes } from './routes-litigation.js';
import { phase6Routes } from './routes-phase6.js';
import { crmRoutes } from './routes-crm.js';
import { deployLegalTeam } from './team-deploy.js';

/**
 * Legal AI Workbench REST API (`/api/legal`).
 *
 * Modular Hono aggregator mounting:
 * - Core profile, jurisdictions, team deploy, conflict checks, matters CRUD, parties,
 *   citations, deadlines, time log & Case Coach (`routes.ts`)
 * - Evidence streaming upload (≤500 MB), `.eml` ingest, OCR, hostile quarantine,
 *   destructive PDF redactor & Portal ZIP (`routes-evidence.ts`)
 * - Filings assembly, offline validation, hard-gated attest/export & Motion Record bundler (`routes-filings.ts`)
 * - Official court forms, firm precedents, timeline, contradictions & hearing prep (`routes-analysis.ts`)
 * - Bates stamping, Form 57B Costs Outline, SRL Guided Intake & `.matter.enc` archives (`routes-litigation.ts`)
 */

const profilePatchSchema = z.object({
  workspaceMode: z.enum(['lawyer', 'srl']).optional(),
  defaultJurisdiction: z.string().trim().min(1).max(64).optional(),
  firmName: z.string().max(160).nullable().optional(),
  barNumber: z.string().max(80).nullable().optional(),
  acknowledgeSrlDisclaimer: z.boolean().optional(),
  srlDisclaimerVersion: z.string().trim().min(1).max(64).optional(),
});

const partySchema = z.object({
  role: z.string().trim().min(1).max(60),
  fullName: z.string().trim().min(1).max(200),
  aliases: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  isMinor: z.boolean().optional(),
  redactInFilings: z.boolean().optional(),
});

const createMatterSchema = z.object({
  title: z.string().trim().min(1).max(200),
  matterNumber: z.string().trim().max(64).nullable().optional(),
  jurisdiction: z.string().trim().min(1).max(64).optional(),
  courtName: z.string().trim().max(160).nullable().optional(),
  courtFileNumber: z.string().trim().max(80).nullable().optional(),
  practiceArea: z.string().trim().max(80).nullable().optional(),
  workspaceMode: z.enum(['lawyer', 'srl']).optional(),
  privacyTier: z.enum(['standard_cloud', 'zero_retention_cloud', 'strict_local']).optional(),
  qcLaw25PiaAttested: z.boolean().optional(),
  legalHold: z.boolean().optional(),
  spoolEnabled: z.boolean().optional(),
  conflictStatus: z.string().trim().max(40).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  parties: z.array(partySchema).max(50).optional(),
});

const updateMatterSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  matterNumber: z.string().trim().max(64).nullable().optional(),
  jurisdiction: z.string().trim().min(1).max(64).optional(),
  courtName: z.string().trim().max(160).nullable().optional(),
  courtFileNumber: z.string().trim().max(80).nullable().optional(),
  practiceArea: z.string().trim().max(80).nullable().optional(),
  workspaceMode: z.enum(['lawyer', 'srl']).optional(),
  privacyTier: z.enum(['standard_cloud', 'zero_retention_cloud', 'strict_local']).optional(),
  qcLaw25PiaAttested: z.boolean().optional(),
  status: z.string().trim().min(1).max(40).optional(),
  legalHold: z.boolean().optional(),
  spoolEnabled: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const conflictCheckSchema = z.object({
  matterId: z.string().trim().min(1).max(80).optional(),
  excludeMatterId: z.string().trim().min(1).max(80).optional(),
  parties: z
    .array(
      z.object({
        fullName: z.string().trim().min(1).max(200),
        role: z.string().trim().min(1).max(60),
        aliases: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
      }),
    )
    .max(50)
    .optional(),
  candidateParties: z
    .array(
      z.object({
        fullName: z.string().trim().min(1).max(200),
        role: z.string().trim().min(1).max(60),
        aliases: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
      }),
    )
    .max(50)
    .optional(),
});

const deadlineCreateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  dueAt: z.number().finite(),
  ruleRef: z.string().trim().max(120).optional(),
  notes: z.string().max(2000).optional(),
  status: z.string().trim().max(32).optional(),
});

const deadlinePatchSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  dueAt: z.number().finite().optional(),
  ruleRef: z.string().trim().max(120).optional(),
  notes: z.string().max(2000).optional(),
  status: z.string().trim().max(32).optional(),
});

const computeDeadlinesSchema = z.object({
  jurisdiction: z.string().trim().min(1).max(64).optional(),
  jurisdictionId: z.string().trim().min(1).max(64).optional(),
  eventType: z.string().trim().max(64).optional(),
  triggerDate: z.string().trim().max(32).optional(),
  hearingDate: z.string().trim().max(32).optional(),
  serviceDate: z.string().trim().max(32).optional(),
  responseServiceDate: z.string().trim().max(32).optional(),
  ruleIds: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
  matterId: z.string().trim().min(1).max(80).optional(),
  save: z.boolean().optional(),
});

const timeEntrySchema = z.object({
  durationMinutes: z.number().int().min(1).max(24 * 60),
  description: z.string().trim().min(1).max(1000),
  billable: z.boolean().optional(),
  runId: z.string().trim().max(80).nullable().optional(),
});

const deployTeamSchema = z
  .object({
    includeOllama: z.boolean().optional(),
    includeCanlaw: z.boolean().optional(),
    includeGraphiti: z.boolean().optional(),
    createWarRoom: z.boolean().optional(),
    syncPrompts: z.boolean().optional(),
  })
  .optional();

const guidePatchSchema = z.object({
  proceedingTrack: z
    .enum(['bring_motion', 'respond_motion', 'start_claim', 'judicial_review', 'general_filing'])
    .optional(),
  manualSteps: z.record(z.string(), z.boolean()).optional(),
});

export const legalApi = new Hono<AuthVars>();
legalApi.use('*', requireUser);
legalApi.route('/crm', crmRoutes);

// ---------- 1. User Legal Profile (Lawyer vs SRL) ----------

legalApi.get('/profile', (c) => {
  const user = c.get('user');
  return c.json({ profile: getUserLegalProfile(user.id) });
});

const handleProfileUpdate = async (c: any) => {
  const user = c.get('user');
  const body = profilePatchSchema.parse(await c.req.json());
  const profile = upsertUserLegalProfile(user.id, {
    workspaceMode: body.workspaceMode,
    defaultJurisdiction: body.defaultJurisdiction,
    firmName: body.firmName === null ? '' : body.firmName,
    barNumber: body.barNumber === null ? '' : body.barNumber,
    acknowledgeSrlDisclaimer: body.acknowledgeSrlDisclaimer,
    srlDisclaimerVersion: body.srlDisclaimerVersion,
  });
  return c.json({ profile });
};

legalApi.patch('/profile', handleProfileUpdate);
legalApi.put('/profile', handleProfileUpdate);

// ---------- 2. Jurisdictions & 1-Click Legal Team ----------

legalApi.get('/jurisdictions', (c) => {
  const jurisdictions = listJurisdictionRulepacks().map((rp) => {
    const firstPortal = Object.values(rp.pdf_technical.portals)[0];
    const aiDir = rp.citations_and_ai.ai_declaration.required
      ? rp.citations_and_ai.ai_declaration.rule_ref
      : rp.citations_and_ai.factum_authenticity_cert.rule_ref;
    return {
      id: rp.id,
      name: rp.name,
      shortName: rp.short_name,
      country: rp.country,
      provinceOrScope: rp.province_or_scope,
      courtName: rp.court_name,
      courtSystem: rp.court_system,
      effectiveDate: rp.effective_date,
      rulesCitation: rp.governing_rules[0]?.citation,
      aiPracticeDirection: aiDir,
      dualCopyRequired: rp.redaction.dual_copy_required,
      dualCopyRedaction: rp.redaction.dual_copy_required,
      requiresAiDeclaration: rp.citations_and_ai.ai_declaration.required,
      requiresAuthenticityCert: rp.citations_and_ai.factum_authenticity_cert.required,
      requiresPdfA: rp.pdf_technical.require_pdfa,
      portalName: firstPortal?.name,
      portalUrl: rp.practice_directions[0]?.url,
      forms: Object.values(rp.forms).map((f) => ({
        code: f.code,
        title: f.title,
        ruleRef: f.rule_ref,
      })),
    };
  });
  return c.json({ jurisdictions });
});

legalApi.post('/deploy-team', async (c) => {
  const user = c.get('user');
  const rawBody = await c.req.json().catch(() => ({}));
  const body = deployTeamSchema.parse(rawBody) ?? {};
  try {
    const result = await deployLegalTeam(user.id, body);
    return c.json({
      ...result,
      canlaw: {
        ...result.canlaw,
        ok: result.canlaw.active,
      },
    });
  } catch (err: any) {
    if (err instanceof UserError) {
      const status = /MAX_BOTS/i.test(err.message) ? 409 : 400;
      return c.json({ ok: false, error: err.message }, status);
    }
    return c.json({ ok: false, error: String(err?.message ?? err) }, 500);
  }
});

// ---------- 3. Conflict Checks (registered BEFORE /matters/:id) ----------

const handleConflictCheck = async (c: any) => {
  const user = c.get('user');
  const body = conflictCheckSchema.parse(await c.req.json());
  const candidates = body.parties ?? body.candidateParties ?? [];
  const matterId = body.matterId ?? body.excludeMatterId;
  if (matterId && !getMatter(user.id, matterId)) {
    return c.json({ error: 'Matter not found' }, 404);
  }
  const result = checkMatterConflicts(user.id, {
    matterId,
    candidateParties: candidates,
  });
  const matches = result.matches.map((m) => ({
    matterId: m.matchedMatterId,
    matterTitle: m.matchedMatterTitle,
    matterNumber: m.matchedMatterNumber || null,
    existingPartyName: m.matchedPartyName,
    existingPartyRole: m.matchedPartyRole,
    queriedName: m.candidateName,
    queriedRole: m.candidateRole,
    matchType: 'exact' as const,
    severity: m.severity === 'conflict_detected' ? ('high' as const) : ('medium' as const),
    candidateName: m.candidateName,
    candidateRole: m.candidateRole,
    matchedMatterId: m.matchedMatterId,
    matchedMatterNumber: m.matchedMatterNumber,
    matchedMatterTitle: m.matchedMatterTitle,
    matchedPartyName: m.matchedPartyName,
    matchedPartyRole: m.matchedPartyRole,
    reason: m.reason,
  }));
  const apiStatus = result.status === 'clear' ? 'clear' : 'conflict_detected';
  return c.json({
    status: apiStatus,
    rawStatus: result.status,
    checkedAt: result.checkedAt,
    matches,
    summary:
      matches.length === 0
        ? 'No conflicting or matching parties found across existing matters.'
        : `${matches.length} potential party match(es) detected across existing matters. Review ethical wall obligations before proceeding.`,
  });
};

legalApi.post('/conflicts/check', handleConflictCheck);
legalApi.post('/matters/conflict-check', handleConflictCheck);

// ---------- 4. Standalone Deadlines Compute (registered BEFORE /matters/:id) ----------

const handleComputeDeadlines = async (c: any, pathMatterId?: string) => {
  const user = c.get('user');
  const body = computeDeadlinesSchema.parse(await c.req.json());
  const matterId = pathMatterId ?? body.matterId;
  const matter = matterId ? getMatter(user.id, matterId) : null;
  if (matterId && !matter) return c.json({ error: 'Matter not found' }, 404);

  const jurisdictionId = body.jurisdictionId || body.jurisdiction || matter?.jurisdiction || 'ca-on-scj-civil';
  let hearingDate = body.hearingDate;
  let serviceDate = body.serviceDate;
  let responseServiceDate = body.responseServiceDate;

  if (body.triggerDate) {
    const et = (body.eventType || 'hearing_date').trim().toLowerCase();
    if (et.includes('response') || et.includes('reply')) {
      responseServiceDate = responseServiceDate ?? body.triggerDate;
    } else if (
      et.includes('service') ||
      et.includes('claim') ||
      et.includes('judicial_review') ||
      et.includes('decision') ||
      et.includes('originating')
    ) {
      serviceDate = serviceDate ?? body.triggerDate;
    } else {
      hearingDate = hearingDate ?? body.triggerDate;
    }
  }

  if (body.save && matter) {
    const access = checkMatterAccess(user.id, matter.id, 'write_evidence');
    if (!access.ok) return c.json({ error: access.error }, access.status);
  }

  try {
    const computed = computeCourtDeadlines({
      jurisdictionId,
      hearingDate,
      serviceDate,
      responseServiceDate,
      ruleIds: body.ruleIds,
    });
    const deadlines = computed.deadlines.map((d) => ({
      ...d,
      title: d.label,
      dueAt: localCourtIsoToUtcMs(d.dueAtIso, jurisdictionId),
      dueDateIso: d.dueDate,
    }));
    const saved =
      body.save && matter
        ? deadlines.map((d) =>
            createMatterDeadline(user.id, matter.id, {
              title: d.title,
              ruleRef: d.ruleRef,
              dueAt: d.dueAt,
              notes: d.calculationNote,
            }),
          )
        : undefined;
    return c.json({
      jurisdictionId: computed.jurisdictionId,
      jurisdictionName: computed.jurisdictionName,
      calendar: computed.calendar,
      basis: computed.basis,
      warnings: computed.warnings,
      deadlines,
      ...(saved ? { saved } : {}),
    });
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
};

legalApi.post('/deadlines/compute', (c) => handleComputeDeadlines(c));

// Mount sub-routers with static /matters/import-archive & /filing-checks/* BEFORE /matters/:id
legalApi.route('/', filingsRoutes);
legalApi.route('/', litigationRoutes);
legalApi.route('/', firmRoutes);
legalApi.route('/', phase6Routes);
legalApi.route('/', evidenceRoutes);
legalApi.route('/', disclosureRoutes);
legalApi.route('/', citationResearchRoutes);
legalApi.route('/', analysisRoutes);

// ---------- 5. Matters CRUD ----------

legalApi.get('/matters', (c) => {
  const user = c.get('user');
  const status = c.req.query('status') || undefined;
  const workspaceMode = c.req.query('workspaceMode') || undefined;
  let matters = listMatters(user.id, { status });
  if (workspaceMode === 'lawyer' || workspaceMode === 'srl') {
    matters = matters.filter((m) => m.workspaceMode === workspaceMode);
  }
  return c.json({ matters });
});

legalApi.post('/matters', async (c) => {
  const user = c.get('user');
  const body = createMatterSchema.parse(await c.req.json());
  try {
    const matter = createMatter(user.id, {
      title: body.title,
      matterNumber: body.matterNumber ?? undefined,
      jurisdiction: body.jurisdiction,
      courtName: body.courtName ?? undefined,
      courtFileNumber: body.courtFileNumber ?? undefined,
      practiceArea: body.practiceArea ?? undefined,
      workspaceMode: body.workspaceMode,
      privacyTier: body.privacyTier,
      qcLaw25PiaAttested: body.qcLaw25PiaAttested,
      legalHold: body.legalHold,
      spoolEnabled: body.spoolEnabled,
      metadata: body.metadata,
      parties: body.parties,
    });
    const parties = listMatterParties(user.id, matter.id);
    return c.json({ matter, parties }, 201);
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

legalApi.get('/matters/:id', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const myRole = resolveMatterRole(user.id, matter.id);
  return c.json({
    matter,
    myRole,
    myPermissions: listPermissionsForRole(myRole),
    parties: listMatterParties(user.id, matter.id),
    evidence: listMatterEvidence(user.id, matter.id).map((e) => enrichEvidenceForApi(matter.id, e)),
    citations: listMatterCitations(matter.id),
    deadlines: listMatterDeadlines(user.id, matter.id),
  });
});

legalApi.patch('/matters/:id', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const body = updateMatterSchema.parse(await c.req.json());
  const matter = updateMatter(user.id, c.req.param('id'), {
    title: body.title,
    matterNumber: body.matterNumber === null ? '' : body.matterNumber,
    jurisdiction: body.jurisdiction,
    courtName: body.courtName === null ? '' : body.courtName,
    courtFileNumber: body.courtFileNumber === null ? '' : body.courtFileNumber,
    practiceArea: body.practiceArea === null ? '' : body.practiceArea,
    workspaceMode: body.workspaceMode,
    privacyTier: body.privacyTier,
    qcLaw25PiaAttested: body.qcLaw25PiaAttested,
    status: body.status,
    legalHold: body.legalHold,
    spoolEnabled: body.spoolEnabled,
    metadata: body.metadata,
  });
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ matter });
});

legalApi.delete('/matters/:id', (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'delete_matter');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const res = deleteMatter(user.id, c.req.param('id'));
  if (!res.ok) {
    return c.json({ error: res.error }, res.error?.includes('Legal Hold') ? 409 : 404);
  }
  return c.json({ ok: true });
});

// ---------- 6. Matter Parties ----------

legalApi.get('/matters/:id/parties', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ parties: listMatterParties(user.id, matter.id) });
});

legalApi.post('/matters/:id/parties', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = partySchema.parse(await c.req.json());
  try {
    const party = addMatterParty(user.id, matter.id, body);
    return c.json({ party }, 201);
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

// ---------- 7. Matter Citations & Rule 4.06.1 Schedules ----------

legalApi.get('/matters/:id/citations', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ citations: listMatterCitations(matter.id) });
});

legalApi.get('/matters/:id/schedules', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const rawIds = c.req.query('citationIds');
  const citationIds = rawIds
    ? rawIds
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const includeLegislationText = c.req.query('includeLegislationText') !== '0';
  const res = buildRule4061Schedules(matter.id, { citationIds, includeLegislationText });
  return c.json({
    ok: true,
    ...res,
    scheduleA: res.scheduleA.map((a) => ({
      ...a,
      citationId: a.id,
      canonicalCitation: a.citation,
      badge: a.verificationBadge,
    })),
    scheduleB: res.scheduleB.map((b) => ({
      ...b,
      citationId: b.id,
      canonicalCitation: b.citation,
    })),
    verifiedCount: res.scheduleA.length + res.scheduleB.length,
  });
});

// ---------- 8. Matter Deadlines & Anonymized .ics ----------

legalApi.get('/matters/:id/deadlines', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ deadlines: listMatterDeadlines(user.id, matter.id) });
});

legalApi.post('/matters/:id/deadlines', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = deadlineCreateSchema.parse(await c.req.json());
  const deadline = createMatterDeadline(user.id, matter.id, body);
  return c.json({ deadline }, 201);
});

legalApi.patch('/matters/:id/deadlines/:deadlineId', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const body = deadlinePatchSchema.parse(await c.req.json());
  const deadline = updateMatterDeadline(user.id, c.req.param('id'), c.req.param('deadlineId'), body);
  if (!deadline) return c.json({ error: 'Deadline not found' }, 404);
  return c.json({ deadline });
});

legalApi.delete('/matters/:id/deadlines/:deadlineId', (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const ok = deleteMatterDeadline(user.id, c.req.param('id'), c.req.param('deadlineId'));
  if (!ok) return c.json({ error: 'Deadline not found' }, 404);
  return c.json({ ok: true });
});

legalApi.post('/matters/:id/deadlines/compute', (c) => handleComputeDeadlines(c, c.req.param('id')));

const adjournDeadlinesSchema = z.object({
  oldHearingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  newHearingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().max(300).optional(),
});

legalApi.post('/matters/:id/deadlines/adjourn', async (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  const access = checkMatterAccess(user.id, matterId, 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const raw = await c.req.json().catch(() => ({}));
  const parsed = adjournDeadlinesSchema.safeParse(raw);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid adjournment payload.' }, 400);
  }
  try {
    const res = adjournMatterHearingDeadlines(user.id, matterId, parsed.data);
    return c.json(res);
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

const handleDeadlinesIcs = (c: any) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const deadlines = listMatterDeadlines(user.id, matter.id);
  const parties = listMatterParties(user.id, matter.id);
  const redactNames = parties.flatMap((p) => [p.fullName, ...p.aliases]);
  const code = matter.matterNumber || matter.id;
  const ics = exportAnonymizedDeadlinesIcs({
    matterCode: code,
    deadlines,
    redactNames,
  });
  const safeFile = code.replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
  return new Response(ics, {
    status: 200,
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safeFile}-deadlines.ics"`,
      'Cache-Control': 'no-store',
    },
  });
};

legalApi.get('/matters/:id/deadlines.ics', handleDeadlinesIcs);
legalApi.get('/matters/:id/deadlines/ics', handleDeadlinesIcs);

// ---------- 9. Matter Time Entries & CSV ----------

legalApi.get('/matters/:id/time', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const entries = listMatterTimeEntries(user.id, matter.id);
  const totalMinutes = entries.reduce((sum, e) => sum + e.durationMinutes, 0);
  const billableMinutes = entries.filter((e) => e.billable).reduce((sum, e) => sum + e.durationMinutes, 0);
  return c.json({ entries, totalMinutes, billableMinutes });
});

legalApi.post('/matters/:id/time', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = timeEntrySchema.parse(await c.req.json());
  const entry = addMatterTimeEntry(user.id, matter.id, body);
  return c.json({ entry }, 201);
});

const handleTimeCsv = (c: any) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const entries = listMatterTimeEntries(user.id, matter.id);
  const csv = exportTimeEntriesCsv(matter, entries);
  const safeFile = (matter.matterNumber || matter.id).replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safeFile}-time.csv"`,
      'Cache-Control': 'no-store',
    },
  });
};

legalApi.get('/matters/:id/time.csv', handleTimeCsv);
legalApi.get('/matters/:id/time/csv', handleTimeCsv);

// ---------- 10. Interactive Step-by-Step Case Coach Guide ----------

legalApi.get('/matters/:id/guide', (c) => {
  const user = c.get('user');
  const track = c.req.query('track');
  const guide = buildMatterCaseGuide(user.id, c.req.param('id'), track);
  if (!guide) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ ok: true, guide });
});

legalApi.patch('/matters/:id/guide', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const body = guidePatchSchema.parse(await c.req.json());
  const guide = updateMatterGuideProgress(user.id, c.req.param('id'), {
    proceedingTrack: body.proceedingTrack as ProceedingTrack | undefined,
    manualSteps: body.manualSteps,
  });
  if (!guide) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ ok: true, guide });
});
