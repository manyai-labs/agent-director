import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { db, now } from '../db.js';
import { env, isLoopbackUrl } from '../env.js';
import { newId } from '../lib/ids.js';
import { sha256FileSync, streamToFile } from '../lib/stream-upload.js';
import type {
  EvidenceSourceOrigin,
  FilingCheckItem,
  FilingCheckVerdict,
  LegalPrivacyTier,
  LegalWorkspaceMode,
  Matter,
  MatterDeadline,
  MatterEvidence,
  MatterFilingCheck,
  MatterParty,
  MatterTimeEntry,
  UserLegalProfile,
} from '../types.js';
import type { ResolvedModelRoute } from '../runtime/types.js';
import { SRL_DISCLAIMER_VERSION } from './local-tools.js';
import {
  hasMatterPermission,
  listAccessibleMatterIdsForUser,
  resolveMatterRole,
} from './matter-rbac.js';

/**
 * Legal Matter Isolation, Chain-of-Custody, Conflict Check, Privacy Tier & Deemed Undertaking Guard.
 *
 * Security invariants enforced here:
 * 1. Matter filesystem layout: `$DATA_DIR/matters/<matterId>/{evidence/originals,evidence/ocr,evidence/authorities,drafts,filings,inbox}/`.
 * 2. Append-only `0444` originals with SHA-256 chain-of-custody (Canada Evidence Act ss. 31.1-31.2 / Ontario Evidence Act s. 34.1).
 * 3. Opposing-party conflict check (`checkMatterConflicts`) always writes `audit_log`.
 * 4. Privacy Tier enforcement:
 *    - `strict_local`: loopback local models & local stdio/loopback MCPs only; hard-blocks cloud routes,
 *      `claude-sub`/`codex-sub`, cloud fallbacks, Composio, `x_search`, cloud voice, and `writeRunSpool()`.
 *    - `zero_retention_cloud`: requires `provider_credentials.zdr_verified = 1`, hard-blocks `claude-sub`/`codex-sub`
 *      and `x_search`, disables Anthropic prompt caching unless `zdr_verified = 1 && disable_prompt_cache = 0`,
 *      and requires Quebec Law 25 cross-border PIA attestation (`qc_law25_pia_attested_at`) for Quebec matters.
 * 5. Deemed Undertaking (ON R. 30.1.01) & Crown Disclosure (`opposing_discovery_r30_1` / `crown_disclosure`):
 *    hard-blocked from Firm Precedent Libraries, shared skills, eval fixtures, cross-matter exports, and non-local clouds.
 * 6. Legal Hold (`matters.legal_hold = 1`): blocks matter deletion and shields matter records during retention sweeps.
 */

export const MATTER_SUBDIRS = [
  'evidence/originals',
  'evidence/ocr',
  'evidence/authorities',
  'drafts',
  'filings',
  'inbox',
] as const;

const SAFE_MATTER_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;

function assertValidMatterId(matterId: string): string {
  const clean = String(matterId ?? '').trim();
  if (!SAFE_MATTER_ID_RE.test(clean)) {
    throw new Error(`Invalid matter ID: ${matterId}`);
  }
  return clean;
}

export function matterRootDir(matterId: string): string {
  const clean = assertValidMatterId(matterId);
  return path.join(env.dataDir, 'matters', clean);
}

export function ensureMatterDirectories(matterId: string): string {
  const root = matterRootDir(matterId);
  fsSync.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const sub of MATTER_SUBDIRS) {
    fsSync.mkdirSync(path.join(root, sub), { recursive: true, mode: 0o700 });
  }
  return root;
}

function parseSafeRelSegments(relPath: string, allowEmpty = false): string[] {
  const raw = String(relPath ?? '').trim();
  if (/[\0\r\n]/.test(raw)) throw new Error('Invalid path characters');
  if (raw.startsWith('/') || raw.startsWith('\\')) throw new Error('Absolute paths are not allowed');
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) {
    if (allowEmpty) return [];
    throw new Error('Empty path');
  }
  const segs = cleaned.split('/').filter(Boolean);
  for (const s of segs) {
    if (s === '.' || s === '..' || s.startsWith('.')) {
      throw new Error(`Invalid relative path segment: ${s}`);
    }
  }
  return segs;
}

/** Symlink-proof containment check inside `$DATA_DIR/matters/<matterId>/`. */
export function resolveMatterFilePath(matterId: string, relPath: string, opts: { allowEmpty?: boolean } = {}): string {
  const root = ensureMatterDirectories(matterId);
  const realRoot = fsSync.realpathSync(root);
  const segs = parseSafeRelSegments(relPath, opts.allowEmpty);
  let cur = realRoot;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const lst = fsSync.lstatSync(cur, { throwIfNoEntry: false });
    if (lst) {
      if (lst.isSymbolicLink()) throw new Error('Symlinks are forbidden inside matter directories');
      const realCur = fsSync.realpathSync(cur);
      if (realCur !== realRoot && !realCur.startsWith(`${realRoot}${path.sep}`)) {
        throw new Error('Matter directory containment check failed');
      }
    }
  }
  const resolved = path.resolve(realRoot, ...segs);
  if (resolved !== realRoot && !resolved.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error('Matter directory containment check failed');
  }
  return resolved;
}

// ---------- Audit Log Helper (populates `matter_id`) ----------

