import type { Dispatch, FormEvent, SetStateAction } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  FileCheck2,
  Plus,
  Trash2,
} from 'lucide-react';
import type {
  JurisdictionSummary,
  MatterCitation,
  MatterEvidence,
  MatterParty,
} from '../../../lib/legalApi';
import { extractExhibitLetter, type FormChoice, type ParagraphDraft } from './helpers';

export interface SingleDocTabProps {
  loadingContext: boolean;
  activeJurisdiction: JurisdictionSummary;
  formChoices: FormChoice[];
  selectedForm: FormChoice | undefined;
  onFormChange: (nextFormKey: string) => void;
  courtFileNumber: string;
  onCourtFileNumberChange: (val: string) => void;
  courtName: string;
  onCourtNameChange: (val: string) => void;
  docTitle: string;
  onDocTitleChange: (val: string) => void;
  applicantsText: string;
  onApplicantsTextChange: (val: string) => void;
  respondentsText: string;
  onRespondentsTextChange: (val: string) => void;
  parties: MatterParty[];
  deponentName: string;
  onDeponentNameChange: (val: string) => void;
  juratMode: 'in_person' | 'remote';
  onJuratModeChange: (val: 'in_person' | 'remote') => void;
  paragraphs: ParagraphDraft[];
  availableDrafts?: { name: string; relPath: string }[];
  onImportDraft?: (filename: string) => void;
  importingDraft?: boolean;
  onAddParagraph: () => void;
  onUpdateParagraph: (key: string, patch: Partial<ParagraphDraft>) => void;
  onMoveParagraph: (idx: number, dir: -1 | 1) => void;
  onRemoveParagraph: (key: string) => void;
  evidence: MatterEvidence[];
  selectedExhibits: Record<string, { selected: boolean; letter: string; description: string }>;
  setSelectedExhibits: Dispatch<
    SetStateAction<Record<string, { selected: boolean; letter: string; description: string }>>
  >;
  citations: MatterCitation[];
  selectedCitations: Record<string, { selected: boolean; pinpoint: string }>;
  setSelectedCitations: Dispatch<
    SetStateAction<Record<string, { selected: boolean; pinpoint: string }>>
  >;
  aiUsed: boolean;
  onAiUsedChange: (val: boolean) => void;
  redactPiiForFilingCopy: boolean;
  onRedactPiiForFilingCopyChange: (val: boolean) => void;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onSubmit: (e: FormEvent) => void;
}

