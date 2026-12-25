import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { Bot, LibraryFile } from '@shared/types';
import { configApi, type LibraryListing } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import { Glyph } from './glyphs';
import { formatBytes } from './ui';

const ArtifactDrawer = lazy(() => import('../ArtifactDrawer').then((m) => ({ default: m.ArtifactDrawer })));

/** Files & inline Artifact Preview (`Preview / Source / Diff`) from `$DATA_DIR/files/<botId>`. */
export function LibraryTab({ bot }: { bot: Bot }) {
  const awake = useStore((s) => s.computer?.status === 'running');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [path, setPath] = useState('');
  const [list, setList] = useState<LibraryListing | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busyFile, setBusyFile] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reqIdRef = useRef(0);

  const load = useCallback(async (wake = false, targetBotId = bot.id, targetPath = path) => {
    const reqId = ++reqIdRef.current;
    setLoading(true); setError(null);
    try {
      const res = await configApi.files(targetBotId, targetPath, wake);
      if (reqId !== reqIdRef.current) return;
      setList(res);
    } catch (e) {
      if (reqId === reqIdRef.current) setError((e as Error).message);
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [bot.id, path]);

  useEffect(() => {
    setPath('');
    setList(null);
    setPreviewPath(null);
    void load(false, bot.id, '');
  }, [bot.id]);
  useEffect(() => {
    if (path !== '') void load(false, bot.id, path);
  }, [path, bot.id, load]);
  useEffect(() => {
    if (awake) void load(false, bot.id, path);
  }, [awake]);

  const uploadFiles = async (files: FileList | File[]) => {
    const items = Array.from(files);
    if (!items.length) return;
    setUploading(true);
    setUploadStatus(null);
    setError(null);
    try {
      for (let i = 0; i < items.length; i++) {
        const file = items[i];
        const prefix = items.length > 1 ? `${i + 1}/${items.length} · ` : '';
        setUploadStatus(`${prefix}0%`);
        await configApi.uploadFileStream(bot.id, file, (p) => {
          setUploadStatus(`${prefix}${p.percent}%`);
        });
      }
      await load();
    } catch (e) {
      setError((e as Error).message || 'Upload failed.');
    } finally {
      setUploading(false);
      setUploadStatus(null);
    }
  };

  const download = async (f: LibraryFile) => {
    const rel = path ? `${path}/${f.name}` : f.name;
    setBusyFile(f.name); setError(null);
    try {
      const { url } = await configApi.downloadFile(bot.id, rel);
      const a = document.createElement('a');
      a.href = url; a.download = f.name; a.rel = 'noopener';
      document.body.appendChild(a); a.click(); a.remove();
    } catch (e) { setError(`Couldn’t download ${f.name}: ${(e as Error).message}`); }
    finally { setBusyFile(null); }
  };

  const openFile = (f: LibraryFile) => {
    const rel = path ? `${path}/${f.name}` : f.name;
    if (f.isDir) { setPath(rel); setPreviewPath(null); }
    else setPreviewPath(rel);
  };

  const crumbs = path ? path.split('/') : [];

  return (
    <div className="details__sections space-y-3">
      {previewPath && (
        <Suspense fallback={<div className="panel-card p-3 text-xs text-[var(--wb-ink-subtle)]">Loading preview…</div>}>
          <ArtifactDrawer botId={bot.id} filePath={previewPath} onClose={() => setPreviewPath(null)} />
        </Suspense>
      )}
      <section>
        <div className="section-label section-label--row">
          <span className="lib-crumbs">
            {crumbs.length ? (
              <>
                <button type="button" className="link-btn link-btn--small" onClick={() => setPath('')}>Files</button>
                {crumbs.map((c, i) => (
                  <span key={i} className="lib-crumbs__part">
                    <Icon name="chev_right" size={8} opacity={0.5} />
                    <button type="button" className="link-btn link-btn--small" onClick={() => setPath(crumbs.slice(0, i + 1).join('/'))}>{c}</button>
                  </span>
                ))}
              </>
            ) : 'Workspace Artifacts'}
          </span>
          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              aria-label="Upload file to workspace"
              onChange={(e) => {
                if (e.target.files) void uploadFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              className="link-btn link-btn--small inline-flex items-center gap-1"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
              title="Upload file to workspace (up to 500 MB)"
            >
              <Glyph name="upload" size={12} opacity={0.75} />
              <span>{uploading ? `Uploading ${uploadStatus ?? '…'}` : 'Upload file'}</span>
            </button>
            <button type="button" className="link-btn link-btn--small" onClick={() => load()} disabled={loading} aria-label="Refresh files" title="Refresh">
              <Icon name="refresh" size={12} opacity={0.7} style={loading ? { animation: 'cfg-spin 0.8s linear infinite' } : undefined} />
            </button>
          </div>
        </div>
        <div
          className={`panel-card lib-dropzone${dragging ? ' is-drag' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            if (!dragging) setDragging(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
            setDragging(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (e.dataTransfer.files?.length) void uploadFiles(e.dataTransfer.files);
          }}
        >
          {list?.status === 'asleep' ? (
            <div className="lib-empty">
              <div>{bot.name}’s computer is asleep. Wake it to see saved files.</div>
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => load(true)} disabled={loading}>{loading ? 'Waking…' : 'Wake and show files'}</button>
            </div>
          ) : !list && loading ? (
            <div className="panel-empty">Looking for files…</div>
          ) : list?.status === 'error' ? (
            <div className="panel-empty">Couldn’t read workspace. {list.error ? <span className="lib-err">{list.error}</span> : null}</div>
          ) : !list?.files.length ? (
            <div className="panel-empty panel-empty--center">{path ? 'This folder is empty.' : `Files that ${bot.name} saves or you upload (or drop here) appear here for instant Preview / Source / Diff inspection.`}</div>
          ) : (
            list.files.map((f) => (
              <div key={f.name} className={`lib-row${f.isDir ? ' is-dir' : ''}`}>
                <button type="button" className="lib-row__main" onClick={() => openFile(f)} title={f.isDir ? `Open ${f.name}` : `Preview ${f.name}`}>
                  <span className="lib-row__icon"><Glyph name={f.isDir ? 'folder' : 'doc'} size={16} opacity={0.6} /></span>
                  <span className="panel-row__text">
                    <span className="panel-row__title">{f.name}</span>
                    <span className="panel-row__meta">{f.isDir ? 'Folder' : formatBytes(f.size)} · {relativeShort(f.modifiedAt) === 'now' ? 'just now' : relativeShort(f.modifiedAt)}</span>
                  </span>
                </button>
                {f.isDir ? <Icon name="chev_right" size={12} opacity={0.5} /> : (
                  <button type="button" className="cfg-icon-btn" onClick={() => download(f)} disabled={busyFile === f.name} aria-label={`Download ${f.name}`} title="Download">
                    {busyFile === f.name ? <span className="cfg-spinner" /> : <Glyph name="download" size={14} />}
                  </button>
                )}
              </div>
            ))
          )}
        </div>
        {error && <div className="cfg-error cfg-error--small">{error}</div>}
      </section>
    </div>
  );
}
