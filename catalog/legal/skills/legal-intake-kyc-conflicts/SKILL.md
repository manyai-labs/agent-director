---
name: legal-intake-kyc-conflicts
description: Canadian Law Firm Intake, Firm-Wide Blind Conflict Screening, Limitation Defense, LSO By-Law 7.1 KYC, and FLSC r. 3.2-1 Client Care Playbook.
jurisdiction: ca-all
mode_scope: lawyer
---

# Canadian Legal Intake, Conflicts, Limitation Defense & By-Law 7.1 KYC

## 1. Two-Stage Conflict-First Intake (*MacDonald Estate v. Martin*, FLSC r. 3.4-1)
- **Stage 1 (Names Only):** Collect prospect name/aliases, opposing party names, corporate parent/subsidiary names, jurisdiction, and incident/discovery date. Do **not** ask for privileged strategy or confidential evidence yet.
- **Blind Firm-Wide Check:** Call `crm_run_blind_conflict_check`. Declined prospects remain permanently in the conflict index. If a blind hit returns (`blind_escalated`), halt intake immediately and notify the Conflict Officer without probing the restricted matter.
- **Stage 2 (Substantive Consult):** Unlock substantive facts only after conflicts are `clear` (or an informed written conflict waiver is approved by supervising counsel).

## 2. Limitation Periods & Non-Engagement Defense (LawPRO #1 Claims Risk)
- Compute basic statutory limitations deterministically (ON/BC/AB/FC: 2 years; QC CCQ art. 2925: 3 years) and flag short statutory notices (10-day municipal notice, 60-day Crown notice, 30-day appeal/judicial review windows).
- Whenever declining an inquiry, issue a formal **Non-Engagement Letter** (`letter_type: "non_engagement"`) stating clearly that no solicitor-client relationship exists, no legal advice was provided, and strict limitation deadlines may apply.

## 3. Engagement Structures & Mandatory Clauses
- **Sole Retainer:** Scope, fee model, By-Law 9 trust retainer & evergreen floor, 14-day communication cadence.
- **Joint Retainer (FLSC r. 3.4-5):** Mandatory no-secrets-between-joint-clients disclosure and withdrawal rule upon unresolvable conflict.
- **Limited-Scope / Unbundled (FLSC r. 3.2-1A):** Explicit task boundaries stating the client retains responsibility for all excluded steps and court deadlines.
- **Referral Fees (LSO r. 3.6-6.1):** Written client disclosure & consent at no extra cost to client, subject to statutory caps.

## 4. LSO By-Law 7.1 Client Identification & Verification (KYC / AML)
- **Identification (s. 22):** Required on every retained matter (full name, address, phone, occupation; for organizations: incorporation number, jurisdiction, nature of business, authorized instructing officer).
- **Verification + Source of Funds (s. 23):** Strictly required before any **non-exempt financial transaction** (receiving/paying/transferring settlement, closing, or third-party funds). Legal-fee/disbursement retainers are statutorily exempt from Part III verification under s. 22(3)(b).
- **Encryption & Retention:** Never store unencrypted government ID scans on disk. Retain encrypted KYC records for the longer of relationship duration or **6 years post-completion** (s. 23(14)), shielded by `legal_hold`.

## 5. Anti-Ghosting Client Care (FLSC r. 3.2-1) & File Closing
- Maintain plain-English Client Portal updates at least every 14 days via `crm_draft_client_update` (`DraftCard` approval required; never expose `R. 30.1` opposing discovery or internal strategy).
- On file completion, issue a **Closing & Disengagement Letter** confirming representation has ended, reporting final trust balance, and stating the 6-year retention/destruction date.
