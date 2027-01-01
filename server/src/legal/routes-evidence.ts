import fsSync from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { env } from '../env.js';
import type { AuthVars } from '../lib/auth.js';
import {
  decodeHeaderValue,
  PayloadTooLargeError,
  readBoundedPrefixSync,
  readBoundedStreamBytes,
} from '../lib/stream-upload.js';
import { getBotRow } from '../store.js';
import type { EvidenceSourceOrigin, MatterEvidence } from '../types.js';
import { registerUploadedAuthorityPdfText } from './citation-gate.js';
import { isEmlMimeOrExt, processStoredEmlExhibit, type IngestEmlResult } from './eml-ingest.js';
import {
  isAudioVideoMediaFile,
} from './media-transcribe.js';
import {
  isOutlookMsgFile,
  processStoredChatExhibit,
  processStoredMsgExhibit,
  type IngestChatResult,
  type IngestMsgResult,
} from './msg-chat-ingest.js';
import {
  loadEvidenceQuarantineReport,
  screenHostileEvidence,
  type EvidenceQuarantineReport,
} from './hostile-defense.js';
import {
  getMatter,
  getMatterEvidence,
  isRestrictedDiscoveryOrigin,
  listMatterEvidence,
  matterRootDir,
  resolveMatterFilePath,
  storeOriginalEvidence,
  storeOriginalEvidenceFromStream,
} from './matters.js';
import { checkMatterAccess } from './matter-rbac.js';
import {
  getExhibitOcrStatus,
  runExhibitOcrPipeline,
  type OcrPipelineResult,
} from './ocr-pipeline.js';
import { assertSafePdfPath, getPdfInfo, renderPdfPagePng } from './pdf-preview.js';
import {
  buildCourtPortalPackageZip,
  PortalPackageGateError,
  previewCourtPortalPackage,
} from './portal-zip.js';
import { redactMatterExhibitPdf, type RedactCategory } from './redactor.js';

export const evidenceRoutes = new Hono<AuthVars>();

const MAX_JSON_EVIDENCE_BYTES = 25 * 1024 * 1024;
const LARGE_PDF_OCR_DEFER_BYTES = 25 * 1024 * 1024;

const SOURCE_ORIGINS = new Set<EvidenceSourceOrigin>([
  'client_provided',
  'opposing_discovery_r30_1',
  'crown_disclosure',
  'public_record',
]);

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
  return mimeType.toLowerCase().startsWith('text/') || /\.(txt|md|csv|json|xml)$/i.test(filename);
}

export function mapPdfErrorStatus(err: unknown): 400 | 403 | 404 {
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  if (msg.includes('not found') || msg.includes('does not exist')) return 404;
  if (msg.includes('escape') || msg.includes('symlink') || msg.includes('containment')) return 403;
  return 400;
}

