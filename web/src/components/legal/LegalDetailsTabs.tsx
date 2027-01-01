import { useCallback, useEffect, useRef, useState } from 'react';
import { FilePlus2, Plus, Scale } from 'lucide-react';
import {
  isSafeExternalUrl,
  legalApi,
  type CaseGuideActionKind,
  type CaseGuideStep,
  type Matter,
  type MatterCitation,
  type MatterDeadline,
  type MatterEvidence,
  type MatterTimeEntry,
  type WorkspaceMode,
} from '../../lib/legalApi';
import { api } from '../../lib/api';
import { tLegal, useUiLang } from '../../lib/i18n';
import { useStore } from '../../store';
import { FilingBuilderModal } from '../modals/FilingBuilderModal';
import { CaseCoachPanel } from './CaseCoachPanel';
import { CitationsTab } from './CitationsTab';
import { ClientPortalView } from './ClientPortalView';
import { CostsOutlineSection } from './CostsOutlineSection';
import { DeadlinesTab } from './DeadlinesTab';
import { EvidenceTab } from './EvidenceTab';
import { LegalCalculatorsSection } from './LegalCalculatorsSection';
import { LegalJobsBanner } from './LegalJobsBanner';
import { TimeLogTab } from './TimeLogTab';
import { TimelineAndPrecedentsPanel } from './TimelineAndPrecedentsPanel';

export type LegalTabKey =
  | 'guide'
  | 'evidence'
  | 'citations'
  | 'deadlines'
  | 'timeline'
  | 'calculators'
  | 'time';

export interface LegalDetailsTabsProps {
  matter: Matter | null;
  workspaceMode: WorkspaceMode;
  initialTab?: LegalTabKey;
  onOpenCreateMatter?: () => void;
  onPreviewArtifact?: (relPath: string) => void;
}

