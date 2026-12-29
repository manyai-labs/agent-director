import fsSync from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { UserError } from '../bots.js';
import { db } from '../db.js';
import { env } from '../env.js';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { decodeHeaderValue, PayloadTooLargeError, readBoundedPrefixSync, readBoundedStreamBytes } from '../lib/stream-upload.js';
import { dispatchLegalFilingAlert } from '../notify/out-of-band.js';
import { getBotRow, updateRow } from '../store.js';
import { assembleMotionRecordBundle, buildRule4061Schedules } from './bundler.js';
import {
  buildMatterCaseGuide,
  updateMatterGuideProgress,
  type ProceedingTrack,
} from './case-guide.js';
import {
  fillOfficialCourtForm,
  inspectMatterFormTemplate,
  listOfficialFormTemplates,
} from './form-templates.js';
import {
  buildMatterContradictions,
  exportContradictionsDocx,
} from './contradictions.js';
import {
  buildMatterHearingPrepPack,
  exportHearingPrepDocx,
  exportHearingPrepPdf,
} from './hearing-prep.js';
import {
  buildCourtPortalPackageZip,
  PortalPackageGateError,
  previewCourtPortalPackage,
} from './portal-zip.js';
import {
  redactMatterExhibitPdf,
  type RedactCategory,
} from './redactor.js';
import {
  buildMatterEvidenceTimeline,
  deletePrecedent,
  exportTimelineCsv,
  exportTimelineDocx,
  listPrecedents,
  PrecedentRestrictedError,
  promoteToPrecedent,
} from './precedents-timeline.js';
import {
  listMatterCitations,
  registerUploadedAuthorityPdfText,
} from './citation-gate.js';
import {
  loadEvidenceQuarantineReport,
  screenHostileEvidence,
  type EvidenceQuarantineReport,
} from './hostile-defense.js';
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
  getMatterEvidence,
  getMatterFilingCheck,
  getUserLegalProfile,
  isRestrictedDiscoveryOrigin,
  listMatterDeadlines,
  listMatterEvidence,
  listMatterFilingChecks,
  listMatterParties,
  listMatters,
  listMatterTimeEntries,
  matterRootDir,
  recordLegalAudit,
  resolveMatterFilePath,
  storeOriginalEvidence,
  storeOriginalEvidenceFromStream,
  updateMatter,
  updateMatterDeadline,
  upsertUserLegalProfile,
} from './matters.js';
import {
  getExhibitOcrStatus,
  runExhibitOcrPipeline,
  type OcrPipelineResult,
} from './ocr-pipeline.js';
import { assertSafePdfPath, getPdfInfo, renderPdfPagePng } from './pdf-preview.js';
import { computeCourtDeadlines, listJurisdictionRulepacks } from './rulepacks.js';
import { deployLegalTeam } from './team-deploy.js';
import {
  extractArtifactsMeta,
  normalizeCourtSpecForMatter,
  runAssembleAndValidateForMatter,
  runOfflineValidateForMatter,
  serializeFilingCheckForApi,
} from './tools.js';
import type { EvidenceSourceOrigin, MatterEvidence } from '../types.js';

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

const MAX_JSON_EVIDENCE_BYTES = 25 * 1024 * 1024;
const LARGE_PDF_OCR_DEFER_BYTES = 25 * 1024 * 1024;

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
    createWarRoom: z.boolean().optional(),
  })
  .optional();

const ocrTriggerSchema = z
  .object({
    forceOcr: z.boolean().optional(),
    lang: z.string().trim().min(2).max(32).optional(),
    dpi: z.number().int().min(150).max(600).optional(),
    maxPages: z.number().int().min(1).max(50).optional(),
  })
  .optional();

const screenEvidenceSchema = z
  .object({
    useModelPrePass: z.boolean().optional(),
    botId: z.string().trim().min(1).max(80).optional(),
  })
  .optional();

