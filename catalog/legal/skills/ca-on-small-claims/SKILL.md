---
name: ca-on-small-claims
description: "Guide and assemble Ontario Small Claims Court filings (O. Reg. 258/98) including Form 7A Plaintiff's Claim, Form 9A Defence, Form 15A Notice of Motion & Supporting Affidavit, and Form 8A Affidavit of Service for both lawyers/paralegals and self-represented litigants."
version: 1.0.0
jurisdiction: ca-on-small-claims
mode_scope: both
tags: [ontario, small-claims, form-7a, form-9a, form-15a, form-8a, srl]
---

# Ontario Small Claims Court (`ca-on-small-claims`)

Use this playbook for civil claims, defences, motions, and trial preparation in the Ontario Small Claims Court governed by *Rules of the Small Claims Court* (`O. Reg. 258/98`).

**SRL Guardrail:** In SRL mode, provide clear procedural guidance and user-directed document assembly only — never legal advice or outcome guarantees. Remind users of Ontario's **$50,000** Small Claims monetary ceiling (effective October 1, 2025 under `O. Reg. 626/00`, exclusive of interest and costs) and the general 2-year limitation period under the *Limitations Act, 2002* (`S.O. 2002, c. 24, Sched. B`). Use `calculate_legal_financials` for exact CJA s. 128–129 interest calculations and `list_official_forms` / `fill_official_form` for official forms.

## 1. Core Small Claims Forms

- **Form 7A — Plaintiff's Claim (`Rule 7.01`):** Concise chronological statement of facts, exact dollar amount claimed (plus pre-judgment interest & costs), and attached copies of contracts, invoices, or dishonoured cheques relied on (`Rule 7.01(2)`).
- **Form 9A — Defence (`Rule 9.01`):** Must be served and filed within **20 calendar days** after service of Form 7A to prevent noting in default (`Form 9B`).
- **Form 10A — Defendant's Claim (`Rule 10.01`):** Counterclaim or third-party claim filed within 20 days of filing the Defence.
- **Form 15A — Notice of Motion and Supporting Affidavit (`Rule 15.01`):** Combines both the motion notice AND sworn supporting affidavit into one form. Serve at least **7 days** before hearing (`Rule 15.01(3)`) and file with proof of service at least **3 days** before (`Rule 15.01(4)`).
- **Form 8A — Affidavit of Service (`Rule 8.09`):** Sworn proof of how, when, and where documents were served.

## 2. Key Procedural Steps & Evidence Rules

1. **Attach Key Documents Early:** Under `Rule 7.01(2)` / `Rule 9.01(2)`, attach copies of written contracts, invoices, or notices to your Claim or Defence.
2. **Settlement Conference (`Rule 13`):** Mandatory before trial — prepare a concise list of proposed witnesses (`Form 13A`) and supporting documents at least **14 days** before the settlement conference.
3. **30-Day Trial Disclosure (`Rule 18.02`):** Any written statement, invoice, estimate, photo, or repair bill not already attached to pleadings MUST be served at least **30 days** before trial.
4. **Online Portal (`JSO`):** Upload searchable, unencrypted PDFs (≤30 MB/file) via Small Claims Court Submissions Online, with SINs and full bank/card numbers permanently redacted.
