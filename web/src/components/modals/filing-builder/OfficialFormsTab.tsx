import { useRef, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import { AlertTriangle, FileCheck2, Upload } from 'lucide-react';
import type {
  InspectedFormTemplate,
  JurisdictionSummary,
  MatterEvidence,
  OfficialFormTemplate,
} from '../../../lib/legalApi';

export interface OfficialFormsTabProps {
  activeJurisdiction: JurisdictionSummary;
  formSourceMode: 'builtin' | 'uploaded';
  onSwitchSourceMode: (mode: 'builtin' | 'uploaded') => void;
  officialForms: OfficialFormTemplate[];
  activeOfficialForm: OfficialFormTemplate | null;
  onSelectOfficialForm: (id: string) => void;
  officialFormValues: Record<string, unknown>;
  setOfficialFormValues: Dispatch<SetStateAction<Record<string, unknown>>>;
  evidence: MatterEvidence[];
  selectedUploadEvidenceId: string;
  onInspectUploadedForm: (evidenceId: string) => void;
  onUploadFormTemplate?: (file: File) => Promise<void> | void;
  uploadingFormTemplate?: boolean;
  inspectBusy: boolean;
  inspectedTemplate: InspectedFormTemplate | null;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onSubmit: (e: FormEvent) => void;
}

export function OfficialFormsTab({
  activeJurisdiction,
  formSourceMode,
  onSwitchSourceMode,
  officialForms,
  activeOfficialForm,
  onSelectOfficialForm,
  officialFormValues,
  setOfficialFormValues,
  evidence,
  selectedUploadEvidenceId,
  onInspectUploadedForm,
  onUploadFormTemplate,
  uploadingFormTemplate = false,
  inspectBusy,
  inspectedTemplate,
  error,
  busy,
  onClose,
  onSubmit,
}: OfficialFormsTabProps) {
  const uploadRef = useRef<HTMLInputElement>(null);
  return (
    <form onSubmit={onSubmit} className="flex-1 min-h-0 flex flex-col">
      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="segmented" role="group" aria-label="Official form source">
            <button
              type="button"
              aria-pressed={formSourceMode === 'builtin'}
              className={formSourceMode === 'builtin' ? 'is-active' : ''}
              onClick={() => onSwitchSourceMode('builtin')}
            >
              Built-in Court Forms ({officialForms.length})
            </button>
            <button
              type="button"
              aria-pressed={formSourceMode === 'uploaded'}
              className={formSourceMode === 'uploaded' ? 'is-active' : ''}
              onClick={() => onSwitchSourceMode('uploaded')}
            >
              Fill Uploaded AcroForm PDF / DOCX
            </button>
          </div>
          {formSourceMode === 'builtin' && activeOfficialForm?.officialSourceUrl && (
            <a
              href={activeOfficialForm.officialSourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="link-btn link-btn--small text-[11px]"
            >
              Official Government Portal ↗
            </a>
          )}
        </div>

        {formSourceMode === 'builtin' ? (
          <div className="space-y-3">
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="official-form-select">
                Select Official Court Form ({activeJurisdiction.shortName})
              </label>
              <select
                id="official-form-select"
                className="text-input"
                value={activeOfficialForm?.id ?? ''}
                onChange={(e) => onSelectOfficialForm(e.target.value)}
              >
                {officialForms.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.title} ({f.ruleRef})
                  </option>
                ))}
              </select>
            </div>

            {activeOfficialForm && (
              <>
                <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2.5 text-[11.5px] text-[var(--wb-ink-muted)]">
                  <strong className="text-[var(--wb-ink)]">{activeOfficialForm.ruleRef}: </strong>
                  {activeOfficialForm.description}
                </div>

                <div className="space-y-3">
                  {activeOfficialForm.fields.map((field) => (
                    <div key={field.id} className="cfg-field">
                      {field.type === 'checkbox' ? (
                        <label className="inline-flex items-center gap-2 cursor-pointer text-[var(--wb-ink)]">
                          <input
                            type="checkbox"
                            checked={Boolean(officialFormValues[field.id])}
                            onChange={(e) =>
                              setOfficialFormValues((prev) => ({
                                ...prev,
                                [field.id]: e.target.checked,
                              }))
                            }
                            className="accent-[var(--wb-accent)]"
                          />
                          <span>{field.label}</span>
                        </label>
                      ) : (
                        <>
                          <label className="cfg-field__label" htmlFor={`of-${field.id}`}>
                            {field.label}
                            {field.required ? ' *' : ''}
                          </label>
                          {field.type === 'textarea' ? (
                            <textarea
                              id={`of-${field.id}`}
                              rows={3}
                              required={field.required}
                              placeholder={field.placeholder}
                              className="text-input"
                              value={String(officialFormValues[field.id] ?? '')}
                              onChange={(e) =>
                                setOfficialFormValues((prev) => ({
                                  ...prev,
                                  [field.id]: e.target.value,
                                }))
                              }
                            />
                          ) : field.type === 'select' ? (
                            <select
                              id={`of-${field.id}`}
                              className="text-input"
                              value={String(officialFormValues[field.id] ?? field.options?.[0] ?? '')}
                              onChange={(e) =>
                                setOfficialFormValues((prev) => ({
                                  ...prev,
                                  [field.id]: e.target.value,
                                }))
                              }
                            >
                              {(field.options ?? []).map((opt) => (
                                <option key={opt} value={opt}>
                                  {opt}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              id={`of-${field.id}`}
                              type={field.type === 'date' ? 'date' : 'text'}
                              required={field.required}
                              placeholder={field.placeholder}
                              className="text-input"
                              value={String(officialFormValues[field.id] ?? '')}
                              onChange={(e) =>
                                setOfficialFormValues((prev) => ({
                                  ...prev,
                                  [field.id]: e.target.value,
                                }))
                              }
                            />
                          )}
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2.5 text-[11.5px] text-[var(--wb-ink-muted)]">
              Upload any official government fillable <strong>AcroForm PDF</strong> or{' '}
              <strong>Word (.docx)</strong> template with <code>{'{{field}}'}</code> placeholders
              into the matter’s Evidence tab, then select it below to auto-detect its fields, fill
              them deterministically, and flatten to archival PDF/A-2b.
            </div>
            <div className="cfg-field">
              <div className="flex items-center justify-between gap-2">
                <label className="cfg-field__label" htmlFor="uploaded-form-select">
                  Choose Uploaded Government Form Template
                </label>
                {onUploadFormTemplate && (
                  <>
                    <input
                      ref={uploadRef}
                      type="file"
                      accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        e.target.value = '';
                        if (f) void onUploadFormTemplate(f);
                      }}
                    />
                    <button
                      type="button"
                      className="link-btn link-btn--small inline-flex items-center gap-1"
                      disabled={uploadingFormTemplate}
                      onClick={() => uploadRef.current?.click()}
                    >
                      <Upload size={11} />
                      <span>{uploadingFormTemplate ? 'Uploading…' : 'Upload Form PDF/DOCX'}</span>
                    </button>
                  </>
                )}
              </div>
              <select
                id="uploaded-form-select"
                className="text-input"
                value={selectedUploadEvidenceId}
                onChange={(e) => onInspectUploadedForm(e.target.value)}
              >
                <option value="">Select a PDF or DOCX from Matter Evidence…</option>
                {evidence
                  .filter((ev) => /\.(pdf|docx)$/i.test(ev.relPath))
                  .map((ev) => (
                    <option key={ev.id} value={ev.id}>
                      {ev.exhibitLabel ? `[${ev.exhibitLabel}] ` : ''}
                      {ev.filename || ev.relPath.split('/').pop()}
                    </option>
                  ))}
              </select>
            </div>

            {inspectBusy && (
              <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                Inspecting AcroForm / DOCX template fields…
              </div>
            )}

            {inspectedTemplate && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-[var(--wb-ink)]">
                    Detected {inspectedTemplate.fieldCount} fillable field
                    {inspectedTemplate.fieldCount === 1 ? '' : 's'} ({inspectedTemplate.format})
                  </span>
                </div>
                {inspectedTemplate.fields.length === 0 ? (
                  <div className="panel-card p-3 text-[11px] text-[var(--wb-ink-subtle)]">
                    No interactive AcroForm fields or <code>{'{{placeholder}}'}</code> tags detected
                    in this file. You can still flatten it to PDF/A-2b or use a Built-in Court Form
                    above.
                  </div>
                ) : (
                  inspectedTemplate.fields.map((f) => (
                    <div key={f.id} className="cfg-field">
                      {f.type === 'checkbox' ? (
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(officialFormValues[f.id])}
                            onChange={(e) =>
                              setOfficialFormValues((prev) => ({
                                ...prev,
                                [f.id]: e.target.checked,
                              }))
                            }
                          />
                          <span>{f.label}</span>
                        </label>
                      ) : (
                        <>
                          <label className="cfg-field__label" htmlFor={`uf-${f.id}`}>
                            {f.label} <span className="font-mono opacity-60">({f.id})</span>
                          </label>
                          <input
                            id={`uf-${f.id}`}
                            className="text-input"
                            value={String(officialFormValues[f.id] ?? '')}
                            onChange={(e) =>
                              setOfficialFormValues((prev) => ({
                                ...prev,
                                [f.id]: e.target.value,
                              }))
                            }
                          />
                        </>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}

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
          disabled={
            busy || (formSourceMode === 'builtin' ? !activeOfficialForm : !selectedUploadEvidenceId)
          }
          data-testid="fill-official-form-btn"
        >
          <FileCheck2 size={13} />
          <span>{busy ? 'Filling & Flattening to PDF/A…' : 'Fill & Flatten to PDF/A-2b'}</span>
        </button>
      </div>
    </form>
  );
}
