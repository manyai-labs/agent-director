---
name: legal-contradictions-cross-exam
description: "Build deterministic evidence chronologies, run the Contradiction & Impeachment Matrix, compare draft versions via redline diff, and synthesize time-boxed Hearing Prep Packs with Commit->Confront cross-examination scripts."
version: 1.0.0
jurisdiction: ca-all
mode_scope: both
tags: [timeline, contradictions, cross-examination, hearing-prep, redline, impeachment]
---

# Chronology, Contradiction Matrix & Hearing Prep Playbook

Use this playbook before questioning/examinations for discovery, contested motions, settlement conferences, or trial.

## 1. Grounded Evidence Chronology (`build_evidence_timeline`)

1. Ensure key PDFs, emails (`.eml`/`.msg`), chat logs, and audio/video transcripts have searchable text (`ocr_evidence` / `transcribe_media_evidence`).
2. Call `build_evidence_timeline` to extract dated events anchored to exact exhibit labels and page numbers.

## 2. Deterministic Contradiction & Missing-Exhibit Audit (`find_contradictions`)

1. Call `find_contradictions` to surface conflicting dollar amounts, conflicting dates, affirmative-vs-denial polarity clashes across exhibits/pleadings, and exhibits referenced in affidavits that have not yet been uploaded.
2. Verify every high-priority contradiction against the underlying exhibit text before incorporating it into submissions.

## 3. Hearing Prep Pack & Commit → Confront Scripts (`generate_hearing_prep`)

1. Call `generate_hearing_prep` with the exact `time_budget_minutes` allotted by the court (e.g., 30 min short motion, 120 min long motion).
2. Structure cross-examination strictly on the **Commit → Credit → Confront** sequence:
   - Lock the witness into their affidavit/transcript statement first;
   - Establish authenticity of the impeaching document (Exhibit + page);
   - Put the exact contradicting figure/date/quote to the witness without arguing.
3. For opposing draft orders or settlement revisions, run `diff_document_versions` to surface exact word-level insertions and deletions before advising or responding.
