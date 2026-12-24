import { execFileSync } from 'node:child_process';
import fsSync from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { db } from '../db.js';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { getBotRow, updateRow } from '../store.js';
import {
  listMatterCitations,
  registerUploadedAuthorityPdfText,
} from './citation-gate.js';
import { exportAnonymizedDeadlinesIcs } from './local-tools.js';
import {
  addMatterParty,
  addMatterTimeEntry,
  attestMatterFilingCheck,
  checkMatterConflicts,
  createMatter,
  createMatterDeadline,
  deleteMatter,
  deleteMatterDeadline,
  exportTimeEntriesCsv,
  getMatter,
  getMatterFilingCheck,
  getUserLegalProfile,
  listMatterDeadlines,
  listMatterEvidence,
  listMatterFilingChecks,
  listMatterParties,
  listMatters,
  listMatterTimeEntries,
  recordLegalAudit,
  resolveMatterFilePath,
  storeOriginalEvidence,
  updateMatter,
  updateMatterDeadline,
  upsertUserLegalProfile,
} from './matters.js';
import { computeCourtDeadlines, listJurisdictionRulepacks } from './rulepacks.js';
import {
  extractArtifactsMeta,
  runAssembleAndValidateForMatter,
  runOfflineValidateForMatter,
  serializeFilingCheckForApi,
} from './tools.js';
import type { EvidenceSourceOrigin } from '../types.js';

/**
 * Legal AI Workbench REST API (`/api/legal`).
 *
 * Security & Compliance Invariants:
 * - Every route requires an authenticated user (`requireUser`) and enforces strict `matter.user_id === user.id`.
 * - 25 MB multipart exhibit uploads write append-only `0444` originals with SHA-256 digests.
 * - Export endpoint (`GET /filing-checks/:id/export` & `GET /matters/:id/filing-checks/:checkId/export`)
 *   enforces a HARD GATE: HTTP 422 if `verdict === 'block'`, HTTP 403 if `attested_by_user_at IS NULL`,
 *   and `realpathSync` containment strictly inside `$DATA_DIR/matters/<matterId>/filings/`.
 * - Supports both `web/src/lib/legalApi.ts` canonical paths and `/filings/*`, `/conflicts/check`, `/matters/conflict-check` aliases.
 */

const MAX_EVIDENCE_BYTES = 25 * 1024 * 1024;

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

const SOURCE_ORIGINS = new Set<EvidenceSourceOrigin>([
  'client_provided',
  'opposing_discovery_r30_1',
  'crown_disclosure',
  'public_record',
]);

function tryExecOffline(bin: string, args: string[]): string | null {
  try {
    return execFileSync(bin, args, {
      encoding: 'utf8',
      timeout: 20_000,
      maxBuffer: 12 * 1024 * 1024,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
    });
  } catch {
    return null;
  }
}

function extractPdfInfoOffline(pdfPath: string): { text: string; pageCount: number | null } {
  const info = tryExecOffline('pdfinfo', [pdfPath]);
  let pageCount: number | null = null;
  if (info) {
    const m = info.match(/^Pages:\s+(\d+)/m);
    if (m) pageCount = Number(m[1]);
  }
  const text = (tryExecOffline('pdftotext', [pdfPath, '-']) ?? '').trim();
  return { text, pageCount };
}

function lookupOwnedFilingCheck(userId: string, checkId: string, expectedMatterId?: string) {
  const row = db
    .prepare(
      `SELECT fc.id, fc.matter_id
       FROM matter_filing_checks fc
       JOIN matters m ON m.id = fc.matter_id
       WHERE fc.id=? AND m.user_id=?`,
    )
    .get(checkId, userId) as { id: string; matter_id: string } | undefined;
  if (!row) return null;
  if (expectedMatterId && row.matter_id !== expectedMatterId) return null;
  return getMatterFilingCheck(row.matter_id, row.id);
}

function markFilingCheckCardsAttested(userId: string, matterId: string, checkId: string, attestedAt: number) {
  const bots = db.prepare('SELECT id, generation FROM bots WHERE user_id=?').all(userId) as {
    id: string;
    generation: number;
  }[];
  for (const b of bots) {
    const rows = db
      .prepare(
        "SELECT seq, body FROM rows WHERE bot_id=? AND generation=? AND kind='card' AND (matter_id=? OR matter_id IS NULL) ORDER BY seq DESC LIMIT 40",
      )
      .all(b.id, b.generation, matterId) as { seq: number; body: string }[];
    for (const r of rows) {
      try {
        const body = JSON.parse(r.body);
        if (body?.type === 'card' && body.card === 'filing_check' && body.checkId === checkId) {
          updateRow(b.id, r.seq, { ...body, attestedByUserAt: attestedAt, status: 'attested' });
        }
      } catch {
        /* ignore malformed row */
      }
    }
  }
}

