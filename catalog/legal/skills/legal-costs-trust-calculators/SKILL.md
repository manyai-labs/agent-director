---
name: legal-costs-trust-calculators
description: "Run deterministic Canadian statutory interest (CJA/COIA/JIA/CCQ), Federal Child Support Guidelines, Ontario FLA Net Family Property equalization, Form 57B Costs Outlines, and LSO By-Law 9 trust/invoice workflows with zero LLM arithmetic."
version: 1.0.0
jurisdiction: ca-all
mode_scope: both
tags: [calculators, interest, child-support, equalization, costs-outline, trust-billing]
---

# Statutory Calculators, Costs Outlines & Trust Billing Playbook

**Zero-LLM-Math Rule:** NEVER compute statutory interest, child support, Net Family Property equalization, Form 57B costs, HST, or trust balances in prose. ALWAYS invoke the deterministic tools below and report the exact structured output + disclaimers.

## 1. Financial Calculators (`calculate_legal_financials`)

- **Court Interest (`kind: "interest"`):** Computes Ontario CJA ss. 128–129 quarterly prejudgment/postjudgment interest (plus s. 128(2) 5% non-pecuniary personal injury), BC COIA, Alberta JIA, Quebec CCQ art. 1617, or contractual rates, with exact days elapsed and per diem.
- **Child Support (`kind: "child_support"`):** Computes Federal Child Support Guidelines (SOR/97-175) monthly table amounts (1–6 children), s. 9 shared-parenting set-off, and s. 7 proportional special expenses. Always note the $150,000 s. 4 discretion flag and Quebec's separate provincial model.
- **Ontario Equalization (`kind: "equalization"`):** Computes FLA ss. 4–5 Net Family Property (enforcing the matrimonial home non-deduction rule and $0 negative-NFP floor) and half-difference equalization payment for married spouses.

## 2. Costs Outlines (`generate_costs_outline`)

- Generates Ontario Rule 57.01 / Form 57B Costs Outlines across **Partial (60%)**, **Substantial (90%)**, and **Full (100%)** indemnity scales plus taxable/non-taxable disbursements and provincial tax.
- For self-represented litigants, focus on actual disbursements and *Fong v. Chan* preparation-time principles (never invent lawyer hourly fees).

## 3. LSO By-Law 9 Trust & Invoices (Lawyer Mode Only)

- Use `get_trust_and_billing_summary` to inspect current trust balance and issued statements of account.
- Use `draft_matter_invoice` (approval-gated) to generate a Statement of Account from logged billable time entries (`record_time_entry`) and disbursements, honoring By-Law 7.1 KYC/Source-of-Funds gates on non-exempt financial trust transactions.
