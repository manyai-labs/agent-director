import fsSync from 'node:fs';
import path from 'node:path';
import type { ActivityKind, FilingCheckItem, Matter, MatterCitation, MatterFilingCheck } from '../types.js';
import { appendRow } from '../store.js';
import { hub } from '../lib/hub.js';
import type { ToolCtx, ToolResult } from '../agent/tools.js';
import {
  assembleCourtDocument,
  type AssemblyResult,
  type CourtDocumentSpecInput,
  type CourtDocumentType,
} from './assembler.js';
import { assembleMotionRecordBundle, buildRule4061Schedules } from './bundler.js';
import {
  auditDraftCitationsAndQuotes,
  getMatterCitationByCanonical,
  listMatterCitations,
} from './citation-gate.js';
import {
  loadEvidenceQuarantineReport,
  safeEvidenceExcerptForAgent,
  screenHostileEvidence,
} from './hostile-defense.js';
import {
  calculateCalendarDate,
  checkVerbatimQuote,
  extractCitations,
  scanRedactionRisks,
} from './local-tools.js';
import {
  addMatterTimeEntry,
  ensureMatterDirectories,
  getMatter,
  getMatterEvidence,
  getMatterFilingCheck,
  isRestrictedDiscoveryOrigin,
  listMatterDeadlines,
  listMatterEvidence,
  listMatterParties,
  lookupRunMatterId,
  matterHasRestrictedDiscoveryEvidence,
  matterRootDir,
  readMatterFileSafe,
  recordLegalAudit,
  resolveMatterFilePath,
  saveMatterFilingCheck,
} from './matters.js';
import { getExhibitOcrStatus } from './ocr-pipeline.js';
import {
  computeCourtDeadlines,
  getJurisdictionRulepack,
  listJurisdictionSummaries,
} from './rulepacks.js';
import {
  validateCourtFiling,
  type CitationAuditInput,
  type PreFilingValidationResult,
} from './validator.js';
import { LEGAL_CRM_TOOLS } from './crm-tools.js';
import { LEGAL_DISCLOSURE_TOOLS } from './disclosure-tools.js';
import { LEGAL_EXTENDED_TOOLS } from './tools-extended.js';

export interface LegalToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  activity: ActivityKind;
  label: string;
  impl: (args: any, ctx: ToolCtx) => Promise<ToolResult>;
}

export interface StoredFilingArtifactsMeta {
  docxRelPath: string | null;
  filingPdfRelPath: string | null;
  servicePdfRelPath: string | null;
  serviceDocxRelPath: string | null;
  dualCopy: boolean;
}

const VALID_DOC_TYPES = new Set<CourtDocumentType>([
  'notice_of_motion',
  'notice_of_application',
  'application_response',
  'factum',
  'memo_of_fact_and_law',
  'affidavit',
  'service_affidavit',
  'confirmation',
  'procedural_motion',
]);

function inferDocumentType(rawType?: unknown, formCode?: unknown): CourtDocumentType {
  if (typeof rawType === 'string') {
    const clean = rawType.trim().toLowerCase().replace(/[\s-]+/g, '_') as CourtDocumentType;
    if (VALID_DOC_TYPES.has(clean)) return clean;
  }
  const code = typeof formCode === 'string' ? formCode.trim().toUpperCase() : '';
  if (code === '4D' || code === '14A' || code === '80A' || code === '109' || code === '49') return 'affidavit';
  if (code === '16B' || code === '16B.1' || code === '6B' || code === '146A') return 'service_affidavit';
  if (code === '37B' || code === '14C') return 'confirmation';
  if (code === '37A' || code === '14' || code === '359') return 'notice_of_motion';
  if (code === '32' || code === '27') return 'notice_of_application';
  if (code === '33') return 'application_response';
  if (code === '14B') return 'procedural_motion';
  if (code.includes('MEMO')) return 'memo_of_fact_and_law';
  return 'factum';
}

/**
 * Normalize either a canonical `assembler.ts` `CourtDocumentSpecInput` OR the UI's flatter
 * `web/src/lib/legalApi.ts` `CourtDocumentSpecInput` into a validated `CourtDocumentSpecInput`,
 * automatically enriching `redactionTargets` with minor/protected party names from the matter.
 */