export function SingleDocTab({
  loadingContext,
  activeJurisdiction,
  formChoices,
  selectedForm,
  onFormChange,
  courtFileNumber,
  onCourtFileNumberChange,
  courtName,
  onCourtNameChange,
  docTitle,
  onDocTitleChange,
  applicantsText,
  onApplicantsTextChange,
  respondentsText,
  onRespondentsTextChange,
  parties,
  deponentName,
  onDeponentNameChange,
  juratMode,
  onJuratModeChange,
  paragraphs,
  availableDrafts = [],
  onImportDraft,
  importingDraft = false,
  onAddParagraph,
  onUpdateParagraph,
  onMoveParagraph,
  onRemoveParagraph,
  evidence,
  selectedExhibits,
  setSelectedExhibits,
  citations,
  selectedCitations,
  setSelectedCitations,
  aiUsed,
  onAiUsedChange,
  redactPiiForFilingCopy,
  onRedactPiiForFilingCopyChange,
  error,
  busy,
  onClose,
  onSubmit,
}: SingleDocTabProps) {
  return (
    <form onSubmit={onSubmit} className="flex-1 min-h-0 flex flex-col">
      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-5 text-xs">
        {loadingContext && (
          <div className="text-[11px] text-[var(--wb-ink-subtle)]">
            Loading matter parties, exhibits, citations &amp; rulepack forms…
          </div>
        )}

        {/* Form & Caption */}
        <section className="space-y-3">
          <div className="cfg-section__label">1. Court Form &amp; Style of Cause</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="fb-form-code">
                Form Code ({activeJurisdiction.shortName})
              </label>
              <select
                id="fb-form-code"
                data-autofocus
                className="text-input"
                value={selectedForm?.key ?? ''}
                onChange={(e) => onFormChange(e.target.value)}
              >
                {formChoices.map((f) => (
                  <option key={f.key} value={f.key}>
                    Form {f.code} — {f.title}
                    {f.ruleRef ? ` (${f.ruleRef})` : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="fb-court-file">
                Court File #
              </label>
              <input
                id="fb-court-file"
                className="text-input font-mono"
                placeholder="e.g., CV-26-00012345-0000"
                value={courtFileNumber}
                onChange={(e) => onCourtFileNumberChange(e.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="fb-court-name">
                Court Name
              </label>
              <input
                id="fb-court-name"
                className="text-input"
                value={courtName}
                onChange={(e) => onCourtNameChange(e.target.value)}
                placeholder={activeJurisdiction.courtName}
              />
            </div>

            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="fb-doc-title">
                Document Title
              </label>
              <input
                id="fb-doc-title"
                className="text-input"
                value={docTitle}
                onChange={(e) => onDocTitleChange(e.target.value)}
                placeholder="Notice of Motion / Affidavit / Factum"
                required
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="fb-applicants">
                Applicant(s) / Plaintiff(s) / Moving Party
              </label>
              <textarea
                id="fb-applicants"
                rows={2}
                className="text-input"
                placeholder="One party name per line"
                value={applicantsText}
                onChange={(e) => onApplicantsTextChange(e.target.value)}
                required
              />
            </div>
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="fb-respondents">
                Respondent(s) / Defendant(s)
              </label>
              <textarea
                id="fb-respondents"
                rows={2}
                className="text-input"
                placeholder="One party name per line"
                value={respondentsText}
                onChange={(e) => onRespondentsTextChange(e.target.value)}
                required
              />
            </div>
          </div>

          {parties.some((p) => p.isMinor || p.redactInFilings) && (
            <div className="rounded-lg bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] px-2.5 py-1.5 text-[11px]">
              Protected / minor party names registered on this matter are automatically redacted to
              initials in <code>FILING_COPY</code>.
            </div>
          )}
        </section>

        {/* Affidavit Commissioning Jurat */}
        {selectedForm?.isAffidavit && (
          <section className="space-y-2.5 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3">
            <div className="cfg-section__label">Affidavit Commissioning &amp; Jurat Settings</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="fb-deponent">
                  Deponent Full Name
                </label>
                <input
                  id="fb-deponent"
                  className="text-input"
                  placeholder="Full legal name of deponent"
                  value={deponentName}
                  onChange={(e) => onDeponentNameChange(e.target.value)}
                />
              </div>
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="fb-jurat-mode">
                  Commissioning Mode
                </label>
                <select
                  id="fb-jurat-mode"
                  className="text-input"
                  value={juratMode}
                  onChange={(e) => onJuratModeChange(e.target.value as 'in_person' | 'remote')}
                >
                  <option value="in_person">In-Person Commissioning (Standard Jurat)</option>
                  <option value="remote">
                    Remote Video Commissioning (O. Reg. 431/20 / BC R. 22-2(6.1))
                  </option>
                </select>
              </div>
            </div>
            <div className="text-[11px] text-[var(--wb-ink-subtle)]">
              Assembled affidavits carry an <code>UNSWORN DRAFT</code> watermark and blank jurat
              until sworn/affirmed before an authorized commissioner or notary.
            </div>
          </section>
        )}

        {/* Numbered Paragraphs Editor */}
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="cfg-section__label">2. Numbered Paragraphs ({paragraphs.length})</div>
            <div className="flex items-center gap-1.5 flex-wrap">
              {onImportDraft && availableDrafts.length > 0 && (
                <select
                  aria-label="Import paragraphs from matter draft"
                  className="text-input !py-1 !text-xs w-auto max-w-[200px]"
                  disabled={importingDraft}
                  value=""
                  onChange={(e) => {
                    if (e.target.value) onImportDraft(e.target.value);
                  }}
                >
                  <option value="">{importingDraft ? 'Importing…' : 'Import from drafts/*.md…'}</option>
                  {availableDrafts.map((d) => (
                    <option key={d.name} value={d.name}>
                      {d.name}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                className="btn btn--secondary btn--sm text-xs"
                onClick={onAddParagraph}
              >
                <Plus size={12} />
                <span>Add Paragraph</span>
              </button>
            </div>
          </div>

          <div className="space-y-2.5">
            {paragraphs.map((p, idx) => (
              <div
                key={p.key}
                className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="wb-pill font-mono font-semibold text-[var(--wb-ink)]">
                      ¶ {idx + 1}
                    </span>
                    <input
                      className="text-input !py-1 text-xs w-48"
                      placeholder="Optional section heading"
                      aria-label={`Paragraph ${idx + 1} heading`}
                      value={p.heading}
                      onChange={(e) => onUpdateParagraph(p.key, { heading: e.target.value })}
                    />
                    <select
                      aria-label={`Paragraph ${idx + 1} knowledge basis`}
                      className="text-input !py-1 text-xs w-auto"
                      value={p.knowledgeBasis}
                      onChange={(e) =>
                        onUpdateParagraph(p.key, {
                          knowledgeBasis: e.target.value as ParagraphDraft['knowledgeBasis'],
                        })
                      }
                    >
                      <option value="personal">Personal Knowledge</option>
                      <option value="info_and_belief">
                        {activeJurisdiction.id === 'ca-fc'
                          ? 'Information & Belief (FC R. 81(1) — Motions Only)'
                          : activeJurisdiction.id === 'ca-bc-sc'
                            ? 'Information & Belief (BC R. 22-2(13))'
                            : activeJurisdiction.id === 'ca-ab-kb'
                              ? 'Information & Belief (AB R. 13.18(3))'
                              : activeJurisdiction.id.startsWith('ca-on')
                                ? 'Information & Belief (ON R. 39.01(4))'
                                : 'Information & Belief (Named Source Required)'}
                      </option>
                      {!selectedForm?.isAffidavit && (
                        <option value="submission">Legal Submission / Argument</option>
                      )}
                    </select>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      className="cfg-icon-btn !w-6 !h-6"
                      disabled={idx === 0}
                      onClick={() => onMoveParagraph(idx, -1)}
                      aria-label={`Move paragraph ${idx + 1} up`}
                      title="Move up"
                    >
                      <ArrowUp size={12} />
                    </button>
                    <button
                      type="button"
                      className="cfg-icon-btn !w-6 !h-6"
                      disabled={idx === paragraphs.length - 1}
                      onClick={() => onMoveParagraph(idx, 1)}
                      aria-label={`Move paragraph ${idx + 1} down`}
                      title="Move down"
                    >
                      <ArrowDown size={12} />
                    </button>
                    <button
                      type="button"
                      className="cfg-icon-btn !w-6 !h-6"
                      disabled={paragraphs.length <= 1}
                      onClick={() => onRemoveParagraph(p.key)}
                      aria-label={`Delete paragraph ${idx + 1}`}
                      title="Remove paragraph"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>

                <textarea
                  rows={3}
                  className="text-input w-full"
                  aria-label={`Paragraph ${idx + 1} text`}
                  placeholder={
                    selectedForm?.isAffidavit
                      ? 'State direct facts observed personally (avoid argument). For information & belief, identify the source and state that you believe it to be true.'
                      : 'Draft numbered court paragraph text…'
                  }
                  value={p.text}
                  onChange={(e) => onUpdateParagraph(p.key, { text: e.target.value })}
                  required={idx === 0}
                />
                {selectedForm?.isAffidavit && p.text.trim().length > 10 && (() => {
                  const warnings: string[] = [];
                  const txt = p.text;
                  if (
                    p.knowledgeBasis === 'personal' &&
                    /\b(?:told me|informed me|advised me|heard that|i believe|according to|reported to me)\b/i.test(txt)
                  ) {
                    warnings.push(
                      'Possible hearsay in Personal Knowledge paragraph — either state what you directly saw/heard, or switch to Information & Belief and name the exact source + belief in truth.',
                    );
                  }
                  if (
                    /\b(?:it is submitted|i submit|pursuant to section|contrary to law|acted in bad faith|legally entitled|breached the act|unlawful)\b/i.test(txt)
                  ) {
                    warnings.push(
                      'Possible legal argument inside Affidavit — keep legal submissions for your Factum/Brief; affidavits should state objective facts only.',
                    );
                  }
                  if (/\b(?:19|20)\d{2}\s+(?:SCC|ONCA|ONSC|BCSC|BCCA|ABKB|ABCA|FC|FCA|QCCS|QCCA)\s+\d+\b/.test(txt)) {
                    warnings.push(
                      'Case citation detected inside Affidavit — move case law citations to your Factum/Written Representations.',
                    );
                  }
                  if (warnings.length === 0) return null;
                  return (
                    <div
                      className="rounded-lg border border-[var(--wb-warn-ink)]/25 bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2.5 py-1.5 text-[11px] space-y-0.5"
                      data-testid={`affidavit-lint-p-${idx + 1}`}
                    >
                      {warnings.map((w, wi) => (
                        <div key={wi}>• {w}</div>
                      ))}
                    </div>
                  );
                })()}
              </div>
            ))}
          </div>
        </section>

        {/* Exhibits & Verified Citations */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <section className="space-y-2">
            <div className="cfg-section__label">3. Attach Exhibits ({evidence.length})</div>
            <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] divide-y divide-[var(--wb-border)] max-h-52 overflow-y-auto">
              {evidence.length === 0 ? (
                <div className="p-3 text-[11px] text-[var(--wb-ink-subtle)]">
                  No exhibits uploaded to this matter yet.
                </div>
              ) : (
                evidence.map((ev, idx) => {
                  const cfg = selectedExhibits[ev.id] ?? {
                    selected: false,
                    letter: extractExhibitLetter(ev.exhibitLabel, idx),
                    description: ev.filename || ev.relPath,
                  };
                  return (
                    <div key={ev.id} className="p-2.5 space-y-1.5">
                      <label className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={cfg.selected}
                          onChange={(e) =>
                            setSelectedExhibits((prev) => ({
                              ...prev,
                              [ev.id]: { ...cfg, selected: e.target.checked },
                            }))
                          }
                          className="mt-0.5 cursor-pointer accent-[var(--wb-accent)]"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium text-[var(--wb-ink)] truncate">
                            {ev.filename || ev.relPath.split('/').pop()}
                          </div>
                          <div className="text-[10.5px] text-[var(--wb-ink-subtle)] font-mono truncate">
                            SHA-256 {ev.sha256.slice(0, 12)}…
                            {ev.pageCount ? ` · ${ev.pageCount} pp` : ''}
                          </div>
                        </div>
                      </label>
                      {cfg.selected && (
                        <div className="pl-5 flex items-center gap-1.5">
                          <input
                            className="text-input !py-0.5 w-14 font-mono text-[11px] text-center uppercase"
                            maxLength={2}
                            aria-label={`Exhibit letter for ${ev.filename || ev.id}`}
                            value={cfg.letter}
                            onChange={(e) =>
                              setSelectedExhibits((prev) => ({
                                ...prev,
                                [ev.id]: { ...cfg, letter: e.target.value.toUpperCase() },
                              }))
                            }
                          />
                          <input
                            className="text-input !py-0.5 flex-1 text-[11px]"
                            aria-label={`Exhibit description for ${ev.filename || ev.id}`}
                            value={cfg.description}
                            onChange={(e) =>
                              setSelectedExhibits((prev) => ({
                                ...prev,
                                [ev.id]: { ...cfg, description: e.target.value },
                              }))
                            }
                          />
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </section>

          <section className="space-y-2">
            <div className="cfg-section__label">4. Verified Citations ({citations.length})</div>
            <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] divide-y divide-[var(--wb-border)] max-h-52 overflow-y-auto">
              {citations.length === 0 ? (
                <div className="p-3 text-[11px] text-[var(--wb-ink-subtle)]">
                  No verified citations cached yet. Use CanLII Researcher to ground authorities.
                </div>
              ) : (
                citations.map((c) => {
                  const cfg = selectedCitations[c.id] ?? { selected: false, pinpoint: '' };
                  const pillCls =
                    c.treatmentStatus === 'overturned' || c.verificationDepth === 'unverified'
                      ? 'wb-pill--danger'
                      : c.verificationDepth === 'metadata_only' || c.treatmentStatus === 'caution'
                        ? 'wb-pill--warn'
                        : 'wb-pill--ok';
                  return (
                    <div key={c.id} className="p-2.5 space-y-1.5">
                      <label className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={cfg.selected}
                          onChange={(e) =>
                            setSelectedCitations((prev) => ({
                              ...prev,
                              [c.id]: { ...cfg, selected: e.target.checked },
                            }))
                          }
                          className="mt-0.5 cursor-pointer accent-[var(--wb-accent)]"
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="font-medium text-[var(--wb-ink)] break-words">
                            {c.canonicalCitation || c.rawCitation}
                          </div>
                          <div className="flex flex-wrap gap-1">
                            <span className={`wb-pill ${pillCls}`}>
                              {c.verificationDepth === 'full_text'
                                ? 'FULL TEXT'
                                : c.verificationDepth.toUpperCase()}
                            </span>
                            {['overturned', 'caution', 'distinguished', 'repealed'].includes(
                              String(c.treatmentStatus || '').toLowerCase(),
                            ) && (
                              <span
                                className={`wb-pill ${
                                  ['overturned', 'repealed'].includes(String(c.treatmentStatus).toLowerCase())
                                    ? 'wb-pill--danger'
                                    : 'wb-pill--warn'
                                }`}
                              >
                                {c.treatmentStatus.toUpperCase()}
                              </span>
                            )}
                          </div>
                        </div>
                      </label>
                      {cfg.selected && (
                        <div className="pl-5">
                          <input
                            className="text-input !py-0.5 w-full text-[11px] font-mono"
                            placeholder="Pinpoint paras (e.g., paras. 12–15)"
                            value={cfg.pinpoint}
                            onChange={(e) =>
                              setSelectedCitations((prev) => ({
                                ...prev,
                                [c.id]: { ...cfg, pinpoint: e.target.value },
                              }))
                            }
                          />
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </div>

        {/* Compliance options */}
        <section className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 flex flex-wrap items-center gap-4">
          <label className="inline-flex items-center gap-2 cursor-pointer text-[var(--wb-ink)]">
            <input
              type="checkbox"
              checked={aiUsed}
              onChange={(e) => onAiUsedChange(e.target.checked)}
              className="cursor-pointer accent-[var(--wb-accent)]"
            />
            <span>Include court AI disclosure / Rule 4.06.1 authenticity certificate</span>
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer text-[var(--wb-ink)]">
            <input
              type="checkbox"
              checked={redactPiiForFilingCopy}
              onChange={(e) => onRedactPiiForFilingCopyChange(e.target.checked)}
              className="cursor-pointer accent-[var(--wb-accent)]"
            />
            <span>Generate permanently redacted Filing Copy + Service Copy</span>
          </label>
        </section>

        {error && (
          <div className="cfg-error flex items-center gap-2" role="alert">
            <AlertTriangle size={14} className="shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>

      <div className="modal__footer">
        <button type="button" className="btn btn--secondary btn--sm" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button
          type="submit"
          className="btn btn--primary btn--sm"
          disabled={busy}
          data-testid="assemble-single-doc-btn"
        >
          <FileCheck2 size={13} />
          <span>{busy ? 'Assembling & Validating…' : 'Assemble & Validate Document'}</span>
        </button>
      </div>
    </form>
  );
}
