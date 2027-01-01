import { useEffect, useMemo, useRef, useState } from 'react';
import { FileCheck2, FilePlus2, Layers, Scale } from 'lucide-react';
import {
  DEFAULT_JURISDICTIONS,
  formatJurisdictionLabel,
  legalApi,
  type BundleMotionRecordResult,
  type InspectedFormTemplate,
  type JurisdictionSummary,
  type Matter,
  type MatterCitation,
  type MatterEvidence,
  type MatterFilingCheck,
  type MatterParty,
  type OfficialFormTemplate,
  type WorkspaceMode,
} from '../../lib/legalApi';
import { Icon } from '../Icon';
import { filingCheckToCardBody, type FilingCheckCardBody } from '../legal/FilingCheckCard';
import { Modal } from './Modal';
import {
  autoFillInspectedFormFields,
  buildBundleResultCard,
  buildFormChoices,
  buildOfficialFormDefaults,
  buildSingleDocumentSpec,
  extractExhibitLetter,
  nextKey,
  parseMarkdownDraftToParagraphs,
  splitPartyLines,
  type BundleTabDraft,
  type ParagraphDraft,
} from './filing-builder/helpers';
import { MotionBundleTab } from './filing-builder/MotionBundleTab';
import { OfficialFormsTab } from './filing-builder/OfficialFormsTab';
import { PostAssemblyView } from './filing-builder/PostAssemblyView';
import { SingleDocTab } from './filing-builder/SingleDocTab';

export interface FilingBuilderModalProps {
  matter: Matter;
  workspaceMode: WorkspaceMode;
  initialTab?: 'single' | 'bundle' | 'forms';
  onClose: () => void;
  onAssembled?: (check: MatterFilingCheck) => void;
}

