import { useCallback, useEffect, useRef, useState } from 'react';
import { configApi } from '../../lib/configApi';
import { voiceApi } from '../../voice/api';
import { base64ToPcm, createAudioContext, MicCapture, micErrorMessage, openMic, PcmPlayer, pcmToBase64 } from '../../voice/audio';
import { endCall } from '../../voice/call';

export function StandupPanel({ onRefreshAttention, onError }: { onRefreshAttention: () => void; onError: (msg: string) => void }) {
  const [standup, setStandup] = useState<Awaited<ReturnType<typeof configApi.standupBrief>> | null>(null);
  const [voiceStatus, setVoiceStatus] = useState<'idle' | 'connecting' | 'live' | 'error'>('idle');
  const [voiceMuted, setVoiceMuted] = useState(false);
  const [voiceSpeaking, setVoiceSpeaking] = useState(false);
  const [voiceListening, setVoiceListening] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceCaptions, setVoiceCaptions] = useState<{ id: string; role: 'user' | 'assistant'; text: string }[]>([]);
  const [voices, setVoices] = useState<{ id: string; name: string }[]>([]);
  const [selectedVoice, setSelectedVoice] = useState('');

  const voiceMutedRef = useRef(false);
  voiceMutedRef.current = voiceMuted;

  const voiceRef = useRef<{
    closed: boolean;
    ready: boolean;
    ws: WebSocket | null;
    mic: MicCapture | null;
    stream: MediaStream | null;
    player: PcmPlayer | null;
    ctx: AudioContext | null;
    timer: ReturnType<typeof setTimeout> | null;
    handledCalls: Set<string>;
    inflight: Map<string, { name: string; promise: Promise<string> }>;
    responseActive: boolean;
    responseId: string | null;
    interruptedId: string | null;
  }>({
    closed: true,
    ready: false,
    ws: null,
    mic: null,
    stream: null,
    player: null,
    ctx: null,
    timer: null,
    handledCalls: new Set(),
    inflight: new Map(),
    responseActive: false,
    responseId: null,
    interruptedId: null,
  });


  const stopStandupVoice = useCallback((err?: string) => {
    const r = voiceRef.current;
    r.closed = true;
    r.ready = false;
    if (r.timer) { clearTimeout(r.timer); r.timer = null; }
    try { r.ws?.close(1000, 'standup ended'); } catch { /* ignore */ }
    r.ws = null;
    try { r.mic?.stop(); } catch { /* ignore */ }
    r.mic = null;
    if (r.stream) {
      for (const t of r.stream.getTracks()) { try { t.stop(); } catch { /* ignore */ } }
      r.stream = null;
    }
    try { r.player?.dispose(); } catch { /* ignore */ }
    r.player = null;
    if (r.ctx) { void r.ctx.close().catch(() => {}); r.ctx = null; }
    r.handledCalls.clear();
    r.inflight.clear();
    r.responseActive = false;
    r.responseId = null;
    r.interruptedId = null;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
    }
    setVoiceMuted(false);
    setVoiceSpeaking(false);
    setVoiceListening(false);
    if (err) {
      setVoiceError(err);
      setVoiceStatus('error');
    } else {
      setVoiceStatus('idle');
    }
  }, []);

  useEffect(() => () => { stopStandupVoice(); }, [stopStandupVoice]);


  useEffect(() => {
    let alive = true;
    configApi.standupBrief().then((b) => { if (alive) setStandup(b); }).catch((e) => { if (alive) onError((e as Error).message); });
    voiceApi.options().then((o) => { if (alive) setVoices(o.voices.map((v) => ({ id: v.id, name: v.name }))); }).catch(() => {});
    return () => { alive = false; };
  }, [onError]);

  const speakBrief = () => {
    if (!standup?.spokenScript || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(standup.spokenScript));
  };

  const upsertCaption = useCallback((id: string | undefined, role: 'user' | 'assistant', text: string, mode: 'set' | 'append') => {
    if (!id) return;
    setVoiceCaptions((prev) => {
      const idx = prev.findIndex((c) => c.id === id);
      if (idx < 0) return [...prev, { id, role, text }].slice(-60);
      const copy = prev.slice();
      copy[idx] = { ...copy[idx], text: mode === 'append' ? copy[idx].text + text : (text || copy[idx].text) };
      return copy;
    });
  }, []);

  const startStandupVoice = async () => {
    endCall();
    stopStandupVoice();
    setVoiceError(null);
    setVoiceCaptions([]);
    setVoiceStatus('connecting');

    const r = voiceRef.current;
    r.closed = false;
    r.ready = false;
    const ctx = createAudioContext();
    const player = new PcmPlayer(ctx);
    player.onStart = () => setVoiceSpeaking(true);
    player.onIdle = () => setVoiceSpeaking(false);
    r.ctx = ctx;
    r.player = player;

    let stream: MediaStream;
    try {
      stream = await openMic();
    } catch (e) {
      stopStandupVoice(micErrorMessage(e));
      return;
    }
    if (r.closed) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    r.stream = stream;

    try {
      const sess = await voiceApi.standupSession(selectedVoice || undefined);
      if (r.closed) return;
      if (sess.brief && typeof sess.brief === 'object') {
        setStandup(sess.brief as Awaited<ReturnType<typeof configApi.standupBrief>>);
      }
      if (!sess.voiceAvailable || !sess.clientSecret) {
        stopStandupVoice(sess.error || 'Real-time voice requires an OpenAI or xAI API key (in Settings → Model Providers). Use Read Aloud below.');
        return;
      }

      const sampleRate = sess.sampleRate || 24000;
      const mic = new MicCapture(ctx, stream, (pcm) => {
        if (!r.ready || r.closed || voiceMutedRef.current) return;
        if (r.ws?.readyState === WebSocket.OPEN) {
          r.ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: pcmToBase64(pcm) }));
        }
      });
      await mic.start();
      if (r.closed) { mic.stop(); return; }
      r.mic = mic;

      let wsUrl = sess.websocketUrl || sess.wsUrl || 'wss://api.x.ai/v1/realtime';
      if (sess.model && !wsUrl.includes('model=')) {
        wsUrl += (wsUrl.includes('?') ? '&' : '?') + `model=${encodeURIComponent(sess.model)}`;
      }
      const protocols =
        sess.provider === 'openai'
          ? ['realtime', `openai-insecure-api-key.${sess.clientSecret}`]
          : [`xai-client-secret.${sess.clientSecret}`];
      const ws = new WebSocket(wsUrl, protocols);
      r.ws = ws;
      r.timer = setTimeout(() => {
        if (!r.ready && !r.closed) stopStandupVoice('Timed out connecting voice standup.');
      }, 15000);

      const sendEv = (ev: Record<string, unknown>) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(ev));
      };

      const startTool = (callId: string | undefined, name: string | undefined, rawArgs: string | undefined) => {
        if (!callId || !name || r.handledCalls.has(callId)) return;
        r.handledCalls.add(callId);
        let args: Record<string, unknown> = {};
        try { args = rawArgs ? JSON.parse(rawArgs) : {}; } catch { /* ignore */ }
        const promise = name === 'hang_up'
          ? Promise.resolve(JSON.stringify({ ok: true, message: 'Ending standup.' }))
          : voiceApi.standupTool(name, args)
              .then((res) => {
                if (name === 'triage_approval' || name === 'triage_memory_item') onRefreshAttention();
                return res.output;
              })
              .catch((err) => JSON.stringify({ ok: false, error: (err as Error).message }));
        r.inflight.set(callId, { name, promise });
      };

      const finishTools = async () => {
        const batch = [...r.inflight.entries()];
        r.inflight.clear();
        const outputs = await Promise.all(batch.map(([, item]) => item.promise));
        if (r.closed) return;
        for (let i = 0; i < batch.length; i++) {
          sendEv({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: batch[i][0], output: outputs[i] } });
        }
        if (batch.some(([, item]) => item.name === 'hang_up')) {
          await player.whenIdle(8000);
          stopStandupVoice();
          return;
        }
        if (!r.closed && !r.responseActive && !r.inflight.size) {
          sendEv({ type: 'response.create' });
        }
      };

      ws.onopen = () => {
        sendEv({
          type: 'session.update',
          session:
            sess.session ?? {
              voice: sess.voice || selectedVoice || 'luna',
              instructions: sess.instructions,
              turn_detection: { type: 'server_vad' },
              tools: sess.tools,
              audio: {
                input: {
                  format: { type: 'audio/pcm', rate: sampleRate },
                  transcription: { model: 'grok-transcribe' },
                },
                output: { format: { type: 'audio/pcm', rate: sampleRate } },
              },
            },
        });
      };

      ws.onmessage = (m) => {
        if (typeof m.data !== 'string' || r.closed) return;
        let ev: Record<string, any>;
        try { ev = JSON.parse(m.data); } catch { return; }

        switch (ev.type) {
          case 'session.updated':
            if (!r.ready) {
              r.ready = true;
              if (r.timer) { clearTimeout(r.timer); r.timer = null; }
              setVoiceStatus('live');
              sendEv({ type: 'response.create' });
            }
            break;
          case 'input_audio_buffer.speech_started':
            setVoiceListening(true);
            if (player.playing) player.clear();
            if (r.responseActive) {
              r.interruptedId = r.responseId;
              sendEv({ type: 'response.cancel' });
            }
            break;
          case 'input_audio_buffer.speech_stopped':
          case 'input_audio_buffer.committed':
            setVoiceListening(false);
            break;
          case 'conversation.item.input_audio_transcription.updated':
            upsertCaption(ev.item_id, 'user', ev.transcript ?? '', 'set');
            break;
          case 'conversation.item.input_audio_transcription.delta':
            upsertCaption(ev.item_id, 'user', ev.delta ?? '', 'append');
            break;
          case 'conversation.item.input_audio_transcription.completed':
            upsertCaption(ev.item_id, 'user', ev.transcript ?? '', 'set');
            break;
          case 'response.created':
            r.responseActive = true;
            r.responseId = ev.response?.id ?? null;
            break;
          case 'response.output_item.added':
            if (ev.item?.type === 'message') upsertCaption(ev.item.id, 'assistant', '', 'set');
            break;
          case 'response.output_audio_transcript.delta':
          case 'response.audio_transcript.delta':
          case 'response.output_text.delta':
          case 'response.text.delta':
            upsertCaption(ev.item_id, 'assistant', ev.delta ?? '', 'append');
            break;
          case 'response.output_audio_transcript.done':
          case 'response.audio_transcript.done':
            if (ev.transcript) upsertCaption(ev.item_id, 'assistant', ev.transcript, 'set');
            break;
          case 'response.output_audio.delta':
          case 'response.audio.delta':
            if (ev.delta && !(r.interruptedId && ev.response_id === r.interruptedId)) {
              player.push(base64ToPcm(ev.delta), sampleRate);
            }
            break;
          case 'response.function_call_arguments.done':
            startTool(ev.call_id, ev.name, ev.arguments);
            break;
          case 'response.done':
            r.responseActive = false;
            for (const o of (ev.response?.output ?? []) as Record<string, any>[]) {
              if (o?.type === 'function_call') startTool(o.call_id, o.name, o.arguments);
            }
            if (r.inflight.size) void finishTools();
            break;
          case 'error': {
            const code = String(ev.error?.code ?? ev.code ?? '');
            const msg = String(ev.error?.message ?? '');
            if (/cancel/i.test(code) || /no active response/i.test(msg)) break;
            if (!r.ready) stopStandupVoice(msg || 'Voice service error');
            else setVoiceError(msg || 'Voice service error');
            break;
          }
        }
      };

      ws.onerror = () => {
        if (!r.closed) stopStandupVoice('Voice WebSocket connection error.');
      };
      ws.onclose = (e) => {
        if (!r.closed) {
          stopStandupVoice(r.ready ? undefined : `Voice disconnected${e.reason ? ` (${e.reason})` : ''}`);
        }
      };
    } catch (e) {
      stopStandupVoice((e as Error).message || 'Could not start voice standup.');
    }
  };

  const toggleStandupMute = () => {
    const next = !voiceMuted;
    setVoiceMuted(next);
    const r = voiceRef.current;
    if (r.mic) r.mic.muted = next;
    if (next && r.ready && r.ws?.readyState === WebSocket.OPEN) {
      r.ws.send(JSON.stringify({ type: 'input_audio_buffer.clear' }));
      setVoiceListening(false);
    }
  };

  return (
            <section className="rounded-xl border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] p-4 space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold flex items-center gap-2">
                    <span>Executive Morning Standup · {standup?.chiefBotName ?? 'Chief of Staff'}</span>
                    {voiceStatus !== 'idle' && (
                      <span className={`wb-pill ${voiceStatus === 'live' ? 'wb-pill--ok' : voiceStatus === 'error' ? 'wb-pill--danger' : 'wb-pill--warn'}`}>
                        {voiceStatus === 'connecting'
                          ? 'Connecting…'
                          : voiceStatus === 'live'
                            ? voiceSpeaking
                              ? 'Speaking'
                              : voiceListening
                                ? 'Listening'
                                : 'Live Voice'
                            : 'Voice error'}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                    Driven by Ali Memory Morning Digest + overnight routines + pending approvals
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {voices.length > 0 && voiceStatus === 'idle' && (
                    <select
                      aria-label="Standup voice"
                      className="text-input w-auto h-[30px] py-0 px-2 text-xs"
                      value={selectedVoice}
                      onChange={(e) => setSelectedVoice(e.target.value)}
                    >
                      <option value="">Default voice</option>
                      {voices.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                    </select>
                  )}
                  {voiceStatus === 'connecting' || voiceStatus === 'live' ? (
                    <>
                      <button type="button" className="cfg-btn cfg-btn--secondary text-xs" onClick={toggleStandupMute} disabled={voiceStatus !== 'live'}>
                        {voiceMuted ? 'Unmute' : 'Mute'}
                      </button>
                      <button type="button" className="cfg-btn cfg-btn--danger text-xs" onClick={() => stopStandupVoice()}>
                        Stop Voice
                      </button>
                    </>
                  ) : (
                    <button type="button" className="cfg-btn cfg-btn--primary text-xs" onClick={startStandupVoice} disabled={!standup}>
                      Start Voice Standup
                    </button>
                  )}
                  <button type="button" className="cfg-btn cfg-btn--secondary text-xs" onClick={speakBrief} disabled={!standup}>
                    Read Aloud
                  </button>
                  <button
                    type="button"
                    className="cfg-btn cfg-btn--secondary text-xs"
                    onClick={() => configApi.standupBrief().then(setStandup).catch((e) => onError((e as Error).message))}
                  >
                    Refresh
                  </button>
                </div>
              </div>
              {voiceError && <div className="cfg-error">{voiceError}</div>}
              {voiceCaptions.length > 0 && (
                <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel-muted)] p-2.5 space-y-1 max-h-40 overflow-y-auto">
                  {voiceCaptions.map((c) => (
                    <div key={c.id} className="text-xs">
                      <span className="font-semibold">{c.role === 'user' ? 'You' : standup?.chiefBotName ?? 'Chief'}:</span>{' '}
                      <span className="text-[var(--wb-ink-muted)]">{c.text}</span>
                    </div>
                  ))}
                </div>
              )}
              {!standup ? (
                <div className="text-[var(--wb-ink-subtle)]">Preparing standup brief…</div>
              ) : (
                <>
                  <p className="text-sm leading-relaxed text-[var(--wb-ink)]">{standup.spokenScript}</p>
                  {standup.recentRoutines.length > 0 && (
                    <div className="space-y-1 pt-2 border-t border-[var(--wb-border)]">
                      <div className="font-semibold text-[11px] uppercase text-[var(--wb-ink-subtle)]">Overnight Routines ({standup.recentRoutines.length})</div>
                      {standup.recentRoutines.slice(0, 5).map((rr) => (
                        <div key={rr.id} className="flex items-center justify-between gap-2">
                          <span><strong>{rr.botName}</strong> · {rr.routineName}</span>
                          <span className={`wb-pill ${rr.status === 'completed' ? 'wb-pill--ok' : 'wb-pill--warn'}`}>{rr.status}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </section>
  );
}
