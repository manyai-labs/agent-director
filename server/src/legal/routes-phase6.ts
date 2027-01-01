import { Hono } from 'hono';
import { z } from 'zod';
import type { AuthVars } from '../lib/auth.js';
import {
  CANLAW_PRESET_SLUG,
  getMcpServerRow,
  GRAPHITI_PRESET_SLUG,
  toMcpServerSummary,
} from '../mcp/client.js';
import {
  calculateChildSupportGuidelines,
  calculateCourtInterest,
  calculateOntarioEqualization,
  calculateSpousalSupportSsag,
} from './calculators.js';
import { validateOntarioLtbNotice } from './ltb-notice-checker.js';
import {
  listUpcomingDeadlinesForUser,
  sweepCourtDeadlineAlerts,
} from './deadline-alerts.js';
import { checkMatterAccess } from './matter-rbac.js';
import { getMatter, getMatterEvidence } from './matters.js';
import {
  detectLocalWhisper,
  transcribeOrAttachMediaExhibit,
} from './media-transcribe.js';
import {
  computeRedlineDiff,
  exportRedlineDocx,
  exportRedlinePdf,
} from './redline-diff.js';

export const phase6Routes = new Hono<AuthVars>();

// ---------- 1. Live Legal MCP Health Strip (CanLaw & Graphiti Legal Graph) ----------

phase6Routes.get('/mcp-health', async (c) => {
  const user = c.get('user');
  const canlawRow = getMcpServerRow(user.id, CANLAW_PRESET_SLUG);
  const graphitiRow = getMcpServerRow(user.id, GRAPHITI_PRESET_SLUG);

  const canlawSummary = canlawRow ? toMcpServerSummary(canlawRow) : null;
  const graphitiSummary = graphitiRow ? toMcpServerSummary(graphitiRow) : null;

  let graphitiLatencyMs: number | null = null;
  let graphitiReachable = false;
  if (graphitiRow?.url && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(String(graphitiRow.url))) {
    const t0 = Date.now();
    try {
      const resp = await fetch(String(graphitiRow.url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'bothq-health', version: '1.0' } },
        }),
        signal: AbortSignal.timeout(1500),
      });
      graphitiReachable = resp.ok;
      graphitiLatencyMs = Date.now() - t0;
      await resp.body?.cancel().catch(() => {});
    } catch {
      graphitiReachable = false;
      graphitiLatencyMs = Date.now() - t0;
    }
  }

  const whisper = await detectLocalWhisper();

  return c.json({
    ok: true,
    checkedAt: Date.now(),
    canlaw: {
      installed: Boolean(canlawSummary),
      active: canlawSummary?.status === 'active',
      status: canlawSummary?.status ?? 'not_installed',
      toolCount: canlawSummary?.toolCount ?? 0,
      lastError: canlawSummary?.lastError ?? null,
    },
    graphiti: {
      installed: Boolean(graphitiSummary),
      active: graphitiSummary?.status === 'active' && (graphitiReachable || !graphitiRow?.url),
      reachable: graphitiReachable,
      latencyMs: graphitiLatencyMs,
      status: graphitiSummary?.status ?? 'not_installed',
      toolCount: graphitiSummary?.toolCount ?? 0,
      lastError: graphitiSummary?.lastError ?? null,
    },
    whisper,
  });
});

// ---------- 2. Automated Court-Deadline & Limitation-Period Alerts ----------

phase6Routes.get('/deadlines/upcoming', (c) => {
  const user = c.get('user');
  const rawHorizon = Number(c.req.query('horizonDays') ?? 30);
  const horizonDays = Number.isFinite(rawHorizon) ? rawHorizon : 30;
  const alerts = listUpcomingDeadlinesForUser(user.id, { horizonDays });
  const criticalCount = alerts.filter((a) => a.urgency === 'critical').length;
  const highCount = alerts.filter((a) => a.urgency === 'high').length;
  return c.json({ ok: true, alerts, criticalCount, highCount });
});

phase6Routes.post('/deadlines/check-alerts', async (c) => {
  const user = c.get('user');
  const res = await sweepCourtDeadlineAlerts({ userId: user.id });
  return c.json({ ok: true, ...res });
});

// ---------- 3. Offline Audio / Video Evidence Transcription ----------

const transcribeSchema = z.object({
  language: z.string().trim().max(16).optional(),
  model: z.string().trim().max(32).optional(),
  manualTranscript: z.string().max(2_000_000).optional(),
});

