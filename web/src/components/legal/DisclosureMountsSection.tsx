import { useCallback, useEffect, useState } from 'react';
import { FolderLock, FolderPlus, RefreshCw, ShieldAlert, Unlink } from 'lucide-react';
import {
  SOURCE_ORIGIN_META,
  legalApi,
  type MatterDisclosureMount,
  type SourceOrigin,
} from '../../lib/legalApi';
import { formatBytes } from '../config/ui';

export interface DisclosureMountsSectionProps {
  matterId: string;
  jurisdiction: string;
  onChanged?: () => void;
}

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
  const [showForm, setShowForm] = useState(false);
  const [hostPath, setHostPath] = useState('');
  const [label, setLabel] = useState('');
  const [sourceOrigin, setSourceOrigin] = useState<SourceOrigin>(defaultOrigin);
  const [pubBanNote, setPubBanNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [detachingId, setDetachingId] = useState<string | null>(null);

  const loadMounts = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await legalApi.listDisclosureMounts(matterId);
      setMounts(res.mounts ?? []);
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
    setSourceOrigin(jurisdiction === 'ca-criminal' ? 'crown_disclosure' : 'opposing_discovery_r30_1');
    void loadMounts();
  }, [matterId, jurisdiction, loadMounts]);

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

      {showForm && (
        <form onSubmit={handleAttach} className="panel-card p-3 space-y-2 text-xs">
          <div className="text-[11px] text-[var(--wb-ink-muted)] leading-snug">
            Link a multi-gigabyte local disclosure folder <strong>read-only</strong> to this matter.
            Bots can search and read files with prompt-injection screening and promote key documents
            into immutable SHA-256 exhibits—without copying the full folder.
          </div>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-[var(--wb-ink-muted)]">
              Local Folder Path (absolute)
            </span>
            <input
              type="text"
              required
              value={hostPath}
              onChange={(e) => setHostPath(e.target.value)}
              placeholder="/home/user/Downloads/disclosure-set-1"
              className="w-full rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] px-2.5 py-1.5 text-xs font-mono text-[var(--wb-ink)]"
              data-testid="disclosure-mount-path-input"
            />
          </label>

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
          No local disclosure folders linked. Click <strong>Link Folder</strong> to give bots
          read-only search &amp; inspection access to large disclosure sets (e.g. multi-GB Crown
          disclosure) without uploading everything into the vault.
        </div>
      )}

      {mounts.length > 0 && (
        <div className="space-y-1.5">
          {mounts.map((m) => {
            const originMeta = SOURCE_ORIGIN_META[m.sourceOrigin] ?? SOURCE_ORIGIN_META.crown_disclosure;
            const originPillClass = originMeta.restricted
              ? 'bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)]'
              : 'bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)]';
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
