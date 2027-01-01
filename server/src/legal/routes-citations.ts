/**
 * Direct CanLaw Citation Research, Quota (`api_usage`), Matter Drafts Import,
 * Client Portal Upload Inbox, and Global Legal Alerts Summary (`routes-citations.ts`).
 */

import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { db, now } from '../db.js';
import type { AuthVars } from '../lib/auth.js';
import { decodeHeaderValue, PayloadTooLargeError } from '../lib/stream-upload.js';
import { callRemoteMcpTool, getMcpServerRow } from '../mcp/client.js';
import { captureCanliiToolOutput, listMatterCitations } from './citation-gate.js';
import { checkMatterAccess, resolveMatterRole } from './matter-rbac.js';
import {
  getMatter,
  listMatterFilesSafe,
  listMatters,
  readMatterFileSafe,
  recordLegalAudit,
  storeOriginalEvidenceFromStream,
} from './matters.js';
import { enrichEvidenceForApi } from './routes-evidence.js';

export const citationResearchRoutes = new Hono<AuthVars>();

const RESEARCH_ACTIONS = [
  'verify_citation',
  'read_case',
  'note_up',
  'case_treatment',
  'search_case_law',
  'verify_authorities',
] as const;

const researchSchema = z.object({
  action: z.enum(RESEARCH_ACTIONS),
  citation: z.string().trim().max(260).optional(),
  query: z.string().trim().max(400).optional(),
  court: z.string().trim().max(64).optional(),
  text: z.string().trim().max(6000).optional(),
});

function buildCanlawArgs(
  action: (typeof RESEARCH_ACTIONS)[number],
  data: z.infer<typeof researchSchema>,
): Record<string, unknown> {
  if (action === 'search_case_law') {
    const q = (data.query || data.citation || '').trim();
    if (!q) throw new Error('Provide a search query or citation.');
    return { query: q, ...(data.court ? { court: data.court } : {}), limit: 8 };
  }
  if (action === 'verify_authorities') {
    const text = (data.text || data.citation || '').trim();
    if (!text) throw new Error('Provide citations or short excerpt text to verify.');
    return { text };
  }
  const cite = (data.citation || data.query || '').trim();
  if (!cite) throw new Error('Provide a case or statutory citation (e.g., "2019 SCC 65").');
  return { citation: cite };
}

// ---------- 1. Direct 1-Click CanLaw Citation Research ----------

citationResearchRoutes.post('/matters/:id/citations/research', async (c) => {
  const user = c.get('user');
  const access = checkMatterAccess(user.id, c.req.param('id'), 'write_evidence');
  if (!access.ok) return c.json({ error: access.error }, access.status);
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);

  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = researchSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json({ error: parsed.error.issues[0]?.message || 'Invalid citation research request.' }, 400);
  }

  const serverRow = getMcpServerRow(user.id, 'canlaw');
  if (!serverRow || serverRow.status !== 'active') {
    return c.json(
      {
        ok: false,
        error: 'CanLaw MCP is not active. Click "Install CanLaw MCP" first to enable 1-click CanLII/A2AJ verification.',
      },
      503,
    );
  }

  try {
    const args = buildCanlawArgs(parsed.data.action, parsed.data);
    const res = await callRemoteMcpTool(serverRow, parsed.data.action, args);
    const captured = captureCanliiToolOutput({
      matterId: matter.id,
      toolName: `mcp__canlaw__${parsed.data.action}`,
      rawOutput: res.output,
    });
    recordLegalAudit({
      userId: user.id,
      matterId: matter.id,
      actor: 'user',
      action: 'legal:direct_citation_research',
      detail: {
        canlawAction: parsed.data.action,
        ok: res.ok,
        capturedCount: captured.length,
      },
    });
    let parsedOutput: unknown = null;
    try {
      parsedOutput = JSON.parse(res.output);
    } catch {
      parsedOutput = res.output.slice(0, 4000);
    }
    return c.json({
      ok: res.ok,
      action: parsed.data.action,
      result: parsedOutput,
      capturedCount: captured.length,
      citations: listMatterCitations(matter.id),
    });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 502);
  }
});

// ---------- 2. CanLaw API Quota / Usage ----------