export function normalizeCourtSpecForMatter(raw: any, matter: Matter): CourtDocumentSpecInput {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  const parties = listMatterParties(matter.userId, matter.id);
  const jurisdictionId = String(input.jurisdictionId || input.jurisdiction || matter.jurisdiction || 'ca-on-scj-civil').trim();
  const formCode = typeof input.formCode === 'string' && input.formCode.trim() ? input.formCode.trim() : undefined;
  const documentType = inferDocumentType(input.documentType, formCode);

  const rawCaption = (input.caption && typeof input.caption === 'object' ? input.caption : {}) as Record<string, any>;
  const defaultApplicants = parties
    .filter((p) => /client|applicant|plaintiff|moving|appellant|petitioner/i.test(p.role))
    .map((p) => p.fullName);
  const defaultRespondents = parties
    .filter((p) => /respondent|defendant|opposing|crown|accused/i.test(p.role))
    .map((p) => p.fullName);

  const applicantsOrPlaintiffs: string[] = Array.isArray(rawCaption.applicantsOrPlaintiffs) && rawCaption.applicantsOrPlaintiffs.length
    ? rawCaption.applicantsOrPlaintiffs.map(String)
    : Array.isArray(rawCaption.applicants) && rawCaption.applicants.length
      ? rawCaption.applicants.map(String)
      : defaultApplicants.length
        ? defaultApplicants
        : ['Applicant'];

  const respondentsOrDefendants: string[] = Array.isArray(rawCaption.respondentsOrDefendants) && rawCaption.respondentsOrDefendants.length
    ? rawCaption.respondentsOrDefendants.map(String)
    : Array.isArray(rawCaption.respondents) && rawCaption.respondents.length
      ? rawCaption.respondents.map(String)
      : defaultRespondents.length
        ? defaultRespondents
        : ['Respondent'];

  const caption = {
    courtName: String(rawCaption.courtName || matter.courtName || '').trim() || undefined,
    registryLocation: String(rawCaption.registryLocation || rawCaption.courtLocation || '').trim() || undefined,
    courtFileNumber: String(rawCaption.courtFileNumber ?? matter.courtFileNumber ?? '').trim(),
    proceedingType: rawCaption.proceedingType,
    applicantsOrPlaintiffs,
    applicantRoleLabel: rawCaption.applicantRoleLabel,
    respondentsOrDefendants,
    respondentRoleLabel: rawCaption.respondentRoleLabel,
  };

  let sections: NonNullable<CourtDocumentSpecInput['sections']>;
  if (Array.isArray(input.sections) && input.sections.length > 0) {
    sections = input.sections.map((s: any) => ({
      heading: typeof s?.heading === 'string' ? s.heading : undefined,
      paragraphs: Array.isArray(s?.paragraphs) && s.paragraphs.length
        ? s.paragraphs.map((p: any) =>
            typeof p === 'string'
              ? { text: p }
              : {
                  text: String(p?.text ?? '').trim() || '(empty)',
                  isBlockQuote: Boolean(p?.isBlockQuote),
                  knowledgeBasis: p?.knowledgeBasis,
                  sourceExhibitIds: Array.isArray(p?.sourceExhibitIds) ? p.sourceExhibitIds.map(String) : [],
                  citationIds: Array.isArray(p?.citationIds)
                    ? p.citationIds.map(String)
                    : Array.isArray(p?.sourceCitationIds)
                      ? p.sourceCitationIds.map(String)
                      : [],
                },
          )
        : [{ text: '(no paragraphs supplied)' }],
    }));
  } else if (Array.isArray(input.paragraphs) && input.paragraphs.length > 0) {
    // Group flat paragraphs by optional heading into sections
    const grouped: { heading?: string; paragraphs: any[] }[] = [];
    for (const p of input.paragraphs) {
      const heading = typeof p?.heading === 'string' && p.heading.trim() ? p.heading.trim() : undefined;
      const paraObj = {
        text: String(p?.text ?? '').trim() || '(empty)',
        isBlockQuote: Boolean(p?.isBlockQuote),
        knowledgeBasis: p?.knowledgeBasis,
        sourceExhibitIds: Array.isArray(p?.sourceExhibitIds) ? p.sourceExhibitIds.map(String) : [],
        citationIds: Array.isArray(p?.citationIds)
          ? p.citationIds.map(String)
          : Array.isArray(p?.sourceCitationIds)
            ? p.sourceCitationIds.map(String)
            : [],
      };
      if (heading || grouped.length === 0) {
        grouped.push({ heading: heading ?? (rawCaption.title ? String(rawCaption.title) : undefined), paragraphs: [paraObj] });
      } else {
        grouped[grouped.length - 1].paragraphs.push(paraObj);
      }
    }
    sections = grouped;
  } else {
    throw new Error('Court document specification requires non-empty `sections` or `paragraphs`.');
  }

  const storedCitations = listMatterCitations(matter.id);
  const byCanonical = new Map<string, MatterCitation>(
    storedCitations.map((c) => [c.canonicalCitation.toLowerCase(), c]),
  );

  const normalizedCitations = Array.isArray(input.citations)
    ? input.citations.map((c: any) => {
        const citeStr = String(c?.citation ?? c?.rawCitation ?? '').trim();
        const stored = citeStr ? byCanonical.get(citeStr.toLowerCase()) : undefined;
        const verbatimQuote =
          typeof c?.verbatimQuote === 'string'
            ? c.verbatimQuote
            : Array.isArray(c?.verbatimQuotes) && typeof c.verbatimQuotes[0] === 'string'
              ? c.verbatimQuotes[0]
              : undefined;
        return {
          id: c?.id ?? c?.citationId ?? stored?.id,
          citation: citeStr,
          canliiUrl: c?.canliiUrl ?? stored?.canliiUrl ?? undefined,
          pinpoint: c?.pinpoint,
          verbatimQuote,
          verificationDepth: c?.verificationDepth ?? stored?.verificationDepth ?? 'unverified',
          treatmentStatus: (c?.treatmentStatus ?? stored?.treatmentStatus ?? 'not_checked') as any,
          quoteVerified: c?.quoteVerified,
          distinguishedInText: c?.distinguishedInText,
        };
      })
    : [];

  const normalizedExhibits = Array.isArray(input.exhibits)
    ? input.exhibits.map((ex: any, idx: number) => {
        const rawLetter = String(ex?.letter ?? ex?.label ?? String.fromCharCode(65 + (idx % 26)))
          .replace(/^exhibit\s+/i, '')
          .trim()
          .toUpperCase()
          .replace(/[^A-Z]/g, '')
          .slice(0, 2) || 'A';
        let sourcePath = typeof ex?.sourcePath === 'string' && ex.sourcePath.trim() ? ex.sourcePath.trim() : undefined;
        let sha256 = typeof ex?.sha256 === 'string' && ex.sha256.trim() ? ex.sha256.trim() : undefined;
        let sourceFilename = typeof ex?.sourceFilename === 'string' ? ex.sourceFilename : undefined;

        if (!sourcePath && typeof ex?.evidenceId === 'string' && ex.evidenceId.trim()) {
          const ev = getMatterEvidence(matter.id, ex.evidenceId.trim());
          if (ev) {
            sourcePath = resolveMatterFilePath(matter.id, ev.relPath);
            sha256 = sha256 ?? ev.sha256;
            sourceFilename = sourceFilename ?? path.basename(ev.relPath);
          }
        } else if (!sourcePath && typeof ex?.relPath === 'string' && ex.relPath.trim()) {
          sourcePath = resolveMatterFilePath(matter.id, ex.relPath.trim());
          sourceFilename = sourceFilename ?? path.basename(ex.relPath.trim());
        }

        return {
          letter: rawLetter,
          title: String(ex?.title ?? ex?.description ?? `Exhibit ${rawLetter}`).trim(),
          ...(sourcePath ? { sourcePath } : {}),
          ...(sourceFilename ? { sourceFilename } : {}),
          ...(sha256 ? { sha256 } : {}),
          ...(typeof ex?.pageCount === 'number' ? { pageCount: ex.pageCount } : {}),
        };
      })
    : [];

  // Auto-populate minor & protected party redaction targets from matter_parties
  const existingTargets = input.redactionTargets ?? {};
  const minorFullNames = [
    ...new Set([
      ...(Array.isArray(existingTargets.minorFullNames) ? existingTargets.minorFullNames.map(String) : []),
      ...parties.filter((p) => p.isMinor).map((p) => p.fullName),
    ]),
  ].filter((s) => s.trim().length >= 2);
  const redactPartyNames = [
    ...new Set([
      ...(Array.isArray(existingTargets.redactPartyNames) ? existingTargets.redactPartyNames.map(String) : []),
      ...parties.filter((p) => !p.isMinor && p.redactInFilings).map((p) => p.fullName),
    ]),
  ].filter((s) => s.trim().length >= 2);
  const customLiterals = Array.isArray(existingTargets.customLiterals)
    ? existingTargets.customLiterals.map(String).filter((s: string) => s.trim().length >= 3)
    : [];

  const deponent =
    input.deponent ??
    (typeof input.deponentName === 'string' && input.deponentName.trim()
      ? { fullName: input.deponentName.trim() }
      : undefined);

  return {
    jurisdictionId,
    documentType,
    ...(formCode ? { formCode } : {}),
    title: typeof input.title === 'string' ? input.title : (typeof rawCaption.title === 'string' ? rawCaption.title : undefined),
    isDraft: input.isDraft ?? true,
    isTorontoRegion: input.isTorontoRegion ?? false,
    isReplyAffidavit: input.isReplyAffidavit ?? false,
    isAppealFactum: input.isAppealFactum ?? false,
    isApplicationProceeding: input.isApplicationProceeding ?? false,
    aiAssisted: input.aiAssisted ?? input.aiUsed ?? true,
    aiDeclarationOverride: input.aiDeclarationOverride,
    dualCopy: input.dualCopy,
    fontFamily: input.fontFamily,
    fontSizePt: input.fontSizePt,
    lineSpacing: input.lineSpacing,
    marginsMm: input.marginsMm,
    caption,
    ...(deponent ? { deponent } : {}),
    juratMode: input.juratMode ?? 'in_person',
    serviceServerRole: input.serviceServerRole,
    filer: input.filer,
    sections,
    citations: normalizedCitations,
    statutes: Array.isArray(input.statutes) ? input.statutes : [],
    exhibits: normalizedExhibits,
    redactionTargets: {
      minorFullNames,
      redactPartyNames,
      customLiterals,
    },
  };
}

function toRelativeMatterPath(matterId: string, absPath: string | null | undefined): string | null {
  if (!absPath) return null;
  const root = fsSync.realpathSync(ensureMatterDirectories(matterId));
  const resolved = fsSync.existsSync(absPath) ? fsSync.realpathSync(absPath) : path.resolve(absPath);
  if (!resolved.startsWith(`${root}${path.sep}`)) return null;
  return path.relative(root, resolved).replace(/\\/g, '/');
}

export function extractArtifactsMeta(check: MatterFilingCheck): StoredFilingArtifactsMeta {
  const ca = (check.citationAudit ?? {}) as Record<string, any>;
  const qa = (check.quoteAudit ?? {}) as Record<string, any>;
  const meta = (ca._artifacts ?? qa._artifacts ?? null) as Partial<StoredFilingArtifactsMeta> | null;
  const fallbackArtifact = check.artifactPath || null;
  return {
    docxRelPath: typeof meta?.docxRelPath === 'string' ? meta.docxRelPath : null,
    filingPdfRelPath:
      typeof meta?.filingPdfRelPath === 'string'
        ? meta.filingPdfRelPath
        : fallbackArtifact && fallbackArtifact.endsWith('.pdf')
          ? fallbackArtifact
          : null,
    servicePdfRelPath: typeof meta?.servicePdfRelPath === 'string' ? meta.servicePdfRelPath : null,
    serviceDocxRelPath: typeof meta?.serviceDocxRelPath === 'string' ? meta.serviceDocxRelPath : null,
    dualCopy: Boolean(meta?.dualCopy || meta?.servicePdfRelPath),
  };
}

