import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { db } from '../db.js';
import { newId } from '../lib/ids.js';
import {
  ensureMatterDirectories,
  getMatter,
  getMatterEvidence,
  getMatterFilingCheck,
  listMatterParties,
  recordLegalAudit,
  resolveMatterFilePath,
} from './matters.js';
import { getJurisdictionRulepack } from './rulepacks.js';
import {
  normalizeCourtSpecForMatter,
  runAssembleAndValidateForMatter,
  runOfflineValidateForMatter,
  serializeFilingCheckForApi,
} from './tools.js';
import type { MatterFilingCheck } from '../types.js';

const execFileAsync = promisify(execFile);

/**
 * Official Fillable Government Court Form Templates + AcroForm PDF / DOCX Flattener.
 *
 * Supports two complementary modes:
 * 1. Built-in Official Form Templates across all 7 rulepacks (Ontario Civil Forms 37A/4D/37B/16B,
 *    Ontario Family Forms 14/14B/14C/6B, BC Forms 32/109, Alberta Forms 27/49, Federal Court 359,
 *    Quebec Demande, US Federal 28 U.S.C. § 1746 Declaration) -> deterministic DOCX + PDF/A-2b.
 * 2. User-uploaded official government AcroForm PDFs or `.docx` templates (from `matter_evidence`)
 *    -> deterministic field inspection, value filling, Ghostscript PDF/A-2b flattening, and
 *    3-layer pre-filing validation gated behind human attestation.
 */

export interface OfficialFormField {
  id: string;
  label: string;
  type: 'text' | 'textarea' | 'date' | 'checkbox' | 'select';
  required?: boolean;
  placeholder?: string;
  options?: string[];
  defaultFromMatter?: 'courtName' | 'courtFileNumber' | 'applicants' | 'respondents' | 'today';
}

export interface OfficialFormTemplate {
  id: string;
  jurisdiction: string;
  formCode: string;
  title: string;
  ruleRef: string;
  documentType: string;
  officialSourceUrl: string;
  description: string;
  fields: OfficialFormField[];
}

