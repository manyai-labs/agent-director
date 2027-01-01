/**
 * Ontario Rule 30.03 / Form 30A Affidavit of Documents & Privilege Log Generator (`affidavit-of-documents.ts`).
 *
 * Security & Ethics Invariants:
 * 1. Strictly scoped to a single `matterId` (`getMatter(userId, matterId)`).
 * 2. Auto-classifies matter evidence into:
 *    - Schedule A: Relevant non-privileged documents to produce (with exhibit label, date, description, SHA-256).
 *    - Schedule B: Privileged documents withheld (solicitor-client, litigation, settlement privilege, or statutory
 *      publication ban) — NEVER leaks privileged body text in the Privilege Log!
 *    - Schedule C: Relevant documents formerly in possession/control (supplied via `scheduleCItems`).
 * 3. Exports structured JSON, courtroom `.docx` (`buildSimpleDocxBuffer`), and bilingual-safe WinAnsi `.pdf`.
 */

import path from 'node:path';
import type { MatterEvidence } from '../types.js';
import { listMatterDisclosureMounts } from './disclosure-mounts.js';
import {
  getMatter,
  listMatterEvidence,
  listMatterParties,
  recordLegalAudit,
} from './matters.js';
import { renderWinAnsiPdf, type WinAnsiPdfLine } from './pdf-winansi.js';
import { buildSimpleDocxBuffer } from './precedents-timeline.js';
import { getJurisdictionRulepack } from './rulepacks.js';

export type PrivilegeCategory =
  | 'solicitor_client_privilege'
  | 'litigation_privilege'
  | 'settlement_privilege'
  | 'statutory_publication_ban';

export interface ScheduleAItem {
  itemNo: number;
  evidenceId: string;
  exhibitLabel: string;
  filename: string;
  dateHint: string;
  sourceOrigin: string;
  description: string;
  sha256Short: string;
}

export interface ScheduleBItem {
  itemNo: number;
  evidenceId: string;
  exhibitLabel: string;
  dateHint: string;
  privilegeCategory: PrivilegeCategory;
  privilegeBasis: string;
  genericDescription: string;
}

export interface ScheduleCItem {
  itemNo: number;
  description: string;
  lastKnownCustodian: string;
  whenLostOrTransferred: string;
}

export interface AffidavitOfDocumentsPack {
  matterId: string;
  matterTitle: string;
  courtName: string;
  courtFileNumber: string;
  jurisdiction: string;
  deponentPartyName: string;
  formCode: string;
  generatedAt: string;
  scheduleA: ScheduleAItem[];
  scheduleB: ScheduleBItem[];
  scheduleC: ScheduleCItem[];
  linkedDisclosureMounts: { id: string; label: string; sourceOrigin: string; fileCount: number }[];
  summary: {
    scheduleACount: number;
    scheduleBCount: number;
    scheduleCCount: number;
    linkedMountCount: number;
  };
}

function extractDateHint(text: string, createdAtMs: number): string {
  const m = /\b(19\d{2}|20\d{2})[-_](0[1-9]|1[0-2])[-_](0[1-9]|[12]\d|3[01])\b/.exec(text);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return new Date(createdAtMs).toISOString().slice(0, 10);
}

function detectPrivilegeForEvidence(
  ev: MatterEvidence,
  explicitPrivIds: Map<string, PrivilegeCategory>,
): { category: PrivilegeCategory; basis: string } | null {
  const explicit = explicitPrivIds.get(ev.id);
  if (explicit) {
    return { category: explicit, basis: basisTextForPrivilege(explicit) };
  }
  const probe = `${ev.exhibitLabel || ''} ${path.basename(ev.relPath)}`.toLowerCase();
  if (ev.publicationBan) {
    return {
      category: 'statutory_publication_ban',
      basis: 'Subject to statutory publication ban / sealing order — production restricted per court order.',
    };
  }
  if (/(without[\s_-]?prejudice|settlement[\s_-]?offer|mediation[\s_-]?brief|rule[\s_-]?49)/i.test(probe)) {
    return {
      category: 'settlement_privilege',
      basis: 'Settlement privilege (communications made in furtherance of resolving litigation, without prejudice).',
    };
  }
  if (/(solicitor[\s_-]?client|legal[\s_-]?opinion|retainer|counsel[\s_-]?advice|privileged|lawyer[\s_-]?notes)/i.test(probe)) {
    return {
      category: 'solicitor_client_privilege',
      basis: 'Solicitor-client privilege (confidential communication between client and legal counsel for legal advice).',
    };
  }
  if (/(litigation[\s_-]?priv|work[\s_-]?product|witness[\s_-]?interview|investigator[\s_-]?report|draft[\s_-]?factum)/i.test(probe)) {
    return {
      category: 'litigation_privilege',
      basis: 'Litigation privilege (created for the dominant purpose of existing or contemplated litigation).',
    };
  }
  return null;
}

