import type { JurisdictionSummary, SourceOrigin } from './types-core';

export const MAX_EVIDENCE_BYTES = 500 * 1024 * 1024; // 500 MB streaming upload cap

export const SRL_DISCLAIMER_VERSION = '2026-09-v1';

export const DEFAULT_JURISDICTIONS: JurisdictionSummary[] = [
  {
    id: 'ca-on-scj-civil',
    name: 'Ontario Superior Court of Justice — Civil',
    shortName: 'ON SCJ Civil',
    country: 'CA',
    courtName: 'Ontario Superior Court of Justice',
    rulesCitation: 'R.R.O. 1990, Reg. 194 (Rules of Civil Procedure)',
    aiPracticeDirection: 'Rule 4.06.1(2.1)–(2.2) / O. Reg. 275/26 (Authenticity & Verbatim Quotation Certificate)',
    dualCopyRequired: false,
    portalName: 'Justice Services Online (JSO) & Case Center',
    portalUrl: 'https://www.ontario.ca/page/file-civil-court-documents-online',
    forms: [
      { code: '37A', title: 'Notice of Motion', ruleRef: 'R. 37.06' },
      { code: '4D', title: 'Affidavit', ruleRef: 'R. 4.06' },
      { code: 'FACTUM', title: 'Factum', ruleRef: 'R. 4.06.1' },
      { code: '16B', title: 'Affidavit of Service', ruleRef: 'R. 16.09' },
      { code: '16B.1', title: "Lawyer's Certificate of Service", ruleRef: 'R. 16.09' },
      { code: '37B', title: 'Confirmation of Motion', ruleRef: 'R. 37.10.1' },
    ],
  },
  {
    id: 'ca-on-scj-family',
    name: 'Ontario Superior / Court of Justice — Family',
    shortName: 'ON Family',
    country: 'CA',
    courtName: 'Ontario Superior Court of Justice (Family Court)',
    rulesCitation: 'O. Reg. 114/99 (Family Law Rules)',
    aiPracticeDirection: 'Rule 1.2(1) Mandatory Dual-Copy Redaction + O. Reg. 275/26 Authenticity Certificate',
    dualCopyRequired: true,
    portalName: 'Justice Services Online — Family Submissions',
    portalUrl: 'https://www.ontario.ca/page/file-family-court-documents-online',
    forms: [
      { code: '14', title: 'Notice of Motion', ruleRef: 'FLR R. 14' },
      { code: '14A', title: 'Affidavit (General)', ruleRef: 'FLR R. 14' },
      { code: '14B', title: 'Motion Form (Procedural / Consent)', ruleRef: 'FLR R. 14' },
      { code: 'FACTUM', title: 'Factum (Long Motion / Summary Judgment)', ruleRef: 'FLR R. 14' },
      { code: '6B', title: 'Affidavit of Service', ruleRef: 'FLR R. 6' },
      { code: '14C', title: 'Confirmation of Motion', ruleRef: 'FLR R. 14(11)' },
    ],
  },
  {
    id: 'ca-fc',
    name: 'Federal Court of Canada',
    shortName: 'Federal Court',
    country: 'CA',
    courtName: 'Federal Court',
    rulesCitation: 'SOR/98-106 (Federal Courts Rules)',
    aiPracticeDirection: 'May 7, 2024 Notice to Parties & Profession — Mandatory First-Paragraph AI Declaration',
    dualCopyRequired: false,
    portalName: 'Federal Court E-Filing Portal',
    portalUrl: 'https://www.fct-cf.gc.ca/en/pages/representing-yourself/e-filing',
    forms: [
      { code: '359', title: 'Notice of Motion', ruleRef: 'FCR R. 359' },
      { code: '80A', title: 'Affidavit', ruleRef: 'FCR R. 80' },
      { code: 'MEMO', title: 'Memorandum of Fact and Law', ruleRef: 'FCR R. 70' },
      { code: '146A', title: 'Affidavit of Service', ruleRef: 'FCR R. 146' },
    ],
  },
  {
    id: 'ca-bc-sc',
    name: 'Supreme Court of British Columbia',
    shortName: 'BC SC',
    country: 'CA',
    courtName: 'Supreme Court of British Columbia',
    rulesCitation: 'B.C. Reg. 168/2009 (Supreme Court Civil Rules)',
    aiPracticeDirection: 'CJC / BC SC AI Guidance & Rule 22-2(6.1) Remote Commissioning',
    dualCopyRequired: false,
    portalName: 'Court Services Online (CSO)',
    portalUrl: 'https://justice.gov.bc.ca/cso/index.do',
    forms: [
      { code: '32', title: 'Notice of Application', ruleRef: 'SCCR R. 8-1' },
      { code: '33', title: 'Application Response', ruleRef: 'SCCR R. 8-1' },
      { code: '109', title: 'Affidavit', ruleRef: 'SCCR R. 22-2' },
      { code: '15', title: 'Affidavit of Personal Service', ruleRef: 'SCCR R. 4-6' },
    ],
  },
  {
    id: 'ca-ab-kb',
    name: "Court of King's Bench of Alberta",
    shortName: 'AB KB',
    country: 'CA',
    courtName: "Court of King's Bench of Alberta",
    rulesCitation: 'Alta Reg 124/2010 (Alberta Rules of Court)',
    aiPracticeDirection: "Alberta Courts AI & Candour Notice + Mandatory PDF/A & Hyperlinked Bookmarks",
    dualCopyRequired: false,
    portalName: "Alberta Court of King's Bench E-Filing",
    portalUrl: 'https://www.albertacourts.ca/kb',
    forms: [
      { code: '27', title: 'Application', ruleRef: 'ARC R. 6.3' },
      { code: '49', title: 'Affidavit', ruleRef: 'ARC R. 13.19' },
      { code: 'BRIEF', title: 'Brief of Law (Special Application)', ruleRef: 'CPN 2' },
    ],
  },
  {
    id: 'ca-qc-cs',
    name: 'Cour supérieure du Québec / Superior Court of Quebec',
    shortName: 'QC CS',
    country: 'CA',
    courtName: 'Cour supérieure du Québec / Superior Court of Quebec',
    rulesCitation: 'CQLR c. C-25.01 (Code de procédure civile)',
    aiPracticeDirection: 'Quebec Superior Court AI Candour Notice + Law 25 (s. 12.1 & s. 17 PIA)',
    dualCopyRequired: false,
    portalName: 'Greffe numérique judiciaire du Québec (GNJQ)',
    portalUrl: 'https://www.quebec.ca/justice-et-etat-civil/systeme-judiciaire',
    forms: [
      { code: 'DEMANDE', title: "Demande en cours d'instance / Motion", ruleRef: 'CPC art. 101' },
      { code: 'SERMENT', title: 'Déclaration sous serment / Sworn Statement', ruleRef: 'CPC art. 105' },
      { code: 'PLAN', title: "Plan d'argumentation / Argumentation Plan", ruleRef: 'R. CSQ' },
      { code: 'SIGNIFICATION', title: 'Attestation de signification / Proof of Service', ruleRef: 'CPC art. 134' },
    ],
  },
  {
    id: 'us-fed-frcp',
    name: 'U.S. Federal District & Appellate Courts (FRCP / FRAP)',
    shortName: 'US Federal',
    country: 'US',
    courtName: 'United States District Court',
    rulesCitation: 'FRCP / FRAP / CM-ECF Electronic Filing Rules',
    aiPracticeDirection: 'ABA Formal Opinion 512 AI Certification + FRCP 5.2 Mandatory PII Redaction',
    dualCopyRequired: false,
    portalName: 'CM/ECF & PACER',
    portalUrl: 'https://pacer.uscourts.gov',
    forms: [
      { code: 'FRCP-7B', title: 'Notice of Motion (FRCP 7(b))', ruleRef: 'FRCP 7(b)' },
      { code: '28USC1746', title: 'Declaration Under Penalty of Perjury (28 U.S.C. § 1746)', ruleRef: '28 U.S.C. § 1746' },
      { code: 'BRIEF', title: 'Memorandum of Law / Brief (FRAP 32(a))', ruleRef: 'FRAP 32(a)' },
      { code: 'CERT-SVC', title: 'Certificate of Service (FRCP 5(d))', ruleRef: 'FRCP 5(d)' },
    ],
  },
  {
    id: 'ca-criminal',
    name: 'Canadian Criminal Courts (Ontario Criminal Proceedings & Charter)',
    shortName: 'CA Criminal',
    country: 'CA',
    courtName: 'Ontario Superior Court of Justice (Criminal)',
    rulesCitation: 'Criminal Code, R.S.C. 1985, c. C-46 & CPR (SI/2012-7)',
    aiPracticeDirection: 'Strict Local Privacy + Crown Disclosure Lock + ss. 486.4/517/539 & YCJA s. 110 Publication Bans',
    dualCopyRequired: true,
    portalName: 'Ontario SCJ Case Center (Criminal)',
    portalUrl: 'https://www.ontariocourts.ca/scj/practice/provincial-practice-directions/criminal/',
    forms: [
      { code: 'FORM1', title: 'Notice of Charter / Pre-Trial Application', ruleRef: 'CPR R. 27.04' },
      { code: 'AFFIDAVIT', title: 'Affidavit in Support of Application', ruleRef: 'CPR R. 6.05' },
      { code: 'FACTUM', title: 'Criminal Application Factum', ruleRef: 'CPR R. 6.06' },
      { code: 'SERVICE', title: 'Proof of Service (Crown / AG)', ruleRef: 'CPR R. 5.01' },
      { code: 'CONFIRM', title: 'Confirmation of Hearing', ruleRef: 'SCJ Criminal PD' },
    ],
  },
  {
    id: 'ca-on-small-claims',
    name: 'Ontario Small Claims Court (O. Reg. 258/98)',
    shortName: 'ON Small Claims',
    country: 'CA',
    courtName: 'Ontario Superior Court of Justice — Small Claims Court',
    rulesCitation: 'O. Reg. 258/98 (Rules of the Small Claims Court)',
    aiPracticeDirection: 'SRL-Friendly Plain Language + CanLII Verification & PII Redaction',
    dualCopyRequired: false,
    portalName: 'Small Claims Court Submissions Online (JSO)',
    portalUrl: 'https://www.ontario.ca/page/file-small-claims-court-documents-online',
    forms: [
      { code: '7A', title: "Plaintiff's Claim", ruleRef: 'SCR R. 7.01' },
      { code: '9A', title: 'Defence', ruleRef: 'SCR R. 9.01' },
      { code: '15A', title: 'Notice of Motion & Supporting Affidavit', ruleRef: 'SCR R. 15.01' },
      { code: '8A', title: 'Affidavit of Service', ruleRef: 'SCR R. 8.09' },
      { code: '15B', title: "Request for Clerk's Order on Consent", ruleRef: 'SCR R. 11.2.01' },
    ],
  },
  {
    id: 'ca-on-tribunals',
    name: 'Ontario Tribunals — LTB & HRTO (Tribunals Ontario)',
    shortName: 'ON LTB/HRTO',
    country: 'CA',
    courtName: 'Tribunals Ontario (LTB / HRTO)',
    rulesCitation: 'RTA (S.O. 2006, c. 17) / Human Rights Code / SPPA',
    aiPracticeDirection: 'Tribunals Ontario 7-Day (LTB) & 45-Day (HRTO) Disclosure + PII Redaction',
    dualCopyRequired: false,
    portalName: 'Tribunals Ontario Portal (TOP)',
    portalUrl: 'https://tribunalsontario.ca/en/tribunals-ontario-portal/',
    forms: [
      { code: 'T2', title: 'LTB Tenant Rights Application (T2)', ruleRef: 'RTA s. 29' },
      { code: 'T6', title: 'LTB Maintenance & Disrepair Application (T6)', ruleRef: 'RTA s. 20' },
      { code: 'HRTO-F1', title: 'HRTO Form 1 — Human Rights Application', ruleRef: 'Code s. 34' },
      { code: 'STATEMENT', title: 'Witness Statement / Narrative of Facts', ruleRef: 'LTB R. 19 / HRTO R. 17' },
      { code: 'COS', title: 'Certificate of Service', ruleRef: 'LTB R. 3 / HRTO R. 1.18' },
    ],
  },
];

