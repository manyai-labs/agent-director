import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FilePlus2,
  FileSearch,
  FileText,
  Plus,
  RefreshCw,
  Scale,
  ShieldAlert,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import {
  MAX_EVIDENCE_BYTES,
  SOURCE_ORIGIN_META,
  formatJurisdictionLabel,
  isSafeExternalUrl,
  legalApi,
  type CaseGuideActionKind,
  type CaseGuideStep,
  type ComputedDeadline,
  type EvidenceQuarantineReport,
  type EvidenceScreenResult,
  type Matter,
  type MatterCitation,
  type MatterDeadline,
  type MatterEvidence,
  type MatterTimeEntry,
  type RedactCategory,
  type RedactExhibitResult,
  type Rule4061SchedulesResponse,
  type SourceOrigin,
  type WorkspaceMode,
} from '../../lib/legalApi';
import { api } from '../../lib/api';
import { useStore } from '../../store';
import { formatBytes, shortDate } from '../config/ui';
import { FilingBuilderModal } from '../modals/FilingBuilderModal';
import { CaseCoachPanel } from './CaseCoachPanel';
import { PdfPageViewer } from './PdfPageViewer';
import { TimelineAndPrecedentsPanel } from './TimelineAndPrecedentsPanel';

export type LegalTabKey = 'guide' | 'evidence' | 'citations' | 'deadlines' | 'timeline' | 'time';

export interface LegalDetailsTabsProps {
  matter: Matter | null;
  workspaceMode: WorkspaceMode;
  initialTab?: LegalTabKey;
  onOpenCreateMatter?: () => void;
  onPreviewArtifact?: (relPath: string) => void;
}

const DEADLINE_EVENT_TYPES = [
  { value: 'motion_hearing', label: 'Motion / Application Hearing Date' },
  { value: 'family_motion', label: 'Family Motion Hearing Date' },
  { value: 'statement_of_claim', label: 'Originating Process / Claim Served' },
  { value: 'summary_judgment', label: 'Summary Judgment Motion Date' },
  { value: 'judicial_review', label: 'Decision Received (Judicial Review)' },
];

const TIME_PRESETS_MIN = [6, 12, 18, 30, 60];

function nextExhibitLabel(count: number): string {
  const idx = count;
  const letter = idx < 26 ? String.fromCharCode(65 + idx) : `${Math.floor(idx / 26)}${String.fromCharCode(65 + (idx % 26))}`;
  return `Exhibit ${letter}`;
}

function normalizeQuarantineReport(res: EvidenceScreenResult): EvidenceQuarantineReport {
  const inner = res.report ?? res.quarantine;
  if (inner) return inner;
  return {
    screenedAt: res.screenedAt ?? Date.now(),
    sourceOrigin: res.sourceOrigin,
    riskLevel: res.riskLevel ?? 'clean',
    findings: res.findings ?? [],
    quarantinedSummary: res.quarantinedSummary ?? null,
    fencedExcerpt: res.fencedExcerpt ?? null,
  };
}

function InlineEvidencePdfPreview({
  matterId,
  evidenceId,
  title,
}: {
  matterId: string;
  evidenceId: string;
  title: string;
}) {
  const fetchInfo = useCallback(
    () => legalApi.evidencePdfInfo(matterId, evidenceId),
    [matterId, evidenceId],
  );
  const pageUrl = useCallback(
    (page: number) => legalApi.evidencePdfPageUrl(matterId, evidenceId, page),
    [matterId, evidenceId],
  );
  return (
    <PdfPageViewer
      title={title}
      fetchInfo={fetchInfo}
      pageUrl={pageUrl}
      maxHeightClass="max-h-[42vh]"
    />
  );
}

function formatDueRelative(dueAt: number): { label: string; pill: string } {
  const now = Date.now();
  const diffDays = Math.ceil((dueAt - now) / 86_400_000);
  if (diffDays < 0) {
    return { label: `${Math.abs(diffDays)}d overdue`, pill: 'wb-pill--danger' };
  }
  if (diffDays === 0) {
    return { label: 'Due today', pill: 'wb-pill--danger' };
  }
  if (diffDays <= 5) {
    return { label: `In ${diffDays}d`, pill: 'wb-pill--warn' };
  }
  return { label: `In ${diffDays}d`, pill: '' };
}

