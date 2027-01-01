import { useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  FilePlus2,
  MessageSquare,
  Plus,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../../lib/api';
import { useStore } from '../../store';
import { Modal } from './Modal';
import {
  DEFAULT_JURISDICTIONS,
  legalApi,
  type Matter,
  type SrlIntakeResult,
  type SrlSituationCategory,
} from '../../lib/legalApi';

export interface SrlIntakeWizardModalProps {
  matter?: Matter | null;
  onClose: () => void;
  onCompleted: (result: SrlIntakeResult) => void;
  onLaunchAction?: (action: 'open_builder' | 'upload_evidence') => void;
}

const SITUATION_CARDS: {
  id: SrlSituationCategory;
  title: string;
  desc: string;
  defaultJurisdiction: string;
}[] = [
  {
    id: 'small_claims',
    title: 'Small Claims Dispute (≤ $50,000)',
    desc: 'Unpaid invoices, property damage, breach of contract, or consumer refund (Ontario Small Claims Form 7A).',
    defaultJurisdiction: 'ca-on-small-claims',
  },
  {
    id: 'landlord_tenant',
    title: 'Landlord & Tenant (LTB)',
    desc: 'Repairs, harassment, illegal eviction, rent deposit, or maintenance issues (LTB T2 / T6).',
    defaultJurisdiction: 'ca-on-tribunals',
  },
  {
    id: 'human_rights',
    title: 'Human Rights Tribunal (HRTO)',
    desc: 'Workplace, housing, or services discrimination claim (HRTO Form 1, Strict Local).',
    defaultJurisdiction: 'ca-on-tribunals',
  },
  {
    id: 'family',
    title: 'Family Court Matter',
    desc: 'Parenting, support, or urgent family motion with mandatory Rule 1.2(1) dual-copy redaction.',
    defaultJurisdiction: 'ca-on-scj-family',
  },
  {
    id: 'civil_motion',
    title: 'Superior Court Civil Motion',
    desc: 'Higher-value civil court motion, injunction, or responding motion record.',
    defaultJurisdiction: 'ca-on-scj-civil',
  },
  {
    id: 'federal_jr',
    title: 'Federal Judicial Review',
    desc: 'Challenging an immigration or federal tribunal/board decision (Federal Court Form 359).',
    defaultJurisdiction: 'ca-fc',
  },
  {
    id: 'criminal_charter',
    title: 'Criminal / Charter Application',
    desc: 'Section 11(b) delay, s. 8/24(2) exclusion, or disclosure motion (Strict Local only).',
    defaultJurisdiction: 'ca-criminal',
  },
];

const QUICK_REGIONS: { label: string; jurisdictionId: string }[] = [
  { label: 'BC Supreme Court', jurisdictionId: 'ca-bc-sc' },
  { label: 'Alberta King’s Bench', jurisdictionId: 'ca-ab-kb' },
  { label: 'Québec Cour supérieure', jurisdictionId: 'ca-qc-cs' },
  { label: 'US Federal (FRCP)', jurisdictionId: 'us-fed-frcp' },
];

export function SrlIntakeWizardModal({
  matter,
  onClose,
  onCompleted,
  onLaunchAction,
}: SrlIntakeWizardModalProps) {
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [situation, setSituation] = useState<SrlSituationCategory>('small_claims');
  const [jurisdictionId, setJurisdictionId] = useState<string>(matter?.jurisdiction || 'ca-on-small-claims');
  const [courtFileNumber, setCourtFileNumber] = useState(matter?.courtFileNumber || '');
  const [myFullName, setMyFullName] = useState('');
  const [myRole, setMyRole] = useState('');
  const [opposingText, setOpposingText] = useState('');
  const [minorsText, setMinorsText] = useState('');
  const [summaryPlainEnglish, setSummaryPlainEnglish] = useState('');
  const [reliefSought, setReliefSought] = useState('');
  const [hearingDate, setHearingDate] = useState('');
  const [serviceDate, setServiceDate] = useState('');
  const [keyEvents, setKeyEvents] = useState<{ date: string; description: string }[]>([
    { date: '', description: '' },
  ]);
  const [applyToCurrentMatter, setApplyToCurrentMatter] = useState(Boolean(matter));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SrlIntakeResult | null>(null);

  const selectSituation = (cat: SrlSituationCategory) => {
    setSituation(cat);
    const hit = SITUATION_CARDS.find((c) => c.id === cat);
    if (hit && !matter) {
      setJurisdictionId(hit.defaultJurisdiction);
    }
  };

  const handleSubmit = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const opposingNames = opposingText
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2);
      const minorNames = minorsText
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2);
      const res = await legalApi.applySrlIntake({
        matterId: applyToCurrentMatter && matter ? matter.id : undefined,
        situationCategory: situation,
        jurisdictionId,
        courtFileNumber: courtFileNumber.trim() || undefined,
        myFullName: myFullName.trim(),
        myRole: myRole.trim() || undefined,
        opposingNames,
        minorNames,
        summaryPlainEnglish: summaryPlainEnglish.trim(),
        reliefSought: reliefSought.trim(),
        keyEvents: keyEvents.filter((e) => e.date.trim() || e.description.trim()),
        hearingDate: hearingDate.trim() || undefined,
        serviceDate: serviceDate.trim() || undefined,
      });
      setResult(res);
      onCompleted(res);
    } catch (err) {
      setError((err as Error).message || 'Could not complete guided intake.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal onClose={onClose} label="Plain-English Guided Case Setup" className="modal--wide max-w-2xl">
      <div className="modal__head flex items-center justify-between px-4 py-3 border-b border-[var(--wb-border)]">
        <span className="font-semibold text-sm text-[var(--wb-ink)]">Plain-English Guided Case Setup</span>
        <button type="button" className="cfg-icon-btn !w-7 !h-7" onClick={onClose} aria-label="Close">
          <X size={14} />
        </button>
      </div>
      <div className="p-4 space-y-4 text-xs max-h-[82vh] overflow-y-auto" data-testid="srl-intake-wizard-modal">
        <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] p-2.5 flex items-start gap-2 text-[11px]">
          <ShieldAlert size={14} className="shrink-0 mt-0.5" />
          <span>
            <strong>Information &amp; organization tool only (not legal advice):</strong> Answer in plain
            English. This wizard sets up your isolated case folder, auto-flags any children’s names for
            redaction, calculates court deadlines, and builds a starter draft you review and sign yourself.
          </span>
        </div>

        {!result && (
          <div className="flex items-center gap-1.5 text-[11px]">
            {[
              [1, '1. Situation'],
              [2, '2. People'],
              [3, '3. Story & Dates'],
              [4, '4. Build Folder'],
            ].map(([n, label]) => (
              <span
                key={n}
                className={`wb-pill ${step === n ? 'border-[var(--wb-ink)] font-semibold text-[var(--wb-ink)]' : ''}`}
              >
                {label}
              </span>
            ))}
          </div>
        )}

        {result ? (
          <div className="space-y-3" data-testid="srl-intake-success">
            <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] p-3 space-y-1.5">
              <div className="font-semibold inline-flex items-center gap-1.5 text-sm">
                <CheckCircle2 size={15} />
                <span>Case Folder Ready: {result.matter.title}</span>
              </div>
              <div className="text-[11.5px]">
                Added <strong>{result.partiesAdded}</strong> party record(s),{' '}
                <strong>{result.deadlinesAdded}</strong> computed court deadline(s), and generated{' '}
                <code>{result.starterDraftRelPath}</code>. Recommended starter form:{' '}
                <code>{result.recommendedFormId}</code>.
              </div>
            </div>
            <div className="panel-card p-3 space-y-1.5">
              <div className="font-semibold text-[var(--wb-ink)]">Recommended Next Steps</div>
              <ol className="list-decimal pl-4 space-y-1 text-[11.5px] text-[var(--wb-ink-muted)]">
                {result.nextSteps.map((ns, i) => (
                  <li key={i}>{ns}</li>
                ))}
              </ol>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {onLaunchAction && (
                <>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm text-xs"
                    onClick={() => {
                      onClose();
                      onLaunchAction('upload_evidence');
                    }}
                  >
                    <Upload size={12} />
                    <span>Upload Evidence</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm text-xs"
                    onClick={() => {
                      onClose();
                      onLaunchAction('open_builder');
                    }}
                  >
                    <FilePlus2 size={12} />
                    <span>Open Starter Form</span>
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn btn--secondary btn--sm text-xs"
                onClick={async () => {
                  const store = useStore.getState();
                  const target =
                    store.bots.find((b) => b.id === store.selectedBotId) ??
                    store.bots.find((b) => /legal director/i.test(b.name)) ??
                    store.bots[0];
                  if (target) {
                    if (store.selectedBotId !== target.id) store.selectBot(target.id);
                    await api.send(
                      target.id,
                      `I just completed Guided Case Setup for "${result.matter.title}". Please review my starter draft (${result.starterDraftRelPath}) and deadlines, and walk me through my very first step in plain English.`,
                      { matterId: result.matter.id },
                    );
                  }
                  onClose();
                }}
              >
                <MessageSquare size={12} />
                <span>Start Coaching in Chat</span>
              </button>
              <button type="button" className="btn btn--primary btn--sm" onClick={onClose}>
                Open Case Guide
              </button>
            </div>
          </div>
        ) : step === 1 ? (
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {SITUATION_CARDS.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => selectSituation(card.id)}
                  className={`text-left rounded-xl border p-2.5 transition-colors cursor-pointer ${
                    situation === card.id
                      ? 'border-[var(--wb-ink)] bg-[var(--wb-panel-muted)]'
                      : 'border-[var(--wb-border)] hover:border-[var(--wb-border-strong)]'
                  }`}
                >
                  <div className="font-semibold text-[var(--wb-ink)]">{card.title}</div>
                  <div className="text-[11px] text-[var(--wb-ink-subtle)] mt-0.5 leading-snug">
                    {card.desc}
                  </div>
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className="text-[var(--wb-ink-subtle)]">Outside Ontario? Quick pick:</span>
              {QUICK_REGIONS.map((r) => (
                <button
                  key={r.jurisdictionId}
                  type="button"
                  className={`wb-pill cursor-pointer hover:border-[var(--wb-ink)] ${
                    jurisdictionId === r.jurisdictionId ? 'border-[var(--wb-ink)] font-semibold text-[var(--wb-ink)]' : ''
                  }`}
                  onClick={() => {
                    setSituation('civil_motion');
                    setJurisdictionId(r.jurisdictionId);
                  }}
                >
                  {r.label}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="intake-jur">
                  Court / Tribunal Rulepack
                </label>
                <select
                  id="intake-jur"
                  className="text-input"
                  value={jurisdictionId}
                  onChange={(e) => setJurisdictionId(e.target.value)}
                >
                  {DEFAULT_JURISDICTIONS.map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.shortName} — {j.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="intake-file-no">
                  Court File Number (if already assigned)
                </label>
                <input
                  id="intake-file-no"
                  className="text-input font-mono"
                  placeholder="Optional — leave blank if starting new"
                  value={courtFileNumber}
                  onChange={(e) => setCourtFileNumber(e.target.value)}
                />
              </div>
            </div>
          </div>
        ) : step === 2 ? (
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="intake-my-name">
                  Your Full Legal Name *
                </label>
                <input
                  id="intake-my-name"
                  className="text-input"
                  placeholder="e.g., Jordan Patel"
                  value={myFullName}
                  onChange={(e) => setMyFullName(e.target.value)}
                  required
                />
              </div>
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="intake-my-role">
                  Your Role (optional)
                </label>
                <input
                  id="intake-my-role"
                  className="text-input"
                  placeholder="e.g., Plaintiff / Tenant / Applicant"
                  value={myRole}
                  onChange={(e) => setMyRole(e.target.value)}
                />
              </div>
            </div>
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="intake-opposing">
                Other Side / Opposing Party Name(s) (comma or newline separated)
              </label>
              <textarea
                id="intake-opposing"
                rows={2}
                className="text-input"
                placeholder="e.g., Maplewood Property Corp., Alex Smith"
                value={opposingText}
                onChange={(e) => setOpposingText(e.target.value)}
              />
            </div>
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="intake-minors">
                Any Minor Children Involved? (auto-flagged for permanent redaction &amp; Strict Local)
              </label>
              <input
                id="intake-minors"
                className="text-input"
                placeholder="Optional — comma-separated full names to auto-redact in public filings"
                value={minorsText}
                onChange={(e) => setMinorsText(e.target.value)}
              />
            </div>
          </div>
        ) : step === 3 ? (
          <div className="space-y-3">
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="intake-summary">
                What happened? (Plain English, facts you personally know) *
              </label>
              <textarea
                id="intake-summary"
                rows={3}
                className="text-input"
                placeholder="Describe what happened, when, and what agreements, receipts, or messages you have."
                value={summaryPlainEnglish}
                onChange={(e) => setSummaryPlainEnglish(e.target.value)}
              />
            </div>
            <div className="cfg-field">
              <label className="cfg-field__label" htmlFor="intake-relief">
                What order or outcome are you asking the court/tribunal for? *
              </label>
              <textarea
                id="intake-relief"
                rows={2}
                className="text-input"
                placeholder="e.g., Return of $4,200 security deposit + filing fee, or order to repair heating within 14 days."
                value={reliefSought}
                onChange={(e) => setReliefSought(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="intake-hearing">
                  Scheduled Hearing Date (optional — auto-computes deadlines)
                </label>
                <input
                  id="intake-hearing"
                  type="date"
                  className="text-input font-mono"
                  value={hearingDate}
                  onChange={(e) => setHearingDate(e.target.value)}
                />
              </div>
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="intake-service">
                  Date You Were Served (optional — if responding)
                </label>
                <input
                  id="intake-service"
                  type="date"
                  className="text-input font-mono"
                  value={serviceDate}
                  onChange={(e) => setServiceDate(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="cfg-field__label">Key Timeline Events (optional)</span>
                <button
                  type="button"
                  className="link-btn link-btn--small inline-flex items-center gap-1"
                  onClick={() => setKeyEvents((prev) => [...prev, { date: '', description: '' }])}
                >
                  <Plus size={11} />
                  <span>Add Event</span>
                </button>
              </div>
              {keyEvents.map((ev, idx) => (
                <div key={idx} className="flex items-center gap-1.5">
                  <input
                    type="date"
                    className="text-input !py-1 w-36 font-mono text-xs"
                    value={ev.date}
                    onChange={(e) =>
                      setKeyEvents((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, date: e.target.value } : row)),
                      )
                    }
                  />
                  <input
                    className="text-input !py-1 flex-1 text-xs"
                    placeholder="What happened on this date?"
                    value={ev.description}
                    onChange={(e) =>
                      setKeyEvents((prev) =>
                        prev.map((row, i) => (i === idx ? { ...row, description: e.target.value } : row)),
                      )
                    }
                  />
                  {keyEvents.length > 1 && (
                    <button
                      type="button"
                      className="cfg-icon-btn !w-6 !h-6"
                      onClick={() => setKeyEvents((prev) => prev.filter((_, i) => i !== idx))}
                      aria-label="Remove event"
                    >
                      <Trash2 size={11} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="panel-card p-3 space-y-1.5">
              <div className="font-semibold text-[var(--wb-ink)]">Ready to Build Your Case Folder</div>
              <div className="text-[11.5px] text-[var(--wb-ink-muted)] space-y-1">
                <div><strong>Situation:</strong> {SITUATION_CARDS.find((c) => c.id === situation)?.title}</div>
                <div><strong>Court / Rulepack:</strong> <code>{jurisdictionId}</code></div>
                <div><strong>Your Name:</strong> {myFullName || '(missing)'}</div>
                <div><strong>Other Side:</strong> {opposingText.trim() || '(none entered)'}</div>
                {hearingDate && <div><strong>Hearing Date:</strong> <code>{hearingDate}</code></div>}
                {serviceDate && <div><strong>Service Date:</strong> <code>{serviceDate}</code></div>}
              </div>
            </div>
            {matter && (
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={applyToCurrentMatter}
                  onChange={(e) => setApplyToCurrentMatter(e.target.checked)}
                />
                <span>Populate current active matter (<strong>{matter.title}</strong>) instead of creating a new one</span>
              </label>
            )}
          </div>
        )}

        {error && <div className="cfg-error text-xs">{error}</div>}

        {!result && (
          <div className="flex items-center justify-between pt-2 border-t border-[var(--wb-border)]">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => (step > 1 ? setStep((s) => (s - 1) as 1 | 2 | 3 | 4) : onClose())}
            >
              <ArrowLeft size={12} />
              <span>{step > 1 ? 'Back' : 'Cancel'}</span>
            </button>
            {step < 4 ? (
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={
                  (step === 2 && myFullName.trim().length < 2) ||
                  (step === 3 &&
                    (summaryPlainEnglish.trim().length < 5 || reliefSought.trim().length < 3))
                }
                onClick={() => setStep((s) => (s + 1) as 1 | 2 | 3 | 4)}
              >
                <span>Next</span>
                <ArrowRight size={12} />
              </button>
            ) : (
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={
                  submitting ||
                  myFullName.trim().length < 2 ||
                  summaryPlainEnglish.trim().length < 5 ||
                  reliefSought.trim().length < 3
                }
                onClick={() => void handleSubmit()}
                data-testid="srl-intake-submit-btn"
              >
                <Sparkles size={12} />
                <span>{submitting ? 'Building Case Folder…' : 'Build Case Folder & Deadlines'}</span>
              </button>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