export const OFFICIAL_FORM_TEMPLATES: OfficialFormTemplate[] = [
  {
    id: 'on-civil-37a',
    jurisdiction: 'ca-on-scj-civil',
    formCode: '37A',
    title: 'Form 37A — Notice of Motion',
    ruleRef: 'Ont. R. Civ. P. r. 37.06',
    documentType: 'notice_of_motion',
    officialSourceUrl: 'https://ontariocourtforms.on.ca/en/rules-of-civil-procedure-forms/',
    description: 'Formal Notice of Motion specifying hearing date/location, precise relief sought, statutory/rule grounds, and documentary evidence relied on.',
    fields: [
      { id: 'court_location', label: 'Court Hearing Address / Location', type: 'text', required: true, placeholder: '330 University Avenue, Toronto, ON (or Zoom / Case Center)' },
      { id: 'hearing_date', label: 'Hearing Date & Time', type: 'text', required: true, placeholder: 'e.g., March 15, 2027 at 10:00 a.m.' },
      { id: 'moving_party', label: 'Moving Party Name', type: 'text', required: true, defaultFromMatter: 'applicants' },
      { id: 'relief_sought', label: 'The Motion Is For (Orders Sought)', type: 'textarea', required: true, placeholder: '1. An order setting aside / varying...\n2. Costs of this motion on a partial/substantial indemnity basis.' },
      { id: 'grounds', label: 'The Grounds for the Motion Are', type: 'textarea', required: true, placeholder: '1. Rule 37 and Rule 40 of the Rules of Civil Procedure...\n2. Material non-disclosure / change in circumstances...' },
      { id: 'evidence_relied', label: 'Documentary Evidence to Be Used at Hearing', type: 'textarea', required: true, placeholder: '1. The Affidavit of [Name] sworn [Date], and Exhibits attached thereto.\n2. Such further and other material as counsel/party may advise.' },
    ],
  },
  {
    id: 'on-civil-4d',
    jurisdiction: 'ca-on-scj-civil',
    formCode: '4D',
    title: 'Form 4D — Affidavit',
    ruleRef: 'Ont. R. Civ. P. r. 4.06',
    documentType: 'affidavit',
    officialSourceUrl: 'https://ontariocourtforms.on.ca/en/rules-of-civil-procedure-forms/',
    description: 'Sworn/affirmed statement of personal-knowledge facts with official jurat (supports O. Reg. 431/20 remote commissioning).',
    fields: [
      { id: 'deponent_name', label: 'Deponent Full Legal Name', type: 'text', required: true, defaultFromMatter: 'applicants' },
      { id: 'deponent_city', label: 'City & Province of Residence', type: 'text', required: true, placeholder: 'Toronto, Ontario' },
      { id: 'deponent_role', label: 'Role in Proceeding', type: 'text', required: true, placeholder: 'the Moving Party / Respondent in this proceeding' },
      { id: 'remote_commissioning', label: 'Use Remote Commissioning Jurat (O. Reg. 431/20)', type: 'checkbox' },
      { id: 'facts', label: 'Numbered Factual Statements (one paragraph per line — personal knowledge only)', type: 'textarea', required: true, placeholder: 'On [date], I received...\nAttached as Exhibit "A" is a true copy of...' },
    ],
  },
  {
    id: 'on-civil-37b',
    jurisdiction: 'ca-on-scj-civil',
    formCode: '37B',
    title: 'Form 37B — Confirmation of Motion',
    ruleRef: 'Ont. R. Civ. P. r. 37.10.1 (Due 2:00 p.m., 5 days before)',
    documentType: 'confirmation',
    officialSourceUrl: 'https://ontariocourtforms.on.ca/en/rules-of-civil-procedure-forms/',
    description: 'Mandatory Ontario Civil motion confirmation form confirming conferral, time estimate, and materials uploaded to Case Center.',
    fields: [
      { id: 'hearing_date', label: 'Scheduled Motion Date', type: 'date', required: true },
      { id: 'confirmed_by', label: 'Confirmed By (Party / Counsel)', type: 'text', required: true, defaultFromMatter: 'applicants' },
      { id: 'conferred_with_opposing', label: 'Conferred (or attempted to confer) with opposing party/counsel', type: 'checkbox' },
      { id: 'time_estimate', label: 'Estimated Total Hearing Time', type: 'text', required: true, placeholder: 'e.g., 60 minutes total (30 min moving, 30 min responding)' },
      { id: 'issues_remaining', label: 'Specific Issues Proceeding & Specific Materials for Judge', type: 'textarea', required: true, placeholder: '1. Issue to be argued...\n2. Judge should read: Moving Party Motion Record (Tabs 1-4), Factum.' },
    ],
  },
  {
    id: 'on-civil-16b',
    jurisdiction: 'ca-on-scj-civil',
    formCode: '16B',
    title: 'Form 16B — Affidavit of Service',
    ruleRef: 'Ont. R. Civ. P. r. 16.09',
    documentType: 'service_affidavit',
    officialSourceUrl: 'https://ontariocourtforms.on.ca/en/rules-of-civil-procedure-forms/',
    description: 'Sworn proof documenting exactly how, when, and upon whom court documents were served.',
    fields: [
      { id: 'server_name', label: 'Name of Person Who Served Documents', type: 'text', required: true },
      { id: 'served_party', label: 'Party / Lawyer Served', type: 'text', required: true, defaultFromMatter: 'respondents' },
      { id: 'service_date', label: 'Date of Service', type: 'date', required: true, defaultFromMatter: 'today' },
      { id: 'service_method', label: 'Method of Service', type: 'select', required: true, options: ['Email (Rule 16.06.1)', 'Personal Service (Rule 16.02)', 'Courier / Mail (Rule 16.05)', 'Leaving copy at lawyer office'] },
      { id: 'service_address', label: 'Email / Physical Address Used', type: 'text', required: true, placeholder: 'counsel@firm.example or street address' },
      { id: 'documents_served', label: 'Exact List of Documents Served', type: 'textarea', required: true, placeholder: '1. Notice of Motion (Form 37A)\n2. Affidavit of [Name] sworn [Date] with Exhibits A-C' },
    ],
  },
  {
    id: 'on-family-14',
    jurisdiction: 'ca-on-scj-family',
    formCode: '14',
    title: 'Form 14 — Notice of Motion (Family)',
    ruleRef: 'Ont. Family Law Rules r. 14',
    documentType: 'notice_of_motion',
    officialSourceUrl: 'https://ontariocourtforms.on.ca/en/family-law-rules-forms/',
    description: 'Ontario Family Court Notice of Motion with automatic Rule 1.2(1) dual-copy FILING_COPY (redacted) & SERVICE_COPY generation.',
    fields: [
      { id: 'hearing_date', label: 'Motion Date & Time', type: 'text', required: true, placeholder: 'e.g., March 20, 2027 at 10:00 a.m.' },
      { id: 'court_location', label: 'Family Court Location', type: 'text', required: true, placeholder: '393 University Avenue, Toronto, ON' },
      { id: 'orders_requested', label: 'Temporary / Procedural Orders Requested', type: 'textarea', required: true, placeholder: '1. Temporary parenting time / disclosure order...' },
      { id: 'evidence_relied', label: 'Forms & Affidavits Relied On', type: 'textarea', required: true, placeholder: 'Form 14A Affidavit sworn [Date], Financial Statement (Form 13/13.1)' },
    ],
  },
  {
    id: 'on-family-14b',
    jurisdiction: 'ca-on-scj-family',
    formCode: '14B',
    title: 'Form 14B — Motion Form (Procedural / Consent)',
    ruleRef: 'Ont. Family Law Rules r. 14(10)',
    documentType: 'procedural_motion',
    officialSourceUrl: 'https://ontariocourtforms.on.ca/en/family-law-rules-forms/',
    description: 'Basket / procedural / uncomplicated / consent Family Court motion form (decided in writing without an oral hearing when eligible).',
    fields: [
      { id: 'on_consent', label: 'This motion is on consent of all parties', type: 'checkbox' },
      { id: 'order_requested', label: 'Order Requested (Precise Wording)', type: 'textarea', required: true, placeholder: '1. Order extending time to file responding affidavit to [date]...' },
      { id: 'laws_and_rules', label: 'Rules / Statutory Authority Relied On', type: 'text', required: true, placeholder: 'Family Law Rules, O. Reg. 114/99, Rule 14(10) & Rule 3(5)' },
      { id: 'basis', label: 'Brief Procedural Explanation', type: 'textarea', required: true, placeholder: 'Explain concisely why the procedural order is necessary and fair.' },
    ],
  },
  {
    id: 'on-family-14c',
    jurisdiction: 'ca-on-scj-family',
    formCode: '14C',
    title: 'Form 14C — Confirmation of Motion (Family)',
    ruleRef: 'Ont. Family Law Rules r. 14(11) (Due 2:00 p.m., 3 business days before)',
    documentType: 'confirmation',
    officialSourceUrl: 'https://ontariocourtforms.on.ca/en/family-law-rules-forms/',
    description: 'Mandatory Ontario Family motion confirmation form confirming conferral and specific documents for the presiding judge.',
    fields: [
      { id: 'hearing_date', label: 'Scheduled Motion Date', type: 'date', required: true },
      { id: 'conferred', label: 'Conferred / attempted conferral with other party', type: 'checkbox' },
      { id: 'time_estimate', label: 'Estimated Argument Time', type: 'text', required: true, placeholder: '45 minutes total' },
      { id: 'specific_issues', label: 'Issues Proceeding & Judge Reading List', type: 'textarea', required: true, placeholder: 'Issues: ...\nJudge reading list: Form 14, Form 14A Affidavit...' },
    ],
  },
  {
    id: 'on-family-6b',
    jurisdiction: 'ca-on-scj-family',
    formCode: '6B',
    title: 'Form 6B — Affidavit of Service (Family)',
    ruleRef: 'Ont. Family Law Rules r. 6 (Non-party adult required for special service)',
    documentType: 'service_affidavit',
    officialSourceUrl: 'https://ontariocourtforms.on.ca/en/family-law-rules-forms/',
    description: 'Sworn Family Court Affidavit of Service including mandatory non-party adult verification for special service.',
    fields: [
      { id: 'server_name', label: 'Full Name of Server (Adult 18+, Non-Party for Special Service)', type: 'text', required: true },
      { id: 'served_party', label: 'Name of Person Served', type: 'text', required: true, defaultFromMatter: 'respondents' },
      { id: 'service_date', label: 'Date Served', type: 'date', required: true, defaultFromMatter: 'today' },
      { id: 'service_method', label: 'Service Method', type: 'select', required: true, options: ['Special Service — Personal Delivery by Adult Non-Party (R. 6(3))', 'Regular Service — Email (R. 6(2))', 'Regular Service — Mail / Courier'] },
      { id: 'documents_served', label: 'Exact Family Forms Served (UNREDACTED SERVICE_COPY)', type: 'textarea', required: true, placeholder: 'Form 14 Notice of Motion, Form 14A Affidavit (SERVICE_COPY)...' },
    ],
  },
  {
    id: 'bc-sc-32',
    jurisdiction: 'ca-bc-sc',
    formCode: '32',
    title: 'Form 32 — Notice of Application (BC Supreme Court)',
    ruleRef: 'BC Supreme Court Civil Rules r. 8-1 (Max 10 pages)',
    documentType: 'notice_of_application',
    officialSourceUrl: 'https://www2.gov.bc.ca/gov/content/justice/courthouse-services/documents-forms-records/court-forms/sup-civil-forms',
    description: 'Mandatory 4-Part BC Supreme Court Notice of Application (Part 1 Orders Sought, Part 2 Factual Basis, Part 3 Legal Basis, Part 4 Material Relied On).',
    fields: [
      { id: 'hearing_date', label: 'Hearing Date, Time & Registry', type: 'text', required: true, placeholder: 'Vancouver Law Courts, 800 Smithe St, [Date] at 9:45 a.m.' },
      { id: 'part1_orders', label: 'Part 1: Order(s) Sought', type: 'textarea', required: true, placeholder: '1. An order pursuant to Rule ...' },
      { id: 'part2_facts', label: 'Part 2: Factual Basis (concise numbered facts)', type: 'textarea', required: true, placeholder: '1. On [date]...' },
      { id: 'part3_law', label: 'Part 3: Legal Basis (rules, statutes & verified authorities)', type: 'textarea', required: true, placeholder: '1. Supreme Court Civil Rules, B.C. Reg. 168/2009, Rule 8-1...' },
      { id: 'part4_material', label: 'Part 4: Material to Be Relied On', type: 'textarea', required: true, placeholder: '1. Affidavit #1 of [Name], made [Date].' },
      { id: 'time_estimate', label: 'Part 5: Time Estimate', type: 'text', required: true, placeholder: '45 minutes (within Chambers jurisdiction)' },
    ],
  },
  {
    id: 'bc-sc-109',
    jurisdiction: 'ca-bc-sc',
    formCode: '109',
    title: 'Form 109 — Affidavit (BC Supreme Court)',
    ruleRef: 'BC Supreme Court Civil Rules r. 22-2',
    documentType: 'affidavit',
    officialSourceUrl: 'https://www2.gov.bc.ca/gov/content/justice/courthouse-services/documents-forms-records/court-forms/sup-civil-forms',
    description: 'BC Form 109 Affidavit with sequential numbering and optional Rule 22-2(6.1) remote video commissioning jurat.',
    fields: [
      { id: 'deponent_name', label: 'Deponent Full Legal Name', type: 'text', required: true, defaultFromMatter: 'applicants' },
      { id: 'affidavit_ordinal', label: 'Affidavit Number (e.g., 1st, 2nd)', type: 'text', required: true, placeholder: '1st' },
      { id: 'remote_commissioning', label: 'Use Remote Video Commissioning Jurat (BC R. 22-2(6.1))', type: 'checkbox' },
      { id: 'facts', label: 'Numbered Factual Paragraphs (personal knowledge)', type: 'textarea', required: true },
    ],
  },
  {
    id: 'ab-kb-27',
    jurisdiction: 'ca-ab-kb',
    formCode: '27',
    title: 'Form 27 — Application (Alberta Court of King’s Bench)',
    ruleRef: 'Alberta Rules of Court, Alta Reg 124/2010 r. 6.3',
    documentType: 'notice_of_application',
    officialSourceUrl: 'https://www.albertacourts.ca/kb/resources/forms',
    description: 'Alberta King’s Bench Application specifying remedy sought, grounds, affidavit material, and 5-day notice warning.',
    fields: [
      { id: 'hearing_details', label: 'Chambers Date, Time & Judicial Centre', type: 'text', required: true, placeholder: 'Calgary / Edmonton Law Courts, [Date] at 10:00 a.m.' },
      { id: 'remedy', label: 'Remedy Claimed or Sought', type: 'textarea', required: true },
      { id: 'grounds', label: 'Grounds for Making This Application', type: 'textarea', required: true },
      { id: 'material', label: 'Material or Evidence to Be Relied On', type: 'textarea', required: true },
      { id: 'applicable_rules', label: 'Applicable Rules & Acts', type: 'text', required: true, placeholder: 'Alberta Rules of Court, Alta Reg 124/2010, Rule 6.3' },
    ],
  },
  {
    id: 'ab-kb-49',
    jurisdiction: 'ca-ab-kb',
    formCode: '49',
    title: 'Form 49 — Affidavit (Alberta Court of King’s Bench)',
    ruleRef: 'Alberta Rules of Court r. 13.19',
    documentType: 'affidavit',
    officialSourceUrl: 'https://www.albertacourts.ca/kb/resources/forms',
    description: 'Alberta Form 49 Affidavit with personal-knowledge declaration and Alberta Commissioner for Oaths jurat.',
    fields: [
      { id: 'deponent_name', label: 'Deponent Full Name', type: 'text', required: true, defaultFromMatter: 'applicants' },
      { id: 'deponent_city', label: 'Municipality in Alberta', type: 'text', required: true, placeholder: 'Calgary, Alberta' },
      { id: 'facts', label: 'Sworn Statement of Facts (one paragraph per line)', type: 'textarea', required: true },
    ],
  },
  {
    id: 'fc-359',
    jurisdiction: 'ca-fc',
    formCode: '359',
    title: 'Form 359 — Notice of Motion (Federal Court)',
    ruleRef: 'Federal Courts Rules, SOR/98-106 r. 359',
    documentType: 'notice_of_motion',
    officialSourceUrl: 'https://www.fct-cf.gc.ca/en/pages/representing-yourself/practice-guides',
    description: 'Federal Court Notice of Motion with mandatory May 7, 2024 AI Declaration and <=30 lines/page typography compliance.',
    fields: [
      { id: 'motion_mode', label: 'Mode of Motion', type: 'select', required: true, options: ['In writing under Rule 369', 'Oral hearing at General Sittings'] },
      { id: 'relief_sought', label: 'Order Sought', type: 'textarea', required: true },
      { id: 'grounds', label: 'Grounds for the Motion', type: 'textarea', required: true },
      { id: 'evidence_relied', label: 'Documentary Evidence (Affidavits & Exhibits)', type: 'textarea', required: true },
    ],
  },
  {
    id: 'qc-cs-demande',
    jurisdiction: 'ca-qc-cs',
    formCode: 'DEMANDE',
    title: 'Demande en cours d’instance (Cour supérieure du Québec)',
    ruleRef: 'Code de procédure civile (C.p.c., art. 101)',
    documentType: 'notice_of_motion',
    officialSourceUrl: 'https://www.quebec.ca/justice-et-etat-civil/systeme-judiciaire/formulaires',
    description: 'Demande structurée avec allégations numérotées, conclusions recherchées et avis de présentation (GNJQ PDF/A).',
    fields: [
      { id: 'district', label: 'District judiciaire', type: 'text', required: true, placeholder: 'Montréal / Québec' },
      { id: 'presentation_date', label: 'Date et salle de présentation', type: 'text', required: true, placeholder: 'Salle 2.16, Palais de justice, le [date] à 9 h 00' },
      { id: 'allegations', label: 'Allégations factuelles numérotées', type: 'textarea', required: true },
      { id: 'conclusions', label: 'Conclusions recherchées (PAR CES MOTIFS, PLAISE AU TRIBUNAL)', type: 'textarea', required: true },
    ],
  },
  {
    id: 'us-fed-1746',
    jurisdiction: 'us-fed-frcp',
    formCode: '28USC1746',
    title: 'Declaration Under Penalty of Perjury (28 U.S.C. § 1746)',
    ruleRef: '28 U.S.C. § 1746 & FRCP Rule 56(c)(4)',
    documentType: 'affidavit',
    officialSourceUrl: 'https://www.uscourts.gov/forms-rules/forms',
    description: 'US Federal unsworn declaration carrying full force of an affidavit without requiring a notary, with FRCP Rule 5.2 PII checks.',
    fields: [
      { id: 'declarant_name', label: 'Declarant Full Legal Name', type: 'text', required: true, defaultFromMatter: 'applicants' },
      { id: 'executed_location', label: 'City & State Executed', type: 'text', required: true, placeholder: 'New York, New York' },
      { id: 'facts', label: 'Numbered Personal-Knowledge Statements (one paragraph per line)', type: 'textarea', required: true },
    ],
  },
  {
    id: 'bc-sc-15',
    jurisdiction: 'ca-bc-sc',
    formCode: '15',
    title: 'Form 15 — Affidavit of Personal Service (BC Supreme Court)',
    ruleRef: 'BC Supreme Court Civil Rules r. 4-6',
    documentType: 'service_affidavit',
    officialSourceUrl: 'https://www2.gov.bc.ca/gov/content/justice/courthouse-services/documents-forms-records/court-forms/sup-civil-forms',
    description: 'Sworn BC Supreme Court proof of personal service identifying server, recipient, exact date/time/location, and documents delivered.',
    fields: [
      { id: 'server_name', label: 'Full Name of Server', type: 'text', required: true },
      { id: 'served_party', label: 'Person Served', type: 'text', required: true, defaultFromMatter: 'respondents' },
      { id: 'service_date', label: 'Date & Time of Service', type: 'text', required: true, defaultFromMatter: 'today' },
      { id: 'service_location', label: 'Exact Location / Method of Service', type: 'text', required: true, placeholder: 'Street address in Vancouver, BC' },
      { id: 'documents_served', label: 'Exact List of Documents Served', type: 'textarea', required: true, placeholder: 'Form 32 Notice of Application, Form 109 Affidavit #1...' },
    ],
  },
  {
    id: 'fc-146a',
    jurisdiction: 'ca-fc',
    formCode: '146A',
    title: 'Form 146A — Affidavit of Service (Federal Court)',
    ruleRef: 'Federal Courts Rules, SOR/98-106 r. 146',
    documentType: 'service_affidavit',
    officialSourceUrl: 'https://www.fct-cf.gc.ca/en/pages/representing-yourself/practice-guides',
    description: 'Sworn Federal Court Affidavit of Service proving delivery of motion records, affidavits, or memoranda under Part 4.',
    fields: [
      { id: 'server_name', label: 'Name of Person Effecting Service', type: 'text', required: true },
      { id: 'served_party', label: 'Party / Counsel Served', type: 'text', required: true, defaultFromMatter: 'respondents' },
      { id: 'service_date', label: 'Date of Service', type: 'date', required: true, defaultFromMatter: 'today' },
      { id: 'service_method', label: 'Method of Service', type: 'select', required: true, options: ['Electronic Service (Rule 141)', 'Personal Service (Rule 128)', 'Registered Mail / Courier (Rule 140)'] },
      { id: 'documents_served', label: 'Documents Served', type: 'textarea', required: true },
    ],
  },
  {
    id: 'ca-criminal-charter-notice',
    jurisdiction: 'ca-criminal',
    formCode: 'FORM1',
    title: 'Form 1 — Notice of Charter / Pre-Trial Application (Criminal)',
    ruleRef: 'Criminal Proceedings Rules (ON) r. 27.04 / Charter ss. 7, 8, 9, 10, 11(b), 24(2)',
    documentType: 'notice_of_motion',
    officialSourceUrl: 'https://laws-lois.justice.gc.ca/eng/regulations/SI-2012-7/',
    description: 'Formal Criminal Pre-Trial / Charter Application with mandatory dual-copy publication-ban redaction support (ss. 486.4/517/539, YCJA s. 110).',
    fields: [
      { id: 'hearing_details', label: 'Court Location & Pre-Trial / Application Hearing Date', type: 'text', required: true, placeholder: '361 University Ave, Toronto, ON — [Date] at 10:00 a.m.' },
      { id: 'charter_sections', label: 'Charter / Criminal Code Sections Invoked', type: 'text', required: true, placeholder: 'Charter ss. 8, 10(b), 11(b) (Jordan), 24(2) (Grant)' },
      { id: 'orders_sought', label: 'Orders / Remedies Sought', type: 'textarea', required: true, placeholder: '1. Declaration that Applicant’s rights under ss. 8 and 10(b) were infringed...\n2. Order excluding evidence pursuant to s. 24(2) / Stay of proceedings under s. 24(1).' },
      { id: 'grounds', label: 'Factual & Legal Grounds (Crown Disclosure & Chronology)', type: 'textarea', required: true },
      { id: 'evidence_relied', label: 'Materials Relied On (Note: Verify Publication Bans & Self-Incrimination Before Swearing Affidavits)', type: 'textarea', required: true },
    ],
  },
  {
    id: 'ca-criminal-service',
    jurisdiction: 'ca-criminal',
    formCode: 'SERVICE',
    title: 'Affidavit / Proof of Service on Crown & Attorneys General (Criminal)',
    ruleRef: 'CPR r. 5.01 & Courts of Justice Act s. 109 (15-day AG Notice)',
    documentType: 'service_affidavit',
    officialSourceUrl: 'https://www.ontariocourts.ca/scj/practice/provincial-practice-directions/criminal/',
    description: 'Proof of service on Crown Attorney’s Office and (where constitutional validity is challenged) the Attorneys General of Canada & Ontario.',
    fields: [
      { id: 'server_name', label: 'Name of Person Serving', type: 'text', required: true },
      { id: 'crown_office', label: 'Crown Attorney Office / AG Recipients Served', type: 'text', required: true, placeholder: 'Crown Attorney’s Office, [Jurisdiction] (and AG Canada / AG Ontario if CJA s. 109)' },
      { id: 'service_date', label: 'Date Served', type: 'date', required: true, defaultFromMatter: 'today' },
      { id: 'documents_served', label: 'Exact Criminal Application Materials Served', type: 'textarea', required: true },
    ],
  },
  {
    id: 'on-small-claims-7a',
    jurisdiction: 'ca-on-small-claims',
    formCode: '7A',
    title: "Form 7A — Plaintiff's Claim (Ontario Small Claims)",
    ruleRef: 'Rules of the Small Claims Court, O. Reg. 258/98 r. 7.01',
    documentType: 'notice_of_application',
    officialSourceUrl: 'https://ontariocourtforms.on.ca/en/rules-of-the-small-claims-court-forms/',
    description: 'Structured Ontario Small Claims Plaintiff’s Claim with chronological factual summary, claim breakdown, and attached contract/invoice list.',
    fields: [
      { id: 'claim_amount', label: 'Total Principal Amount Claimed (CAD)', type: 'text', required: true, placeholder: 'e.g., $14,500.00 (confirm current provincial Small Claims monetary limit)' },
      { id: 'interest_and_costs', label: 'Pre-Judgment Interest & Court Costs Requested', type: 'text', required: true, placeholder: 'Pre-judgment interest under CJA s. 128 + filing & service costs' },
      { id: 'reasons_for_claim', label: 'What Happened (Chronological Facts — Dates, Amounts, Agreements)', type: 'textarea', required: true },
      { id: 'attached_documents', label: 'Supporting Documents Attached (Rule 7.01(2))', type: 'textarea', required: true, placeholder: '1. Signed contract dated...\n2. Unpaid Invoice #... and demand letter' },
    ],
  },
  {
    id: 'on-small-claims-15a',
    jurisdiction: 'ca-on-small-claims',
    formCode: '15A',
    title: 'Form 15A — Notice of Motion and Supporting Affidavit (Small Claims)',
    ruleRef: 'O. Reg. 258/98 r. 15.01 (Serve ≥7 days, file ≥3 days before hearing)',
    documentType: 'affidavit',
    officialSourceUrl: 'https://ontariocourtforms.on.ca/en/rules-of-the-small-claims-court-forms/',
    description: 'Combined Small Claims Notice of Motion & Sworn Supporting Affidavit with Commissioner jurat (O. Reg. 431/20 remote option included).',
    fields: [
      { id: 'deponent_name', label: 'Moving Party / Deponent Name', type: 'text', required: true, defaultFromMatter: 'applicants' },
      { id: 'hearing_details', label: 'Motion Hearing Date, Time & Court Address', type: 'text', required: true, placeholder: '47 Sheppard Ave E, Toronto, ON — [Date] at 10:00 a.m.' },
      { id: 'order_sought', label: 'Order Requested From the Court', type: 'textarea', required: true, placeholder: '1. Order setting aside default judgment / extending time / compelling disclosure...' },
      { id: 'facts', label: 'Sworn Factual Support (one numbered paragraph per line)', type: 'textarea', required: true },
      { id: 'remote_commissioning', label: 'Use Remote Commissioning Jurat (O. Reg. 431/20)', type: 'checkbox' },
    ],
  },
  {
    id: 'on-small-claims-8a',
    jurisdiction: 'ca-on-small-claims',
    formCode: '8A',
    title: 'Form 8A — Affidavit of Service (Ontario Small Claims)',
    ruleRef: 'O. Reg. 258/98 r. 8.09',
    documentType: 'service_affidavit',
    officialSourceUrl: 'https://ontariocourtforms.on.ca/en/rules-of-the-small-claims-court-forms/',
    description: 'Sworn Small Claims proof of service required before noting default or hearing a Form 15A motion.',
    fields: [
      { id: 'server_name', label: 'Name of Person Who Served Documents', type: 'text', required: true },
      { id: 'served_party', label: 'Party Served', type: 'text', required: true, defaultFromMatter: 'respondents' },
      { id: 'service_date', label: 'Date Served', type: 'date', required: true, defaultFromMatter: 'today' },
      { id: 'service_method', label: 'Method of Service', type: 'select', required: true, options: ['Personal Service (Rule 8.02)', 'Email (Rule 8.07.1)', 'Mail / Courier (Rule 8.06)', 'Leaving at place of residence (Rule 8.03)'] },
      { id: 'documents_served', label: 'Exact Documents Served', type: 'textarea', required: true },
    ],
  },
  {
    id: 'on-tribunal-ltb-t2-t6',
    jurisdiction: 'ca-on-tribunals',
    formCode: 'T2',
    title: 'LTB Tenant Application Summary (Form T2 / T6 — Rights & Maintenance)',
    ruleRef: 'Residential Tenancies Act, 2006 ss. 20, 29, 30 & LTB Rule 19',
    documentType: 'notice_of_application',
    officialSourceUrl: 'https://tribunalsontario.ca/ltb/forms-filing-and-fees/',
    description: 'Structured LTB Tenant Rights (T2) / Maintenance (T6) factual schedule and remedy summary ready for Tribunals Ontario Portal upload.',
    fields: [
      { id: 'rental_unit_address', label: 'Rental Unit Address & Monthly Rent', type: 'text', required: true, placeholder: 'Unit 402, 123 Example St, Toronto, ON ($2,100/mo)' },
      { id: 'application_type', label: 'LTB Application Track', type: 'select', required: true, options: ['T2 — Tenant Rights (Harassment / Illegal Entry / Interference)', 'T6 — Maintenance & Disrepair (RTA s. 20)', 'Combined T2 + T6'] },
      { id: 'chronology_and_issues', label: 'Dated Incidents / Maintenance Notices Sent to Landlord', type: 'textarea', required: true },
      { id: 'remedies_requested', label: 'Remedies Requested (Rent Abatement, Repair Order, Out-of-Pocket Costs)', type: 'textarea', required: true },
    ],
  },
  {
    id: 'on-tribunal-hrto-f1',
    jurisdiction: 'ca-on-tribunals',
    formCode: 'HRTO-F1',
    title: 'HRTO Form 1 — Human Rights Application Narrative & Remedies',
    ruleRef: 'Ontario Human Rights Code, R.S.O. 1990, c. H.19 s. 34 (1-year limit)',
    documentType: 'notice_of_application',
    officialSourceUrl: 'https://tribunalsontario.ca/hrto/forms-and-filing/',
    description: 'Structured HRTO Form 1 narrative mapping protected Code grounds, social area, dated events within the 1-year limitation window, and remedies.',
    fields: [
      { id: 'code_grounds', label: 'Protected Human Rights Code Ground(s)', type: 'text', required: true, placeholder: 'e.g., Disability, Family Status, Creed, Race, Sex' },
      { id: 'social_area', label: 'Social Area', type: 'select', required: true, options: ['Employment', 'Housing / Accommodation', 'Services, Goods & Facilities', 'Contracts', 'Vocational Associations'] },
      { id: 'last_incident_date', label: 'Date of Most Recent Incident (verify 1-year s. 34 deadline)', type: 'date', required: true },
      { id: 'factual_narrative', label: 'Chronological Narrative of Discrimination / Failure to Accommodate', type: 'textarea', required: true },
      { id: 'remedies', label: 'Remedies Sought (Monetary, Non-Monetary, Public Interest)', type: 'textarea', required: true },
    ],
  },
  {
    id: 'on-tribunal-cos',
    jurisdiction: 'ca-on-tribunals',
    formCode: 'COS',
    title: 'Certificate of Service (Tribunals Ontario — LTB / HRTO)',
    ruleRef: 'LTB Rule 3 & HRTO Rule 1.18',
    documentType: 'service_affidavit',
    officialSourceUrl: 'https://tribunalsontario.ca/en/tribunals-ontario-portal/',
    description: 'Tribunals Ontario Certificate of Service verifying timely disclosure of hearing evidence (7 days LTB / 45 days HRTO) or applications.',
    fields: [
      { id: 'server_name', label: 'Name of Person Serving', type: 'text', required: true, defaultFromMatter: 'applicants' },
      { id: 'served_party', label: 'Opposing Party / Representative Served', type: 'text', required: true, defaultFromMatter: 'respondents' },
      { id: 'service_date', label: 'Date Delivered', type: 'date', required: true, defaultFromMatter: 'today' },
      { id: 'service_method', label: 'Delivery Method', type: 'select', required: true, options: ['Email (with consent / prior correspondence)', 'Hand Delivery', 'Mail / Courier', 'Tribunals Ontario Portal'] },
      { id: 'documents_served', label: 'Exact Documents & Evidence Tabs Delivered', type: 'textarea', required: true },
    ],
  },
];