export function LegalDetailsTabs({
  matter,
  workspaceMode,
  initialTab = 'guide',
  onOpenCreateMatter,
  onPreviewArtifact,
}: LegalDetailsTabsProps) {
  const [tab, setTab] = useState<LegalTabKey>(initialTab);
  const lang = useUiLang((s) => s.lang);
  const [guideRev, setGuideRev] = useState(0);
  const bumpGuide = useCallback(() => setGuideRev((n) => n + 1), []);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [builderInitialTab, setBuilderInitialTab] = useState<'single' | 'bundle' | 'forms'>('single');
  const [showUpload, setShowUpload] = useState(false);

  const [evidence, setEvidence] = useState<MatterEvidence[] | null>(null);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  const [citations, setCitations] = useState<MatterCitation[] | null>(null);
  const [citationsError, setCitationsError] = useState<string | null>(null);
  const [deadlines, setDeadlines] = useState<MatterDeadline[] | null>(null);
  const [deadlinesError, setDeadlinesError] = useState<string | null>(null);
  const [timeEntries, setTimeEntries] = useState<MatterTimeEntry[] | null>(null);
  const [timeError, setTimeError] = useState<string | null>(null);
  const [myRole, setMyRole] = useState<string | null>(null);

  const matterId = matter?.id ?? null;
  const activeMatterRef = useRef<string | null>(matterId);
  const loadSeqRef = useRef(0);
  activeMatterRef.current = matterId;

  useEffect(() => {
    setMyRole(null);
    if (!matterId) return;
    let alive = true;
    legalApi
      .getMatterDetail(matterId)
      .then((res) => {
        if (alive && activeMatterRef.current === matterId) {
          setMyRole(res.myRole ?? null);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [matterId]);

  useEffect(() => {
    if (workspaceMode === 'srl' && tab === 'time') {
      setTab('guide');
    }
  }, [workspaceMode, tab]);

  const handleCoachAction = useCallback((kind: CaseGuideActionKind, step: CaseGuideStep) => {
    if (kind === 'upload_evidence') {
      setTab('evidence');
      setShowUpload(true);
    } else if (kind === 'open_evidence') {
      setTab('evidence');
    } else if (kind === 'open_deadlines') {
      setTab('deadlines');
    } else if (kind === 'open_citations') {
      setTab('citations');
    } else if (kind === 'open_builder') {
      setBuilderInitialTab('single');
      setBuilderOpen(true);
    } else if (kind === 'open_bundle') {
      setBuilderInitialTab('bundle');
      setBuilderOpen(true);
    } else if (kind === 'open_portal' && step.primaryAction.url && isSafeExternalUrl(step.primaryAction.url)) {
      window.open(step.primaryAction.url, '_blank', 'noopener,noreferrer');
    }
  }, []);

  const handleCoachInChat = useCallback(
    async (step: CaseGuideStep) => {
      if (!matter) return;
      const store = useStore.getState();
      const target =
        store.bots.find((b) => b.id === store.selectedBotId) ??
        store.bots.find((b) => /legal director/i.test(b.name)) ??
        store.bots[0];
      if (!target) return;
      if (store.selectedBotId !== target.id) {
        store.selectBot(target.id);
      }
      await api.send(target.id, step.coachPrompt, { matterId: matter.id });
    },
    [matter],
  );

  const loadEvidence = useCallback(async () => {
    if (!matterId) return;
    const targetId = matterId;
    const seq = ++loadSeqRef.current;
    setEvidenceError(null);
    try {
      const res = await legalApi.listEvidence(targetId);
      if (activeMatterRef.current !== targetId) return;
      setEvidence(res.evidence);
    } catch (err) {
      if (activeMatterRef.current !== targetId || loadSeqRef.current !== seq) return;
      setEvidence([]);
      setEvidenceError((err as Error).message || 'Could not load exhibits.');
    }
  }, [matterId]);

  const loadCitations = useCallback(async () => {
    if (!matterId) return;
    const targetId = matterId;
    setCitationsError(null);
    try {
      const res = await legalApi.listCitations(targetId);
      if (activeMatterRef.current !== targetId) return;
      setCitations(res.citations);
    } catch (err) {
      if (activeMatterRef.current !== targetId) return;
      setCitations([]);
      setCitationsError((err as Error).message || 'Could not load citations.');
    }
  }, [matterId]);

  const loadDeadlines = useCallback(async () => {
    if (!matterId) return;
    const targetId = matterId;
    setDeadlinesError(null);
    try {
      const res = await legalApi.listDeadlines(targetId);
      if (activeMatterRef.current !== targetId) return;
      setDeadlines(res.deadlines);
    } catch (err) {
      if (activeMatterRef.current !== targetId) return;
      setDeadlines([]);
      setDeadlinesError((err as Error).message || 'Could not load deadlines.');
    }
  }, [matterId]);

  const loadTimeEntries = useCallback(async () => {
    if (!matterId || workspaceMode !== 'lawyer') return;
    const targetId = matterId;
    setTimeError(null);
    try {
      const res = await legalApi.listTimeEntries(targetId);
      if (activeMatterRef.current !== targetId) return;
      setTimeEntries(res.entries);
    } catch (err) {
      if (activeMatterRef.current !== targetId) return;
      setTimeEntries([]);
      setTimeError((err as Error).message || 'Could not load time log.');
    }
  }, [matterId, workspaceMode]);

  useEffect(() => {
    setEvidence(null);
    setCitations(null);
    setDeadlines(null);
    setTimeEntries(null);
    setShowUpload(false);
    setBuilderOpen(false);
    if (!matterId) return;
    void loadEvidence();
    void loadCitations();
    void loadDeadlines();
    if (workspaceMode === 'lawyer') void loadTimeEntries();
  }, [matterId, workspaceMode, loadEvidence, loadCitations, loadDeadlines, loadTimeEntries]);

  if (!matter) {
    return (
      <div className="details__sections">
        <div className="panel-card p-4 text-center space-y-2.5">
          <div className="inline-flex h-9 w-9 mx-auto items-center justify-center rounded-xl bg-[var(--wb-panel-muted)] text-[var(--wb-ink-muted)]">
            <Scale size={18} />
          </div>
          <div className="text-xs font-semibold text-[var(--wb-ink)]">No Active Legal Matter</div>
          <div className="text-[11.5px] text-[var(--wb-ink-subtle)] leading-relaxed">
            Select or create a matter to isolate exhibits, verified CanLII citations, court
            deadlines, and {workspaceMode === 'srl' ? 'filing steps' : 'billable time logs'}.
          </div>
          {onOpenCreateMatter && (
            <button
              type="button"
              className="btn btn--primary btn--sm text-xs mx-auto"
              onClick={onOpenCreateMatter}
            >
              <Plus size={13} />
              <span>Create Matter</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  if (myRole === 'client_viewer') {
    return <ClientPortalView matter={matter} />;
  }

  return (
    <div className="space-y-3">
      <div className="px-4 pt-1 flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="open-filing-builder-btn"
          className="btn btn--primary btn--sm text-xs w-full justify-center"
          onClick={() => {
            setBuilderInitialTab('single');
            setBuilderOpen(true);
          }}
        >
          <FilePlus2 size={13} />
          <span>{tLegal(lang, 'assembleFiling')}</span>
        </button>
      </div>

      <LegalJobsBanner
        matterId={matter.id}
        onJobCompleted={() => {
          void loadEvidence();
          bumpGuide();
        }}
      />

      <div className="px-4 flex justify-center">
        <div className="segmented flex-wrap justify-center" role="group" aria-label="Matter legal sections">
          <button type="button" aria-pressed={tab === 'guide'} className={tab === 'guide' ? 'is-active' : ''} onClick={() => setTab('guide')}>
            {tLegal(lang, 'tabGuide')}
          </button>
          <button type="button" aria-pressed={tab === 'evidence'} className={tab === 'evidence' ? 'is-active' : ''} onClick={() => setTab('evidence')}>
            {tLegal(lang, 'tabEvidence')}{evidence ? ` (${evidence.length})` : ''}
          </button>
          <button type="button" aria-pressed={tab === 'citations'} className={tab === 'citations' ? 'is-active' : ''} onClick={() => setTab('citations')}>
            {tLegal(lang, 'tabCitations')}{citations ? ` (${citations.length})` : ''}
          </button>
          <button type="button" aria-pressed={tab === 'deadlines'} className={tab === 'deadlines' ? 'is-active' : ''} onClick={() => setTab('deadlines')}>
            {tLegal(lang, 'tabDeadlines')}{deadlines ? ` (${deadlines.length})` : ''}
          </button>
          <button type="button" aria-pressed={tab === 'timeline'} className={tab === 'timeline' ? 'is-active' : ''} onClick={() => setTab('timeline')}>
            {tLegal(lang, 'tabTimeline')}
          </button>
          <button type="button" aria-pressed={tab === 'calculators'} className={tab === 'calculators' ? 'is-active' : ''} onClick={() => setTab('calculators')}>
            {tLegal(lang, 'tabCalculators')}
          </button>
          {workspaceMode === 'lawyer' && (
            <button type="button" aria-pressed={tab === 'time'} className={tab === 'time' ? 'is-active' : ''} onClick={() => setTab('time')}>
              {tLegal(lang, 'tabTimeLog')}
            </button>
          )}
        </div>
      </div>

      {tab === 'guide' && (
        <CaseCoachPanel
          matter={matter}
          workspaceMode={workspaceMode}
          refreshTrigger={guideRev}
          onAction={handleCoachAction}
          onCoachInChat={handleCoachInChat}
        />
      )}

      {tab === 'evidence' && (
        <EvidenceTab
          matter={matter}
          evidence={evidence}
          evidenceError={evidenceError}
          showUpload={showUpload}
          onShowUploadChange={setShowUpload}
          onPreviewArtifact={onPreviewArtifact}
          onEvidenceChanged={loadEvidence}
          onBumpGuide={bumpGuide}
        />
      )}

      {tab === 'citations' && (
        <CitationsTab
          matterId={matter.id}
          citations={citations}
          citationsError={citationsError}
          onRefresh={loadCitations}
        />
      )}

      {tab === 'deadlines' && (
        <DeadlinesTab
          matter={matter}
          deadlines={deadlines}
          deadlinesError={deadlinesError}
          onChanged={async () => {
            await loadDeadlines();
            bumpGuide();
          }}
        />
      )}

      {tab === 'timeline' && (
        <TimelineAndPrecedentsPanel matter={matter} evidence={evidence ?? []} />
      )}

      {tab === 'calculators' && (
        <div className="details__sections space-y-3" data-testid="legal-calculators-tab">
          <LegalCalculatorsSection jurisdiction={matter.jurisdiction || 'ca-on-scj-civil'} />
          <CostsOutlineSection matterId={matter.id} refreshTrigger={timeEntries?.length ?? 0} />
        </div>
      )}

      {tab === 'time' && workspaceMode === 'lawyer' && (
        <TimeLogTab
          matterId={matter.id}
          jurisdiction={matter.jurisdiction}
          timeEntries={timeEntries}
          timeError={timeError}
          onChanged={loadTimeEntries}
        />
      )}

      {builderOpen && (
        <FilingBuilderModal
          matter={matter}
          workspaceMode={workspaceMode}
          initialTab={builderInitialTab}
          onClose={() => setBuilderOpen(false)}
          onAssembled={() => {
            void loadEvidence();
            void loadCitations();
            bumpGuide();
          }}
        />
      )}
    </div>
  );
}