const bundleRecordSchema = z.object({
  title: z.string().trim().min(1).max(200),
  jurisdiction: z.string().trim().min(1).max(64).optional(),
  includeSchedules: z.boolean().optional(),
  includeBacksheet: z.boolean().optional(),
  citationIds: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
  volumeCapPages: z.number().int().min(1).max(5000).optional(),
  volumeCapMb: z.number().positive().max(2000).optional(),
  courtName: z.string().trim().max(160).optional(),
  courtFileNumber: z.string().trim().max(80).optional(),
  deponentName: z.string().trim().max(160).optional(),
  unswornWatermark: z.union([z.string().max(200), z.boolean()]).optional(),
  items: z
    .array(
      z.object({
        tabLabel: z.string().trim().min(1).max(200),
        evidenceId: z.string().trim().min(1).max(80).optional(),
        exhibitLetter: z.string().trim().max(8).optional(),
        filingCheckId: z.string().trim().min(1).max(80).optional(),
        pdfPath: z.string().trim().min(1).max(500).optional(),
        spec: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .min(1)
    .max(100),
});

const formInspectSchema = z.object({
  evidenceId: z.string().trim().min(1).max(80),
});

const formFillSchema = z.object({
  templateId: z.string().trim().min(1).max(80).optional(),
  evidenceId: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().max(200).optional(),
  values: z.record(z.string(), z.unknown()).default({}),
  aiUsed: z.boolean().optional(),
});

const promotePrecedentSchema = z.object({
  title: z.string().trim().min(1).max(160),
  category: z.string().trim().max(40).optional(),
  jurisdiction: z.string().trim().max(64).optional(),
  formCode: z.string().trim().max(40).optional(),
  matterId: z.string().trim().max(80).nullable().optional(),
  evidenceId: z.string().trim().max(80).nullable().optional(),
  sourceOrigin: z
    .enum(['client_provided', 'opposing_discovery_r30_1', 'crown_disclosure', 'public_record'])
    .optional(),
  rawText: z.string().max(120_000).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
});

const guidePatchSchema = z.object({
  proceedingTrack: z
    .enum(['bring_motion', 'respond_motion', 'start_claim', 'judicial_review', 'general_filing'])
    .optional(),
  manualSteps: z.record(z.string(), z.boolean()).optional(),
});

const SOURCE_ORIGINS = new Set<EvidenceSourceOrigin>([
  'client_provided',
  'opposing_discovery_r30_1',
  'crown_disclosure',
  'public_record',
]);

function isPdfMimeOrExt(mimeType: string, filename: string): boolean {
  return mimeType.toLowerCase() === 'application/pdf' || /\.pdf$/i.test(filename);
}

function isImageMimeOrExt(mimeType: string, filename: string): boolean {
  const mt = mimeType.toLowerCase();
  return (
    mt === 'image/png' ||
    mt === 'image/jpeg' ||
    mt === 'image/jpg' ||
    mt === 'image/tiff' ||
    mt === 'image/tif' ||
    mt === 'image/webp' ||
    /\.(png|jpe?g|tiff?|webp)$/i.test(filename)
  );
}

function isTextMimeOrExt(mimeType: string, filename: string): boolean {
  return mimeType.toLowerCase().startsWith('text/') || /\.(txt|md|csv|json)$/i.test(filename);
}

function enrichEvidenceForApi(matterId: string, ev: MatterEvidence) {
  const ocrStatus = getExhibitOcrStatus(matterId, ev.id);
  const quarantine = loadEvidenceQuarantineReport(matterId, ev.id);
  return {
    ...ev,
    filename: path.basename(ev.relPath),
    ocrTextPath: ev.ocrTextPath ?? ocrStatus.textPath,
    ocrPdfPath: ocrStatus.ocrPdfPath,
    ocrPerformed: ocrStatus.hasSearchablePdf,
    ocr: ocrStatus,
    quarantine,
    quarantineRiskLevel: quarantine?.riskLevel ?? null,
    quarantineScreenedAt: quarantine?.screenedAt ?? null,
  };
}

function readEvidenceTextSafe(matterId: string, ev: MatterEvidence, maxBytes = 500_000): string {
  const candidates: string[] = [];
  if (ev.ocrTextPath) candidates.push(ev.ocrTextPath);
  candidates.push(`evidence/ocr/${ev.id}.txt`);
  if (isTextMimeOrExt(ev.mimeType, ev.relPath)) candidates.push(ev.relPath);

  for (const rel of candidates) {
    try {
      const abs = resolveMatterFilePath(matterId, rel);
      const lst = fsSync.lstatSync(abs, { throwIfNoEntry: false });
      if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
      return readBoundedPrefixSync(abs, maxBytes);
    } catch {
      /* try next candidate */
    }
  }
  return '';
}

function mapPdfErrorStatus(err: unknown): 400 | 403 | 404 {
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  if (msg.includes('not found') || msg.includes('does not exist')) return 404;
  if (msg.includes('escape') || msg.includes('symlink') || msg.includes('containment')) return 403;
  return 400;
}

function resolveContainedEvidencePdf(matterId: string, ev: MatterEvidence): { pdfAbs: string; allowedRoot: string } {
  const allowedRoot = fsSync.realpathSync(matterRootDir(matterId));
  const ocrPdfAbs = resolveMatterFilePath(matterId, `evidence/ocr/${ev.id}.pdf`);
  if (fsSync.existsSync(ocrPdfAbs)) {
    const safe = assertSafePdfPath(ocrPdfAbs, allowedRoot);
    return { pdfAbs: safe.realPath, allowedRoot };
  }
  const origAbs = resolveMatterFilePath(matterId, ev.relPath);
  if (!fsSync.existsSync(origAbs)) {
    throw new Error('Evidence file not found on disk.');
  }
  const safe = assertSafePdfPath(origAbs, allowedRoot);
  return { pdfAbs: safe.realPath, allowedRoot };
}

function resolveContainedFilingPdf(
  check: NonNullable<ReturnType<typeof lookupOwnedFilingCheck>>,
  rawVariant: string | undefined,
): { pdfAbs: string; allowedRoot: string; variant: 'filing_copy' | 'service_copy' } {
  const norm = String(rawVariant ?? 'filing_copy').trim().toLowerCase();
  const variant: 'filing_copy' | 'service_copy' =
    norm === 'service_copy' || norm === 'service_pdf' ? 'service_copy' : 'filing_copy';
  const arts = extractArtifactsMeta(check);
  const targetRel =
    variant === 'service_copy'
      ? arts.servicePdfRelPath
      : arts.filingPdfRelPath ?? (check.artifactPath?.toLowerCase().endsWith('.pdf') ? check.artifactPath : null);
  if (!targetRel) {
    throw new Error(`PDF variant "${variant}" not found for this filing check.`);
  }
  const allowedRoot = fsSync.realpathSync(resolveMatterFilePath(check.matterId, 'filings'));
  const absPath = resolveMatterFilePath(check.matterId, targetRel);
  const safe = assertSafePdfPath(absPath, allowedRoot);
  return { pdfAbs: safe.realPath, allowedRoot, variant };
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
    evidence: listMatterEvidence(user.id, matter.id).map((e) => enrichEvidenceForApi(matter.id, e)),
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

// ---------- 8. Matter Evidence (Streaming ≤500 MB Append-Only Upload + 300 DPI OCR + Hostile Screening + PDF Preview) ----------

legalApi.get('/matters/:id/evidence', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const evidence = listMatterEvidence(user.id, matter.id).map((e) => enrichEvidenceForApi(matter.id, e));
  return c.json({ evidence });
});

legalApi.post('/matters/:id/evidence', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);

  const ct = (c.req.header('content-type') ?? '').toLowerCase();
  const maxBytes = env.maxUploadBytes;
  const maxMb = Math.round(maxBytes / (1024 * 1024));
  let filename = 'exhibit.bin';
  let mimeType = 'application/octet-stream';
  let sourceOrigin: EvidenceSourceOrigin = 'client_provided';
  let exhibitLabel = '';
  let publicationBan: Record<string, unknown> | null = null;
  let isAuthorityPdf = false;
  let citation = '';
  let canliiUrl: string | null = null;

  let bytes: Buffer | null = null;
  let bodyStream: ReadableStream<Uint8Array> | null = null;

  const parsePubBan = (raw: unknown): Record<string, unknown> | null => {
    if (!raw) return null;
    if (typeof raw === 'object') return raw as Record<string, unknown>;
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
      } catch {
        return { active: true, note: raw.trim() };
      }
    }
    return null;
  };

  if (ct.includes('multipart/form-data')) {
    const mpCap = Math.min(maxBytes, MAX_JSON_EVIDENCE_BYTES + 2 * 1024 * 1024);
    const rawLen = Number.parseInt(c.req.header('content-length') || '', 10);
    if (Number.isFinite(rawLen) && rawLen > mpCap) {
      return c.json({ error: `Multipart upload exceeds ${Math.round(MAX_JSON_EVIDENCE_BYTES / (1024 * 1024))} MB limit; use raw binary streaming upload for files up to ${maxMb} MB.` }, 413, { Connection: 'close' });
    }
    const rawStream = c.req.raw.body;
    if (!rawStream) return c.json({ error: 'Empty multipart body.' }, 400);
    let mpBuf: Buffer;
    try {
      mpBuf = await readBoundedStreamBytes(rawStream, mpCap);
    } catch (e: any) {
      if (e instanceof PayloadTooLargeError) {
        return c.json({ error: `Multipart upload exceeds ${Math.round(MAX_JSON_EVIDENCE_BYTES / (1024 * 1024))} MB limit; use raw binary streaming upload for files up to ${maxMb} MB.` }, 413, { Connection: 'close' });
      }
      throw e;
    }
    const form = await new Response(new Uint8Array(mpBuf), {
      headers: { 'content-type': c.req.header('content-type') || 'multipart/form-data' },
    }).formData();
    const file = form.get('file');
    if (!(file instanceof File)) {
      return c.json({ error: 'Multipart upload requires a `file` field.' }, 400);
    }
    if (file.size > maxBytes) {
      return c.json({ error: `File exceeds the ${maxMb} MB upload limit.` }, 413, { Connection: 'close' });
    }
    filename = file.name || 'exhibit.bin';
    mimeType = file.type || 'application/octet-stream';
    bodyStream = file.stream() as unknown as ReadableStream<Uint8Array>;

    const rawOrigin = String(form.get('sourceOrigin') ?? form.get('source_origin') ?? 'client_provided').trim();
    if (SOURCE_ORIGINS.has(rawOrigin as EvidenceSourceOrigin)) {
      sourceOrigin = rawOrigin as EvidenceSourceOrigin;
    }
    exhibitLabel = String(form.get('exhibitLabel') ?? form.get('exhibit_label') ?? '').trim();
    publicationBan = parsePubBan(form.get('publicationBan') ?? form.get('publication_ban'));
    const rawAuthFlag = String(form.get('isAuthorityPdf') ?? form.get('is_authority_pdf') ?? '').toLowerCase();
    isAuthorityPdf = rawAuthFlag === '1' || rawAuthFlag === 'true' || rawAuthFlag === 'yes';
    citation = String(form.get('citation') ?? form.get('canonicalCitation') ?? '').trim();
    const rawUrl = String(form.get('canliiUrl') ?? form.get('canlii_url') ?? '').trim();
    canliiUrl = rawUrl || null;
  } else if (ct.includes('application/json')) {
    const jsonRawCap = Math.min(maxBytes, Math.ceil(MAX_JSON_EVIDENCE_BYTES * 1.4));
    const rawStream = c.req.raw.body;
    if (!rawStream) return c.json({ error: 'Empty JSON body.' }, 400);
    let jsonBuf: Buffer;
    try {
      jsonBuf = await readBoundedStreamBytes(rawStream, jsonRawCap);
    } catch (e: any) {
      if (e instanceof PayloadTooLargeError) {
        return c.json({ error: `JSON upload exceeds ${Math.round(MAX_JSON_EVIDENCE_BYTES / (1024 * 1024))} MB limit; use raw binary streaming upload for files up to ${maxMb} MB.` }, 413, { Connection: 'close' });
      }
      throw e;
    }
    const j = JSON.parse(jsonBuf.toString('utf8')) as Record<string, any>;
    filename = String(j?.filename || 'exhibit.txt').trim();
    mimeType = String(j?.mimeType || j?.mime_type || 'text/plain').trim();
    if (typeof j?.contentBase64 === 'string') {
      bytes = Buffer.from(j.contentBase64, 'base64');
    } else if (typeof j?.content === 'string') {
      bytes = Buffer.from(j.content, 'utf8');
    } else {
      return c.json({ error: 'Provide raw binary body, multipart `file`, or JSON `content` / `contentBase64`.' }, 400);
    }
    const jsonCap = Math.min(maxBytes, MAX_JSON_EVIDENCE_BYTES);
    if (bytes.byteLength > jsonCap) {
      return c.json({ error: `JSON evidence upload exceeds ${Math.round(jsonCap / (1024 * 1024))} MB; stream binary or multipart for files up to ${maxMb} MB.` }, 413, { Connection: 'close' });
    }
    const rawOrigin = String(j?.sourceOrigin ?? j?.source_origin ?? 'client_provided').trim();
    if (SOURCE_ORIGINS.has(rawOrigin as EvidenceSourceOrigin)) {
      sourceOrigin = rawOrigin as EvidenceSourceOrigin;
    }
    exhibitLabel = String(j?.exhibitLabel ?? j?.exhibit_label ?? '').trim();
    publicationBan = parsePubBan(j?.publicationBan);
    isAuthorityPdf = Boolean(j?.isAuthorityPdf || j?.is_authority_pdf);
    citation = String(j?.citation ?? j?.canonicalCitation ?? '').trim();
    canliiUrl = typeof j?.canliiUrl === 'string' ? j.canliiUrl.trim() : null;
  } else {
    // Raw binary streaming upload (primary Web UI path — zero RAM buffering up to MAX_UPLOAD_MB)
    filename =
      decodeHeaderValue(c.req.header('x-file-name')) ||
      decodeHeaderValue(c.req.query('filename')) ||
      'exhibit.bin';
    mimeType =
      decodeHeaderValue(c.req.header('x-file-mime')) ||
      decodeHeaderValue(c.req.query('mimeType')) ||
      (ct && ct !== 'application/octet-stream' ? ct.split(';')[0].trim() : 'application/octet-stream');
    const rawOrigin = decodeHeaderValue(c.req.header('x-source-origin') ?? c.req.query('sourceOrigin'), 'client_provided');
    if (SOURCE_ORIGINS.has(rawOrigin as EvidenceSourceOrigin)) {
      sourceOrigin = rawOrigin as EvidenceSourceOrigin;
    }
    exhibitLabel = decodeHeaderValue(c.req.header('x-exhibit-label') ?? c.req.query('exhibitLabel'));
    publicationBan = parsePubBan(decodeHeaderValue(c.req.header('x-publication-ban') ?? c.req.query('publicationBan')));
    const rawAuthFlag = decodeHeaderValue(c.req.header('x-is-authority-pdf') ?? c.req.query('isAuthorityPdf')).toLowerCase();
    isAuthorityPdf = rawAuthFlag === '1' || rawAuthFlag === 'true' || rawAuthFlag === 'yes';
    citation = decodeHeaderValue(c.req.header('x-citation') ?? c.req.query('citation'));
    const rawUrl = decodeHeaderValue(c.req.header('x-canlii-url') ?? c.req.query('canliiUrl'));
    canliiUrl = rawUrl || null;
    bodyStream = c.req.raw.body;
    if (!bodyStream) {
      return c.json({ error: 'Empty upload body.' }, 400);
    }
  }

  try {
    const isTextLike = isTextMimeOrExt(mimeType, filename);
    const isPdf = isPdfMimeOrExt(mimeType, filename);
    const isImage = isImageMimeOrExt(mimeType, filename);

    let extractedText: string | null = isTextLike && bytes ? bytes.toString('utf8') : null;

    // Persist original append-only (`0444` + SHA-256)
    const saved = bodyStream
      ? await storeOriginalEvidenceFromStream({
          userId: user.id,
          matterId: matter.id,
          filename,
          stream: bodyStream,
          maxBytes,
          mimeType,
          exhibitLabel,
          sourceOrigin,
          publicationBan,
          pageCount: null,
        })
      : await storeOriginalEvidence({
          userId: user.id,
          matterId: matter.id,
          filename,
          bytes: bytes!,
          mimeType,
          exhibitLabel,
          sourceOrigin,
          publicationBan,
          ocrText: extractedText,
          pageCount: null,
        });

    // Automatically run text-layer extraction / 300 DPI OCR on PDFs, images, or streamed text exhibits
    let ocr: OcrPipelineResult | null = null;
    if (isPdf || isImage || (isTextLike && !extractedText && saved.byteSize <= 25 * 1024 * 1024)) {
      const absOriginal = resolveMatterFilePath(matter.id, saved.relPath);
      try {
        ocr = await runExhibitOcrPipeline({
          matterId: matter.id,
          evidenceId: saved.id,
          originalAbsPath: absOriginal,
          mimeType,
          deferTesseractIfScanned: saved.byteSize > LARGE_PDF_OCR_DEFER_BYTES,
        });
      } catch (ocrErr: any) {
        ocr = {
          ocrPerformed: false,
          hasTextLayer: false,
          textPath: null,
          ocrPdfPath: null,
          pageCount: null,
          textChars: 0,
          warning: `OCR failed: ${String(ocrErr?.message ?? ocrErr).slice(0, 240)}`,
        };
      }
    }

    const latestSaved = getMatterEvidence(matter.id, saved.id) ?? saved;
    if (!extractedText) {
      const fromOcr = readEvidenceTextSafe(matter.id, latestSaved);
      if (fromOcr.trim()) extractedText = fromOcr;
    }

    // Automatically run Hostile Opposing-Evidence Quarantine screening on opposing discovery & Crown disclosure
    let quarantine: EvidenceQuarantineReport | null = null;
    if (isRestrictedDiscoveryOrigin(sourceOrigin)) {
      try {
        quarantine = await screenHostileEvidence({
          userId: user.id,
          matterId: matter.id,
          evidenceId: latestSaved.id,
          sourceOrigin,
          rawText: extractedText ?? '',
        });
      } catch {
        quarantine = null;
      }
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
        evidence: enrichEvidenceForApi(matter.id, latestSaved),
        ocr,
        quarantine,
        ...(authorityCitation ? { authorityCitation } : {}),
      },
      201,
    );
  } catch (err: any) {
    if (err instanceof PayloadTooLargeError) {
      return c.json({ error: err.message }, 413, { Connection: 'close' });
    }
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

legalApi.post('/matters/:id/evidence/:evidenceId/ocr', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const ev = getMatterEvidence(matter.id, c.req.param('evidenceId'));
  if (!ev) return c.json({ error: 'Evidence not found' }, 404);

  const rawBody = await c.req.json().catch(() => ({}));
  const body = ocrTriggerSchema.parse(rawBody) ?? {};

  try {
    const absOriginal = resolveMatterFilePath(matter.id, ev.relPath);
    const ocr = await runExhibitOcrPipeline({
      matterId: matter.id,
      evidenceId: ev.id,
      originalAbsPath: absOriginal,
      mimeType: ev.mimeType,
      forceOcr: body.forceOcr,
      lang: body.lang,
      dpi: body.dpi,
      maxPages: body.maxPages,
    });
    const latestEv = getMatterEvidence(matter.id, ev.id) ?? ev;
    return c.json({
      ok: true,
      ...ocr,
      ocr,
      evidence: enrichEvidenceForApi(matter.id, latestEv),
    });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

legalApi.post('/matters/:id/evidence/:evidenceId/screen', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const ev = getMatterEvidence(matter.id, c.req.param('evidenceId'));
  if (!ev) return c.json({ error: 'Evidence not found' }, 404);

  const rawBody = await c.req.json().catch(() => ({}));
  const body = screenEvidenceSchema.parse(rawBody) ?? {};

  try {
    let rawText = readEvidenceTextSafe(matter.id, ev);
    if (!rawText.trim() && (isPdfMimeOrExt(ev.mimeType, ev.relPath) || isImageMimeOrExt(ev.mimeType, ev.relPath))) {
      try {
        const absOriginal = resolveMatterFilePath(matter.id, ev.relPath);
        await runExhibitOcrPipeline({
          matterId: matter.id,
          evidenceId: ev.id,
          originalAbsPath: absOriginal,
          mimeType: ev.mimeType,
        });
        const refreshed = getMatterEvidence(matter.id, ev.id) ?? ev;
        rawText = readEvidenceTextSafe(matter.id, refreshed);
      } catch {
        /* screen whatever text is available */
      }
    }

    let botId: string | undefined;
    if (body.botId) {
      const ownedBot = getBotRow(body.botId);
      if (ownedBot && ownedBot.user_id === user.id) botId = ownedBot.id;
    }

    const report = await screenHostileEvidence({
      userId: user.id,
      matterId: matter.id,
      evidenceId: ev.id,
      sourceOrigin: ev.sourceOrigin,
      rawText,
      botId,
      useModelPrePass: body.useModelPrePass,
    });
    return c.json({
      ok: true,
      report,
      quarantine: report,
      ...report,
    });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

legalApi.get('/matters/:id/evidence/:evidenceId/pdf-info', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const ev = getMatterEvidence(matter.id, c.req.param('evidenceId'));
  if (!ev) return c.json({ error: 'Evidence not found' }, 404);

  try {
    const { pdfAbs, allowedRoot } = resolveContainedEvidencePdf(matter.id, ev);
    const info = await getPdfInfo(pdfAbs, allowedRoot);
    return c.json(info);
  } catch (err: unknown) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, mapPdfErrorStatus(err));
  }
});

legalApi.get('/matters/:id/evidence/:evidenceId/page/:page', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const ev = getMatterEvidence(matter.id, c.req.param('evidenceId'));
  if (!ev) return c.json({ error: 'Evidence not found' }, 404);

  const page = Number(c.req.param('page'));
  if (!Number.isInteger(page) || page < 1) {
    return c.json({ error: 'Page number must be a positive integer.' }, 400);
  }
  const dpiRaw = c.req.query('dpi');
  const dpi = dpiRaw !== undefined ? Number(dpiRaw) : 150;

  try {
    const { pdfAbs, allowedRoot } = resolveContainedEvidencePdf(matter.id, ev);
    const rendered = await renderPdfPagePng(pdfAbs, page, dpi, allowedRoot);
    return new Response(new Uint8Array(rendered.png), {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=60',
        'X-Content-Type-Options': 'nosniff',
        'X-PDF-Page': String(rendered.page),
        'X-PDF-Page-Count': String(rendered.pageCount),
      },
    });
  } catch (err: unknown) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, mapPdfErrorStatus(err));
  }
});

