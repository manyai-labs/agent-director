import fsSync from 'node:fs';
import path from 'node:path';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import type { CitationAuditBadge, CitationVerificationDepth, MatterCitation } from '../types.js';
import {
  canliiSearchUrl,
  canonicalizeCitation,
  extractCitations,
  extractCourtCode,
  extractQuotedPassages,
  findCuratedAuthority,
  isMetadataOnlyCourt,
  quoteMatchesSource,
  sha256Hex,
} from './local-tools.js';
import { ensureMatterDirectories, resolveMatterFilePath } from './matters.js';

/**
 * CanLII / A2AJ Citation Verification Store & Fail-Closed Verbatim Quotation Gate.
 *
 * Implements Ontario Rule 4.06.1(2.1)-(2.2) / O. Reg. 275/26 compliance:
 * - Captures full CanLII / A2AJ MCP responses BEFORE `clipOutput()`'s 16 KB truncation, persisting
 *   authority full text into `$DATA_DIR/matters/<matterId>/evidence/authorities/` + `matter_citations`.
 * - Enforces fail-closed `metadata_only` handling for courts not in A2AJ full text (`ONSC`, `ONSCDC`,
 *   `ONCJ`, `ONLTB`, `HRTO`): verbatim quotations from those courts are HARD-BLOCKED unless the user
 *   uploads the official CanLII PDF into `evidence/authorities/`.
 * - Audits drafts deterministically against cached authority full text and matter OCR evidence.
 * - Scans assistant chat messages to attach structured `CitationAuditBadge[]` chips (`MessageBody.citationAudit`).
 */

const CANLAW_TOOL_NAMES: ReadonlySet<string> = new Set([
  'verify_citation',
  'verify_authorities',
  'build_schedules',
  'search_case_law',
  'read_case',
  'get_case',
  'note_up',
  'case_treatment',
  'case_citations',
  'get_legislation',
  'search_legislation',
  'recent_decisions',
]);

export function isCanlawOrCanliiTool(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  if (lower.startsWith('mcp__canlaw__') || lower.startsWith('mcp__canlii__') || lower.startsWith('mcp__canlli__')) {
    return true;
  }
  const suffix = lower.includes('__') ? lower.slice(lower.lastIndexOf('__') + 2) : lower;
  return CANLAW_TOOL_NAMES.has(suffix);
}

function bareToolSuffix(toolName: string): string {
  const lower = toolName.trim().toLowerCase();
  return lower.includes('__') ? lower.slice(lower.lastIndexOf('__') + 2) : lower;
}

function toMatterCitation(row: any): MatterCitation {
  let pinpoints: number[] = [];
  if (row.pinpoint_paragraphs_json) {
    try {
      const p = JSON.parse(row.pinpoint_paragraphs_json);
      if (Array.isArray(p)) pinpoints = p.map(Number).filter((n) => Number.isFinite(n));
    } catch { /* empty */ }
  }
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    runId: row.run_id ?? null,
    stepId: row.step_id ?? null,
    rawCitation: String(row.raw_citation),
    canonicalCitation: String(row.canonical_citation),
    citationType: String(row.citation_type || 'case'),
    sourceTool: String(row.source_tool || ''),
    canliiUrl: row.canlii_url ?? null,
    court: row.court ?? null,
    decisionDate: row.decision_date ?? null,
    treatmentStatus: String(row.treatment_status || 'unknown'),
    verificationDepth: (row.verification_depth || 'unverified') as CitationVerificationDepth,
    cachedTextPath: row.cached_text_path ?? null,
    pinpointParagraphs: pinpoints,
    payloadSha256: row.payload_sha256 ?? null,
    verifiedAt: Number(row.verified_at),
  };
}

export function listMatterCitations(matterId: string): MatterCitation[] {
  const rows = db
    .prepare('SELECT * FROM matter_citations WHERE matter_id=? ORDER BY verified_at DESC')
    .all(matterId) as any[];
  return rows.map(toMatterCitation);
}

export function getMatterCitationByCanonical(matterId: string, rawOrCanonical: string): MatterCitation | null {
  const canonical = canonicalizeCitation(rawOrCanonical);
  const row = db
    .prepare('SELECT * FROM matter_citations WHERE matter_id=? AND lower(canonical_citation)=lower(?) ORDER BY verified_at DESC LIMIT 1')
    .get(matterId, canonical) as any;
  return row ? toMatterCitation(row) : null;
}

function authoritySlug(canonical: string): string {
  return canonical
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 100) || 'authority';
}

function persistAuthorityText(matterId: string, canonical: string, text: string, appendIfMissing = true): string {
  ensureMatterDirectories(matterId);
  const relPath = `evidence/authorities/${authoritySlug(canonical)}.txt`;
  const absPath = resolveMatterFilePath(matterId, relPath);
  const clean = text.trim();
  if (!clean) return relPath;

  if (appendIfMissing && fsSync.existsSync(absPath)) {
    const existing = fsSync.readFileSync(absPath, 'utf8');
    if (existing.includes(clean)) return relPath;
    const merged = existing.trim() ? `${existing.trim()}\n\n${clean}\n` : `${clean}\n`;
    fsSync.writeFileSync(absPath, merged, { encoding: 'utf8', mode: 0o600 });
  } else {
    fsSync.writeFileSync(absPath, `${clean}\n`, { encoding: 'utf8', mode: 0o600 });
  }
  return relPath;
}

