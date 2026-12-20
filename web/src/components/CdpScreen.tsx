import { useEffect, useRef, useState } from 'react';
import type { Bot } from '@shared/types';
import { configApi } from '../lib/configApi';
import { useStore } from '../store';

interface Props {
  bot: Bot;
  initialMode?: 'watch' | 'control';
  paused?: boolean;
  onModeChange?: (mode: 'watch' | 'control') => void;
}

/**
 * Tier 2 Lightweight Chromium CDP Live Screencast & Co-Driving Surface (`GET /api/bots/:id/cdp`).
 * Adapted from OpenMausBot/`t3code` MIT `StreamSurface` & CopilotKit/OpenBot MIT `LiveScreen` patterns:
 * - Zero Xvfb/VNC overhead (~300 MB browser container)
 * - Supports Take Control / Hand Back, mouse/wheel/keyboard with Cmd->Ctrl & clipboard paste forwarding
 * - One-click escalation to Tier 3 Full X11 Desktop if native desktop apps are needed.
 */
export function CdpScreen({ bot, initialMode = 'watch', paused = false, onModeChange }: Props) {
  const [mode, setMode] = useState<'watch' | 'control'>(initialMode);
  const [status, setStatus] = useState<'connecting' | 'live' | 'offline' | 'error'>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [recId, setRecId] = useState<string | null>(null);
  const [recCount, setRecCount] = useState(0);
  const [narration, setNarration] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [compiledSkill, setCompiledSkill] = useState<{ skillName: string; markdown: string } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const dimsRef = useRef({ width: 1280, height: 800 });
  const stopAckResolverRef = useRef<(() => void) | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null);
  const frameSeqRef = useRef(0);
  const hadErrorRef = useRef(false);

  useEffect(() => { onModeChange?.(mode); }, [mode, onModeChange]);

  useEffect(() => {
    if (paused) {
      setStatus('offline');
      return;
    }
    setStatus('connecting');
    setError(null);
    hadErrorRef.current = false;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/bots/${bot.id}/cdp?mode=${mode}`);
    wsRef.current = ws;

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === 'ready') {
          setStatus('live');
          if (msg.url) setUrlInput(msg.url);
        } else if (msg.type === 'url' && typeof msg.url === 'string') {
          setUrlInput(msg.url);
        } else if ((msg.type === 'recording_status' || msg.type === 'recording_event') && typeof msg.recordingId === 'string') {
          setRecId(msg.recordingId);
          if (typeof msg.eventCount === 'number') setRecCount(msg.eventCount);
        } else if (msg.type === 'recording_stopped') {
          setRecId(null);
          setRecCount(0);
          const ack = stopAckResolverRef.current;
          stopAckResolverRef.current = null;
          ack?.();
        } else if (msg.type === 'frame' && msg.data && canvasRef.current) {
          setStatus('live');
          const seq = ++frameSeqRef.current;
          const img = new Image();
          img.onload = () => {
            if (seq < frameSeqRef.current) return;
            const canvas = canvasRef.current;
            if (!canvas) return;
            const w = msg.metadata?.deviceWidth || img.naturalWidth || 1280;
            const h = msg.metadata?.deviceHeight || img.naturalHeight || 800;
            dimsRef.current = { width: w, height: h };
            if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
              canvas.width = img.naturalWidth;
              canvas.height = img.naturalHeight;
            }
            const ctx = canvas.getContext('2d');
            ctx?.drawImage(img, 0, 0);
          };
          img.src = `data:image/jpeg;base64,${msg.data}`;
        }
      } catch { /* ignore */ }
    };

    ws.onerror = () => {
      hadErrorRef.current = true;
      setStatus('error');
      setError('Could not connect to browser sandbox.');
    };
    ws.onclose = (e) => {
      if (wsRef.current !== ws) return;
      if (e.code === 1000) setStatus('offline');
      else {
        setStatus(hadErrorRef.current ? 'error' : 'offline');
        if (e.reason) setError(e.reason);
      }
    };

    return () => {
      if (moveRafRef.current !== null) {
        cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      pendingMoveRef.current = null;
      const ack = stopAckResolverRef.current;
      stopAckResolverRef.current = null;
      ack?.();
      ws.close();
      if (wsRef.current === ws) wsRef.current = null;
    };
  }, [bot.id, mode, paused, attempt]);

  const sendCmd = (payload: Record<string, unknown>) => {
    if (mode !== 'control' || wsRef.current?.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(JSON.stringify(payload));
  };

  const toggleRecording = async () => {
    if (recId) {
      const stoppingRecId = recId;
      setBusy(true);
      try {
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          await new Promise<void>((resolve) => {
            const timer = window.setTimeout(() => {
              if (stopAckResolverRef.current === done) stopAckResolverRef.current = null;
              resolve();
            }, 1200);
            const done = () => {
              window.clearTimeout(timer);
              resolve();
            };
            stopAckResolverRef.current = done;
            wsRef.current?.send(JSON.stringify({ type: 'record_stop', narration: narration.trim() || undefined }));
          });
        }
        const compiled = await configApi.compileRecording(stoppingRecId, { narration: narration.trim() || undefined, saveToBot: true, exportToSpool: true });
        setCompiledSkill({ skillName: compiled.skillName, markdown: compiled.markdown });
        setRecId(null);
        setRecCount(0);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
      return;
    }
    setCompiledSkill(null);
    setBusy(true);
    try {
      const { recording } = await configApi.startRecording(bot.id, { title: urlInput ? `Workflow on ${urlInput}` : `${bot.name} Demo` });
      setRecId(recording.id);
      setRecCount(0);
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'record_bind', recordingId: recording.id }));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const toCoords = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const { width, height } = dimsRef.current;
    return {
      x: Math.round(((e.clientX - rect.left) / Math.max(1, rect.width)) * width),
      y: Math.round(((e.clientY - rect.top) / Math.max(1, rect.height)) * height),
    };
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (mode !== 'control') return;
    // Paste forwarding: Cmd+V / Ctrl+V reads clipboard and dispatches CDP Input.insertText
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v') {
      e.preventDefault();
      navigator.clipboard?.readText().then((txt) => { if (txt) sendCmd({ type: 'paste', text: txt }); }).catch(() => {});
      return;
    }
    e.preventDefault();
    // Map macOS Meta (Cmd) to Linux Ctrl modifier bit (2)
    const modifiers = (e.altKey ? 1 : 0) | ((e.ctrlKey || e.metaKey) ? 2 : 0) | (e.shiftKey ? 8 : 0);
    sendCmd({
      type: 'key',
      action: 'keyDown',
      key: e.key,
      code: e.code,
      text: e.key.length === 1 ? e.key : undefined,
      modifiers,
    });
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (mode !== 'control') return;
    e.preventDefault();
    sendCmd({ type: 'key', action: 'keyUp', key: e.key, code: e.code });
  };

  const startOrEscalate = async (tier: 'browser' | 'desktop') => {
    setBusy(true);
    setError(null);
    try {
      await configApi.startSandbox(bot.id, tier);
      await useStore.getState().loadComputer();
      await useStore.getState().loadBots();
      if (tier === 'browser') setAttempt((a) => a + 1);
    } catch (e) {
      setError((e as Error).message || 'Could not start sandbox');
    } finally {
      setBusy(false);
    }
  };

  const handBack = () => {
    setMode('watch');
    configApi.handback(bot.id).catch(() => {});
  };

  return (
    <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-[var(--wb-border)] bg-[var(--wb-panel-muted)] text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`wb-pill ${status === 'live' ? 'wb-pill--ok' : 'wb-pill--warn'}`}>
            {status === 'live' ? (mode === 'control' ? 'Tier 2 · Driving (CDP)' : 'Tier 2 · Live (CDP)') : `Tier 2 · Chromium CDP (${status})`}
          </span>
          {mode === 'control' && (
            <form
              className="flex items-center gap-1"
              onSubmit={(e) => { e.preventDefault(); if (urlInput.trim()) sendCmd({ type: 'navigate', url: urlInput.trim() }); }}
            >
              <input
                type="url"
                className="w-48 rounded border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2 py-0.5 text-[11px]"
                placeholder="https://…"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
              />
            </form>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {status === 'live' && mode === 'watch' && (
            <button type="button" className="wb-pill cursor-pointer" onClick={() => setMode('control')}>Take control</button>
          )}
          {mode === 'control' && (
            <>
              <button
                type="button"
                className={`wb-pill cursor-pointer ${recId ? 'wb-pill--danger' : ''}`}
                disabled={busy}
                onClick={toggleRecording}
                title="Record your clicks & typing into a reusable SKILL.md"
              >
                {recId ? `Compile Skill (${recCount})` : 'Record Demo'}
              </button>
              <button type="button" className="wb-pill wb-pill--warn cursor-pointer" onClick={handBack}>Hand back</button>
            </>
          )}
          <button type="button" className="wb-pill cursor-pointer" disabled={busy} onClick={() => startOrEscalate('desktop')} title="Escalate to Tier 3 Full X11 Desktop">
            Tier 3 X11
          </button>
        </div>
      </div>

      <div className="relative bg-zinc-950 aspect-[16/10] flex items-center justify-center">
        <canvas
          ref={canvasRef}
          tabIndex={0}
          aria-label={`${bot.name} browser screen (${mode === 'control' ? 'interactive control' : 'watch only'})`}
          className={`w-full h-full object-contain focus-visible:outline-2 focus-visible:outline-[var(--color-border-focus)] ${mode === 'control' ? 'cursor-crosshair' : 'cursor-default'}`}
          onMouseDown={(e) => {
            if (mode !== 'control') return;
            e.currentTarget.focus();
            const pt = toCoords(e);
            sendCmd({ type: 'mouse', action: 'mousePressed', ...pt, button: e.button === 2 ? 'right' : 'left', clickCount: e.detail || 1 });
          }}
          onMouseUp={(e) => {
            if (mode !== 'control') return;
            const pt = toCoords(e);
            sendCmd({ type: 'mouse', action: 'mouseReleased', ...pt, button: e.button === 2 ? 'right' : 'left', clickCount: 1 });
          }}
          onMouseMove={(e) => {
            if (mode !== 'control') return;
            pendingMoveRef.current = toCoords(e);
            if (moveRafRef.current === null) {
              moveRafRef.current = requestAnimationFrame(() => {
                moveRafRef.current = null;
                const pt = pendingMoveRef.current;
                if (pt) sendCmd({ type: 'mouse', action: 'mouseMoved', ...pt });
              });
            }
          }}
          onWheel={(e) => {
            if (mode !== 'control') return;
            e.preventDefault();
            const pt = toCoords(e);
            sendCmd({ type: 'mouse', action: 'mouseWheel', ...pt, deltaX: e.deltaX, deltaY: e.deltaY });
          }}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
        />
        {status !== 'live' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-zinc-950/85 text-zinc-200 p-4 text-center text-xs">
            <div>{error || `Tier 2 Chromium sandbox is ${status}.`}</div>
            <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={() => startOrEscalate('browser')}>
              {busy ? 'Starting browser…' : 'Start Tier 2 Browser'}
            </button>
          </div>
        )}
      </div>
      {recId && (
        <div className="px-3 py-2 border-t border-[var(--wb-border)] bg-[var(--wb-panel-muted)] flex items-center gap-2 text-xs">
          <input
            className="text-input flex-1 text-xs"
            placeholder="Optional narration note while demonstrating…"
            value={narration}
            onChange={(e) => setNarration(e.target.value)}
          />
          <button type="button" className="cfg-btn cfg-btn--primary text-xs" disabled={busy} onClick={toggleRecording}>
            Stop &amp; Compile
          </button>
        </div>
      )}
      {compiledSkill && (
        <div className="p-3 border-t border-[var(--wb-border)] bg-[var(--wb-panel)] space-y-1.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold">Compiled Skill Saved: <code>{compiledSkill.skillName}</code></span>
            <button type="button" className="link-btn link-btn--small" onClick={() => setCompiledSkill(null)}>Dismiss</button>
          </div>
          <pre className="wb-code-block !max-h-40">{compiledSkill.markdown}</pre>
        </div>
      )}
    </div>
  );
}