export function FilingBuilderModal({
  matter,
  workspaceMode,
  initialTab = 'single',
  onClose,
  onAssembled,
}: FilingBuilderModalProps) {
  const [tab, setTab] = useState<'single' | 'bundle' | 'forms'>(initialTab);

  // Official Form Templates state
  const [officialForms, setOfficialForms] = useState<OfficialFormTemplate[]>([]);
  const [formSourceMode, setFormSourceMode] = useState<'builtin' | 'uploaded'>('builtin');
  const [selectedOfficialFormId, setSelectedOfficialFormId] = useState<string>('');
  const [officialFormValues, setOfficialFormValues] = useState<Record<string, unknown>>({});
  const [selectedUploadEvidenceId, setSelectedUploadEvidenceId] = useState<string>('');
  const [inspectedTemplate, setInspectedTemplate] = useState<InspectedFormTemplate | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);

  // Loaded matter resources
  const [jurisdictions, setJurisdictions] = useState<JurisdictionSummary[]>(DEFAULT_JURISDICTIONS);
  const [parties, setParties] = useState<MatterParty[]>([]);
  const [evidence, setEvidence] = useState<MatterEvidence[]>([]);
  const [citations, setCitations] = useState<MatterCitation[]>([]);
  const [filingChecks, setFilingChecks] = useState<MatterFilingCheck[]>([]);
  const [availableDrafts, setAvailableDrafts] = useState<{ name: string; relPath: string }[]>([]);
  const [importingDraft, setImportingDraft] = useState(false);
  const [uploadingFormTemplate, setUploadingFormTemplate] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [loadingContext, setLoadingContext] = useState(true);

  const draftStorageKey = `bothq.fbDraft.${matter.id}`;

  // Single Document state
  const [selectedFormKey, setSelectedFormKey] = useState<string>('');
  const [courtName, setCourtName] = useState(matter.courtName || '');
  const [courtFileNumber, setCourtFileNumber] = useState(matter.courtFileNumber || '');
  const [applicantsText, setApplicantsText] = useState('');
  const [respondentsText, setRespondentsText] = useState('');
  const [docTitle, setDocTitle] = useState('');
  const [titleEdited, setTitleEdited] = useState(false);
  const [deponentName, setDeponentName] = useState('');
  const [juratMode, setJuratMode] = useState<'in_person' | 'remote'>('in_person');
  const [aiUsed, setAiUsed] = useState(true);
  const [redactPiiForFilingCopy, setRedactPiiForFilingCopy] = useState(
    matter.jurisdiction === 'ca-on-scj-family',
  );
  const [paragraphs, setParagraphs] = useState<ParagraphDraft[]>(() => [
    {
      key: nextKey('p'),
      heading: 'Overview',
      text: '',
      knowledgeBasis: 'personal',
    },
  ]);
  const [selectedExhibits, setSelectedExhibits] = useState<
    Record<string, { selected: boolean; letter: string; description: string }>
  >({});
  const [selectedCitations, setSelectedCitations] = useState<
    Record<string, { selected: boolean; pinpoint: string }>
  >({});

  // Motion Record Bundle state
  const [bundleTitle, setBundleTitle] = useState(`Motion Record — ${matter.title}`);
  const [includeSchedules, setIncludeSchedules] = useState(true);
  const [includeBacksheet, setIncludeBacksheet] = useState(true);
  const [bundleTabs, setBundleTabs] = useState<BundleTabDraft[]>([]);

  // Submission + Post-Assembly Result state
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [assembledCard, setAssembledCard] = useState<FilingCheckCardBody | null>(null);
  const [bundleMeta, setBundleMeta] = useState<BundleMotionRecordResult | null>(null);
  const [previewVariant, setPreviewVariant] = useState<'filing_copy' | 'service_copy'>('filing_copy');

  useEffect(() => {
    let alive = true;
    setLoadingContext(true);
    Promise.all([
      legalApi.listJurisdictions().catch(() => ({ jurisdictions: DEFAULT_JURISDICTIONS })),
      legalApi.listParties(matter.id).catch(() => ({ parties: [] as MatterParty[] })),
      legalApi.listEvidence(matter.id).catch(() => ({ evidence: [] as MatterEvidence[] })),
      legalApi.listCitations(matter.id).catch(() => ({ citations: [] as MatterCitation[] })),
      legalApi.listFilingChecks(matter.id).catch(() => ({ filingChecks: [] as MatterFilingCheck[] })),
      legalApi
        .listOfficialForms(matter.jurisdiction)
        .catch(() => ({ ok: true as const, forms: [] as OfficialFormTemplate[] })),
      legalApi
        .listMatterDrafts(matter.id)
        .catch(() => ({ ok: true as const, drafts: [] as { name: string; relPath: string }[] })),
    ])
      .then(([jurRes, partyRes, evRes, citRes, checkRes, formsRes, draftsRes]) => {
        if (!alive) return;
        setAvailableDrafts(draftsRes.drafts ?? []);
        try {
          const saved = localStorage.getItem(draftStorageKey);
          if (saved) {
            const parsed = JSON.parse(saved) as { docTitle?: string; paragraphs?: ParagraphDraft[] };
            if (Array.isArray(parsed.paragraphs) && parsed.paragraphs.some((p) => p.text?.trim())) {
              setParagraphs(parsed.paragraphs);
              if (parsed.docTitle) {
                setDocTitle(parsed.docTitle);
                setTitleEdited(true);
              }
            }
          }
        } catch { /* ignore */ }
        const jurs = jurRes.jurisdictions?.length ? jurRes.jurisdictions : DEFAULT_JURISDICTIONS;
        setJurisdictions(jurs);
        setParties(partyRes.parties ?? []);
        setEvidence(evRes.evidence ?? []);
        setCitations(citRes.citations ?? []);
        setFilingChecks(checkRes.filingChecks ?? []);
        const loadedForms = formsRes.forms ?? [];
        setOfficialForms(loadedForms);
        if (loadedForms.length > 0) {
          setSelectedOfficialFormId(loadedForms[0].id);
        }

        const matchedJur =
          jurs.find((j) => j.id === matter.jurisdiction) ??
          DEFAULT_JURISDICTIONS.find((j) => j.id === matter.jurisdiction);
        if (!matter.courtName && matchedJur?.courtName) {
          setCourtName(matchedJur.courtName);
        }
        if (matchedJur?.dualCopyRequired) {
          setRedactPiiForFilingCopy(true);
        }

        const pList = partyRes.parties ?? [];
        const apps = pList
          .filter((p) => /client|applicant|plaintiff|moving|appellant|petitioner/i.test(p.role))
          .map((p) => p.fullName);
        const resps = pList
          .filter((p) => /respondent|defendant|opposing|crown|accused/i.test(p.role))
          .map((p) => p.fullName);
        if (apps.length) {
          setApplicantsText(apps.join('\n'));
          setDeponentName(apps[0]);
        }
        if (resps.length) setRespondentsText(resps.join('\n'));

        const evMap: Record<string, { selected: boolean; letter: string; description: string }> = {};
        (evRes.evidence ?? []).forEach((ev, idx) => {
          const fname = ev.filename || ev.relPath.split('/').pop() || ev.relPath;
          evMap[ev.id] = {
            selected: false,
            letter: extractExhibitLetter(ev.exhibitLabel, idx),
            description: fname,
          };
        });
        setSelectedExhibits(evMap);

        const citMap: Record<string, { selected: boolean; pinpoint: string }> = {};
        (citRes.citations ?? []).forEach((c) => {
          citMap[c.id] = {
            selected: c.verificationDepth === 'full_text' && c.treatmentStatus !== 'overturned',
            pinpoint: c.pinpointParagraphs?.join(', ') ?? '',
          };
        });
        setSelectedCitations(citMap);
      })
      .finally(() => {
        if (alive) setLoadingContext(false);
      });
    return () => {
      alive = false;
    };
  }, [matter.id, matter.jurisdiction, matter.courtName]);

  const activeJurisdiction = useMemo(() => {
    const fromApi = jurisdictions.find((j) => j.id === matter.jurisdiction);
    const fromDef = DEFAULT_JURISDICTIONS.find((j) => j.id === matter.jurisdiction);
    if (fromApi) {
      return {
        ...fromDef,
        ...fromApi,
        forms: fromApi.forms?.length ? fromApi.forms : fromDef?.forms,
      };
    }
    return fromDef ?? DEFAULT_JURISDICTIONS[0];
  }, [jurisdictions, matter.jurisdiction]);

  const formChoices = useMemo(
    () => buildFormChoices(activeJurisdiction.forms),
    [activeJurisdiction.forms],
  );

  const selectedForm = useMemo(
    () => formChoices.find((f) => f.key === selectedFormKey) ?? formChoices[0],
    [formChoices, selectedFormKey],
  );

  useEffect(() => {
    if (!selectedFormKey && formChoices.length > 0) {
      setSelectedFormKey(formChoices[0].key);
      if (!titleEdited) {
        setDocTitle(`${formChoices[0].title} — ${matter.title}`);
      }
    }
  }, [formChoices, selectedFormKey, titleEdited, matter.title]);

  const handleFormChange = (nextFormKey: string) => {
    setSelectedFormKey(nextFormKey);
    const match = formChoices.find((f) => f.key === nextFormKey);
    if (match && !titleEdited) {
      setDocTitle(`${match.title} — ${matter.title}`);
    }
    if (match && !match.isAffidavit) {
      setParagraphs((prev) =>
        prev.map((p) => (p.knowledgeBasis === 'personal' ? { ...p, knowledgeBasis: 'submission' } : p)),
      );
    } else if (match?.isAffidavit) {
      setParagraphs((prev) =>
        prev.map((p) => (p.knowledgeBasis === 'submission' ? { ...p, knowledgeBasis: 'personal' } : p)),
      );
    }
  };

  // Paragraph helpers
  const addParagraph = () => {
    setParagraphs((prev) => [
      ...prev,
      {
        key: nextKey('p'),
        heading: '',
        text: '',
        knowledgeBasis: selectedForm?.isAffidavit ? 'personal' : 'submission',
      },
    ]);
  };

  const updateParagraph = (key: string, patch: Partial<ParagraphDraft>) => {
    setParagraphs((prev) => prev.map((p) => (p.key === key ? { ...p, ...patch } : p)));
  };

  const removeParagraph = (key: string) => {
    setParagraphs((prev) => (prev.length <= 1 ? prev : prev.filter((p) => p.key !== key)));
  };

  const moveParagraph = (idx: number, dir: -1 | 1) => {
    setParagraphs((prev) => {
      const target = idx + dir;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  // Bundle tab helpers
  const isFilingInBundle = (checkId: string) =>
    bundleTabs.some((t) => t.kind === 'filing' && t.filingCheckId === checkId);

  const isEvidenceInBundle = (evidenceId: string) =>
    bundleTabs.some((t) => t.kind === 'evidence' && t.evidenceId === evidenceId);

  const toggleFilingInBundle = (fc: MatterFilingCheck) => {
    setBundleTabs((prev) => {
      if (prev.some((t) => t.kind === 'filing' && t.filingCheckId === fc.id)) {
        return prev.filter((t) => !(t.kind === 'filing' && t.filingCheckId === fc.id));
      }
      const title = (fc.quoteAudit as any)?._artifacts?.documentTitle;
      return [
        ...prev,
        {
          key: nextKey('btab'),
          kind: 'filing',
          filingCheckId: fc.id,
          tabLabel: title
            ? `${title} (Form ${fc.formCode})`
            : `Form ${fc.formCode} (${fc.verdict.toUpperCase()})`,
          meta: fc.filingPdfPath || fc.artifactPath,
        },
      ];
    });
  };

  const addCheckAndOpenBundle = (checkId: string) => {
    const found = filingChecks.find((c) => c.id === checkId);
    if (found && !isFilingInBundle(found.id)) {
      toggleFilingInBundle(found);
    }
    setAssembledCard(null);
    setBundleMeta(null);
    setError(null);
    setTab('bundle');
  };

  const toggleEvidenceInBundle = (ev: MatterEvidence, idx: number) => {
    setBundleTabs((prev) => {
      if (prev.some((t) => t.kind === 'evidence' && t.evidenceId === ev.id)) {
        return prev.filter((t) => !(t.kind === 'evidence' && t.evidenceId === ev.id));
      }
      const fname = ev.filename || ev.relPath.split('/').pop() || ev.relPath;
      const letter = extractExhibitLetter(ev.exhibitLabel, idx);
      return [
        ...prev,
        {
          key: nextKey('btab'),
          kind: 'evidence',
          evidenceId: ev.id,
          exhibitLetter: letter,
          tabLabel: `Exhibit "${letter}" — ${fname}`,
          meta: ev.ocrPdfPath ? 'OCR Searchable PDF' : ev.mimeType,
        },
      ];
    });
  };

  const updateBundleTab = (key: string, patch: Partial<BundleTabDraft>) => {
    setBundleTabs((prev) => prev.map((t) => (t.key === key ? { ...t, ...patch } : t)));
  };

  const moveBundleTab = (idx: number, dir: -1 | 1) => {
    setBundleTabs((prev) => {
      const target = idx + dir;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const removeBundleTab = (key: string) => {
    setBundleTabs((prev) => prev.filter((t) => t.key !== key));
  };

  // Assemble Single Document
  const handleAssembleSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !selectedForm) return;
    const validParagraphs = paragraphs
      .map((p, idx) => ({
        number: idx + 1,
        heading: p.heading.trim() || undefined,
        text: p.text.trim(),
        knowledgeBasis: selectedForm.isAffidavit
          ? p.knowledgeBasis === 'info_and_belief'
            ? 'info_and_belief'
            : 'personal'
          : p.knowledgeBasis,
      }))
      .filter((p) => p.text.length > 0);

    if (validParagraphs.length === 0) {
      setError('Enter at least one numbered paragraph before assembling.');
      return;
    }

    const applicants = splitPartyLines(applicantsText);
    const respondents = splitPartyLines(respondentsText);
    if (!applicants.length || !respondents.length) {
      setError('Enter at least one Applicant/Plaintiff and one Respondent/Defendant.');
      return;
    }

    setBusy(true);
    setError(null);
    setBundleMeta(null);

    const spec = buildSingleDocumentSpec({
      jurisdiction: matter.jurisdiction,
      matterTitle: matter.title,
      defaultCourtName: activeJurisdiction.courtName,
      selectedForm,
      courtName,
      courtFileNumber,
      docTitle,
      applicants,
      respondents,
      paragraphs: validParagraphs,
      evidence,
      selectedExhibits,
      citations,
      selectedCitations,
      juratMode,
      deponentName,
      aiUsed,
      redactPiiForFilingCopy,
    });

    try {
      const res = await legalApi.assembleDocument(matter.id, spec);
      const card = filingCheckToCardBody(res.filingCheck, {
        documentTitle: spec.caption.title,
        jurisdictionName: activeJurisdiction.shortName,
      });
      setAssembledCard(card);
      try { localStorage.removeItem(draftStorageKey); } catch { /* ignore */ }
      setPreviewVariant('filing_copy');
      setFilingChecks((prev) => [res.filingCheck, ...prev.filter((c) => c.id !== res.filingCheck.id)]);
      onAssembled?.(res.filingCheck);
    } catch (err) {
      setError((err as Error).message || 'Could not assemble court document.');
    } finally {
      setBusy(false);
    }
  };

  // Assemble Motion Record Bundle
  const handleAssembleBundle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!bundleTitle.trim()) {
      setError('Enter a title for the Motion Record bundle.');
      return;
    }
    if (bundleTabs.length === 0) {
      setError('Select at least one assembled filing or exhibit to include in the Motion Record.');
      return;
    }

    setBusy(true);
    setError(null);
    setBundleMeta(null);

    try {
      const res = await legalApi.bundleMotionRecord(matter.id, {
        title: bundleTitle.trim(),
        includeSchedules,
        includeBacksheet,
        items: bundleTabs.map((t, idx) => ({
          tabLabel: t.tabLabel.trim() || `Tab ${idx + 1}`,
          ...(t.filingCheckId ? { filingCheckId: t.filingCheckId } : {}),
          ...(t.evidenceId ? { evidenceId: t.evidenceId } : {}),
          ...(t.exhibitLetter ? { exhibitLetter: t.exhibitLetter.trim().toUpperCase() } : {}),
        })),
      });

      setBundleMeta(res);
      let check: MatterFilingCheck | null = res.filingCheck ?? null;
      if (!check && res.filingCheckId) {
        const listRes = await legalApi.listFilingChecks(matter.id).catch(() => ({ filingChecks: [] }));
        setFilingChecks(listRes.filingChecks);
        check = listRes.filingChecks.find((c) => c.id === res.filingCheckId) ?? null;
      }

      const card = buildBundleResultCard({
        matterId: matter.id,
        jurisdiction: matter.jurisdiction,
        jurisdictionName: activeJurisdiction.shortName,
        bundleTitle: bundleTitle.trim(),
        res,
        check,
      });
      if (card) setAssembledCard(card);
      if (check) onAssembled?.(check);
      setPreviewVariant('filing_copy');
    } catch (err) {
      setError((err as Error).message || 'Could not assemble Motion Record bundle.');
    } finally {
      setBusy(false);
    }
  };

  const activeOfficialForm = useMemo(
    () => officialForms.find((f) => f.id === selectedOfficialFormId) ?? officialForms[0] ?? null,
    [officialForms, selectedOfficialFormId],
  );

  useEffect(() => {
    if (!activeOfficialForm || formSourceMode !== 'builtin') return;
    setOfficialFormValues((prev) =>
      buildOfficialFormDefaults(activeOfficialForm, prev, {
        applicantsText,
        respondentsText,
        courtName,
        courtFileNumber,
      }),
    );
  }, [activeOfficialForm, formSourceMode, applicantsText, respondentsText, courtName, courtFileNumber]);

  const inspectSeqRef = useRef(0);

  const handleInspectUploadedForm = async (evidenceId: string) => {
    const seq = ++inspectSeqRef.current;
    setSelectedUploadEvidenceId(evidenceId);
    setInspectedTemplate(null);
    setOfficialFormValues({});
    if (!evidenceId) {
      setInspectBusy(false);
      return;
    }
    setInspectBusy(true);
    setError(null);
    try {
      const res = await legalApi.inspectFormTemplate(matter.id, evidenceId);
      if (inspectSeqRef.current !== seq) return;
      setInspectedTemplate(res);
      setOfficialFormValues(
        autoFillInspectedFormFields(res.fields, {
          courtName,
          courtFileNumber,
          applicantsText,
          respondentsText,
          deponentName,
        }),
      );
    } catch (err) {
      if (inspectSeqRef.current !== seq) return;
      setError((err as Error).message || 'Could not inspect uploaded court form fields.');
    } finally {
      if (inspectSeqRef.current === seq) setInspectBusy(false);
    }
  };

  const handleFillOfficialForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setBundleMeta(null);
    try {
      const payload =
        formSourceMode === 'builtin'
          ? {
              templateId: activeOfficialForm?.id,
              values: officialFormValues,
              aiUsed,
            }
          : {
              evidenceId: selectedUploadEvidenceId,
              values: officialFormValues,
              aiUsed,
            };
      if (!payload.templateId && !payload.evidenceId) {
        setError('Select an official court form template or uploaded AcroForm PDF / DOCX first.');
        setBusy(false);
        return;
      }
      const res = await legalApi.fillOfficialForm(matter.id, payload);
      const card = filingCheckToCardBody(res.filingCheck, {
        documentTitle:
          formSourceMode === 'builtin'
            ? activeOfficialForm?.title
            : inspectedTemplate
              ? `Filled Form — ${inspectedTemplate.filename}`
              : 'Official Court Form',
        jurisdictionName: activeJurisdiction.shortName,
      });
      setAssembledCard(card);
      try { localStorage.removeItem(draftStorageKey); } catch { /* ignore */ }
      setPreviewVariant('filing_copy');
      setFilingChecks((prev) => [res.filingCheck, ...prev.filter((c) => c.id !== res.filingCheck.id)]);
      onAssembled?.(res.filingCheck);
    } catch (err) {
      setError((err as Error).message || 'Could not fill and flatten official court form.');
    } finally {
      setBusy(false);
    }
  };

  // Autosave single-document draft in localStorage
  useEffect(() => {
    if (assembledCard) return;
    if (!paragraphs.some((p) => p.text.trim().length > 0)) return;
    try {
      localStorage.setItem(draftStorageKey, JSON.stringify({ docTitle, paragraphs }));
    } catch { /* quota */ }
  }, [draftStorageKey, docTitle, paragraphs, assembledCard]);

  const hasUnsavedDraft =
    !assembledCard && tab === 'single' && paragraphs.some((p) => p.text.trim().length > 0);

  const handleRequestClose = () => {
    if (hasUnsavedDraft && !confirmDiscardOpen) {
      setConfirmDiscardOpen(true);
      return;
    }
    onClose();
  };

  const handleImportDraft = async (filename: string) => {
    if (importingDraft) return;
    setImportingDraft(true);
    setError(null);
    try {
      const res = await legalApi.readMatterDraft(matter.id, filename);
      const parsed = parseMarkdownDraftToParagraphs(
        res.content,
        selectedForm?.isAffidavit ? 'personal' : 'submission',
      );
      if (!parsed.length) {
        setError(`Draft "${filename}" had no importable paragraphs.`);
      } else {
        setParagraphs(parsed);
      }
    } catch (err) {
      setError((err as Error).message || `Could not import draft "${filename}".`);
    } finally {
      setImportingDraft(false);
    }
  };

  const handleUploadFormTemplate = async (file: File) => {
    if (uploadingFormTemplate) return;
    setUploadingFormTemplate(true);
    setError(null);
    try {
      const uploaded = await legalApi.uploadEvidence(matter.id, {
        file,
        sourceOrigin: 'public_record',
        exhibitLabel: `Form Template — ${file.name.slice(0, 50)}`,
      });
      setEvidence((prev) => [uploaded.evidence, ...prev]);
      await handleInspectUploadedForm(uploaded.evidence.id);
    } catch (err) {
      setError((err as Error).message || 'Could not upload court form template.');
    } finally {
      setUploadingFormTemplate(false);
    }
  };

  const pdfEligibleFilings = useMemo(
    () => filingChecks.filter((fc) => Boolean(fc.filingPdfPath || fc.artifactPath)),
    [filingChecks],
  );

  return (
    <Modal
      onClose={handleRequestClose}
      className="w-[900px] max-w-[96vw]"
      label="Assemble Court Filing & Motion Record"
    >
      <div className="flex flex-col max-h-[90vh] min-h-0" data-testid="filing-builder-modal">
        {confirmDiscardOpen && (
          <div className="px-4 py-2 bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] text-xs flex items-center justify-between gap-2 border-b border-[var(--wb-border)]">
            <span>You have draft paragraphs in progress (autosaved locally). Close builder now?</span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                className="btn btn--secondary btn--sm text-[11px]"
                onClick={() => setConfirmDiscardOpen(false)}
              >
                Keep Editing
              </button>
              <button
                type="button"
                className="btn btn--primary btn--sm text-[11px]"
                onClick={() => onClose()}
              >
                Close (Keep Autosave)
              </button>
              <button
                type="button"
                className="btn btn--danger btn--sm text-[11px]"
                onClick={() => {
                  try { localStorage.removeItem(draftStorageKey); } catch { /* ignore */ }
                  onClose();
                }}
              >
                Discard Draft
              </button>
            </div>
          </div>
        )}
        {/* Header */}
        <div className="modal__header">
          <div className="flex items-center gap-2.5 pr-8 min-w-0">
            <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--wb-panel-muted)] text-[var(--wb-ink)] border border-[var(--wb-border)]">
              <Scale size={14} />
            </span>
            <div className="min-w-0">
              <div className="modal__title truncate">
                {assembledCard
                  ? 'Pre-Filing Review & Visual Verification'
                  : 'Assemble Court Filing & Motion Record'}
              </div>
              <div className="text-[11px] text-[var(--wb-ink-subtle)] flex items-center gap-1.5 flex-wrap">
                <span className="truncate max-w-[260px]">{matter.title}</span>
                <span>·</span>
                <span className="wb-pill">{formatJurisdictionLabel(matter.jurisdiction, jurisdictions)}</span>
                <span className="wb-pill">{workspaceMode === 'srl' ? 'Self-Rep Mode' : 'Lawyer Mode'}</span>
              </div>
            </div>
          </div>
          <button type="button" className="modal__close" onClick={handleRequestClose} aria-label="Close">
            <Icon name="close" size={14} opacity={0.68} />
          </button>
        </div>

        {/* Post-Assembly Verification View */}
        {assembledCard ? (
          <PostAssemblyView
            matterId={matter.id}
            assembledCard={assembledCard}
            bundleMeta={bundleMeta}
            previewVariant={previewVariant}
            onPreviewVariantChange={setPreviewVariant}
            onBack={() => {
              setAssembledCard(null);
              setBundleMeta(null);
              setError(null);
            }}
            onAddCheckToBundle={addCheckAndOpenBundle}
            onAttested={(updated) => {
              setAssembledCard((prev) =>
                prev
                  ? { ...prev, attestedByUserAt: updated.attestedByUserAt ?? Date.now() }
                  : prev,
              );
              onAssembled?.(updated);
            }}
            onError={setError}
            onClose={onClose}
          />
        ) : (
          /* Builder Tabs View */
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            <div className="px-4 pt-3 pb-2 border-b border-[var(--wb-border)] bg-[var(--wb-surface)] flex flex-wrap items-center justify-between gap-2">
              <div className="segmented" role="tablist" aria-label="Filing builder mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'single'}
                  className={tab === 'single' ? 'is-active' : ''}
                  onClick={() => {
                    setTab('single');
                    setError(null);
                  }}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <FilePlus2 size={12} />
                    <span>Single Court Document</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'bundle'}
                  className={tab === 'bundle' ? 'is-active' : ''}
                  onClick={() => {
                    setTab('bundle');
                    setError(null);
                  }}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Layers size={12} />
                    <span>Motion Record Bundle</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'forms'}
                  className={tab === 'forms' ? 'is-active' : ''}
                  onClick={() => {
                    setTab('forms');
                    setError(null);
                  }}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <FileCheck2 size={12} />
                    <span>Official Forms</span>
                  </span>
                </button>
              </div>
              {activeJurisdiction.rulesCitation && (
                <span className="text-[11px] text-[var(--wb-ink-subtle)] truncate max-w-[340px]">
                  {activeJurisdiction.rulesCitation}
                </span>
              )}
            </div>

            {tab === 'single' && (
              <SingleDocTab
                loadingContext={loadingContext}
                activeJurisdiction={activeJurisdiction}
                formChoices={formChoices}
                selectedForm={selectedForm}
                onFormChange={handleFormChange}
                courtFileNumber={courtFileNumber}
                onCourtFileNumberChange={setCourtFileNumber}
                courtName={courtName}
                onCourtNameChange={setCourtName}
                docTitle={docTitle}
                onDocTitleChange={(v) => {
                  setDocTitle(v);
                  setTitleEdited(true);
                }}
                applicantsText={applicantsText}
                onApplicantsTextChange={setApplicantsText}
                respondentsText={respondentsText}
                onRespondentsTextChange={setRespondentsText}
                parties={parties}
                deponentName={deponentName}
                onDeponentNameChange={setDeponentName}
                juratMode={juratMode}
                onJuratModeChange={setJuratMode}
                paragraphs={paragraphs}
                availableDrafts={availableDrafts}
                onImportDraft={(name) => void handleImportDraft(name)}
                importingDraft={importingDraft}
                onAddParagraph={addParagraph}
                onUpdateParagraph={updateParagraph}
                onMoveParagraph={moveParagraph}
                onRemoveParagraph={removeParagraph}
                evidence={evidence}
                selectedExhibits={selectedExhibits}
                setSelectedExhibits={setSelectedExhibits}
                citations={citations}
                selectedCitations={selectedCitations}
                setSelectedCitations={setSelectedCitations}
                aiUsed={aiUsed}
                onAiUsedChange={setAiUsed}
                redactPiiForFilingCopy={redactPiiForFilingCopy}
                onRedactPiiForFilingCopyChange={setRedactPiiForFilingCopy}
                error={error}
                busy={busy}
                onClose={onClose}
                onSubmit={handleAssembleSingle}
              />
            )}

            {tab === 'bundle' && (
              <MotionBundleTab
                bundleTitle={bundleTitle}
                onBundleTitleChange={setBundleTitle}
                pdfEligibleFilings={pdfEligibleFilings}
                evidence={evidence}
                bundleTabs={bundleTabs}
                isFilingInBundle={isFilingInBundle}
                isEvidenceInBundle={isEvidenceInBundle}
                onToggleFiling={toggleFilingInBundle}
                onToggleEvidence={toggleEvidenceInBundle}
                onUpdateTab={updateBundleTab}
                onMoveTab={moveBundleTab}
                onRemoveTab={removeBundleTab}
                includeSchedules={includeSchedules}
                onIncludeSchedulesChange={setIncludeSchedules}
                includeBacksheet={includeBacksheet}
                onIncludeBacksheetChange={setIncludeBacksheet}
                error={error}
                busy={busy}
                onClose={onClose}
                onSubmit={handleAssembleBundle}
              />
            )}

            {tab === 'forms' && (
              <OfficialFormsTab
                activeJurisdiction={activeJurisdiction}
                formSourceMode={formSourceMode}
                onSwitchSourceMode={(mode) => {
                  setFormSourceMode(mode);
                  setOfficialFormValues({});
                  if (mode === 'uploaded') {
                    setInspectedTemplate(null);
                    setSelectedUploadEvidenceId('');
                  }
                  setError(null);
                }}
                officialForms={officialForms}
                activeOfficialForm={activeOfficialForm}
                onSelectOfficialForm={(id) => {
                  setSelectedOfficialFormId(id);
                  setOfficialFormValues({});
                }}
                officialFormValues={officialFormValues}
                setOfficialFormValues={setOfficialFormValues}
                evidence={evidence}
                selectedUploadEvidenceId={selectedUploadEvidenceId}
                onInspectUploadedForm={(id) => void handleInspectUploadedForm(id)}
                onUploadFormTemplate={handleUploadFormTemplate}
                uploadingFormTemplate={uploadingFormTemplate}
                inspectBusy={inspectBusy}
                inspectedTemplate={inspectedTemplate}
                error={error}
                busy={busy}
                onClose={onClose}
                onSubmit={handleFillOfficialForm}
              />
            )}
          </div>
        )}

      </div>
    </Modal>
  );
}
