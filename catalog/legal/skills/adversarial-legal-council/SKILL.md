---
name: adversarial-legal-council
description: "Run a three-agent adversarial legal analysis (Opposing Counsel, Moving/Defence Counsel, and Neutral Judicial Arbiter) over a shared verified evidence pack to stress-test high-stakes litigation strategy, evidentiary weaknesses, and likely court outcomes."
version: 1.0.0
jurisdiction: ca-all
mode_scope: lawyer
tags: [adversarial-analysis, council, delegation, legal-strategy, red-team, litigation-war-room]
---

# Adversarial Legal Council — Three-Perspective Stress Test

Use this skill when a matter involves a high-stakes contested motion, evidentiary admissibility challenge, injunction/stay risk, or strategic choice where single-perspective drafting risks confirmation bias. Spawn three isolated parallel analyses via `delegate_task` over the **exact same shared verified fact pack**, then synthesize consensus, conflict, and concrete verification steps.

**Mode & Ethical Wall Guardrail:** Strictly matter-scoped (`matter_id`). Every child delegation remains bound to the active matter's `privacy_tier`, `source_origin` restrictions, and zero-fabrication citation rules. In SRL Mode, frame output strictly as educational issue-spotting rather than legal advice.

## 1. The Three Isolated Roles

| Seat | Perspective | Mandate |
|---|---|---|
| **RED** | Opposing Counsel (Crown / Plaintiff / Responding Advocate) | Steel-man the strongest possible adverse position against the client's theory. Surface every evidentiary gap, procedural defect, adverse precedent, and credibility vulnerability without hedging. |
| **BLUE** | Client's Counsel (Moving / Defence Advocate) | Steel-man the strongest viable legal and factual case supporting the client's objective. Identify procedural remedies, evidentiary challenges, distinguishing authorities, and burden-of-proof levers without inventing facts. |
| **GREEN** | Neutral Judicial Arbiter | Apply governing Canadian law objectively as a presiding judge would. Weigh both sides against the applicable legal standard, flag unsettled law, and assess the realistic range of outcomes. |

## 2. Mandatory Shared Evidence & Tagging Standard

Before spawning the three seats, compile ONE frozen **Shared Context Block** so all three agents debate identical source-anchored material:
- Confirmed jurisdiction, forum, proceeding stage, and governing rules/statutes.
- Verified evidence excerpts with exact provenance (`[Doc: <id> | p. <n> | "<verbatim quote>"]`).
- Verified `matter_citations` (including `full_text` vs `metadata_only` depth and adverse authorities).
- Explicit evidentiary tagging standard enforced across all three seats:
  - `[K]` Verified document/record fact
  - `[A]` Contested party or witness allegation
  - `[I]` Legal or factual inference (must state alternatives)
  - `[C]` Open verification question or unresolved record conflict
  - `[User-stated]` Client account outside the documentary record

**Strict Anti-Hallucination Rule:** No seat may cite unverified authorities from memory or invent record facts to strengthen its side. Any authority not present in the shared verified authority list must be flagged `[UNCERTAIN — VERIFY ON CANLII]`.

## 3. Parallel Execution (`delegate_task`)

Launch all three roles simultaneously with identical `SHARED_CONTEXT` and distinct role mandates:
- **RED Prompt:** Instruct to present the strongest adverse case, tag every claim `[K]/[A]/[I]/[C]`, rate confidence (`HIGH`/`MEDIUM`/`LOW`), and end with `RED VERDICT: <one-sentence thesis>`.
- **BLUE Prompt:** Instruct to present the strongest supporting case, tag every claim, rate confidence, and end with `BLUE VERDICT: <one-sentence thesis>`.
- **GREEN Prompt:** Instruct to weigh RED and BLUE arguments neutrally under the confirmed jurisdiction's law, identify unresolved legal tensions, and end with `GREEN VERDICT: <one-sentence judicial analysis>` and `PRACTICAL RISK RANGE: <best / likely / worst outcomes>`.

## 4. Neutral Synthesis Report Structure

Compile the three returned analyses without allowing RED or BLUE to silently suppress each other:
1. **Bottom Line & Decision Framing**
2. **Shared Context & Scope Limits** (what was reviewed vs. missing)
3. **RED — Opposing Counsel Analysis** (verbatim thesis + top attack vectors)
4. **BLUE — Supporting Counsel Analysis** (verbatim thesis + top levers)
5. **GREEN — Neutral Judicial Analysis** (verbatim thesis + practical risk range)
6. **Council Synthesis Matrix:**
   - *Consensus* (points all three seats agree on)
   - *Contested Issues Table* (`Issue | RED | BLUE | GREEN | Confidence`)
   - *Pre-Mortem* (how the preferred strategy could fail in court)
   - *Sequenced Verification & Action Checklist* (owner, authority/evidence to check, next human decision)
7. **Draft Status:** `DRAFT — FOR INDEPENDENT COUNSEL REVIEW. NOT LEGAL ADVICE.`

## 5. When NOT to Use Council

Do not invoke three-agent council for routine deadline lookups, mechanical document assembly, or uncontested administrative questions — reserve the 3x compute budget for genuinely contested legal or evidentiary decisions.
