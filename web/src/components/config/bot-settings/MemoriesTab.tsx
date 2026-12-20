import { useMemo, useState } from 'react';
import type { Bot, Memory } from '@shared/types';
import { api } from '../../../lib/api';
import { configApi, type BotSettingsBundle } from '../../../lib/configApi';
import { Glyph } from '../glyphs';
import { shortDate } from '../ui';

type MemoryFeedback = 'helpful' | 'outdated' | 'wrong';

export function MemoriesTab({ bot, data, onChange }: { bot: Bot; data: BotSettingsBundle | null; onChange: () => void }) {
  const [q, setQ] = useState('');
  const [newMemory, setNewMemory] = useState('');
  const [adding, setAdding] = useState(false);
  const [addNote, setAddNote] = useState<string | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Record<string, MemoryFeedback>>({});
  const [feedbackBusy, setFeedbackBusy] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [importNote, setImportNote] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const memories = useMemo(() => (data?.memories ?? []).filter((m) => !hidden.has(m.id) && (!q || m.text.toLowerCase().includes(q.toLowerCase()))), [data, hidden, q]);

  const addMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = newMemory.trim();
    if (!text || adding) return;
    setAdding(true);
    setAddError(null);
    setAddNote(null);
    try {
      const res = await api.memoryRatify({ botId: bot.id, command: 'remember', text });
      if (!res.ok) throw new Error(res.error || 'Could not save memory.');
      setNewMemory('');
      setAddNote('Memory saved.');
      setTimeout(() => setAddNote(null), 2400);
      onChange();
    } catch (err) {
      setAddError((err as Error).message);
    } finally {
      setAdding(false);
    }
  };

  const sendFeedback = async (m: Memory, command: MemoryFeedback) => {
    const key = `${m.id}:${command}`;
    setFeedbackBusy(key);
    setAddError(null);
    try {
      const res = await api.memoryRatify({ botId: bot.id, command, memoryId: m.id });
      if (!res.ok) throw new Error(res.error || 'Could not record memory feedback.');
      setFeedback((prev) => ({ ...prev, [m.id]: command }));
    } catch (err) {
      setAddError((err as Error).message);
    } finally {
      setFeedbackBusy(null);
    }
  };

  const remove = async (m: Memory) => {
    setHidden((h) => new Set(h).add(m.id));
    try { await configApi.deleteMemory(m.id); onChange(); } catch { setHidden((h) => { const n = new Set(h); n.delete(m.id); return n; }); }
  };

  const importHermes = async () => {
    setImporting(true); setImportNote(null);
    try {
      const r = await api.importHermesMemories(bot.id);
      setImportNote(`Imported ${r.imported} legacy Hermes memor${r.imported === 1 ? 'y' : 'ies'} (${r.skipped} already present).`);
      onChange();
    } catch (e) { setImportNote((e as Error).message); }
    finally { setImporting(false); }
  };

  const usedTok = data?.memory.usedTokens ?? 0;
  const ctxWin = data?.memory.contextWindow ?? 0;
  const hasMeter = ctxWin > 0 || Boolean(data && data.memory.compactAtChars > 0);
  const fill = ctxWin > 0
    ? Math.min(100, Math.round((usedTok / ctxWin) * 100))
    : hasMeter && data
      ? Math.min(100, Math.round((data.memory.historyChars / data.memory.compactAtChars) * 100))
      : 0;

  return (
    <div className="cfg-page">
      <div className="cfg-page__head">
        <div>
          <div className="cfg-page__title flex items-center gap-2">
            <span>Memories</span>
            {data?.memory.provider && <span className="wb-pill">{data.memory.provider === 'ali-memory' ? 'Ali Memory' : 'SQLite'}</span>}
          </div>
          <div className="cfg-page__sub">What {bot.name} remembers. Memory writes are ratified explicitly before being stored.</div>
        </div>
        <div className="flex items-center gap-2">
          {data?.memory.dashboardUrl && (
            <a href={data.memory.dashboardUrl} target="_blank" rel="noreferrer" className="cfg-btn cfg-btn--secondary no-underline text-xs">
              Ali Memory Studio ↗
            </a>
          )}
          {data?.memory.hermesImportAvailable && (
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={importing} onClick={importHermes}>
              {importing ? 'Importing…' : 'Import Hermes notes'}
            </button>
          )}
        </div>
      </div>

      <form onSubmit={addMemory} className="cfg-card p-3 space-y-2">
        <label htmlFor="cfg-add-memory" className="cfg-field__label">Add memory</label>
        <div className="flex items-start gap-2">
          <textarea
            id="cfg-add-memory"
            className="text-input cfg-textarea flex-1"
            rows={2}
            maxLength={data?.memory.provider === 'ali-memory' ? 2000 : 4000}
            placeholder={`Add something for ${bot.name} to remember…`}
            value={newMemory}
            onChange={(e) => setNewMemory(e.target.value)}
          />
          <button type="submit" className="cfg-btn cfg-btn--primary" disabled={adding || !newMemory.trim()}>
            {adding ? 'Saving…' : 'Remember'}
          </button>
        </div>
        {addNote && <div className="cfg-field__hint">{addNote}</div>}
        {addError && <div className="cfg-error">{addError}</div>}
      </form>

      {importNote && <div className="cfg-field__hint">{importNote}</div>}
      {(data?.memories.length ?? 0) > 6 && (
        <input className="text-input" placeholder="Search memories" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search memories" />
      )}
      {!data ? <div className="cfg-empty">Loading…</div> : memories.length === 0 ? (
        <div className="cfg-empty">{q ? 'No memories match.' : `Nothing yet. Add a memory above or ratify memory cards in chat.`}</div>
      ) : (
        <div className="cfg-list">
          {memories.map((m) => {
            const fb = feedback[m.id];
            return (
              <div key={m.id} className="cfg-item">
                <div className="cfg-item__text">
                  <div className="cfg-item__body">{m.text}</div>
                  <div className="cfg-item__meta flex-wrap">
                    {m.source === 'learned' ? <span className="cfg-chip">Picked up</span> : <span className="cfg-chip cfg-chip--muted">Ratified</span>}
                    <span>{shortDate(m.createdAt)}</span>
                    {fb && <span className="wb-pill wb-pill--ok">Marked {fb}</span>}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    {(['helpful', 'outdated', 'wrong'] as const).map((cmd) => {
                      const active = fb === cmd;
                      const isBusy = feedbackBusy === `${m.id}:${cmd}`;
                      const label = cmd === 'helpful' ? 'Helpful' : cmd === 'outdated' ? 'Outdated' : 'Wrong';
                      return (
                        <button
                          key={cmd}
                          type="button"
                          disabled={feedbackBusy !== null}
                          onClick={() => sendFeedback(m, cmd)}
                          aria-pressed={active}
                          className={`wb-pill cursor-pointer transition-colors ${active ? 'wb-pill--ok font-semibold' : 'hover:opacity-80'}`}
                        >
                          {isBusy ? 'Saving…' : label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="cfg-item__actions">
                  <button type="button" className="cfg-icon-btn" onClick={() => remove(m)} aria-label="Forget this" title="Forget"><Glyph name="trash" size={14} /></button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {hasMeter && data && (
        <div className="cfg-meter" title="Older messages are summarized automatically at 75% capacity.">
          <div className="cfg-meter__label">
            <span>Context window</span>
            <span>{ctxWin > 0 ? `${usedTok.toLocaleString()} / ${ctxWin.toLocaleString()} tokens (${fill}%)` : `${fill}% full`}</span>
          </div>
          <div className="cfg-meter__track" role="progressbar" aria-label="Context window usage" aria-valuenow={fill} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${Math.max(2, fill)}%` }} /></div>
          <div className="cfg-field__hint">
            DirectApiRuntime compacts older turns automatically at 75% capacity so {bot.name} stays fast and cache-warm.
            {data.memory.lastCompaction ? ` Last summarized ${shortDate(data.memory.lastCompaction.created_at)}.` : ''}
          </div>
        </div>
      )}
    </div>
  );
}