const DEPTH_RANK: Record<CitationVerificationDepth, number> = {
  unverified: 0,
  metadata_only: 1,
  full_text: 2,
};

export interface UpsertCitationInput {
  matterId: string;
  runId?: string | null;
  stepId?: string | null;
  rawCitation: string;
  canonicalCitation?: string;
  citationType?: string;
  sourceTool: string;
  canliiUrl?: string | null;
  court?: string | null;
  decisionDate?: string | null;
  treatmentStatus?: string;
  verificationDepth: CitationVerificationDepth;
  cachedTextPath?: string | null;
  pinpointParagraphs?: number[];
  payloadSha256?: string | null;
}

/**
 * Upsert a citation verification record for a matter.
 * Never downgrades an already-verified `full_text` record (e.g. from `read_case` or an uploaded official PDF)
 * down to `metadata_only` when a subsequent `get_case` or `note_up` runs.
 */
export function upsertMatterCitation(input: UpsertCitationInput): MatterCitation {
  const canonical = canonicalizeCitation(input.canonicalCitation || input.rawCitation);
  const existing = db
    .prepare('SELECT * FROM matter_citations WHERE matter_id=? AND lower(canonical_citation)=lower(?) LIMIT 1')
    .get(input.matterId, canonical) as any;

  const ts = now();
  const court = input.court ?? extractCourtCode(canonical) ?? existing?.court ?? null;

  if (existing) {
    const curDepth = (existing.verification_depth || 'unverified') as CitationVerificationDepth;
    const nextDepth =
      DEPTH_RANK[input.verificationDepth] >= DEPTH_RANK[curDepth] ? input.verificationDepth : curDepth;
    const curPins: number[] = (() => {
      try { const p = JSON.parse(existing.pinpoint_paragraphs_json ?? '[]'); return Array.isArray(p) ? p.map(Number) : []; } catch { return []; }
    })();
    const mergedPins = [...new Set([...curPins, ...(input.pinpointParagraphs ?? [])])].sort((a, b) => a - b);
    const nextTreatment =
      input.treatmentStatus && input.treatmentStatus !== 'unknown'
        ? input.treatmentStatus
        : String(existing.treatment_status || 'unknown');

    db.prepare(
      `UPDATE matter_citations
       SET run_id=COALESCE(?, run_id),
           step_id=COALESCE(?, step_id),
           source_tool=?,
           canlii_url=COALESCE(?, canlii_url),
           court=COALESCE(?, court),
           decision_date=COALESCE(?, decision_date),
           treatment_status=?,
           verification_depth=?,
           cached_text_path=COALESCE(?, cached_text_path),
           pinpoint_paragraphs_json=?,
           payload_sha256=COALESCE(?, payload_sha256),
           verified_at=?
       WHERE id=?`,
    ).run(
      input.runId ?? null,
      input.stepId ?? null,
      input.sourceTool,
      input.canliiUrl ?? null,
      court,
      input.decisionDate ?? null,
      nextTreatment,
      nextDepth,
      input.cachedTextPath ?? null,
      JSON.stringify(mergedPins),
      input.payloadSha256 ?? null,
      ts,
      existing.id,
    );
    return toMatterCitation(db.prepare('SELECT * FROM matter_citations WHERE id=?').get(existing.id));
  }

  const id = newId('cit');
  db.prepare(
    `INSERT INTO matter_citations(
       id, matter_id, run_id, step_id, raw_citation, canonical_citation, citation_type, source_tool,
       canlii_url, court, decision_date, treatment_status, verification_depth, cached_text_path,
       pinpoint_paragraphs_json, payload_sha256, verified_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    input.matterId,
    input.runId ?? null,
    input.stepId ?? null,
    input.rawCitation.trim().slice(0, 300),
    canonical.slice(0, 300),
    input.citationType ?? 'case',
    input.sourceTool,
    input.canliiUrl ?? null,
    court,
    input.decisionDate ?? null,
    input.treatmentStatus ?? 'unknown',
    input.verificationDepth,
    input.cachedTextPath ?? null,
    JSON.stringify((input.pinpointParagraphs ?? []).sort((a, b) => a - b)),
    input.payloadSha256 ?? null,
    ts,
  );
  return toMatterCitation(db.prepare('SELECT * FROM matter_citations WHERE id=?').get(id));
}

function tryParseJsonPayload(rawOutput: string): any | null {
  const trimmed = rawOutput.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { /* try extracting JSON block */ }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try { return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)); } catch { /* ignore */ }
  }
  return null;
}

function extractExcerptsText(excerpts: Record<string, unknown> | undefined): { text: string; paragraphs: number[] } {
  if (!excerpts || typeof excerpts !== 'object') return { text: '', paragraphs: [] };
  const parts: string[] = [];
  const paragraphs: number[] = [];
  for (const [k, v] of Object.entries(excerpts)) {
    const n = Number(k);
    if (Number.isInteger(n) && n >= 1) paragraphs.push(n);
    if (typeof v === 'string' && v.trim()) {
      parts.push(`[${k}] ${v.trim()}`);
    }
  }
  return { text: parts.join('\n\n'), paragraphs };
}

function inferTreatmentStatus(payload: any): string {
  if (payload && typeof payload === 'object') {
    const neg = Array.isArray(payload.negative_signals) ? payload.negative_signals : [];
    const pos = Array.isArray(payload.positive_signals) ? payload.positive_signals : [];
    if (neg.length > 0 || pos.length > 0) {
      const negText = JSON.stringify(neg).toLowerCase();
      if (/\boverturn(?:ed|s)?\b|\breversed\b|\boverruled\b/.test(negText)) return 'overturned';
      if (/\bdoubted\b|\bnot followed\b|\bdisapproved\b|\bquestioned\b/.test(negText)) return 'caution';
      if (/\bdistinguished\b/.test(negText)) return 'distinguished';
      if (neg.length > 0) return 'caution';
      if (pos.length > 0) return 'followed';
    }
  }
  const raw = JSON.stringify(payload ?? '').toLowerCase();
  if (/\boverturn(?:ed|s)?\b|\breversed\b|\boverruled\b/.test(raw)) return 'overturned';
  if (/\bdoubted\b|\bnot followed\b|\bdisapproved\b|\bquestioned\b/.test(raw)) return 'caution';
  if (/\bdistinguished\b/.test(raw)) return 'distinguished';
  if (/\bfollowed\b|\bapplied\b|\baffirmed\b/.test(raw)) return 'followed';
  return 'unknown';
}

function captureSingleVerifiedCase(
  item: any,
  ctx: { matterId: string; runId?: string | null; stepId?: string | null; toolName: string; payloadSha256: string },
): MatterCitation | null {
  if (!item || typeof item !== 'object') return null;
  const rawCite = String(item.citation ?? item.input ?? item.canonical_citation ?? '').trim();
  if (!rawCite) return null;
  const canonical = canonicalizeCitation(rawCite);
  const court =
    (typeof item.court === 'string' && item.court.trim()) ||
    (typeof item.a2aj?.dataset === 'string' && item.a2aj.dataset.trim()) ||
    extractCourtCode(canonical);

  const status = String(item.status ?? '').toLowerCase();
  const canliiUrl =
    (typeof item.canlii_url === 'string' && item.canlii_url) ||
    (typeof item.link === 'string' && item.link) ||
    (typeof item.canlii?.url === 'string' && item.canlii.url) ||
    (typeof item.a2aj?.url_en === 'string' && item.a2aj.url_en) ||
    (typeof item.a2aj?.url_fr === 'string' && item.a2aj.url_fr) ||
    null;
  const decisionDate =
    (typeof item.decision_date === 'string' && item.decision_date) ||
    (typeof item.canlii?.decisionDate === 'string' && item.canlii.decisionDate) ||
    (typeof item.a2aj?.document_date_en === 'string' && item.a2aj.document_date_en.slice(0, 10)) ||
    (typeof item.a2aj?.document_date_fr === 'string' && item.a2aj.document_date_fr.slice(0, 10)) ||
    null;

  // Gather full text or verified paragraph excerpts if returned
  const excerpts = extractExcerptsText(item.pinpoint_check?.excerpts ?? item.paragraphs);
  const directText =
    typeof item.text === 'string' && item.text.trim()
      ? item.text.trim()
      : typeof item.full_text === 'string' && item.full_text.trim()
        ? item.full_text.trim()
        : typeof item.unofficial_text_en === 'string' && item.unofficial_text_en.trim()
          ? item.unofficial_text_en.trim()
          : typeof item.unofficial_text_fr === 'string' && item.unofficial_text_fr.trim()
            ? item.unofficial_text_fr.trim()
            : '';
  const combinedText = directText || excerpts.text;

  let depth: CitationVerificationDepth = 'unverified';
  let cachedTextPath: string | null = null;
  let treatmentStatus: string | undefined;

  if (
    status === 'not_found' ||
    status === 'unparsed' ||
    status === 'unverifiable' ||
    status === 'name_mismatch' ||
    status === 'citation_mismatch' ||
    status === 'repealed'
  ) {
    depth = 'unverified';
    if (status === 'repealed') treatmentStatus = 'repealed';
  } else if (status === 'pinpoint_problem') {
    depth = 'metadata_only';
    treatmentStatus = 'caution';
  } else if (status === 'verified' || item.found === true || canliiUrl || directText) {
    if (combinedText && !isMetadataOnlyCourt(court)) {
      cachedTextPath = persistAuthorityText(ctx.matterId, canonical, combinedText);
      depth = 'full_text';
    } else if (directText && status === 'verified') {
      cachedTextPath = persistAuthorityText(ctx.matterId, canonical, directText);
      depth = 'full_text';
    } else {
      depth = 'metadata_only';
    }
  }

  const checkedPins: number[] = Array.isArray(item.pinpoint_check?.checked)
    ? item.pinpoint_check.checked.map(Number).filter((n: number) => Number.isInteger(n))
    : excerpts.paragraphs;

  return upsertMatterCitation({
    matterId: ctx.matterId,
    runId: ctx.runId,
    stepId: ctx.stepId,
    rawCitation: rawCite,
    canonicalCitation: canonical,
    citationType: item.citation_type === 'statute' ? 'statute' : 'case',
    sourceTool: ctx.toolName,
    canliiUrl,
    court: court ?? null,
    decisionDate,
    ...(treatmentStatus ? { treatmentStatus } : {}),
    verificationDepth: depth,
    cachedTextPath,
    pinpointParagraphs: checkedPins,
    payloadSha256: ctx.payloadSha256,
  });
}

/**
 * Capture raw CanLII / A2AJ MCP tool output BEFORE `clipOutput()` truncates it to 16 KB.
 * Persists authority text into `$DATA_DIR/matters/<matterId>/evidence/authorities/` and updates `matter_citations`.
 */
export function captureCanliiToolOutput(opts: {
  matterId: string;
  runId?: string | null;
  stepId?: string | null;
  toolName: string;
  args?: unknown;
  rawOutput: string;
}): MatterCitation[] {
  if (!opts.matterId || !opts.rawOutput) return [];
  const data = tryParseJsonPayload(opts.rawOutput);
  if (!data || typeof data !== 'object' || data.error) return [];

  const payloadSha256 = sha256Hex(opts.rawOutput);
  const suffix = bareToolSuffix(opts.toolName);
  const argObj = (opts.args && typeof opts.args === 'object' ? opts.args : {}) as Record<string, unknown>;
  const captured: MatterCitation[] = [];

  if (suffix === 'read_case') {
    const meta = data.meta ?? {};
    const rawCite = String(
      meta.citation_en ?? meta.citation_fr ?? meta.citation2_en ?? meta.citation2_fr ?? argObj.citation ?? '',
    ).trim();
    if (rawCite) {
      const canonical = canonicalizeCitation(rawCite);
      const excerpts = extractExcerptsText(data.paragraphs);
      const text = typeof data.text === 'string' && data.text.trim() ? data.text.trim() : excerpts.text;
      const court = (typeof meta.dataset === 'string' && meta.dataset) || extractCourtCode(canonical);
      const cachedTextPath = text ? persistAuthorityText(opts.matterId, canonical, text) : null;
      captured.push(
        upsertMatterCitation({
          matterId: opts.matterId,
          runId: opts.runId,
          stepId: opts.stepId,
          rawCitation: rawCite,
          canonicalCitation: canonical,
          citationType: 'case',
          sourceTool: opts.toolName,
          canliiUrl:
            typeof meta.url_en === 'string' ? meta.url_en : typeof meta.url_fr === 'string' ? meta.url_fr : null,
          court: court ?? null,
          decisionDate:
            typeof meta.document_date_en === 'string'
              ? meta.document_date_en.slice(0, 10)
              : typeof meta.document_date_fr === 'string'
                ? meta.document_date_fr.slice(0, 10)
                : null,
          verificationDepth: cachedTextPath ? 'full_text' : 'metadata_only',
          cachedTextPath,
          pinpointParagraphs: excerpts.paragraphs,
          payloadSha256,
        }),
      );
    }
    return captured;
  }

  if (suffix === 'get_case') {
    const rawCite = String(
      data.canlii?.citation ?? data.a2aj?.citation_en ?? data.citation ?? argObj.citation ?? '',
    ).trim();
    if (rawCite && (data.found !== false)) {
      const rec = captureSingleVerifiedCase(
        { ...data, citation: rawCite, status: data.found === false ? 'not_found' : 'verified' },
        { matterId: opts.matterId, runId: opts.runId, stepId: opts.stepId, toolName: opts.toolName, payloadSha256 },
      );
      if (rec) captured.push(rec);
    }
    return captured;
  }

  if (suffix === 'verify_citation') {
    const rec = captureSingleVerifiedCase(data, {
      matterId: opts.matterId,
      runId: opts.runId,
      stepId: opts.stepId,
      toolName: opts.toolName,
      payloadSha256,
    });
    if (rec) captured.push(rec);
    return captured;
  }

  if (suffix === 'verify_authorities' || suffix === 'build_schedules') {
    const caseLists = [data.cases, data.authorities, data.results].filter(Array.isArray) as any[][];
    for (const list of caseLists) {
      for (const item of list) {
        const rec = captureSingleVerifiedCase(item, {
          matterId: opts.matterId,
          runId: opts.runId,
          stepId: opts.stepId,
          toolName: opts.toolName,
          payloadSha256,
        });
        if (rec) captured.push(rec);
      }
    }
    if (Array.isArray(data.legislation)) {
      for (const item of data.legislation) {
        const rec = captureSingleVerifiedCase(
          { ...item, citation_type: 'statute' },
          {
            matterId: opts.matterId,
            runId: opts.runId,
            stepId: opts.stepId,
            toolName: opts.toolName,
            payloadSha256,
          },
        );
        if (rec) captured.push(rec);
      }
    }
    return captured;
  }

  if (suffix === 'case_treatment' || suffix === 'note_up') {
    const rawCite = String(data.case?.citation ?? data.citation ?? data.target ?? argObj.citation ?? '').trim();
    if (rawCite) {
      const canonical = canonicalizeCitation(rawCite);
      const treatmentStatus = suffix === 'case_treatment' ? inferTreatmentStatus(data) : undefined;
      captured.push(
        upsertMatterCitation({
          matterId: opts.matterId,
          runId: opts.runId,
          stepId: opts.stepId,
          rawCitation: rawCite,
          canonicalCitation: canonical,
          citationType: 'case',
          sourceTool: opts.toolName,
          canliiUrl:
            typeof data.case?.url === 'string'
              ? data.case.url
              : typeof data.canlii_url === 'string'
                ? data.canlii_url
                : null,
          ...(treatmentStatus ? { treatmentStatus } : {}),
          verificationDepth: 'metadata_only',
          payloadSha256,
        }),
      );
    }
    return captured;
  }

  if (suffix === 'get_legislation') {
    const rawCite = String(data.citation ?? data.normalized ?? argObj.citation ?? '').trim();
    const legStatus = String(data.status ?? '').toLowerCase();
    if (rawCite && legStatus !== 'unparsed' && legStatus !== 'not_found' && legStatus !== 'unverifiable') {
      const canonical = canonicalizeCitation(rawCite);
      const textParts: string[] = [];
      if (typeof data.text_start === 'string' && data.text_start.trim()) textParts.push(data.text_start.trim());
      if (typeof data.text === 'string' && data.text.trim()) textParts.push(data.text.trim());
      if (Array.isArray(data.sections)) {
        for (const s of data.sections) {
          const secNum = String(s?.section ?? s?.id ?? '').trim();
          const secText = typeof s?.text === 'string' ? s.text.trim() : '';
          if (secText) textParts.push(secNum ? `[s. ${secNum}] ${secText}` : secText);
        }
      } else if (data.sections && typeof data.sections === 'object') {
        for (const [sec, val] of Object.entries(data.sections)) {
          const secText = typeof val === 'string' ? val : (val as any)?.text;
          if (typeof secText === 'string' && secText.trim()) textParts.push(`[s. ${sec}] ${secText.trim()}`);
        }
      }
      const isRepealed = legStatus === 'repealed';
      const isSectionProblem = legStatus === 'section_problem';
      const joined = textParts.join('\n\n');
      const cachedTextPath = !isRepealed && !isSectionProblem && joined ? persistAuthorityText(opts.matterId, canonical, joined) : null;
      captured.push(
        upsertMatterCitation({
          matterId: opts.matterId,
          runId: opts.runId,
          stepId: opts.stepId,
          rawCitation: rawCite,
          canonicalCitation: canonical,
          citationType: 'statute',
          sourceTool: opts.toolName,
          canliiUrl: typeof data.canlii_url === 'string' ? data.canlii_url : (typeof data.url === 'string' ? data.url : null),
          court: null,
          treatmentStatus: isRepealed ? 'repealed' : isSectionProblem ? 'caution' : 'followed',
          verificationDepth: isRepealed ? 'unverified' : cachedTextPath ? 'full_text' : 'metadata_only',
          cachedTextPath,
          payloadSha256,
        }),
      );
    }
    return captured;
  }

  if (suffix === 'search_case_law') {
    const items = Array.isArray(data.results) ? data.results : Array.isArray(data.cases) ? data.cases : [];
    for (const item of items.slice(0, 12)) {
      if (!item || typeof item !== 'object') continue;
      const rawCite = String(
        item.citation ?? item.citation_en ?? item.citation_fr ?? item.neutral ?? '',
      ).trim();
      if (!rawCite) continue;
      const canonical = canonicalizeCitation(rawCite);
      const court =
        (typeof item.court === 'string' && item.court.trim()) ||
        (typeof item.dataset === 'string' && item.dataset.trim()) ||
        extractCourtCode(canonical);
      const url =
        (typeof item.url === 'string' && item.url) ||
        (typeof item.url_en === 'string' && item.url_en) ||
        (typeof item.canlii_url === 'string' && item.canlii_url) ||
        null;
      const decisionDate =
        (typeof item.date === 'string' && item.date.slice(0, 10)) ||
        (typeof item.decision_date === 'string' && item.decision_date.slice(0, 10)) ||
        (typeof item.document_date_en === 'string' && item.document_date_en.slice(0, 10)) ||
        null;
      captured.push(
        upsertMatterCitation({
          matterId: opts.matterId,
          runId: opts.runId,
          stepId: opts.stepId,
          rawCitation: item.title ? `${String(item.title).trim()}, ${rawCite}` : rawCite,
          canonicalCitation: canonical,
          citationType: 'case',
          sourceTool: opts.toolName,
          canliiUrl: url,
          court: court ?? null,
          decisionDate,
          // Search hits are ALWAYS metadata_only until read_case/verify_citation or PDF upload confirms full text
          verificationDepth: 'metadata_only',
          payloadSha256,
        }),
      );
    }
    return captured;
  }

  return captured;
}

/**
 * Upgrade a citation (e.g. an ONSC / ONSCDC / ONCJ decision absent from A2AJ) to `full_text`
 * after the user uploads the official CanLII PDF and its extracted text is persisted into `evidence/authorities/`.
 */
export function registerUploadedAuthorityPdfText(opts: {
  matterId: string;
  canonicalCitation: string;
  rawCitation?: string;
  canliiUrl?: string | null;
  court?: string | null;
  decisionDate?: string | null;
  fullText: string;
}): MatterCitation {
  if (!opts.fullText.trim()) throw new Error('Extracted authority PDF text cannot be empty.');
  const canonical = canonicalizeCitation(opts.canonicalCitation);
  const cachedTextPath = persistAuthorityText(opts.matterId, canonical, opts.fullText, false);
  return upsertMatterCitation({
    matterId: opts.matterId,
    rawCitation: opts.rawCitation || canonical,
    canonicalCitation: canonical,
    citationType: 'case',
    sourceTool: 'uploaded_official_pdf',
    canliiUrl: opts.canliiUrl ?? canliiSearchUrl(canonical),
    court: opts.court ?? extractCourtCode(canonical),
    decisionDate: opts.decisionDate ?? null,
    verificationDepth: 'full_text',
    cachedTextPath,
    payloadSha256: sha256Hex(opts.fullText),
  });
}

// ---------- Deterministic Draft Citation & Verbatim-Quote Gate (ON R. 4.06.1 / O. Reg. 275/26) ----------

export interface QuoteAuditIssue {
  quotePreview: string;
  citedAuthority: string | null;
  code: 'unverified_authority' | 'metadata_only_no_pdf' | 'quote_mismatch';
  reason: string;
  canliiUrl?: string | null;
}

export interface MetadataOnlyNotice {
  canonical: string;
  court: string | null;
  canliiUrl: string | null;
  message: string;
}

export interface DraftCitationQuoteAudit {
  verdict: 'pass' | 'warn' | 'block';
  citations: CitationAuditBadge[];
  unverifiedCitations: string[];
  metadataOnlyCitations: MetadataOnlyNotice[];
  overturnedCitations: string[];
  verifiedQuotes: { quotePreview: string; matchedSource: string }[];
  quoteMismatches: QuoteAuditIssue[];
  blockingReasons: string[];
  summary: string;
}

function loadCachedAuthorityText(matterId: string, relPath: string | null): string | null {
  if (!relPath) return null;
  try {
    const abs = resolveMatterFilePath(matterId, relPath);
    if (!fsSync.existsSync(abs)) return null;
    return fsSync.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

function loadMatterEvidenceOcrTexts(matterId: string): { label: string; text: string }[] {
  const out: { label: string; text: string }[] = [];
  try {
    const rows = db
      .prepare('SELECT exhibit_label, rel_path, ocr_text_path FROM matter_evidence WHERE matter_id=?')
      .all(matterId) as { exhibit_label: string; rel_path: string; ocr_text_path: string | null }[];
    for (const r of rows) {
      const target = r.ocr_text_path || (r.rel_path.endsWith('.txt') || r.rel_path.endsWith('.md') ? r.rel_path : null);
      if (!target) continue;
      const txt = loadCachedAuthorityText(matterId, target);
      if (txt) out.push({ label: r.exhibit_label || path.basename(r.rel_path), text: txt });
    }
  } catch { /* ignore */ }
  return out;
}

/**
 * Deterministic pre-filing citation and verbatim quotation audit for a legal draft.
 *
 * Hard-blocks (`verdict: 'block'`) on:
 * 1. Any unverified case citation not present in `matter_citations` (or marked `unverified`).
 * 2. Any cited case marked `overturned`.
 * 3. Any verbatim quotation attributed to a `metadata_only` court (`ONSC`/`ONSCDC`/`ONCJ` etc.)
 *    that does NOT have an uploaded official PDF (`verification_depth !== 'full_text'`).
 * 4. Any verbatim quotation that does not match normalized source text in verified `evidence/authorities/`
 *    or matter OCR evidence (`O. Reg. 275/26`).
 */
export function auditDraftCitationsAndQuotes(opts: {
  matterId: string;
  draftText: string;
  allowCuratedAuthorities?: boolean;
}): DraftCitationQuoteAudit {
  const allowCurated = opts.allowCuratedAuthorities ?? true;
  const extracted = extractCitations(opts.draftText, { includeProvisions: false });
  const storedList = listMatterCitations(opts.matterId);
  const byCanonical = new Map<string, MatterCitation>(
    storedList.map((c) => [c.canonicalCitation.toLowerCase(), c]),
  );

  const badges: CitationAuditBadge[] = [];
  const unverifiedCitations: string[] = [];
  const metadataOnlyCitations: MetadataOnlyNotice[] = [];
  const overturnedCitations: string[] = [];
  const blockingReasons: string[] = [];

  for (const item of extracted) {
    const key = item.canonical.toLowerCase();
    const rec = byCanonical.get(key);

    if (item.kind !== 'case' && allowCurated && findCuratedAuthority(item.canonical)) {
      const curated = findCuratedAuthority(item.canonical)!;
      badges.push({
        raw: item.cite,
        canonical: item.canonical,
        status: 'verified_full_text',
        canliiUrl: curated.url,
        court: null,
        treatmentStatus: 'curated_rule',
        note: curated.title,
      });
      continue;
    }

    if (!rec || rec.verificationDepth === 'unverified') {
      unverifiedCitations.push(item.canonical);
      badges.push({
        raw: item.cite,
        canonical: item.canonical,
        status: 'unverified',
        canliiUrl: item.discoveryLink,
        court: item.court,
        note: 'Unverified citation — must be verified via CanLII/A2AJ before filing (ON R. 4.06.1).',
      });
      blockingReasons.push(`Unverified citation: "${item.canonical}" has not been verified in this matter's Citation Store.`);
      continue;
    }

    if (rec.treatmentStatus === 'overturned') {
      overturnedCitations.push(rec.canonicalCitation);
      badges.push({
        raw: item.cite,
        canonical: rec.canonicalCitation,
        status: 'overturned',
        canliiUrl: rec.canliiUrl,
        court: rec.court,
        treatmentStatus: rec.treatmentStatus,
        note: 'Authority appears overturned/reversed — confirm good law before citing.',
      });
      blockingReasons.push(`Overturned authority cited: "${rec.canonicalCitation}".`);
      continue;
    }

    if (rec.verificationDepth === 'metadata_only') {
      const msg = isMetadataOnlyCourt(rec.court)
        ? `METADATA_ONLY (${rec.court}) — upload official CanLII PDF into evidence/authorities/ or manually verify quotes & pinpoints.`
        : 'METADATA_ONLY — read full decision text via CanLII/A2AJ or upload official PDF before quoting verbatim.';
      metadataOnlyCitations.push({
        canonical: rec.canonicalCitation,
        court: rec.court,
        canliiUrl: rec.canliiUrl ?? canliiSearchUrl(rec.canonicalCitation),
        message: msg,
      });
      badges.push({
        raw: item.cite,
        canonical: rec.canonicalCitation,
        status: 'metadata_only',
        canliiUrl: rec.canliiUrl ?? canliiSearchUrl(rec.canonicalCitation),
        court: rec.court,
        treatmentStatus: rec.treatmentStatus,
        note: msg,
      });
      continue;
    }

    const badgeStatus: CitationAuditBadge['status'] =
      rec.treatmentStatus === 'caution' || rec.treatmentStatus === 'distinguished'
        ? 'caution'
        : 'verified_full_text';
    badges.push({
      raw: item.cite,
      canonical: rec.canonicalCitation,
      status: badgeStatus,
      canliiUrl: rec.canliiUrl,
      court: rec.court,
      treatmentStatus: rec.treatmentStatus,
    });
  }

  // Load cached full texts for verified authorities & matter evidence OCR
  const authorityTextByCanonical = new Map<string, string>();
  for (const c of storedList) {
    if (c.verificationDepth === 'full_text' && c.cachedTextPath) {
      const txt = loadCachedAuthorityText(opts.matterId, c.cachedTextPath);
      if (txt) authorityTextByCanonical.set(c.canonicalCitation.toLowerCase(), txt);
    }
  }
  const evidenceTexts = loadMatterEvidenceOcrTexts(opts.matterId);

  const quotes = extractQuotedPassages(opts.draftText);
  const verifiedQuotes: { quotePreview: string; matchedSource: string }[] = [];
  const quoteMismatches: QuoteAuditIssue[] = [];

  for (const q of quotes) {
    const preview = q.quote.slice(0, 120) + (q.quote.length > 120 ? '…' : '');
    let matchedSource: string | null = null;

    // 1. Check nearby cited authorities first
    let blockedByMetadataOnly: MatterCitation | null = null;
    let unverifiedNearby: string | null = null;

    for (const near of q.nearbyCitations) {
      const key = near.toLowerCase();
      const rec = byCanonical.get(key);
      if (!rec || rec.verificationDepth === 'unverified') {
        if (!findCuratedAuthority(near)) unverifiedNearby = near;
        continue;
      }
      if (rec.verificationDepth === 'metadata_only') {
        blockedByMetadataOnly = rec;
        continue;
      }
      const txt = authorityTextByCanonical.get(key);
      if (txt && quoteMatchesSource(q.quote, txt)) {
        matchedSource = rec.canonicalCitation;
        break;
      }
    }

    // 2. Fallback: check all full-text cached authorities in this matter
    if (!matchedSource) {
      for (const [canonKey, txt] of authorityTextByCanonical) {
        if (quoteMatchesSource(q.quote, txt)) {
          matchedSource = byCanonical.get(canonKey)?.canonicalCitation ?? canonKey;
          break;
        }
      }
    }

    // 3. Fallback: check matter OCR evidence (e.g. quoting from a contract/affidavit exhibit)
    if (!matchedSource) {
      for (const ev of evidenceTexts) {
        if (quoteMatchesSource(q.quote, ev.text)) {
          matchedSource = `Exhibit: ${ev.label}`;
          break;
        }
      }
    }

    if (matchedSource) {
      verifiedQuotes.push({ quotePreview: preview, matchedSource });
    } else if (blockedByMetadataOnly) {
      const reason =
        `Verbatim quotation attributed to "${blockedByMetadataOnly.canonicalCitation}" cannot be verified because only ` +
        `METADATA_ONLY exists (${blockedByMetadataOnly.court || 'court'} lacks A2AJ full text). Upload the official CanLII PDF ` +
        `to evidence/authorities/ or remove/manually verify the verbatim quote (ON R. 4.06.1 / O. Reg. 275/26).`;
      quoteMismatches.push({
        quotePreview: preview,
        citedAuthority: blockedByMetadataOnly.canonicalCitation,
        code: 'metadata_only_no_pdf',
        reason,
        canliiUrl: blockedByMetadataOnly.canliiUrl ?? canliiSearchUrl(blockedByMetadataOnly.canonicalCitation),
      });
      blockingReasons.push(reason);
    } else if (unverifiedNearby) {
      const reason = `Verbatim quotation cites unverified authority "${unverifiedNearby}". Verify the authority and cache full text first.`;
      quoteMismatches.push({
        quotePreview: preview,
        citedAuthority: unverifiedNearby,
        code: 'unverified_authority',
        reason,
        canliiUrl: canliiSearchUrl(unverifiedNearby),
      });
      blockingReasons.push(reason);
    } else {
      const cited = q.nearbyCitations[0] ?? null;
      const reason = cited
        ? `Verbatim quotation does not match the cached full text of "${cited}" or any verified source in this matter (O. Reg. 275/26).`
        : 'Verbatim quotation could not be matched against any verified authority full text or exhibit OCR in this matter (O. Reg. 275/26).';
      quoteMismatches.push({
        quotePreview: preview,
        citedAuthority: cited,
        code: 'quote_mismatch',
        reason,
      });
      blockingReasons.push(reason);
    }
  }

  const verdict: DraftCitationQuoteAudit['verdict'] =
    blockingReasons.length > 0
      ? 'block'
      : metadataOnlyCitations.length > 0 || badges.some((b) => b.status === 'caution')
        ? 'warn'
        : 'pass';

  const summary =
    verdict === 'block'
      ? `BLOCKED (${blockingReasons.length} issue(s)): ${unverifiedCitations.length} unverified citation(s), ${quoteMismatches.length} unverified/mismatched quote(s), ${overturnedCitations.length} overturned authority(ies).`
      : verdict === 'warn'
        ? `WARN: All citations exist, ${verifiedQuotes.length} verbatim quote(s) verified, ${metadataOnlyCitations.length} metadata-only authority(ies) require manual PDF review.`
        : `PASS: ${badges.length} citation(s) verified, ${verifiedQuotes.length} verbatim quote(s) matched exact source text.`;

  return {
    verdict,
    citations: badges,
    unverifiedCitations,
    metadataOnlyCitations,
    overturnedCitations,
    verifiedQuotes,
    quoteMismatches,
    blockingReasons,
    summary,
  };
}