citationResearchRoutes.get('/canlaw-usage', async (c) => {
  const user = c.get('user');
  const serverRow = getMcpServerRow(user.id, 'canlaw');
  if (!serverRow || serverRow.status !== 'active') {
    return c.json({ ok: true, available: false, usage: null });
  }
  try {
    const res = await callRemoteMcpTool(serverRow, 'api_usage', {});
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(res.output);
    } catch {
      parsed = { raw: res.output.slice(0, 1000) };
    }
    return c.json({ ok: true, available: res.ok, usage: parsed });
  } catch {
    return c.json({ ok: true, available: false, usage: null });
  }
});

// ---------- 3. Matter Drafts Listing & Safe Read (FilingBuilder Import) ----------

citationResearchRoutes.get('/matters/:id/drafts', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  try {
    const listed = await listMatterFilesSafe(matter.id, 'drafts');
    const drafts = listed.files
      .filter((f) => !f.isDir && /\.(md|txt|markdown)$/i.test(f.name))
      .map((f) => ({
        name: f.name,
        relPath: `drafts/${f.name}`,
        size: f.size,
        modifiedAt: f.modifiedAt,
      }));
    return c.json({ ok: true, drafts });
  } catch {
    return c.json({ ok: true, drafts: [] });
  }
});

citationResearchRoutes.get('/matters/:id/drafts/:filename', async (c) => {
  const user = c.get('user');
  const matter = getMatter(user.id, c.req.param('id'));
  if (!matter) return c.json({ error: 'Matter not found' }, 404);
  const rawName = path.basename(c.req.param('filename') || '');
  if (!rawName || rawName === '.' || rawName === '..' || !/\.(md|txt|markdown)$/i.test(rawName)) {
    return c.json({ error: 'Invalid draft filename' }, 400);
  }
  try {
    const read = await readMatterFileSafe(matter.id, `drafts/${rawName}`, 120_000);
    return c.json({ ok: true, filename: rawName, ...read });
  } catch (err: any) {
    return c.json({ error: String(err?.message ?? 'Draft not found') }, 404);
  }
});

// ---------- 4. Client Portal Safe Document Upload Inbox (<=50 MB) ----------

const MAX_CLIENT_UPLOAD_BYTES = 50 * 1024 * 1024;

citationResearchRoutes.post('/matters/:id/client-upload', async (c) => {
  const user = c.get('user');
  const matterId = c.req.param('id');
  const role = resolveMatterRole(user.id, matterId);
  if (!role || role === 'screened_out') {
    return c.json({ error: 'Matter not found or access denied' }, 403);
  }
  const matter = getMatter(user.id, matterId);
  if (!matter) return c.json({ error: 'Matter not found' }, 404);

  const rawBody = c.req.raw.body;
  if (!rawBody) {
    return c.json({ error: 'Empty upload stream.' }, 400);
  }
  const filename =
    decodeHeaderValue(c.req.header('x-legal-filename')) ||
    decodeHeaderValue(c.req.header('x-file-name')) ||
    'client-document.pdf';
  const mimeType =
    c.req.header('x-legal-mime-type') ||
    c.req.header('content-type') ||
    'application/octet-stream';
  const note = decodeHeaderValue(c.req.header('x-legal-exhibit-label')) || 'Client Portal Upload';

  try {
    const stored = await storeOriginalEvidenceFromStream({
      userId: user.id,
      matterId: matter.id,
      filename,
      mimeType: mimeType.split(';')[0].trim() || 'application/octet-stream',
      sourceOrigin: 'client_provided',
      exhibitLabel: note.slice(0, 80),
      stream: rawBody,
      maxBytes: MAX_CLIENT_UPLOAD_BYTES,
    });
    recordLegalAudit({
      userId: user.id,
      matterId: matter.id,
      actor: 'user',
      action: 'legal:client_portal_upload',
      detail: { evidenceId: stored.id, role, byteSize: stored.byteSize },
    });
    return c.json({ ok: true, evidence: enrichEvidenceForApi(matter.id, stored) }, 201);
  } catch (err: any) {
    if (err instanceof PayloadTooLargeError) {
      return c.json({ error: 'Client upload exceeds 50 MB limit.' }, 413);
    }
    return c.json({ error: String(err?.message ?? err) }, 400);
  }
});