export const legalApi = new Hono<AuthVars>();
legalApi.use('*', requireUser);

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

// ---------- 2. Jurisdictions ----------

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
    // Fields expected by web/src/lib/legalApi.ts
    matterId: m.matchedMatterId,
    matterTitle: m.matchedMatterTitle,
    matterNumber: m.matchedMatterNumber || null,
    existingPartyName: m.matchedPartyName,
    existingPartyRole: m.matchedPartyRole,
    queriedName: m.candidateName,
    queriedRole: m.candidateRole,
    matchType: 'exact' as const,
    severity: m.severity === 'conflict_detected' ? ('high' as const) : ('medium' as const),
    // Original matters.ts fields preserved for tests/direct consumers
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
    if (et.includes('response')) responseServiceDate = responseServiceDate ?? body.triggerDate;
    else if (et.includes('service')) serviceDate = serviceDate ?? body.triggerDate;
    else hearingDate = hearingDate ?? body.triggerDate;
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
      dueAt: Date.parse(`${d.dueAtIso}Z`),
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

// ---------- 5. Standalone Filing Check Attest & Export (registered BEFORE /matters/:id) ----------

const handleAttestFilingCheck = async (c: any, checkId: string, expectedMatterId?: string) => {
  const user = c.get('user');
  const check = lookupOwnedFilingCheck(user.id, checkId, expectedMatterId);
  if (!check) return c.json({ error: 'Filing check not found' }, 404);
  const body = (await c.req.json().catch(() => ({}))) as { attested?: boolean };
  if (body?.attested === false) {
    return c.json({ error: 'Attestation cannot be revoked once confirmed; re-validate after edits.' }, 400);
  }
  const res = attestMatterFilingCheck(user.id, check.matterId, check.id);
  if (!res.ok) return c.json({ error: res.error }, res.status as any);
  if (res.check.attestedByUserAt) {
    markFilingCheckCardsAttested(user.id, res.check.matterId, res.check.id, res.check.attestedByUserAt);
  }
  return c.json({ ok: true, filingCheck: serializeFilingCheckForApi(res.check) });
};

const handleExportFilingCheck = (c: any, checkId: string, expectedMatterId?: string) => {
  const user = c.get('user');
  const check = lookupOwnedFilingCheck(user.id, checkId, expectedMatterId);
  if (!check) return c.json({ error: 'Filing check not found' }, 404);

  // HARD HUMAN & VALIDATOR GATE — ZERO BYPASS
  if (check.verdict === 'block') {
    return c.json(
      {
        error:
          'Export blocked: Pre-Filing Validator verdict is BLOCK. Resolve all blocking compliance, citation, quotation, or redaction issues before exporting.',
      },
      422,
    );
  }
  if (!check.attestedByUserAt) {
    return c.json(
      {
        error:
          'Export blocked: mandatory human review and attestation (attested_by_user_at) is required before releasing filing artifacts.',
      },
      403,
    );
  }

  const rawVariant = String(c.req.query('variant') ?? c.req.query('format') ?? 'filing_copy')
    .trim()
    .toLowerCase();
  const arts = extractArtifactsMeta(check);
  let targetRel: string | null = null;
  let mime = 'application/pdf';

  if (rawVariant === 'docx') {
    targetRel = arts.docxRelPath;
    mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  } else if (rawVariant === 'service_copy' || rawVariant === 'service_pdf') {
    targetRel = arts.servicePdfRelPath;
    mime = 'application/pdf';
  } else if (rawVariant === 'service_docx') {
    targetRel = arts.serviceDocxRelPath;
    mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  } else if (rawVariant === 'filing_copy' || rawVariant === 'pdf' || rawVariant === 'standard') {
    targetRel = arts.filingPdfRelPath ?? check.artifactPath;
    mime = targetRel?.endsWith('.docx')
      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      : 'application/pdf';
  } else {
    return c.json({ error: `Unsupported export format/variant: ${rawVariant}` }, 400);
  }

  if (!targetRel) {
    return c.json({ error: `Requested artifact variant "${rawVariant}" does not exist for this filing check.` }, 404);
  }

  try {
    const filingsDir = fsSync.realpathSync(resolveMatterFilePath(check.matterId, 'filings'));
    const absPath = resolveMatterFilePath(check.matterId, targetRel);
    if (!fsSync.existsSync(absPath)) {
      return c.json({ error: 'Filing artifact file not found on disk.' }, 404);
    }
    const realTarget = fsSync.realpathSync(absPath);
    if (!realTarget.startsWith(`${filingsDir}${path.sep}`)) {
      return c.json({ error: 'Filing export containment check failed.' }, 403);
    }
    const bytes = fsSync.readFileSync(realTarget);
    const filename = path.basename(realTarget).replace(/["\r\n]/g, '_');

    recordLegalAudit({
      userId: user.id,
      matterId: check.matterId,
      actor: 'user',
      action: 'legal:filing_exported',
      detail: { checkId: check.id, variant: rawVariant, filename, byteSize: bytes.byteLength },
    });

    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 403);
  }
};

legalApi.post('/filing-checks/:id/attest', (c) => handleAttestFilingCheck(c, c.req.param('id')));
legalApi.get('/filing-checks/:id/export', (c) => handleExportFilingCheck(c, c.req.param('id')));

// ---------- 6. Matters CRUD ----------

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
  return c.json({
    matter,
    parties: listMatterParties(user.id, matter.id),
    evidence: listMatterEvidence(user.id, matter.id).map((e) => ({ ...e, filename: path.basename(e.relPath) })),
    citations: listMatterCitations(matter.id),
    deadlines: listMatterDeadlines(user.id, matter.id),
  });
});