export function recordLegalAudit(entry: {
  userId: string;
  botId?: string | null;
  runId?: string | null;
  matterId?: string | null;
  actor: 'user' | 'bot' | 'system' | 'policy';
  action: string;
  detail?: Record<string, unknown>;
}) {
  const id = newId('aud');
  const detailJson = JSON.stringify(entry.detail ?? {});
  const ts = now();
  try {
    db.prepare(
      'INSERT INTO audit_log(id,user_id,bot_id,run_id,matter_id,actor,action,detail_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ).run(id, entry.userId, entry.botId ?? null, entry.runId ?? null, entry.matterId ?? null, entry.actor, entry.action, detailJson, ts);
  } catch {
    db.prepare(
      'INSERT INTO audit_log(id,user_id,bot_id,run_id,actor,action,detail_json,created_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(id, entry.userId, entry.botId ?? null, entry.runId ?? null, entry.actor, entry.action, detailJson, ts);
  }
}

export function lookupRunMatterId(runId: string | null | undefined): string | null {
  if (!runId) return null;
  try {
    const row = db.prepare('SELECT matter_id FROM runs WHERE id=?').get(runId) as { matter_id?: string | null } | undefined;
    return row?.matter_id ?? null;
  } catch {
    return null;
  }
}

// ---------- User Legal Profile ----------

function toUserLegalProfile(row: any, userId: string): UserLegalProfile {
  if (!row) {
    return {
      userId,
      workspaceMode: 'lawyer',
      defaultJurisdiction: 'ca-on-scj-civil',
      firmName: '',
      barNumber: '',
      srlDisclaimerAckAt: null,
      srlDisclaimerVersion: null,
      updatedAt: 0,
    };
  }
  return {
    userId: String(row.user_id),
    workspaceMode: row.workspace_mode === 'srl' ? 'srl' : 'lawyer',
    defaultJurisdiction: String(row.default_jurisdiction || 'ca-on-scj-civil'),
    firmName: String(row.firm_name ?? ''),
    barNumber: String(row.bar_number ?? ''),
    srlDisclaimerAckAt: typeof row.srl_disclaimer_ack_at === 'number' ? row.srl_disclaimer_ack_at : null,
    srlDisclaimerVersion: row.srl_disclaimer_version ?? null,
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function getUserLegalProfile(userId: string): UserLegalProfile {
  const row = db.prepare('SELECT * FROM user_legal_profiles WHERE user_id=?').get(userId) as any;
  return toUserLegalProfile(row, userId);
}

export function upsertUserLegalProfile(
  userId: string,
  patch: {
    workspaceMode?: LegalWorkspaceMode;
    defaultJurisdiction?: string;
    firmName?: string;
    barNumber?: string;
    acknowledgeSrlDisclaimer?: boolean;
    srlDisclaimerVersion?: string;
  },
): UserLegalProfile {
  const cur = getUserLegalProfile(userId);
  const ts = now();
  const workspaceMode: LegalWorkspaceMode = patch.workspaceMode ?? cur.workspaceMode;
  const defaultJurisdiction = (patch.defaultJurisdiction ?? cur.defaultJurisdiction).trim() || 'ca-on-scj-civil';
  const firmName = (patch.firmName ?? cur.firmName).trim().slice(0, 160);
  const barNumber = (patch.barNumber ?? cur.barNumber).trim().slice(0, 80);
  const ackAt = patch.acknowledgeSrlDisclaimer ? ts : cur.srlDisclaimerAckAt;
  const ackVer = patch.acknowledgeSrlDisclaimer
    ? (patch.srlDisclaimerVersion ?? SRL_DISCLAIMER_VERSION)
    : cur.srlDisclaimerVersion;

  db.prepare(
    `INSERT INTO user_legal_profiles
       (user_id, workspace_mode, default_jurisdiction, firm_name, bar_number, srl_disclaimer_ack_at, srl_disclaimer_version, updated_at)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET
       workspace_mode=excluded.workspace_mode,
       default_jurisdiction=excluded.default_jurisdiction,
       firm_name=excluded.firm_name,
       bar_number=excluded.bar_number,
       srl_disclaimer_ack_at=excluded.srl_disclaimer_ack_at,
       srl_disclaimer_version=excluded.srl_disclaimer_version,
       updated_at=excluded.updated_at`,
  ).run(userId, workspaceMode, defaultJurisdiction, firmName, barNumber, ackAt, ackVer, ts);

  if (patch.acknowledgeSrlDisclaimer) {
    recordLegalAudit({
      userId,
      actor: 'user',
      action: 'legal:srl_disclaimer_acknowledged',
      detail: { version: ackVer },
    });
  }

  return getUserLegalProfile(userId);
}

export function assertSrlDisclaimerAcknowledged(userId: string): { ok: boolean; reason?: string } {
  const profile = getUserLegalProfile(userId);
  if (profile.srlDisclaimerAckAt) return { ok: true };
  return {
    ok: false,
    reason:
      'Self-Represented Litigant (SRL) disclaimer clickwrap must be acknowledged before running an SRL matter ' +
      '(non-legal-advice & zero solicitor-client privilege notice).',
  };
}

// ---------- Matter CRUD ----------

function toMatter(row: any): Matter {
  let metadata: Record<string, unknown> = {};
  if (row.metadata_json) {
    try {
      const parsed = JSON.parse(row.metadata_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
    } catch { /* empty */ }
  }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    matterNumber: String(row.matter_number ?? ''),
    title: String(row.title),
    jurisdiction: String(row.jurisdiction || 'ca-on-scj-civil'),
    courtName: String(row.court_name ?? ''),
    courtFileNumber: String(row.court_file_number ?? ''),
    practiceArea: String(row.practice_area ?? ''),
    workspaceMode: row.workspace_mode === 'srl' ? 'srl' : 'lawyer',
    privacyTier: (row.privacy_tier || 'strict_local') as LegalPrivacyTier,
    qcLaw25PiaAttestedAt: typeof row.qc_law25_pia_attested_at === 'number' ? row.qc_law25_pia_attested_at : null,
    status: String(row.status || 'active'),
    conflictStatus: String(row.conflict_status || 'unchecked'),
    conflictCheckedAt: typeof row.conflict_checked_at === 'number' ? row.conflict_checked_at : null,
    legalHold: Boolean(row.legal_hold),
    spoolEnabled: Boolean(row.spool_enabled),
    metadata,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getMatter(userId: string, matterId: string): Matter | null {
  const role = resolveMatterRole(userId, matterId);
  if (!role) return null;
  const row = db.prepare('SELECT * FROM matters WHERE id=?').get(matterId) as any;
  return row ? toMatter(row) : null;
}

export function getMatterById(matterId: string): Matter | null {
  try {
    const row = db.prepare('SELECT * FROM matters WHERE id=?').get(matterId) as any;
    return row ? toMatter(row) : null;
  } catch {
    return null;
  }
}

export function listMatters(userId: string, opts: { status?: string } = {}): Matter[] {
  const ids = listAccessibleMatterIdsForUser(userId);
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const rows = (
    opts.status
      ? db
          .prepare(`SELECT * FROM matters WHERE id IN (${placeholders}) AND status=? ORDER BY updated_at DESC`)
          .all(...ids, opts.status)
      : db
          .prepare(`SELECT * FROM matters WHERE id IN (${placeholders}) ORDER BY updated_at DESC`)
          .all(...ids)
  ) as any[];
  return rows.map(toMatter);
}

export interface CreateMatterInput {
  title: string;
  matterNumber?: string;
  jurisdiction?: string;
  courtName?: string;
  courtFileNumber?: string;
  practiceArea?: string;
  workspaceMode?: LegalWorkspaceMode;
  privacyTier?: LegalPrivacyTier;
  qcLaw25PiaAttested?: boolean;
  legalHold?: boolean;
  spoolEnabled?: boolean;
  metadata?: Record<string, unknown>;
  parties?: { role: string; fullName: string; aliases?: string[]; isMinor?: boolean; redactInFilings?: boolean }[];
}

export function createMatter(userId: string, input: CreateMatterInput): Matter {
  const title = input.title.trim().slice(0, 200);
  if (!title) throw new Error('Matter title is required.');

  const profile = getUserLegalProfile(userId);
  const workspaceMode: LegalWorkspaceMode = input.workspaceMode ?? profile.workspaceMode;
  // Security invariant: NEVER default Lawyer Mode to `standard_cloud`! Default is `strict_local`.
  const privacyTier: LegalPrivacyTier = input.privacyTier ?? 'strict_local';
  const spoolEnabled = privacyTier === 'strict_local' ? 0 : input.spoolEnabled ? 1 : 0;
  const ts = now();
  const id = newId('mat');
  const matterNumber = (input.matterNumber?.trim() || `M-${new Date(ts).getUTCFullYear()}-${id.slice(-4).toUpperCase()}`).slice(0, 64);

  db.transaction(() => {
    db.prepare(
      `INSERT INTO matters(
         id, user_id, matter_number, title, jurisdiction, court_name, court_file_number, practice_area,
         workspace_mode, privacy_tier, qc_law25_pia_attested_at, status, conflict_status, conflict_checked_at,
         legal_hold, spool_enabled, metadata_json, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,'active','unchecked',NULL,?,?,?,?,?)`,
    ).run(
      id,
      userId,
      matterNumber,
      title,
      (input.jurisdiction ?? profile.defaultJurisdiction ?? 'ca-on-scj-civil').trim().slice(0, 64),
      (input.courtName ?? '').trim().slice(0, 160),
      (input.courtFileNumber ?? '').trim().slice(0, 80),
      (input.practiceArea ?? '').trim().slice(0, 80),
      workspaceMode,
      privacyTier,
      input.qcLaw25PiaAttested ? ts : null,
      input.legalHold ? 1 : 0,
      spoolEnabled,
      JSON.stringify(input.metadata ?? {}),
      ts,
      ts,
    );

    if (input.parties?.length) {
      const insParty = db.prepare(
        `INSERT INTO matter_parties(id,matter_id,role,full_name,normalized_name,aliases_json,is_minor,redact_in_filings,created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      );
      for (const p of input.parties) {
        const fullName = p.fullName.trim().slice(0, 200);
        if (!fullName) continue;
        insParty.run(
          newId('pty'),
          id,
          (p.role || 'party').trim().slice(0, 60),
          fullName,
          normalizePartyName(fullName),
          JSON.stringify((p.aliases ?? []).map((a) => a.trim()).filter(Boolean)),
          p.isMinor ? 1 : 0,
          p.redactInFilings || p.isMinor ? 1 : 0,
          ts,
        );
      }
    }
  })();

  ensureMatterDirectories(id);
  recordLegalAudit({
    userId,
    matterId: id,
    actor: 'user',
    action: 'legal:matter_created',
    detail: { matterNumber, jurisdiction: input.jurisdiction ?? profile.defaultJurisdiction, privacyTier, workspaceMode },
  });

  return getMatter(userId, id)!;
}

export function updateMatter(
  userId: string,
  matterId: string,
  patch: Partial<{
    title: string;
    matterNumber: string;
    jurisdiction: string;
    courtName: string;
    courtFileNumber: string;
    practiceArea: string;
    workspaceMode: LegalWorkspaceMode;
    privacyTier: LegalPrivacyTier;
    qcLaw25PiaAttested: boolean;
    status: string;
    legalHold: boolean;
    spoolEnabled: boolean;
    metadata: Record<string, unknown>;
  }>,
): Matter | null {
  const cur = getMatter(userId, matterId);
  if (!cur) return null;
  const ts = now();
  const nextPrivacyTier = patch.privacyTier ?? cur.privacyTier;
  // Strict local ALWAYS disables run spooling
  const nextSpool = nextPrivacyTier === 'strict_local' ? 0 : (patch.spoolEnabled !== undefined ? (patch.spoolEnabled ? 1 : 0) : (cur.spoolEnabled ? 1 : 0));
  const nextQcAttested =
    patch.qcLaw25PiaAttested === true
      ? (cur.qcLaw25PiaAttestedAt ?? ts)
      : patch.qcLaw25PiaAttested === false
        ? null
        : cur.qcLaw25PiaAttestedAt;

  db.prepare(
    `UPDATE matters
     SET title=?, matter_number=?, jurisdiction=?, court_name=?, court_file_number=?, practice_area=?,
         workspace_mode=?, privacy_tier=?, qc_law25_pia_attested_at=?, status=?, legal_hold=?,
         spool_enabled=?, metadata_json=?, updated_at=?
     WHERE id=? AND user_id=?`,
  ).run(
    patch.title !== undefined ? patch.title.trim().slice(0, 200) : cur.title,
    patch.matterNumber !== undefined ? patch.matterNumber.trim().slice(0, 64) : cur.matterNumber,
    patch.jurisdiction !== undefined ? patch.jurisdiction.trim().slice(0, 64) : cur.jurisdiction,
    patch.courtName !== undefined ? patch.courtName.trim().slice(0, 160) : cur.courtName,
    patch.courtFileNumber !== undefined ? patch.courtFileNumber.trim().slice(0, 80) : cur.courtFileNumber,
    patch.practiceArea !== undefined ? patch.practiceArea.trim().slice(0, 80) : cur.practiceArea,
    patch.workspaceMode ?? cur.workspaceMode,
    nextPrivacyTier,
    nextQcAttested,
    patch.status !== undefined ? patch.status.trim().slice(0, 40) : cur.status,
    patch.legalHold !== undefined ? (patch.legalHold ? 1 : 0) : (cur.legalHold ? 1 : 0),
    nextSpool,
    JSON.stringify(patch.metadata !== undefined ? patch.metadata : cur.metadata),
    ts,
    matterId,
    userId,
  );

  recordLegalAudit({
    userId,
    matterId,
    actor: 'user',
    action: 'legal:matter_updated',
    detail: { fields: Object.keys(patch) },
  });
  return getMatter(userId, matterId);
}

export function deleteMatter(userId: string, matterId: string): { ok: boolean; error?: string } {
  if (!hasMatterPermission(userId, matterId, 'delete_matter')) {
    return { ok: false, error: 'Only Lead Counsel may delete a matter.' };
  }
  const cur = getMatter(userId, matterId);
  if (!cur) return { ok: false, error: 'Matter not found.' };
  if (cur.legalHold) {
    recordLegalAudit({
      userId,
      matterId,
      actor: 'policy',
      action: 'legal:delete_blocked_legal_hold',
      detail: { matterNumber: cur.matterNumber },
    });
    return { ok: false, error: 'Cannot delete matter while Legal Hold is active.' };
  }
  db.prepare('DELETE FROM matters WHERE id=?').run(matterId);
  recordLegalAudit({
    userId,
    matterId,
    actor: 'user',
    action: 'legal:matter_deleted',
    detail: { matterNumber: cur.matterNumber, title: cur.title },
  });
  return { ok: true };
}

// ---------- Matter Parties & Opposing-Party Conflict Check (MacDonald Estate) ----------

export function normalizePartyName(name: string): string {
  return String(name ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(inc\.?|ltd\.?|llc|llp|corp\.?|corporation|limited|incorporated|co\.?|company|l\.p\.|pc)\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function toMatterParty(row: any): MatterParty {
  let aliases: string[] = [];
  try {
    const p = JSON.parse(row.aliases_json ?? '[]');
    if (Array.isArray(p)) aliases = p.map(String);
  } catch { /* empty */ }
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    role: String(row.role),
    fullName: String(row.full_name),
    normalizedName: String(row.normalized_name),
    aliases,
    isMinor: Boolean(row.is_minor),
    redactInFilings: Boolean(row.redact_in_filings),
    createdAt: Number(row.created_at),
  };
}

export function listMatterParties(userId: string, matterId: string): MatterParty[] {
  if (!getMatter(userId, matterId)) return [];
  const rows = db.prepare('SELECT * FROM matter_parties WHERE matter_id=? ORDER BY created_at ASC').all(matterId) as any[];
  return rows.map(toMatterParty);
}

export function addMatterParty(
  userId: string,
  matterId: string,
  input: { role: string; fullName: string; aliases?: string[]; isMinor?: boolean; redactInFilings?: boolean },
): MatterParty {
  if (!getMatter(userId, matterId)) throw new Error('Matter not found.');
  const fullName = input.fullName.trim().slice(0, 200);
  if (!fullName) throw new Error('Party full name is required.');
  const id = newId('pty');
  const ts = now();
  const normalized = normalizePartyName(fullName);
  const aliases = (input.aliases ?? []).map((a) => a.trim()).filter(Boolean);
  db.prepare(
    `INSERT INTO matter_parties(id,matter_id,role,full_name,normalized_name,aliases_json,is_minor,redact_in_filings,created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    matterId,
    (input.role || 'party').trim().slice(0, 60),
    fullName,
    normalized,
    JSON.stringify(aliases),
    input.isMinor ? 1 : 0,
    input.redactInFilings || input.isMinor ? 1 : 0,
    ts,
  );
  recordLegalAudit({
    userId,
    matterId,
    actor: 'user',
    action: 'legal:party_added',
    detail: { role: input.role, isMinor: Boolean(input.isMinor), redactInFilings: Boolean(input.redactInFilings || input.isMinor) },
  });
  return toMatterParty(db.prepare('SELECT * FROM matter_parties WHERE id=?').get(id));
}

const ADVERSE_ROLE_RE = /\b(opposing|adverse|defendant|respondent|accused|crown|plaintiff_adverse|opposing_counsel|counterclaimant)\b/i;
const CLIENT_ROLE_RE = /\b(client|applicant|moving_party|plaintiff|petitioner|claimant|appellant)\b/i;

function isAdversePair(roleA: string, roleB: string): boolean {
  const aAdv = ADVERSE_ROLE_RE.test(roleA);
  const bAdv = ADVERSE_ROLE_RE.test(roleB);
  const aCli = CLIENT_ROLE_RE.test(roleA);
  const bCli = CLIENT_ROLE_RE.test(roleB);
  return (aCli && bAdv) || (aAdv && bCli) || aAdv || bAdv;
}

export interface ConflictMatch {
  candidateName: string;
  candidateRole: string;
  matchedMatterId: string;
  matchedMatterNumber: string;
  matchedMatterTitle: string;
  matchedPartyName: string;
  matchedPartyRole: string;
  matchSource?: 'matter_party' | 'matter_title' | 'crm_lead' | 'crm_declined_lead' | 'crm_org_affiliate';
  blindRedacted?: boolean;
  severity: 'conflict_detected' | 'potential_match';
  reason: string;
}

export interface ConflictCheckResult {
  status: 'clear' | 'potential_match' | 'conflict_detected' | 'blind_escalated';
  checkedAt: number;
  blindHitCount: number;
  matches: ConflictMatch[];
}

const CONFLICT_TITLE_STOPWORDS = new Set([
  'matter', 'criminal', 'civil', 'family', 'court', 'motion', 'claim', 'claims', 'action', 'appeal',
  'estate', 'trust', 'group', 'limited', 'company', 'canada', 'ontario', 'toronto', 'quebec', 'alberta',
  'british', 'columbia', 'federal', 'superior', 'supreme', 'justice', 'crown', 'client', 'vendor',
  'counsel', 'partner', 'partners', 'associates', 'holdings', 'capital', 'ventures', 'services',
  'solutions', 'systems', 'industries', 'enterprises', 'properties', 'management', 'international',
  'foundation', 'synthetic', 'sample', 'example', 'default', 'record', 'dispute', 'defence', 'defense',
  'hearing', 'trial', 'breach', 'contract', 'intake', 'conflict', 'screening', 'ethical', 'portal',
  'retainer', 'invoice', 'billing', 'archive', 'precedent', 'timeline', 'deadline', 'disclosure',
  'litigation', 'commercial', 'corporate', 'employment', 'tribunal', 'application', 'proceeding',
  'plaintiff', 'defendant', 'applicant', 'respondent', 'opposing', 'witness', 'general', 'private',
  'strict', 'local', 'cloud', 'isolated', 'guardrail', 'workbench', 'director', 'precision',
]);

function titleMatchesCandidate(candForms: string[], normalizedTitle: string): boolean {
  if (!normalizedTitle || normalizedTitle.length < 3) return false;
  if (formsCollide(candForms, [normalizedTitle])) return true;
  const titleWords = new Set(normalizedTitle.split(' ').filter(Boolean));
  for (const cf of candForms) {
    const tokens = cf.split(' ').filter(Boolean);
    if (tokens.length < 2) continue;
    const surname = tokens[tokens.length - 1];
    if (surname.length >= 6 && !CONFLICT_TITLE_STOPWORDS.has(surname) && titleWords.has(surname)) {
      return true;
    }
  }
  return false;
}

function jaroWinklerSimilarity(s1: string, s2: string): number {
  if (s1 === s2) return 1.0;
  const len1 = s1.length;
  const len2 = s2.length;
  if (len1 === 0 || len2 === 0) return 0.0;
  const matchDist = Math.max(0, Math.floor(Math.max(len1, len2) / 2) - 1);
  const s1Matches = new Array<boolean>(len1).fill(false);
  const s2Matches = new Array<boolean>(len2).fill(false);
  let matches = 0;
  for (let i = 0; i < len1; i++) {
    const start = Math.max(0, i - matchDist);
    const end = Math.min(i + matchDist + 1, len2);
    for (let j = start; j < end; j++) {
      if (s2Matches[j] || s1[i] !== s2[j]) continue;
      s1Matches[i] = true;
      s2Matches[j] = true;
      matches++;
      break;
    }
  }
  if (matches === 0) return 0.0;
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < len1; i++) {
    if (!s1Matches[i]) continue;
    while (!s2Matches[k]) k++;
    if (s1[i] !== s2[k]) transpositions++;
    k++;
  }
  const jaro = (matches / len1 + matches / len2 + (matches - transpositions / 2) / matches) / 3;
  let prefix = 0;
  for (let i = 0; i < Math.min(4, len1, len2); i++) {
    if (s1[i] === s2[i]) prefix++;
    else break;
  }
  return jaro + prefix * 0.1 * (1 - jaro);
}

/** Lightweight phonetic key (collapsed consonants + normalized vowels) for transliteration variants (e.g. Nojoomi/Nojoumi, Smyth/Smith). */
function phoneticNameKey(token: string): string {
  const clean = token.toLowerCase().replace(/[^a-z]/g, '');
  if (clean.length < 4) return clean;
  return clean
    .replace(/^kn/, 'n')
    .replace(/^wr/, 'r')
    .replace(/^ph/, 'f')
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/y/g, 'i')
    .replace(/z/g, 's')
    .replace(/[aeiou]+/g, 'a')
    .replace(/(.)\1+/g, '$1');
}

function formsCollide(candForms: string[], existingForms: string[]): boolean {
  for (const cf of candForms) {
    const cfToks = cf.split(' ').filter(Boolean);
    for (const ef of existingForms) {
      if (cf === ef) return true;
      const efToks = ef.split(' ').filter(Boolean);
      if (cfToks.length >= 2 && efToks.length >= 2 && (cf.includes(ef) || ef.includes(cf))) {
        return true;
      }
      // Fuzzy / phonetic match for multi-word names or distinctive surnames (>= 5 chars)
      if (cf.length >= 5 && ef.length >= 5) {
        if (jaroWinklerSimilarity(cf, ef) >= 0.90) return true;
        if (cfToks.length >= 2 && efToks.length >= 2) {
          const cLast = cfToks[cfToks.length - 1];
          const eLast = efToks[efToks.length - 1];
          const cFirst = cfToks[0];
          const eFirst = efToks[0];
          if (
            cLast.length >= 4 &&
            eLast.length >= 4 &&
            !CONFLICT_TITLE_STOPWORDS.has(cLast) &&
            (phoneticNameKey(cLast) === phoneticNameKey(eLast) || jaroWinklerSimilarity(cLast, eLast) >= 0.89) &&
            (cFirst[0] === eFirst[0] || phoneticNameKey(cFirst) === phoneticNameKey(eFirst) || jaroWinklerSimilarity(cFirst, eFirst) >= 0.85)
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function collectCorporateAffiliateForms(seedForms: string[]): { extraForms: string[]; orgMap: Map<string, string> } {
  const orgMap = new Map<string, string>();
  const extraSet = new Set<string>();
  try {
    const orgs = db
      .prepare('SELECT id, name, normalized_name, parent_org_id FROM crm_organizations')
      .all() as { id: string; name: string; normalized_name: string; parent_org_id: string | null }[];
    if (orgs.length === 0) return { extraForms: [], orgMap };
    const byId = new Map(orgs.map((o) => [o.id, o]));
    const childrenByParent = new Map<string, typeof orgs>();
    for (const o of orgs) {
      if (o.parent_org_id) {
        const arr = childrenByParent.get(o.parent_org_id) ?? [];
        arr.push(o);
        childrenByParent.set(o.parent_org_id, arr);
      }
    }
    const matchedIds = new Set<string>();
    for (const o of orgs) {
      if (o.normalized_name && formsCollide(seedForms, [o.normalized_name])) {
        matchedIds.add(o.id);
      }
    }
    // Traverse parent & child corporate affiliates up to 3 hops
    const frontier = [...matchedIds];
    for (let depth = 0; depth < 3 && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const oid of frontier) {
        const cur = byId.get(oid);
        if (!cur) continue;
        if (cur.parent_org_id && !matchedIds.has(cur.parent_org_id)) {
          matchedIds.add(cur.parent_org_id);
          next.push(cur.parent_org_id);
        }
        for (const ch of childrenByParent.get(oid) ?? []) {
          if (!matchedIds.has(ch.id)) {
            matchedIds.add(ch.id);
            next.push(ch.id);
          }
        }
      }
      frontier.splice(0, frontier.length, ...next);
    }
    for (const oid of matchedIds) {
      const o = byId.get(oid);
      if (o && o.normalized_name && !seedForms.includes(o.normalized_name)) {
        extraSet.add(o.normalized_name);
        orgMap.set(o.normalized_name, o.name);
      }
    }
  } catch {
    /* crm_organizations may not exist on legacy pre-011 DBs */
  }
  return { extraForms: [...extraSet], orgMap };
}

/**
 * Firm-Wide Blind Conflict Check (FLSC Model Code r. 3.4-1 / MacDonald Estate v. Martin).
 *
 * Searches across:
 * 1. ALL firm matters (`matter_parties`), redacting details into a blind collision alert whenever
 *    the caller has no access or is `screened_out` on the colliding matter (preventing ethical-wall leaks).
 * 2. ALL CRM leads (`crm_leads` + linked `crm_contacts`), including `declined` prospects permanently
 *    retained in the firm-wide conflict index.
 * 3. Corporate parent/subsidiary affiliate trees (`crm_organizations.parent_org_id`, up to 3 hops).
 */
export function checkMatterConflicts(
  userId: string,
  input: {
    matterId?: string;
    excludeLeadId?: string;
    candidateParties: { role: string; fullName: string; aliases?: string[] }[];
  },
): ConflictCheckResult {
  const ts = now();
  const existingRows = db
    .prepare(
      `SELECT mp.*, m.user_id AS matter_owner_id, m.matter_number, m.title AS matter_title, m.status AS matter_status
       FROM matter_parties mp
       JOIN matters m ON m.id = mp.matter_id
       WHERE (? IS NULL OR m.id <> ?)`,
    )
    .all(input.matterId ?? null, input.matterId ?? null) as any[];

  const allOtherMatters = db
    .prepare(
      `SELECT id, user_id, matter_number, title, status
       FROM matters
       WHERE (? IS NULL OR id <> ?)`,
    )
    .all(input.matterId ?? null, input.matterId ?? null) as any[];

  const leadRows = (() => {
    try {
      return db
        .prepare(
          `SELECT l.id, l.user_id, l.title, l.stage, l.adverse_parties_json, l.converted_matter_id,
                  c.full_name AS contact_name, c.normalized_name AS contact_norm, c.aliases_json AS contact_aliases
           FROM crm_leads l
           LEFT JOIN crm_contacts c ON c.id = l.contact_id
           WHERE (? IS NULL OR l.id <> ?)`,
        )
        .all(input.excludeLeadId ?? null, input.excludeLeadId ?? null) as any[];
    } catch {
      return [];
    }
  })();

  const matches: ConflictMatch[] = [];
  let blindHitCount = 0;

  for (const cand of input.candidateParties) {
    const baseForms = [cand.fullName, ...(cand.aliases ?? [])]
      .map(normalizePartyName)
      .filter((s) => s.length >= 2);
    if (!baseForms.length) continue;

    const { extraForms, orgMap } = collectCorporateAffiliateForms(baseForms);
    const allCandForms = [...baseForms, ...extraForms];
    const matchedMatterIdsForCand = new Set<string>();

    // 1. Check ALL firm matters (with blind ethical-wall redaction when caller lacks access / is screened_out)
    for (const row of existingRows) {
      let rowAliases: string[] = [];
      try {
        const p = JSON.parse(row.aliases_json ?? '[]');
        if (Array.isArray(p)) rowAliases = p.map(String);
      } catch {
        /* empty */
      }
      const existingForms = [String(row.normalized_name ?? ''), ...rowAliases.map(normalizePartyName)].filter(
        (s) => s.length >= 2,
      );

      if (!formsCollide(allCandForms, existingForms)) continue;

      const matchedMatterId = String(row.matter_id);
      matchedMatterIdsForCand.add(matchedMatterId);
      const callerRole = resolveMatterRole(userId, matchedMatterId);
      const canSeeMatter = callerRole !== null;
      const viaAffiliate = !formsCollide(baseForms, existingForms);
      const affiliateLabel = viaAffiliate
        ? [...orgMap.entries()].find(([norm]) => formsCollide([norm], existingForms))?.[1] ?? 'Corporate Affiliate'
        : null;

      if (!canSeeMatter) {
        blindHitCount++;
        matches.push({
          candidateName: cand.fullName,
          candidateRole: cand.role,
          matchedMatterId: 'REDACTED',
          matchedMatterNumber: 'RESTRICTED',
          matchedMatterTitle: 'Restricted Firm Matter (Ethical Wall)',
          matchedPartyName: 'REDACTED',
          matchedPartyRole: 'restricted',
          matchSource: viaAffiliate ? 'crm_org_affiliate' : 'matter_party',
          blindRedacted: true,
          severity: 'conflict_detected',
          reason:
            'Blind firm-wide conflict hit on a restricted/screened firm matter. Do NOT gather further confidential facts; escalate immediately to the firm Conflict Officer under MacDonald Estate v. Martin.',
        });
        recordLegalAudit({
          userId,
          matterId: input.matterId ?? null,
          actor: 'policy',
          action: 'legal:blind_conflict_hit',
          detail: {
            candidateRole: cand.role,
            collidingMatterId: matchedMatterId,
            viaAffiliate,
          },
        });
        continue;
      }

      const adverse = isAdversePair(cand.role, String(row.role));
      matches.push({
        candidateName: cand.fullName,
        candidateRole: cand.role,
        matchedMatterId,
        matchedMatterNumber: String(row.matter_number ?? ''),
        matchedMatterTitle: String(row.matter_title ?? ''),
        matchedPartyName: String(row.full_name),
        matchedPartyRole: String(row.role),
        matchSource: viaAffiliate ? 'crm_org_affiliate' : 'matter_party',
        blindRedacted: false,
        severity: adverse ? 'conflict_detected' : 'potential_match',
        reason: adverse
          ? `Adverse party collision${affiliateLabel ? ` via corporate affiliate (${affiliateLabel})` : ''} with existing matter ${row.matter_number || matchedMatterId} (${row.role}). Review ethical wall / MacDonald Estate obligations before proceeding.`
          : `Same party${affiliateLabel ? ` (via corporate affiliate ${affiliateLabel})` : ''} appears in existing matter ${row.matter_number || matchedMatterId} (${row.role}).`,
      });
    }

    // 1b. Also check firm matters by title (catches newly opened matters before party rows are populated,
    //     while preserving strict blind ethical-wall redaction when caller lacks access / is screened_out).
    for (const om of allOtherMatters) {
      const omId = String(om.id);
      if (matchedMatterIdsForCand.has(omId)) continue;
      const normTitle = normalizePartyName(String(om.title ?? ''));
      if (!titleMatchesCandidate(allCandForms, normTitle)) continue;

      const callerRole = resolveMatterRole(userId, omId);
      const canSeeMatter = callerRole !== null;
      if (!canSeeMatter) {
        blindHitCount++;
        matches.push({
          candidateName: cand.fullName,
          candidateRole: cand.role,
          matchedMatterId: 'REDACTED',
          matchedMatterNumber: 'RESTRICTED',
          matchedMatterTitle: 'Restricted Firm Matter (Ethical Wall)',
          matchedPartyName: 'REDACTED',
          matchedPartyRole: 'restricted',
          matchSource: 'matter_title',
          blindRedacted: true,
          severity: 'conflict_detected',
          reason:
            'Blind firm-wide conflict hit on a restricted/screened firm matter title. Do NOT gather further confidential facts; escalate immediately to the firm Conflict Officer under MacDonald Estate v. Martin.',
        });
        recordLegalAudit({
          userId,
          matterId: input.matterId ?? null,
          actor: 'policy',
          action: 'legal:blind_conflict_hit',
          detail: { candidateRole: cand.role, collidingMatterId: omId, viaTitle: true },
        });
        continue;
      }

      const adverse = ADVERSE_ROLE_RE.test(cand.role);
      matches.push({
        candidateName: cand.fullName,
        candidateRole: cand.role,
        matchedMatterId: omId,
        matchedMatterNumber: String(om.matter_number ?? ''),
        matchedMatterTitle: String(om.title ?? ''),
        matchedPartyName: String(om.title ?? ''),
        matchedPartyRole: 'matter_title',
        matchSource: 'matter_title',
        blindRedacted: false,
        severity: adverse ? 'conflict_detected' : 'potential_match',
        reason: `Candidate "${cand.fullName}" matches existing firm matter "${om.title}" (${om.matter_number || omId}). Verify whether this is a related client file or an adverse conflict.`,
      });
    }

    // 2. Check ALL CRM leads (including DECLINED prospects permanently indexed for conflicts)
    for (const lr of leadRows) {
      if (input.matterId && lr.converted_matter_id === input.matterId) continue;
      const isDeclined = lr.stage === 'declined' || lr.stage === 'closed_lost';
      const leadEntries: { name: string; role: string; norm: string[] }[] = [];

      if (lr.contact_name) {
        let cAliases: string[] = [];
        try {
          const p = JSON.parse(lr.contact_aliases ?? '[]');
          if (Array.isArray(p)) cAliases = p.map(String);
        } catch {
          /* ignore */
        }
        leadEntries.push({
          name: String(lr.contact_name),
          role: 'client',
          norm: [String(lr.contact_norm || normalizePartyName(String(lr.contact_name))), ...cAliases.map(normalizePartyName)].filter(
            (s) => s.length >= 2,
          ),
        });
      }

      try {
        const adv = JSON.parse(lr.adverse_parties_json ?? '[]');
        if (Array.isArray(adv)) {
          for (const a of adv) {
            const fullName = typeof a === 'string' ? a : String(a?.fullName ?? a?.name ?? '');
            const role = typeof a === 'string' ? 'opposing_party' : String(a?.role ?? 'opposing_party');
            const norm = normalizePartyName(fullName);
            if (norm.length >= 2) leadEntries.push({ name: fullName, role, norm: [norm] });
          }
        }
      } catch {
        /* ignore */
      }

      const callerOwnsLead = String(lr.user_id) === userId;
      for (const entry of leadEntries) {
        if (!formsCollide(allCandForms, entry.norm)) continue;
        if (!callerOwnsLead) {
          blindHitCount++;
          matches.push({
            candidateName: cand.fullName,
            candidateRole: cand.role,
            matchedMatterId: 'REDACTED',
            matchedMatterNumber: isDeclined ? 'DECLINED-LEAD' : 'FIRM-LEAD',
            matchedMatterTitle: isDeclined
              ? 'Restricted Declined Firm Inquiry (Conflict Index)'
              : 'Restricted Firm Inquiry (Ethical Wall)',
            matchedPartyName: 'REDACTED',
            matchedPartyRole: 'restricted',
            matchSource: isDeclined ? 'crm_declined_lead' : 'crm_lead',
            blindRedacted: true,
            severity: 'conflict_detected',
            reason: `Blind firm-wide conflict hit against ${isDeclined ? 'a declined prospect inquiry' : 'another lawyer’s active inquiry'}. Escalate to the Conflict Officer before receiving confidential information.`,
          });
          recordLegalAudit({
            userId,
            matterId: input.matterId ?? null,
            actor: 'policy',
            action: 'legal:blind_conflict_hit',
            detail: { collidingLeadId: String(lr.id), isDeclined },
          });
        } else {
          const adverse = isAdversePair(cand.role, entry.role);
          matches.push({
            candidateName: cand.fullName,
            candidateRole: cand.role,
            matchedMatterId: String(lr.id),
            matchedMatterNumber: isDeclined ? 'DECLINED-INQUIRY' : 'CRM-LEAD',
            matchedMatterTitle: String(lr.title ?? 'CRM Inquiry'),
            matchedPartyName: entry.name,
            matchedPartyRole: entry.role,
            matchSource: isDeclined ? 'crm_declined_lead' : 'crm_lead',
            blindRedacted: false,
            severity: adverse || isDeclined ? 'conflict_detected' : 'potential_match',
            reason: isDeclined
              ? `Collision with previously declined inquiry "${lr.title}" (${entry.role}). Verify whether confidential prospective-client information creates a MacDonald Estate disqualification.`
              : `Collision with active CRM inquiry "${lr.title}" (${entry.role}).`,
          });
        }
      }
    }
  }

  const status: ConflictCheckResult['status'] =
    blindHitCount > 0
      ? 'blind_escalated'
      : matches.some((m) => m.severity === 'conflict_detected')
        ? 'conflict_detected'
        : matches.length > 0
          ? 'potential_match'
          : 'clear';

  if (input.matterId && hasMatterPermission(userId, input.matterId, 'write_evidence')) {
    db.prepare('UPDATE matters SET conflict_status=?, conflict_checked_at=?, updated_at=? WHERE id=?').run(
      status,
      ts,
      ts,
      input.matterId,
    );
  }

  recordLegalAudit({
    userId,
    matterId: input.matterId ?? null,
    actor: 'user',
    action: 'legal:conflict_check',
    detail: {
      status,
      blindHitCount,
      candidateCount: input.candidateParties.length,
      matchCount: matches.length,
      matchedMatterIds: [...new Set(matches.filter((m) => !m.blindRedacted).map((m) => m.matchedMatterId))],
    },
  });

  return { status, checkedAt: ts, blindHitCount, matches };
}

// ---------- Append-Only Chain-of-Custody Evidence Storage (0444 + SHA-256) ----------

function toMatterEvidence(row: any): MatterEvidence {
  let pubBan: Record<string, unknown> | null = null;
  if (row.publication_ban_json) {
    try { pubBan = JSON.parse(row.publication_ban_json); } catch { /* empty */ }
  }
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    exhibitLabel: String(row.exhibit_label ?? ''),
    relPath: String(row.rel_path),
    sha256: String(row.sha256),
    mimeType: String(row.mime_type || 'application/octet-stream'),
    byteSize: Number(row.byte_size ?? 0),
    pageCount: typeof row.page_count === 'number' ? row.page_count : null,
    ocrTextPath: row.ocr_text_path ?? null,
    sourceOrigin: (row.source_origin || 'client_provided') as EvidenceSourceOrigin,
    publicationBan: pubBan,
    taintLevel: Number(row.taint_level ?? 0),
    createdAt: Number(row.created_at),
  };
}

export function listMatterEvidence(userId: string, matterId: string): MatterEvidence[] {
  if (!getMatter(userId, matterId)) return [];
  const rows = db.prepare('SELECT * FROM matter_evidence WHERE matter_id=? ORDER BY created_at DESC').all(matterId) as any[];
  return rows.map(toMatterEvidence);
}

export function getMatterEvidence(matterId: string, evidenceId: string): MatterEvidence | null {
  const row = db.prepare('SELECT * FROM matter_evidence WHERE id=? AND matter_id=?').get(evidenceId, matterId) as any;
  return row ? toMatterEvidence(row) : null;
}

/**
 * Persist an original exhibit append-only into `$DATA_DIR/matters/<matterId>/evidence/originals/`
 * with `0444` read-only permissions and SHA-256 chain-of-custody digest.
 */
export async function storeOriginalEvidence(opts: {
  userId: string;
  matterId: string;
  filename: string;
  bytes: Buffer;
  mimeType?: string;
  exhibitLabel?: string;
  sourceOrigin?: EvidenceSourceOrigin;
  publicationBan?: Record<string, unknown> | null;
  ocrText?: string | null;
  pageCount?: number | null;
  taintLevel?: number;
}): Promise<MatterEvidence> {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  ensureMatterDirectories(opts.matterId);

  const id = newId('evi');
  const ts = now();
  const sha = crypto.createHash('sha256').update(opts.bytes).digest('hex');
  const safeBase = path.basename(opts.filename || 'exhibit.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'exhibit.bin';
  let relPath = `evidence/originals/${safeBase}`;
  let absPath = resolveMatterFilePath(opts.matterId, relPath);

  // Append-only: never overwrite an existing original exhibit!
  if (fsSync.existsSync(absPath)) {
    const ext = path.extname(safeBase);
    const stem = ext ? safeBase.slice(0, -ext.length) : safeBase;
    relPath = `evidence/originals/${stem}_${id.slice(-6)}${ext}`;
    absPath = resolveMatterFilePath(opts.matterId, relPath);
  }

  const fh = await fs.open(
    absPath,
    fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.writeFile(opts.bytes);
  } finally {
    await fh.close();
  }
  // Lock down original exhibit read-only (`0444`) for chain-of-custody immutability
  try {
    await fs.chmod(absPath, 0o444);
  } catch { /* ignore on filesystems without POSIX chmod */ }

  let ocrTextPath: string | null = null;
  if (typeof opts.ocrText === 'string' && opts.ocrText.trim()) {
    const ocrRel = `evidence/ocr/${id}_${safeBase}.txt`;
    const ocrAbs = resolveMatterFilePath(opts.matterId, ocrRel);
    await fs.writeFile(ocrAbs, opts.ocrText, { encoding: 'utf8', mode: 0o600 });
    try { await fs.chmod(ocrAbs, 0o444); } catch { /* ignore */ }
    ocrTextPath = ocrRel;
  }

  const sourceOrigin: EvidenceSourceOrigin = opts.sourceOrigin ?? 'client_provided';
  const defaultTaint =
    sourceOrigin === 'opposing_discovery_r30_1' || sourceOrigin === 'crown_disclosure' ? 3 : 0;
  const taintLevel = Math.max(defaultTaint, Number(opts.taintLevel ?? 0));

  db.prepare(
    `INSERT INTO matter_evidence(
       id, matter_id, exhibit_label, rel_path, sha256, mime_type, byte_size, page_count,
       ocr_text_path, source_origin, publication_ban_json, taint_level, created_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    opts.matterId,
    (opts.exhibitLabel ?? '').trim().slice(0, 60),
    relPath,
    sha,
    (opts.mimeType ?? 'application/octet-stream').trim().slice(0, 120),
    opts.bytes.byteLength,
    opts.pageCount ?? null,
    ocrTextPath,
    sourceOrigin,
    opts.publicationBan ? JSON.stringify(opts.publicationBan) : null,
    taintLevel,
    ts,
  );

  recordLegalAudit({
    userId: opts.userId,
    matterId: opts.matterId,
    actor: 'user',
    action: 'legal:evidence_ingested',
    detail: { evidenceId: id, relPath, sha256: sha, byteSize: opts.bytes.byteLength, sourceOrigin, taintLevel },
  });

  return getMatterEvidence(opts.matterId, id)!;
}

/**
 * Stream an original exhibit directly to disk append-only into
 * `$DATA_DIR/matters/<matterId>/evidence/originals/` with `0444` read-only permissions
 * and incremental SHA-256 chain-of-custody hashing (constant memory up to 500+ MB).
 */
export async function storeOriginalEvidenceFromStream(opts: {
  userId: string;
  matterId: string;
  filename: string;
  stream: ReadableStream<Uint8Array>;
  maxBytes: number;
  mimeType?: string;
  exhibitLabel?: string;
  sourceOrigin?: EvidenceSourceOrigin;
  publicationBan?: Record<string, unknown> | null;
  pageCount?: number | null;
  taintLevel?: number;
}): Promise<MatterEvidence> {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  ensureMatterDirectories(opts.matterId);

  const id = newId('evi');
  const ts = now();
  const safeBase =
    path.basename(opts.filename || 'exhibit.bin').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'exhibit.bin';
  let relPath = `evidence/originals/${safeBase}`;
  let absPath = resolveMatterFilePath(opts.matterId, relPath);

  if (fsSync.existsSync(absPath)) {
    const ext = path.extname(safeBase);
    const stem = ext ? safeBase.slice(0, -ext.length) : safeBase;
    relPath = `evidence/originals/${stem}_${id.slice(-6)}${ext}`;
    absPath = resolveMatterFilePath(opts.matterId, relPath);
  }

  const { byteSize, sha256 } = await streamToFile({
    stream: opts.stream,
    destPath: absPath,
    flags: fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_NOFOLLOW,
    mode: 0o600,
    maxBytes: opts.maxBytes,
    computeSha256: true,
  });

  // Lock down original exhibit read-only (`0444`) for chain-of-custody immutability
  try {
    await fs.chmod(absPath, 0o444);
  } catch { /* ignore on filesystems without POSIX chmod */ }

  const sha = sha256 ?? crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');
  const sourceOrigin: EvidenceSourceOrigin = opts.sourceOrigin ?? 'client_provided';
  const defaultTaint =
    sourceOrigin === 'opposing_discovery_r30_1' || sourceOrigin === 'crown_disclosure' ? 3 : 0;
  const taintLevel = Math.max(defaultTaint, Number(opts.taintLevel ?? 0));

  db.prepare(
    `INSERT INTO matter_evidence(
       id, matter_id, exhibit_label, rel_path, sha256, mime_type, byte_size, page_count,
       ocr_text_path, source_origin, publication_ban_json, taint_level, created_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    opts.matterId,
    (opts.exhibitLabel ?? '').trim().slice(0, 60),
    relPath,
    sha,
    (opts.mimeType ?? 'application/octet-stream').trim().slice(0, 120),
    byteSize,
    opts.pageCount ?? null,
    null,
    sourceOrigin,
    opts.publicationBan ? JSON.stringify(opts.publicationBan) : null,
    taintLevel,
    ts,
  );

  recordLegalAudit({
    userId: opts.userId,
    matterId: opts.matterId,
    actor: 'user',
    action: 'legal:evidence_ingested',
    detail: { evidenceId: id, relPath, sha256: sha, byteSize, sourceOrigin, taintLevel },
  });

  return getMatterEvidence(opts.matterId, id)!;
}

export function verifyEvidenceIntegrity(
  matterId: string,
  evidenceId: string,
): { ok: boolean; expectedSha256: string; actualSha256: string | null; error?: string } {
  const ev = getMatterEvidence(matterId, evidenceId);
  if (!ev) return { ok: false, expectedSha256: '', actualSha256: null, error: 'Evidence record not found.' };
  try {
    const abs = resolveMatterFilePath(matterId, ev.relPath);
    const actual = sha256FileSync(abs);
    return {
      ok: actual === ev.sha256,
      expectedSha256: ev.sha256,
      actualSha256: actual,
      ...(actual !== ev.sha256 ? { error: 'SHA-256 chain-of-custody mismatch!' } : {}),
    };
  } catch (e: any) {
    return { ok: false, expectedSha256: ev.sha256, actualSha256: null, error: String(e?.message ?? e) };
  }
}

// ---------- Safe Matter-Scoped Workspace Helpers (for Ethical Wall in run-tools.ts) ----------

export async function listMatterFilesSafe(
  matterId: string,
  subPath?: string,
): Promise<{ path: string; files: { name: string; size: number; modifiedAt: number; isDir: boolean }[] }> {
  const dir = resolveMatterFilePath(matterId, subPath ?? '', { allowEmpty: true });
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: { name: string; size: number; modifiedAt: number; isDir: boolean }[] = [];
  for (const e of entries) {
    if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
    const full = path.join(dir, e.name);
    const st = await fs.lstat(full).catch(() => null);
    if (!st || st.isSymbolicLink()) continue;
    files.push({
      name: e.name,
      size: st.isDirectory() ? 0 : st.size,
      modifiedAt: Math.round(st.mtimeMs),
      isDir: st.isDirectory(),
    });
  }
  files.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  return { path: (subPath ?? '').trim() || '/', files };
}

export async function readMatterFileSafe(
  matterId: string,
  relPath: string,
  maxBytes = 64_000,
): Promise<{ path: string; content: string; truncated: boolean; bytes: number }> {
  const abs = resolveMatterFilePath(matterId, relPath);
  const st = await fs.lstat(abs);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('Target is not a regular file inside this matter.');
  const fh = await fs.open(abs, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
  try {
    const cap = Math.min(200_000, Math.max(1024, maxBytes));
    const toRead = Math.min(st.size, cap);
    const buf = Buffer.allocUnsafe(toRead);
    let off = 0;
    while (off < toRead) {
      const { bytesRead } = await fh.read(buf, off, toRead - off, off);
      if (bytesRead === 0) break;
      off += bytesRead;
    }
    return {
      path: relPath.replace(/\\/g, '/').replace(/^\/+/, ''),
      content: buf.subarray(0, off).toString('utf8'),
      truncated: st.size > cap,
      bytes: st.size,
    };
  } finally {
    await fh.close();
  }
}

export async function saveMatterDraftFileSafe(
  matterId: string,
  filename: string,
  content: string,
): Promise<{ filename: string; path: string }> {
  const cleaned = String(filename ?? 'draft.md').replace(/\\/g, '/').replace(/^\/+/, '').trim() || 'draft.md';
  const normalizedRel = cleaned.includes('/') ? cleaned : `drafts/${cleaned}`;
  if (
    normalizedRel.startsWith('evidence/originals/') ||
    normalizedRel === 'evidence/originals' ||
    normalizedRel.startsWith('evidence/authorities/')
  ) {
    throw new Error('Cannot overwrite immutable evidence/originals or verified evidence/authorities directly.');
  }
  const abs = resolveMatterFilePath(matterId, normalizedRel);
  await fs.mkdir(path.dirname(abs), { recursive: true, mode: 0o700 });
  const fh = await fs.open(
    abs,
    fsSync.constants.O_WRONLY | fsSync.constants.O_CREAT | fsSync.constants.O_TRUNC | fsSync.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.writeFile(content, 'utf8');
  } finally {
    await fh.close();
  }
  return { filename: path.basename(abs), path: normalizedRel };
}

// ---------- Privacy Tier, ZDR & Quebec Law 25 Enforcement ----------

export function isQuebecMatter(matter: Pick<Matter, 'jurisdiction' | 'courtName' | 'metadata'>): boolean {
  const j = (matter.jurisdiction || '').toLowerCase();
  const c = (matter.courtName || '').toLowerCase();
  if (j.startsWith('ca-qc') || j.includes('quebec') || /\bqc\b/.test(j)) return true;
  if (c.includes('quebec') || c.includes('québec') || /\bqccs\b|\bqcca\b|\bqccq\b/.test(c)) return true;
  if (matter.metadata && (matter.metadata.quebecResident === true || matter.metadata.quebecMatter === true)) return true;
  return false;
}

export function isLoopbackRoute(route: Pick<ResolvedModelRoute, 'runtimeId' | 'baseUrl' | 'providerId'>): boolean {
  if (route.runtimeId !== 'direct-api') return false;
  return Boolean(route.baseUrl && isLoopbackUrl(route.baseUrl));
}

function findActiveProviderCredentialRow(userId: string, providerId: string, baseUrl?: string): any | null {
  try {
    if (baseUrl) {
      const exact = db
        .prepare(
          "SELECT * FROM provider_credentials WHERE user_id=? AND provider_id=? AND base_url=? AND status<>'disabled' ORDER BY updated_at DESC LIMIT 1",
        )
        .get(userId, providerId, baseUrl.replace(/\/+$/, '')) as any;
      if (exact) return exact;
    }
    return (
      (db
        .prepare(
          "SELECT * FROM provider_credentials WHERE user_id=? AND provider_id=? AND status<>'disabled' ORDER BY updated_at DESC LIMIT 1",
        )
        .get(userId, providerId) as any) ?? null
    );
  } catch {
    return null;
  }
}

export interface PrivacyRouteDecision {
  allowed: boolean;
  reason?: string;
  disablePromptCache: boolean;
  blockFallbackToCloud: boolean;
}

export function assertPrivacyTierModelRoute(
  userId: string,
  matter: Matter | null,
  route: Pick<ResolvedModelRoute, 'runtimeId' | 'providerId' | 'modelId' | 'baseUrl'>,
): PrivacyRouteDecision {
  const cred = findActiveProviderCredentialRow(userId, route.providerId, route.baseUrl);
  const credDisableCache = Boolean(cred?.disable_prompt_cache);
  const credZdrVerified = Boolean(cred?.zdr_verified);

  if (!matter) {
    return {
      allowed: true,
      disablePromptCache: credDisableCache,
      blockFallbackToCloud: false,
    };
  }

  const local = isLoopbackRoute(route);

  if (matter.privacyTier === 'strict_local') {
    if (route.runtimeId === 'claude-sub' || route.runtimeId === 'codex-sub' || route.runtimeId === 'hermes-legacy') {
      return {
        allowed: false,
        reason: `Matter "${matter.title}" is locked to strict_local privilege tier: CLI subscription runtime (${route.runtimeId}) is blocked. Use a local loopback model (Ollama / vLLM on 127.0.0.1).`,
        disablePromptCache: true,
        blockFallbackToCloud: true,
      };
    }
    if (!local) {
      return {
        allowed: false,
        reason: `Matter "${matter.title}" is locked to strict_local privilege tier: cloud provider "${route.providerId}" (${route.baseUrl || 'remote'}) is blocked. Configure a local loopback endpoint (127.0.0.1 / localhost).`,
        disablePromptCache: true,
        blockFallbackToCloud: true,
      };
    }
    return {
      allowed: true,
      disablePromptCache: true,
      blockFallbackToCloud: true,
    };
  }

  if (matter.privacyTier === 'zero_retention_cloud') {
    if (route.runtimeId === 'claude-sub' || route.runtimeId === 'codex-sub') {
      return {
        allowed: false,
        reason: `Matter "${matter.title}" requires zero_retention_cloud: consumer CLI subscriptions (${route.runtimeId}) do not guarantee zero data retention.`,
        disablePromptCache: true,
        blockFallbackToCloud: false,
      };
    }
    if (!local) {
      if (isQuebecMatter(matter) && !matter.qcLaw25PiaAttestedAt) {
        return {
          allowed: false,
          reason: `Quebec Law 25 cross-border Privacy Impact Assessment (qc_law25_pia_attested_at) must be attested before sending Quebec matter "${matter.title}" to a cloud provider.`,
          disablePromptCache: true,
          blockFallbackToCloud: true,
        };
      }
      if (!credZdrVerified) {
        return {
          allowed: false,
          reason: `Matter "${matter.title}" requires zero_retention_cloud: provider "${route.providerId}" is not marked ZDR-verified (provider_credentials.zdr_verified = 1).`,
          disablePromptCache: true,
          blockFallbackToCloud: false,
        };
      }
    }
    return {
      allowed: true,
      disablePromptCache: local ? true : !credZdrVerified || credDisableCache,
      blockFallbackToCloud: false,
    };
  }

  // standard_cloud: still enforce Quebec Law 25 cross-border PIA & explicit disable_prompt_cache
  if (!local && isQuebecMatter(matter) && !matter.qcLaw25PiaAttestedAt) {
    return {
      allowed: false,
      reason: `Quebec Law 25 cross-border PIA attestation (qc_law25_pia_attested_at) is required before using cloud inference for Quebec matter "${matter.title}".`,
      disablePromptCache: true,
      blockFallbackToCloud: true,
    };
  }

  return {
    allowed: true,
    disablePromptCache: credDisableCache,
    blockFallbackToCloud: false,
  };
}

/**
 * Determine whether Anthropic prompt caching (`cacheControl: { type: 'ephemeral' }`) MUST be omitted
 * for a given run + model route. Safe against missing tables/runs in pure unit tests.
 */
export function shouldDisableAnthropicPromptCache(
  userId: string,
  runId: string,
  route: Pick<ResolvedModelRoute, 'providerId' | 'baseUrl'> & { disablePromptCache?: boolean },
): boolean {
  if (route.disablePromptCache === true) return true;
  try {
    const cred = findActiveProviderCredentialRow(userId, route.providerId, route.baseUrl);
    if (cred?.disable_prompt_cache) return true;
    const matterId = lookupRunMatterId(runId);
    if (!matterId) return false;
    const matter = getMatterById(matterId);
    if (!matter) return false;
    if (matter.privacyTier === 'strict_local') return true;
    if (matter.privacyTier === 'zero_retention_cloud') {
      // On zero_retention_cloud, omit Anthropic cacheControl UNLESS credential has zdr_verified=1 AND disable_prompt_cache=0
      return !cred || !cred.zdr_verified || Boolean(cred.disable_prompt_cache);
    }
    return false;
  } catch {
    return false;
  }
}

const STRICT_LOCAL_BLOCKED_OWN_TOOLS: ReadonlySet<string> = new Set([
  'x_search',
  'request_app_connection',
  'browser_action',
  'browser_screenshot',
  'search_directory',
  'hire_directory_bot',
]);

const ZDR_BLOCKED_OWN_TOOLS: ReadonlySet<string> = new Set([
  'x_search',
]);

export function assertPrivacyTierToolAllowed(
  matter: Matter | null,
  toolName: string,
  opts: { isOwnTool?: boolean; isExternalMcp?: boolean; isLocalMcp?: boolean } = {},
): { allowed: boolean; reason?: string } {
  if (!matter) return { allowed: true };
  const lower = toolName.trim().toLowerCase();
  const upper = toolName.trim().toUpperCase();

  if (matter.privacyTier === 'strict_local') {
    if (STRICT_LOCAL_BLOCKED_OWN_TOOLS.has(lower)) {
      return {
        allowed: false,
        reason: `Tool "${toolName}" is blocked under strict_local privacy tier (external network / cloud grounding forbidden).`,
      };
    }
    if (lower.startsWith('voice_') || lower.includes('realtime_voice')) {
      return {
        allowed: false,
        reason: `Voice cloud tool "${toolName}" is blocked under strict_local privacy tier.`,
      };
    }
    if (opts.isExternalMcp) {
      if (opts.isLocalMcp === false) {
        return {
          allowed: false,
          reason: `Remote cloud MCP tool "${toolName}" is blocked under strict_local privacy tier (only local stdio or loopback HTTP MCP servers are permitted).`,
        };
      }
      return { allowed: true };
    }
    // Block Composio cloud tools (COMPOSIO_* or any non-own non-MCP uppercase app action like GMAIL_*, SLACK_*, GOOGLECALENDAR_*)
    if (upper.startsWith('COMPOSIO_') || (!opts.isOwnTool && !lower.startsWith('mcp__'))) {
      return {
        allowed: false,
        reason: `External app / Composio tool "${toolName}" is blocked under strict_local privacy tier.`,
      };
    }
    return { allowed: true };
  }

  if (matter.privacyTier === 'zero_retention_cloud') {
    if (ZDR_BLOCKED_OWN_TOOLS.has(lower)) {
      return {
        allowed: false,
        reason: `Tool "${toolName}" is blocked under zero_retention_cloud privacy tier (prevents privileged queries leaking to web/X search).`,
      };
    }
  }

  return { allowed: true };
}

export function isSpoolAllowedForMatter(matterId: string | null | undefined): boolean {
  if (!matterId) return true;
  const matter = getMatterById(matterId);
  if (!matter) return false; // Fail-closed when matter ID is unknown
  if (matter.privacyTier === 'strict_local') return false;
  return matter.spoolEnabled;
}

export function isMatterUnderLegalHold(matterId: string | null | undefined): boolean {
  if (!matterId) return false;
  const matter = getMatterById(matterId);
  return Boolean(matter?.legalHold);
}

// ---------- Deemed Undertaking (ON R. 30.1.01), Crown Disclosure & Publication Bans ----------

export function isRestrictedDiscoveryOrigin(origin: EvidenceSourceOrigin | string): boolean {
  return origin === 'opposing_discovery_r30_1' || origin === 'crown_disclosure';
}

export function matterHasRestrictedDiscoveryEvidence(matterId: string): {
  hasOpposingDiscovery: boolean;
  hasCrownDisclosure: boolean;
  hasPublicationBan: boolean;
  restrictedCount: number;
} {
  try {
    const rows = db
      .prepare('SELECT source_origin, publication_ban_json FROM matter_evidence WHERE matter_id=?')
      .all(matterId) as { source_origin: string; publication_ban_json: string | null }[];
    let hasOpposingDiscovery = false;
    let hasCrownDisclosure = false;
    let hasPublicationBan = false;
    let restrictedCount = 0;
    for (const r of rows) {
      if (r.source_origin === 'opposing_discovery_r30_1') {
        hasOpposingDiscovery = true;
        restrictedCount++;
      } else if (r.source_origin === 'crown_disclosure') {
        hasCrownDisclosure = true;
        restrictedCount++;
      }
      if (r.publication_ban_json && r.publication_ban_json.trim() && r.publication_ban_json !== 'null') {
        hasPublicationBan = true;
      }
    }
    try {
      const mountRows = db
        .prepare('SELECT source_origin, publication_ban_json FROM matter_disclosure_mounts WHERE matter_id=?')
        .all(matterId) as { source_origin: string; publication_ban_json: string | null }[];
      for (const m of mountRows) {
        if (m.source_origin === 'opposing_discovery_r30_1') {
          hasOpposingDiscovery = true;
          restrictedCount++;
        } else if (m.source_origin === 'crown_disclosure') {
          hasCrownDisclosure = true;
          restrictedCount++;
        }
        if (m.publication_ban_json && m.publication_ban_json.trim() && m.publication_ban_json !== 'null') {
          hasPublicationBan = true;
        }
      }
    } catch { /* pre-012 DBs */ }
    return { hasOpposingDiscovery, hasCrownDisclosure, hasPublicationBan, restrictedCount };
  } catch {
    return { hasOpposingDiscovery: false, hasCrownDisclosure: false, hasPublicationBan: false, restrictedCount: 0 };
  }
}

export function assertEvidenceExportAllowed(opts: {
  matterId: string;
  evidenceId?: string;
  relPath?: string;
  targetPurpose: 'firm_precedent' | 'skill' | 'eval_fixture' | 'cross_matter' | 'non_local_cloud' | 'same_matter_filing';
}): { allowed: boolean; reason?: string; publicationBan?: Record<string, unknown> | null } {
  let ev: MatterEvidence | null = null;
  if (opts.evidenceId) {
    ev = getMatterEvidence(opts.matterId, opts.evidenceId);
  } else if (opts.relPath) {
    const cleanRel = opts.relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const row = db
      .prepare('SELECT * FROM matter_evidence WHERE matter_id=? AND (rel_path=? OR ocr_text_path=?) LIMIT 1')
      .get(opts.matterId, cleanRel, cleanRel) as any;
    if (row) ev = toMatterEvidence(row);
  }

  if (!ev) return { allowed: true };

  if (opts.targetPurpose !== 'same_matter_filing') {
    if (ev.sourceOrigin === 'opposing_discovery_r30_1') {
      return {
        allowed: false,
        reason:
          'Blocked by Deemed Undertaking Rule (Ontario R. 30.1.01): evidence obtained through opposing-party discovery ' +
          'cannot be exported to Firm Precedent Libraries, skills, eval fixtures, other matters, or non-local clouds.',
        publicationBan: ev.publicationBan,
      };
    }
    if (ev.sourceOrigin === 'crown_disclosure') {
      return {
        allowed: false,
        reason:
          'Blocked by Crown Disclosure / Wagg undertaking restrictions: Crown disclosure cannot leave this local matter ' +
          'or be used in Firm Precedent Libraries, skills, eval fixtures, other matters, or non-local clouds.',
        publicationBan: ev.publicationBan,
      };
    }
    if (ev.publicationBan) {
      return {
        allowed: false,
        reason:
          'Blocked by active Publication Ban metadata (e.g. Criminal Code ss. 486.4/517/539 or YCJA s. 110): ' +
          'cannot export outside the active sealed matter.',
        publicationBan: ev.publicationBan,
      };
    }
  }

  return { allowed: true, publicationBan: ev.publicationBan };
}

export function assertSkillOrPrecedentSafeForMatter(
  matterId: string | null | undefined,
  isFirmPrecedent = false,
): { allowed: boolean; reason?: string } {
  if (!matterId) return { allowed: true };
  const restricted = matterHasRestrictedDiscoveryEvidence(matterId);
  if (restricted.hasCrownDisclosure) {
    return {
      allowed: false,
      reason:
        'Blocked: this matter contains Crown Disclosure (`crown_disclosure`). Creating shared skills or Firm Precedents ' +
        'from a Crown-disclosure matter is strictly prohibited.',
    };
  }
  if (restricted.hasOpposingDiscovery && (isFirmPrecedent || restricted.restrictedCount > 0)) {
    return {
      allowed: false,
      reason:
        'Blocked by Deemed Undertaking Rule (Ontario R. 30.1.01): this matter contains opposing discovery (`opposing_discovery_r30_1`). ' +
        'Exporting matter context into shared skills or Firm Precedents is strictly prohibited.',
    };
  }
  return { allowed: true };
}

// ---------- Deadlines, Time Entries & Filing Checks Persistence ----------

function toMatterDeadline(row: any): MatterDeadline {
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    title: String(row.title),
    ruleRef: String(row.rule_ref ?? ''),
    dueAt: Number(row.due_at),
    status: String(row.status || 'open'),
    routineId: row.routine_id ?? null,
    notes: String(row.notes ?? ''),
    createdAt: Number(row.created_at),
  };
}

export function listMatterDeadlines(userId: string, matterId: string): MatterDeadline[] {
  if (!getMatter(userId, matterId)) return [];
  const rows = db.prepare('SELECT * FROM matter_deadlines WHERE matter_id=? ORDER BY due_at ASC').all(matterId) as any[];
  return rows.map(toMatterDeadline);
}

export function createMatterDeadline(
  userId: string,
  matterId: string,
  input: { title: string; ruleRef?: string; dueAt: number; status?: string; routineId?: string | null; notes?: string },
): MatterDeadline {
  if (!getMatter(userId, matterId)) throw new Error('Matter not found.');
  const id = newId('ddl');
  const ts = now();
  db.prepare(
    'INSERT INTO matter_deadlines(id,matter_id,title,rule_ref,due_at,status,routine_id,notes,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    matterId,
    input.title.trim().slice(0, 200),
    (input.ruleRef ?? '').trim().slice(0, 120),
    Math.round(input.dueAt),
    (input.status ?? 'open').trim().slice(0, 32),
    input.routineId ?? null,
    (input.notes ?? '').trim().slice(0, 2000),
    ts,
  );
  return toMatterDeadline(db.prepare('SELECT * FROM matter_deadlines WHERE id=?').get(id));
}

export function updateMatterDeadline(
  userId: string,
  matterId: string,
  deadlineId: string,
  patch: Partial<{ title: string; ruleRef: string; dueAt: number; status: string; notes: string }>,
): MatterDeadline | null {
  if (!getMatter(userId, matterId)) return null;
  const cur = db.prepare('SELECT * FROM matter_deadlines WHERE id=? AND matter_id=?').get(deadlineId, matterId) as any;
  if (!cur) return null;
  db.prepare('UPDATE matter_deadlines SET title=?, rule_ref=?, due_at=?, status=?, notes=? WHERE id=? AND matter_id=?').run(
    patch.title !== undefined ? patch.title.trim().slice(0, 200) : cur.title,
    patch.ruleRef !== undefined ? patch.ruleRef.trim().slice(0, 120) : cur.rule_ref,
    patch.dueAt !== undefined ? Math.round(patch.dueAt) : cur.due_at,
    patch.status !== undefined ? patch.status.trim().slice(0, 32) : cur.status,
    patch.notes !== undefined ? patch.notes.trim().slice(0, 2000) : cur.notes,
    deadlineId,
    matterId,
  );
  return toMatterDeadline(db.prepare('SELECT * FROM matter_deadlines WHERE id=?').get(deadlineId));
}

export function deleteMatterDeadline(userId: string, matterId: string, deadlineId: string): boolean {
  if (!getMatter(userId, matterId)) return false;
  return db.prepare('DELETE FROM matter_deadlines WHERE id=? AND matter_id=?').run(deadlineId, matterId).changes > 0;
}

/**
 * 1-Click Adjourn Hearing Date Cascade:
 * Shifts or recomputes all open hearing-triggered deadlines when a motion/hearing date moves,
 * preserving completed deadlines and writing an auditable history note on each shifted deadline.
 */
export function adjournMatterHearingDeadlines(
  userId: string,
  matterId: string,
  opts: { oldHearingDate: string; newHearingDate: string; reason?: string },
): {
  ok: true;
  deltaDays: number;
  updatedDeadlines: MatterDeadline[];
  skippedCompletedCount: number;
} {
  const matter = getMatter(userId, matterId);
  if (!matter) throw new Error('Matter not found.');
  const oldMs = Date.parse(`${opts.oldHearingDate.trim()}T00:00:00Z`);
  const newMs = Date.parse(`${opts.newHearingDate.trim()}T00:00:00Z`);
  if (!Number.isFinite(oldMs) || !Number.isFinite(newMs)) {
    throw new Error('oldHearingDate and newHearingDate must be valid YYYY-MM-DD dates.');
  }
  const deltaMs = newMs - oldMs;
  const deltaDays = Math.round(deltaMs / 86_400_000);
  if (deltaDays === 0) {
    throw new Error('New hearing date is the same as the old hearing date.');
  }

  const all = listMatterDeadlines(userId, matter.id);
  const updatedDeadlines: MatterDeadline[] = [];
  let skippedCompletedCount = 0;
  const noteSuffix = `[Adjourned ${opts.oldHearingDate} -> ${opts.newHearingDate} (${deltaDays > 0 ? '+' : ''}${deltaDays}d)${
    opts.reason?.trim() ? `: ${opts.reason.trim()}` : ''
  }]`;

  const updateStmt = db.prepare('UPDATE matter_deadlines SET due_at=?, notes=? WHERE id=? AND matter_id=?');
  db.transaction(() => {
    for (const d of all) {
      if (d.status === 'completed') {
        skippedCompletedCount++;
        continue;
      }
      // Shift open deadlines by exact delta (avoid landing on weekend by stepping back to Friday for backward/filing deadlines)
      const shiftedDt = new Date(d.dueAt + deltaMs);
      const dow = shiftedDt.getUTCDay();
      if (dow === 6) shiftedDt.setUTCDate(shiftedDt.getUTCDate() - 1);
      else if (dow === 0) shiftedDt.setUTCDate(shiftedDt.getUTCDate() - 2);
      const nextDueAt = shiftedDt.getTime();
      const nextNotes = `${d.notes ? `${d.notes} ` : ''}${noteSuffix}`.slice(0, 2000);
      updateStmt.run(nextDueAt, nextNotes, d.id, matter.id);
      const row = db.prepare('SELECT * FROM matter_deadlines WHERE id=?').get(d.id);
      if (row) updatedDeadlines.push(toMatterDeadline(row));
    }
  })();

  recordLegalAudit({
    userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:hearing_adjourned',
    detail: {
      oldHearingDate: opts.oldHearingDate,
      newHearingDate: opts.newHearingDate,
      deltaDays,
      updatedCount: updatedDeadlines.length,
      skippedCompletedCount,
    },
  });

  return { ok: true, deltaDays, updatedDeadlines, skippedCompletedCount };
}

function toMatterTimeEntry(row: any): MatterTimeEntry {
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    userId: String(row.user_id),
    runId: row.run_id ?? null,
    durationMinutes: Number(row.duration_minutes),
    description: String(row.description ?? ''),
    billable: Boolean(row.billable),
    createdAt: Number(row.created_at),
  };
}

export function listMatterTimeEntries(userId: string, matterId: string): MatterTimeEntry[] {
  if (!getMatter(userId, matterId)) return [];
  const rows = db
    .prepare('SELECT * FROM matter_time_entries WHERE matter_id=? AND user_id=? ORDER BY created_at DESC')
    .all(matterId, userId) as any[];
  return rows.map(toMatterTimeEntry);
}

export function addMatterTimeEntry(
  userId: string,
  matterId: string,
  input: { durationMinutes: number; description: string; billable?: boolean; runId?: string | null },
): MatterTimeEntry {
  if (!getMatter(userId, matterId)) throw new Error('Matter not found.');
  const mins = Math.max(1, Math.min(24 * 60, Math.round(input.durationMinutes)));
  const id = newId('tim');
  const ts = now();
  db.prepare(
    'INSERT INTO matter_time_entries(id,matter_id,user_id,run_id,duration_minutes,description,billable,created_at) VALUES (?,?,?,?,?,?,?,?)',
  ).run(id, matterId, userId, input.runId ?? null, mins, input.description.trim().slice(0, 1000), input.billable === false ? 0 : 1, ts);
  return toMatterTimeEntry(db.prepare('SELECT * FROM matter_time_entries WHERE id=?').get(id));
}

export function exportTimeEntriesCsv(matter: Matter, entries: MatterTimeEntry[]): string {
  const esc = (v: string) => `"${v.replace(/"/g, '""')}"`;
  const header = ['Date', 'Matter Number', 'Duration (min)', 'Hours', 'Billable', 'Description'].join(',');
  const rows = entries.map((e) =>
    [
      new Date(e.createdAt).toISOString().slice(0, 10),
      esc(matter.matterNumber || matter.id),
      String(e.durationMinutes),
      (e.durationMinutes / 60).toFixed(2),
      e.billable ? 'Yes' : 'No',
      esc(e.description),
    ].join(','),
  );
  return [header, ...rows].join('\r\n') + '\r\n';
}

function toMatterFilingCheck(row: any): MatterFilingCheck {
  const parseJson = <T,>(raw: string | null | undefined, fallback: T): T => {
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    artifactPath: String(row.artifact_path),
    jurisdiction: String(row.jurisdiction),
    formCode: String(row.form_code ?? ''),
    verdict: row.verdict as FilingCheckVerdict,
    checks: parseJson<FilingCheckItem[]>(row.checks_json, []),
    citationAudit: parseJson<Record<string, unknown>>(row.citation_audit_json, {}),
    quoteAudit: parseJson<Record<string, unknown>>(row.quote_audit_json, {}),
    piiFindings: parseJson(row.pii_findings_json, []),
    attestedByUserAt: typeof row.attested_by_user_at === 'number' ? row.attested_by_user_at : null,
    createdAt: Number(row.created_at),
  };
}

export function listMatterFilingChecks(userId: string, matterId: string): MatterFilingCheck[] {
  if (!getMatter(userId, matterId)) return [];
  const rows = db.prepare('SELECT * FROM matter_filing_checks WHERE matter_id=? ORDER BY created_at DESC').all(matterId) as any[];
  return rows.map(toMatterFilingCheck);
}

export function getMatterFilingCheck(matterId: string, checkId: string): MatterFilingCheck | null {
  const row = db.prepare('SELECT * FROM matter_filing_checks WHERE id=? AND matter_id=?').get(checkId, matterId) as any;
  return row ? toMatterFilingCheck(row) : null;
}

export function saveMatterFilingCheck(input: {
  matterId: string;
  artifactPath: string;
  jurisdiction: string;
  formCode: string;
  verdict: FilingCheckVerdict;
  checks: FilingCheckItem[];
  citationAudit?: Record<string, unknown>;
  quoteAudit?: Record<string, unknown>;
  piiFindings?: { category: string; count: number; locations: { start: number; end: number }[] }[];
}): MatterFilingCheck {
  const id = newId('fck');
  const ts = now();
  db.prepare(
    `INSERT INTO matter_filing_checks(
       id, matter_id, artifact_path, jurisdiction, form_code, verdict,
       checks_json, citation_audit_json, quote_audit_json, pii_findings_json, attested_by_user_at, created_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?)`,
  ).run(
    id,
    input.matterId,
    input.artifactPath,
    input.jurisdiction,
    input.formCode,
    input.verdict,
    JSON.stringify(input.checks),
    JSON.stringify(input.citationAudit ?? {}),
    JSON.stringify(input.quoteAudit ?? {}),
    JSON.stringify(input.piiFindings ?? []),
    ts,
  );
  return getMatterFilingCheck(input.matterId, id)!;
}

export function attestMatterFilingCheck(
  userId: string,
  matterId: string,
  checkId: string,
): { ok: true; check: MatterFilingCheck } | { ok: false; status: number; error: string } {
  if (!getMatter(userId, matterId)) return { ok: false, status: 404, error: 'Matter not found.' };
  const check = getMatterFilingCheck(matterId, checkId);
  if (!check) return { ok: false, status: 404, error: 'Filing check not found.' };
  if (check.verdict === 'block') {
    return {
      ok: false,
      status: 422,
      error: 'Cannot attest a filing check whose verdict is BLOCK. Resolve all blocking validation issues first.',
    };
  }
  const ts = now();
  db.prepare('UPDATE matter_filing_checks SET attested_by_user_at=? WHERE id=? AND matter_id=?').run(ts, checkId, matterId);
  recordLegalAudit({
    userId,
    matterId,
    actor: 'user',
    action: 'legal:filing_check_attested',
    detail: { checkId, artifactPath: check.artifactPath, formCode: check.formCode, verdict: check.verdict },
  });
  return { ok: true, check: getMatterFilingCheck(matterId, checkId)! };
}