function resolveFillFormScript(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'fill_court_form.py'),
    path.resolve(process.cwd(), 'server/src/legal/fill_court_form.py'),
    path.resolve(process.cwd(), 'src/legal/fill_court_form.py'),
  ];
  for (const c of candidates) {
    if (fsSync.existsSync(c)) return c;
  }
  throw new Error('fill_court_form.py helper not found.');
}

export function listOfficialFormTemplates(jurisdiction?: string): OfficialFormTemplate[] {
  const j = jurisdiction?.trim().toLowerCase();
  if (!j) return OFFICIAL_FORM_TEMPLATES;
  const filtered = OFFICIAL_FORM_TEMPLATES.filter((t) => t.jurisdiction.toLowerCase() === j);
  return filtered.length ? filtered : OFFICIAL_FORM_TEMPLATES;
}

export function getOfficialFormTemplate(templateId: string): OfficialFormTemplate | null {
  return OFFICIAL_FORM_TEMPLATES.find((t) => t.id === templateId) ?? null;
}

export interface InspectedFormTemplate {
  ok: true;
  evidenceId: string;
  filename: string;
  format: 'acroform_pdf' | 'docx_template';
  fieldCount: number;
  fields: { id: string; label: string; type: 'text' | 'checkbox' | 'select'; currentValue: string }[];
}