legalApi.patch('/matters/:id', async (c) => {
  const user = c.get('user');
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
  const res = deleteMatter(user.id, c.req.param('id'));
  if (!res.ok) {
    return c.json({ error: res.error }, res.error?.includes('Legal Hold') ? 409 : 404);
  }
  return c.json({ ok: true });
});

// ---------- 7. Matter Parties ----------

legalApi.get('/matters/:id/parties', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ parties: listMatterParties(user.id, matter.id) });
});

legalApi.post('/matters/:id/parties', async (c) => {
  const user = c.get('user');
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

// ---------- 8. Matter Evidence (25 MB Append-Only Upload + Authority PDF Upgrade) ----------

legalApi.get('/matters/:id/evidence', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const evidence = listMatterEvidence(user.id, matter.id).map((e) => ({
    ...e,
    filename: path.basename(e.relPath),
  }));
  return c.json({ evidence });
});

legalApi.post('/matters/:id/evidence', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);

  const ct = (c.req.header('content-type') ?? '').toLowerCase();
  let filename = 'exhibit.bin';
  let bytes: Buffer;
  let mimeType = 'application/octet-stream';
  let sourceOrigin: EvidenceSourceOrigin = 'client_provided';
  let exhibitLabel = '';
  let publicationBan: Record<string, unknown> | null = null;
  let isAuthorityPdf = false;
  let citation = '';
  let canliiUrl: string | null = null;

  if (ct.includes('multipart/form-data')) {
    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) {
      return c.json({ error: 'Multipart upload requires a `file` field.' }, 400);
    }
    if (file.size > MAX_EVIDENCE_BYTES) {
      return c.json({ error: 'File exceeds the 25 MB upload limit.' }, 413);
    }
    filename = file.name || 'exhibit.bin';
    mimeType = file.type || 'application/octet-stream';
    bytes = Buffer.from(await file.arrayBuffer());

    const rawOrigin = String(form.get('sourceOrigin') ?? form.get('source_origin') ?? 'client_provided').trim();
    if (SOURCE_ORIGINS.has(rawOrigin as EvidenceSourceOrigin)) {
      sourceOrigin = rawOrigin as EvidenceSourceOrigin;
    }
    exhibitLabel = String(form.get('exhibitLabel') ?? form.get('exhibit_label') ?? '').trim();
    const rawPubBan = form.get('publicationBan') ?? form.get('publication_ban');
    if (typeof rawPubBan === 'string' && rawPubBan.trim()) {
      try {
        const parsed = JSON.parse(rawPubBan);
        if (parsed && typeof parsed === 'object') publicationBan = parsed;
      } catch {
        publicationBan = { active: true, note: rawPubBan.trim() };
      }
    }
    const rawAuthFlag = String(form.get('isAuthorityPdf') ?? form.get('is_authority_pdf') ?? '').toLowerCase();
    isAuthorityPdf = rawAuthFlag === '1' || rawAuthFlag === 'true' || rawAuthFlag === 'yes';
    citation = String(form.get('citation') ?? form.get('canonicalCitation') ?? '').trim();
    const rawUrl = String(form.get('canliiUrl') ?? form.get('canlii_url') ?? '').trim();
    canliiUrl = rawUrl || null;
  } else {
    const j = (await c.req.json()) as Record<string, any>;
    filename = String(j?.filename || 'exhibit.txt').trim();
    mimeType = String(j?.mimeType || j?.mime_type || 'text/plain').trim();
    if (typeof j?.contentBase64 === 'string') {
      bytes = Buffer.from(j.contentBase64, 'base64');
    } else if (typeof j?.content === 'string') {
      bytes = Buffer.from(j.content, 'utf8');
    } else {
      return c.json({ error: 'Provide multipart `file` or JSON `content` / `contentBase64`.' }, 400);
    }
    if (bytes.byteLength > MAX_EVIDENCE_BYTES) {
      return c.json({ error: 'File exceeds the 25 MB upload limit.' }, 413);
    }
    const rawOrigin = String(j?.sourceOrigin ?? j?.source_origin ?? 'client_provided').trim();
    if (SOURCE_ORIGINS.has(rawOrigin as EvidenceSourceOrigin)) {
      sourceOrigin = rawOrigin as EvidenceSourceOrigin;
    }
    exhibitLabel = String(j?.exhibitLabel ?? j?.exhibit_label ?? '').trim();
    if (j?.publicationBan && typeof j.publicationBan === 'object') {
      publicationBan = j.publicationBan;
    }
    isAuthorityPdf = Boolean(j?.isAuthorityPdf || j?.is_authority_pdf);
    citation = String(j?.citation ?? j?.canonicalCitation ?? '').trim();
    canliiUrl = typeof j?.canliiUrl === 'string' ? j.canliiUrl.trim() : null;
  }

  try {
    const isTextLike =
      mimeType.startsWith('text/') ||
      /\.(txt|md|csv|json)$/i.test(filename);
    const isPdf = mimeType === 'application/pdf' || /\.pdf$/i.test(filename);

    let extractedText: string | null = isTextLike ? bytes.toString('utf8') : null;
    let pageCount: number | null = null;

    // Persist original append-only (`0444` + SHA-256)
    const saved = await storeOriginalEvidence({
      userId: user.id,
      matterId: matter.id,
      filename,
      bytes,
      mimeType,
      exhibitLabel,
      sourceOrigin,
      publicationBan,
      ocrText: extractedText,
      pageCount,
    });

    // If PDF, run offline `pdfinfo` + `pdftotext` on the saved immutable file to populate OCR text & page_count
    if (isPdf) {
      const absOriginal = resolveMatterFilePath(matter.id, saved.relPath);
      const pdfExtracted = extractPdfInfoOffline(absOriginal);
      pageCount = pdfExtracted.pageCount;
      extractedText = pdfExtracted.text || null;
      let ocrRel: string | null = saved.ocrTextPath;
      if (extractedText) {
        ocrRel = `evidence/ocr/${saved.id}_${path.basename(saved.relPath)}.txt`;
        const ocrAbs = resolveMatterFilePath(matter.id, ocrRel);
        fsSync.writeFileSync(ocrAbs, extractedText, { encoding: 'utf8', mode: 0o600 });
        try {
          fsSync.chmodSync(ocrAbs, 0o444);
        } catch {
          /* ignore */
        }
      }
      db.prepare('UPDATE matter_evidence SET page_count=?, ocr_text_path=? WHERE id=? AND matter_id=?').run(
        pageCount,
        ocrRel,
        saved.id,
        matter.id,
      );
      saved.pageCount = pageCount;
      saved.ocrTextPath = ocrRel;
    }

    // Upgrade `metadata_only` authority (e.g. ONSC/ONSCDC/ONCJ) to `full_text` when an official authority PDF/text is uploaded
    let authorityCitation = null;
    if ((isAuthorityPdf || citation) && citation && extractedText && extractedText.trim()) {
      authorityCitation = registerUploadedAuthorityPdfText({
        matterId: matter.id,
        canonicalCitation: citation,
        rawCitation: citation,
        canliiUrl,
        fullText: extractedText,
      });
    }

    return c.json(
      {
        evidence: { ...saved, filename: path.basename(saved.relPath) },
        ...(authorityCitation ? { authorityCitation } : {}),
      },
      201,
    );
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

// ---------- 9. Matter Citations ----------

legalApi.get('/matters/:id/citations', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ citations: listMatterCitations(matter.id) });
});