export const SOURCE_ORIGIN_META: Record<
  SourceOrigin,
  { label: string; shortLabel: string; restricted: boolean; hint: string }
> = {
  client_provided: {
    label: 'Client Provided',
    shortLabel: 'Client Provided',
    restricted: false,
    hint: 'Originals supplied directly by the client or self-represented party.',
  },
  opposing_discovery_r30_1: {
    label: 'Opposing Discovery (R. 30.1)',
    shortLabel: 'Discovery (R. 30.1)',
    restricted: true,
    hint: 'Subject to Deemed Undertaking (ON R. 30.1.01). Hard-blocked from Precedent Libraries, skills, and cross-matter export.',
  },
  crown_disclosure: {
    label: 'Crown Disclosure',
    shortLabel: 'Crown Disclosure',
    restricted: true,
    hint: 'Stinchcombe disclosure strictly restricted to this proceeding. Blocked from cloud sync and cross-matter reuse.',
  },
  public_record: {
    label: 'Public Record',
    shortLabel: 'Public Record',
    restricted: false,
    hint: 'Publicly filed court records, official CanLII PDFs, or statutory publications.',
  },
};

export function formatJurisdictionLabel(id: string, list: JurisdictionSummary[] = DEFAULT_JURISDICTIONS): string {
  const match = list.find((j) => j.id === id);
  return match ? match.shortName : id;
}

export function isSafeExternalUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}