// ---------- Assistant Message `citationAudit` Scanner ----------

/**
 * Scan a finished assistant message for legal citations and cross-reference against
 * `matter_citations` (strictly scoped to `matterId`), returning UI citation badges.
 */
export function scanAssistantMessageCitations(text: string, matterId?: string | null): CitationAuditBadge[] {
  if (!text || !text.trim()) return [];
  const extracted = extractCitations(text, { includeProvisions: false });
  if (!extracted.length) return [];

  const byCanonical = new Map<string, MatterCitation>();
  if (matterId) {
    for (const c of listMatterCitations(matterId)) {
      byCanonical.set(c.canonicalCitation.toLowerCase(), c);
    }
  }

  return extracted.map((item): CitationAuditBadge => {
    const rec = byCanonical.get(item.canonical.toLowerCase());
    if (rec && rec.verificationDepth !== 'unverified') {
      if (rec.treatmentStatus === 'overturned') {
        return {
          raw: item.cite,
          canonical: rec.canonicalCitation,
          status: 'overturned',
          canliiUrl: rec.canliiUrl ?? item.discoveryLink,
          court: rec.court,
          treatmentStatus: rec.treatmentStatus,
          note: 'Overturned/reversed — do not rely without review.',
        };
      }
      if (rec.verificationDepth === 'metadata_only') {
        return {
          raw: item.cite,
          canonical: rec.canonicalCitation,
          status: 'metadata_only',
          canliiUrl: rec.canliiUrl ?? item.discoveryLink,
          court: rec.court,
          treatmentStatus: rec.treatmentStatus,
          note: 'METADATA_ONLY — upload official CanLII PDF or verify quotes & pinpoints manually.',
        };
      }
      return {
        raw: item.cite,
        canonical: rec.canonicalCitation,
        status: rec.treatmentStatus === 'caution' || rec.treatmentStatus === 'distinguished' ? 'caution' : 'verified_full_text',
        canliiUrl: rec.canliiUrl ?? item.discoveryLink,
        court: rec.court,
        treatmentStatus: rec.treatmentStatus,
      };
    }

    if (item.kind !== 'case') {
      const curated = findCuratedAuthority(item.canonical);
      if (curated) {
        return {
          raw: item.cite,
          canonical: item.canonical,
          status: 'verified_full_text',
          canliiUrl: curated.url,
          court: null,
          treatmentStatus: 'curated_rule',
          note: curated.title,
        };
      }
    }

    return {
      raw: item.cite,
      canonical: item.canonical,
      status: 'unverified',
      canliiUrl: item.discoveryLink,
      court: item.court,
      note: 'Unverified — run CanLII verification before relying or filing.',
    };
  });
}
