import { useCallback, useEffect, useState } from 'react';
import type { Bot, Skill } from '@shared/types';
import { configApi, type CdpRecordingRecord } from '../../../lib/configApi';
import { Icon } from '../../Icon';
import { Glyph } from '../glyphs';
import { ConfirmButton, shortDate } from '../ui';

const SKILL_SOURCE_LABEL: Record<string, string> = {
  agent: 'Self-evolved',
  chief: 'Chief of Staff',
  'ali-memory': 'Ali Memory',
  demo: 'CDP Demo',
  blueprint: 'Blueprint',
};

export function SkillsTab({ bot, skills, onChange }: { bot: Bot; skills: Skill[] | undefined; onChange: () => void }) {
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [recordings, setRecordings] = useState<CdpRecordingRecord[] | null>(null);
  const [inspected, setInspected] = useState<Record<string, CdpRecordingRecord>>({});
  const [openInspectId, setOpenInspectId] = useState<string | null>(null);
  const [compileTarget, setCompileTarget] = useState<string | null>(null);
  const [compileName, setCompileName] = useState('');
  const [compileNarration, setCompileNarration] = useState('');
  const [compiling, setCompiling] = useState(false);
  const [recNote, setRecNote] = useState<string | null>(null);
  const [recError, setRecError] = useState<string | null>(null);

  const loadRecordings = useCallback(() => {
    if (bot.kind === 'room') {
      setRecordings([]);
      return;
    }
    configApi.recordings(bot.id)
      .then((r) => setRecordings(r.recordings))
      .catch(() => setRecordings([]));
  }, [bot.id, bot.kind]);

  useEffect(() => {
    loadRecordings();
    setOpenInspectId(null);
    setCompileTarget(null);
    setRecNote(null);
    setRecError(null);
  }, [loadRecordings]);

  const toggleInspect = async (rec: CdpRecordingRecord) => {
    if (openInspectId === rec.id) {
      setOpenInspectId(null);
      return;
    }
    setOpenInspectId(rec.id);
    setRecError(null);
    try {
      const { recording } = await configApi.recording(rec.id);
      setInspected((prev) => ({ ...prev, [rec.id]: recording }));
    } catch (e) {
      setRecError((e as Error).message);
    }
  };

  const openCompile = (rec: CdpRecordingRecord) => {
    setCompileTarget(rec.id);
    setCompileName(rec.compiledSkillName ?? rec.title);
    setCompileNarration(rec.narration ?? '');
    setRecError(null);
    setRecNote(null);
  };

  const submitCompile = async (e: React.FormEvent, recId: string) => {
    e.preventDefault();
    if (compiling) return;
    setCompiling(true);
    setRecError(null);
    setRecNote(null);
    try {
      const res = await configApi.compileRecording(recId, {
        skillName: compileName.trim() || undefined,
        narration: compileNarration.trim() || undefined,
        saveToBot: true,
      });
      setCompileTarget(null);
      setRecNote(`Compiled skill “${res.skillName}”.`);
      loadRecordings();
      onChange();
    } catch (err) {
      setRecError((err as Error).message);
    } finally {
      setCompiling(false);
    }
  };

  const deleteRec = async (recId: string) => {
    setRecError(null);
    try {
      await configApi.deleteRecording(recId);
      if (openInspectId === recId) setOpenInspectId(null);
      if (compileTarget === recId) setCompileTarget(null);
      loadRecordings();
    } catch (err) {
      setRecError((err as Error).message);
    }
  };

  return (
    <div className="cfg-page">
      <div className="cfg-page__head">
        <div>
          <div className="cfg-page__title">Skills</div>
          <div className="cfg-page__sub">Step-by-step how-tos {bot.name} follows for specific jobs. Ask for one by name in chat.</div>
        </div>
        {editing !== 'new' && <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => setEditing('new')}><Icon name="plus" size={12} /> New skill</button>}
      </div>
      {editing === 'new' && <SkillEditor botId={bot.id} onDone={() => { setEditing(null); onChange(); }} />}
      {!skills ? <div className="cfg-empty">Loading…</div> : skills.length === 0 && editing !== 'new' ? (
        <div className="cfg-empty">
          No skills yet. Write down how you like something done, like “Prep for a sales call”, and {bot.name} will follow it every time.
        </div>
      ) : (
        <div className="cfg-list">
          {skills.map((s) => editing === s.id ? (
            <SkillEditor key={s.id} botId={bot.id} skill={s} onDone={() => { setEditing(null); onChange(); }} />
          ) : (
            <div key={s.id} className="cfg-item">
              <span className="cfg-item__icon"><Glyph name="spark" size={14} /></span>
              <div className="cfg-item__text">
                <div className="cfg-item__title flex items-center gap-1.5 flex-wrap">
                  <span>{s.name}</span>
                  {(s.version ?? 1) > 1 && <span className="wb-pill">v{s.version}</span>}
                  {s.source && SKILL_SOURCE_LABEL[s.source] && (
                    <span className="wb-pill wb-pill--ok">{SKILL_SOURCE_LABEL[s.source]}</span>
                  )}
                </div>
                <div className="cfg-item__sub">{s.description || s.body.split('\n')[0]}</div>
              </div>
              <div className="cfg-item__actions">
                <button type="button" className="cfg-icon-btn" onClick={() => setEditing(s.id)} aria-label={`Edit ${s.name}`} title="Edit"><Icon name="edit" size={14} /></button>
                <ConfirmButton className="cfg-icon-btn" title="Delete" ariaLabel={`Delete skill ${s.name}`} onConfirm={async () => { await configApi.deleteSkill(s.id); onChange(); }}><Glyph name="trash" size={14} /></ConfirmButton>
              </div>
            </div>
          ))}
        </div>
      )}

      {bot.kind !== 'room' && (
        <section className="cfg-section">
          <div>
            <div className="cfg-section__label">CDP Demo Recordings{recordings ? ` · ${recordings.length}` : ''}</div>
            <div className="cfg-field__hint mt-1">Browser demonstration recordings captured for {bot.name}. Inspect steps or compile into a reusable skill.</div>
          </div>
          {recError && <div className="cfg-error">{recError}</div>}
          {recNote && <div className="cfg-field__hint">{recNote}</div>}
          {recordings === null ? (
            <div className="cfg-empty">Loading recordings…</div>
          ) : recordings.length === 0 ? (
            <div className="cfg-empty">No browser demo recordings yet.</div>
          ) : (
            <div className="cfg-list">
              {recordings.map((rec) => {
                const detail = inspected[rec.id] ?? rec;
                const isInspecting = openInspectId === rec.id;
                const isCompiling = compileTarget === rec.id;
                return (
                  <div key={rec.id} className="cfg-item flex-col items-stretch gap-2.5">
                    <div className="flex items-start gap-2.5">
                      <span className="cfg-item__icon"><Icon name="film" size={14} /></span>
                      <div className="cfg-item__text">
                        <div className="cfg-item__title flex items-center gap-2 flex-wrap">
                          <span>{rec.title || 'Untitled recording'}</span>
                          <span className={`wb-pill ${rec.status === 'compiled' ? 'wb-pill--ok' : rec.status === 'recording' ? 'wb-pill--warn' : ''}`}>{rec.status}</span>
                          {rec.compiledSkillName && <span className="cfg-chip">{rec.compiledSkillName}</span>}
                        </div>
                        <div className="cfg-item__sub">
                          {rec.events.length} step{rec.events.length === 1 ? '' : 's'} · {shortDate(rec.startedAt)}
                        </div>
                      </div>
                      <div className="cfg-item__actions flex-wrap">
                        <button
                          type="button"
                          className="cfg-btn cfg-btn--secondary"
                          onClick={() => toggleInspect(rec)}
                        >
                          {isInspecting ? 'Hide steps' : 'Inspect'}
                        </button>
                        <button
                          type="button"
                          className="cfg-btn cfg-btn--secondary"
                          onClick={() => isCompiling ? setCompileTarget(null) : openCompile(rec)}
                        >
                          {isCompiling ? 'Close' : rec.compiledSkillName ? 'Rename / Recompile' : 'Compile'}
                        </button>
                        <ConfirmButton className="cfg-icon-btn" title="Delete" confirmLabel="Delete" onConfirm={() => deleteRec(rec.id)}>
                          <Glyph name="trash" size={14} />
                          <span className="sr-only">Delete</span>
                        </ConfirmButton>
                      </div>
                    </div>

                    {isInspecting && (
                      <div className="space-y-2 pt-1 border-t border-[var(--wb-border)]">
                        {detail.narration && (
                          <div className="text-xs text-[var(--wb-ink-muted)]">
                            <span className="font-medium text-[var(--wb-ink)]">Narration:</span> {detail.narration}
                          </div>
                        )}
                        {detail.events.length === 0 ? (
                          <div className="text-xs text-[var(--wb-ink-subtle)]">No steps captured in this recording.</div>
                        ) : (
                          <div className="rec-steps">
                            {detail.events.map((ev, idx) => (
                              <div key={`${rec.id}:${idx}`} className="rec-step">
                                <span className="font-mono text-[11px] text-[var(--wb-ink-subtle)] shrink-0">#{idx + 1}</span>
                                <span className="wb-pill shrink-0">{ev.kind}</span>
                                <span className="truncate">
                                  {ev.label || ev.selector || ev.url || ev.text || ev.key || '—'}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {isCompiling && (
                      <form onSubmit={(e) => submitCompile(e, rec.id)} className="cfg-editor">
                        <input
                          className="text-input"
                          placeholder="Skill name"
                          maxLength={64}
                          value={compileName}
                          onChange={(e) => setCompileName(e.target.value)}
                          aria-label="Compiled skill name"
                        />
                        <textarea
                          className="text-input cfg-textarea"
                          rows={2}
                          placeholder="Optional narration / notes for compiled skill"
                          maxLength={8000}
                          value={compileNarration}
                          onChange={(e) => setCompileNarration(e.target.value)}
                          aria-label="Recording narration"
                        />
                        <div className="cfg-editor__actions">
                          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setCompileTarget(null)}>Cancel</button>
                          <button type="submit" className="cfg-btn cfg-btn--primary" disabled={compiling}>
                            {compiling ? 'Compiling…' : 'Compile to skill'}
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

function SkillEditor({ botId, skill, onDone }: { botId: string; skill?: Skill; onDone: () => void }) {
  const [name, setName] = useState(skill?.name ?? '');
  const [description, setDescription] = useState(skill?.description ?? '');
  const [body, setBody] = useState(skill?.body ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const can = name.trim() && body.trim() && !busy;
  const save = async () => {
    if (!can) return;
    setBusy(true); setError(null);
    try {
      if (skill) await configApi.updateSkill(skill.id, { name, description, body });
      else await configApi.createSkill(botId, { name, description, body });
      onDone();
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };
  return (
    <form className="cfg-editor" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <input className="text-input" placeholder="Skill name, e.g. Weekly report" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus aria-label="Skill name" />
      <input className="text-input" placeholder="When to use it (optional)" value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)} aria-label="Skill description" />
      <textarea className="text-input cfg-textarea cfg-textarea--tall" rows={8} placeholder={'Write the steps to follow:\n1. …\n2. …'} value={body} onChange={(e) => setBody(e.target.value)} aria-label="Skill steps" />
      {error && <div className="cfg-error">{error}</div>}
      <div className="cfg-editor__actions">
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={onDone}>Cancel</button>
        <button type="submit" className="cfg-btn cfg-btn--primary" disabled={!can}>{busy ? 'Saving…' : skill ? 'Save skill' : 'Add skill'}</button>
      </div>
    </form>
  );
}