const MAX_FORM_TEMPLATE_BYTES = 50 * 1024 * 1024; // 50 MB safety cap for AcroForm/DOCX inspection & filling

function assertValidFormTemplateFile(absInput: string, isPdf: boolean, isDocx: boolean): void {
  const st = fsSync.statSync(absInput);
  if (!st.isFile()) throw new Error('Uploaded form template is not a regular file.');
  if (st.size > MAX_FORM_TEMPLATE_BYTES) {
    throw new Error('Uploaded form template exceeds the 50 MB form-filling limit.');
  }
  const fd = fsSync.openSync(absInput, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
  try {
    const magic = Buffer.alloc(8);
    const n = fsSync.readSync(fd, magic, 0, 8, 0);
    if (isPdf && (n < 5 || magic.subarray(0, 5).toString('ascii') !== '%PDF-')) {
      throw new Error('Uploaded PDF template failed %PDF- magic header verification.');
    }
    if (isDocx && (n < 4 || magic[0] !== 0x50 || magic[1] !== 0x4b || magic[2] !== 0x03 || magic[3] !== 0x04)) {
      throw new Error('Uploaded DOCX template failed ZIP/OOXML magic header verification.');
    }
  } finally {
    fsSync.closeSync(fd);
  }
}

export async function inspectMatterFormTemplate(
  userId: string,
  matterId: string,
  evidenceId: string,
): Promise<InspectedFormTemplate> {
  const matter = getMatter(userId, matterId);
  if (!matter) throw new Error('Matter not found.');
  const ev = getMatterEvidence(matter.id, evidenceId);
  if (!ev) throw new Error('Template evidence record not found in this matter.');
  const absPath = resolveMatterFilePath(matter.id, ev.relPath);
  const lower = absPath.toLowerCase();
  const isPdf = lower.endsWith('.pdf');
  const isDocx = lower.endsWith('.docx');
  if (!isPdf && !isDocx) {
    throw new Error('Only PDF (AcroForm) and Word (.docx) official form templates can be inspected.');
  }
  assertValidFormTemplateFile(absPath, isPdf, isDocx);

  const script = resolveFillFormScript();
  const { stdout } = await execFileAsync('python3', [script, '--mode', 'inspect', '--input', absPath], {
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  });
  const parsed = JSON.parse(stdout.trim());
  if (!parsed?.ok) throw new Error(parsed?.error || 'Could not inspect official form fields.');

  return {
    ok: true,
    evidenceId: ev.id,
    filename: path.basename(ev.relPath),
    format: parsed.format,
    fieldCount: Number(parsed.fieldCount ?? 0),
    fields: Array.isArray(parsed.fields) ? parsed.fields : [],
  };
}

function buildParagraphsFromOfficialTemplate(
  tpl: OfficialFormTemplate,
  values: Record<string, unknown>,
): { number: number; heading?: string; text: string; knowledgeBasis: 'personal' | 'submission' }[] {
  const isAff = tpl.documentType === 'affidavit' || tpl.documentType === 'service_affidavit';
  const basis: 'personal' | 'submission' = isAff ? 'personal' : 'submission';
  const paras: { number: number; heading?: string; text: string; knowledgeBasis: 'personal' | 'submission' }[] = [];
  let num = 1;

  for (const f of tpl.fields) {
    const raw = values[f.id];
    if (f.type === 'checkbox') {
      const checked = Boolean(raw);
      paras.push({
        number: num++,
        heading: f.label,
        text: `${f.label}: ${checked ? 'YES / CONFIRMED' : 'NO / NOT APPLICABLE'}.`,
        knowledgeBasis: basis,
      });
      continue;
    }
    const text = String(raw ?? '').trim();
    if (!text) continue;
    if (f.type === 'textarea' && text.includes('\n')) {
      const lines = text
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*\d+\.\s*/, '').trim())
        .filter(Boolean);
      lines.forEach((line, idx) => {
        paras.push({
          number: num++,
          heading: idx === 0 ? f.label : undefined,
          text: line,
          knowledgeBasis: basis,
        });
      });
    } else {
      paras.push({
        number: num++,
        heading: f.label,
        text,
        knowledgeBasis: basis,
      });
    }
  }

  if (paras.length === 0) {
    paras.push({
      number: 1,
      heading: tpl.title,
      text: `Official form ${tpl.formCode} (${tpl.ruleRef}) prepared for court filing.`,
      knowledgeBasis: basis,
    });
  }
  return paras;
}

