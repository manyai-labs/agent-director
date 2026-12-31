/**
 * Multi-User Firm RBAC & MacDonald Estate Ethical-Wall Access Control (`matter_members`).
 *
 * Roles:
 * - `lead_counsel`: full read/write/attest/billing/RBAC management (matter owner defaults here).
 * - `associate`: read/write evidence, drafts, filings, deadlines, citations, time entries, attest & export.
 * - `paralegal`: read/write evidence, OCR, Bates, deadlines, citations, time entries, draft assembly; cannot delete matter or alter RBAC.
 * - `client_viewer`: read-only matter summary/filings view; cannot mutate or manage RBAC.
 * - `screened_out`: HARD ETHICAL WALL DENY (MacDonald Estate v. Martin, [1990] 3 S.C.R. 1235) —
 *   explicitly blocks access to the matter even for firm staff, logging `legal:ethical_wall_access_blocked`.
 */

import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { recordLegalAudit } from './matters.js';

export type MatterMemberRole =
  | 'lead_counsel'
  | 'associate'
  | 'paralegal'
  | 'client_viewer'
  | 'screened_out';

export type MatterPermission =
  | 'read'
  | 'write_evidence'
  | 'draft_filing'
  | 'attest_export'
  | 'manage_billing'
  | 'manage_members'
  | 'delete_matter';

export interface MatterMember {
  id: string;
  matterId: string;
  userId: string | null;
  email: string;
  displayName: string;
  role: MatterMemberRole;
  screenReason: string;
  grantedBy: string;
  createdAt: number;
  updatedAt: number;
}

const ROLE_PERMISSIONS: Record<MatterMemberRole, Set<MatterPermission>> = {
  lead_counsel: new Set([
    'read',
    'write_evidence',
    'draft_filing',
    'attest_export',
    'manage_billing',
    'manage_members',
    'delete_matter',
  ]),
  associate: new Set([
    'read',
    'write_evidence',
    'draft_filing',
    'attest_export',
    'manage_billing',
  ]),
  paralegal: new Set(['read', 'write_evidence', 'draft_filing']),
  client_viewer: new Set(['read']),
  screened_out: new Set(),
};