/** Serialize a persisted `MatterFilingCheck` cleanly for both `web/src/lib/legalApi.ts` and tests. */
export function serializeFilingCheckForApi(check: MatterFilingCheck) {
  const arts = extractArtifactsMeta(check);
  const ca = (check.citationAudit ?? {}) as Record<string, any>;
  const qa = (check.quoteAudit ?? {}) as Record<string, any>;

  const citationEntries = Array.isArray(ca.entries)
    ? ca.entries
    : Array.isArray(ca.citations)
      ? ca.citations
      : [];
  const quoteEntries = Array.isArray(qa.entries)
    ? qa.entries
    : Array.isArray(qa.quotes)
      ? qa.quotes
      : [];

  return {
    id: check.id,
    matterId: check.matterId,
    artifactPath: check.artifactPath,
    docxPath: arts.docxRelPath,
    filingPdfPath: arts.filingPdfRelPath,
    servicePdfPath: arts.servicePdfRelPath,
    hasDualCopy: arts.dualCopy,
    jurisdiction: check.jurisdiction,
    formCode: check.formCode,
    verdict: check.verdict,
    checks: check.checks.map((c) => ({
      ...c,
      status: c.severity,
      label: c.message,
    })),
    citationAudit: citationEntries,
    quoteAudit: quoteEntries,
    piiFindings: check.piiFindings.map((p) => ({
      ...p,
      kind: p.category,
      severity: check.verdict === 'block' ? ('block' as const) : ('warn' as const),
    })),
    attestedByUserAt: check.attestedByUserAt,
    createdAt: check.createdAt,
  };
}

function buildOfflineValidationInputs(
  matter: Matter,
  spec: CourtDocumentSpecInput,
): {
  verifiedCanliiUrls: string[];
  citationAuditInputs: CitationAuditInput[];
  draftAudit: ReturnType<typeof auditDraftCitationsAndQuotes>;
} {
  const stored = listMatterCitations(matter.id);
  const verifiedCanliiUrls = stored
    .map((c) => c.canliiUrl)
    .filter((u): u is string => typeof u === 'string' && u.trim().length > 0);

  const specPlainText = (spec.sections ?? [])
    .map((s) => `${s.heading ?? ''}\n${(s.paragraphs ?? []).map((p) => p.text).join('\n')}`)
    .join('\n');

  const draftAudit = auditDraftCitationsAndQuotes({
    matterId: matter.id,
    draftText: specPlainText,
  });

  const byCanonical = new Map<string, MatterCitation>(
    stored.map((c) => [c.canonicalCitation.toLowerCase(), c]),
  );

  const citationAuditInputs: CitationAuditInput[] = [];
  const seen = new Set<string>();

  for (const c of spec.citations ?? []) {
    const key = c.citation.trim().toLowerCase();
    seen.add(key);
    const rec = byCanonical.get(key);
    const depth = rec?.verificationDepth ?? c.verificationDepth ?? 'unverified';
    const treatment = (rec?.treatmentStatus ?? c.treatmentStatus ?? 'not_checked') as CitationAuditInput['treatmentStatus'];
    const mismatch = draftAudit.quoteMismatches.find(
      (q) => q.citedAuthority && q.citedAuthority.toLowerCase() === key,
    );
    citationAuditInputs.push({
      citation: c.citation,
      canliiUrl: c.canliiUrl ?? rec?.canliiUrl ?? undefined,
      verificationDepth: depth,
      treatmentStatus:
        treatment === 'good_law' ||
        treatment === 'caution' ||
        treatment === 'distinguished' ||
        treatment === 'overturned'
          ? treatment
          : 'not_checked',
      hasVerbatimQuote: Boolean(c.verbatimQuote) || Boolean(mismatch),
      quoteVerified: c.quoteVerified ?? (mismatch ? false : c.verbatimQuote ? depth === 'full_text' : undefined),
      quoteMismatchDetail: mismatch?.reason,
      distinguishedInText: c.distinguishedInText,
    });
  }

  for (const badge of draftAudit.citations) {
    const key = badge.canonical.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const rec = byCanonical.get(key);
    const mismatch = draftAudit.quoteMismatches.find(
      (q) => q.citedAuthority && q.citedAuthority.toLowerCase() === key,
    );
    citationAuditInputs.push({
      citation: badge.canonical,
      canliiUrl: badge.canliiUrl ?? rec?.canliiUrl ?? undefined,
      verificationDepth:
        badge.status === 'verified_full_text' || badge.status === 'caution'
          ? 'full_text'
          : badge.status === 'metadata_only'
            ? 'metadata_only'
            : 'unverified',
      treatmentStatus:
        badge.status === 'overturned'
          ? 'overturned'
          : badge.status === 'caution'
            ? 'caution'
            : 'good_law',
      hasVerbatimQuote: Boolean(mismatch),
      quoteVerified: mismatch ? false : undefined,
      quoteMismatchDetail: mismatch?.reason,
    });
  }

  return { verifiedCanliiUrls, citationAuditInputs, draftAudit };
}

function mapValidationToStoredCheck(
  matterId: string,
  validation: PreFilingValidationResult,
  draftAudit: ReturnType<typeof auditDraftCitationsAndQuotes>,
  artifacts: StoredFilingArtifactsMeta,
  fallbackArtifactPath: string,
): MatterFilingCheck {
  const checks: FilingCheckItem[] = [...validation.layer1, ...validation.layer2].map((c) => ({
    id: c.id,
    layer: c.layer,
    category: c.category,
    severity: c.status,
    ruleRef: c.ruleRef,
    message: c.message,
    detail: c.remediation,
  }));

  const piiFindings = validation.piiFindings.map((p) => ({
    category: p.category,
    count: p.count,
    locations: p.locations.map((loc) => {
      const m = /offset:(\d+)/.exec(loc);
      const start = m ? Number(m[1]) : 0;
      return { start, end: start };
    }),
  }));

  const citationEntries = draftAudit.citations.map((c) => ({
    citation: c.raw,
    canonicalCitation: c.canonical,
    status:
      c.status === 'verified_full_text'
        ? 'verified'
        : c.status === 'metadata_only'
          ? 'metadata_only'
          : c.status === 'caution'
            ? 'caution'
            : c.status === 'overturned'
              ? 'overturned'
              : 'unverified',
    canliiUrl: c.canliiUrl ?? null,
    court: c.court ?? null,
    note: c.note,
  }));

  const quoteEntries = [
    ...draftAudit.verifiedQuotes.map((q) => ({
      citation: q.matchedSource,
      quotePreview: q.quotePreview,
      status: 'verified' as const,
    })),
    ...draftAudit.quoteMismatches.map((q) => ({
      citation: q.citedAuthority || '(unattributed)',
      quotePreview: q.quotePreview,
      status:
        q.code === 'metadata_only_no_pdf'
          ? ('metadata_only_blocked' as const)
          : q.code === 'unverified_authority'
            ? ('unverified' as const)
            : ('mismatch' as const),
      detail: q.reason,
    })),
  ];

  // Combine verdict fail-closed: if either validator OR draft citation/quote gate blocks, verdict is 'block'
  const effectiveVerdict: 'pass' | 'warn' | 'block' =
    validation.verdict === 'block' || draftAudit.verdict === 'block'
      ? 'block'
      : validation.verdict === 'warn' || draftAudit.verdict === 'warn'
        ? 'warn'
        : 'pass';

  return saveMatterFilingCheck({
    matterId,
    artifactPath: artifacts.filingPdfRelPath || artifacts.docxRelPath || fallbackArtifactPath,
    jurisdiction: validation.jurisdictionId,
    formCode: validation.formCode,
    verdict: effectiveVerdict,
    checks,
    citationAudit: {
      entries: citationEntries,
      metadataOnlyAuthorities: validation.metadataOnlyAuthorities,
      _artifacts: artifacts,
    },
    quoteAudit: {
      entries: quoteEntries,
      summary: draftAudit.summary,
      _artifacts: artifacts,
    },
    piiFindings,
  });
}