export async function fillOfficialCourtForm(opts: {
  userId: string;
  matterId: string;
  templateId?: string;
  evidenceId?: string;
  title?: string;
  values: Record<string, unknown>;
  aiUsed?: boolean;
}): Promise<{
  ok: true;
  mode: 'builtin_template' | 'acroform_pdf' | 'docx_template';
  filingCheck: ReturnType<typeof serializeFilingCheckForApi>;
  filledFields: string[];
  flattened?: boolean;
  isPdfA?: boolean;
}> {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  ensureMatterDirectories(matter.id);

  // Path A: Built-in Official Government Court Form Template -> full DOCX + PDF/A-2b + 3-layer validator
  if (opts.templateId) {
    const tpl = getOfficialFormTemplate(opts.templateId);
    if (!tpl) throw new Error(`Official form template "${opts.templateId}" not found.`);

    for (const f of tpl.fields) {
      if (f.required && !String(opts.values[f.id] ?? '').trim()) {
        throw new Error(`Required official form field "${f.label}" cannot be empty.`);
      }
    }

    const parties = listMatterParties(opts.userId, matter.id);
    const apps = parties
      .filter((p) => /client|applicant|plaintiff|moving|appellant|petitioner/i.test(p.role))
      .map((p) => p.fullName);
    const resps = parties
      .filter((p) => /respondent|defendant|opposing|crown|accused/i.test(p.role))
      .map((p) => p.fullName);
    const rp = getJurisdictionRulepack(tpl.jurisdiction);

    const paragraphs = buildParagraphsFromOfficialTemplate(tpl, opts.values);
    const isAff = tpl.documentType === 'affidavit' || tpl.documentType === 'service_affidavit';
    const deponentName = isAff
      ? String(
          opts.values.deponent_name ||
            opts.values.server_name ||
            opts.values.declarant_name ||
            apps[0] ||
            'Deponent',
        ).trim()
      : undefined;

    const spec = normalizeCourtSpecForMatter(
      {
        jurisdiction: tpl.jurisdiction,
        formCode: tpl.formCode,
        documentType: tpl.documentType,
        caption: {
          courtName: matter.courtName || rp?.court_name || 'Court',
          courtFileNumber: matter.courtFileNumber || '',
          applicants: apps.length ? apps : ['Applicant / Moving Party'],
          respondents: resps.length ? resps : ['Respondent'],
          title: opts.title?.trim() || `${tpl.title} — ${matter.title}`,
        },
        paragraphs,
        exhibits: [],
        citations: [],
        deponentName,
        juratMode: opts.values.remote_commissioning ? 'remote' : 'in_person',
        aiUsed: opts.aiUsed !== false,
        dualCopy: Boolean(getJurisdictionRulepack(tpl.jurisdiction)?.redaction.dual_copy_required),
      },
      matter,
    );

    const assembled = await runAssembleAndValidateForMatter({
      userId: opts.userId,
      matter,
      rawSpec: spec,
    });

    recordLegalAudit({
      userId: opts.userId,
      matterId: matter.id,
      actor: 'user',
      action: 'legal:official_form_filled',
      detail: {
        mode: 'builtin_template',
        templateId: tpl.id,
        formCode: tpl.formCode,
        filingCheckId: assembled.filingCheck.id,
        verdict: assembled.filingCheck.verdict,
      },
    });

    return {
      ok: true,
      mode: 'builtin_template',
      filingCheck: serializeFilingCheckForApi(assembled.filingCheck),
      filledFields: Object.keys(opts.values).filter((k) => opts.values[k] !== undefined && opts.values[k] !== ''),
      flattened: true,
      isPdfA: true,
    };
  }

  // Path B: User-uploaded Official Government AcroForm PDF or DOCX Template inside `matter_evidence`
  if (!opts.evidenceId) {
    throw new Error('Provide either `templateId` (built-in official form) or `evidenceId` (uploaded PDF/DOCX form).');
  }
  const ev = getMatterEvidence(matter.id, opts.evidenceId);
  if (!ev) throw new Error('Uploaded form template not found in this matter.');

  const absInput = resolveMatterFilePath(matter.id, ev.relPath);
  const isDocx = absInput.toLowerCase().endsWith('.docx');
  const isPdf = absInput.toLowerCase().endsWith('.pdf');
  if (!isDocx && !isPdf) {
    throw new Error('Uploaded template must be a `.pdf` (AcroForm) or `.docx` file.');
  }
  assertValidFormTemplateFile(absInput, isPdf, isDocx);

  const runToken = newId('frm');
  const stem = path
    .basename(ev.relPath, path.extname(ev.relPath))
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 60);
  const outPdfRel = `filings/${stem}_${runToken}_filing_copy.pdf`;
  const outPdfAbs = resolveMatterFilePath(matter.id, outPdfRel);
  const outDocxRel = isDocx ? `filings/${stem}_${runToken}.docx` : null;
  const outDocxAbs = outDocxRel ? resolveMatterFilePath(matter.id, outDocxRel) : null;

  const tmpValuesPath = resolveMatterFilePath(matter.id, `filings/tmp_${runToken}_values.json`);
  await fs.writeFile(tmpValuesPath, JSON.stringify(opts.values ?? {}), { encoding: 'utf8', mode: 0o600 });

  const script = resolveFillFormScript();
  try {
    const cliArgs = isDocx
      ? [
          script,
          '--mode',
          'fill-docx',
          '--input',
          absInput,
          '--output-docx',
          outDocxAbs!,
          '--output-pdf',
          outPdfAbs,
          '--values-json',
          tmpValuesPath,
        ]
      : [
          script,
          '--mode',
          'fill-acroform',
          '--input',
          absInput,
          '--output-pdf',
          outPdfAbs,
          '--values-json',
          tmpValuesPath,
        ];

    const { stdout } = await execFileAsync('python3', cliArgs, {
      timeout: 90_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    });
    const parsed = JSON.parse(stdout.trim());
    if (!parsed?.ok) throw new Error(parsed?.error || 'Could not fill and flatten official form.');

    // Validate the resulting flattened PDF/A artifact through the offline pre-filing validator
    const minimalSpec = normalizeCourtSpecForMatter(
      {
        jurisdiction: matter.jurisdiction,
        formCode: 'OFFICIAL_FORM',
        documentType: 'notice_of_motion',
        caption: {
          courtName: matter.courtName || 'Court',
          courtFileNumber: matter.courtFileNumber || '',
          applicants: ['Moving Party'],
          respondents: ['Responding Party'],
          title: opts.title?.trim() || `Filled Form — ${path.basename(ev.relPath)}`,
        },
        paragraphs: [
          { number: 1, text: `Official government court form filled from ${path.basename(ev.relPath)}.`, knowledgeBasis: 'submission' },
        ],
        aiUsed: opts.aiUsed !== false,
      },
      matter,
    );
    const valRes = await runOfflineValidateForMatter({
      userId: opts.userId,
      matter,
      rawSpec: minimalSpec,
      artifactPath: outPdfRel,
      filingPdfPath: outPdfAbs,
      filingDocxPath: outDocxAbs ?? undefined,
      persistCheck: true,
    });
    if (!valRes.filingCheck) {
      throw new Error('Could not persist official form validation record.');
    }

    const existingQuoteAudit =
      valRes.filingCheck.quoteAudit && typeof valRes.filingCheck.quoteAudit === 'object'
        ? { ...valRes.filingCheck.quoteAudit }
        : {};
    existingQuoteAudit._artifacts = {
      documentTitle: opts.title?.trim() || `Filled Form — ${path.basename(ev.relPath)}`,
      filingPdfRelPath: outPdfRel,
      ...(outDocxRel ? { docxRelPath: outDocxRel } : {}),
      flattened: Boolean(parsed.flattened),
      isPdfA: Boolean(parsed.isPdfA),
      sourceEvidenceId: ev.id,
      filledFields: parsed.filledFields ?? [],
    };
    db.prepare('UPDATE matter_filing_checks SET quote_audit_json=? WHERE id=? AND matter_id=?').run(
      JSON.stringify(existingQuoteAudit),
      valRes.filingCheck.id,
      matter.id,
    );
    const savedCheck: MatterFilingCheck =
      getMatterFilingCheck(matter.id, valRes.filingCheck.id) ?? valRes.filingCheck;

    recordLegalAudit({
      userId: opts.userId,
      matterId: matter.id,
      actor: 'user',
      action: 'legal:official_form_filled',
      detail: {
        mode: isDocx ? 'docx_template' : 'acroform_pdf',
        sourceEvidenceId: ev.id,
        filingCheckId: savedCheck.id,
        filledFieldCount: Array.isArray(parsed.filledFields) ? parsed.filledFields.length : 0,
        flattened: Boolean(parsed.flattened),
        isPdfA: Boolean(parsed.isPdfA),
        verdict: savedCheck.verdict,
      },
    });

    return {
      ok: true,
      mode: isDocx ? 'docx_template' : 'acroform_pdf',
      filingCheck: serializeFilingCheckForApi(savedCheck),
      filledFields: Array.isArray(parsed.filledFields) ? parsed.filledFields : [],
      flattened: Boolean(parsed.flattened),
      isPdfA: Boolean(parsed.isPdfA),
    };
  } catch (err) {
    await fs.unlink(outPdfAbs).catch(() => {});
    if (outDocxAbs) await fs.unlink(outDocxAbs).catch(() => {});
    throw err;
  } finally {
    await fs.unlink(tmpValuesPath).catch(() => {});
  }
}