export function enrichEvidenceForApi(matterId: string, ev: MatterEvidence) {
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

// ---------- Evidence List, Streaming Upload, .eml Ingest, OCR, Screening & PDF Preview ----------

evidenceRoutes.get('/matters/:id/evidence', (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const evidence = listMatterEvidence(user.id, matter.id).map((e) => enrichEvidenceForApi(matter.id, e));
  return c.json({ evidence });
});

evidenceRoutes.post('/matters/:id/evidence', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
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
    const isEml = isEmlMimeOrExt(mimeType, filename);
    const isMsg = isOutlookMsgFile(mimeType, filename, bytes);
    const isPdf = isPdfMimeOrExt(mimeType, filename);
    const isImage = isImageMimeOrExt(mimeType, filename);

    let extractedText: string | null = isTextLike && bytes ? bytes.toString('utf8') : null;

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

    let emlIngest: IngestEmlResult | null = null;
    if (isEml) {
      try {
        emlIngest = await processStoredEmlExhibit({
          userId: user.id,
          matterId: matter.id,
          emailEvidence: saved,
          rawBytes: bytes ?? undefined,
        });
        if (emlIngest.bodyPreview) {
          extractedText = readEvidenceTextSafe(matter.id, emlIngest.emailEvidence) || emlIngest.bodyPreview;
        }
      } catch {
        emlIngest = null;
      }
    }

    let msgIngest: IngestMsgResult | null = null;
    if (isMsg) {
      try {
        msgIngest = await processStoredMsgExhibit({
          userId: user.id,
          matterId: matter.id,
          evidence: saved,
          rawBytes: bytes ?? undefined,
        });
        if (msgIngest.bodyPreview) {
          extractedText = readEvidenceTextSafe(matter.id, msgIngest.evidence) || msgIngest.bodyPreview;
        }
      } catch {
        msgIngest = null;
      }
    }

    let chatIngest: IngestChatResult | null = null;
    if (!isEml && !isMsg && isTextLike && saved.byteSize <= 25 * 1024 * 1024) {
      const chatRaw =
        extractedText ??
        readBoundedPrefixSync(resolveMatterFilePath(matter.id, saved.relPath), 25 * 1024 * 1024);
      try {
        chatIngest = await processStoredChatExhibit({
          userId: user.id,
          matterId: matter.id,
          evidence: saved,
          rawText: chatRaw,
        });
        if (chatIngest) {
          extractedText = readEvidenceTextSafe(matter.id, chatIngest.evidence) || chatRaw;
        }
      } catch {
        chatIngest = null;
      }
    }

    let ocr: OcrPipelineResult | null = null;
    if (!isEml && !isMsg && !chatIngest && (isPdf || isImage || (isTextLike && !extractedText && saved.byteSize <= 25 * 1024 * 1024))) {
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
        ...(emlIngest
          ? {
              emlIngest: {
                headers: emlIngest.headers,
                extractedAttachments: emlIngest.extractedAttachments.map((e) =>
                  enrichEvidenceForApi(matter.id, e),
                ),
                skippedAttachments: emlIngest.skippedAttachments,
                ocrTextRelPath: emlIngest.ocrTextRelPath,
              },
            }
          : {}),
        ...(msgIngest
          ? {
              msgIngest: {
                headers: msgIngest.headers,
                extractedAttachments: msgIngest.extractedAttachments.map((e) =>
                  enrichEvidenceForApi(matter.id, e),
                ),
                skippedAttachments: msgIngest.skippedAttachments,
                ocrTextRelPath: msgIngest.ocrTextRelPath,
              },
            }
          : {}),
        ...(chatIngest
          ? {
              chatIngest: {
                platform: chatIngest.platform,
                messageCount: chatIngest.messageCount,
                participants: chatIngest.participants,
                firstDateIso: chatIngest.firstDateIso,
                lastDateIso: chatIngest.lastDateIso,
                ocrTextRelPath: chatIngest.ocrTextRelPath,
              },
            }
          : {}),
        ...(isAudioVideoMediaFile(mimeType, path.basename(latestSaved.relPath))
          ? { mediaEligibleForTranscription: true }
          : {}),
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

evidenceRoutes.post('/matters/:id/evidence/:evidenceId/ocr', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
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
    return c.json({ ok: true, ...ocr, ocr, evidence: enrichEvidenceForApi(matter.id, latestEv) });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

evidenceRoutes.post('/matters/:id/evidence/:evidenceId/screen', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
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
    return c.json({ ok: true, report, quarantine: report, ...report });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

evidenceRoutes.get('/matters/:id/evidence/:evidenceId/pdf-info', async (c) => {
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

evidenceRoutes.get('/matters/:id/evidence/:evidenceId/page/:page', async (c) => {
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

// ---------- Destructive PDF Exhibit Redactor & 1-Click Court Portal Package ZIP ----------

evidenceRoutes.post('/matters/:id/evidence/:evidenceId/redact', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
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

evidenceRoutes.get('/matters/:id/portal-package/preview', (c) => {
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

evidenceRoutes.post('/matters/:id/portal-package.zip', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'attest_export');
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  const rawBody = await c.req.json().catch(() => ({}));
  const body = portalPackageSchema.parse(rawBody);
  try {
    const res = await buildCourtPortalPackageZip(user.id, c.req.param('id'), {
      filingCheckIds: body.filingCheckIds,
    });
    const nodeStream = fsSync.createReadStream(res.zipAbsPath);
    const cleanupZip = () => {
      try {
        if (fsSync.existsSync(res.zipAbsPath)) fsSync.unlinkSync(res.zipAbsPath);
      } catch { /* ignore */ }
    };
    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        nodeStream.on('data', (chunk: string | Buffer) => {
          controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk) : new Uint8Array(chunk));
        });
        nodeStream.on('end', () => {
          controller.close();
          cleanupZip();
        });
        nodeStream.on('error', (err) => {
          controller.error(err);
          cleanupZip();
        });
      },
      cancel() {
        nodeStream.destroy();
        cleanupZip();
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