export function postFilingCheckCardToBot(
  botId: string,
  userId: string,
  check: MatterFilingCheck,
  metadataOnlyWarnings: string[] = [],
) {
  const arts = extractArtifactsMeta(check);
  appendRow(
    botId,
    'card',
    {
      type: 'card',
      card: 'filing_check',
      checkId: check.id,
      matterId: check.matterId,
      artifactPath: check.artifactPath,
      docxPath: arts.docxRelPath,
      pdfPath: arts.filingPdfRelPath,
      serviceCopyPath: arts.servicePdfRelPath,
      jurisdiction: check.jurisdiction,
      formCode: check.formCode,
      verdict: check.verdict,
      checks: check.checks,
      citationAudit: check.citationAudit,
      quoteAudit: check.quoteAudit,
      piiFindings: check.piiFindings,
      ...(metadataOnlyWarnings.length ? { metadataOnlyWarnings } : {}),
      attestedByUserAt: check.attestedByUserAt,
      status: check.verdict === 'block' ? 'blocked' : check.attestedByUserAt ? 'attested' : 'pending',
    } as any,
    { matterId: check.matterId },
  );
  hub.emit(userId, { type: 'tasks', botId });
}

export async function runAssembleAndValidateForMatter(opts: {
  userId: string;
  matter: Matter;
  rawSpec: unknown;
  baseFilename?: string;
  enablePdfA?: boolean;
  skipRedaction?: boolean;
  botId?: string | null;
}): Promise<{
  filingCheck: MatterFilingCheck;
  assembly: AssemblyResult;
  validation: PreFilingValidationResult;
  artifacts: StoredFilingArtifactsMeta;
}> {
  const spec = normalizeCourtSpecForMatter(opts.rawSpec, opts.matter);
  const filingsDir = resolveMatterFilePath(opts.matter.id, 'filings');

  const assembly = await assembleCourtDocument({
    spec,
    outputDir: filingsDir,
    baseFilename: opts.baseFilename,
    enablePdfA: opts.enablePdfA,
    skipRedaction: opts.skipRedaction,
  });

  const { verifiedCanliiUrls, citationAuditInputs, draftAudit } = buildOfflineValidationInputs(opts.matter, spec);
  const validation = validateCourtFiling({
    spec,
    assembly,
    verifiedCanliiUrls,
    citationAudit: citationAuditInputs,
  });

  const artifacts: StoredFilingArtifactsMeta = {
    docxRelPath: toRelativeMatterPath(opts.matter.id, assembly.filing.docxPath),
    filingPdfRelPath: toRelativeMatterPath(opts.matter.id, assembly.filing.pdfPath),
    servicePdfRelPath: toRelativeMatterPath(opts.matter.id, assembly.service?.pdfPath),
    serviceDocxRelPath: toRelativeMatterPath(opts.matter.id, assembly.service?.docxPath),
    dualCopy: assembly.dualCopy,
  };

  const filingCheck = mapValidationToStoredCheck(
    opts.matter.id,
    validation,
    draftAudit,
    artifacts,
    artifacts.filingPdfRelPath || `filings/${path.basename(assembly.filing.pdfPath)}`,
  );

  recordLegalAudit({
    userId: opts.userId,
    botId: opts.botId ?? null,
    matterId: opts.matter.id,
    actor: opts.botId ? 'bot' : 'user',
    action: 'legal:filing_assembled',
    detail: {
      checkId: filingCheck.id,
      jurisdiction: filingCheck.jurisdiction,
      formCode: filingCheck.formCode,
      verdict: filingCheck.verdict,
      dualCopy: assembly.dualCopy,
      redactions: assembly.redactionSummary.totalRedactions,
    },
  });

  if (opts.botId) {
    const warnings = validation.metadataOnlyAuthorities.map((m) => `${m.citation}: ${m.actionRequired}`);
    postFilingCheckCardToBot(opts.botId, opts.userId, filingCheck, warnings);
  }

  return { filingCheck, assembly, validation, artifacts };
}

export function runOfflineValidateForMatter(opts: {
  userId: string;
  matter: Matter;
  rawSpec: unknown;
  artifactPath?: string;
  filingPdfPath?: string;
  filingDocxPath?: string;
  servicePdfPath?: string;
  persistCheck?: boolean;
}): {
  filingCheck: MatterFilingCheck | null;
  validation: PreFilingValidationResult;
} {
  const spec = normalizeCourtSpecForMatter(opts.rawSpec, opts.matter);
  const { verifiedCanliiUrls, citationAuditInputs, draftAudit } = buildOfflineValidationInputs(opts.matter, spec);

  const resolveOptional = (p?: string) => {
    if (!p || !p.trim()) return undefined;
    if (path.isAbsolute(p)) {
      const root = fsSync.realpathSync(matterRootDir(opts.matter.id));
      const real = fsSync.existsSync(p) ? fsSync.realpathSync(p) : path.resolve(p);
      if (!real.startsWith(`${root}${path.sep}`)) {
        throw new Error('Artifact path must reside inside the active matter directory.');
      }
      return real;
    }
    return resolveMatterFilePath(opts.matter.id, p);
  };

  const resolvedArtifact = resolveOptional(opts.artifactPath);
  const filingPdfPath =
    resolveOptional(opts.filingPdfPath) ?? (resolvedArtifact?.endsWith('.pdf') ? resolvedArtifact : undefined);
  const filingDocxPath =
    resolveOptional(opts.filingDocxPath) ?? (resolvedArtifact?.endsWith('.docx') ? resolvedArtifact : undefined);
  const servicePdfPath = resolveOptional(opts.servicePdfPath);

  const validation = validateCourtFiling({
    spec,
    filingPdfPath,
    filingDocxPath,
    servicePdfPath,
    verifiedCanliiUrls,
    citationAudit: citationAuditInputs,
  });

  let filingCheck: MatterFilingCheck | null = null;
  if (opts.persistCheck !== false) {
    const artifacts: StoredFilingArtifactsMeta = {
      docxRelPath: toRelativeMatterPath(opts.matter.id, filingDocxPath),
      filingPdfRelPath: toRelativeMatterPath(opts.matter.id, filingPdfPath),
      servicePdfRelPath: toRelativeMatterPath(opts.matter.id, servicePdfPath),
      serviceDocxRelPath: null,
      dualCopy: Boolean(servicePdfPath),
    };
    filingCheck = mapValidationToStoredCheck(
      opts.matter.id,
      validation,
      draftAudit,
      artifacts,
      opts.artifactPath?.trim() || `drafts/${validation.formCode}.json`,
    );
  }

  return { filingCheck, validation };
}

// ---------- Native Legal Agent Tools ----------

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

export function resolveScopedMatter(ctx: ToolCtx, explicitMatterId?: unknown): Matter | null {
  const activeRunMatter = lookupRunMatterId(ctx.runId) || (ctx.matterId?.trim() || null);
  const requested = typeof explicitMatterId === 'string' && explicitMatterId.trim() ? explicitMatterId.trim() : null;
  // Ethical wall: if the run is already bound to a matter, forbid switching to another matter mid-run!
  if (activeRunMatter && requested && requested !== activeRunMatter) {
    throw new Error(
      `Ethical wall violation: this run is bound to matter "${activeRunMatter}" and cannot access matter "${requested}".`,
    );
  }
  const id = activeRunMatter || requested;
  if (!id) return null;
  return getMatter(ctx.userId, id);
}

