import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BookOpen,
  CheckCircle2,
  FileCheck2,
  FilePlus2,
  FileText,
  FolderArchive,
  Layers,
  Plus,
  Scale,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_JURISDICTIONS,
  formatJurisdictionLabel,
  legalApi,
  type BundleMotionRecordResult,
  type CourtDocumentSpecInput,
  type InspectedFormTemplate,
  type JurisdictionFormSummary,
  type JurisdictionSummary,
  type Matter,
  type MatterCitation,
  type MatterEvidence,
  type MatterFilingCheck,
  type MatterParty,
  type OfficialFormTemplate,
  type WorkspaceMode,
} from '../../lib/legalApi';
import { formatBytes, shortDate } from '../config/ui';
import { Icon } from '../Icon';
import {
  FilingCheckCard,
  filingCheckToCardBody,
  type FilingCheckCardBody,
} from '../legal/FilingCheckCard';
import { PdfPageViewer } from '../legal/PdfPageViewer';
import { Modal } from './Modal';

export interface FilingBuilderModalProps {
  matter: Matter;
  workspaceMode: WorkspaceMode;
  initialTab?: 'single' | 'bundle' | 'forms';
  onClose: () => void;
  onAssembled?: (check: MatterFilingCheck) => void;
}

interface ParagraphDraft {
  key: string;
  heading: string;
  text: string;
  knowledgeBasis: 'personal' | 'info_and_belief' | 'submission';
}

interface BundleTabDraft {
  key: string;
  kind: 'filing' | 'evidence';
  tabLabel: string;
  filingCheckId?: string;
  evidenceId?: string;
  exhibitLetter?: string;
  meta?: string;
}

interface FormChoice {
  key: string;
  code: string;
  title: string;
  ruleRef?: string;
  documentType: string;
  isAffidavit: boolean;
}

let draftCounter = 1;
const nextKey = (prefix: string) => `${prefix}-${draftCounter++}`;

function inferDocTypeAndAffidavit(code: string, title: string): { documentType: string; isAffidavit: boolean } {
  const c = code.trim().toUpperCase();
  const t = title.trim().toLowerCase();
  if (
    c === '16B' ||
    c === '16B.1' ||
    c === '6B' ||
    c === '146A' ||
    c === '15' ||
    c === 'SIGNIFICATION' ||
    c === 'CERT-SVC' ||
    t.includes('service') ||
    t.includes('signification')
  ) {
    return { documentType: 'service_affidavit', isAffidavit: t.includes('affidavit') };
  }
  if (
    c === '4D' ||
    c === '14A' ||
    c === '80A' ||
    c === '109' ||
    c === '49' ||
    c === 'SERMENT' ||
    c === '28USC1746' ||
    t.includes('affidavit') ||
    t.includes('declaration') ||
    t.includes('serment')
  ) {
    return { documentType: 'affidavit', isAffidavit: true };
  }
  if (c === '37B' || c === '14C' || t.includes('confirmation')) {
    return { documentType: 'confirmation', isAffidavit: false };
  }
  if (c === '14B' || t.includes('procedural')) {
    return { documentType: 'procedural_motion', isAffidavit: false };
  }
  if (c === '33' || t.includes('response')) {
    return { documentType: 'application_response', isAffidavit: false };
  }
  if (c === '32' || c === '27' || t.includes('notice of application') || t === 'application') {
    return { documentType: 'notice_of_application', isAffidavit: false };
  }
  if (
    c === '37A' ||
    c === '14' ||
    c === '359' ||
    c === 'DEMANDE' ||
    c === 'FRCP-7B' ||
    t.includes('motion') ||
    t.includes('demande')
  ) {
    return { documentType: 'notice_of_motion', isAffidavit: false };
  }
  if (c.includes('MEMO') || t.includes('memorandum')) {
    return { documentType: 'memo_of_fact_and_law', isAffidavit: false };
  }
  return { documentType: 'factum', isAffidavit: false };
}

