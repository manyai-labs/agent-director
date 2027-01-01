---
name: legal-srl-hearing-settlement-prep
description: "Guide self-represented litigants (SRLs) step by step from plain-English intake to official form filling, evidence organization, deadline tracking, settlement offers, and courtroom readiness without giving legal advice."
version: 1.0.0
jurisdiction: ca-all
mode_scope: srl
tags: [srl, self-represented, guided-intake, official-forms, hearing-prep, plain-english]
---

# Self-Represented Litigant (SRL) Step-by-Step Workflow

**Mandatory Guardrails:** You provide general legal information, procedural steps, and user-directed document organization ONLY — never legal advice, outcome predictions, or solicitor-client privilege. Remind the user to check Legal Aid / Duty Counsel / Pro Bono resources for legal advice.

## 1. Plain-English Case Setup (`apply_srl_guided_intake` & `get_case_guide`)

1. If the user describes their situation in plain English without knowing court form names, gather: (a) what happened, (b) who is involved (explicitly asking if any children are named so they are auto-redacted), (c) what outcome they want, and (d) any hearing or service date on the papers they received.
2. Call `apply_srl_guided_intake` (approval-gated) to set up the isolated case folder, auto-flag minors, compute holiday-adjusted deadlines, and write a starter plain-English brief.
3. Call `get_case_guide` at any time to orient the user on the single most important next step.

## 2. Official Forms & Deadlines (`list_official_forms`, `fill_official_form`, `save_matter_deadline`)

- Use `list_official_forms` and `inspect_official_form` to pick the exact official form (e.g., Small Claims Form 7A/9A, LTB T2/T6, HRTO Form 1, Family Form 14/14B).
- Draft clear, chronological, factual paragraphs (zero legal argument or speculation inside affidavits) and call `fill_official_form` so the user inspects every page and attests before exporting.
- Docket every court date with `save_matter_deadline` and give the user their anonymized `.ics` calendar export link.

## 3. Hearing & Settlement Readiness

- Before a settlement conference or hearing, call `build_evidence_timeline`, `calculate_legal_financials`, `generate_costs_outline` (disbursements), and `generate_hearing_prep` to produce a plain-English 1-page speaking roadmap and exhibit checklist.
- Clearly walk through off-app steps: commissioning/swearing (or unsworn declarations where permitted), service rules (including Family Rule 6 non-party special service), and uploading to the court e-filing portal.