// ---------- 5. Unified Global Legal Alerts Summary ----------

citationResearchRoutes.get('/alerts-summary', (c) => {
  const user = c.get('user');
  const ts = now();
  const windowMs = 14 * 86_400_000;
  const userMatters = listMatters(user.id);
  const matterById = new Map(userMatters.map((m) => [m.id, m]));
  const accessibleIds = userMatters.map((m) => m.id);

  const deadlines: {
    id: string;
    matterId: string;
    matterTitle: string;
    title: string;
    dueAt: number;
    ruleRef: string;
    daysUntil: number;
    severity: 'overdue' | 'critical' | 'upcoming';
  }[] = [];

  const pendingAttestations: {
    checkId: string;
    matterId: string;
    matterTitle: string;
    formCode: string;
    verdict: string;
    createdAt: number;
  }[] = [];

  if (accessibleIds.length > 0) {
    const placeholders = accessibleIds.map(() => '?').join(',');
    const dRows = db
      .prepare(
        `SELECT id, matter_id, title, due_at, rule_ref
         FROM matter_deadlines
         WHERE matter_id IN (${placeholders}) AND status='open' AND due_at <= ?
         ORDER BY due_at ASC
         LIMIT 50`,
      )
      .all(...accessibleIds, ts + windowMs) as any[];
    for (const r of dRows) {
      const m = matterById.get(String(r.matter_id));
      if (!m) continue;
      const dueAt = Number(r.due_at);
      const daysUntil = Math.ceil((dueAt - ts) / 86_400_000);
      deadlines.push({
        id: String(r.id),
        matterId: m.id,
        matterTitle: m.title,
        title: String(r.title),
        dueAt,
        ruleRef: String(r.rule_ref ?? ''),
        daysUntil,
        severity: daysUntil < 0 ? 'overdue' : daysUntil <= 3 ? 'critical' : 'upcoming',
      });
    }

    const fcRows = db
      .prepare(
        `SELECT id, matter_id, form_code, verdict, created_at
         FROM matter_filing_checks
         WHERE matter_id IN (${placeholders}) AND attested_by_user_at IS NULL
         ORDER BY created_at DESC
         LIMIT 25`,
      )
      .all(...accessibleIds) as any[];
    for (const r of fcRows) {
      const m = matterById.get(String(r.matter_id));
      if (!m) continue;
      pendingAttestations.push({
        checkId: String(r.id),
        matterId: m.id,
        matterTitle: m.title,
        formCode: String(r.form_code || 'Filing'),
        verdict: String(r.verdict || 'warn'),
        createdAt: Number(r.created_at),
      });
    }
  }

  let dueRechecks: {
    id: string;
    matterId: string | null;
    leadId: string | null;
    recheckKind: string;
    reason: string;
    runAfterMs: number;
  }[] = [];
  try {
    const rRows = db
      .prepare(
        `SELECT id, matter_id, lead_id, recheck_kind, reason, run_after_ms
         FROM crm_recheck_queue
         WHERE user_id=? AND status='pending' AND run_after_ms <= ?
         ORDER BY run_after_ms ASC
         LIMIT 30`,
      )
      .all(user.id, ts) as any[];
    dueRechecks = rRows.map((r) => ({
      id: String(r.id),
      matterId: r.matter_id ? String(r.matter_id) : null,
      leadId: r.lead_id ? String(r.lead_id) : null,
      recheckKind: String(r.recheck_kind),
      reason: String(r.reason),
      runAfterMs: Number(r.run_after_ms),
    }));
  } catch {
    /* pre-011 DB */
  }

  const overdueCount = deadlines.filter((d) => d.severity === 'overdue').length;
  const criticalCount = deadlines.filter((d) => d.severity === 'overdue' || d.severity === 'critical').length;

  return c.json({
    ok: true,
    totalCount: deadlines.length + pendingAttestations.length + dueRechecks.length,
    overdueCount,
    criticalCount,
    deadlines,
    pendingAttestations,
    dueRechecks,
  });
});