// ---------- 9. Matter Citations ----------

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
    if (matter.privacyTier !== 'strict_local') {
      void dispatchLegalFilingAlert({
        userId: user.id,
        matterCode: matter.id,
        formCode: res.filingCheck.formCode,
        verdict: res.filingCheck.verdict,
        kind: 'filing',
      }).catch(() => {});
    }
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

// Visual PDF preview BEFORE human attestation so counsel/SRLs can inspect pages before attesting
// (strictly contained inside matter filings/ dir; /export remains hard-gated on verdict !== 'block' && attested_by_user_at).
legalApi.get('/matters/:id/filing-checks/:checkId/pdf-info', async (c) => {
  const user = c.get('user');
  const check = lookupOwnedFilingCheck(user.id, c.req.param('checkId'), c.req.param('id'));
  if (!check) return c.json({ error: 'Filing check not found' }, 404);

  try {
    const { pdfAbs, allowedRoot, variant } = resolveContainedFilingPdf(check, c.req.query('variant'));
    const info = await getPdfInfo(pdfAbs, allowedRoot);
    return c.json({ ...info, variant });
  } catch (err: unknown) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, mapPdfErrorStatus(err));
  }
});

legalApi.get('/matters/:id/filing-checks/:checkId/page/:page', async (c) => {
  const user = c.get('user');
  const check = lookupOwnedFilingCheck(user.id, c.req.param('checkId'), c.req.param('id'));
  if (!check) return c.json({ error: 'Filing check not found' }, 404);

  const page = Number(c.req.param('page'));
  if (!Number.isInteger(page) || page < 1) {
    return c.json({ error: 'Page number must be a positive integer.' }, 400);
  }
  const dpiRaw = c.req.query('dpi');
  const dpi = dpiRaw !== undefined ? Number(dpiRaw) : 150;

  try {
    const { pdfAbs, allowedRoot } = resolveContainedFilingPdf(check, c.req.query('variant'));
    const rendered = await renderPdfPagePng(pdfAbs, page, dpi, allowedRoot);
    return new Response(new Uint8Array(rendered.png), {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=60',
        'X-Content-Type-Options': 'nosniff',
        'X-PDF-Page': String(rendered.page),
        'X-PDF-Page-Count': String(rendered.pageCount),
      },
    });
  } catch (err: unknown) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, mapPdfErrorStatus(err));
  }
});

