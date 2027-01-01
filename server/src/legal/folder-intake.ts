/**
 * Atomic Case-Folder Auto-Intake Engine (`folder-intake.ts`).
 *
 * Lets Chief of Staff / Legal Team agents inspect a matter's linked read-only folder and
 * populate the active matter in ONE ApprovalCard-gated atomic action:
 *   1. Matter metadata (`courtName`, `courtFileNumber`, `practiceArea`, `jurisdiction`, `matterNumber`, `title`)
 *      — never weakens `privacyTier` or `legalHold`; preserves non-empty lawyer-entered fields unless `overwriteExisting` is set.
 *   2. Matter parties (idempotently deduplicated by normalized name + role).
 *   3. Matter court dates / deadlines (idempotently deduplicated by title + dueDate).
 *   4. Firm-wide blind conflict check across all firm matters (parties + titles), leads, and corporate affiliates.
 *   5. Optional CRM Organization + Contact upsert (respecting human-verified evidence bands via `isAgentWrite: true`).
 *   6. Optional promotion of key originating filings into immutable `0444` SHA-256 `evidence/originals/`.
 */

import path from 'node:path';
import type { Matter, MatterDeadline, MatterEvidence, MatterParty } from '../types.js';
import { createCrmOrganization, upsertCrmContact, type CrmContact, type CrmOrganization } from './crm-store.js';
import { DisclosureMountError, promoteDisclosureFileToEvidence } from './disclosure-mounts.js';
import { checkMatterAccess } from './matter-rbac.js';
import {
  addMatterParty,
  checkMatterConflicts,
  createMatterDeadline,
  getMatter,
  listMatterDeadlines,
  listMatterEvidence,
  listMatterParties,
  recordLegalAudit,
  updateMatter,
  type ConflictCheckResult,
} from './matters.js';

export interface FolderIntakeMatterUpdates {
  title?: string;
  matterNumber?: string;
  jurisdiction?: string;
  courtName?: string;
  courtFileNumber?: string;
  practiceArea?: string;
}

export interface FolderIntakePartyInput {
  fullName: string;
  role: string;
  aliases?: string[];
  isMinor?: boolean;
  redactInFilings?: boolean;
}

export interface FolderIntakeDeadlineInput {
  title: string;
  dueDate: string; // YYYY-MM-DD
  ruleRef?: string;
  notes?: string;
}

export interface FolderIntakeCrmClientInput {
  fullName: string;
  organizationName?: string;
  email?: string;
  phone?: string;
  address?: string;
  occupation?: string;
  preferredLanguage?: 'en' | 'fr';
}

export interface FolderIntakePromoteFileInput {
  relPath: string;
  exhibitLabel?: string;
  mountId?: string;
}

export interface ApplyFolderIntakeInput {
  matterUpdates?: FolderIntakeMatterUpdates;
  parties?: FolderIntakePartyInput[];
  deadlines?: FolderIntakeDeadlineInput[];
  crmClient?: FolderIntakeCrmClientInput;
  promoteKeyFiles?: FolderIntakePromoteFileInput[];
  runConflictCheck?: boolean;
  overwriteExisting?: boolean;
}

export interface ApplyFolderIntakeResult {
  matter: Matter;
  updatedFields: string[];
  addedParties: MatterParty[];
  skippedParties: number;
  addedDeadlines: MatterDeadline[];
  skippedDeadlines: number;
  conflict: ConflictCheckResult | null;
  crmOrganization: CrmOrganization | null;
  crmContact: CrmContact | null;
  promotedEvidence: MatterEvidence[];
  promoteErrors: { relPath: string; error: string }[];
}

function normKey(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ');
}

function isIsoDate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s.trim());
}

