import { useCallback, useEffect, useState } from 'react';
import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Database,
  FileText,
  Folder,
  FolderLock,
  FolderOpen,
  FolderPlus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Unlink,
  Upload,
} from 'lucide-react';
import { api } from '../../lib/api';
import {
  SOURCE_ORIGIN_META,
  legalApi,
  type DisclosureIndexStats,
  type MatterDisclosureMount,
  type SourceOrigin,
} from '../../lib/legalApi';
import { useStore } from '../../store';
import { formatBytes } from '../config/ui';

export interface DisclosureMountsSectionProps {
  matterId: string;
  jurisdiction: string;
  onChanged?: () => void;
}

type BrowseState = Awaited<ReturnType<typeof legalApi.browseLocalFolders>>;
type MountFilesState = Awaited<ReturnType<typeof legalApi.listDisclosureFiles>>;

export function DisclosureMountsSection({
  matterId,
  jurisdiction,
  onChanged,
}: DisclosureMountsSectionProps) {
  const defaultOrigin: SourceOrigin =
    jurisdiction === 'ca-criminal' ? 'crown_disclosure' : 'opposing_discovery_r30_1';

  const [mounts, setMounts] = useState<MatterDisclosureMount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [hostPath, setHostPath] = useState('');
  const [label, setLabel] = useState('');
  const [sourceOrigin, setSourceOrigin] = useState<SourceOrigin>(defaultOrigin);
  const [pubBanNote, setPubBanNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [detachingId, setDetachingId] = useState<string | null>(null);

  // Interactive safe local folder picker
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerBusy, setPickerBusy] = useState(false);
  const [pickerData, setPickerData] = useState<BrowseState | null>(null);

  // Per-mount expandable file browser
  const [expandedMountId, setExpandedMountId] = useState<string | null>(null);
  const [mountFiles, setMountFiles] = useState<MountFilesState | null>(null);
  const [mountFilesBusy, setMountFilesBusy] = useState(false);
  const [promotingRelPath, setPromotingRelPath] = useState<string | null>(null);
  const [autoFillingMountId, setAutoFillingMountId] = useState<string | null>(null);
  const [indexStatsByMount, setIndexStatsByMount] = useState<Record<string, DisclosureIndexStats | null>>({});
  const [indexingMountId, setIndexingMountId] = useState<string | null>(null);

  const loadMounts = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await legalApi.listDisclosureMounts(matterId);
      const list = res.mounts ?? [];
      setMounts(list);
      const statsEntries = await Promise.all(
        list.map(async (m) => {
          try {
            const st = await legalApi.getDisclosureIndexStats(matterId, m.id);
            return [m.id, st.stats] as const;
          } catch {
            return [m.id, null] as const;
          }
        }),
      );
      setIndexStatsByMount(Object.fromEntries(statsEntries));
    } catch (err) {
      setError((err as Error).message || 'Could not load linked disclosure folders.');
    } finally {
      setLoading(false);
    }
  }, [matterId]);

  useEffect(() => {
    setShowForm(false);
    setHostPath('');
    setLabel('');
    setPubBanNote('');
    setNotice(null);
    setPickerOpen(false);
    setExpandedMountId(null);
    setMountFiles(null);
    setSourceOrigin(jurisdiction === 'ca-criminal' ? 'crown_disclosure' : 'opposing_discovery_r30_1');
    void loadMounts();
  }, [matterId, jurisdiction, loadMounts]);

  const loadLocalFolderPicker = async (dir?: string) => {
    setPickerBusy(true);
    setError(null);
    try {
      const res = await legalApi.browseLocalFolders(dir);
      setPickerData(res);
      setPickerOpen(true);
    } catch (err) {
      setError((err as Error).message || 'Could not browse local folders.');
    } finally {
      setPickerBusy(false);
    }
  };

  const loadMountFiles = async (mountId: string, subPath = '') => {
    setMountFilesBusy(true);
    setError(null);
    try {
      const res = await legalApi.listDisclosureFiles(matterId, mountId, subPath, 150);
      setExpandedMountId(mountId);
      setMountFiles(res);
    } catch (err) {
      setError((err as Error).message || 'Could not list files inside disclosure folder.');
    } finally {
      setMountFilesBusy(false);
    }
  };

  const handlePromoteFile = async (mountId: string, relPath: string) => {
    if (promotingRelPath) return;
    setPromotingRelPath(relPath);
    setError(null);
    setNotice(null);
    try {
      await legalApi.promoteDisclosureFile(matterId, mountId, { relPath });
      setNotice(`Promoted "${relPath}" into immutable 0444 SHA-256 Matter Evidence.`);
      onChanged?.();
    } catch (err) {
      setError((err as Error).message || 'Could not promote file to evidence.');
    } finally {
      setPromotingRelPath(null);
    }
  };

  const handleIndexMount = async (mount: MatterDisclosureMount) => {
    if (indexingMountId) return;
    setIndexingMountId(mount.id);
    setError(null);
    setNotice(null);
    try {
      await legalApi.startDisclosureIndex(matterId, mount.id);
      setNotice(`Queued full-text PDF/DOCX/XLSX indexing for "${mount.label}" — live progress appears above.`);
    } catch (err) {
      setError((err as Error).message || 'Could not start disclosure indexing.');
    } finally {
      setIndexingMountId(null);
    }
  };

  const handleAutoFillWithAi = async (mount: MatterDisclosureMount) => {
    if (autoFillingMountId) return;
    setAutoFillingMountId(mount.id);
    setError(null);
    try {
      const store = useStore.getState();
      const target =
        store.bots.find((b) => b.id === store.selectedBotId) ??
        store.bots.find((b) => /legal director/i.test(b.name)) ??
        store.bots[0];
      if (!target) {
        setError('No active bot available to run folder auto-intake.');
        return;
      }
      if (store.selectedBotId !== target.id) store.selectBot(target.id);
      await api.send(
        target.id,
        `Inspect the read-only linked folder "${mount.label}" (${mount.hostPath}) using list_disclosure_files, search_disclosure, and read_disclosure_file. Extract court details, all parties, deadlines, and key pleadings, then call populate_matter_from_intake once so I can approve everything in one click.`,
        { matterId },
      );
      setNotice(`Sent folder auto-intake instruction for "${mount.label}" to ${target.name}.`);
    } catch (err) {
      setError((err as Error).message || 'Could not trigger AI folder auto-intake.');
    } finally {
      setAutoFillingMountId(null);
    }
  };

  const handleAttach = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hostPath.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await legalApi.attachDisclosureMount(matterId, {
        hostPath: hostPath.trim(),
        label: label.trim() || undefined,
        sourceOrigin,
        publicationBanNote: pubBanNote.trim() || undefined,
      });
      setHostPath('');
      setLabel('');
      setPubBanNote('');
      setShowForm(false);
      setPickerOpen(false);
      await loadMounts();
      onChanged?.();
    } catch (err) {
      setError((err as Error).message || 'Could not link local folder.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDetach = async (mount: MatterDisclosureMount) => {
    if (detachingId) return;
    setDetachingId(mount.id);
    setError(null);
    try {
      await legalApi.detachDisclosureMount(matterId, mount.id);
      if (expandedMountId === mount.id) {
        setExpandedMountId(null);
        setMountFiles(null);
      }
      await loadMounts();
      onChanged?.();
    } catch (err) {
      setError((err as Error).message || 'Could not unlink disclosure folder.');
    } finally {
      setDetachingId(null);
    }
  };

  return (
    <section className="space-y-2" data-testid="disclosure-mounts-section">
      <div className="section-label section-label--row">
        <span className="inline-flex items-center gap-1.5">
          <FolderLock size={12} />
          <span>Linked Local Disclosure Folders (Read-Only)</span>
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="link-btn link-btn--small inline-flex items-center gap-1"
            onClick={() => setShowForm((v) => !v)}
            data-testid="disclosure-mount-toggle-btn"
            title="Link a large local disclosure directory read-only without duplicating files"
          >
            <FolderPlus size={12} />
            <span>{showForm ? 'Close' : 'Link Folder'}</span>
          </button>
          <button
            type="button"
            className="link-btn link-btn--small"
            onClick={() => void loadMounts()}
            aria-label="Refresh linked disclosure folders"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-danger-bg)] text-[var(--wb-danger-ink)] px-2.5 py-1.5 text-[11px]">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] px-2.5 py-1.5 text-[11px]">
          {notice}
        </div>
      )}

      {showForm && (
        <form onSubmit={handleAttach} className="panel-card p-3 space-y-2 text-xs">
          <div className="text-[11px] text-[var(--wb-ink-muted)] leading-snug">
            Link a multi-gigabyte local disclosure folder <strong>read-only</strong> to this matter.
            Bots can search and read files with prompt-injection screening and promote key documents
            into immutable SHA-256 exhibits—without copying the full folder.
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[var(--wb-ink-muted)]">
                Local Folder Path (absolute)
              </span>
              <button
                type="button"
                className="link-btn link-btn--small inline-flex items-center gap-1 text-[11px]"
                disabled={pickerBusy}
                onClick={() =>
                  pickerOpen ? setPickerOpen(false) : void loadLocalFolderPicker(hostPath.trim() || undefined)
                }
                data-testid="browse-local-folders-btn"
              >
                <FolderOpen size={11} />
                <span>{pickerBusy ? 'Loading…' : pickerOpen ? 'Hide Browser' : 'Browse Folders'}</span>
              </button>
            </div>
            <input
              type="text"
              required
              value={hostPath}
              onChange={(e) => setHostPath(e.target.value)}
              placeholder="/home/user/Downloads/disclosure-set-1"
              className="w-full rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] px-2.5 py-1.5 text-xs font-mono text-[var(--wb-ink)]"
              data-testid="disclosure-mount-path-input"
            />
          </div>

          {pickerOpen && pickerData && (
            <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2 space-y-1.5 text-[11px]">
              <div className="flex flex-wrap items-center gap-1">
                {pickerData.quickRoots.map((qr) => (
                  <button
                    key={qr.path}
                    type="button"
                    className="wb-pill cursor-pointer hover:border-[var(--wb-ink)]"
                    onClick={() => void loadLocalFolderPicker(qr.path)}
                  >
                    {qr.label}
                  </button>
                ))}
                {pickerData.parentDir && (
                  <button
                    type="button"
                    className="wb-pill cursor-pointer hover:border-[var(--wb-ink)]"
                    onClick={() => void loadLocalFolderPicker(pickerData.parentDir!)}
                  >
                    <ArrowUp size={10} />
                    <span>Up</span>
                  </button>
                )}
              </div>
              <div className="flex items-center justify-between gap-2 font-mono text-[10.5px] text-[var(--wb-ink-subtle)]">
                <span className="truncate">{pickerData.currentDir}</span>
                {pickerData.canMountCurrent && (
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm text-[10.5px] shrink-0"
                    onClick={() => {
                      setHostPath(pickerData.currentDir);
                      setPickerOpen(false);
                    }}
                  >
                    Select This Folder
                  </button>
                )}
              </div>
              <div className="max-h-36 overflow-y-auto divide-y divide-[var(--wb-border)] rounded border border-[var(--wb-border)] bg-[var(--wb-panel)]">
                {pickerData.folders.length === 0 ? (
                  <div className="px-2 py-1.5 text-[var(--wb-ink-subtle)]">No subfolders here.</div>
                ) : (
                  pickerData.folders.map((f) => (
                    <div key={f.path} className="px-2 py-1 flex items-center justify-between gap-2">
                      <button
                        type="button"
                        className="inline-flex items-center gap-1.5 text-left text-[var(--wb-ink)] hover:underline truncate cursor-pointer min-w-0"
                        onClick={() => void loadLocalFolderPicker(f.path)}
                      >
                        <Folder size={11} className="shrink-0 text-[var(--wb-ink-muted)]" />
                        <span className="truncate">{f.name}</span>
                      </button>
                      {f.canMount && (
                        <button
                          type="button"
                          className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] shrink-0"
                          onClick={() => {
                            setHostPath(f.path);
                            if (!label.trim()) setLabel(f.name);
                            setPickerOpen(false);
                          }}
                        >
                          Use
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[var(--wb-ink-muted)]">
                Label (optional)
              </span>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. OSC Disclosure Set 1"
                className="w-full rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] px-2.5 py-1.5 text-xs text-[var(--wb-ink)]"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[var(--wb-ink-muted)]">
                Source Origin
              </span>
              <select
                value={sourceOrigin}
                onChange={(e) => setSourceOrigin(e.target.value as SourceOrigin)}
                className="w-full rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] px-2 py-1.5 text-xs text-[var(--wb-ink)]"
              >
                {(Object.keys(SOURCE_ORIGIN_META) as SourceOrigin[]).map((key) => (
                  <option key={key} value={key}>
                    {SOURCE_ORIGIN_META[key].label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-[var(--wb-ink-muted)]">
              Publication Ban / Sealing Note (optional)
            </span>
            <input
              type="text"
              value={pubBanNote}
              onChange={(e) => setPubBanNote(e.target.value)}
              placeholder="e.g. s. 517 bail ban / s. 486.4 complainant identity ban"
              className="w-full rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] px-2.5 py-1.5 text-xs text-[var(--wb-ink)]"
            />
          </label>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              className="btn btn--secondary btn--sm text-xs"
              onClick={() => setShowForm(false)}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || !hostPath.trim()}
              className="btn btn--primary btn--sm text-xs"
              data-testid="disclosure-mount-submit-btn"
            >
              {submitting ? 'Scanning & Linking…' : 'Link Read-Only Folder'}
            </button>
          </div>
        </form>
      )}

      {!loading && mounts.length === 0 && !showForm && (
        <div className="rounded-lg border border-dashed border-[var(--wb-border)] px-3 py-2 text-[11px] text-[var(--wb-ink-subtle)]">
          No local disclosure folders linked. Click <strong>Link Folder</strong> to browse and give
          bots read-only access to large case or Crown disclosure sets without duplicating files.
        </div>
      )}

      {mounts.length > 0 && (
        <div className="space-y-1.5">
          {mounts.map((m) => {
            const originMeta = SOURCE_ORIGIN_META[m.sourceOrigin] ?? SOURCE_ORIGIN_META.crown_disclosure;
            const originPillClass = originMeta.restricted
              ? 'bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)]'
              : 'bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)]';
            const isExpanded = expandedMountId === m.id;
            return (
              <div
                key={m.id}
                className="panel-card p-2.5 space-y-1.5 text-xs"
                data-testid={`disclosure-mount-card-${m.id}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-[var(--wb-ink)] truncate">{m.label}</span>
                      <span className="rounded-full px-1.5 py-0.5 text-[10px] font-medium bg-[var(--wb-panel-muted)] text-[var(--wb-ink-muted)] border border-[var(--wb-border)]">
                        Read-Only
                      </span>
                      <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${originPillClass}`}>
                        {originMeta.shortLabel}
                      </span>
                      {!m.available && (
                        <span className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-medium bg-[var(--wb-danger-bg)] text-[var(--wb-danger-ink)]">
                          <ShieldAlert size={10} />
                          Offline
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[var(--wb-ink-subtle)]">
                      {m.fileCount.toLocaleString()} files · {formatBytes(m.totalBytes)}
                      {(() => {
                        const st = indexStatsByMount[m.id];
                        if (!st || st.indexedFiles === 0) return null;
                        return ` · FTS5 indexed: ${st.indexedFiles} file${st.indexedFiles === 1 ? '' : 's'} (${st.indexedPages} pp)`;
                      })()}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="link-btn link-btn--small inline-flex items-center gap-1 shrink-0 text-[var(--wb-ink-muted)]"
                    disabled={detachingId === m.id}
                    onClick={() => void handleDetach(m)}
                    title="Unlink this folder from the matter (does not touch files on disk)"
                  >
                    <Unlink size={11} />
                    <span>{detachingId === m.id ? 'Unlinking…' : 'Unlink'}</span>
                  </button>
                </div>

                <div className="rounded bg-[var(--wb-panel-muted)] border border-[var(--wb-border)] px-2 py-1 font-mono text-[10.5px] text-[var(--wb-ink-muted)] truncate">
                  {m.hostPath}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
                    disabled={!m.available || mountFilesBusy}
                    onClick={() =>
                      isExpanded ? setExpandedMountId(null) : void loadMountFiles(m.id, '')
                    }
                  >
                    {isExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                    <span>{isExpanded ? 'Hide Files' : 'Browse Files'}</span>
                  </button>
                  <button
                    type="button"
                    className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
                    disabled={!m.available || indexingMountId === m.id}
                    onClick={() => void handleIndexMount(m)}
                    data-testid={`disclosure-mount-index-btn-${m.id}`}
                    title="Build per-matter SQLite FTS5 full-text index across PDFs, DOCX, XLSX & text files for instant search"
                  >
                    <Database size={10} />
                    <span>{indexingMountId === m.id ? 'Queueing…' : 'Index PDFs/DOCX'}</span>
                  </button>
                  <button
                    type="button"
                    className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
                    disabled={!m.available || autoFillingMountId === m.id}
                    onClick={() => void handleAutoFillWithAi(m)}
                    title="Ask AI to inspect this folder and auto-populate court details, parties, deadlines & conflicts"
                  >
                    <Sparkles size={10} />
                    <span>
                      {autoFillingMountId === m.id ? 'Starting…' : 'Auto-Fill Matter with AI'}
                    </span>
                  </button>
                </div>

                {isExpanded && mountFiles && (
                  <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2 space-y-1.5 text-[11px]">
                    <div className="flex items-center justify-between gap-2 font-mono text-[10.5px] text-[var(--wb-ink-subtle)]">
                      <span className="truncate">/{mountFiles.subPath || ''}</span>
                      {mountFiles.subPath && (
                        <button
                          type="button"
                          className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] shrink-0"
                          onClick={() => {
                            const parts = mountFiles.subPath.split('/').filter(Boolean);
                            parts.pop();
                            void loadMountFiles(m.id, parts.join('/'));
                          }}
                        >
                          <ArrowUp size={10} />
                          <span>Up</span>
                        </button>
                      )}
                    </div>
                    <div className="max-h-48 overflow-y-auto divide-y divide-[var(--wb-border)] rounded border border-[var(--wb-border)] bg-[var(--wb-panel)]">
                      {mountFiles.entries.length === 0 ? (
                        <div className="px-2 py-1.5 text-[var(--wb-ink-subtle)]">Folder is empty.</div>
                      ) : (
                        mountFiles.entries.map((ent) => (
                          <div key={ent.relPath} className="px-2 py-1 flex items-center justify-between gap-2">
                            {ent.kind === 'dir' ? (
                              <button
                                type="button"
                                className="inline-flex items-center gap-1.5 text-left text-[var(--wb-ink)] hover:underline truncate cursor-pointer min-w-0"
                                onClick={() => void loadMountFiles(m.id, ent.relPath)}
                              >
                                <Folder size={11} className="shrink-0 text-[var(--wb-ink-muted)]" />
                                <span className="truncate">{ent.name}/</span>
                              </button>
                            ) : (
                              <>
                                <span className="inline-flex items-center gap-1.5 truncate min-w-0 text-[var(--wb-ink)]">
                                  <FileText size={11} className="shrink-0 text-[var(--wb-ink-subtle)]" />
                                  <span className="truncate" title={ent.relPath}>{ent.name}</span>
                                  <span className="text-[10px] text-[var(--wb-ink-subtle)] shrink-0">
                                    ({formatBytes(ent.sizeBytes ?? 0)})
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)] shrink-0"
                                  disabled={promotingRelPath === ent.relPath}
                                  onClick={() => void handlePromoteFile(m.id, ent.relPath)}
                                  title="Copy into immutable 0444 SHA-256 Matter Evidence"
                                >
                                  <Upload size={10} />
                                  <span>{promotingRelPath === ent.relPath ? 'Copying…' : 'Promote'}</span>
                                </button>
                              </>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}

                {m.publicationBan?.note && (
                  <div className="rounded-md bg-[var(--wb-danger-bg)] text-[var(--wb-danger-ink)] px-2 py-1 text-[11px]">
                    <strong>Publication Ban:</strong> {m.publicationBan.note}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