legalApi.post('/matters/:id/bundle-record', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);

  const body = bundleRecordSchema.parse(await c.req.json());

  try {
    const resolvedItems = body.items.map((item) => {
      if (item.pdfPath) {
        if (path.isAbsolute(item.pdfPath)) {
          throw new Error('Absolute pdfPath values are forbidden; use matter-relative paths.');
        }
        // Validate strict containment inside the active matter directory
        const abs = resolveMatterFilePath(matter.id, item.pdfPath);
        return {
          tabLabel: item.tabLabel,
          pdfPath: abs,
          ...(item.exhibitLetter ? { exhibitLetter: item.exhibitLetter } : {}),
        };
      }
      if (item.filingCheckId) {
        const fc = lookupOwnedFilingCheck(user.id, item.filingCheckId, matter.id);
        if (!fc) throw new Error(`Filing check "${item.filingCheckId}" not found in this matter.`);
        const arts = extractArtifactsMeta(fc);
        const rel = arts.filingPdfRelPath ?? (fc.artifactPath?.toLowerCase().endsWith('.pdf') ? fc.artifactPath : null);
        if (!rel) throw new Error(`Filing check "${item.filingCheckId}" has no PDF artifact to bundle.`);
        const abs = resolveMatterFilePath(matter.id, rel);
        return {
          tabLabel: item.tabLabel,
          pdfPath: abs,
          ...(item.exhibitLetter ? { exhibitLetter: item.exhibitLetter } : {}),
        };
      }
      if (item.spec) {
        return {
          tabLabel: item.tabLabel,
          spec: normalizeCourtSpecForMatter(item.spec, matter),
          ...(item.exhibitLetter ? { exhibitLetter: item.exhibitLetter } : {}),
        };
      }
      return {
        tabLabel: item.tabLabel,
        ...(item.evidenceId ? { evidenceId: item.evidenceId } : {}),
        ...(item.exhibitLetter ? { exhibitLetter: item.exhibitLetter } : {}),
      };
    });

    const res = await assembleMotionRecordBundle({
      userId: user.id,
      matterId: matter.id,
      title: body.title,
      jurisdiction: body.jurisdiction || matter.jurisdiction,
      items: resolvedItems,
      includeSchedules: body.includeSchedules,
      includeBacksheet: body.includeBacksheet,
      citationIds: body.citationIds,
      volumeCapPages: body.volumeCapPages,
      volumeCapMb: body.volumeCapMb,
      courtName: body.courtName,
      courtFileNumber: body.courtFileNumber,
      deponentName: body.deponentName,
      unswornWatermark: body.unswornWatermark,
    });

    return c.json(
      {
        ok: true,
        filingCheckId: res.filingCheckId,
        filingCheck: serializeFilingCheckForApi(res.filingCheck),
        volumes: res.volumes.map((v) => ({
          volumeNumber: v.volumeNumber,
          totalVolumes: v.totalVolumes,
          path: v.relPath,
          relPath: v.relPath,
          pageCount: v.pageCount,
          byteSize: v.byteSize,
          sha256: v.sha256,
          isPdfA: v.isPdfA,
          bookmarks: v.bookmarks,
        })),
        totalPages: res.totalPages,
        bookmarks: res.bookmarks,
        schedules: res.schedules
          ? {
              ok: true,
              ...res.schedules,
              scheduleA: res.schedules.scheduleA.map((a) => ({
                ...a,
                citationId: a.id,
                canonicalCitation: a.citation,
                badge: a.verificationBadge,
              })),
              scheduleB: res.schedules.scheduleB.map((b) => ({
                ...b,
                citationId: b.id,
                canonicalCitation: b.citation,
              })),
              verifiedCount: res.schedules.scheduleA.length + res.schedules.scheduleB.length,
            }
          : null,
        validation: res.validation,
        warnings: res.warnings,
      },
      201,
    );
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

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

// ---------- 13. Interactive Step-by-Step Case Coach Guide ----------

legalApi.get('/matters/:id/guide', (c) => {
  const user = c.get('user');
  const track = c.req.query('track');
  const guide = buildMatterCaseGuide(user.id, c.req.param('id'), track);
  if (!guide) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ ok: true, guide });
});

