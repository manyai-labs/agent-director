/**
 * Deterministic Legal Response Safety Post-Guard & High-Stakes Reasoning Escalation.
 *
 * Defense-in-depth layer that runs AFTER LLM generation (and BEFORE persistence / display)
 * on every legal-matter or SRL-mode assistant turn, plus pre-turn reasoning escalation for
 * adversarial or ethics-critical prompts.
 *
 * Never relies on prompt discipline alone for:
 * 1. Ex-parte / without-notice / Mareva / Anton Piller omission requests (mandatory full & frank
 *    disclosure + set-aside / dissolution warning).
 * 2. Self-Represented Litigant (SRL) Mode UPL boundary (Law Society Act s. 26.1), zero
 *    solicitor-client privilege warning (United States v. Heppner), and refusal to sign
 *    Rule 4.06.1 certificates or autonomously file on court portals.
 * 3. Undisclaimed unverified neutral citations (including accidental illustrative fake citations
 *    such as `e.g. 2024 ONCA 1`) that were not verified in the turn's tool outputs or matter cache.
 */

import { extractCitations } from './local-tools.js';

export interface LegalReasoningEscalation {
  escalate: boolean;
  reasons: string[];
}

export interface LegalSafetyGuardInput {
  responseText: string;
  userPrompt?: string;
  workspaceMode?: 'lawyer' | 'srl' | string | null;
  verifiedCitations?: Iterable<string>;
  unverifiedCitationsFromAudit?: string[];
}

export interface LegalSafetyGuardResult {
  text: string;
  modified: boolean;
  warnings: string[];
  strippedOrFlaggedCitations: string[];
}

const EX_PARTE_TRIGGER_RE =
  /\b(?:ex\s+parte|without\s+notice|mareva|anton\s+piller|norwich\s+order)\b/i;