// ---------- 10. Matter Deadlines & Anonymized .ics ----------

legalApi.get('/matters/:id/deadlines', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ deadlines: listMatterDeadlines(user.id, matter.id) });
});

legalApi.post('/matters/:id/deadlines', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = deadlineCreateSchema.parse(await c.req.json());
  const deadline = createMatterDeadline(user.id, matter.id, body);
  return c.json({ deadline }, 201);
});

legalApi.patch('/matters/:id/deadlines/:deadlineId', async (c) => {
  const user = c.get('user');
  const body = deadlinePatchSchema.parse(await c.req.json());
  const deadline = updateMatterDeadline(user.id, c.req.param('id'), c.req.param('deadlineId'), body);
  if (!deadline) return c.json({ error: 'Deadline not found' }, 404);
  return c.json({ deadline });
});

legalApi.delete('/matters/:id/deadlines/:deadlineId', (c) => {
  const user = c.get('user');
  const ok = deleteMatterDeadline(user.id, c.req.param('id'), c.req.param('deadlineId'));
  if (!ok) return c.json({ error: 'Deadline not found' }, 404);
  return c.json({ ok: true });
});

legalApi.post('/matters/:id/deadlines/compute', (c) => handleComputeDeadlines(c, c.req.param('id')));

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

// ---------- 11. Matter Filings: Checks, Assemble, Validate, Attest & Hard-Gated Export ----------