export const LEGAL_TOOLS: LegalToolDef[] = [
  {
    name: 'get_matter_context',
    description:
      'Inspect the active legal matter metadata: jurisdiction rulepack summary, court file number, privacy tier, parties, restricted discovery flags, evidence/citation counts, and upcoming deadlines.',
    parameters: obj({
      matter_id: { type: 'string', description: 'Optional matter ID (defaults to active matter bound to this run).' },
    }),
    activity: 'working',
    label: 'Checking matter context',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx, a?.matter_id);
        if (!matter) {
          return {
            output: JSON.stringify({
              ok: false,
              error: 'No active matter found. Pass matter_id or select an active matter first.',
              availableJurisdictions: listJurisdictionSummaries().map((j) => ({ id: j.id, name: j.name })),
            }),
          };
        }
        const parties = listMatterParties(ctx.userId, matter.id);
        const evidence = listMatterEvidence(ctx.userId, matter.id);
        const citations = listMatterCitations(matter.id);
        const deadlines = listMatterDeadlines(ctx.userId, matter.id);
        const restricted = matterHasRestrictedDiscoveryEvidence(matter.id);
        const rulepack = getJurisdictionRulepack(matter.jurisdiction);
        return {
          output: JSON.stringify({
            ok: true,
            matter,
            parties,
            restrictedDiscovery: restricted,
            counts: {
              evidence: evidence.length,
              citations: citations.length,
              fullTextCitations: citations.filter((c) => c.verificationDepth === 'full_text').length,
              metadataOnlyCitations: citations.filter((c) => c.verificationDepth === 'metadata_only').length,
              openDeadlines: deadlines.filter((d) => d.status === 'open').length,
            },
            upcomingDeadlines: deadlines.filter((d) => d.status === 'open').slice(0, 10),
            rulepack: rulepack
              ? {
                  id: rulepack.id,
                  name: rulepack.name,
                  courtName: rulepack.court_name,
                  governingRules: rulepack.governing_rules,
                  dualCopyRedaction: rulepack.redaction.dual_copy_required,
                  requiresAiDeclaration: rulepack.citations_and_ai.ai_declaration.required,
                  requiresAuthenticityCert: rulepack.citations_and_ai.factum_authenticity_cert.required,
                  forms: Object.fromEntries(
                    Object.entries(rulepack.forms).map(([k, f]) => [k, { code: f.code, title: f.title, ruleRef: f.rule_ref }]),
                  ),
                }
              : null,
          }),
          summary: `Matter ${matter.matterNumber || matter.title}`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'list_matter_evidence',
    description:
      'List all chain-of-custody evidence exhibits (with SHA-256 digests, exhibit labels, source_origin tags, OCR status, and hostile-evidence quarantine risk level) and verified citations stored in the active matter. Opposing discovery and Crown disclosure excerpts are always sanitized and fenced via safeEvidenceExcerptForAgent.',
    parameters: obj({
      matter_id: { type: 'string', description: 'Optional matter ID (defaults to active matter).' },
      include_excerpts: {
        type: 'boolean',
        description:
          'When true, include bounded text excerpts from OCR/text exhibits (opposing/Crown exhibits are sanitized and fenced inside <untrusted_data source="opposing_evidence">).',
      },
      evidence_id: {
        type: 'string',
        description: 'Optional single evidence ID to inspect in detail (returns sanitized/fenced excerpt when OCR/text is available).',
      },
    }),
    activity: 'working',
    label: 'Listing matter evidence',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx, a?.matter_id);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'No active matter found.' }) };
        const allEvidence = listMatterEvidence(ctx.userId, matter.id);
        const targetId = typeof a?.evidence_id === 'string' && a.evidence_id.trim() ? a.evidence_id.trim() : null;
        const selected = targetId ? allEvidence.filter((e) => e.id === targetId) : allEvidence;
        const includeExcerpts = Boolean(a?.include_excerpts) || Boolean(targetId);

        const readLocalExcerptText = (ev: (typeof selected)[number]): string | null => {
          const candidates: string[] = [];
          if (ev.ocrTextPath) candidates.push(ev.ocrTextPath);
          candidates.push(`evidence/ocr/${ev.id}.txt`);
          if (ev.mimeType.startsWith('text/') || /\.(txt|md|csv|json)$/i.test(ev.relPath)) {
            candidates.push(ev.relPath);
          }
          for (const rel of candidates) {
            try {
              const abs = resolveMatterFilePath(matter.id, rel);
              if (!fsSync.existsSync(abs)) continue;
              const lst = fsSync.lstatSync(abs);
              if (lst.isSymbolicLink() || !lst.isFile()) continue;
              return fsSync.readFileSync(abs, 'utf8');
            } catch {
              /* ignore */
            }
          }
          return null;
        };

        const enrichedEvidence = selected.map((ev) => {
          const ocr = getExhibitOcrStatus(matter.id, ev.id);
          const quarantine = loadEvidenceQuarantineReport(matter.id, ev.id);
          const restricted = isRestrictedDiscoveryOrigin(ev.sourceOrigin);

          let safeExcerpt: string | undefined;
          if (includeExcerpts || (restricted && quarantine && quarantine.riskLevel !== 'clean')) {
            const rawText = readLocalExcerptText(ev);
            if (rawText !== null && rawText.trim()) {
              const limit = targetId ? 6000 : includeExcerpts ? 2000 : 800;
              safeExcerpt = restricted
                ? safeEvidenceExcerptForAgent(matter.id, ev.id, rawText, ev.sourceOrigin, limit)
                : quarantine && quarantine.riskLevel !== 'clean'
                  ? safeEvidenceExcerptForAgent(matter.id, ev.id, rawText, ev.sourceOrigin, limit)
                  : rawText.slice(0, limit);
            }
          }

          return {
            ...ev,
            ocr: {
              hasOcrText: ocr.hasOcrText,
              hasSearchablePdf: ocr.hasSearchablePdf,
              textPath: ocr.textPath,
              ocrPdfPath: ocr.ocrPdfPath,
            },
            quarantine: quarantine
              ? {
                  riskLevel: quarantine.riskLevel,
                  screenedAt: quarantine.screenedAt,
                  findingCount: quarantine.findings.length,
                  categories: [...new Set(quarantine.findings.map((f) => f.category))],
                  strippedZeroWidthCount: quarantine.strippedZeroWidthCount,
                }
              : null,
            ...(safeExcerpt !== undefined ? { safeExcerpt } : {}),
          };
        });

        const citations = listMatterCitations(matter.id);
        return {
          output: JSON.stringify({
            ok: true,
            matterId: matter.id,
            evidence: enrichedEvidence,
            citations: citations.map((c) => ({
              id: c.id,
              canonicalCitation: c.canonicalCitation,
              court: c.court,
              verificationDepth: c.verificationDepth,
              treatmentStatus: c.treatmentStatus,
              canliiUrl: c.canliiUrl,
              cachedTextPath: c.cachedTextPath,
            })),
          }),
          summary: `${enrichedEvidence.length} exhibit(s), ${citations.length} citation(s)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'compute_court_deadline',
    description:
      'Deterministically calculate Canadian court filing/service/confirmation deadlines using YAML jurisdiction rulepacks (ON Civil R. 3.01, ON Family Form 14C, Federal Court seasonal recess, BC SC business days, AB KB) or exact calendar arithmetic.',
    parameters: obj({
      jurisdiction_id: {
        type: 'string',
        description: 'Jurisdiction rulepack ID (ca-on-scj-civil, ca-on-scj-family, ca-fc, ca-bc-sc, ca-ab-kb). Defaults to active matter jurisdiction.',
      },
      hearing_date: { type: 'string', description: 'Motion/application hearing date (YYYY-MM-DD).' },
      service_date: { type: 'string', description: 'Date originating or motion materials were served (YYYY-MM-DD).' },
      response_service_date: { type: 'string', description: 'Date responding materials were served (YYYY-MM-DD).' },
      rule_ids: { type: 'array', items: { type: 'string' }, description: 'Optional subset of rulepack deadline IDs to compute.' },
      start_date: { type: 'string', description: 'Optional YYYY-MM-DD for generic calendar arithmetic mode (with `days`).' },
      days: { type: 'number', description: 'Optional integer day offset for generic calendar arithmetic mode.' },
      direction: { type: 'string', enum: ['after', 'before'], description: 'Direction for generic arithmetic mode.' },
      roll_weekend: { type: 'string', enum: ['none', 'forward', 'backward'], description: 'Weekend roll rule for generic arithmetic mode.' },
    }),
    activity: 'working',
    label: 'Computing court deadlines',
    impl: async (a, ctx) => {
      try {
        if (typeof a?.start_date === 'string' && typeof a?.days === 'number') {
          const calc = calculateCalendarDate({
            startDate: a.start_date,
            days: a.days,
            direction: a.direction,
            rollWeekend: a.roll_weekend,
          });
          return { output: JSON.stringify({ ok: true, ...calc }), summary: `Due ${calc.resultDate}` };
        }
        const matter = resolveScopedMatter(ctx);
        const jurisdictionId = String(a?.jurisdiction_id || matter?.jurisdiction || 'ca-on-scj-civil').trim();
        const result = computeCourtDeadlines({
          jurisdictionId,
          hearingDate: typeof a?.hearing_date === 'string' ? a.hearing_date : undefined,
          serviceDate: typeof a?.service_date === 'string' ? a.service_date : undefined,
          responseServiceDate: typeof a?.response_service_date === 'string' ? a.response_service_date : undefined,
          ruleIds: Array.isArray(a?.rule_ids) ? a.rule_ids.map(String) : undefined,
        });
        return {
          output: JSON.stringify({ ok: true, ...result }),
          summary: `Computed ${result.deadlines.length} deadline(s) (${jurisdictionId})`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'assemble_court_document',
    description:
      'Deterministically assemble a typed CourtDocumentSpec into court-formatted .docx and archival PDF/A-2b (plus dual-copy SERVICE_COPY & permanently redacted FILING_COPY when required), run the 3-layer offline Pre-Filing Validator, save the filing check, and post an interactive FilingCheckCard for mandatory human attestation.',
    parameters: obj(
      {
        matter_id: { type: 'string', description: 'Optional matter ID (defaults to active matter).' },
        spec: {
          type: 'object',
          description:
            'Structured CourtDocumentSpec JSON (jurisdictionId, documentType, formCode, caption, sections/paragraphs, citations, statutes, exhibits, deponent, juratMode, filer).',
        },
        base_filename: { type: 'string', description: 'Optional custom base filename without extension.' },
      },
      ['spec'],
    ),
    activity: 'drafting_file',
    label: 'Assembling court filing',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx, a?.matter_id);
        if (!matter) {
          return { output: JSON.stringify({ ok: false, error: 'Active matter is required to assemble court documents.' }) };
        }
        const res = await runAssembleAndValidateForMatter({
          userId: ctx.userId,
          matter,
          rawSpec: a.spec,
          baseFilename: typeof a?.base_filename === 'string' ? a.base_filename : undefined,
          botId: ctx.botId,
        });
        return {
          output: JSON.stringify({
            ok: true,
            checkId: res.filingCheck.id,
            matterId: matter.id,
            jurisdiction: res.filingCheck.jurisdiction,
            formCode: res.filingCheck.formCode,
            verdict: res.filingCheck.verdict,
            exportBlocked: res.filingCheck.verdict === 'block',
            dualCopy: res.assembly.dualCopy,
            docxPath: res.artifacts.docxRelPath,
            filingPdfPath: res.artifacts.filingPdfRelPath,
            servicePdfPath: res.artifacts.servicePdfRelPath,
            redactionSummary: res.assembly.redactionSummary,
            validationSummary: res.validation.summary,
            blockingChecks: [...res.validation.layer1, ...res.validation.layer2].filter((c) => c.status === 'block'),
            metadataOnlyAuthorities: res.validation.metadataOnlyAuthorities,
            note: 'FilingCheckCard posted to transcript. Human review & attestation is mandatory before export.',
          }),
          summary: `Assembled Form ${res.filingCheck.formCode} (${res.filingCheck.verdict.toUpperCase()})`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'run_prefiling_validator',
    description:
      'Run the 100% offline 3-layer Pre-Filing Court Validator (layout/PDF-A/PII/citations/verbatim quotes/affidavit evidentiary rules) on a CourtDocumentSpec and/or assembled artifacts in the active matter.',
    parameters: obj(
      {
        matter_id: { type: 'string', description: 'Optional matter ID (defaults to active matter).' },
        spec: { type: 'object', description: 'CourtDocumentSpec JSON to validate.' },
        artifact_path: { type: 'string', description: 'Optional relative path inside the matter (e.g. filings/factum.pdf).' },
        save_check: { type: 'boolean', description: 'Persist a matter_filing_checks record (default false).' },
      },
      ['spec'],
    ),
    activity: 'working',
    label: 'Running pre-filing validator',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx, a?.matter_id);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const res = runOfflineValidateForMatter({
          userId: ctx.userId,
          matter,
          rawSpec: a.spec,
          artifactPath: typeof a?.artifact_path === 'string' ? a.artifact_path : undefined,
          persistCheck: Boolean(a?.save_check),
        });
        return {
          output: JSON.stringify({
            ok: true,
            checkId: res.filingCheck?.id ?? null,
            ...res.validation,
          }),
          summary: `Validator: ${res.validation.verdict.toUpperCase()} (${res.validation.summary.block} block, ${res.validation.summary.warn} warn)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'legal_cite_check',
    description:
      'Deterministically extract Canadian case, statute, and rule citations from text and cross-reference them against the active matter’s verified CanLII/A2AJ citation store (0 network calls).',
    parameters: obj(
      {
        text: { type: 'string', description: 'Draft text to scan for legal citations and verbatim quotations.' },
        matter_id: { type: 'string', description: 'Optional matter ID to cross-check against verified matter_citations.' },
      },
      ['text'],
    ),
    activity: 'working',
    label: 'Checking legal citations',
    impl: async (a, ctx) => {
      try {
        const text = String(a?.text ?? '');
        const matter = resolveScopedMatter(ctx, a?.matter_id);
        if (matter) {
          const audit = auditDraftCitationsAndQuotes({ matterId: matter.id, draftText: text });
          return {
            output: JSON.stringify({ ok: true, matterId: matter.id, ...audit }),
            summary: `Cite audit: ${audit.verdict.toUpperCase()} (${audit.unverifiedCitations.length} unverified)`,
          };
        }
        const citations = extractCitations(text);
        return {
          output: JSON.stringify({
            ok: true,
            status: 'UNVERIFIED_WORKLIST',
            count: citations.length,
            citations,
          }),
          summary: `Extracted ${citations.length} citation(s)`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'legal_redact_scan',
    description:
      'Scan text for PII, SINs, financial accounts, privilege markers, and protected minor/party names. Security invariant: returns counts and UTF-16 offsets ONLY (never echoes raw sensitive values).',
    parameters: obj(
      {
        text: { type: 'string', description: 'Text to scan for redaction risks.' },
        matter_id: { type: 'string', description: 'Optional matter ID to include registered minor/protected party names.' },
        minor_names: { type: 'array', items: { type: 'string' }, description: 'Optional extra minor full names to detect.' },
      },
      ['text'],
    ),
    activity: 'working',
    label: 'Scanning for redaction risks',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx, a?.matter_id);
        const parties = matter ? listMatterParties(ctx.userId, matter.id) : [];
        const minorNames = [
          ...parties.filter((p) => p.isMinor).map((p) => p.fullName),
          ...(Array.isArray(a?.minor_names) ? a.minor_names.map(String) : []),
        ];
        const redactPartyNames = parties.filter((p) => !p.isMinor && p.redactInFilings).map((p) => p.fullName);
        const res = scanRedactionRisks(String(a?.text ?? ''), { minorNames, redactPartyNames });
        return {
          output: JSON.stringify({ ok: true, ...res }),
          summary: `${res.totalFindings} redaction risk(s) found`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'legal_quote_check',
    description:
      'Deterministically verify a verbatim quotation against supplied source_text OR against a verified full-text authority cached in the active matter (Ontario Rule 4.06.1 / O. Reg. 275/26).',
    parameters: obj(
      {
        quote: { type: 'string', description: 'Exact verbatim quotation to verify.' },
        source_text: { type: 'string', description: 'Source text to check against (optional if `citation` is cached in the active matter).' },
        citation: { type: 'string', description: 'Optional canonical citation to load cached full text from the active matter.' },
        matter_id: { type: 'string', description: 'Optional matter ID (defaults to active matter).' },
        start_line: { type: 'number', description: 'Optional 1-indexed inclusive start line.' },
        end_line: { type: 'number', description: 'Optional 1-indexed inclusive end line.' },
        expected_sha256: { type: 'string', description: 'Optional lowercase SHA-256 hex digest of source_text.' },
      },
      ['quote'],
    ),
    activity: 'working',
    label: 'Verifying verbatim quotation',
    impl: async (a, ctx) => {
      try {
        let sourceText = typeof a?.source_text === 'string' ? a.source_text : '';
        if (!sourceText && typeof a?.citation === 'string' && a.citation.trim()) {
          const matter = resolveScopedMatter(ctx, a?.matter_id);
          if (!matter) {
            return { output: JSON.stringify({ ok: false, error: 'Active matter required when looking up cached citation text.' }) };
          }
          const rec = getMatterCitationByCanonical(matter.id, a.citation);
          if (!rec) {
            return {
              output: JSON.stringify({
                ok: false,
                status: 'UNVERIFIED_AUTHORITY',
                error: `Citation "${a.citation}" is not in this matter's verified Citation Store.`,
              }),
            };
          }
          if (rec.verificationDepth !== 'full_text' || !rec.cachedTextPath) {
            return {
              output: JSON.stringify({
                ok: false,
                status: 'METADATA_ONLY_BLOCKED',
                citation: rec.canonicalCitation,
                canliiUrl: rec.canliiUrl,
                error:
                  `Only METADATA_ONLY exists for "${rec.canonicalCitation}" (${rec.court || 'court'}). ` +
                  'Upload the official CanLII PDF to evidence/authorities/ before verifying verbatim quotes.',
              }),
            };
          }
          const file = await readMatterFileSafe(matter.id, rec.cachedTextPath, 200_000);
          sourceText = file.content;
        }
        if (!sourceText) {
          return { output: JSON.stringify({ ok: false, error: 'Provide either source_text or a cached citation.' }) };
        }
        const res = checkVerbatimQuote({
          sourceText,
          quote: String(a.quote),
          startLine: typeof a?.start_line === 'number' ? a.start_line : undefined,
          endLine: typeof a?.end_line === 'number' ? a.end_line : undefined,
          expectedSha256: typeof a?.expected_sha256 === 'string' ? a.expected_sha256 : undefined,
        });
        return {
          output: JSON.stringify({ ok: res.normalizedMatch && !res.sourceChanged, ...res }),
          summary: `Quote check: ${res.status}`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'record_time_entry',
    description: 'Record a billable or non-billable legal time entry on the active matter.',
    parameters: obj(
      {
        matter_id: { type: 'string', description: 'Optional matter ID (defaults to active matter).' },
        duration_minutes: { type: 'number', description: 'Duration in minutes (1..1440).' },
        description: { type: 'string', description: 'Concise time docket description.' },
        billable: { type: 'boolean', description: 'Whether the time entry is billable (default true).' },
      },
      ['duration_minutes', 'description'],
    ),
    activity: 'working',
    label: 'Recording time entry',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx, a?.matter_id);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const entry = addMatterTimeEntry(ctx.userId, matter.id, {
          durationMinutes: Number(a.duration_minutes),
          description: String(a.description ?? ''),
          billable: a?.billable !== false,
          runId: ctx.runId ?? null,
        });
        return {
          output: JSON.stringify({ ok: true, entry }),
          summary: `Logged ${entry.durationMinutes} min`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'build_rule4061_schedules',
    description:
      'Generate Ontario Rule 4.06.1 Schedule A (List of Authorities with clickable CanLII URLs and FULL_TEXT vs METADATA_ONLY badges) and Schedule B (Text of Statutes, Regulations and Rules) strictly from verified matter_citations (never includes unverified citations).',
    parameters: obj({
      matter_id: { type: 'string', description: 'Optional matter ID (defaults to active matter).' },
      citation_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional subset of citation IDs or canonical citations to include.',
      },
      include_legislation_text: {
        type: 'boolean',
        description: 'Include cached statutory/regulatory text in Schedule B (default true).',
      },
    }),
    activity: 'working',
    label: 'Building Rule 4.06.1 schedules',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx, a?.matter_id);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };
        const schedules = buildRule4061Schedules(matter.id, {
          citationIds: Array.isArray(a?.citation_ids) ? a.citation_ids.map(String) : undefined,
          includeLegislationText: a?.include_legislation_text !== false,
        });
        return {
          output: JSON.stringify({ ok: true, ...schedules }),
          summary: `Schedules A (${schedules.scheduleA.length}) & B (${schedules.scheduleB.length})`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'screen_hostile_evidence',
    description:
      'Screen an opposing-discovery or Crown-disclosure exhibit (or raw text) for indirect prompt injection, zero-width/Unicode smuggling, white-on-white hidden text, Base64 payloads, and exfiltration cues. Writes a quarantine report and returns a sanitized fenced excerpt.',
    parameters: obj({
      matter_id: { type: 'string', description: 'Optional matter ID (defaults to active matter).' },
      evidence_id: { type: 'string', description: 'Evidence exhibit ID inside the active matter.' },
      raw_text: { type: 'string', description: 'Optional raw text override to screen (defaults to exhibit OCR/text content).' },
      source_origin: {
        type: 'string',
        description: 'Optional source origin tag (defaults to exhibit source_origin or opposing_discovery_r30_1).',
      },
      use_model_pre_pass: {
        type: 'boolean',
        description: 'Optionally run zero-tool Quarantined Reader model pre-pass if a privacy-tier-compliant local/ZDR route exists.',
      },
    }),
    activity: 'working',
    label: 'Screening hostile evidence',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx, a?.matter_id);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };

        const evidenceId = typeof a?.evidence_id === 'string' && a.evidence_id.trim() ? a.evidence_id.trim() : '';
        const ev = evidenceId ? getMatterEvidence(matter.id, evidenceId) : null;
        if (evidenceId && !ev && typeof a?.raw_text !== 'string') {
          return { output: JSON.stringify({ ok: false, error: `Evidence "${evidenceId}" not found in active matter.` }) };
        }

        let rawText = typeof a?.raw_text === 'string' ? a.raw_text : '';
        if (!rawText && ev) {
          const candidates = [
            ...(ev.ocrTextPath ? [ev.ocrTextPath] : []),
            `evidence/ocr/${ev.id}.txt`,
            ...(ev.mimeType.startsWith('text/') || /\.(txt|md|csv|json)$/i.test(ev.relPath) ? [ev.relPath] : []),
          ];
          for (const rel of candidates) {
            try {
              const abs = resolveMatterFilePath(matter.id, rel);
              if (fsSync.existsSync(abs) && fsSync.lstatSync(abs).isFile()) {
                rawText = fsSync.readFileSync(abs, 'utf8');
                break;
              }
            } catch {
              /* try next */
            }
          }
        }

        const effectiveEvidenceId = ev?.id || evidenceId || `adhoc_${Date.now()}`;
        const sourceOrigin =
          typeof a?.source_origin === 'string' && a.source_origin.trim()
            ? a.source_origin.trim()
            : (ev?.sourceOrigin ?? 'opposing_discovery_r30_1');

        const report = await screenHostileEvidence({
          userId: ctx.userId,
          matterId: matter.id,
          evidenceId: effectiveEvidenceId,
          sourceOrigin,
          rawText,
          botId: ctx.botId,
          useModelPrePass: Boolean(a?.use_model_pre_pass),
        });

        return {
          output: JSON.stringify({ ok: true, report }),
          summary: `Quarantine: ${report.riskLevel.toUpperCase()} (${report.findings.length} finding(s))`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'bundle_motion_record',
    description:
      'Assemble a complete multi-tab court Motion Record & Book of Authorities in archival PDF/A-2b with Table of Contents, clickable TOC links, Level-1 bookmarks, Exhibit Cover Endorsements, optional Rule 4.06.1 Schedules A & B, optional Backsheet, automatic volume splitting, and offline Pre-Filing validation (posts a FilingCheckCard for mandatory human attestation).',
    parameters: obj(
      {
        matter_id: { type: 'string', description: 'Optional matter ID (defaults to active matter).' },
        title: { type: 'string', description: 'Title of the Motion Record or Application Record.' },
        jurisdiction: { type: 'string', description: 'Optional jurisdiction rulepack ID (defaults to active matter jurisdiction).' },
        items: {
          type: 'array',
          description: 'Ordered tabs to include in the bundle (each specifying tab_label and one of filing_check_id, evidence_id, pdf_path, or spec).',
          items: {
            type: 'object',
            properties: {
              tab_label: { type: 'string' },
              tabLabel: { type: 'string' },
              evidence_id: { type: 'string' },
              evidenceId: { type: 'string' },
              exhibit_letter: { type: 'string' },
              exhibitLetter: { type: 'string' },
              filing_check_id: { type: 'string' },
              filingCheckId: { type: 'string' },
              pdf_path: { type: 'string' },
              pdfPath: { type: 'string' },
              spec: { type: 'object' },
            },
          },
        },
        include_schedules: { type: 'boolean', description: 'Append Rule 4.06.1 Schedule A & B from verified citations.' },
        include_backsheet: { type: 'boolean', description: 'Append court backsheet (e.g., Form 4C) (default true).' },
        citation_ids: { type: 'array', items: { type: 'string' }, description: 'Optional subset of citation IDs for schedules.' },
        volume_cap_pages: { type: 'number', description: 'Optional max pages per volume override.' },
        volume_cap_mb: { type: 'number', description: 'Optional max MB per volume override.' },
        deponent_name: { type: 'string', description: 'Optional deponent name for Exhibit Cover Endorsement pages.' },
      },
      ['title', 'items'],
    ),
    activity: 'drafting_file',
    label: 'Bundling motion record',
    impl: async (a, ctx) => {
      try {
        const matter = resolveScopedMatter(ctx, a?.matter_id);
        if (!matter) return { output: JSON.stringify({ ok: false, error: 'Active matter is required.' }) };

        const rawItems = Array.isArray(a?.items) ? a.items : [];
        if (!rawItems.length) {
          return { output: JSON.stringify({ ok: false, error: 'Provide at least one tab item in `items`.' }) };
        }

        const resolvedItems = rawItems.map((rawItem: any, idx: number) => {
          const tabLabel = String(rawItem?.tab_label ?? rawItem?.tabLabel ?? `Tab ${idx + 1}`).trim();
          const exhibitLetter =
            typeof (rawItem?.exhibit_letter ?? rawItem?.exhibitLetter) === 'string'
              ? String(rawItem.exhibit_letter ?? rawItem.exhibitLetter).trim()
              : undefined;
          const rawPdfPath = rawItem?.pdf_path ?? rawItem?.pdfPath;
          const filingCheckId = rawItem?.filing_check_id ?? rawItem?.filingCheckId;
          const evidenceId = rawItem?.evidence_id ?? rawItem?.evidenceId;

          if (typeof rawPdfPath === 'string' && rawPdfPath.trim()) {
            const p = rawPdfPath.trim();
            if (path.isAbsolute(p)) {
              throw new Error('Absolute pdf_path values are forbidden; use matter-relative paths.');
            }
            return {
              tabLabel,
              pdfPath: resolveMatterFilePath(matter.id, p),
              ...(exhibitLetter ? { exhibitLetter } : {}),
            };
          }
          if (typeof filingCheckId === 'string' && filingCheckId.trim()) {
            const fc = getMatterFilingCheck(matter.id, filingCheckId.trim());
            if (!fc) throw new Error(`Filing check "${filingCheckId}" not found in active matter.`);
            const arts = extractArtifactsMeta(fc);
            const rel = arts.filingPdfRelPath ?? (fc.artifactPath?.toLowerCase().endsWith('.pdf') ? fc.artifactPath : null);
            if (!rel) throw new Error(`Filing check "${filingCheckId}" has no PDF artifact.`);
            return {
              tabLabel,
              pdfPath: resolveMatterFilePath(matter.id, rel),
              ...(exhibitLetter ? { exhibitLetter } : {}),
            };
          }
          if (rawItem?.spec && typeof rawItem.spec === 'object') {
            return {
              tabLabel,
              spec: normalizeCourtSpecForMatter(rawItem.spec, matter),
              ...(exhibitLetter ? { exhibitLetter } : {}),
            };
          }
          return {
            tabLabel,
            ...(typeof evidenceId === 'string' && evidenceId.trim() ? { evidenceId: evidenceId.trim() } : {}),
            ...(exhibitLetter ? { exhibitLetter } : {}),
          };
        });

        const res = await assembleMotionRecordBundle({
          userId: ctx.userId,
          matterId: matter.id,
          title: String(a.title).trim(),
          jurisdiction:
            typeof a?.jurisdiction === 'string' && a.jurisdiction.trim() ? a.jurisdiction.trim() : matter.jurisdiction,
          items: resolvedItems,
          includeSchedules: Boolean(a?.include_schedules),
          includeBacksheet: a?.include_backsheet !== false,
          citationIds: Array.isArray(a?.citation_ids) ? a.citation_ids.map(String) : undefined,
          volumeCapPages: typeof a?.volume_cap_pages === 'number' ? a.volume_cap_pages : undefined,
          volumeCapMb: typeof a?.volume_cap_mb === 'number' ? a.volume_cap_mb : undefined,
          deponentName: typeof a?.deponent_name === 'string' ? a.deponent_name.trim() : undefined,
        });

        const warnings = res.validation.metadataOnlyAuthorities.map((m) => `${m.citation}: ${m.actionRequired}`);
        postFilingCheckCardToBot(ctx.botId, ctx.userId, res.filingCheck, warnings);

        return {
          output: JSON.stringify({
            ok: true,
            filingCheckId: res.filingCheckId,
            verdict: res.filingCheck.verdict,
            totalPages: res.totalPages,
            volumes: res.volumes.map((v) => ({
              volumeNumber: v.volumeNumber,
              totalVolumes: v.totalVolumes,
              relPath: v.relPath,
              pageCount: v.pageCount,
              byteSize: v.byteSize,
              isPdfA: v.isPdfA,
            })),
            bookmarks: res.bookmarks,
            schedulesCount: res.schedules
              ? {
                  scheduleA: res.schedules.scheduleA.length,
                  scheduleB: res.schedules.scheduleB.length,
                  excludedUnverified: res.schedules.excludedUnverifiedCount,
                }
              : null,
            warnings: res.warnings,
            note: 'FilingCheckCard posted to transcript. Human review & attestation is mandatory before export.',
          }),
          summary: `Bundled ${res.volumes.length} vol(s), ${res.totalPages} pp (${res.filingCheck.verdict.toUpperCase()})`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  ...LEGAL_CRM_TOOLS,
  ...LEGAL_DISCLOSURE_TOOLS,
  ...LEGAL_EXTENDED_TOOLS,
];