export function LegalDetailsTabs({
  matter,
  workspaceMode,
  initialTab = 'guide',
  onOpenCreateMatter,
  onPreviewArtifact,
}: LegalDetailsTabsProps) {
  const [tab, setTab] = useState<LegalTabKey>(initialTab);
  const [guideRev, setGuideRev] = useState(0);
  const bumpGuide = useCallback(() => setGuideRev((n) => n + 1), []);

  // Evidence state
  const [evidence, setEvidence] = useState<MatterEvidence[] | null>(null);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  const [showUpload, setShowUpload] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [sourceOrigin, setSourceOrigin] = useState<SourceOrigin>('client_provided');
  const [exhibitLabel, setExhibitLabel] = useState('');
  const [pubBanNote, setPubBanNote] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadProgressText, setUploadProgressText] = useState<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [draggingFile, setDraggingFile] = useState(false);
  const [copiedHashId, setCopiedHashId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Wave 2: Filing Builder modal, OCR, Quarantine screening, Inline PDF exhibit preview, Schedules A & B
  const [builderOpen, setBuilderOpen] = useState(false);
  const [builderInitialTab, setBuilderInitialTab] = useState<'single' | 'bundle'>('single');
  const [previewEvidenceId, setPreviewEvidenceId] = useState<string | null>(null);
  const [ocrBusyId, setOcrBusyId] = useState<string | null>(null);
  const [ocrNotes, setOcrNotes] = useState<Record<string, { searchable: boolean; note: string; isWarn?: boolean }>>({});
  const [screenBusyId, setScreenBusyId] = useState<string | null>(null);
  const [quarantineById, setQuarantineById] = useState<Record<string, EvidenceQuarantineReport>>({});
  const [redactOpenId, setRedactOpenId] = useState<string | null>(null);
  const [redactBusyId, setRedactBusyId] = useState<string | null>(null);
  const [redactCustomTerms, setRedactCustomTerms] = useState('');
  const [redactCategories, setRedactCategories] = useState<RedactCategory[]>([
    'sin',
    'ohip',
    'credit_card',
    'account',
    'email',
    'phone',
    'dob',
  ]);
  const [redactResults, setRedactResults] = useState<Record<string, RedactExhibitResult>>({});
  const [attestingRedactId, setAttestingRedactId] = useState<string | null>(null);
  const [portalZipBusy, setPortalZipBusy] = useState(false);
  const [portalZipNotice, setPortalZipNotice] = useState<string | null>(null);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [schedulesLoading, setSchedulesLoading] = useState(false);
  const [schedulesData, setSchedulesData] = useState<Rule4061SchedulesResponse | null>(null);
  const [schedulesError, setSchedulesError] = useState<string | null>(null);
  const [copiedSchedules, setCopiedSchedules] = useState(false);

  // Citations state
  const [citations, setCitations] = useState<MatterCitation[] | null>(null);
  const [citationFilter, setCitationFilter] = useState<'all' | 'full_text' | 'metadata_only' | 'alerts'>('all');
  const [citationsError, setCitationsError] = useState<string | null>(null);
  const [installingCanlaw, setInstallingCanlaw] = useState(false);
  const [canlawNotice, setCanlawNotice] = useState<string | null>(null);

  // Deadlines state
  const [deadlines, setDeadlines] = useState<MatterDeadline[] | null>(null);
  const [deadlinesError, setDeadlinesError] = useState<string | null>(null);
  const [calcEventType, setCalcEventType] = useState('motion_hearing');
  const [calcTriggerDate, setCalcTriggerDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [calcBusy, setCalcBusy] = useState(false);
  const [computedDeadlines, setComputedDeadlines] = useState<ComputedDeadline[]>([]);
  const [customTitle, setCustomTitle] = useState('');
  const [customDueDate, setCustomDueDate] = useState('');
  const [customRuleRef, setCustomRuleRef] = useState('');
  const [savingDeadline, setSavingDeadline] = useState(false);

  // Time Log state (Lawyer mode)
  const [timeEntries, setTimeEntries] = useState<MatterTimeEntry[] | null>(null);
  const [timeError, setTimeError] = useState<string | null>(null);
  const [durationMinutes, setDurationMinutes] = useState(18);
  const [timeDescription, setTimeDescription] = useState('');
  const [timeBillable, setTimeBillable] = useState(true);
  const [savingTime, setSavingTime] = useState(false);

  const matterId = matter?.id ?? null;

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
      const legalDirector = store.bots.find(
        (b) =>
          b.kind !== 'room' &&
          (b.sourceCatalogSlug === 'legal-director' || b.name.toLowerCase() === 'legal director'),
      );
      const selected = store.bots.find((b) => b.id === store.selectedBotId && b.kind !== 'room');
      const fallback = store.bots.find((b) => b.kind !== 'room');
      const target = legalDirector ?? selected ?? fallback;
      if (!target) return;
      if (store.selectedBotId !== target.id) {
        store.selectBot(target.id);
      }
      await api.send(target.id, step.coachPrompt, { matterId: matter.id });
    },
    [matter],
  );

  const activeMatterRef = useRef<string | null>(matterId);
  const loadSeqRef = useRef(0);
  const uploadAbortRef = useRef<AbortController | null>(null);
  activeMatterRef.current = matterId;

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
    // Abort any in-flight upload from the prior matter & clear per-matter state immediately
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    setEvidence(null);
    setCitations(null);
    setDeadlines(null);
    setTimeEntries(null);
    setShowUpload(false);
    setSelectedFiles([]);
    setExhibitLabel('');
    setPubBanNote('');
    setUploadProgressText(null);
    setUploadNotice(null);
    setSourceOrigin('client_provided');
    setCustomTitle('');
    setCustomDueDate('');
    setCustomRuleRef('');
    setTimeDescription('');
    setComputedDeadlines([]);
    setRedactOpenId(null);
    setRedactCustomTerms('');
    setRedactResults({});
    setPortalZipNotice(null);
    setBuilderOpen(false);
    setPreviewEvidenceId(null);
    setOcrBusyId(null);
    setOcrNotes({});
    setScreenBusyId(null);
    setQuarantineById({});
    setSchedulesOpen(false);
    setSchedulesData(null);
    setSchedulesError(null);

    if (!matterId) {
      return;
    }
    void loadEvidence();
    void loadCitations();
    void loadDeadlines();
    if (workspaceMode === 'lawyer') void loadTimeEntries();
  }, [matterId, workspaceMode, loadEvidence, loadCitations, loadDeadlines, loadTimeEntries]);

  useEffect(() => {
    if (evidence && !exhibitLabel) {
      setExhibitLabel(nextExhibitLabel(evidence.length));
    }
  }, [evidence, exhibitLabel]);

  const handleFilesSelected = (files: FileList | File[] | null) => {
    const arr = files ? Array.from(files) : [];
    if (!arr.length) return;
    const oversized = arr.find((f) => f.size > MAX_EVIDENCE_BYTES);
    if (oversized) {
      setEvidenceError(`"${oversized.name}" exceeds the 500 MB limit (${formatBytes(oversized.size)}).`);
      return;
    }
    setEvidenceError(null);
    setUploadNotice(null);
    setSelectedFiles(arr);
    setShowUpload(true);
    if (!exhibitLabel.trim()) {
      setExhibitLabel(nextExhibitLabel(evidence?.length ?? 0));
    }
  };

  const handleUploadEvidence = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matterId || selectedFiles.length === 0 || uploading) return;
    const targetMatterId = matterId;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setUploading(true);
    setEvidenceError(null);
    setUploadNotice(null);
    const warnings: string[] = [];
    const baseCount = evidence?.length ?? 0;
    const queue = [...selectedFiles];
    try {
      for (let i = 0; i < queue.length; i++) {
        if (controller.signal.aborted || activeMatterRef.current !== targetMatterId) return;
        const file = queue[i];
        const label =
          queue.length === 1
            ? exhibitLabel.trim() || undefined
            : i === 0 && exhibitLabel.trim()
              ? exhibitLabel.trim()
              : nextExhibitLabel(baseCount + i);
        const prefix = queue.length > 1 ? `(${i + 1}/${queue.length}) ` : '';
        setUploadProgressText(`${prefix}Uploading ${file.name} · 0%`);
        const res = await legalApi.uploadEvidence(
          targetMatterId,
          {
            file,
            sourceOrigin,
            exhibitLabel: label,
            publicationBanNote: pubBanNote.trim() || undefined,
          },
          (p) => {
            if (activeMatterRef.current !== targetMatterId) return;
            setUploadProgressText(
              `${prefix}Uploading ${file.name} · ${p.percent}% (${formatBytes(p.loaded)} / ${formatBytes(p.total)})`,
            );
          },
          controller.signal,
        );
        if (res.ocr?.warning) warnings.push(`${file.name}: ${res.ocr.warning}`);
        // Remove succeeded file immediately so retries never duplicate earlier files
        if (activeMatterRef.current === targetMatterId) {
          setSelectedFiles((prev) => prev.filter((f) => f !== file));
        }
      }
      if (activeMatterRef.current !== targetMatterId) return;
      setSelectedFiles([]);
      setPubBanNote('');
      setExhibitLabel('');
      setShowUpload(false);
      if (warnings.length) setUploadNotice(warnings.join(' · '));
      await loadEvidence();
      bumpGuide();
    } catch (err) {
      if (activeMatterRef.current === targetMatterId && !controller.signal.aborted) {
        setEvidenceError((err as Error).message || 'Exhibit upload failed.');
      }
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (activeMatterRef.current === targetMatterId) {
        setUploading(false);
        setUploadProgressText(null);
      }
    }
  };

  const copySha256 = async (id: string, sha256: string) => {
    try {
      await navigator.clipboard.writeText(sha256);
      setCopiedHashId(id);
      setTimeout(() => setCopiedHashId((cur) => (cur === id ? null : cur)), 1400);
    } catch {
      // clipboard unavailable
    }
  };

  const toggleRedactCategory = (cat: RedactCategory) => {
    setRedactCategories((prev) =>
      prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat],
    );
  };

  const handleRedactExhibit = async (item: MatterEvidence) => {
    if (!matterId || redactBusyId) return;
    const targetId = matterId;
    setRedactBusyId(item.id);
    setEvidenceError(null);
    try {
      const terms = redactCustomTerms
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2);
      const res = await legalApi.redactEvidencePdf(targetId, item.id, {
        autoDetect: redactCategories,
        customTerms: terms,
        includeMatterMinorsAndParties: true,
        makeSearchable: true,
      });
      if (activeMatterRef.current !== targetId) return;
      setRedactResults((prev) => ({ ...prev, [item.id]: res }));
      bumpGuide();
    } catch (err) {
      if (activeMatterRef.current !== targetId) return;
      setEvidenceError((err as Error).message || 'Destructive PDF redaction failed.');
    } finally {
      if (activeMatterRef.current === targetId) setRedactBusyId(null);
    }
  };

  const handleAttestRedactedCopy = async (item: MatterEvidence, res: RedactExhibitResult) => {
    if (!matterId || attestingRedactId) return;
    const targetId = matterId;
    setAttestingRedactId(res.filingCheckId);
    setEvidenceError(null);
    try {
      const updated = await legalApi.attestFilingCheck(targetId, res.filingCheckId);
      if (activeMatterRef.current !== targetId) return;
      setRedactResults((prev) => ({
        ...prev,
        [item.id]: { ...res, filingCheck: updated.filingCheck },
      }));
      bumpGuide();
    } catch (err) {
      if (activeMatterRef.current !== targetId) return;
      setEvidenceError((err as Error).message || 'Could not attest redacted exhibit.');
    } finally {
      if (activeMatterRef.current === targetId) setAttestingRedactId(null);
    }
  };

  const handleDownloadPortalZip = async () => {
    if (!matterId || portalZipBusy) return;
    const targetId = matterId;
    setPortalZipBusy(true);
    setPortalZipNotice(null);
    setEvidenceError(null);
    try {
      const pkg = await legalApi.downloadPortalPackageZip(targetId);
      if (activeMatterRef.current !== targetId) return;
      const url = URL.createObjectURL(pkg.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = pkg.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
      setPortalZipNotice(
        `Exported ${pkg.filename} (${pkg.fileCount} files${pkg.sha256 ? ` · SHA-256 ${pkg.sha256.slice(0, 10)}…` : ''}).`,
      );
    } catch (err) {
      if (activeMatterRef.current !== targetId) return;
      setEvidenceError((err as Error).message || 'Could not export Court Portal ZIP.');
    } finally {
      if (activeMatterRef.current === targetId) setPortalZipBusy(false);
    }
  };

  const handleRunOcr = async (item: MatterEvidence) => {
    if (!matterId || ocrBusyId) return;
    setOcrBusyId(item.id);
    setEvidenceError(null);
    try {
      const res = await legalApi.ocrEvidence(matterId, item.id);
      const searchable = Boolean(res.ocrPerformed || res.hasTextLayer || res.textPath || res.ocrPdfPath);
      const summaryNote = res.warning
        ? res.warning
        : res.ocrPerformed
          ? `300 DPI OCR complete${res.pageCount ? ` (${res.pageCount} pp)` : ''}${
              typeof res.textChars === 'number' ? ` · ${res.textChars.toLocaleString()} chars` : ''
            }`
          : res.hasTextLayer
            ? `Selectable text extracted${
                typeof res.textChars === 'number' ? ` (${res.textChars.toLocaleString()} chars)` : ''
              }`
            : 'OCR completed.';
      setOcrNotes((prev) => ({
        ...prev,
        [item.id]: { searchable, note: summaryNote, isWarn: Boolean(res.warning) },
      }));
      await loadEvidence();
      bumpGuide();
    } catch (err) {
      setEvidenceError((err as Error).message || 'Could not run OCR on exhibit.');
    } finally {
      setOcrBusyId(null);
    }
  };

  const handleScreenEvidence = async (item: MatterEvidence) => {
    if (!matterId || screenBusyId) return;
    setScreenBusyId(item.id);
    setEvidenceError(null);
    try {
      const res = await legalApi.screenEvidence(matterId, item.id);
      const report = normalizeQuarantineReport(res);
      setQuarantineById((prev) => ({ ...prev, [item.id]: report }));
      bumpGuide();
    } catch (err) {
      setEvidenceError((err as Error).message || 'Could not screen exhibit for prompt-injection / hostile content.');
    } finally {
      setScreenBusyId(null);
    }
  };

  const loadSchedules = useCallback(async () => {
    if (!matterId) return;
    setSchedulesLoading(true);
    setSchedulesError(null);
    try {
      const res = await legalApi.getSchedules(matterId);
      setSchedulesData(res);
    } catch (err) {
      setSchedulesError((err as Error).message || 'Could not generate Rule 4.06.1 Schedules A & B.');
    } finally {
      setSchedulesLoading(false);
    }
  }, [matterId]);

  const handleToggleSchedules = () => {
    const next = !schedulesOpen;
    setSchedulesOpen(next);
    if (next && !schedulesData && !schedulesLoading) {
      void loadSchedules();
    }
  };

  const copySchedulesMarkdown = async () => {
    if (!schedulesData) return;
    const text =
      schedulesData.markdown ||
      [schedulesData.scheduleAMarkdown, schedulesData.scheduleBMarkdown].filter(Boolean).join('\n\n') ||
      JSON.stringify({ scheduleA: schedulesData.scheduleA ?? [], scheduleB: schedulesData.scheduleB ?? [] }, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedSchedules(true);
      setTimeout(() => setCopiedSchedules(false), 1400);
    } catch {
      // clipboard unavailable
    }
  };

  const handleInstallCanlaw = async () => {
    if (installingCanlaw) return;
    setInstallingCanlaw(true);
    setCanlawNotice(null);
    try {
      const res = await legalApi.installCanlawPreset();
      setCanlawNotice(
        res.message ||
          (res.created
            ? 'Local CanLaw MCP preset installed and ready.'
            : 'Local CanLaw MCP preset is already configured.'),
      );
    } catch (err) {
      setCanlawNotice((err as Error).message || 'Could not install CanLaw MCP preset.');
    } finally {
      setInstallingCanlaw(false);
    }
  };

  const handleComputeDeadlines = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matter || !calcTriggerDate || calcBusy) return;
    setCalcBusy(true);
    setDeadlinesError(null);
    try {
      const res = await legalApi.computeDeadlines({
        jurisdiction: matter.jurisdiction,
        eventType: calcEventType,
        triggerDate: calcTriggerDate,
        matterId: matter.id,
        save: false,
      });
      setComputedDeadlines(res.deadlines);
    } catch (err) {
      setDeadlinesError((err as Error).message || 'Could not calculate court deadlines.');
    } finally {
      setCalcBusy(false);
    }
  };

  const handleSaveComputedDeadline = async (d: ComputedDeadline) => {
    if (!matterId) return;
    setDeadlinesError(null);
    try {
      await legalApi.createDeadline(matterId, {
        title: d.title,
        dueAt: d.dueAt,
        ruleRef: d.ruleRef,
        notes: d.notes,
      });
      setComputedDeadlines((prev) => prev.filter((item) => item.title !== d.title || item.dueAt !== d.dueAt));
      await loadDeadlines();
      bumpGuide();
    } catch (err) {
      setDeadlinesError((err as Error).message || 'Could not save deadline.');
    }
  };

  const handleCreateCustomDeadline = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matterId || !customTitle.trim() || !customDueDate || savingDeadline) return;
    setSavingDeadline(true);
    setDeadlinesError(null);
    try {
      const dueAt = new Date(`${customDueDate}T14:00:00`).getTime();
      await legalApi.createDeadline(matterId, {
        title: customTitle.trim(),
        dueAt,
        ruleRef: customRuleRef.trim() || undefined,
      });
      setCustomTitle('');
      setCustomDueDate('');
      setCustomRuleRef('');
      await loadDeadlines();
      bumpGuide();
    } catch (err) {
      setDeadlinesError((err as Error).message || 'Could not add deadline.');
    } finally {
      setSavingDeadline(false);
    }
  };

  const handleAddTimeEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matterId || !timeDescription.trim() || durationMinutes <= 0 || savingTime) return;
    setSavingTime(true);
    setTimeError(null);
    try {
      await legalApi.addTimeEntry(matterId, {
        durationMinutes,
        description: timeDescription.trim(),
        billable: timeBillable,
      });
      setTimeDescription('');
      await loadTimeEntries();
    } catch (err) {
      setTimeError((err as Error).message || 'Could not save time entry.');
    } finally {
      setSavingTime(false);
    }
  };

  const filteredCitations = useMemo(() => {
    const list = citations ?? [];
    if (citationFilter === 'full_text') return list.filter((c) => c.verificationDepth === 'full_text');
    if (citationFilter === 'metadata_only') return list.filter((c) => c.verificationDepth === 'metadata_only');
    if (citationFilter === 'alerts') {
      return list.filter(
        (c) =>
          c.verificationDepth === 'unverified' ||
          c.treatmentStatus === 'caution' ||
          c.treatmentStatus === 'overturned' ||
          c.treatmentStatus === 'distinguished',
      );
    }
    return list;
  }, [citations, citationFilter]);

  const timeTotals = useMemo(() => {
    const list = timeEntries ?? [];
    let total = 0;
    let billable = 0;
    for (const t of list) {
      total += t.durationMinutes;
      if (t.billable) billable += t.durationMinutes;
    }
    return { total, billable };
  }, [timeEntries]);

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

  return (
    <div className="space-y-3">
      {/* Primary Court Filing & Motion Record Action */}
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
          <span>+ Assemble Filing / Motion Record</span>
        </button>
      </div>

      {/* Legal Sub-Tabs (uses role="group" so DetailsPanel keeps a single role="tablist") */}
      <div className="px-4 flex justify-center">
        <div className="segmented flex-wrap justify-center" role="group" aria-label="Matter legal sections">
          <button
            type="button"
            aria-pressed={tab === 'guide'}
            className={tab === 'guide' ? 'is-active' : ''}
            onClick={() => setTab('guide')}
          >
            Guide
          </button>
          <button
            type="button"
            aria-pressed={tab === 'evidence'}
            className={tab === 'evidence' ? 'is-active' : ''}
            onClick={() => setTab('evidence')}
          >
            Evidence{evidence ? ` (${evidence.length})` : ''}
          </button>
          <button
            type="button"
            aria-pressed={tab === 'citations'}
            className={tab === 'citations' ? 'is-active' : ''}
            onClick={() => setTab('citations')}
          >
            Citations{citations ? ` (${citations.length})` : ''}
          </button>
          <button
            type="button"
            aria-pressed={tab === 'deadlines'}
            className={tab === 'deadlines' ? 'is-active' : ''}
            onClick={() => setTab('deadlines')}
          >
            Deadlines{deadlines ? ` (${deadlines.length})` : ''}
          </button>
          <button
            type="button"
            aria-pressed={tab === 'timeline'}
            className={tab === 'timeline' ? 'is-active' : ''}
            onClick={() => setTab('timeline')}
          >
            Timeline
          </button>
          {workspaceMode === 'lawyer' && (
            <button
              type="button"
              aria-pressed={tab === 'time'}
              className={tab === 'time' ? 'is-active' : ''}
              onClick={() => setTab('time')}
            >
              Time Log
            </button>
          )}
        </div>
      </div>

      {/* TAB 0: INTERACTIVE STEP-BY-STEP CASE COACH */}
      {tab === 'guide' && (
        <CaseCoachPanel
          matter={matter}
          workspaceMode={workspaceMode}
          refreshTrigger={guideRev}
          onAction={handleCoachAction}
          onCoachInChat={handleCoachInChat}
        />
      )}

      {/* TAB 1: EVIDENCE & EXHIBITS */}
      {tab === 'evidence' && (
        <div className="details__sections space-y-3">
          <section className="space-y-2">
            <div className="section-label section-label--row">
              <span>Evidence &amp; Exhibits (≤500 MB)</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="link-btn link-btn--small inline-flex items-center gap-1"
                  onClick={() => void handleDownloadPortalZip()}
                  disabled={portalZipBusy}
                  data-testid="evidence-portal-zip-btn"
                  title="Download attested court filings & redacted exhibits as a court-portal ZIP"
                >
                  <Download size={12} />
                  <span>{portalZipBusy ? 'Packing…' : 'Portal ZIP'}</span>
                </button>
                <button
                  type="button"
                  className="link-btn link-btn--small inline-flex items-center gap-1"
                  onClick={() => setShowUpload((v) => !v)}
                >
                  <Upload size={12} />
                  <span>{showUpload ? 'Close' : 'Upload Exhibit'}</span>
                </button>
                <button
                  type="button"
                  className="link-btn link-btn--small"
                  onClick={() => void loadEvidence()}
                  aria-label="Refresh exhibits"
                >
                  <RefreshCw size={12} />
                </button>
              </div>
            </div>
            {portalZipNotice && (
              <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] px-2.5 py-1.5 text-[11px]">
                {portalZipNotice}
              </div>
            )}

            {showUpload && (
              <form
                onSubmit={handleUploadEvidence}
                className={`panel-card p-3 space-y-2.5 text-xs lib-dropzone${draggingFile ? ' is-drag' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (!draggingFile) setDraggingFile(true);
                }}
                onDragLeave={(e) => {
                  if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                  setDraggingFile(false);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setDraggingFile(false);
                  if (e.dataTransfer.files?.length) handleFilesSelected(e.dataTransfer.files);
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  aria-label="Choose exhibit files (up to 500 MB each)"
                  onChange={(e) => {
                    handleFilesSelected(e.target.files);
                    e.target.value = '';
                  }}
                />

                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm text-xs"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload size={12} />
                    <span>{selectedFiles.length ? 'Change Files' : 'Choose Files (≤500 MB)'}</span>
                  </button>
                  {selectedFiles.length === 1 ? (
                    <span className="truncate text-[11px] text-[var(--wb-ink)]">
                      {selectedFiles[0].name} ({formatBytes(selectedFiles[0].size)})
                    </span>
                  ) : selectedFiles.length > 1 ? (
                    <span className="truncate text-[11px] text-[var(--wb-ink)]">
                      {selectedFiles.length} files ({formatBytes(selectedFiles.reduce((acc, f) => acc + f.size, 0))})
                    </span>
                  ) : (
                    <span className="text-[11px] text-[var(--wb-ink-subtle)]">or drag &amp; drop here</span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div className="cfg-field">
                    <label className="cfg-field__label text-xs" htmlFor="evidence-origin">
                      Source Origin
                    </label>
                    <select
                      id="evidence-origin"
                      className="text-input"
                      value={sourceOrigin}
                      onChange={(e) => setSourceOrigin(e.target.value as SourceOrigin)}
                    >
                      {(Object.keys(SOURCE_ORIGIN_META) as SourceOrigin[]).map((key) => (
                        <option key={key} value={key}>
                          {SOURCE_ORIGIN_META[key].label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="cfg-field">
                    <label className="cfg-field__label text-xs" htmlFor="evidence-label">
                      Exhibit Badge
                    </label>
                    <input
                      id="evidence-label"
                      className="text-input"
                      placeholder="Exhibit A"
                      value={exhibitLabel}
                      onChange={(e) => setExhibitLabel(e.target.value)}
                    />
                  </div>
                </div>

                {SOURCE_ORIGIN_META[sourceOrigin].restricted && (
                  <div className="rounded-lg bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2.5 py-1.5 text-[11px] leading-snug">
                    {SOURCE_ORIGIN_META[sourceOrigin].hint}
                  </div>
                )}

                <div className="cfg-field">
                  <label className="cfg-field__label text-xs" htmlFor="evidence-pub-ban">
                    Publication Ban / Sealing Note (optional)
                  </label>
                  <input
                    id="evidence-pub-ban"
                    className="text-input"
                    placeholder="e.g., Criminal Code s. 486.4 / YCJA s. 110 ban"
                    value={pubBanNote}
                    onChange={(e) => setPubBanNote(e.target.value)}
                  />
                </div>

                {uploadProgressText && (
                  <div className="rounded-lg bg-[var(--wb-panel-muted)] px-2.5 py-1.5 text-[11px] text-[var(--wb-ink)]">
                    {uploadProgressText}
                  </div>
                )}

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm text-xs"
                    onClick={() => setShowUpload(false)}
                    disabled={uploading}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn--primary btn--sm text-xs"
                    disabled={selectedFiles.length === 0 || uploading}
                  >
                    {uploading
                      ? 'Streaming & Hashing…'
                      : selectedFiles.length > 1
                        ? `Store ${selectedFiles.length} Immutable Exhibits`
                        : 'Store Immutable Exhibit'}
                  </button>
                </div>
              </form>
            )}

            {uploadNotice && (
              <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2.5 py-1.5 text-[11px]">
                {uploadNotice}
              </div>
            )}
            {evidenceError && <div className="cfg-error text-xs">{evidenceError}</div>}

            <div className="panel-card divide-y divide-[var(--wb-border)]">
              {evidence === null ? (
                <div className="panel-empty">Loading exhibits…</div>
              ) : evidence.length === 0 ? (
                <div className="panel-empty panel-empty--center">
                  No exhibits uploaded yet. Originals are stored append-only (0444) with SHA-256
                  chain-of-custody hashes.
                </div>
              ) : (
                evidence.map((item) => {
                  const origin = SOURCE_ORIGIN_META[item.sourceOrigin] ?? {
                    label: item.sourceOrigin,
                    shortLabel: item.sourceOrigin,
                    restricted: false,
                    hint: '',
                  };
                  const name = item.filename || item.relPath.split('/').pop() || item.relPath;
                  const hasBan = Boolean(item.publicationBan?.active || item.publicationBan?.note);
                  const isPdfExhibit =
                    item.mimeType === 'application/pdf' ||
                    item.relPath.toLowerCase().endsWith('.pdf') ||
                    Boolean(item.ocrPdfPath);
                  const isImageExhibit =
                    item.mimeType.startsWith('image/') ||
                    /\.(png|jpe?g|tiff?|webp)$/i.test(item.relPath);
                  const isOcrEligible = isPdfExhibit || isImageExhibit;
                  const localOcr = ocrNotes[item.id];
                  const isOcrSearchable = Boolean(
                    item.ocrTextPath || item.ocrPdfPath || item.ocrPerformed || localOcr?.searchable,
                  );
                  const quarantineReport =
                    quarantineById[item.id] ??
                    item.quarantine ??
                    (item.quarantineRiskLevel
                      ? {
                          screenedAt: item.quarantineScreenedAt ?? item.createdAt,
                          riskLevel: item.quarantineRiskLevel,
                          findings: [],
                        }
                      : null);
                  const isRestrictedDiscovery =
                    item.sourceOrigin === 'opposing_discovery_r30_1' ||
                    item.sourceOrigin === 'crown_disclosure';
                  const isPreviewingPdf = previewEvidenceId === item.id;

                  return (
                    <div key={item.id} className="p-2.5 text-xs space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {item.exhibitLabel && (
                              <span className="wb-pill font-semibold border-[var(--wb-ink)] text-[var(--wb-ink)]">
                                {item.exhibitLabel}
                              </span>
                            )}
                            {onPreviewArtifact ? (
                              <button
                                type="button"
                                className="font-medium text-[var(--wb-ink)] hover:underline truncate max-w-[200px]"
                                onClick={() => onPreviewArtifact(item.relPath)}
                                title={item.relPath}
                              >
                                {name}
                              </button>
                            ) : (
                              <span className="font-medium text-[var(--wb-ink)] truncate max-w-[200px]" title={item.relPath}>
                                {name}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 flex-wrap text-[11px] text-[var(--wb-ink-subtle)]">
                            <span>{formatBytes(item.byteSize)}</span>
                            {item.pageCount ? (
                              <>
                                <span>·</span>
                                <span>{item.pageCount} pp</span>
                              </>
                            ) : null}
                            <span>·</span>
                            <span className={`wb-pill ${origin.restricted ? 'wb-pill--warn' : ''}`}>
                              {origin.shortLabel}
                            </span>
                            {isOcrSearchable && (
                              <span className="wb-pill wb-pill--ok">
                                <FileSearch size={10} />
                                <span>OCR Searchable</span>
                              </span>
                            )}
                            {quarantineReport && (
                              <span
                                className={`wb-pill ${
                                  quarantineReport.riskLevel === 'clean'
                                    ? 'wb-pill--ok'
                                    : quarantineReport.riskLevel === 'suspicious'
                                      ? 'wb-pill--warn'
                                      : 'wb-pill--danger font-semibold'
                                }`}
                              >
                                {quarantineReport.riskLevel === 'clean' ? (
                                  <ShieldCheck size={10} />
                                ) : (
                                  <ShieldAlert size={10} />
                                )}
                                <span>
                                  {quarantineReport.riskLevel === 'clean'
                                    ? 'Clean'
                                    : quarantineReport.riskLevel === 'suspicious'
                                      ? 'Suspicious'
                                      : 'Hostile'}
                                </span>
                              </span>
                            )}
                            {hasBan && (
                              <span className="wb-pill wb-pill--danger">
                                Pub Ban{item.publicationBan?.statuteRef ? `: ${item.publicationBan.statuteRef}` : ''}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Exhibit Actions: OCR, Hostile Screening (Opposing Discovery / Crown Disclosure), Inline PDF Preview */}
                      {(isOcrEligible || isRestrictedDiscovery || isPdfExhibit) && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {isOcrEligible && !isOcrSearchable && (
                            <button
                              type="button"
                              className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
                              disabled={ocrBusyId !== null}
                              onClick={() => void handleRunOcr(item)}
                            >
                              <FileSearch size={10} />
                              <span>{ocrBusyId === item.id ? 'Running OCR…' : 'Run OCR'}</span>
                            </button>
                          )}
                          {isRestrictedDiscovery && (
                            <button
                              type="button"
                              className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
                              disabled={screenBusyId !== null}
                              onClick={() => void handleScreenEvidence(item)}
                            >
                              <ShieldAlert size={10} />
                              <span>
                                {screenBusyId === item.id
                                  ? 'Screening…'
                                  : quarantineReport
                                    ? 'Re-screen'
                                    : 'Screen'}
                              </span>
                            </button>
                          )}
                          {isPdfExhibit && (
                            <>
                              <button
                                type="button"
                                className={`wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)] ${
                                  isPreviewingPdf ? 'font-semibold border-[var(--wb-ink)]' : ''
                                }`}
                                onClick={() =>
                                  setPreviewEvidenceId((cur) => (cur === item.id ? null : item.id))
                                }
                                aria-expanded={isPreviewingPdf}
                              >
                                {isPreviewingPdf ? <EyeOff size={10} /> : <Eye size={10} />}
                                <span>{isPreviewingPdf ? 'Hide PDF' : 'Preview PDF'}</span>
                              </button>
                              <button
                                type="button"
                                className={`wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)] ${
                                  redactOpenId === item.id ? 'font-semibold border-[var(--wb-ink)]' : ''
                                }`}
                                onClick={() =>
                                  setRedactOpenId((cur) => (cur === item.id ? null : item.id))
                                }
                                data-testid={`redact-exhibit-btn-${item.id}`}
                              >
                                <ShieldCheck size={10} />
                                <span>{redactOpenId === item.id ? 'Close Redactor' : 'Redact PDF'}</span>
                              </button>
                            </>
                          )}
                        </div>
                      )}

                      {redactOpenId === item.id && isPdfExhibit && (
                        <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel-muted)] p-2.5 space-y-2 text-[11px]">
                          <div className="font-semibold text-[var(--wb-ink)]">
                            Permanent Burn-In PDF Redaction (Rule 1.2(1) / Publication Ban)
                          </div>
                          <div className="text-[var(--wb-ink-subtle)] leading-snug">
                            Rasterizes pages, permanently blacks out matched PII &amp; minor party names,
                            rebuilds archival PDF/A-2b <code>FILING_COPY</code>, and verifies zero surviving
                            text via <code>pdftotext</code>. Original <code>SERVICE_COPY</code> stays untouched.
                          </div>
                          <div className="flex flex-wrap gap-2">
                            {(
                              [
                                ['sin', 'SIN'],
                                ['ohip', 'OHIP'],
                                ['account', 'Bank/Acct #'],
                                ['credit_card', 'Card #'],
                                ['email', 'Email'],
                                ['phone', 'Phone'],
                                ['dob', 'DOB'],
                                ['postal_code', 'Postal Code'],
                              ] as [RedactCategory, string][]
                            ).map(([cat, label]) => (
                              <label key={cat} className="inline-flex items-center gap-1 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={redactCategories.includes(cat)}
                                  onChange={() => toggleRedactCategory(cat)}
                                />
                                <span>{label}</span>
                              </label>
                            ))}
                          </div>
                          <input
                            type="text"
                            className="text-input !py-1 w-full text-[11px]"
                            placeholder="Extra custom terms to permanently black out (comma-separated, e.g., minor names, account numbers)…"
                            value={redactCustomTerms}
                            onChange={(e) => setRedactCustomTerms(e.target.value)}
                          />
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              className="btn btn--primary btn--sm text-[11px]"
                              disabled={redactBusyId !== null}
                              onClick={() => void handleRedactExhibit(item)}
                              data-testid={`run-redact-exhibit-btn-${item.id}`}
                            >
                              {redactBusyId === item.id
                                ? 'Burning In Redactions & Verifying…'
                                : 'Burn-In Redact → FILING_COPY'}
                            </button>
                          </div>
                          {redactResults[item.id] && (
                            <div className="rounded-md bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] p-2 space-y-1.5">
                              <div className="font-semibold">
                                Zero-Leak Verified · {redactResults[item.id].receipt.redactionCount} redaction(s)
                                {' '}across {redactResults[item.id].receipt.pagesRedacted.length} page(s) ·{' '}
                                {redactResults[item.id].receipt.isPdfA ? 'PDF/A-2b' : 'Flattened PDF'}
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                {redactResults[item.id].filingCheck.attestedByUserAt ? (
                                  <a
                                    href={legalApi.exportFilingUrl(
                                      matter.id,
                                      redactResults[item.id].filingCheckId,
                                      'filing_copy',
                                    )}
                                    className="btn btn--secondary btn--sm text-[11px]"
                                  >
                                    <Download size={11} />
                                    <span>Download Redacted FILING_COPY</span>
                                  </a>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn--secondary btn--sm text-[11px]"
                                    disabled={attestingRedactId === redactResults[item.id].filingCheckId}
                                    onClick={() =>
                                      void handleAttestRedactedCopy(item, redactResults[item.id])
                                    }
                                  >
                                    <CheckCircle2 size={11} />
                                    <span>
                                      {attestingRedactId === redactResults[item.id].filingCheckId
                                        ? 'Attesting…'
                                        : 'Attest & Unlock FILING_COPY'}
                                    </span>
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {localOcr && (
                        <div
                          className={`rounded-md px-2 py-1 text-[11px] ${
                            localOcr.isWarn
                              ? 'bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)]'
                              : 'bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)]'
                          }`}
                        >
                          {localOcr.note}
                        </div>
                      )}

                      {quarantineReport &&
                        (quarantineReport.riskLevel !== 'clean' ||
                          quarantineReport.quarantinedSummary ||
                          quarantineReport.findings.length > 0) && (
                          <div
                            className={`rounded-md px-2 py-1.5 text-[11px] space-y-1 ${
                              quarantineReport.riskLevel === 'hostile'
                                ? 'bg-[var(--wb-danger-bg)] text-[var(--wb-danger-ink)]'
                                : quarantineReport.riskLevel === 'suspicious'
                                  ? 'bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)]'
                                  : 'bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)]'
                            }`}
                          >
                            <div className="font-semibold">
                              Quarantine Screen: {quarantineReport.riskLevel.toUpperCase()}
                              {quarantineReport.findings.length > 0
                                ? ` (${quarantineReport.findings.length} finding${
                                    quarantineReport.findings.length === 1 ? '' : 's'
                                  })`
                                : ''}
                            </div>
                            {quarantineReport.quarantinedSummary && (
                              <div className="leading-snug">{quarantineReport.quarantinedSummary}</div>
                            )}
                            {quarantineReport.findings.length > 0 && (
                              <ul className="list-disc pl-4 space-y-0.5">
                                {quarantineReport.findings.slice(0, 5).map((f, idx) => (
                                  <li key={idx}>
                                    {f.rule || f.kind ? <strong>{f.rule || f.kind}: </strong> : null}
                                    {f.message || f.detail || 'Flagged untrusted pattern'}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}

                      {isPreviewingPdf && (
                        <InlineEvidencePdfPreview
                          matterId={matter.id}
                          evidenceId={item.id}
                          title={item.exhibitLabel ? `${item.exhibitLabel} — ${name}` : name}
                        />
                      )}

                      {item.publicationBan?.note && (
                        <div className="rounded-md bg-[var(--wb-danger-bg)] text-[var(--wb-danger-ink)] px-2 py-1 text-[11px]">
                          <strong>Publication Ban:</strong> {item.publicationBan.note}
                        </div>
                      )}

                      {/* Read-only SHA-256 Chain-of-Custody Display */}
                      <div className="flex items-center gap-1.5 rounded-lg bg-[var(--wb-panel-muted)] border border-[var(--wb-border)] px-2 py-1">
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--wb-ink-subtle)] shrink-0">
                          SHA-256
                        </span>
                        <input
                          type="text"
                          readOnly
                          aria-label={`SHA-256 hash for ${name}`}
                          value={item.sha256}
                          className="w-full min-w-0 bg-transparent border-0 outline-none font-mono text-[10.5px] text-[var(--wb-ink-muted)] select-all"
                        />
                        <button
                          type="button"
                          className="cfg-icon-btn !w-5 !h-5"
                          onClick={() => void copySha256(item.id, item.sha256)}
                          title={copiedHashId === item.id ? 'Copied' : 'Copy SHA-256'}
                          aria-label="Copy SHA-256 hash"
                        >
                          {copiedHashId === item.id ? <Check size={11} /> : <Copy size={11} />}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </div>
      )}

      {/* TAB 2: CITATIONS */}
      {tab === 'citations' && (
        <div className="details__sections space-y-3">
          <section className="space-y-2">
            <div className="section-label section-label--row">
              <span>Verified Authorities</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  data-testid="preview-schedules-btn"
                  className="link-btn link-btn--small inline-flex items-center gap-1"
                  onClick={handleToggleSchedules}
                  aria-expanded={schedulesOpen}
                >
                  <BookOpen size={12} />
                  <span>{schedulesOpen ? 'Hide Schedules A & B' : 'Preview Rule 4.06.1 Schedules A & B'}</span>
                </button>
                <button
                  type="button"
                  className="link-btn link-btn--small"
                  onClick={() => void loadCitations()}
                  aria-label="Refresh citations"
                >
                  <RefreshCw size={12} />
                </button>
              </div>
            </div>

            {schedulesOpen && (
              <div className="panel-card p-3 space-y-2.5 text-xs" data-testid="schedules-preview-panel">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--wb-ink)]">
                    Rule 4.06.1 Schedules A &amp; B (Verified Only)
                  </span>
                  <div className="flex items-center gap-1.5">
                    {schedulesData && (
                      <button
                        type="button"
                        className="wb-pill cursor-pointer hover:border-[var(--wb-ink)]"
                        onClick={() => void copySchedulesMarkdown()}
                      >
                        {copiedSchedules ? <Check size={10} /> : <Copy size={10} />}
                        <span>{copiedSchedules ? 'Copied' : 'Copy'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="cfg-icon-btn !w-6 !h-6"
                      disabled={schedulesLoading}
                      onClick={() => void loadSchedules()}
                      aria-label="Reload Schedules A & B"
                      title="Refresh Schedules"
                    >
                      <RefreshCw size={11} />
                    </button>
                  </div>
                </div>

                {schedulesLoading ? (
                  <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                    Building Rule 4.06.1 Schedules A &amp; B from verified matter citations…
                  </div>
                ) : schedulesError ? (
                  <div className="cfg-error text-xs">{schedulesError}</div>
                ) : schedulesData ? (
                  <div className="space-y-3">
                    {typeof schedulesData.excludedUnverifiedCount === 'number' &&
                      schedulesData.excludedUnverifiedCount > 0 && (
                        <div className="rounded-md bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2 py-1 text-[11px]">
                          Excluded {schedulesData.excludedUnverifiedCount} unverified citation(s) — only
                          verified authorities are included in Schedules A &amp; B.
                        </div>
                      )}

                    {schedulesData.warnings && schedulesData.warnings.length > 0 && (
                      <div className="rounded-md bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2 py-1 text-[11px] space-y-0.5">
                        {schedulesData.warnings.map((w, i) => (
                          <div key={i}>{w}</div>
                        ))}
                      </div>
                    )}

                    {/* Schedule A — Authorities */}
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--wb-ink-muted)]">
                        Schedule A — List of Authorities ({schedulesData.scheduleA?.length ?? 0})
                      </div>
                      {schedulesData.scheduleA && schedulesData.scheduleA.length > 0 ? (
                        <div className="space-y-1.5">
                          {schedulesData.scheduleA.map((a, idx) => {
                            const label =
                              a.canonicalCitation || a.citation || a.rawCitation || a.caseName || a.title || `Authority ${idx + 1}`;
                            const isFull = a.verificationDepth === 'full_text';
                            return (
                              <div
                                key={`${label}-${idx}`}
                                className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2.5 py-1.5 space-y-1"
                              >
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    {isSafeExternalUrl(a.canliiUrl) ? (
                                      <a
                                        href={a.canliiUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center gap-1 font-medium text-[var(--wb-ok-ink)] hover:underline break-words"
                                      >
                                        <span>{label}</span>
                                        <ExternalLink size={10} className="shrink-0" />
                                      </a>
                                    ) : (
                                      <span className="font-medium text-[var(--wb-ink)] break-words">
                                        {label}
                                      </span>
                                    )}
                                    {a.caseName && a.caseName !== label && (
                                      <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                                        {a.caseName}
                                      </div>
                                    )}
                                  </div>
                                  <span
                                    className={`wb-pill shrink-0 ${
                                      isFull ? 'wb-pill--ok' : 'wb-pill--warn'
                                    }`}
                                  >
                                    {a.badge || (isFull ? 'FULL_TEXT' : 'METADATA_ONLY')}
                                  </span>
                                </div>
                                {a.pinpointParagraphs && a.pinpointParagraphs.length > 0 && (
                                  <div className="text-[10.5px] font-mono text-[var(--wb-ink-subtle)]">
                                    Pinpoints: {a.pinpointParagraphs.join(', ')}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : schedulesData.scheduleAMarkdown ? (
                        <pre className="wb-code-block !max-h-40 whitespace-pre-wrap">
                          {schedulesData.scheduleAMarkdown}
                        </pre>
                      ) : (
                        <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                          No verified case authorities in Schedule A yet.
                        </div>
                      )}
                    </div>

                    {/* Schedule B — Statutes, Regulations & Rules */}
                    <div className="space-y-1.5 pt-2 border-t border-[var(--wb-border)]">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--wb-ink-muted)]">
                        Schedule B — Statutes, Regulations &amp; Rules ({schedulesData.scheduleB?.length ?? 0})
                      </div>
                      {schedulesData.scheduleB && schedulesData.scheduleB.length > 0 ? (
                        <div className="space-y-1.5">
                          {schedulesData.scheduleB.map((leg, idx) => (
                            <div
                              key={`${leg.canonicalCitation || leg.title || idx}`}
                              className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2.5 py-1.5 space-y-1"
                            >
                              <div className="font-medium text-[var(--wb-ink)]">
                                {leg.title || leg.canonicalCitation || leg.citation}
                                {leg.section ? ` — ${leg.section}` : ''}
                              </div>
                              {leg.text && (
                                <div className="text-[11px] text-[var(--wb-ink-muted)] whitespace-pre-wrap line-clamp-4">
                                  {leg.text}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : schedulesData.scheduleBMarkdown ? (
                        <pre className="wb-code-block !max-h-40 whitespace-pre-wrap">
                          {schedulesData.scheduleBMarkdown}
                        </pre>
                      ) : (
                        <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                          No verified legislation excerpts in Schedule B yet.
                        </div>
                      )}
                    </div>
                  </div>
                ) : null}
              </div>
            )}

            <div className="flex flex-wrap gap-1 px-1">
              {(
                [
                  ['all', 'All'],
                  ['full_text', 'Full Text'],
                  ['metadata_only', 'Metadata Only'],
                  ['alerts', 'Alerts'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`wb-pill cursor-pointer ${
                    citationFilter === key ? 'font-semibold border-[var(--wb-ink)] text-[var(--wb-ink)]' : ''
                  }`}
                  onClick={() => setCitationFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            {citationsError && <div className="cfg-error text-xs">{citationsError}</div>}

            <div className="panel-card divide-y divide-[var(--wb-border)]">
              {citations === null ? (
                <div className="panel-empty">Loading citations…</div>
              ) : filteredCitations.length === 0 ? (
                <div className="panel-empty panel-empty--center space-y-2.5">
                  <div>
                    {citations.length === 0
                      ? 'No authorities verified for this matter yet. Use the CanLII Researcher bot to ground case law and statutes.'
                      : 'No citations match this filter.'}
                  </div>
                  {citations.length === 0 && (
                    <div className="space-y-1.5">
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm text-xs"
                        disabled={installingCanlaw}
                        onClick={() => void handleInstallCanlaw()}
                      >
                        <BookOpen size={12} />
                        <span>{installingCanlaw ? 'Configuring CanLaw MCP…' : 'Enable Local CanLaw MCP'}</span>
                      </button>
                      {canlawNotice && (
                        <div className="text-[11px] text-[var(--wb-ink-muted)]">{canlawNotice}</div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                filteredCitations.map((c) => {
                  const isOverturned = c.treatmentStatus === 'overturned';
                  const isCaution = c.treatmentStatus === 'caution' || c.treatmentStatus === 'distinguished';
                  const isMetadataOnly = c.verificationDepth === 'metadata_only';
                  const isUnverified = c.verificationDepth === 'unverified';
                  const isVerifiedGreen = c.verificationDepth === 'full_text' && !isOverturned && !isCaution;

                  return (
                    <div key={c.id} className="p-2.5 text-xs space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          {isSafeExternalUrl(c.canliiUrl) ? (
                            <a
                              href={c.canliiUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={`inline-flex items-center gap-1 font-semibold hover:underline ${
                                isOverturned
                                  ? 'text-[var(--wb-danger-ink)]'
                                  : isVerifiedGreen
                                    ? 'text-[var(--wb-ok-ink)]'
                                    : 'text-[var(--wb-ink)]'
                              }`}
                            >
                              <span className="break-words">{c.canonicalCitation || c.rawCitation}</span>
                              <ExternalLink size={11} className="shrink-0" />
                            </a>
                          ) : (
                            <div className="font-semibold text-[var(--wb-ink)] break-words">
                              {c.canonicalCitation || c.rawCitation}
                            </div>
                          )}
                          <div className="text-[11px] text-[var(--wb-ink-subtle)] flex items-center gap-1.5 flex-wrap mt-0.5">
                            {c.court && <span>{c.court}</span>}
                            {c.decisionDate && (
                              <>
                                <span>·</span>
                                <span>{c.decisionDate}</span>
                              </>
                            )}
                            {c.citationType && (
                              <>
                                <span>·</span>
                                <span>{c.citationType}</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1">
                        {c.verificationDepth === 'full_text' && (
                          <span className="wb-pill wb-pill--ok">
                            <CheckCircle2 size={10} />
                            <span>Verified Full Text</span>
                          </span>
                        )}
                        {isMetadataOnly && (
                          <span
                            className="wb-pill wb-pill--warn"
                            title="Metadata only — upload official CanLII PDF to auto-verify verbatim quotes"
                          >
                            <AlertTriangle size={10} />
                            <span>METADATA_ONLY</span>
                          </span>
                        )}
                        {isUnverified && (
                          <span className="wb-pill wb-pill--danger">
                            <ShieldAlert size={10} />
                            <span>UNVERIFIED</span>
                          </span>
                        )}
                        {isOverturned && (
                          <span className="wb-pill wb-pill--danger font-semibold">
                            OVERTURNED
                          </span>
                        )}
                        {isCaution && (
                          <span className="wb-pill wb-pill--warn font-semibold">
                            {c.treatmentStatus.toUpperCase()}
                          </span>
                        )}
                      </div>

                      {c.pinpointParagraphs?.length > 0 && (
                        <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                          Pinpoints: <span className="font-mono">{c.pinpointParagraphs.join(', ')}</span>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: DEADLINES */}
      {tab === 'deadlines' && (
        <div className="details__sections space-y-3">
          {/* Anonymized .ics export + Deterministic Calculator */}
          <section className="space-y-2">
            <div className="section-label section-label--row">
              <span>Court Deadlines</span>
              <a
                href={legalApi.deadlinesIcsUrl(matter.id)}
                download
                className="link-btn link-btn--small inline-flex items-center gap-1 no-underline"
                title="Export anonymized matter-code-only calendar (.ics) — zero client names included"
              >
                <Download size={12} />
                <span>Export .ics</span>
              </a>
            </div>

            <form onSubmit={handleComputeDeadlines} className="panel-card p-3 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
                  <Calendar size={13} />
                  <span>Deterministic Deadline Calculator</span>
                </span>
                <span className="wb-pill">{formatJurisdictionLabel(matter.jurisdiction)}</span>
              </div>

              <div className="grid grid-cols-1 gap-2">
                <select
                  aria-label="Court event type"
                  className="text-input"
                  value={calcEventType}
                  onChange={(e) => setCalcEventType(e.target.value)}
                >
                  {DEADLINE_EVENT_TYPES.map((ev) => (
                    <option key={ev.value} value={ev.value}>
                      {ev.label}
                    </option>
                  ))}
                </select>
                <div className="flex items-center gap-2">
                  <input
                    type="date"
                    aria-label="Trigger or hearing date"
                    className="text-input flex-1"
                    value={calcTriggerDate}
                    onChange={(e) => setCalcTriggerDate(e.target.value)}
                    required
                  />
                  <button
                    type="submit"
                    className="btn btn--secondary btn--sm text-xs shrink-0"
                    disabled={calcBusy}
                  >
                    {calcBusy ? 'Computing…' : 'Calculate'}
                  </button>
                </div>
              </div>

              {computedDeadlines.length > 0 && (
                <div className="border-t border-[var(--wb-border)] pt-2 space-y-1.5">
                  <div className="text-[11px] font-medium text-[var(--wb-ink-subtle)]">
                    Computed Statutory / Rule Deadlines
                  </div>
                  {computedDeadlines.map((cd, i) => (
                    <div
                      key={`${cd.title}-${cd.dueAt}-${i}`}
                      className="flex items-start justify-between gap-2 rounded-lg bg-[var(--wb-panel-muted)] px-2.5 py-1.5"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-[var(--wb-ink)]">{cd.title}</div>
                        <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                          {shortDate(cd.dueAt)} · <span className="font-mono">{cd.ruleRef}</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)] shrink-0"
                        onClick={() => void handleSaveComputedDeadline(cd)}
                      >
                        <Plus size={10} />
                        <span>Add</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </form>

            {/* Quick Add Custom Deadline */}
            <form onSubmit={handleCreateCustomDeadline} className="panel-card p-3 space-y-2 text-xs">
              <div className="font-medium text-[var(--wb-ink-muted)]">Add Custom Deadline</div>
              <input
                className="text-input"
                placeholder="Deadline title (e.g., Serve Responding Motion Record)"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                required
              />
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="date"
                  aria-label="Custom deadline date"
                  className="text-input"
                  value={customDueDate}
                  onChange={(e) => setCustomDueDate(e.target.value)}
                  required
                />
                <input
                  className="text-input font-mono"
                  placeholder="Rule ref (e.g., R. 37.07)"
                  value={customRuleRef}
                  onChange={(e) => setCustomRuleRef(e.target.value)}
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="submit"
                  className="btn btn--primary btn--sm text-xs"
                  disabled={savingDeadline || !customTitle.trim() || !customDueDate}
                >
                  {savingDeadline ? 'Saving…' : 'Add Deadline'}
                </button>
              </div>
            </form>

            {deadlinesError && <div className="cfg-error text-xs">{deadlinesError}</div>}

            <div className="panel-card divide-y divide-[var(--wb-border)]">
              {deadlines === null ? (
                <div className="panel-empty">Loading deadlines…</div>
              ) : deadlines.length === 0 ? (
                <div className="panel-empty panel-empty--center">
                  No court deadlines tracked yet. Use the calculator above or add a filing date.
                </div>
              ) : (
                [...deadlines]
                  .sort((a, b) => a.dueAt - b.dueAt)
                  .map((d) => {
                    const rel = formatDueRelative(d.dueAt);
                    return (
                      <div key={d.id} className="p-2.5 text-xs space-y-1">
                        <div className="flex items-start justify-between gap-2">
                          <span className="font-medium text-[var(--wb-ink)]">{d.title}</span>
                          <span className={`wb-pill shrink-0 ${d.status === 'completed' ? 'wb-pill--ok' : rel.pill}`}>
                            {d.status === 'completed' ? 'Done' : rel.label}
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--wb-ink-subtle)] flex items-center gap-1.5 flex-wrap">
                          <span>{shortDate(d.dueAt)}</span>
                          {d.ruleRef && (
                            <>
                              <span>·</span>
                              <span className="font-mono">{d.ruleRef}</span>
                            </>
                          )}
                        </div>
                        {d.notes && (
                          <div className="text-[11px] text-[var(--wb-ink-muted)]">{d.notes}</div>
                        )}
                      </div>
                    );
                  })
              )}
            </div>
            <div className="px-1 text-[11px] text-[var(--wb-ink-subtle)]">
              Exported <code>.ics</code> files contain matter codes and court rules only — zero
              client names are leaked to external calendars.
            </div>
          </section>
        </div>
      )}

      {/* TAB 3B: CHRONOLOGICAL EVIDENCE TIMELINE & FIRM PRECEDENTS */}
      {tab === 'timeline' && (
        <TimelineAndPrecedentsPanel matter={matter} evidence={evidence ?? []} />
      )}

      {/* TAB 4: LAWYER MODE — TIME LOG + CSV EXPORT */}
      {tab === 'time' && workspaceMode === 'lawyer' && (
        <div className="details__sections space-y-3">
          <section className="space-y-2">
            <div className="section-label section-label--row">
              <span>Time Log</span>
              <a
                href={legalApi.timeCsvUrl(matter.id)}
                download
                className="link-btn link-btn--small inline-flex items-center gap-1 no-underline"
                title="Export matter time log as CSV"
              >
                <Download size={12} />
                <span>Export CSV</span>
              </a>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="panel-card p-2.5 text-xs">
                <div className="text-[11px] text-[var(--wb-ink-subtle)]">Total Logged</div>
                <div className="text-sm font-semibold text-[var(--wb-ink)] mt-0.5">
                  {(timeTotals.total / 60).toFixed(1)} h{' '}
                  <span className="text-[11px] font-normal text-[var(--wb-ink-subtle)]">
                    ({timeTotals.total}m)
                  </span>
                </div>
              </div>
              <div className="panel-card p-2.5 text-xs">
                <div className="text-[11px] text-[var(--wb-ink-subtle)]">Billable</div>
                <div className="text-sm font-semibold text-[var(--wb-ink)] mt-0.5">
                  {(timeTotals.billable / 60).toFixed(1)} h{' '}
                  <span className="text-[11px] font-normal text-[var(--wb-ink-subtle)]">
                    ({timeTotals.billable}m)
                  </span>
                </div>
              </div>
            </div>

            <form onSubmit={handleAddTimeEntry} className="panel-card p-3 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
                  <Clock size={13} />
                  <span>Log Time Entry</span>
                </span>
                <span className="text-[11px] text-[var(--wb-ink-subtle)]">
                  {(durationMinutes / 60).toFixed(1)} hrs
                </span>
              </div>

              <div className="flex flex-wrap gap-1">
                {TIME_PRESETS_MIN.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={`wb-pill cursor-pointer ${
                      durationMinutes === m ? 'font-semibold border-[var(--wb-ink)] text-[var(--wb-ink)]' : ''
                    }`}
                    onClick={() => setDurationMinutes(m)}
                  >
                    {m}m ({(m / 60).toFixed(1)}h)
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-3 gap-2 items-center">
                <input
                  type="number"
                  min={1}
                  max={1440}
                  aria-label="Duration in minutes"
                  className="text-input font-mono"
                  value={durationMinutes}
                  onChange={(e) => setDurationMinutes(Math.max(1, Number(e.target.value) || 0))}
                  required
                />
                <label className="col-span-2 inline-flex items-center gap-1.5 cursor-pointer text-[var(--wb-ink)]">
                  <input
                    type="checkbox"
                    checked={timeBillable}
                    onChange={(e) => setTimeBillable(e.target.checked)}
                  />
                  <span>Billable time</span>
                </label>
              </div>

              <textarea
                rows={2}
                className="text-input"
                placeholder="Work performed (e.g., Review opposing affidavit; verify CanLII authorities for factum)"
                value={timeDescription}
                onChange={(e) => setTimeDescription(e.target.value)}
                required
              />

              <div className="flex justify-end">
                <button
                  type="submit"
                  className="btn btn--primary btn--sm text-xs"
                  disabled={savingTime || !timeDescription.trim() || durationMinutes <= 0}
                >
                  {savingTime ? 'Logging…' : 'Log Time'}
                </button>
              </div>
            </form>

            {timeError && <div className="cfg-error text-xs">{timeError}</div>}

            <div className="panel-card divide-y divide-[var(--wb-border)]">
              {timeEntries === null ? (
                <div className="panel-empty">Loading time log…</div>
              ) : timeEntries.length === 0 ? (
                <div className="panel-empty panel-empty--center">
                  No time entries logged for this matter yet.
                </div>
              ) : (
                timeEntries.map((entry) => (
                  <div key={entry.id} className="p-2.5 text-xs space-y-1">
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-medium text-[var(--wb-ink)] leading-snug">
                        {entry.description}
                      </span>
                      <span className="font-mono font-semibold text-[var(--wb-ink)] shrink-0">
                        {(entry.durationMinutes / 60).toFixed(1)}h
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap text-[11px] text-[var(--wb-ink-subtle)]">
                      <span>{shortDate(entry.createdAt)}</span>
                      <span>·</span>
                      <span>{entry.durationMinutes} min</span>
                      <span className={`wb-pill ${entry.billable ? 'wb-pill--ok' : ''}`}>
                        {entry.billable ? 'Billable' : 'Non-billable'}
                      </span>
                      {entry.runId && (
                        <span className="wb-pill font-mono">
                          <FileText size={10} />
                          <span>run {entry.runId.slice(-6)}</span>
                        </span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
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