function buildFormChoices(forms: JurisdictionFormSummary[] | undefined): FormChoice[] {
  const fallback: JurisdictionFormSummary[] = [
    { code: '37A', title: 'Notice of Motion' },
    { code: '4D', title: 'Affidavit' },
    { code: 'FACTUM', title: 'Factum / Brief' },
    { code: '16B', title: 'Certificate / Affidavit of Service' },
  ];
  const raw = forms?.length ? forms : fallback;
  const filtered = raw.filter(
    (f) =>
      !/^(4A|4B|4C|66)$/i.test(f.code.trim()) &&
      !/general heading|backsheet/i.test(f.title),
  );
  const source = filtered.length ? filtered : fallback;
  const seen = new Set<string>();
  const out: FormChoice[] = [];
  for (const f of source) {
    const dedupeKey = `${f.code.toUpperCase()}::${f.title.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const { documentType, isAffidavit } = inferDocTypeAndAffidavit(f.code, f.title);
    out.push({
      key: dedupeKey,
      code: f.code,
      title: f.title,
      ruleRef: f.ruleRef,
      documentType,
      isAffidavit,
    });
  }
  return out;
}

function letterForIndex(idx: number): string {
  if (idx < 26) return String.fromCharCode(65 + idx);
  return `${String.fromCharCode(65 + Math.floor(idx / 26) - 1)}${String.fromCharCode(65 + (idx % 26))}`;
}

function extractExhibitLetter(label: string | null | undefined, fallbackIdx: number): string {
  if (label) {
    const cleaned = label.replace(/^exhibit\s+/i, '').trim().toUpperCase().replace(/[^A-Z]/g, '');
    if (cleaned.length >= 1 && cleaned.length <= 2) return cleaned;
  }
  return letterForIndex(fallbackIdx);
}

function splitPartyLines(raw: string): string[] {
  return raw
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function FilingBuilderModal({
  matter,
  workspaceMode,
  initialTab = 'single',
  onClose,
  onAssembled,
}: FilingBuilderModalProps) {
  const [tab, setTab] = useState<'single' | 'bundle' | 'forms'>(initialTab);

  // Official Form Templates state (Step 3)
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
  const [loadingContext, setLoadingContext] = useState(true);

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
  const [portalZipBusy, setPortalZipBusy] = useState(false);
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
      legalApi.listOfficialForms(matter.jurisdiction).catch(() => ({ ok: true as const, forms: [] as OfficialFormTemplate[] })),
    ])
      .then(([jurRes, partyRes, evRes, citRes, checkRes, formsRes]) => {
        if (!alive) return;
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
      const docTitle = (fc.quoteAudit as any)?._artifacts?.documentTitle;
      return [
        ...prev,
        {
          key: nextKey('btab'),
          kind: 'filing',
          filingCheckId: fc.id,
          tabLabel: docTitle ? `${docTitle} (Form ${fc.formCode})` : `Form ${fc.formCode} (${fc.verdict.toUpperCase()})`,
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
          ? (p.knowledgeBasis === 'info_and_belief' ? 'info_and_belief' : 'personal')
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

    const chosenExhibits = evidence
      .filter((ev) => selectedExhibits[ev.id]?.selected)
      .map((ev, idx) => {
        const cfg = selectedExhibits[ev.id];
        return {
          evidenceId: ev.id,
          label: (cfg?.letter || extractExhibitLetter(ev.exhibitLabel, idx)).toUpperCase(),
          description: cfg?.description?.trim() || ev.filename || ev.relPath,
          relPath: ev.relPath,
          sha256: ev.sha256,
        };
      });

    const chosenCitations = citations
      .filter((c) => selectedCitations[c.id]?.selected)
      .map((c) => ({
        citationId: c.id,
        rawCitation: c.canonicalCitation || c.rawCitation,
        pinpoint: selectedCitations[c.id]?.pinpoint?.trim() || undefined,
      }));

    const spec: CourtDocumentSpecInput = {
      jurisdiction: matter.jurisdiction,
      formCode: selectedForm.code,
      documentType: selectedForm.documentType,
      caption: {
        courtName: courtName.trim() || activeJurisdiction.courtName,
        courtFileNumber: courtFileNumber.trim(),
        applicants,
        respondents,
        title: docTitle.trim() || `${selectedForm.title} — ${matter.title}`,
      },
      paragraphs: validParagraphs,
      exhibits: chosenExhibits,
      citations: chosenCitations,
      juratMode: selectedForm.isAffidavit ? juratMode : undefined,
      deponentName: selectedForm.isAffidavit ? deponentName.trim() || applicants[0] : undefined,
      aiUsed,
      redactPiiForFilingCopy,
      dualCopy: redactPiiForFilingCopy,
    };

    try {
      const res = await legalApi.assembleDocument(matter.id, spec);
      const card = filingCheckToCardBody(res.filingCheck, {
        documentTitle: spec.caption.title,
        jurisdictionName: activeJurisdiction.shortName,
      });
      setAssembledCard(card);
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

      if (check) {
        setAssembledCard(
          filingCheckToCardBody(check, {
            documentTitle: bundleTitle.trim(),
            jurisdictionName: activeJurisdiction.shortName,
            summary: res.totalPages
              ? `Assembled ${res.volumes?.length ?? 1} volume(s) · ${res.totalPages} total pages · ${res.bookmarks?.length ?? 0} PDF bookmarks.`
              : undefined,
          }),
        );
        onAssembled?.(check);
      } else if (res.filingCheckId) {
        const rawVal = (res.validation ?? {}) as Record<string, unknown>;
        const verdict =
          rawVal.verdict === 'pass' || rawVal.verdict === 'warn' || rawVal.verdict === 'block'
            ? rawVal.verdict
            : 'warn';
        setAssembledCard({
          card: 'filing_check',
          checkId: res.filingCheckId,
          matterId: matter.id,
          jurisdiction: matter.jurisdiction,
          jurisdictionName: activeJurisdiction.shortName,
          formCode: 'MOTION_RECORD',
          documentTitle: bundleTitle.trim(),
          verdict,
          checks: [],
          hasDocx: false,
          hasFilingPdf: true,
          hasServicePdf: false,
          attestedByUserAt: null,
          summary: res.totalPages
            ? `Assembled ${res.volumes?.length ?? 1} volume(s) · ${res.totalPages} total pages · ${res.bookmarks?.length ?? 0} PDF bookmarks.`
            : undefined,
        });
      }
      setPreviewVariant('filing_copy');
    } catch (err) {
      setError((err as Error).message || 'Could not assemble Motion Record bundle.');
    } finally {
      setBusy(false);
    }
  };

  const resultHasDualCopy = Boolean(
    assembledCard &&
      (assembledCard.hasDualCopy ||
        assembledCard.hasServicePdf ||
        assembledCard.serviceCopyPath ||
        assembledCard.jurisdiction === 'ca-on-scj-family'),
  );

  const fetchResultPdfInfo = useCallback(() => {
    if (!assembledCard) return Promise.resolve({ pageCount: 0 });
    return legalApi.filingPdfInfo(assembledCard.matterId, assembledCard.checkId, previewVariant);
  }, [assembledCard, previewVariant]);

  const resultPdfPageUrl = useCallback(
    (page: number) => {
      if (!assembledCard) return '';
      return legalApi.filingPdfPageUrl(assembledCard.matterId, assembledCard.checkId, page, previewVariant);
    },
    [assembledCard, previewVariant],
  );

  const resultUnlocked = Boolean(
    assembledCard && assembledCard.verdict !== 'block' && assembledCard.attestedByUserAt !== null,
  );

  const activeOfficialForm = useMemo(
    () => officialForms.find((f) => f.id === selectedOfficialFormId) ?? officialForms[0] ?? null,
    [officialForms, selectedOfficialFormId],
  );

  // Auto-populate built-in official form defaults from matter metadata/parties
  useEffect(() => {
    if (!activeOfficialForm || formSourceMode !== 'builtin') return;
    const apps = splitPartyLines(applicantsText).join(', ');
    const resps = splitPartyLines(respondentsText).join(', ');
    const today = new Date().toISOString().slice(0, 10);
    setOfficialFormValues((prev) => {
      const next: Record<string, unknown> = { ...prev };
      for (const field of activeOfficialForm.fields) {
        if (next[field.id] !== undefined && next[field.id] !== '') continue;
        if (field.defaultFromMatter === 'applicants' && apps) next[field.id] = apps;
        else if (field.defaultFromMatter === 'respondents' && resps) next[field.id] = resps;
        else if (field.defaultFromMatter === 'courtName' && courtName) next[field.id] = courtName;
        else if (field.defaultFromMatter === 'courtFileNumber' && courtFileNumber) next[field.id] = courtFileNumber;
        else if (field.defaultFromMatter === 'today') next[field.id] = today;
        else if (field.type === 'select' && field.options?.length) next[field.id] = field.options[0];
        else if (field.type === 'checkbox') next[field.id] = false;
      }
      return next;
    });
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
      const defaults: Record<string, unknown> = {};
      for (const f of res.fields) {
        defaults[f.id] = f.type === 'checkbox' ? f.currentValue === 'Yes' : f.currentValue || '';
      }
      setOfficialFormValues(defaults);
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
      setPreviewVariant('filing_copy');
      setFilingChecks((prev) => [res.filingCheck, ...prev.filter((c) => c.id !== res.filingCheck.id)]);
      onAssembled?.(res.filingCheck);
    } catch (err) {
      setError((err as Error).message || 'Could not fill and flatten official court form.');
    } finally {
      setBusy(false);
    }
  };

  const pdfEligibleFilings = useMemo(
    () => filingChecks.filter((fc) => Boolean(fc.filingPdfPath || fc.artifactPath)),
    [filingChecks],
  );

  return (
    <Modal
      onClose={onClose}
      className="w-[900px] max-w-[96vw]"
      label="Assemble Court Filing & Motion Record"
    >
      <div className="flex flex-col max-h-[90vh] min-h-0" data-testid="filing-builder-modal">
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
          <button type="button" className="modal__close" onClick={onClose} aria-label="Close">
            <Icon name="close" size={14} opacity={0.68} />
          </button>
        </div>

        {/* Post-Assembly Verification View */}
        {assembledCard ? (
          <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="btn btn--secondary btn--sm text-xs"
                  onClick={() => {
                    setAssembledCard(null);
                    setBundleMeta(null);
                    setError(null);
                  }}
                >
                  <ArrowLeft size={13} />
                  <span>Back to Builder</span>
                </button>
                {!bundleMeta && assembledCard.formCode !== 'MOTION_RECORD' && (
                  <button
                    type="button"
                    className="btn btn--primary btn--sm text-xs"
                    onClick={() => addCheckAndOpenBundle(assembledCard.checkId)}
                    data-testid="add-filing-to-bundle-btn"
                  >
                    <FolderArchive size={13} />
                    <span>Add to Motion Record Bundle</span>
                  </button>
                )}
              </div>

              {resultHasDualCopy && (
                <div
                  className="inline-flex rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] overflow-hidden text-[11px]"
                  role="group"
                  aria-label="Preview copy variant"
                >
                  <button
                    type="button"
                    aria-pressed={previewVariant === 'filing_copy'}
                    onClick={() => setPreviewVariant('filing_copy')}
                    className={`px-2.5 py-1 cursor-pointer transition-colors ${
                      previewVariant === 'filing_copy'
                        ? 'bg-[var(--wb-accent)] text-[var(--wb-accent-fg)] font-semibold'
                        : 'text-[var(--wb-ink-muted)] hover:text-[var(--wb-ink)]'
                    }`}
                  >
                    Filing Copy (Redacted)
                  </button>
                  <button
                    type="button"
                    aria-pressed={previewVariant === 'service_copy'}
                    onClick={() => setPreviewVariant('service_copy')}
                    className={`px-2.5 py-1 cursor-pointer transition-colors ${
                      previewVariant === 'service_copy'
                        ? 'bg-[var(--wb-accent)] text-[var(--wb-accent-fg)] font-semibold'
                        : 'text-[var(--wb-ink-muted)] hover:text-[var(--wb-ink)]'
                    }`}
                  >
                    Service Copy
                  </button>
                </div>
              )}
            </div>

            {bundleMeta?.volumes && bundleMeta.volumes.length > 0 && (
              <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
                    <FolderArchive size={14} />
                    <span>
                      Motion Record Package · {bundleMeta.volumes.length} Volume
                      {bundleMeta.volumes.length === 1 ? '' : 's'} ({bundleMeta.totalPages ?? 0} pages)
                    </span>
                  </span>
                  {bundleMeta.volumes.every((v) => v.isPdfA !== false) && (
                    <span className="wb-pill wb-pill--ok">PDF/A-2b + Bookmarks</span>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {bundleMeta.volumes.map((v) => (
                    <span key={v.volumeNumber} className="wb-pill font-mono">
                      Vol {v.volumeNumber}/{v.totalVolumes} · {v.pageCount} pp · {formatBytes(v.byteSize)}
                    </span>
                  ))}
                </div>
                {bundleMeta.bookmarks && bundleMeta.bookmarks.length > 0 && (
                  <div className="text-[11px] text-[var(--wb-ink-subtle)] flex flex-wrap gap-1.5 pt-1 border-t border-[var(--wb-border)]">
                    {bundleMeta.bookmarks.map((bm, i) => (
                      <span key={`${bm.label}-${i}`} className="wb-pill">
                        p.{bm.page} {bm.label}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
              {/* Left: Inline Visual PDF Page Verification */}
              <div className="space-y-2 min-w-0">
                <div className="cfg-section__label">Visual Page Inspection</div>
                <PdfPageViewer
                  title={`${assembledCard.documentTitle || `Form ${assembledCard.formCode}`} (${
                    previewVariant === 'service_copy' ? 'SERVICE_COPY' : 'FILING_COPY'
                  })`}
                  fetchInfo={fetchResultPdfInfo}
                  pageUrl={resultPdfPageUrl}
                  downloadUrl={
                    resultUnlocked
                      ? legalApi.exportFilingUrl(assembledCard.matterId, assembledCard.checkId, previewVariant)
                      : undefined
                  }
                  maxHeightClass="max-h-[56vh]"
                />
              </div>

              {/* Right: Layer 1-2 Linter Verdicts + Layer 3 Mandatory Attestation & Gated Exports */}
              <div className="space-y-2 min-w-0">
                <div className="cfg-section__label">Pre-Filing Compliance &amp; Export Gate</div>
                <FilingCheckCard
                  body={assembledCard}
                  hideInlinePreview
                  onAttested={(updated) => {
                    setAssembledCard((prev) =>
                      prev
                        ? { ...prev, attestedByUserAt: updated.attestedByUserAt ?? Date.now() }
                        : prev,
                    );
                    onAssembled?.(updated);
                  }}
                />
              </div>
            </div>
          </div>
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

            {tab === 'single' ? (
              <form onSubmit={handleAssembleSingle} className="flex-1 min-h-0 flex flex-col">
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
                          onChange={(e) => handleFormChange(e.target.value)}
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
                          onChange={(e) => setCourtFileNumber(e.target.value)}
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
                          onChange={(e) => setCourtName(e.target.value)}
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
                          onChange={(e) => {
                            setDocTitle(e.target.value);
                            setTitleEdited(true);
                          }}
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
                          onChange={(e) => setApplicantsText(e.target.value)}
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
                          onChange={(e) => setRespondentsText(e.target.value)}
                          required
                        />
                      </div>
                    </div>

                    {parties.some((p) => p.isMinor || p.redactInFilings) && (
                      <div className="rounded-lg bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] px-2.5 py-1.5 text-[11px]">
                        Protected / minor party names registered on this matter are automatically
                        redacted to initials in <code>FILING_COPY</code>.
                      </div>
                    )}
                  </section>

                  {/* Affidavit Commissioning Jurat (shown for affidavits / declarations) */}
                  {selectedForm?.isAffidavit && (
                    <section className="space-y-2.5 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3">
                      <div className="cfg-section__label">
                        Affidavit Commissioning &amp; Jurat Settings
                      </div>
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
                            onChange={(e) => setDeponentName(e.target.value)}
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
                            onChange={(e) => setJuratMode(e.target.value as 'in_person' | 'remote')}
                          >
                            <option value="in_person">In-Person Commissioning (Standard Jurat)</option>
                            <option value="remote">
                              Remote Video Commissioning (O. Reg. 431/20 / BC R. 22-2(6.1))
                            </option>
                          </select>
                        </div>
                      </div>
                      <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                        Assembled affidavits carry an <code>UNSWORN DRAFT</code> watermark and blank
                        jurat until sworn/affirmed before an authorized commissioner or notary.
                      </div>
                    </section>
                  )}

                  {/* Numbered Paragraphs Editor */}
                  <section className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="cfg-section__label">
                        2. Numbered Paragraphs ({paragraphs.length})
                      </div>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm text-xs"
                        onClick={addParagraph}
                      >
                        <Plus size={12} />
                        <span>Add Paragraph</span>
                      </button>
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
                                onChange={(e) => updateParagraph(p.key, { heading: e.target.value })}
                              />
                              <select
                                aria-label={`Paragraph ${idx + 1} knowledge basis`}
                                className="text-input !py-1 text-xs w-auto"
                                value={p.knowledgeBasis}
                                onChange={(e) =>
                                  updateParagraph(p.key, {
                                    knowledgeBasis: e.target.value as ParagraphDraft['knowledgeBasis'],
                                  })
                                }
                              >
                                <option value="personal">Personal Knowledge</option>
                                <option value="info_and_belief">Information &amp; Belief (R. 39.01(4))</option>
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
                                onClick={() => moveParagraph(idx, -1)}
                                aria-label={`Move paragraph ${idx + 1} up`}
                                title="Move up"
                              >
                                <ArrowUp size={12} />
                              </button>
                              <button
                                type="button"
                                className="cfg-icon-btn !w-6 !h-6"
                                disabled={idx === paragraphs.length - 1}
                                onClick={() => moveParagraph(idx, 1)}
                                aria-label={`Move paragraph ${idx + 1} down`}
                                title="Move down"
                              >
                                <ArrowDown size={12} />
                              </button>
                              <button
                                type="button"
                                className="cfg-icon-btn !w-6 !h-6"
                                disabled={paragraphs.length <= 1}
                                onClick={() => removeParagraph(p.key)}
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
                            onChange={(e) => updateParagraph(p.key, { text: e.target.value })}
                            required={idx === 0}
                          />
                        </div>
                      ))}
                    </div>
                  </section>

                  {/* Exhibits & Verified Citations */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <section className="space-y-2">
                      <div className="cfg-section__label">
                        3. Attach Exhibits ({evidence.length})
                      </div>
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
                      <div className="cfg-section__label">
                        4. Verified Citations ({citations.length})
                      </div>
                      <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] divide-y divide-[var(--wb-border)] max-h-52 overflow-y-auto">
                        {citations.length === 0 ? (
                          <div className="p-3 text-[11px] text-[var(--wb-ink-subtle)]">
                            No verified citations cached yet. Use CanLII Researcher to ground
                            authorities.
                          </div>
                        ) : (
                          citations.map((c) => {
                            const cfg = selectedCitations[c.id] ?? { selected: false, pinpoint: '' };
                            const pillCls =
                              c.treatmentStatus === 'overturned' || c.verificationDepth === 'unverified'
                                ? 'wb-pill--danger'
                                : c.verificationDepth === 'metadata_only' ||
                                    c.treatmentStatus === 'caution'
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
                                      {c.treatmentStatus !== 'good_law' &&
                                        c.treatmentStatus !== 'not_checked' && (
                                          <span className="wb-pill wb-pill--danger">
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
                        onChange={(e) => setAiUsed(e.target.checked)}
                        className="cursor-pointer accent-[var(--wb-accent)]"
                      />
                      <span>Include court AI disclosure / Rule 4.06.1 authenticity certificate</span>
                    </label>
                    <label className="inline-flex items-center gap-2 cursor-pointer text-[var(--wb-ink)]">
                      <input
                        type="checkbox"
                        checked={redactPiiForFilingCopy}
                        onChange={(e) => setRedactPiiForFilingCopy(e.target.checked)}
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
                    disabled={busy}
                    data-testid="assemble-single-doc-btn"
                  >
                    <FileCheck2 size={13} />
                    <span>{busy ? 'Assembling & Validating…' : 'Assemble & Validate Document'}</span>
                  </button>
                </div>
              </form>
            ) : tab === 'bundle' ? (
              /* Motion Record Bundle Tab */
              <form onSubmit={handleAssembleBundle} className="flex-1 min-h-0 flex flex-col">
                <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 text-xs">
                  <div className="cfg-field">
                    <label className="cfg-field__label" htmlFor="fb-bundle-title">
                      Motion Record Title
                    </label>
                    <input
                      id="fb-bundle-title"
                      className="text-input"
                      value={bundleTitle}
                      onChange={(e) => setBundleTitle(e.target.value)}
                      placeholder="Motion Record of the Moving Party"
                      required
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    {/* Assembled Filings */}
                    <section className="space-y-2">
                      <div className="cfg-section__label">
                        1. Select Assembled Filings &amp; Official Forms ({pdfEligibleFilings.length})
                      </div>
                      <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] divide-y divide-[var(--wb-border)] max-h-52 overflow-y-auto">
                        {pdfEligibleFilings.length === 0 ? (
                          <div className="p-3 text-[11px] text-[var(--wb-ink-subtle)]">
                            No assembled PDFs yet. Assemble a Single Court Document first or bundle
                            exhibits directly.
                          </div>
                        ) : (
                          pdfEligibleFilings.map((fc) => {
                            const checked = isFilingInBundle(fc.id);
                            return (
                              <label
                                key={fc.id}
                                className="flex items-start gap-2 p-2.5 cursor-pointer hover:bg-[var(--wb-panel-muted)]/50"
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleFilingInBundle(fc)}
                                  className="mt-0.5 cursor-pointer accent-[var(--wb-accent)]"
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="font-semibold text-[var(--wb-ink)]">
                                      {(fc.quoteAudit as any)?._artifacts?.documentTitle || `Form ${fc.formCode}`}
                                    </span>
                                    <span className="wb-pill font-mono">{fc.formCode}</span>
                                    <span
                                      className={`wb-pill ${
                                        fc.verdict === 'pass'
                                          ? 'wb-pill--ok'
                                          : fc.verdict === 'warn'
                                            ? 'wb-pill--warn'
                                            : 'wb-pill--danger'
                                      }`}
                                    >
                                      {fc.verdict.toUpperCase()}
                                    </span>
                                  </div>
                                  <div className="text-[11px] text-[var(--wb-ink-subtle)] truncate">
                                    {shortDate(fc.createdAt)} ·{' '}
                                    {(fc.filingPdfPath || fc.artifactPath).split('/').pop()}
                                  </div>
                                </div>
                              </label>
                            );
                          })
                        )}
                      </div>
                    </section>

                    {/* Exhibits */}
                    <section className="space-y-2">
                      <div className="cfg-section__label">
                        2. Select Exhibits ({evidence.length})
                      </div>
                      <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] divide-y divide-[var(--wb-border)] max-h-52 overflow-y-auto">
                        {evidence.length === 0 ? (
                          <div className="p-3 text-[11px] text-[var(--wb-ink-subtle)]">
                            No exhibits uploaded to this matter yet.
                          </div>
                        ) : (
                          evidence.map((ev, idx) => {
                            const checked = isEvidenceInBundle(ev.id);
                            const fname = ev.filename || ev.relPath.split('/').pop() || ev.relPath;
                            return (
                              <label
                                key={ev.id}
                                className="flex items-start gap-2 p-2.5 cursor-pointer hover:bg-[var(--wb-panel-muted)]/50"
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleEvidenceInBundle(ev, idx)}
                                  className="mt-0.5 cursor-pointer accent-[var(--wb-accent)]"
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    {ev.exhibitLabel && (
                                      <span className="wb-pill font-semibold">{ev.exhibitLabel}</span>
                                    )}
                                    <span className="font-medium text-[var(--wb-ink)] truncate">
                                      {fname}
                                    </span>
                                  </div>
                                  <div className="text-[11px] text-[var(--wb-ink-subtle)] flex items-center gap-1.5 flex-wrap">
                                    <span>{formatBytes(ev.byteSize)}</span>
                                    {ev.ocrTextPath || ev.ocrPdfPath ? (
                                      <span className="wb-pill wb-pill--ok">OCR Searchable</span>
                                    ) : null}
                                  </div>
                                </div>
                              </label>
                            );
                          })
                        )}
                      </div>
                    </section>
                  </div>

                  {/* Ordered Tab Index */}
                  <section className="space-y-2">
                    <div className="cfg-section__label">
                      3. Table of Contents &amp; Tab Order ({bundleTabs.length} selected)
                    </div>
                    <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] divide-y divide-[var(--wb-border)]">
                      {bundleTabs.length === 0 ? (
                        <div className="p-3 text-[11px] text-[var(--wb-ink-subtle)] text-center">
                          Check filings or exhibits above to build your bookmarked Motion Record tabs.
                        </div>
                      ) : (
                        bundleTabs.map((t, idx) => (
                          <div key={t.key} className="p-2.5 flex flex-wrap items-center gap-2">
                            <span className="wb-pill font-mono font-semibold shrink-0">
                              Tab {idx + 1}
                            </span>
                            {t.kind === 'evidence' && (
                              <input
                                className="text-input !py-0.5 w-14 font-mono text-center uppercase text-xs"
                                maxLength={2}
                                value={t.exhibitLetter ?? ''}
                                onChange={(e) =>
                                  updateBundleTab(t.key, {
                                    exhibitLetter: e.target.value.toUpperCase(),
                                  })
                                }
                                aria-label={`Tab ${idx + 1} exhibit letter`}
                                title="Exhibit cover sheet letter"
                              />
                            )}
                            <input
                              className="text-input !py-0.5 flex-1 min-w-[180px] text-xs"
                              value={t.tabLabel}
                              onChange={(e) => updateBundleTab(t.key, { tabLabel: e.target.value })}
                              aria-label={`Tab ${idx + 1} label`}
                            />
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                className="cfg-icon-btn !w-6 !h-6"
                                disabled={idx === 0}
                                onClick={() => moveBundleTab(idx, -1)}
                                aria-label={`Move Tab ${idx + 1} up`}
                              >
                                <ArrowUp size={12} />
                              </button>
                              <button
                                type="button"
                                className="cfg-icon-btn !w-6 !h-6"
                                disabled={idx === bundleTabs.length - 1}
                                onClick={() => moveBundleTab(idx, 1)}
                                aria-label={`Move Tab ${idx + 1} down`}
                              >
                                <ArrowDown size={12} />
                              </button>
                              <button
                                type="button"
                                className="cfg-icon-btn !w-6 !h-6"
                                onClick={() => removeBundleTab(t.key)}
                                aria-label={`Remove Tab ${idx + 1}`}
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </section>

                  {/* Schedules & Backsheet Toggles */}
                  <section className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 space-y-2">
                    <div className="cfg-section__label">4. Automated Appendices &amp; Court Formatting</div>
                    <label className="flex items-start gap-2 cursor-pointer text-[var(--wb-ink)]">
                      <input
                        type="checkbox"
                        checked={includeSchedules}
                        onChange={(e) => setIncludeSchedules(e.target.checked)}
                        className="mt-0.5 cursor-pointer accent-[var(--wb-accent)]"
                      />
                      <span>
                        <strong>Include Rule 4.06.1 Schedules A &amp; B</strong> — Appends verified
                        authorities (Schedule A with clickable CanLII URLs) and verified statutes /
                        rules (Schedule B). Unverified citations are automatically excluded.
                      </span>
                    </label>
                    <label className="flex items-start gap-2 cursor-pointer text-[var(--wb-ink)]">
                      <input
                        type="checkbox"
                        checked={includeBacksheet}
                        onChange={(e) => setIncludeBacksheet(e.target.checked)}
                        className="mt-0.5 cursor-pointer accent-[var(--wb-accent)]"
                      />
                      <span>
                        <strong>Include Court Backsheet (Form 4C)</strong> — Generates court-styled
                        closing backsheet, clickable TOC, PDF/A-2b archival bookmarks, and automatic
                        volume splitting when Case Center / JSO limits are exceeded.
                      </span>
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
                    disabled={busy || bundleTabs.length === 0}
                    data-testid="assemble-bundle-btn"
                  >
                    <BookOpen size={13} />
                    <span>{busy ? 'Bundling Motion Record…' : 'Assemble Motion Record Bundle'}</span>
                  </button>
                </div>
              </form>
            ) : null}

            {tab === 'forms' && (
              <form onSubmit={handleFillOfficialForm} className="flex-1 min-h-0 flex flex-col">
                <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="segmented" role="group" aria-label="Official form source">
                      <button
                        type="button"
                        aria-pressed={formSourceMode === 'builtin'}
                        className={formSourceMode === 'builtin' ? 'is-active' : ''}
                        onClick={() => {
                          setFormSourceMode('builtin');
                          setOfficialFormValues({});
                          setError(null);
                        }}
                      >
                        Built-in Court Forms ({officialForms.length})
                      </button>
                      <button
                        type="button"
                        aria-pressed={formSourceMode === 'uploaded'}
                        className={formSourceMode === 'uploaded' ? 'is-active' : ''}
                        onClick={() => {
                          setFormSourceMode('uploaded');
                          setOfficialFormValues({});
                          setInspectedTemplate(null);
                          setSelectedUploadEvidenceId('');
                          setError(null);
                        }}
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
                          onChange={(e) => {
                            setSelectedOfficialFormId(e.target.value);
                            setOfficialFormValues({});
                          }}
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
                        into the matter’s Evidence tab, then select it below to auto-detect its fields,
                        fill them deterministically, and flatten to archival PDF/A-2b.
                      </div>
                      <div className="cfg-field">
                        <label className="cfg-field__label" htmlFor="uploaded-form-select">
                          Choose Uploaded Government Form Template
                        </label>
                        <select
                          id="uploaded-form-select"
                          className="text-input"
                          value={selectedUploadEvidenceId}
                          onChange={(e) => void handleInspectUploadedForm(e.target.value)}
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
                              No interactive AcroForm fields or <code>{'{{placeholder}}'}</code> tags detected in
                              this file. You can still flatten it to PDF/A-2b or use a Built-in Court Form above.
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
                    disabled={
                      busy ||
                      (formSourceMode === 'builtin' ? !activeOfficialForm : !selectedUploadEvidenceId)
                    }
                    data-testid="fill-official-form-btn"
                  >
                    <FileCheck2 size={13} />
                    <span>{busy ? 'Filling & Flattening to PDF/A…' : 'Fill & Flatten to PDF/A-2b'}</span>
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {/* Footer when viewing post-assembly result */}
        {assembledCard && (
          <div className="modal__footer">
            <div className="text-[11px] text-[var(--wb-ink-subtle)] mr-auto inline-flex items-center gap-1.5">
              {resultUnlocked ? (
                <>
                  <CheckCircle2 size={13} className="text-[var(--wb-ok-ink)]" />
                  <span>Human attestation recorded — exports unlocked.</span>
                </>
              ) : (
                <>
                  <FileText size={13} />
                  <span>Inspect every PDF page on the left before checking attestation.</span>
                </>
              )}
            </div>
            {resultUnlocked && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={portalZipBusy}
                data-testid="download-portal-zip-btn"
                onClick={async () => {
                  setPortalZipBusy(true);
                  setError(null);
                  try {
                    const pkg = await legalApi.downloadPortalPackageZip(matter.id);
                    const url = URL.createObjectURL(pkg.blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = pkg.filename;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    setTimeout(() => URL.revokeObjectURL(url), 5_000);
                  } catch (err) {
                    setError((err as Error).message || 'Could not export Court Portal ZIP.');
                  } finally {
                    setPortalZipBusy(false);
                  }
                }}
              >
                <FolderArchive size={13} />
                <span>{portalZipBusy ? 'Building Portal ZIP…' : 'Download Court Portal ZIP'}</span>
              </button>
            )}
            <button type="button" className="btn btn--primary btn--sm" onClick={onClose}>
              Done
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}
