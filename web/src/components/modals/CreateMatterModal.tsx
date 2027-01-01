import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Briefcase,
  CheckCircle2,
  FolderLock,
  Lock,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserCheck,
} from 'lucide-react';
import {
  DEFAULT_JURISDICTIONS,
  SOURCE_ORIGIN_META,
  legalApi,
  type ConflictCheckResult,
  type CreateMatterPartyInput,
  type JurisdictionSummary,
  type Matter,
  type MatterDisclosureMount,
  type PartyRole,
  type PrivacyTier,
  type SourceOrigin,
  type WorkspaceMode,
} from '../../lib/legalApi';
import { Icon } from '../Icon';
import { Modal } from './Modal';

export interface CreateMatterResultMeta {
  autoIntakeMount?: MatterDisclosureMount | null;
}

export interface CreateMatterModalProps {
  workspaceMode: WorkspaceMode;
  defaultJurisdiction?: string;
  jurisdictions?: JurisdictionSummary[];
  onCreated: (matter: Matter, meta?: CreateMatterResultMeta) => void;
  onClose: () => void;
}

interface PartyDraft {
  key: string;
  role: PartyRole;
  fullName: string;
  isMinor: boolean;
  redactInFilings: boolean;
}

const PARTY_ROLES: { value: PartyRole; label: string }[] = [
  { value: 'client', label: 'Client / Self' },
  { value: 'applicant', label: 'Applicant' },
  { value: 'plaintiff', label: 'Plaintiff' },
  { value: 'moving_party', label: 'Moving Party' },
  { value: 'respondent', label: 'Respondent' },
  { value: 'defendant', label: 'Defendant' },
  { value: 'opposing_party', label: 'Opposing Party' },
  { value: 'opposing_counsel', label: 'Opposing Counsel' },
  { value: 'witness', label: 'Witness / Deponent' },
  { value: 'minor', label: 'Minor / Child' },
  { value: 'third_party', label: 'Third Party' },
];

const PRACTICE_AREAS = [
  'Civil Litigation',
  'Family Law',
  'Federal / Judicial Review',
  'Commercial / Corporate',
  'Employment',
  'Real Estate / Tenancy',
  'Criminal / Regulatory',
  'Estates & Trusts',
  'Other',
];

let partyKeyCounter = 1;
const nextPartyKey = () => `party-${partyKeyCounter++}`;