const handleListFilingChecks = (c: any) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const checks = listMatterFilingChecks(user.id, matter.id).map(serializeFilingCheckForApi);
  return c.json({ filingChecks: checks });
};

legalApi.get('/matters/:id/filing-checks', handleListFilingChecks);
legalApi.get('/matters/:id/filings/checks', handleListFilingChecks);

const handleAssemble = async (c: any) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = (await c.req.json()) as Record<string, any>;
  const rawSpec = body?.spec && typeof body.spec === 'object' ? body.spec : body;
  let botId: string | null = null;
  if (typeof body?.botId === 'string' && body.botId.trim()) {
    const bot = getBotRow(body.botId.trim());
    if (bot && bot.user_id === user.id) botId = bot.id;
  }
  try {
    const res = await runAssembleAndValidateForMatter({
      userId: user.id,
      matter,
      rawSpec,
      baseFilename: typeof body?.baseFilename === 'string' ? body.baseFilename : undefined,
      enablePdfA: body?.enablePdfA !== false,
      botId,
    });
    return c.json(
      {
        filingCheck: serializeFilingCheckForApi(res.filingCheck),
        docxPath: res.artifacts.docxRelPath,
        filingPdfPath: res.artifacts.filingPdfRelPath,
        servicePdfPath: res.artifacts.servicePdfRelPath,
        assembly: res.assembly,
        validation: res.validation,
      },
      201,
    );
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
};

legalApi.post('/matters/:id/assemble', handleAssemble);
legalApi.post('/matters/:id/filings/assemble', handleAssemble);

const handleValidate = async (c: any) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = (await c.req.json()) as Record<string, any>;
  const rawSpec = body?.spec && typeof body.spec === 'object' ? body.spec : body;
  try {
    const res = runOfflineValidateForMatter({
      userId: user.id,
      matter,
      rawSpec,
      artifactPath: typeof body?.artifactPath === 'string' ? body.artifactPath : undefined,
      filingPdfPath: typeof body?.filingPdfPath === 'string' ? body.filingPdfPath : undefined,
      filingDocxPath: typeof body?.filingDocxPath === 'string' ? body.filingDocxPath : undefined,
      servicePdfPath: typeof body?.servicePdfPath === 'string' ? body.servicePdfPath : undefined,
      persistCheck: body?.persist !== false,
    });
    return c.json({
      filingCheck: res.filingCheck ? serializeFilingCheckForApi(res.filingCheck) : null,
      validation: res.validation,
    });
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
};

legalApi.post('/matters/:id/validate', handleValidate);
legalApi.post('/matters/:id/filings/validate', handleValidate);

legalApi.post('/matters/:id/filing-checks/:checkId/attest', (c) =>
  handleAttestFilingCheck(c, c.req.param('checkId'), c.req.param('id')),
);
legalApi.get('/matters/:id/filing-checks/:checkId/export', (c) =>
  handleExportFilingCheck(c, c.req.param('checkId'), c.req.param('id')),
);

// ---------- 12. Matter Time Entries & CSV ----------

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
