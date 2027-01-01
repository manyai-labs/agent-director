import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Bot } from '@shared/types';
import { api } from '../lib/api';
import { configApi } from '../lib/configApi';
import { legalApi } from '../lib/legalApi';
import { displayName, useStore } from '../store';
import { useActiveMatter, useLegalStore } from '../legalStore';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { endCall, isCallActive, startCall, useVoice } from '../voice/call';
import { useDictation } from '../voice/dictation';

const MAX_H = 200;
const drafts = new Map<string, string>();

export function Composer({ bot, running }: { bot: Bot; running: boolean }) {
  const [text, setText] = useState(() => drafts.get(bot.id) ?? '');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [multiline, setMultiline] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const activeBotIdRef = useRef(bot.id);
  activeBotIdRef.current = bot.id;
  const setModal = useStore((s) => s.setModal);
  const activeMatter = useActiveMatter();

  // Per-bot drafts. Avoid popping virtual keyboards on mobile when switching bots.
  useEffect(() => {
    setText(drafts.get(bot.id) ?? '');
    setError(null);
    if (!window.matchMedia?.('(max-width: 720px)').matches) {
      ref.current?.focus();
    }
  }, [bot.id]);
  useEffect(() => { drafts.set(bot.id, text); }, [bot.id, text]);

  // Auto-grow.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = '0px';
    const nextH = Math.min(el.scrollHeight, MAX_H);
    el.style.height = `${nextH}px`;
    el.style.overflowY = el.scrollHeight > MAX_H ? 'auto' : 'hidden';
    setMultiline(text.includes('\n') || el.scrollHeight > 30);
  }, [text]);

  // ⌘I focuses the prompt.
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') { e.preventDefault(); ref.current?.focus(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    const targetBotId = bot.id;
    setSending(true); setError(null);
    try {
      const activeMatterId = useLegalStore.getState().activeMatterId;
      const sendOpts = activeMatterId ? { matterId: activeMatterId } : undefined;
      if (running && bot.kind !== 'room') {
        await api.steer(targetBotId, t, sendOpts);
      } else {
        await api.send(targetBotId, t, sendOpts);
      }
      drafts.delete(targetBotId);
      if (activeBotIdRef.current === targetBotId) {
        setText('');
      }
    } catch (e) {
      if (activeBotIdRef.current === targetBotId) {
        setError((e as Error).message || 'Message failed to send');
      }
    } finally {
      setSending(false);
      if (activeBotIdRef.current === targetBotId) ref.current?.focus();
    }
  };

  const handleUpload = async (file: File | undefined) => {
    if (!file) return;
    const targetBotId = bot.id;
    const matter = useLegalStore.getState().activeMatterId
      ? useLegalStore.getState().matters.find((m) => m.id === useLegalStore.getState().activeMatterId) ?? null
      : null;
    setUploading(true);
    setUploadPct(0);
    setError(null);
    try {
      let note: string;
      if (matter) {
        const res = await legalApi.uploadEvidence(
          matter.id,
          {
            file,
            sourceOrigin: matter.jurisdiction === 'ca-criminal' ? 'crown_disclosure' : 'client_provided',
          },
          (p) => {
            if (activeBotIdRef.current === targetBotId) setUploadPct(p.percent);
          },
        );
        const evName = res.evidence?.filename || file.name;
        note = `[Uploaded immutable matter exhibit: ${evName} (SHA-256 ${String(res.evidence?.sha256 ?? '').slice(0, 10)})] `;
      } else {
        const r = await configApi.uploadFileStream(targetBotId, file, (p) => {
          if (activeBotIdRef.current === targetBotId) setUploadPct(p.percent);
        });
        note = `[Attached workspace file: ${r.name}] `;
      }
      if (activeBotIdRef.current === targetBotId) {
        setText((cur) => `${cur ? `${cur}\n` : ''}${note}`);
        ref.current?.focus();
      } else {
        const prev = drafts.get(targetBotId) ?? '';
        drafts.set(targetBotId, `${prev ? `${prev}\n` : ''}${note}`);
      }
    } catch (e) {
      if (activeBotIdRef.current === targetBotId) {
        setError((e as Error).message || 'Upload failed');
      }
    } finally {
      setUploading(false);
      setUploadPct(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const stop = () => api.interrupt(bot.id).catch((e) => setError(e.message));
  const fresh = () => api.fresh(bot.id).catch((e) => setError(e.message));

  // Dictation: insert the transcript at the cursor.
  const insertText = (t: string) => {
    const el = ref.current;
    setText((cur) => {
      const start = el && document.activeElement === el ? el.selectionStart : cur.length;
      const end = el && document.activeElement === el ? el.selectionEnd : cur.length;
      const before = cur.slice(0, start);
      const after = cur.slice(end);
      const pre = before && !/\s$/.test(before) ? ' ' : '';
      const post = after && !/^\s/.test(after) ? ' ' : '';
      requestAnimationFrame(() => { if (el) { const pos = before.length + pre.length + t.length; el.focus(); el.setSelectionRange(pos, pos); } });
      return before + pre + t + post + after;
    });
  };
  const dictation = useDictation(insertText, setError, bot.voiceLanguage);
  const inCall = useVoice((s) => isCallActive(s) && s.botId === bot.id);

  const hasText = text.trim().length > 0;

  return (
    <div className="composer-area">
      {running && bot.kind !== 'room' && (
        <div className="flex items-center justify-between px-3 py-1 mb-1 text-[11px] rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel-muted)] text-[var(--wb-ink-muted)]">
          <span>Bot is running — typing and pressing Enter queues a <strong>Live Steer</strong> note into the active run.</span>
          <button type="button" className="link-btn link-btn--small" onClick={stop}>Stop run</button>
        </div>
      )}
      {uploading && (
        <div className="flex items-center justify-between px-3 py-1 mb-1 text-[11px] rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel-muted)] text-[var(--wb-ink-muted)]">
          <span>Uploading file to workspace{uploadPct !== null ? ` (${uploadPct}%)` : ''}…</span>
        </div>
      )}
      {error && <div className="composer__error">{error} <button type="button" className="link-btn" onClick={() => setError(null)}>Dismiss</button></div>}
      <input ref={fileRef} type="file" hidden onChange={(e) => void handleUpload(e.target.files?.[0])} />
      <div className={`composer${multiline ? ' is-multiline' : ''}`}>
        <div className="composer__left">
          <span className="composer__plus-anchor">
            <button type="button" className="composer__btn" onClick={() => setMenu(!menu)} aria-label="More actions" aria-expanded={menu}>
              <Icon name="composer_plus" opacity={0.56} />
            </button>
            {menu && (
              <Menu
                placement="above"
                onClose={() => setMenu(false)}
                items={[
                  ...(bot.kind !== 'room'
                    ? [{
                        label: uploading
                          ? `Uploading${uploadPct !== null ? ` (${uploadPct}%)` : ''}…`
                          : activeMatter
                            ? 'Upload exhibit to active matter (≤500 MB)'
                            : 'Upload file to workspace (≤500 MB)',
                        onSelect: () => fileRef.current?.click(),
                      }]
                    : []),
                  { label: 'New conversation', onSelect: fresh },
                  ...(activeMatter?.privacyTier === 'strict_local' ? [] : [{ label: 'Connect apps', onSelect: () => setModal('apps') }]),
                ]}
              />
            )}
          </span>
          <textarea
            ref={ref}
            className="composer__input"
            rows={1}
            value={text}
            placeholder={running && bot.kind !== 'room' ? `Live steer ${displayName(bot)}…` : `Message ${displayName(bot)}`}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
            }}
            aria-label={`Message ${bot.name}`}
          />
        </div>
        <div className="composer__right">
          <button
            type="button"
            className={`composer__btn${dictation.state === 'recording' ? ' is-recording' : dictation.state === 'transcribing' ? ' is-transcribing' : ''}`}
            aria-label={dictation.state === 'recording' ? 'Stop dictation' : 'Dictate'}
            aria-pressed={dictation.state === 'recording'}
            title={dictation.state === 'recording' ? 'Release or click to stop · Esc cancels' : dictation.state === 'transcribing' ? 'Transcribing…' : 'Hold to dictate, or click to start'}
            disabled={dictation.state === 'transcribing'}
            onPointerDown={dictation.onPointerDown}
            onPointerUp={dictation.onPointerUp}
            onPointerCancel={dictation.cancel}
            onKeyDown={dictation.onKeyDown}
            onContextMenu={(e) => e.preventDefault()}
          >
            <Icon name="mic" opacity={0.56} />
          </button>
          {bot.kind !== 'room' && inCall && !hasText ? (
            <button type="button" className="composer__cta is-in-call" onClick={endCall} aria-label="End voice call" title="End voice call">
              <Icon name="voice_a" size={16} />
            </button>
          ) : running && !hasText ? (
            <button type="button" className="composer__cta" onClick={stop} aria-label="Stop" title="Stop">
              <Icon name="stop" size={14} />
            </button>
          ) : bot.kind === 'room' ? (
            <button
              type="button"
              className="composer__cta"
              onClick={send}
              disabled={!hasText || sending}
              aria-label="Send"
              title="Send (Enter)"
            >
              <Icon name="arrow_up" size={16} />
            </button>
          ) : (
            <button
              type="button"
              className="composer__cta"
              onClick={hasText ? send : () => startCall(bot.id)}
              disabled={hasText && sending}
              aria-label={hasText ? 'Send' : `Start voice chat with ${bot.name}`}
              title={hasText ? 'Send (Enter)' : 'Start voice chat'}
            >
              <Icon name={hasText ? 'arrow_up' : 'voice_a'} size={16} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