function basisTextForPrivilege(cat: PrivilegeCategory): string {
  switch (cat) {
    case 'solicitor_client_privilege':
      return 'Solicitor-client privilege (confidential legal advice communication).';
    case 'litigation_privilege':
      return 'Litigation privilege (dominant purpose of litigation / counsel work product).';
    case 'settlement_privilege':
      return 'Settlement privilege (without-prejudice settlement / mediation communication).';
    case 'statutory_publication_ban':
      return 'Statutory publication ban / sealing order restriction.';
  }
}

export function buildAffidavitOfDocuments(opts: {
  userId: string;
  matterId: string;
  deponentPartyName?: string;
  privilegedOverrides?: { evidenceId: string; category: PrivilegeCategory }[];
  scheduleCItems?: { description: string; lastKnownCustodian?: string; whenLostOrTransferred?: string }[];
}): AffidavitOfDocumentsPack {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  const rp = getJurisdictionRulepack(matter.jurisdiction);
  const parties = listMatterParties(opts.userId, matter.id);
  const clientParty = parties.find((p) => /client|plaintiff|applicant|moving|defendant|respondent/i.test(p.role));
  const deponentPartyName = (opts.deponentPartyName || clientParty?.fullName || matter.title).trim();

  const evidence = listMatterEvidence(opts.userId, matter.id);
  const mounts = listMatterDisclosureMounts(opts.userId, matter.id);
  const privMap = new Map<string, PrivilegeCategory>();
  for (const o of opts.privilegedOverrides ?? []) {
    if (o?.evidenceId) privMap.set(o.evidenceId, o.category);
  }

  const scheduleA: ScheduleAItem[] = [];
  const scheduleB: ScheduleBItem[] = [];

  for (const ev of evidence) {
    const filename = path.basename(ev.relPath);
    const dateHint = extractDateHint(`${ev.exhibitLabel || ''} ${filename}`, ev.createdAt);
    const priv = detectPrivilegeForEvidence(ev, privMap);
    if (priv) {
      // NEVER disclose substantive filename secrets or privileged body text on Schedule B!
      const genericDocType = /\.(eml|msg)$/i.test(filename)
        ? 'Confidential correspondence'
        : /\.pdf$/i.test(filename)
          ? 'Confidential PDF document'
          : 'Confidential record';
      scheduleB.push({
        itemNo: scheduleB.length + 1,
        evidenceId: ev.id,
        exhibitLabel: ev.exhibitLabel || `Priv-${scheduleB.length + 1}`,
        dateHint,
        privilegeCategory: priv.category,
        privilegeBasis: priv.basis,
        genericDescription: `${genericDocType} (${priv.category.replace(/_/g, ' ')}) — Ref ${ev.id.slice(-6)}`,
      });
    } else {
      scheduleA.push({
        itemNo: scheduleA.length + 1,
        evidenceId: ev.id,
        exhibitLabel: ev.exhibitLabel || `Doc ${scheduleA.length + 1}`,
        filename,
        dateHint,
        sourceOrigin: ev.sourceOrigin,
        description: `${ev.exhibitLabel ? `${ev.exhibitLabel} — ` : ''}${filename}`,
        sha256Short: ev.sha256.slice(0, 12),
      });
    }
  }

  const scheduleC: ScheduleCItem[] = (opts.scheduleCItems ?? [])
    .filter((c) => c?.description?.trim())
    .map((c, idx) => ({
      itemNo: idx + 1,
      description: c.description.trim().slice(0, 300),
      lastKnownCustodian: (c.lastKnownCustodian || 'Unknown / Third Party').trim().slice(0, 160),
      whenLostOrTransferred: (c.whenLostOrTransferred || 'Prior to litigation').trim().slice(0, 160),
    }));

  const pack: AffidavitOfDocumentsPack = {
    matterId: matter.id,
    matterTitle: matter.title,
    courtName: matter.courtName || rp?.court_name || 'Ontario Superior Court of Justice',
    courtFileNumber: matter.courtFileNumber || '[TO BE ASSIGNED]',
    jurisdiction: matter.jurisdiction,
    deponentPartyName,
    formCode: matter.jurisdiction.startsWith('ca-on') ? '30A' : 'DOC-LIST',
    generatedAt: new Date().toISOString(),
    scheduleA,
    scheduleB,
    scheduleC,
    linkedDisclosureMounts: mounts.map((m) => ({
      id: m.id,
      label: m.label,
      sourceOrigin: m.sourceOrigin,
      fileCount: m.fileCount,
    })),
    summary: {
      scheduleACount: scheduleA.length,
      scheduleBCount: scheduleB.length,
      scheduleCCount: scheduleC.length,
      linkedMountCount: mounts.length,
    },
  };

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:affidavit_of_documents_generated',
    detail: pack.summary,
  });

  return pack;
}

