import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { getJurisdictionRulepack, type JurisdictionRulepack } from './rulepacks.js';

/**
 * Deterministic Offline Court Document Assembler (`CourtDocumentSpec` -> `.docx` + Archival PDF).
 *
 * Never lets an LLM author raw layout bytes. Validates a typed Legal IR (`CourtDocumentSpec`)
 * with Zod, enforces immutable SHA-256 verification of original exhibits, applies permanent
 * text-layer redaction (ON Family R. 1.2(1) dual-copy `SERVICE_COPY` + `FILING_COPY`),
 * and invokes `render_court_doc.py` with zero network environment variables.
 */

export const DocumentTypeSchema = z.enum([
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

export type CourtDocumentType = z.infer<typeof DocumentTypeSchema>;

export const ParagraphSpecSchema = z.object({
  text: z.string().min(1),
  isBlockQuote: z.boolean().optional().default(false),
  knowledgeBasis: z.enum(['personal', 'info_and_belief', 'submission']).optional(),
  sourceExhibitIds: z.array(z.string()).optional().default([]),
  citationIds: z.array(z.string()).optional().default([]),
});

export const SectionSpecSchema = z.object({
  heading: z.string().optional(),
  paragraphs: z.array(ParagraphSpecSchema).min(1),
});

export const CitationSpecSchema = z.object({
  id: z.string().optional(),
  citation: z.string().min(1),
  canliiUrl: z.string().url().optional(),
  pinpoint: z.string().optional(),
  verbatimQuote: z.string().optional(),
  verificationDepth: z.enum(['full_text', 'metadata_only', 'unverified']).optional().default('unverified'),
  treatmentStatus: z
    .enum(['good_law', 'caution', 'distinguished', 'overturned', 'not_checked'])
    .optional()
    .default('not_checked'),
  quoteVerified: z.boolean().optional(),
  distinguishedInText: z.boolean().optional(),
});

export const StatuteSpecSchema = z.object({
  title: z.string().min(1),
  section: z.string().optional(),
  text: z.string().min(1),
});

export const ExhibitSpecSchema = z.object({
  letter: z.string().regex(/^[A-Z]{1,2}$/, 'Exhibit letter must be uppercase A-Z'),
  title: z.string().min(1),
  sourcePath: z.string().optional(),
  sourceFilename: z.string().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  pageCount: z.number().int().positive().optional(),
});

export const CaptionSpecSchema = z.object({
  courtName: z.string().optional(),
  registryLocation: z.string().optional(),
  courtFileNumber: z.string().default(''),
  proceedingType: z.enum(['action', 'application', 'family', 'motion', 'appeal']).optional(),
  applicantsOrPlaintiffs: z.array(z.string().min(1)).min(1),
  applicantRoleLabel: z.string().optional(),
  respondentsOrDefendants: z.array(z.string().min(1)).min(1),
  respondentRoleLabel: z.string().optional(),
});

export const DeponentSpecSchema = z.object({
  fullName: z.string().min(1),
  municipality: z.string().optional(),
  province: z.string().optional(),
  occupation: z.string().optional(),
  isAffirmed: z.boolean().optional().default(false),
  affidavitOrdinal: z.string().optional().default('1st'),
  madeDate: z.string().optional(),
  remoteDeponentLocation: z.string().optional(),
  remoteCommissionerLocation: z.string().optional(),
  remoteVideoPlatform: z.string().optional(),
});

export const FilerSpecSchema = z.object({
  name: z.string().optional(),
  firmOrRole: z.string().optional(),
  barNumber: z.string().optional(),
  address: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().optional(),
  partyRole: z.string().optional(),
  partyShortName: z.string().optional(),
  filingDate: z.string().optional(), // DD-MMM-YYYY or YYYY-MM-DD
});

export const RedactionTargetsSchema = z.object({
  minorFullNames: z.array(z.string().min(2)).optional().default([]),
  redactPartyNames: z.array(z.string().min(2)).optional().default([]),
  customLiterals: z.array(z.string().min(3)).optional().default([]),
});

export const CourtDocumentSpecSchema = z.object({
  jurisdictionId: z.string().min(1),
  documentType: DocumentTypeSchema,
  formCode: z.string().optional(),
  title: z.string().optional(),
  isDraft: z.boolean().optional().default(true),
  isTorontoRegion: z.boolean().optional().default(false),
  isReplyAffidavit: z.boolean().optional().default(false),
  isAppealFactum: z.boolean().optional().default(false),
  isApplicationProceeding: z.boolean().optional().default(false),
  aiAssisted: z.boolean().optional().default(true),
  aiDeclarationOverride: z.string().optional(),
  dualCopy: z.boolean().optional(),
  fontFamily: z.string().optional(),
  fontSizePt: z.number().positive().optional(),
  lineSpacing: z.number().positive().optional(),
  marginsMm: z
    .object({
      top: z.number().nonnegative().optional(),
      bottom: z.number().nonnegative().optional(),
      left: z.number().nonnegative().optional(),
      right: z.number().nonnegative().optional(),
    })
    .optional(),
  caption: CaptionSpecSchema,
  deponent: DeponentSpecSchema.optional(),
  juratMode: z.enum(['in_person', 'remote']).optional().default('in_person'),
  serviceServerRole: z.enum(['non_party', 'process_server', 'party', 'lawyer']).optional(),
  filer: FilerSpecSchema.optional(),
  sections: z.array(SectionSpecSchema).min(1),
  citations: z.array(CitationSpecSchema).optional().default([]),
  statutes: z.array(StatuteSpecSchema).optional().default([]),
  exhibits: z.array(ExhibitSpecSchema).optional().default([]),
  redactionTargets: RedactionTargetsSchema.optional(),
});

export type CourtDocumentSpec = z.infer<typeof CourtDocumentSpecSchema>;
export type CourtDocumentSpecInput = z.input<typeof CourtDocumentSpecSchema>;

export interface RedactionSummary {
  sinCount: number;
  creditCardCount: number;
  financialAccountCount: number;
  minorNameCount: number;
  protectedPartyCount: number;
  customLiteralCount: number;
  totalRedactions: number;
}

export interface RenderedArtifactBundle {
  copyVariant: 'standard' | 'service_copy' | 'filing_copy';
  docxPath: string;
  pdfPath: string;
  docxSha256: string;
  pdfSha256: string;
  docxBytes: number;
  pdfBytes: number;
  pdfAStandard: string;
  pageCount: number;
  bodyPageCount: number;
  exhibitPageCount: number;
  wordCount: number;
  maxLinesOnAnyPage: number;
  fontFamily: string;
  fontSizePt: number;
  lineSpacing: number;
  marginsMm: { top: number; bottom: number; left: number; right: number };
  watermark: string;
  bookmarks: { title: string; page: number }[];
  hyperlinks: { url: string; label: string; page: number }[];
  docxHyperlinks: { url: string; label: string }[];
}

export interface AssemblyResult {
  jurisdictionId: string;
  documentType: CourtDocumentType;
  formCode: string;
  dualCopy: boolean;
  filing: RenderedArtifactBundle;
  service: RenderedArtifactBundle | null;
  redactionSummary: RedactionSummary;
  exhibitIntegrity: { letter: string; sha256: string | null; verifiedOnDisk: boolean }[];
}

export interface AssembleCourtDocumentInput {
  spec: CourtDocumentSpecInput;
  outputDir: string;
  baseFilename?: string;
  enablePdfA?: boolean;
  /** Strictly for negative-test harnesses validating PII leak detection; default false. */
  skipRedaction?: boolean;
  rulepacksDir?: string;
}

const RENDER_SCRIPT_PATH = path.resolve(
  new URL('./render_court_doc.py', import.meta.url).pathname,
);

// ---------- Deterministic Permanent Text-Layer PII & Minor Redaction ----------

function passesLuhn(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (doubleNext) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

function toInitials(fullName: string): string {
  const tokens = fullName
    .trim()
    .split(/\s+/)
    .filter((t) => /[A-Za-z]/.test(t));
  if (!tokens.length) return '[INITIALS]';
  return tokens.map((t) => `${t[0].toUpperCase()}.`).join('');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SIN_RE = /\b(\d{3}[-\s]?\d{3}[-\s]?\d{3})\b/g;
const CARD_RE = /\b(?:\d[ -]*?){13,19}\b/g;
const BANK_TRANSIT_RE = /\b\d{5}-\d{3}-\d{5,12}\b/g;
const LABELED_ACCT_RE =
  /\b((?:bank|chequing|checking|savings|investment|rrsp|tfsa|resp|loan|mortgage|credit\s+line|transit|institution|account|acct)\s*(?:no\.?|number|num|#|:)?\s*)([A-Z0-9][A-Z0-9-]{4,22}\d)\b/gi;

function redactStringPermanent(
  input: string,
  targets: z.infer<typeof RedactionTargetsSchema> | undefined,
  counts: RedactionSummary,
): string {
  let out = input;

  // 1. Canadian SIN (9 digits passing Luhn check or explicitly labeled SIN)
  out = out.replace(SIN_RE, (match, rawDigits, offset, full) => {
    const digits = String(rawDigits).replace(/\D/g, '');
    const contextBefore = String(full).slice(Math.max(0, offset - 32), offset);
    const hasSinCue = /\b(sin|social\s+insurance)\b/i.test(contextBefore);
    if (digits.length === 9 && (hasSinCue || passesLuhn(digits))) {
      counts.sinCount += 1;
      counts.totalRedactions += 1;
      return '[REDACTED SIN — R. 1.2]';
    }
    return match;
  });

  // 2. Credit card numbers (13-19 digits passing Luhn)
  out = out.replace(CARD_RE, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      counts.creditCardCount += 1;
      counts.totalRedactions += 1;
      return '[REDACTED CARD — R. 1.2]';
    }
    return match;
  });

  // 3. Canadian bank transit-institution-account format (#####-###-#######)
  out = out.replace(BANK_TRANSIT_RE, () => {
    counts.financialAccountCount += 1;
    counts.totalRedactions += 1;
    return '[REDACTED BANK ACCT — R. 1.2]';
  });

  // 4. Explicitly labeled bank / financial / loan / RRSP / credit account numbers
  out = out.replace(LABELED_ACCT_RE, (_match, prefix) => {
    counts.financialAccountCount += 1;
    counts.totalRedactions += 1;
    return `${prefix}[REDACTED ACCT — R. 1.2]`;
  });

  // 5. Minor full names -> initials
  for (const name of targets?.minorFullNames ?? []) {
    const re = new RegExp(`\\b${escapeRegExp(name.trim())}\\b`, 'gi');
    const initials = toInitials(name);
    out = out.replace(re, () => {
      counts.minorNameCount += 1;
      counts.totalRedactions += 1;
      return initials;
    });
  }

  // 6. Protected party names -> initials
  for (const name of targets?.redactPartyNames ?? []) {
    const re = new RegExp(`\\b${escapeRegExp(name.trim())}\\b`, 'gi');
    const initials = toInitials(name);
    out = out.replace(re, () => {
      counts.protectedPartyCount += 1;
      counts.totalRedactions += 1;
      return initials;
    });
  }

  // 7. Custom literal redactions
  for (const lit of targets?.customLiterals ?? []) {
    const re = new RegExp(escapeRegExp(lit), 'g');
    out = out.replace(re, () => {
      counts.customLiteralCount += 1;
      counts.totalRedactions += 1;
      return '[REDACTED]';
    });
  }

  return out;
}

/**
 * Permanently strip PII and protected minor/party identifiers from a `CourtDocumentSpec`
 * BEFORE rendering so zero underlying sensitive bytes ever enter the PDF or DOCX stream.
 */
export function redactSpecForFiling(spec: CourtDocumentSpec): {
  redactedSpec: CourtDocumentSpec;
  summary: RedactionSummary;
} {
  const counts: RedactionSummary = {
    sinCount: 0,
    creditCardCount: 0,
    financialAccountCount: 0,
    minorNameCount: 0,
    protectedPartyCount: 0,
    customLiteralCount: 0,
    totalRedactions: 0,
  };
  const targets = spec.redactionTargets;
  const r = (s: string) => redactStringPermanent(s, targets, counts);

  const redactedSpec: CourtDocumentSpec = {
    ...spec,
    caption: {
      ...spec.caption,
      applicantsOrPlaintiffs: spec.caption.applicantsOrPlaintiffs.map(r),
      respondentsOrDefendants: spec.caption.respondentsOrDefendants.map(r),
    },
    sections: spec.sections.map((sec) => ({
      ...sec,
      heading: sec.heading ? r(sec.heading) : undefined,
      paragraphs: sec.paragraphs.map((p) => ({
        ...p,
        text: r(p.text),
      })),
    })),
    exhibits: spec.exhibits.map((ex) => ({
      ...ex,
      title: r(ex.title),
    })),
  };

  return { redactedSpec, summary: counts };
}

function sha256FileSync(filePath: string): string {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

const MONTHS_UPPER = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

function formatOntarioDate(raw?: string): string {
  if (raw && /^\d{2}-[A-Z]{3}-\d{4}$/.test(raw.trim())) return raw.trim();
  const d = raw && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim()) ? new Date(`${raw.trim()}T12:00:00Z`) : new Date();
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mmm = MONTHS_UPPER[d.getUTCMonth()];
  const yyyy = d.getUTCFullYear();
  return `${dd}-${mmm}-${yyyy}`;
}

function sanitizeFilenameSegment(s: string): string {
  return s
    .replace(/[^A-Za-z0-9 .'-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
}

/** Build a portal-compliant court document base filename (without extension). */
export function formatCourtFilename(
  rulepack: JurisdictionRulepack,
  spec: CourtDocumentSpec,
  variant: 'standard' | 'service_copy' | 'filing_copy' = 'standard',
): string {
  const formDef = rulepack.forms[spec.documentType];
  const docLabel = sanitizeFilenameSegment(
    spec.title || formDef?.title || spec.documentType.replace(/_/g, ' '),
  );
  const partyRole = sanitizeFilenameSegment(
    spec.filer?.partyRole ||
      spec.caption.applicantRoleLabel ||
      (rulepack.id === 'ca-on-scj-family' ? 'Applicant' : 'Moving Party'),
  );
  const partyName = sanitizeFilenameSegment(
    spec.filer?.partyShortName || spec.caption.applicantsOrPlaintiffs[0] || 'Party',
  );
  const dateToken = formatOntarioDate(spec.filer?.filingDate);

  const suffix =
    variant === 'service_copy'
      ? ' SERVICE_COPY'
      : variant === 'filing_copy'
        ? ' FILING_COPY'
        : '';

  if (rulepack.id === 'ca-on-scj-civil' || rulepack.id === 'ca-on-scj-family') {
    const baseDoc = `${docLabel}${suffix}`;
    return `${baseDoc} - ${partyRole} - ${partyName} - ${dateToken}`;
  }
  const fileTag = sanitizeFilenameSegment(spec.caption.courtFileNumber || rulepack.short_name);
  const isoDate =
    spec.filer?.filingDate && /^\d{4}-\d{2}-\d{2}$/.test(spec.filer.filingDate)
      ? spec.filer.filingDate
      : new Date().toISOString().slice(0, 10);
  return `${fileTag} - ${docLabel}${suffix} - ${isoDate}`;
}

function runPythonRenderer(payload: unknown): Promise<RenderedArtifactBundle> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'python3',
      [RENDER_SCRIPT_PATH],
      {
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        // Scrubbed offline environment: zero API keys, zero proxy/network credentials
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          LANG: 'C.UTF-8',
          LC_ALL: 'C.UTF-8',
          TZ: 'UTC',
          PYTHONNOUSERSITE: '1',
          HTTP_PROXY: '',
          HTTPS_PROXY: '',
          ALL_PROXY: '',
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(
            new Error(
              `Court document renderer failed: ${err.message}${stderr ? ` | stderr: ${stderr.trim()}` : ''}`,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(stdout) as RenderedArtifactBundle);
        } catch (parseErr: any) {
          reject(
            new Error(
              `Court document renderer returned invalid JSON: ${parseErr?.message ?? parseErr}`,
            ),
          );
        }
      },
    );
    child.stdin?.end(JSON.stringify(payload));
  });
}

/**
 * Deterministically assemble a court-ready `.docx` and archival PDF bundle (and dual-copy
 * `SERVICE_COPY` + permanently redacted `FILING_COPY` when required by Ontario Family R. 1.2(1)
 * or requested via `spec.dualCopy`).
 */
export async function assembleCourtDocument(
  input: AssembleCourtDocumentInput,
): Promise<AssemblyResult> {
  const spec = CourtDocumentSpecSchema.parse(input.spec);
  const rulepack = getJurisdictionRulepack(spec.jurisdictionId, input.rulepacksDir);
  if (!rulepack) {
    throw new Error(`Unknown jurisdiction rulepack "${spec.jurisdictionId}"`);
  }

  // Verify immutable SHA-256 chain of custody for any on-disk original exhibits (read-only)
  const exhibitIntegrity: { letter: string; sha256: string | null; verifiedOnDisk: boolean }[] = [];
  const enrichedExhibits = spec.exhibits.map((ex) => {
    if (ex.sourcePath) {
      if (!fs.existsSync(ex.sourcePath)) {
        throw new Error(`Exhibit "${ex.letter}" source file not found: ${ex.sourcePath}`);
      }
      const actualHash = sha256FileSync(ex.sourcePath);
      if (ex.sha256 && ex.sha256.toLowerCase() !== actualHash.toLowerCase()) {
        throw new Error(
          `Exhibit "${ex.letter}" SHA-256 mismatch (expected ${ex.sha256}, actual ${actualHash}) — original exhibit integrity compromised`,
        );
      }
      exhibitIntegrity.push({ letter: ex.letter, sha256: actualHash, verifiedOnDisk: true });
      return {
        ...ex,
        sha256: actualHash,
        sourceFilename: ex.sourceFilename || path.basename(ex.sourcePath),
      };
    }
    exhibitIntegrity.push({ letter: ex.letter, sha256: ex.sha256 ?? null, verifiedOnDisk: false });
    return ex;
  });

  const normalizedSpec: CourtDocumentSpec = {
    ...spec,
    exhibits: enrichedExhibits,
  };

  fs.mkdirSync(input.outputDir, { recursive: true });

  const formDef = rulepack.forms[normalizedSpec.documentType];
  const formCode = normalizedSpec.formCode || formDef?.code || normalizedSpec.documentType.toUpperCase();
  const dualCopy = Boolean(normalizedSpec.dualCopy ?? rulepack.redaction.dual_copy_required);
  const enablePdfA = input.enablePdfA !== false;

  const { redactedSpec, summary: redactionSummary } = input.skipRedaction
    ? {
        redactedSpec: normalizedSpec,
        summary: {
          sinCount: 0,
          creditCardCount: 0,
          financialAccountCount: 0,
          minorNameCount: 0,
          protectedPartyCount: 0,
          customLiteralCount: 0,
          totalRedactions: 0,
        },
      }
    : redactSpecForFiling(normalizedSpec);

  if (dualCopy) {
    const filingBase = input.baseFilename
      ? `${input.baseFilename}__FILING_COPY`
      : formatCourtFilename(rulepack, redactedSpec, 'filing_copy');
    const serviceBase = input.baseFilename
      ? `${input.baseFilename}__SERVICE_COPY`
      : formatCourtFilename(rulepack, normalizedSpec, 'service_copy');

    const [filing, service] = await Promise.all([
      runPythonRenderer({
        spec: redactedSpec,
        rulepack,
        outputDir: input.outputDir,
        baseFilename: filingBase,
        copyVariant: 'filing_copy',
        enablePdfA,
      }),
      runPythonRenderer({
        spec: normalizedSpec,
        rulepack,
        outputDir: input.outputDir,
        baseFilename: serviceBase,
        copyVariant: 'service_copy',
        enablePdfA,
      }),
    ]);

    return {
      jurisdictionId: rulepack.id,
      documentType: normalizedSpec.documentType,
      formCode,
      dualCopy: true,
      filing,
      service,
      redactionSummary,
      exhibitIntegrity,
    };
  }

  const baseFilename =
    input.baseFilename || formatCourtFilename(rulepack, redactedSpec, 'standard');
  const filing = await runPythonRenderer({
    spec: redactedSpec,
    rulepack,
    outputDir: input.outputDir,
    baseFilename,
    copyVariant: 'standard',
    enablePdfA,
  });

  return {
    jurisdictionId: rulepack.id,
    documentType: normalizedSpec.documentType,
    formCode,
    dualCopy: false,
    filing,
    service: null,
    redactionSummary,
    exhibitIntegrity,
  };
}
