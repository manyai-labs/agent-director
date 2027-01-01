import type { VoiceOption } from '@shared/types';

export type VoiceProviderId = 'openai' | 'xai';

export interface VoiceSession {
  callId: string;
  provider?: VoiceProviderId;
  clientSecret: string;
  expiresAt: number;
  model: string;
  websocketUrl: string;
  sampleRate: number;
  instructions: string;
  voice: string;
  speed: number;
  language: string;
  tools: unknown[];
  session: Record<string, unknown>;
}

export interface VoiceOptions {
  provider?: VoiceProviderId | null;
  configured?: boolean;
  voices: VoiceOption[];
  languages: { code: string; name: string }[];
  speeds: number[];
}

export interface StandupSession {
  voiceAvailable: boolean;
  provider?: VoiceProviderId | null;
  clientSecret?: string;
  websocketUrl?: string;
  wsUrl?: string;
  model?: string;
  sampleRate?: number;
  voice?: string;
  instructions: string;
  tools: unknown[];
  session?: Record<string, unknown>;
  brief?: unknown;
  error?: string;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/voice${path}`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

let optionsCache: { data: VoiceOptions; at: number } | null = null;
let optionsInflight: Promise<VoiceOptions> | null = null;
const OPTIONS_TTL_MS = 30_000;

export function invalidateVoiceOptionsCache() {
  optionsCache = null;
  optionsInflight = null;
}

export const voiceApi = {
  options: (force = false): Promise<VoiceOptions> => {
    if (!force && optionsCache && Date.now() - optionsCache.at < OPTIONS_TTL_MS) {
      return Promise.resolve(optionsCache.data);
    }
    if (!force && optionsInflight) return optionsInflight;
    const p = fetch('/api/voice/options', { credentials: 'include' })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<VoiceOptions>;
      })
      .then((data) => {
        optionsCache = { data, at: Date.now() };
        return data;
      })
      .finally(() => {
        if (optionsInflight === p) optionsInflight = null;
      });
    optionsInflight = p;
    return p;
  },
  session: (botId: string, matterId?: string | null) =>
    post<VoiceSession>('/session', matterId ? { botId, matterId } : { botId }),
  tool: (botId: string, callId: string, name: string, args: unknown) => post<{ output: string; taskSeq?: number }>('/tool', { botId, callId, name, args }),
  standupSession: (voice?: string) => post<StandupSession>('/standup-session', voice ? { voice } : {}),
  standupTool: (name: string, args?: unknown) => post<{ ok: boolean; output: string }>('/standup-tool', { name, args }),
  end: (botId: string, callId: string, transcript: { role: 'user' | 'assistant'; text: string }[], error?: string) => post<{ ok: true }>('/end', { botId, callId, transcript, error }),
  /** Best-effort end on tab close. */
  endBeacon: (botId: string, callId: string, transcript: { role: 'user' | 'assistant'; text: string }[]) => {
    try { navigator.sendBeacon('/api/voice/end', new Blob([JSON.stringify({ botId, callId, transcript })], { type: 'application/json' })); } catch { /* ignore */ }
  },
  async preview(p: { botId: string; voice?: string; speed?: number; language?: string; text?: string }): Promise<Int16Array> {
    const res = await fetch('/api/voice/preview', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...p, codec: 'pcm' }) });
    if (!res.ok) throw new Error('Preview unavailable');
    const buf = await res.arrayBuffer();
    return new Int16Array(buf, 0, buf.byteLength >> 1);
  },
  async transcribe(blob: Blob, language?: string, matterId?: string | null): Promise<string> {
    const fd = new FormData();
    if (language) fd.append('language', language);
    if (matterId) fd.append('matterId', matterId);
    const ext = blob.type.includes('ogg') ? 'ogg' : blob.type.includes('mp4') ? 'm4a' : 'webm';
    fd.append('file', blob, `dictation.${ext}`);
    const res = await fetch('/api/voice/stt', { method: 'POST', credentials: 'include', body: fd });
    if (!res.ok) {
      let msg = 'Transcription failed';
      try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
      throw new Error(msg);
    }
    return ((await res.json()) as { text: string }).text;
  },
};