export function exportAffidavitOfDocumentsDocx(pack: AffidavitOfDocumentsPack): Buffer {
  const rows: string[][] = [];
  for (const a of pack.scheduleA) {
    rows.push([
      `Schedule A #${a.itemNo}`,
      a.dateHint,
      a.description,
      `Produce (${a.sourceOrigin}; SHA-256 ${a.sha256Short})`,
    ]);
  }
  for (const b of pack.scheduleB) {
    rows.push([
      `Schedule B #${b.itemNo}`,
      b.dateHint,
      b.genericDescription,
      `OBJECT TO PRODUCE — ${b.privilegeBasis}`,
    ]);
  }
  for (const c of pack.scheduleC) {
    rows.push([
      `Schedule C #${c.itemNo}`,
      c.whenLostOrTransferred,
      c.description,
      `Formerly in possession — Custodian: ${c.lastKnownCustodian}`,
    ]);
  }
  if (rows.length === 0) {
    rows.push(['—', '—', 'No documents catalogued yet', 'Upload matter exhibits to populate Schedules A & B']);
  }
  const subtitle = `Court File No.: ${pack.courtFileNumber} | ${pack.courtName} | Party: ${pack.deponentPartyName} | Schedule A: ${pack.summary.scheduleACount} · Schedule B (Privileged): ${pack.summary.scheduleBCount} · Schedule C: ${pack.summary.scheduleCCount} | UNSWORN DRAFT — LAWYER CERTIFICATE REQUIRED (R. 30.03(4))`;
  return buildSimpleDocxBuffer(
    `FORM ${pack.formCode} — AFFIDAVIT OF DOCUMENTS & PRIVILEGE LOG`,
    subtitle,
    ['Schedule / Item', 'Date', 'Document Description', 'Production / Privilege Basis'],
    rows,
  );
}

export function exportAffidavitOfDocumentsPdf(pack: AffidavitOfDocumentsPack): Buffer {
  const lines: WinAnsiPdfLine[] = [
    { text: `FORM ${pack.formCode} — AFFIDAVIT OF DOCUMENTS & PRIVILEGE LOG`, bold: true, size: 13 },
    { text: `${pack.courtName}  |  Court File No.: ${pack.courtFileNumber}`, size: 10 },
    { text: `Matter: ${pack.matterTitle}  |  Party: ${pack.deponentPartyName}`, size: 10 },
    { text: 'UNSWORN DRAFT — Verify every Schedule B privilege claim & sign Lawyer Certificate (R. 30.03(4))', bold: true, size: 9, colorRgb: [0.6, 0.1, 0.1] },
    { text: '' },
    { text: `SCHEDULE "A" — DOCUMENTS IN POSSESSION, CONTROL OR POWER NOT OBJECTED TO PRODUCE (${pack.scheduleA.length})`, bold: true, size: 10.5 },
  ];
  if (pack.scheduleA.length === 0) {
    lines.push({ text: '  (None recorded)' });
  } else {
    for (const a of pack.scheduleA) {
      lines.push({ text: `  A-${a.itemNo}. [${a.dateHint}] ${a.description} (SHA-256: ${a.sha256Short})` });
    }
  }
  lines.push({ text: '' });
  lines.push({ text: `SCHEDULE "B" — DOCUMENTS OBJECTED TO PRODUCE ON GROUNDS OF PRIVILEGE (${pack.scheduleB.length})`, bold: true, size: 10.5 });
  if (pack.scheduleB.length === 0) {
    lines.push({ text: '  (None claimed)' });
  } else {
    for (const b of pack.scheduleB) {
      lines.push({ text: `  B-${b.itemNo}. [${b.dateHint}] ${b.genericDescription}` });
      lines.push({ text: `       Privilege Basis: ${b.privilegeBasis}`, size: 9 });
    }
  }
  lines.push({ text: '' });
  lines.push({ text: `SCHEDULE "C" — DOCUMENTS FORMERLY IN POSSESSION, CONTROL OR POWER (${pack.scheduleC.length})`, bold: true, size: 10.5 });
  if (pack.scheduleC.length === 0) {
    lines.push({ text: '  (None recorded)' });
  } else {
    for (const c of pack.scheduleC) {
      lines.push({ text: `  C-${c.itemNo}. ${c.description} — Last custodian: ${c.lastKnownCustodian} (${c.whenLostOrTransferred})` });
    }
  }
  lines.push({ text: '' });
  lines.push({ text: 'LAWYER’S CERTIFICATE (Rule 30.03(4)): I certify that I have explained to the deponent the necessity of making full disclosure of all documents relevant to any issue in the action and what kinds of documents are likely to be relevant.', size: 9 });
  lines.push({ text: 'Date: ______________________    Lawyer Signature: ______________________________________', size: 9 });
  return renderWinAnsiPdf(lines, { fallbackTitle: `FORM ${pack.formCode} AFFIDAVIT OF DOCUMENTS` });
}