function toMember(row: any): MatterMember {
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    userId: row.user_id ? String(row.user_id) : null,
    email: String(row.email),
    displayName: String(row.display_name ?? ''),
    role: row.role as MatterMemberRole,
    screenReason: String(row.screen_reason ?? ''),
    grantedBy: String(row.granted_by),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function getUserLowerEmail(userId: string): string | null {
  try {
    const u = db.prepare('SELECT email FROM users WHERE id=?').get(userId) as { email?: string } | undefined;
    return u?.email ? u.email.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a user's effective role on a matter.
 * - Explicit `screened_out` row ALWAYS wins (hard ethical wall).
 * - Matter owner (`matters.user_id === userId`) receives `lead_counsel`.
 * - Active `matter_members` entry matching `user_id` or `lower_email` grants that role.
 * - Otherwise returns `null` (no access).
 */
export function resolveMatterRole(userId: string, matterId: string): MatterMemberRole | null {
  const mRow = db.prepare('SELECT user_id FROM matters WHERE id=?').get(matterId) as
    | { user_id: string }
    | undefined;
  if (!mRow) return null;

  const lowerEmail = getUserLowerEmail(userId);
  let memberRow: any = null;
  try {
    if (lowerEmail) {
      memberRow = db
        .prepare(
          'SELECT * FROM matter_members WHERE matter_id=? AND (user_id=? OR lower_email=?) ORDER BY CASE WHEN role=\'screened_out\' THEN 0 ELSE 1 END LIMIT 1',
        )
        .get(matterId, userId, lowerEmail);
    } else {
      memberRow = db
        .prepare('SELECT * FROM matter_members WHERE matter_id=? AND user_id=? LIMIT 1')
        .get(matterId, userId);
    }
  } catch {
    // Table not yet migrated in isolated minimal test DB
    memberRow = null;
  }

  if (memberRow?.role === 'screened_out') {
    recordLegalAudit({
      userId,
      matterId,
      actor: 'policy',
      action: 'legal:ethical_wall_access_blocked',
      detail: { reason: memberRow.screen_reason || 'Screened out under MacDonald Estate ethical wall' },
    });
    return null;
  }

  if (String(mRow.user_id) === userId) return 'lead_counsel';
  if (memberRow?.role) return memberRow.role as MatterMemberRole;
  return null;
}

export function listPermissionsForRole(role: MatterMemberRole | null): MatterPermission[] {
  if (!role) return [];
  return [...ROLE_PERMISSIONS[role]];
}

export function hasMatterPermission(
  userId: string,
  matterId: string,
  permission: MatterPermission,
): boolean {
  const role = resolveMatterRole(userId, matterId);
  if (!role) return false;
  return ROLE_PERMISSIONS[role].has(permission);
}

/**
 * Route-level RBAC gate.
 * - Returns `404` when the user has no role or is `screened_out` (never leaks matter existence).
 * - Returns `403` (and writes an audit log entry) when an assigned member lacks `permission`.
 */
export function checkMatterAccess(
  userId: string,
  matterId: string,
  permission: MatterPermission,
): { ok: true; role: MatterMemberRole } | { ok: false; status: 403 | 404; error: string } {
  const role = resolveMatterRole(userId, matterId);
  if (!role) {
    return { ok: false, status: 404, error: 'Matter not found.' };
  }
  if (!ROLE_PERMISSIONS[role].has(permission)) {
    recordLegalAudit({
      userId,
      matterId,
      actor: 'policy',
      action: 'legal:rbac_permission_denied',
      detail: { role, requiredPermission: permission },
    });
    return {
      ok: false,
      status: 403,
      error: `Access denied: matter role "${role}" does not permit "${permission}".`,
    };
  }
  return { ok: true, role };
}

export function listAccessibleMatterIdsForUser(userId: string): string[] {
  const lowerEmail = getUserLowerEmail(userId);
  try {
    const rows = (
      lowerEmail
        ? db
            .prepare(
              `SELECT m.id FROM matters m
               WHERE (
                 m.user_id = ?
                 OR EXISTS (
                   SELECT 1 FROM matter_members mm
                   WHERE mm.matter_id = m.id
                     AND (mm.user_id = ? OR mm.lower_email = ?)
                     AND mm.role != 'screened_out'
                 )
               )
               AND NOT EXISTS (
                 SELECT 1 FROM matter_members blk
                 WHERE blk.matter_id = m.id
                   AND (blk.user_id = ? OR blk.lower_email = ?)
                   AND blk.role = 'screened_out'
               )
               ORDER BY m.updated_at DESC`,
            )
            .all(userId, userId, lowerEmail, userId, lowerEmail)
        : db
            .prepare(
              `SELECT m.id FROM matters m
               WHERE (
                 m.user_id = ?
                 OR EXISTS (
                   SELECT 1 FROM matter_members mm
                   WHERE mm.matter_id = m.id AND mm.user_id = ? AND mm.role != 'screened_out'
                 )
               )
               AND NOT EXISTS (
                 SELECT 1 FROM matter_members blk
                 WHERE blk.matter_id = m.id AND blk.user_id = ? AND blk.role = 'screened_out'
               )
               ORDER BY m.updated_at DESC`,
            )
            .all(userId, userId, userId)
    ) as { id: string }[];
    return rows.map((r) => String(r.id));
  } catch {
    const rows = db.prepare('SELECT id FROM matters WHERE user_id=? ORDER BY updated_at DESC').all(userId) as { id: string }[];
    return rows.map((r) => String(r.id));
  }
}

export function listMatterMembers(userId: string, matterId: string): MatterMember[] {
  if (!hasMatterPermission(userId, matterId, 'read')) return [];
  const rows = db
    .prepare('SELECT * FROM matter_members WHERE matter_id=? ORDER BY created_at ASC')
    .all(matterId) as any[];
  return rows.map(toMember);
}

export function upsertMatterMember(opts: {
  actorUserId: string;
  matterId: string;
  email: string;
  displayName?: string;
  role: MatterMemberRole;
  screenReason?: string;
}): MatterMember {
  if (!hasMatterPermission(opts.actorUserId, opts.matterId, 'manage_members')) {
    const err = new Error('Only Lead Counsel may manage matter access lists and ethical walls.');
    (err as any).statusCode = 403;
    throw err;
  }

  const email = opts.email.trim();
  const lowerEmail = email.toLowerCase();
  if (!email || !email.includes('@')) throw new Error('Valid member email address is required.');

  const matchedUser = db
    .prepare('SELECT id, name FROM users WHERE lower(email)=? LIMIT 1')
    .get(lowerEmail) as { id: string; name?: string } | undefined;
  const targetUserId = matchedUser?.id ?? null;
  const displayName = (opts.displayName?.trim() || matchedUser?.name || email.split('@')[0]).slice(0, 120);
  const screenReason = (opts.screenReason ?? '').trim().slice(0, 300);
  const ts = now();

  const existing = db
    .prepare('SELECT * FROM matter_members WHERE matter_id=? AND lower_email=?')
    .get(opts.matterId, lowerEmail) as any;

  let id: string;
  if (existing) {
    id = String(existing.id);
    db.prepare(
      `UPDATE matter_members
       SET user_id=?, email=?, display_name=?, role=?, screen_reason=?, updated_at=?
       WHERE id=?`,
    ).run(targetUserId, email, displayName, opts.role, screenReason, ts, id);
  } else {
    id = newId('mmb');
    db.prepare(
      `INSERT INTO matter_members(
         id, matter_id, user_id, email, lower_email, display_name, role, screen_reason, granted_by, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      opts.matterId,
      targetUserId,
      email,
      lowerEmail,
      displayName,
      opts.role,
      screenReason,
      opts.actorUserId,
      ts,
      ts,
    );
  }

  recordLegalAudit({
    userId: opts.actorUserId,
    matterId: opts.matterId,
    actor: 'user',
    action: opts.role === 'screened_out' ? 'legal:ethical_wall_screened' : 'legal:member_granted',
    detail: { memberId: id, email: lowerEmail, role: opts.role, screenReason },
  });

  return toMember(db.prepare('SELECT * FROM matter_members WHERE id=?').get(id));
}

export function removeMatterMember(opts: {
  actorUserId: string;
  matterId: string;
  memberId: string;
}): { ok: true } {
  if (!hasMatterPermission(opts.actorUserId, opts.matterId, 'manage_members')) {
    const err = new Error('Only Lead Counsel may revoke matter access.');
    (err as any).statusCode = 403;
    throw err;
  }
  const existing = db
    .prepare('SELECT * FROM matter_members WHERE id=? AND matter_id=?')
    .get(opts.memberId, opts.matterId) as any;
  if (!existing) throw new Error('Matter member entry not found.');

  db.prepare('DELETE FROM matter_members WHERE id=? AND matter_id=?').run(opts.memberId, opts.matterId);
  recordLegalAudit({
    userId: opts.actorUserId,
    matterId: opts.matterId,
    actor: 'user',
    action: 'legal:member_revoked',
    detail: { memberId: opts.memberId, email: existing.lower_email, previousRole: existing.role },
  });
  return { ok: true };
}