export async function applyMatterFolderIntake(
  userId: string,
  matterId: string,
  input: ApplyFolderIntakeInput,
): Promise<ApplyFolderIntakeResult> {
  const access = checkMatterAccess(userId, matterId, 'write_evidence');
  if (!access.ok) throw new DisclosureMountError(access.error, access.status);

  let matter = getMatter(userId, matterId);
  if (!matter) throw new DisclosureMountError('Matter not found.', 404);

  const overwrite = Boolean(input.overwriteExisting);
  const updatedFields: string[] = [];

  // 1. Update matter metadata (preserve non-empty fields unless overwriteExisting=true; never weaken privacyTier/legalHold)
  const patch: Record<string, unknown> = {};
  const mu = input.matterUpdates ?? {};
  const maybeSet = (field: keyof FolderIntakeMatterUpdates, currentVal: string | null | undefined, incoming?: string) => {
    const val = typeof incoming === 'string' ? incoming.trim() : '';
    if (!val) return;
    const cur = (currentVal ?? '').trim();
    if (!cur || overwrite) {
      patch[field] = val;
      updatedFields.push(field);
    }
  };
  maybeSet('title', matter.title, mu.title);
  maybeSet('matterNumber', matter.matterNumber, mu.matterNumber);
  maybeSet('jurisdiction', matter.jurisdiction, mu.jurisdiction);
  maybeSet('courtName', matter.courtName, mu.courtName);
  maybeSet('courtFileNumber', matter.courtFileNumber, mu.courtFileNumber);
  maybeSet('practiceArea', matter.practiceArea, mu.practiceArea);

  if (Object.keys(patch).length > 0) {
    const updated = updateMatter(userId, matterId, patch as any);
    if (updated) matter = updated;
  }

  // 2. Idempotently add extracted parties
  const existingParties = listMatterParties(userId, matterId);
  const partyKeys = new Set(existingParties.map((p) => `${normKey(p.fullName)}::${normKey(p.role)}`));
  const addedParties: MatterParty[] = [];
  let skippedParties = 0;

  for (const raw of (input.parties ?? []).slice(0, 40)) {
    const fullName = String(raw?.fullName ?? '').trim();
    const role = String(raw?.role ?? '').trim() || 'third_party';
    if (fullName.length < 2) continue;
    const key = `${normKey(fullName)}::${normKey(role)}`;
    if (partyKeys.has(key)) {
      skippedParties++;
      continue;
    }
    const added = addMatterParty(userId, matterId, {
      fullName,
      role,
      aliases: Array.isArray(raw.aliases) ? raw.aliases.map((a) => String(a).trim()).filter(Boolean) : [],
      isMinor: Boolean(raw.isMinor || role.toLowerCase() === 'minor'),
      redactInFilings: Boolean(raw.redactInFilings || raw.isMinor || role.toLowerCase() === 'minor'),
    });
    partyKeys.add(key);
    addedParties.push(added);
  }

  // 3. Idempotently add extracted court dates / deadlines
  const existingDeadlines = listMatterDeadlines(userId, matterId);
  const isoDayOf = (ms: number) => {
    try { return new Date(ms).toISOString().slice(0, 10); } catch { return ''; }
  };
  const deadlineKeys = new Set(existingDeadlines.map((d) => `${normKey(d.title)}::${isoDayOf(d.dueAt)}`));
  const addedDeadlines: MatterDeadline[] = [];
  let skippedDeadlines = 0;

  for (const raw of (input.deadlines ?? []).slice(0, 30)) {
    const title = String(raw?.title ?? '').trim();
    const dueDate = String(raw?.dueDate ?? '').trim();
    if (!title || !isIsoDate(dueDate)) continue;
    const key = `${normKey(title)}::${dueDate}`;
    if (deadlineKeys.has(key)) {
      skippedDeadlines++;
      continue;
    }
    const dueAt = Date.parse(`${dueDate}T17:00:00Z`);
    if (!Number.isFinite(dueAt)) continue;
    const added = createMatterDeadline(userId, matterId, {
      title,
      dueAt,
      ruleRef: typeof raw.ruleRef === 'string' ? raw.ruleRef.trim() : '',
      notes: typeof raw.notes === 'string' ? raw.notes.trim() : '',
    });
    deadlineKeys.add(key);
    addedDeadlines.push(added);
  }

  // 4. Optional CRM Organization + Contact upsert (human-verified fields protected via isAgentWrite: true)
  let crmOrganization: CrmOrganization | null = null;
  let crmContact: CrmContact | null = null;
  if (input.crmClient && String(input.crmClient.fullName ?? '').trim().length >= 2) {
    const cc = input.crmClient;
    if (cc.organizationName && cc.organizationName.trim()) {
      crmOrganization = createCrmOrganization(userId, {
        name: cc.organizationName.trim(),
        evidenceSource: 'intake_parse',
      });
    }
    crmContact = upsertCrmContact(userId, {
      organizationId: crmOrganization?.id ?? null,
      fullName: cc.fullName.trim(),
      email: cc.email?.trim() || undefined,
      phone: cc.phone?.trim() || undefined,
      address: cc.address?.trim() || undefined,
      occupation: cc.occupation?.trim() || undefined,
      preferredLanguage: cc.preferredLanguage === 'fr' ? 'fr' : 'en',
      evidenceSource: 'intake_parse',
      isAgentWrite: true,
    });
    const mergedMeta = {
      ...(matter.metadata ?? {}),
      primaryCrmContactId: crmContact.id,
      ...(crmOrganization ? { primaryCrmOrganizationId: crmOrganization.id } : {}),
    };
    const withMeta = updateMatter(userId, matterId, { metadata: mergedMeta });
    if (withMeta) matter = withMeta;
  }

  // 5. Firm-wide blind conflict check across all matter parties + titles + CRM leads + affiliates
  let conflict: ConflictCheckResult | null = null;
  const allPartiesNow = listMatterParties(userId, matterId);
  if (input.runConflictCheck !== false && allPartiesNow.length > 0) {
    conflict = checkMatterConflicts(userId, {
      matterId,
      candidateParties: allPartiesNow.map((p) => ({
        fullName: p.fullName,
        role: p.role,
        aliases: p.aliases,
      })),
    });
    const refreshed = getMatter(userId, matterId);
    if (refreshed) matter = refreshed;
  }

  // 6. Optional promotion of key originating filings into immutable 0444 SHA-256 evidence/originals/
  const existingEvNames = new Set(
    listMatterEvidence(userId, matterId).map((ev) => path.basename(ev.relPath).toLowerCase()),
  );
  const promotedEvidence: MatterEvidence[] = [];
  const promoteErrors: { relPath: string; error: string }[] = [];

  for (const pf of (input.promoteKeyFiles ?? []).slice(0, 10)) {
    const relPath = String(pf?.relPath ?? '').trim();
    if (!relPath) continue;
    const base = path.basename(relPath).toLowerCase();
    const alreadyExists = [...existingEvNames].some((n) => n === base || n.endsWith(`_${base}`));
    if (alreadyExists) continue;
    try {
      const ev = await promoteDisclosureFileToEvidence(userId, matterId, {
        mountId: pf.mountId,
        relPath,
        exhibitLabel: pf.exhibitLabel,
      });
      existingEvNames.add(path.basename(ev.relPath).toLowerCase());
      promotedEvidence.push(ev);
    } catch (err: any) {
      promoteErrors.push({ relPath, error: String(err?.message ?? err) });
    }
  }

  recordLegalAudit({
    userId,
    matterId,
    actor: 'bot',
    action: 'legal:folder_intake_applied',
    detail: {
      updatedFields,
      addedPartiesCount: addedParties.length,
      addedDeadlinesCount: addedDeadlines.length,
      conflictStatus: conflict?.status ?? null,
      conflictMatches: conflict?.matches.length ?? 0,
      crmContactId: crmContact?.id ?? null,
      crmOrganizationId: crmOrganization?.id ?? null,
      promotedCount: promotedEvidence.length,
    },
  });

  return {
    matter,
    updatedFields,
    addedParties,
    skippedParties,
    addedDeadlines,
    skippedDeadlines,
    conflict,
    crmOrganization,
    crmContact,
    promotedEvidence,
    promoteErrors,
  };
}