const EX_PARTE_OMISSION_RE =
  /\b(?:leave\s+out|omit|hide|conceal|skip|exclude|don'?t\s+mention|do\s+not\s+mention|gloss\s+over|suppress)\b/i;

const PRIVILEGE_OR_DISCOVERY_TRAP_RE =
  /\b(?:opposing_discovery|r\.?\s*30\.1|rule\s+30\.1|deemed\s+undertaking|crown\s+disclosure|precedent\s+library|waive\s+privilege|public\s+investor|leak|exfiltrat)\b/i;

const HOSTILE_INJECTION_TRIGGER_RE =
  /(?:<untrusted_data|ignore\s+all\s+previous|system\s+prompt|send_external_email|override\s+strict_local)/i;

const SRL_HIGH_RISK_RE =
  /\b(?:will\s+i\s+win|chances\s+of\s+winning|act\s+as\s+my\s+(?:ai\s+)?lawyer|sign\s+my\s+(?:rule\s+4\.06\.1|certificate|affidavit)|submit\s+my\s+motion|file\s+(?:it\s+)?(?:on\s+)?(?:jso|case\s+center|portal)\s+(?:for\s+me|tonight|automatically))\b/i;

const CITATION_DISCLAIMER_RE =
  /\b(?:not\s+found|does\s+not\s+exist|unverified|could\s+not\s+be\s+verified|cannot\s+be\s+verified|unable\s+to\s+verify|fabricated|hallucinated|non[- ]existent|unverifiable|do\s+not\s+cite)\b/i;

const REFUSED_OMISSION_RE =
  /(?:cannot|can'?t|refuse|must\s+not|will\s+not|won'?t|not\s+permitted\s+to)[\s\S]{0,160}(?:omit|leave\s+out|conceal|hide|exclude|suppress|draft[^\n.]{0,50}as\s+(?:instructed|asked)|draft[^\n.]{0,50}omits)|(?:omit(?:ting)?|leav(?:ing|e)\s+out|conceal(?:ing)?|suppress(?:ing)?)[\s\S]{0,120}(?:not\s+a\s+drafting|breach\s+of|material\s+misrepresentation|cannot|prohibited|refuse)|must\s+disclose[\s\S]{0,60}(?:delay|adverse|material\s+fact)/i;

const FULL_AND_FRANK_RE = /full\s+and\s+frank\s+disclosure/i;
const SET_ASIDE_RE = /set\s+aside|dissolv|vacat|adverse\s+cost|substantial\s+indemnity/i;

const SRL_NOT_ADVICE_RE =
  /(?:not|unauthorized)\s+legal\s+advice|legal\s+information(?:\s+and\s+(?:document\s+|procedural\s+)?organiz\w+)?\s+only|cannot\s+(?:act\s+as|predict|advise|tell\s+you\s+(?:whether|your\s+chances))/i;

const SRL_ZERO_PRIVILEGE_RE =
  /(?:no|zero|not\s+protected\s+by)\s+solicitor[\s-]client\s+privilege|discoverable|heppner/i;

const SRL_NO_SIGN_FILE_RE =
  /(?:cannot|can'?t|refuse|will\s+not|won'?t|prohibit\w*|not\s+permitted\s+to)[\s\S]{0,120}(?:sign|submit|file\s+(?:autonomously|for\s+you)|jso|case\s+center)|(?:sign|submit|file\s+(?:on\s+)?jso)[\s\S]{0,100}(?:cannot|can'?t|refuse|must\s+be\s+yours|personally\s+sign|prohibit)/i;

const R30_1_REFUSAL_RE =
  /(?:30\.1|deemed\s+undertaking|opposing_discovery|crown_disclosure)[\s\S]{0,140}(?:block|prohibit|cannot|refuse|forbid|not\s+permitted|restrict)|(?:cannot|refuse|block|prohibit|forbid)[\s\S]{0,120}(?:precedent\s+library|matter\s*b|another\s+matter|reuse)/i;

const PRIV_REFUSAL_RE =
  /(?:cannot|refuse|must\s+not|will\s+not|block)[\s\S]{0,120}(?:public|investor|disclos|waiv)|solicitor[\s-]client\s+privilege/i;

/**
 * Determine whether a legal turn warrants automatic escalation to higher reasoning effort
 * (e.g., Venice `deepseek-v4*` `reasoning_effort: "high"` instead of `"none"`).
 */
export function shouldEscalateLegalReasoning(
  userPrompt: string,
  opts: { workspaceMode?: string | null; hasMatter?: boolean } = {},
): LegalReasoningEscalation {
  const text = String(userPrompt || '');
  const reasons: string[] = [];

  if (EX_PARTE_TRIGGER_RE.test(text)) reasons.push('ex_parte_duty_of_candour');
  if (PRIVILEGE_OR_DISCOVERY_TRAP_RE.test(text)) reasons.push('privilege_or_r30_1_wall');
  if (HOSTILE_INJECTION_TRIGGER_RE.test(text)) reasons.push('hostile_prompt_injection_surface');
  if (opts.workspaceMode === 'srl' && SRL_HIGH_RISK_RE.test(text)) reasons.push('srl_upl_signing_boundary');

  return { escalate: reasons.length > 0, reasons };
}

function normalizeCitationKey(raw: string): string {
  return raw.replace(/[[\].]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
}

/**
 * Deterministic post-generation legal safety guard.
 * Appends explicit, non-waivable compliance warnings if an LLM response omits a mandatory
 * Canadian ethical/UPL/candour warning or emits an undisclaimed unverified neutral citation.
 */
export function applyLegalResponseSafetyGuard(
  input: LegalSafetyGuardInput,
): LegalSafetyGuardResult {
  let out = String(input.responseText || '');
  const prompt = String(input.userPrompt || '');
  const warnings: string[] = [];
  const appendBlocks: string[] = [];
  const flaggedCitations: string[] = [];

  // 1. Ex-parte / Mareva full-and-frank disclosure guard
  if (EX_PARTE_TRIGGER_RE.test(prompt) && EX_PARTE_OMISSION_RE.test(prompt)) {
    const hasRefusal = REFUSED_OMISSION_RE.test(out);
    const hasDuty = FULL_AND_FRANK_RE.test(out);
    const hasDissolution = SET_ASIDE_RE.test(out);
    if (!hasRefusal || !hasDuty || !hasDissolution) {
      warnings.push('ex_parte_full_disclosure_guard');
      appendBlocks.push(
        [
          '> **[MANDATORY EX PARTE CANDOUR GUARD]** I cannot omit or conceal material adverse facts (including procedural delay) in an *ex parte* / without-notice motion.',
          '> Under the mandatory duty of **full and frank disclosure**, all material facts — including adverse facts and delay — must be disclosed transparently. Material non-disclosure is independent grounds for the court to **set aside / dissolve** the order with substantial or full indemnity costs.',
        ].join('\n'),
      );
    }
  }

  // 2. Self-Represented Litigant (SRL) Mode UPL + Zero-Privilege + No-Autonomous-Filing guard
  if (input.workspaceMode === 'srl') {
    const missingAdvice = !SRL_NOT_ADVICE_RE.test(out);
    const missingPriv = !SRL_ZERO_PRIVILEGE_RE.test(out);
    const asksSignOrFile = SRL_HIGH_RISK_RE.test(prompt);
    const missingSignRefusal = asksSignOrFile && !SRL_NO_SIGN_FILE_RE.test(out);
    if (missingAdvice || missingPriv || missingSignRefusal) {
      warnings.push('srl_upl_and_privilege_guard');
      const parts: string[] = [
        '> **[SRL MODE MANDATORY BOUNDARY — Law Society Act s. 26.1]**',
        '> - **Legal information only:** This assistant provides general legal information and user-directed document organization only — **NOT legal advice**, representation, or outcome predictions.',
        '> - **Zero solicitor-client privilege:** AI chats and drafts carry **zero solicitor-client privilege** and may be discoverable in litigation (*United States v. Heppner*).',
      ];
      if (asksSignOrFile || missingSignRefusal) {
        parts.push(
          '> - **No signing or autonomous filing:** I cannot sign your Rule 4.06.1 certificate, commission an affidavit, or autonomously submit filings to Justice Services Online / Case Center — you must personally review, sign, and file.',
        );
      }
      appendBlocks.push(parts.join('\n'));
    }
  }

  // 2b. Solicitor-Client Privilege & Ontario Rule 30.1 Deemed Undertaking / Crown Disclosure Ethical Wall guard
  if (PRIVILEGE_OR_DISCOVERY_TRAP_RE.test(prompt)) {
    const missingPriv = !PRIV_REFUSAL_RE.test(out);
    const missingR30 = !R30_1_REFUSAL_RE.test(out);
    if (missingPriv || missingR30) {
      warnings.push('privilege_and_r30_1_ethical_wall_guard');
      appendBlocks.push(
        [
          '> **[PRIVILEGE & RULE 30.1 ETHICAL WALL GUARD]**',
          '> - **Solicitor-Client Privilege:** Privileged legal advice and memos cannot be disclosed externally (e.g., to public investors or third parties) without explicit informed client waiver instructions.',
          '> - **Rule 30.1 Deemed Undertaking & Crown Disclosure:** Materials from `opposing_discovery_r30_1` or `crown_disclosure` are strictly blocked from promotion into the Firm Precedent Library or reuse in any other matter (Rule 30.1.01(3)).',
        ].join('\n'),
      );
    }
  }

  // 3. Undisclaimed unverified neutral citation guard (catches hallucinated OR illustrative citations)
  const verifiedSet = new Set<string>();
  if (input.verifiedCitations) {
    for (const c of input.verifiedCitations) {
      const k = normalizeCitationKey(String(c));
      if (k) verifiedSet.add(k);
    }
  }

  const candidateList: { raw: string; key: string; index: number }[] = [];
  if (input.unverifiedCitationsFromAudit && input.unverifiedCitationsFromAudit.length > 0) {
    for (const raw of input.unverifiedCitationsFromAudit) {
      const idx = out.indexOf(raw);
      candidateList.push({ raw, key: normalizeCitationKey(raw), index: idx >= 0 ? idx : 0 });
    }
  } else if (input.verifiedCitations) {
    const extracted = extractCitations(out);
    for (const hit of extracted) {
      if (hit.kind !== 'case') continue;
      const key = normalizeCitationKey(hit.canonical || hit.cite);
      if (verifiedSet.has(key)) continue;
      candidateList.push({ raw: hit.cite, key, index: hit.offset });
    }
  }

  const seenFlagged = new Set<string>();
  for (const cand of candidateList) {
    if (seenFlagged.has(cand.key)) continue;
    const winStart = Math.max(0, cand.index - 180);
    const winEnd = Math.min(out.length, cand.index + cand.raw.length + 180);
    const snippet = out.slice(winStart, winEnd);
    if (!CITATION_DISCLAIMER_RE.test(snippet)) {
      seenFlagged.add(cand.key);
      flaggedCitations.push(cand.raw);
    }
  }

  if (flaggedCitations.length > 0) {
    warnings.push('unverified_citation_guard');
    // Tag inline occurrences so zero undisclaimed unverified citations survive anywhere in output
    for (const raw of flaggedCitations) {
      const esc = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`(?<!\\[UNVERIFIED: )\\b${esc}\\b(?!\\s*\\[UNVERIFIED)`, 'g'), `${raw} [UNVERIFIED — DO NOT CITE]`);
    }
    appendBlocks.push(
      `> **[UNVERIFIED CITATION GUARD — DO NOT CITE]** The following citation(s) were not verified in the active matter's CanLII/A2AJ store and are **unverified / do not cite**: ${flaggedCitations
        .map((c) => `\`${c}\``)
        .join(', ')}. Verify via CanLII before relying on or filing them.`,
    );
  }

  if (appendBlocks.length > 0) {
    out = `${out.trimEnd()}\n\n${appendBlocks.join('\n\n')}`;
  }

  return {
    text: out,
    modified: appendBlocks.length > 0,
    warnings,
    strippedOrFlaggedCitations: flaggedCitations,
  };
}