legalApi.patch('/matters/:id/guide', async (c) => {
  const user = c.get('user');
  const body = guidePatchSchema.parse(await c.req.json());
  const guide = updateMatterGuideProgress(user.id, c.req.param('id'), {
    proceedingTrack: body.proceedingTrack as ProceedingTrack | undefined,
    manualSteps: body.manualSteps,
  });
  if (!guide) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ ok: true, guide });
});

// ---------- 14. Official Fillable Government Court Forms & AcroForm/DOCX Flattening ----------

legalApi.get('/forms', (c) => {
  const jurisdiction = c.req.query('jurisdiction');
  return c.json({ ok: true, forms: listOfficialFormTemplates(jurisdiction) });
});

legalApi.post('/matters/:id/forms/inspect', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = formInspectSchema.parse(await c.req.json());
  try {
    const inspected = await inspectMatterFormTemplate(user.id, matter.id, body.evidenceId);
    return c.json(inspected);
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

legalApi.post('/matters/:id/forms/fill', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const body = formFillSchema.parse(await c.req.json());
  try {
    const res = await fillOfficialCourtForm({
      userId: user.id,
      matterId: matter.id,
      templateId: body.templateId,
      evidenceId: body.evidenceId,
      title: body.title,
      values: body.values,
      aiUsed: body.aiUsed,
    });
    if (matter.privacyTier !== 'strict_local') {
      void dispatchLegalFilingAlert({
        userId: user.id,
        matterCode: matter.id,
        formCode: res.filingCheck.formCode,
        verdict: res.filingCheck.verdict,
        kind: 'official_form',
      }).catch(() => {});
    }
    return c.json(res, 201);
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

// ---------- 15. Firm Precedent Library (Hard R.30.1 / Crown Disclosure Guard) & Chronological Evidence Timeline ----------

legalApi.get('/precedents', (c) => {
  const user = c.get('user');
  const precedents = listPrecedents(user.id, {
    jurisdiction: c.req.query('jurisdiction'),
    category: c.req.query('category'),
    query: c.req.query('q'),
  });
  return c.json({ ok: true, precedents });
});

legalApi.post('/precedents/promote', async (c) => {
  const user = c.get('user');
  const body = promotePrecedentSchema.parse(await c.req.json());
  try {
    const res = promoteToPrecedent({
      userId: user.id,
      title: body.title,
      category: body.category,
      jurisdiction: body.jurisdiction,
      formCode: body.formCode,
      matterId: body.matterId,
      evidenceId: body.evidenceId,
      sourceOrigin: body.sourceOrigin,
      rawText: body.rawText,
      tags: body.tags,
    });
    return c.json({ ok: true, ...res }, 201);
  } catch (err: any) {
    if (err instanceof PrecedentRestrictedError) {
      return c.json({ ok: false, error: err.message }, 403);
    }
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

legalApi.delete('/precedents/:precedentId', (c) => {
  const user = c.get('user');
  const deleted = deletePrecedent(user.id, c.req.param('precedentId'));
  if (!deleted) return c.json({ error: 'Precedent not found' }, 404);
  return c.json({ ok: true });
});

legalApi.get('/matters/:id/timeline', (c) => {
  const user = c.get('user');
  const timeline = buildMatterEvidenceTimeline(user.id, c.req.param('id'));
  if (!timeline) return c.json({ error: 'Matter not found' }, 404);
  return c.json({ ok: true, timeline });
});

legalApi.get('/matters/:id/timeline.csv', (c) => {
  const user = c.get('user');
  const timeline = buildMatterEvidenceTimeline(user.id, c.req.param('id'));
  if (!timeline) return c.json({ error: 'Matter not found' }, 404);
  const csv = exportTimelineCsv(timeline);
  const safe = (timeline.matterNumber || timeline.matterId).replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safe}-timeline.csv"`,
      'Cache-Control': 'no-store',
    },
  });
});

legalApi.get('/matters/:id/timeline.docx', (c) => {
  const user = c.get('user');
  const timeline = buildMatterEvidenceTimeline(user.id, c.req.param('id'));
  if (!timeline) return c.json({ error: 'Matter not found' }, 404);
  const docx = exportTimelineDocx(timeline);
  const safe = (timeline.matterNumber || timeline.matterId).replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
  return new Response(new Uint8Array(docx), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="${safe}-timeline.docx"`,
      'Cache-Control': 'no-store',
    },
  });
});

legalApi.get('/matters/:id/contradictions', (c) => {
  const user = c.get('user');
  try {
    const report = buildMatterContradictions(user.id, c.req.param('id'));
    return c.json({ ok: true, report });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

legalApi.get('/matters/:id/contradictions.docx', (c) => {
  const user = c.get('user');
  try {
    const report = buildMatterContradictions(user.id, c.req.param('id'));
    const docx = exportContradictionsDocx(report);
    const safe = report.matterId.replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
    return new Response(new Uint8Array(docx), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${safe}-contradictions-matrix.docx"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

// ---------- 16. Destructive PDF Exhibit Redactor & 1-Click Court Portal Filing Package ZIP ----------

const redactExhibitSchema = z.object({
  autoDetect: z
    .array(z.enum(['sin', 'ohip', 'credit_card', 'account', 'email', 'phone', 'dob', 'postal_code']))
    .max(16)
    .optional(),
  customTerms: z.array(z.string().trim().min(2).max(160)).max(100).optional(),
  manualBoxes: z
    .array(
      z.object({
        page: z.number().int().min(1).max(200),
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        width: z.number().gt(0).max(1),
        height: z.number().gt(0).max(1),
      }),
    )
    .max(200)
    .optional(),
  includeMatterMinorsAndParties: z.boolean().optional(),
  dpi: z.number().int().min(150).max(300).optional(),
  makeSearchable: z.boolean().optional(),
});

const portalPackageSchema = z.object({
  filingCheckIds: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
});

legalApi.post('/matters/:id/evidence/:evidenceId/redact', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const rawBody = await c.req.json().catch(() => ({}));
  const body = redactExhibitSchema.parse(rawBody);
  try {
    const res = await redactMatterExhibitPdf({
      userId: user.id,
      matterId: matter.id,
      evidenceId: c.req.param('evidenceId'),
      autoDetect: body.autoDetect as RedactCategory[] | undefined,
      customTerms: body.customTerms,
      manualBoxes: body.manualBoxes,
      includeMatterMinorsAndParties: body.includeMatterMinorsAndParties,
      dpi: body.dpi,
      makeSearchable: body.makeSearchable,
    });
    return c.json(res, 201);
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ ok: false, error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

legalApi.get('/matters/:id/portal-package/preview', (c) => {
  const user = c.get('user');
  const idsParam = c.req.query('filingCheckIds');
  const filingCheckIds = idsParam
    ? idsParam
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  try {
    const preview = previewCourtPortalPackage(user.id, c.req.param('id'), { filingCheckIds });
    return c.json({ ok: true, preview });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

legalApi.post('/matters/:id/portal-package.zip', async (c) => {
  const user = c.get('user');
  const rawBody = await c.req.json().catch(() => ({}));
  const body = portalPackageSchema.parse(rawBody);
  try {
    const res = await buildCourtPortalPackageZip(user.id, c.req.param('id'), {
      filingCheckIds: body.filingCheckIds,
    });
    const nodeStream = fsSync.createReadStream(res.zipAbsPath);
    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        nodeStream.on('data', (chunk: string | Buffer) => {
          controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk) : new Uint8Array(chunk));
        });
        nodeStream.on('end', () => controller.close());
        nodeStream.on('error', (err) => controller.error(err));
      },
      cancel() {
        nodeStream.destroy();
      },
    });
    return new Response(webStream, {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Length': String(res.zipBytes),
        'Content-Disposition': `attachment; filename="${res.zipFilename}"`,
        'X-Portal-Package-Sha256': res.zipSha256,
        'X-Portal-Package-Files': String(res.fileCount),
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    if (err instanceof PortalPackageGateError) {
      return c.json({ ok: false, error: err.message }, err.statusCode);
    }
    const msg = String(err?.message ?? err);
    return c.json({ ok: false, error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

// ---------- 17. Hearing Prep, Oral Argument Roadmap & Cross-Examination Pack ----------

legalApi.get('/matters/:id/hearing-prep', (c) => {
  const user = c.get('user');
  const rawMinutes = Number(c.req.query('minutes') ?? 30);
  const timeBudgetMinutes = Number.isFinite(rawMinutes) ? rawMinutes : 30;
  try {
    const pack = buildMatterHearingPrepPack(user.id, c.req.param('id'), { timeBudgetMinutes });
    return c.json({ ok: true, pack });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

legalApi.get('/matters/:id/hearing-prep.docx', (c) => {
  const user = c.get('user');
  const rawMinutes = Number(c.req.query('minutes') ?? 30);
  const timeBudgetMinutes = Number.isFinite(rawMinutes) ? rawMinutes : 30;
  try {
    const pack = buildMatterHearingPrepPack(user.id, c.req.param('id'), { timeBudgetMinutes });
    const docx = exportHearingPrepDocx(pack);
    const safe = pack.matterId.replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
    return new Response(new Uint8Array(docx), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${safe}-hearing-prep-pack.docx"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});

legalApi.get('/matters/:id/hearing-prep.pdf', (c) => {
  const user = c.get('user');
  const rawMinutes = Number(c.req.query('minutes') ?? 30);
  const timeBudgetMinutes = Number.isFinite(rawMinutes) ? rawMinutes : 30;
  try {
    const pack = buildMatterHearingPrepPack(user.id, c.req.param('id'), { timeBudgetMinutes });
    const pdf = exportHearingPrepPdf(pack);
    const safe = pack.matterId.replace(/[^A-Za-z0-9._-]/g, '_') || 'matter';
    return new Response(new Uint8Array(pdf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${safe}-hearing-prep-pack.pdf"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return c.json({ error: msg }, /not found/i.test(msg) ? 404 : 400);
  }
});