export function CreateMatterModal({
  workspaceMode,
  defaultJurisdiction = 'ca-on-scj-civil',
  jurisdictions: propJurisdictions,
  onCreated,
  onClose,
}: CreateMatterModalProps) {
  const isLawyer = workspaceMode === 'lawyer';
  const [jurisdictions, setJurisdictions] = useState<JurisdictionSummary[]>(
    propJurisdictions?.length ? propJurisdictions : DEFAULT_JURISDICTIONS,
  );

  const initialJurisdiction = useMemo(() => {
    const found = (propJurisdictions?.length ? propJurisdictions : DEFAULT_JURISDICTIONS).find(
      (j) => j.id === defaultJurisdiction,
    );
    return found?.id ?? 'ca-on-scj-civil';
  }, [defaultJurisdiction, propJurisdictions]);

  const [title, setTitle] = useState('');
  const [matterNumber, setMatterNumber] = useState('');
  const [practiceArea, setPracticeArea] = useState('Civil Litigation');
  const [jurisdiction, setJurisdiction] = useState<string>(initialJurisdiction);
  const [courtName, setCourtName] = useState(
    () =>
      (propJurisdictions?.length ? propJurisdictions : DEFAULT_JURISDICTIONS).find(
        (j) => j.id === initialJurisdiction,
      )?.courtName ?? 'Ontario Superior Court of Justice',
  );
  const [courtNameEdited, setCourtNameEdited] = useState(false);
  const [courtFileNumber, setCourtFileNumber] = useState('');
  const [privacyTier, setPrivacyTier] = useState<PrivacyTier>('strict_local');
  const [qcLaw25PiaAttested, setQcLaw25PiaAttested] = useState(false);

  // Optional Read-Only Case / Disclosure Folder for instant 1-step AI auto-fill
  const [folderPath, setFolderPath] = useState('');
  const [folderOrigin, setFolderOrigin] = useState<SourceOrigin>(
    initialJurisdiction === 'ca-criminal' ? 'crown_disclosure' : 'client_provided',
  );
  const [autoFillFromFolder, setAutoFillFromFolder] = useState(true);

  const [parties, setParties] = useState<PartyDraft[]>(() => [
    { key: nextPartyKey(), role: isLawyer ? 'client' : 'applicant', fullName: '', isMinor: false, redactInFilings: false },
    { key: nextPartyKey(), role: 'opposing_party', fullName: '', isMinor: false, redactInFilings: false },
  ]);

  // Lawyer-mode inline Conflict Check state
  const [conflictBusy, setConflictBusy] = useState(false);
  const [conflictResult, setConflictResult] = useState<ConflictCheckResult | null>(null);
  const [conflictStale, setConflictStale] = useState(false);
  const [conflictOverrideAck, setConflictOverrideAck] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (propJurisdictions?.length) {
      setJurisdictions((prev) => (propJurisdictions.length >= prev.length ? propJurisdictions : prev));
    }
    let alive = true;
    legalApi
      .listJurisdictions()
      .then((res) => {
        if (alive && res.jurisdictions?.length) {
          setJurisdictions(res.jurisdictions);
        }
      })
      .catch(() => {
        // Keep DEFAULT_JURISDICTIONS (all 7 rulepacks including ca-qc-cs and us-fed-frcp) fallback
      });
    return () => {
      alive = false;
    };
  }, [propJurisdictions]);

  const activeJurisdiction = useMemo(
    () => jurisdictions.find((j) => j.id === jurisdiction) ?? DEFAULT_JURISDICTIONS[0],
    [jurisdictions, jurisdiction],
  );

  const onJurisdictionChange = (nextId: string) => {
    setJurisdiction(nextId);
    const meta = jurisdictions.find((j) => j.id === nextId);
    if (meta && !courtNameEdited) {
      setCourtName(meta.courtName);
    }
    if (nextId === 'ca-on-scj-family') {
      setPracticeArea('Family Law');
      setPrivacyTier('strict_local');
    } else if (nextId === 'ca-criminal') {
      setPracticeArea('Criminal / Regulatory');
      setFolderOrigin('crown_disclosure');
    } else if (nextId === 'ca-fc') {
      setPracticeArea('Federal / Judicial Review');
    } else if (nextId === 'ca-qc-cs') {
      setPracticeArea('Civil Litigation');
    } else if (nextId === 'us-fed-frcp') {
      setPracticeArea('Civil Litigation');
    }
  };

  const updateParty = (key: string, patch: Partial<PartyDraft>) => {
    setParties((prev) =>
      prev.map((p) => {
        if (p.key !== key) return p;
        const next = { ...p, ...patch };
        // Minors must always default to redacted in court filings
        if (patch.isMinor === true) next.redactInFilings = true;
        if (patch.role === 'minor') {
          next.isMinor = true;
          next.redactInFilings = true;
        }
        return next;
      }),
    );
    if (conflictResult) {
      setConflictStale(true);
      setConflictOverrideAck(false);
    }
  };

  const addPartyRow = () => {
    setParties((prev) => [
      ...prev,
      { key: nextPartyKey(), role: 'opposing_party', fullName: '', isMinor: false, redactInFilings: false },
    ]);
  };

  const removePartyRow = (key: string) => {
    setParties((prev) => (prev.length <= 1 ? prev : prev.filter((p) => p.key !== key)));
    if (conflictResult) {
      setConflictStale(true);
      setConflictOverrideAck(false);
    }
  };

  const validParties = useMemo<CreateMatterPartyInput[]>(
    () =>
      parties
        .map((p) => ({
          role: p.role,
          fullName: p.fullName.trim(),
          isMinor: p.isMinor,
          redactInFilings: p.redactInFilings || p.isMinor,
        }))
        .filter((p) => p.fullName.length > 0),
    [parties],
  );

  const runConflictCheck = async () => {
    if (!validParties.length) {
      setConflictError('Enter at least one party full name before running a conflict check.');
      return;
    }
    setConflictBusy(true);
    setConflictError(null);
    setConflictOverrideAck(false);
    try {
      const res = await legalApi.checkConflicts({
        parties: validParties.map((p) => ({ fullName: p.fullName, role: p.role })),
      });
      setConflictResult(res);
      setConflictStale(false);
    } catch (err) {
      setConflictError((err as Error).message || 'Conflict check failed.');
    } finally {
      setConflictBusy(false);
    }
  };

  const hasUnacknowledgedConflict =
    isLawyer &&
    conflictResult?.status === 'conflict_detected' &&
    !conflictStale &&
    !conflictOverrideAck;

  const canSubmit = title.trim().length > 0 && !busy && !hasUnacknowledgedConflict;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const conflictStatus =
        isLawyer && conflictResult && !conflictStale
          ? conflictResult.status === 'conflict_detected'
            ? 'waived'
            : 'clear'
          : 'pending';

      const res = await legalApi.createMatter({
        title: title.trim(),
        matterNumber: isLawyer && matterNumber.trim() ? matterNumber.trim() : null,
        jurisdiction,
        courtName: courtName.trim() || activeJurisdiction.courtName,
        courtFileNumber: courtFileNumber.trim() || null,
        practiceArea: practiceArea.trim() || null,
        workspaceMode,
        privacyTier,
        qcLaw25PiaAttested: privacyTier === 'zero_retention_cloud' ? qcLaw25PiaAttested : false,
        parties: validParties,
        conflictStatus,
      });

      // If the server did not persist inline parties, attach them explicitly.
      if (res.parties === undefined && validParties.length > 0) {
        for (const p of validParties) {
          await legalApi.addParty(res.matter.id, p).catch(() => {});
        }
      }

      let attachedMount: MatterDisclosureMount | null = null;
      if (folderPath.trim()) {
        try {
          const mRes = await legalApi.attachDisclosureMount(res.matter.id, {
            hostPath: folderPath.trim(),
            sourceOrigin: folderOrigin,
          });
          attachedMount = mRes.mount;
        } catch (mountErr) {
          setError(
            `Matter created, but could not link folder: ${(mountErr as Error).message || 'check path'}`,
          );
          onCreated(res.matter);
          return;
        }
      }

      onCreated(res.matter, {
        autoIntakeMount: attachedMount && autoFillFromFolder ? attachedMount : null,
      });
    } catch (err) {
      setError((err as Error).message || 'Could not create matter.');
      setBusy(false);
    }
  };

  return (
    <Modal onClose={onClose} className="w-[640px] max-w-full" label="Create New Matter">
      <form onSubmit={handleSubmit} className="flex flex-col min-h-0">
        <div className="modal__header">
          <div className="flex items-center gap-2.5 pr-8">
            <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--wb-panel-muted)] text-[var(--wb-ink)] border border-[var(--wb-border)]">
              {isLawyer ? <Briefcase size={14} /> : <UserCheck size={14} />}
            </span>
            <div className="flex items-center gap-2 flex-wrap">
              <div className="modal__title">New Legal Matter</div>
              <span className="wb-pill">
                {isLawyer ? 'Lawyer Mode' : 'Self-Rep Mode'}
              </span>
            </div>
          </div>
          <button type="button" className="modal__close" onClick={onClose} aria-label="Close">
            <Icon name="close" size={14} opacity={0.68} />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-5 text-xs">
          {/* Section 1: Matter Identification */}
          <section className="space-y-3">
            <div className="cfg-section__label">Matter &amp; Court Details</div>

            <div className={isLawyer ? 'grid grid-cols-1 sm:grid-cols-3 gap-3' : 'space-y-3'}>
              <div className={`cfg-field ${isLawyer ? 'sm:col-span-2' : ''}`}>
                <label className="cfg-field__label" htmlFor="matter-title">
                  Matter Title <span className="text-[var(--wb-danger-ink)]">*</span>
                </label>
                <input
                  id="matter-title"
                  data-autofocus
                  className="text-input"
                  placeholder={isLawyer ? 'e.g., Doe v. Acme Corp — Motion for Summary Judgment' : 'e.g., My Tenancy / Family Motion'}
                  value={title}
                  maxLength={140}
                  onChange={(e) => setTitle(e.target.value)}
                  required
                />
              </div>

              {isLawyer && (
                <div className="cfg-field">
                  <label className="cfg-field__label" htmlFor="matter-number">
                    Matter #
                  </label>
                  <input
                    id="matter-number"
                    className="text-input font-mono"
                    placeholder="2026-0042"
                    value={matterNumber}
                    maxLength={48}
                    onChange={(e) => setMatterNumber(e.target.value)}
                  />
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="matter-jurisdiction">
                  Jurisdiction &amp; Rulepack
                </label>
                <select
                  id="matter-jurisdiction"
                  className="text-input"
                  value={jurisdiction}
                  onChange={(e) => onJurisdictionChange(e.target.value)}
                >
                  {jurisdictions.map((j) => (
                    <option key={j.id} value={j.id}>
                      {j.name} ({j.id})
                    </option>
                  ))}
                </select>
                {activeJurisdiction.rulesCitation && (
                  <div className="cfg-field__hint">{activeJurisdiction.rulesCitation}</div>
                )}
                {activeJurisdiction.aiPracticeDirection && (
                  <div className="cfg-field__hint">{activeJurisdiction.aiPracticeDirection}</div>
                )}
              </div>

              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="matter-practice-area">
                  Practice Area
                </label>
                <select
                  id="matter-practice-area"
                  className="text-input"
                  value={practiceArea}
                  onChange={(e) => setPracticeArea(e.target.value)}
                >
                  {PRACTICE_AREAS.map((area) => (
                    <option key={area} value={area}>
                      {area}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="matter-court-name">
                  Court Name
                </label>
                <input
                  id="matter-court-name"
                  className="text-input"
                  placeholder="Ontario Superior Court of Justice"
                  value={courtName}
                  onChange={(e) => {
                    setCourtName(e.target.value);
                    setCourtNameEdited(true);
                  }}
                />
              </div>

              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor="matter-file-number">
                  Court File Number
                </label>
                <input
                  id="matter-file-number"
                  className="text-input font-mono"
                  placeholder="e.g., CV-26-00012345-0000"
                  value={courtFileNumber}
                  onChange={(e) => setCourtFileNumber(e.target.value)}
                />
              </div>
            </div>
          </section>

          {/* Section 2: Privilege & Privacy Tier */}
          <section className="space-y-2.5">
            <div className="cfg-section__label">Privacy &amp; Privilege Tier</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5" role="radiogroup" aria-label="Privacy tier">
              <button
                type="button"
                role="radio"
                aria-checked={privacyTier === 'strict_local'}
                onClick={() => setPrivacyTier('strict_local')}
                className={`text-left rounded-xl border p-3 transition-colors space-y-1 ${
                  privacyTier === 'strict_local'
                    ? 'border-[var(--wb-ink)] bg-[var(--wb-panel)]'
                    : 'border-[var(--wb-border)] bg-[var(--wb-surface)] hover:border-[var(--wb-border-strong)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
                    <Lock size={13} />
                    <span>Strict Local</span>
                  </span>
                  <span className="wb-pill wb-pill--ok">Recommended</span>
                </div>
                <p className="text-[11px] text-[var(--wb-ink-subtle)] leading-relaxed">
                  Loopback Ollama/vLLM only. Hard-blocks cloud APIs, CLI subscriptions, web search,
                  Composio, cloud voice, and run spooling. Best for confidential, criminal, family,
                  youth, or sealed matters.
                </p>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={privacyTier === 'zero_retention_cloud'}
                onClick={() => setPrivacyTier('zero_retention_cloud')}
                className={`text-left rounded-xl border p-3 transition-colors space-y-1 ${
                  privacyTier === 'zero_retention_cloud'
                    ? 'border-[var(--wb-ink)] bg-[var(--wb-panel)]'
                    : 'border-[var(--wb-border)] bg-[var(--wb-surface)] hover:border-[var(--wb-border-strong)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
                    <ShieldCheck size={13} />
                    <span>Zero-Retention Cloud</span>
                  </span>
                  <span className="wb-pill wb-pill--warn">ZDR API</span>
                </div>
                <p className="text-[11px] text-[var(--wb-ink-subtle)] leading-relaxed">
                  Requires a ZDR-verified API credential (e.g. Venice AI Private ZDR / DeepSeek V4.1
                  Flash). Disables prompt caching unless DPA-verified and blocks consumer CLI
                  subscriptions and cloud web grounding.
                </p>
              </button>
            </div>

            {privacyTier === 'zero_retention_cloud' && (
              <label className="flex items-start gap-2.5 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={qcLaw25PiaAttested}
                  onChange={(e) => setQcLaw25PiaAttested(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--wb-accent)]"
                />
                <div className="space-y-0.5">
                  <div className="font-medium text-[var(--wb-ink)]">
                    Quebec Law 25 Cross-Border Transfer PIA Attestation
                  </div>
                  <div className="text-[11px] text-[var(--wb-ink-subtle)] leading-relaxed">
                    Check if this matter involves Quebec residents or proceedings: I attest that a
                    Privacy Impact Assessment (PIA) has been completed for cross-border ZDR API
                    processing under Quebec Law 25 (s. 17).
                  </div>
                </div>
              </label>
            )}
          </section>

          {/* Section 3: Parties & Redaction */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="cfg-section__label">Parties &amp; Redaction Controls</div>
              <button
                type="button"
                className="link-btn link-btn--small inline-flex items-center gap-1"
                onClick={addPartyRow}
              >
                <Plus size={12} />
                <span>Add Party</span>
              </button>
            </div>

            <div className="space-y-2">
              {parties.map((p, idx) => (
                <div
                  key={p.key}
                  className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-2.5 space-y-2"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                    <select
                      aria-label={`Party ${idx + 1} role`}
                      className="text-input sm:col-span-4"
                      value={p.role}
                      onChange={(e) => updateParty(p.key, { role: e.target.value as PartyRole })}
                    >
                      {PARTY_ROLES.map((r) => (
                        <option key={r.value} value={r.value}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                    <input
                      aria-label={`Party ${idx + 1} full name`}
                      className="text-input sm:col-span-7"
                      placeholder="Full legal name (individual or corporation)"
                      value={p.fullName}
                      onChange={(e) => updateParty(p.key, { fullName: e.target.value })}
                    />
                    <div className="sm:col-span-1 flex justify-end">
                      <button
                        type="button"
                        className="cfg-icon-btn"
                        disabled={parties.length <= 1}
                        onClick={() => removePartyRow(p.key)}
                        aria-label={`Remove party ${idx + 1}`}
                        title="Remove party"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-4 pl-0.5 text-[11.5px] text-[var(--wb-ink-muted)]">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={p.isMinor}
                        onChange={(e) => updateParty(p.key, { isMinor: e.target.checked })}
                      />
                      <span>Minor / Child</span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={p.redactInFilings || p.isMinor}
                        disabled={p.isMinor}
                        onChange={(e) => updateParty(p.key, { redactInFilings: e.target.checked })}
                      />
                      <span>
                        Redact in public filings {p.isMinor ? '(enforced for minors)' : '(initials only)'}
                      </span>
                    </label>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Section 1b: Optional Local Case / Disclosure Folder for AI Auto-Fill */}
          <section className="space-y-2.5">
            <div className="cfg-section__label inline-flex items-center gap-1.5">
              <FolderLock size={12} />
              <span>Client / Case Folder (Optional — Read-Only AI Auto-Fill)</span>
            </div>
            <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 space-y-2.5">
              <div className="text-[11px] text-[var(--wb-ink-muted)] leading-snug">
                Point to a local folder of filings or disclosure. Chief of Staff links it{' '}
                <strong>read-only</strong> (zero duplication) and can automatically extract the
                court file #, parties, deadlines, conflicts, and CRM client for your 1-click approval.
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  type="text"
                  className="text-input font-mono sm:col-span-2"
                  placeholder="/home/user/Downloads/legal/Client-Case-Folder"
                  value={folderPath}
                  onChange={(e) => setFolderPath(e.target.value)}
                  data-testid="create-matter-folder-input"
                />
                <select
                  className="text-input"
                  value={folderOrigin}
                  onChange={(e) => setFolderOrigin(e.target.value as SourceOrigin)}
                  aria-label="Folder source origin"
                >
                  {(Object.keys(SOURCE_ORIGIN_META) as SourceOrigin[]).map((key) => (
                    <option key={key} value={key}>
                      {SOURCE_ORIGIN_META[key].shortLabel}
                    </option>
                  ))}
                </select>
              </div>
              {folderPath.trim().length > 0 && (
                <label className="flex items-center gap-2 text-[11.5px] text-[var(--wb-ink)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoFillFromFolder}
                    onChange={(e) => setAutoFillFromFolder(e.target.checked)}
                    className="h-4 w-4 shrink-0 cursor-pointer accent-[var(--wb-accent)]"
                  />
                  <span>
                    Auto-fill court details, parties, deadlines, conflict check &amp; CRM from this
                    folder right after creation
                  </span>
                </label>
              )}
            </div>
          </section>

          {/* Section 4: Lawyer Mode Inline Conflict Check */}
          {isLawyer && (
            <section className="space-y-2.5">
              <div className="cfg-section__label">Conflict of Interest Check</div>
              <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="text-[11.5px] text-[var(--wb-ink-muted)]">
                    Screen entered party names against existing matters before opening (
                    <em>MacDonald Estate</em> ethical wall).
                  </div>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm shrink-0"
                    disabled={conflictBusy || validParties.length === 0}
                    onClick={runConflictCheck}
                  >
                    <Search size={13} />
                    <span>{conflictBusy ? 'Checking…' : 'Run Conflict Check'}</span>
                  </button>
                </div>

                {conflictError && (
                  <div className="cfg-error text-xs">{conflictError}</div>
                )}

                {conflictResult && conflictStale && (
                  <div className="rounded-lg bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2.5 py-1.5 text-[11.5px]">
                    Parties were modified after the last check — re-run Conflict Check to confirm.
                  </div>
                )}

                {conflictResult && !conflictStale && conflictResult.status === 'clear' && (
                  <div className="flex items-center gap-2 rounded-lg bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] px-2.5 py-2 text-[11.5px]">
                    <CheckCircle2 size={14} className="shrink-0" />
                    <span>
                      <strong>Conflict check clear.</strong> No opposing-party matches found across
                      existing matters.
                    </span>
                  </div>
                )}

                {conflictResult && !conflictStale && conflictResult.status === 'conflict_detected' && (
                  <div className="rounded-lg border border-[var(--wb-danger-ink)]/30 bg-[var(--wb-danger-bg)] p-3 space-y-2">
                    <div className="flex items-center gap-2 font-semibold text-[var(--wb-danger-ink)]">
                      <ShieldAlert size={15} className="shrink-0" />
                      <span>
                        Potential Conflict Detected ({conflictResult.matches.length}{' '}
                        {conflictResult.matches.length === 1 ? 'match' : 'matches'})
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {conflictResult.matches.map((m, i) => (
                        <div
                          key={`${m.matterId}-${m.existingPartyName}-${i}`}
                          className="rounded-lg bg-[var(--wb-panel)] border border-[var(--wb-border)] px-2.5 py-1.5 text-[11.5px]"
                        >
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="font-medium text-[var(--wb-ink)]">
                              {m.queriedName} ↔ {m.existingPartyName}
                            </span>
                            <span className={`wb-pill ${m.severity === 'high' ? 'wb-pill--danger' : 'wb-pill--warn'}`}>
                              {m.matchType} · {m.existingPartyRole}
                            </span>
                          </div>
                          <div className="text-[11px] text-[var(--wb-ink-subtle)] mt-0.5">
                            Existing matter: <strong>{m.matterTitle}</strong>
                            {m.matterNumber ? ` (${m.matterNumber})` : ''}
                          </div>
                        </div>
                      ))}
                    </div>
                    <label className="flex items-start gap-2 pt-1 text-[11.5px] text-[var(--wb-ink)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={conflictOverrideAck}
                        onChange={(e) => setConflictOverrideAck(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--wb-accent)]"
                      />
                      <span>
                        I have reviewed these matches and confirmed ethical-wall clearance or
                        informed written waiver to open this matter.
                      </span>
                    </label>
                  </div>
                )}
              </div>
            </section>
          )}

          {error && (
            <div className="cfg-error flex items-center gap-2" role="alert">
              <AlertTriangle size={14} className="shrink-0" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <div className="modal__footer">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn--primary btn--sm"
            disabled={!canSubmit}
            title={
              hasUnacknowledgedConflict
                ? 'Review and acknowledge conflict matches before creating matter'
                : undefined
            }
          >
            {busy ? 'Creating Matter…' : 'Create Matter'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