phase6Routes.post('/matters/:id/evidence/:evidenceId/transcribe', async (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  const access = checkMatterAccess(user.id, matterId, 'write_evidence');
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  const matter = getMatter(user.id, matterId);
  if (!matter) return c.json({ ok: false, error: 'Matter not found.' }, 404);
  const ev = getMatterEvidence(matter.id, c.req.param('evidenceId'));
  if (!ev) return c.json({ ok: false, error: 'Evidence not found.' }, 404);

  const body = transcribeSchema.parse(await c.req.json().catch(() => ({})));
  try {
    const res = await transcribeOrAttachMediaExhibit({
      userId: user.id,
      matterId: matter.id,
      evidence: ev,
      language: body.language,
      model: body.model,
      manualTranscript: body.manualTranscript,
    });
    return c.json(res, res.ok ? 201 : 422);
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

// ---------- 4. Draft Redline Diff Engine (JSON / DOCX / WinAnsi PDF) ----------

const redlineSchema = z.object({
  title: z.string().trim().max(160).optional(),
  originalLabel: z.string().trim().max(80).optional(),
  revisedLabel: z.string().trim().max(80).optional(),
  originalText: z.string().max(500_000),
  revisedText: z.string().max(500_000),
});

phase6Routes.post('/matters/:id/redline', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'read');
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  const body = redlineSchema.parse(await c.req.json().catch(() => ({})));
  const diff = computeRedlineDiff(body);
  return c.json({ ok: true, diff });
});

phase6Routes.post('/matters/:id/redline.docx', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'read');
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  const body = redlineSchema.parse(await c.req.json().catch(() => ({})));
  const diff = computeRedlineDiff(body);
  const buf = exportRedlineDocx(diff);
  const safe = c.req.param('id').replace(/[^A-Za-z0-9._-]/g, '_');
  return new Response(new Uint8Array(buf), {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="${safe}-redline.docx"`,
      'Cache-Control': 'no-store',
    },
  });
});

phase6Routes.post('/matters/:id/redline.pdf', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'read');
  if (!access.ok) return c.json({ ok: false, error: access.error }, access.status);
  const body = redlineSchema.parse(await c.req.json().catch(() => ({})));
  const diff = computeRedlineDiff(body);
  const buf = exportRedlinePdf(diff);
  const safe = c.req.param('id').replace(/[^A-Za-z0-9._-]/g, '_');
  return new Response(new Uint8Array(buf), {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${safe}-redline.pdf"`,
      'Cache-Control': 'no-store',
    },
  });
});

// ---------- 5. Deterministic Canadian Legal Financial Calculators (Zero LLM Math) ----------

const interestCalcSchema = z.object({
  principalCad: z.number().min(0).max(1_000_000_000),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  jurisdiction: z.string().trim().max(64).optional(),
  mode: z.enum(['prejudgment', 'postjudgment']).default('prejudgment'),
  nonPecuniaryPersonalInjury: z.boolean().optional(),
  customAnnualRatePct: z.number().min(0).max(60).optional(),
});

phase6Routes.post('/calculators/interest', async (c) => {
  const body = interestCalcSchema.parse(await c.req.json().catch(() => ({})));
  try {
    return c.json({ ok: true, result: calculateCourtInterest(body) });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

const childSupportSchema = z.object({
  payorAnnualIncomeCad: z.number().min(0).max(100_000_000),
  recipientAnnualIncomeCad: z.number().min(0).max(100_000_000).optional(),
  numberOfChildren: z.number().int().min(1).max(6),
  province: z.enum(['ON', 'BC', 'AB', 'QC']).optional(),
  sharedParenting: z.boolean().optional(),
  annualSection7ExpensesCad: z.number().min(0).max(10_000_000).optional(),
});

phase6Routes.post('/calculators/child-support', async (c) => {
  const body = childSupportSchema.parse(await c.req.json().catch(() => ({})));
  return c.json({ ok: true, result: calculateChildSupportGuidelines(body) });
});

const spouseNfpSchema = z.object({
  name: z.string().trim().min(1).max(120),
  valuationDateAssetsCad: z.number().min(0).max(1_000_000_000),
  valuationDateDebtsCad: z.number().min(0).max(1_000_000_000),
  dateOfMarriageNetAssetsExclMatrimonialHomeCad: z.number().min(-100_000_000).max(1_000_000_000),
  excludedPropertyCad: z.number().min(0).max(1_000_000_000),
});

const equalizationSchema = z.object({
  spouseA: spouseNfpSchema,
  spouseB: spouseNfpSchema,
});

phase6Routes.post('/calculators/equalization', async (c) => {
  const body = equalizationSchema.parse(await c.req.json().catch(() => ({})));
  return c.json({ ok: true, result: calculateOntarioEqualization(body) });
});

const spousalSupportSchema = z.object({
  payorAnnualIncomeCad: z.number().min(0).max(100_000_000),
  recipientAnnualIncomeCad: z.number().min(0).max(100_000_000).default(0),
  yearsOfCohabitation: z.number().min(0).max(65),
  recipientAgeAtSeparation: z.number().min(18).max(100).default(40),
  numberOfChildren: z.number().int().min(0).max(6).optional(),
  province: z.enum(['ON', 'BC', 'AB', 'QC']).optional(),
});

phase6Routes.post('/calculators/spousal-support', async (c) => {
  const body = spousalSupportSchema.parse(await c.req.json().catch(() => ({})));
  return c.json({ ok: true, result: calculateSpousalSupportSsag(body) });
});

const ltbNoticeSchema = z.object({
  noticeType: z.enum(['N4', 'N5', 'N12', 'N13']),
  servedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  terminationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  rentPeriod: z.enum(['monthly', 'weekly', 'daily']).optional(),
  rentDueDay: z.number().int().min(1).max(31).optional(),
  fixedTermEndDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  claimedArrearsCad: z.number().min(0).max(1_000_000).optional(),
  verifiedRentOwedCad: z.number().min(0).max(1_000_000).optional(),
  isSecondN5WithinSixMonths: z.boolean().optional(),
  compensationPaidOrOffered: z.boolean().optional(),
  complexUnitCount: z.number().int().min(1).max(10_000).optional(),
  landlordIsCorporation: z.boolean().optional(),
  servedByMail: z.boolean().optional(),
});

phase6Routes.post('/calculators/ltb-notice', async (c) => {
  const body = ltbNoticeSchema.parse(await c.req.json().catch(() => ({})));
  try {
    return c.json({ ok: true, result: validateOntarioLtbNotice(body) });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});
