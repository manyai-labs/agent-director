import { useCallback, useRef, useState } from 'react';
import type { AvatarColor, AvatarShape, Bot } from '@shared/types';
import { BotAvatar, PICKER_SHAPES } from '../../avatar/BotAvatar';
import { api } from '../../lib/api';
import { configApi } from '../../lib/configApi';
import { COLOR_ORDER, palette } from '../../lib/colors';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import { Modal } from './Modal';

const ROWS = [PICKER_SHAPES.slice(0, 5), PICKER_SHAPES.slice(5, 10), PICKER_SHAPES.slice(10)];
const COLOR_ROWS = [COLOR_ORDER.slice(0, 6), COLOR_ORDER.slice(6)];

interface ImportSummary {
  bot: Bot;
  imported: {
    policies: number;
    routines: number;
    skills: number;
    memories: number;
    clampedAllowPolicies: number;
    pausedRoutines?: number;
    enabledRoutines?: number;
  };
}

export function CreateBotModal() {
  const setModal = useStore((s) => s.setModal);
  const fileRef = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<'new' | 'import'>('new');
  const [yamlText, setYamlText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [trustAllowPolicies, setTrustAllowPolicies] = useState(false);
  const [enableRoutines, setEnableRoutines] = useState(false);
  const [importSummary, setImportSummary] = useState<ImportSummary | null>(null);
  const [name, setName] = useState('');
  const [shape, setShape] = useState<AvatarShape>('heart');
  const [color, setColor] = useState<AvatarColor>('orange');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = useCallback(() => setModal(null), [setModal]);
  const canCreate = mode === 'import' ? yamlText.trim().length > 10 && !busy : name.trim().length > 0 && !busy;

  const onFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    try {
      const text = await file.text();
      setYamlText(text);
      setFileName(file.name);
    } catch (err) {
      setError((err as Error).message || 'Could not read YAML file.');
    }
  };

  const create = async () => {
    if (!canCreate) return;
    setBusy(true); setError(null);
    try {
      if (mode === 'import') {
        const res = await configApi.importBlueprint({
          yaml: yamlText,
          trustAllowPolicies,
          enableRoutines,
        });
        const st = useStore.getState();
        st.set({ bots: st.bots.some((b) => b.id === res.bot.id) ? st.bots : [...st.bots, res.bot] });
        setImportSummary({ bot: res.bot, imported: res.imported });
        setBusy(false);
        return;
      }
      const { bot } = await api.createBot({ name: name.trim(), avatarShape: shape, avatarColor: color });
      const st = useStore.getState();
      st.set({ bots: st.bots.some((b) => b.id === bot.id) ? st.bots : [...st.bots, bot] });
      st.selectBot(bot.id);
      close();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const openImportedBot = () => {
    if (!importSummary) return;
    useStore.getState().selectBot(importSummary.bot.id);
    close();
  };

  return (
    <Modal onClose={close} className="create-modal" label="Create New Bot">
      <form onSubmit={(e) => { e.preventDefault(); if (importSummary) openImportedBot(); else create(); }}>
        <div className="modal__header">
          <div className="modal__title">{importSummary ? 'Blueprint Imported' : 'Create New Bot'}</div>
          <button type="button" className="modal__close" onClick={close} aria-label="Close"><Icon name="close" size={14} opacity={0.68} /></button>
        </div>
        <div className="create-modal__body">
          {importSummary ? (
            <div className="w-full space-y-3 text-left text-xs">
              <div className="flex items-center gap-3 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3">
                <BotAvatar shape={importSummary.bot.avatarShape} color={importSummary.bot.avatarColor} size={40} />
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-[var(--wb-ink)] truncate">{importSummary.bot.name}</div>
                  <div className="text-[var(--wb-ink-subtle)]">
                    {importSummary.bot.label || 'Imported from .bot.yaml blueprint'}
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3">
                <div>Policies: <strong>{importSummary.imported.policies}</strong></div>
                <div>Clamped allow policies: <strong>{importSummary.imported.clampedAllowPolicies}</strong></div>
                <div>Routines: <strong>{importSummary.imported.routines}</strong></div>
                <div>Paused routines: <strong>{importSummary.imported.pausedRoutines ?? 0}</strong></div>
                <div>Enabled routines: <strong>{importSummary.imported.enabledRoutines ?? 0}</strong></div>
                <div>Skills: <strong>{importSummary.imported.skills}</strong></div>
                <div>Memories: <strong>{importSummary.imported.memories}</strong></div>
              </div>
            </div>
          ) : (
            <>
              <div className="segmented mb-3" role="tablist">
                <button type="button" role="tab" aria-selected={mode === 'new'} className={mode === 'new' ? 'is-active' : ''} onClick={() => setMode('new')}>New Bot</button>
                <button type="button" role="tab" aria-selected={mode === 'import'} className={mode === 'import' ? 'is-active' : ''} onClick={() => setMode('import')}>Import .bot.yaml</button>
              </div>
              {mode === 'import' ? (
                <div className="w-full space-y-2.5 text-left">
                  <div className="flex items-center justify-between gap-2">
                    <input
                      ref={fileRef}
                      type="file"
                      accept=".yaml,.yml,.bot.yaml,text/yaml"
                      aria-label="Upload .bot.yaml file"
                      className="hidden"
                      onChange={onFilePick}
                    />
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => fileRef.current?.click()}
                    >
                      <Icon name="upload" size={13} />
                      <span>Choose .bot.yaml file</span>
                    </button>
                    {fileName && (
                      <span className="text-xs text-[var(--wb-ink-subtle)] truncate">{fileName}</span>
                    )}
                  </div>
                  <textarea
                    className="text-input h-auto w-full font-mono text-xs"
                    rows={9}
                    placeholder={'schema_version: 1\nkind: chief-of-staff-teammate\nbot:\n  name: Ops Analyst\n  role: SRE\n  compute_tier: headless'}
                    value={yamlText}
                    onChange={(e) => setYamlText(e.target.value)}
                  />
                  <div className="space-y-1.5 text-xs text-[var(--wb-ink)]">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={trustAllowPolicies}
                        onChange={(e) => setTrustAllowPolicies(e.target.checked)}
                      />
                      <span>Trust <code>allow</code> policies from blueprint (otherwise clamped to <code>ask</code>)</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={enableRoutines}
                        onChange={(e) => setEnableRoutines(e.target.checked)}
                      />
                      <span>Enable imported routines immediately (otherwise start paused)</span>
                    </label>
                  </div>
                </div>
              ) : (
                <>
                  <BotAvatar shape={shape} color={color} size={96} className="create-modal__preview" />
                  <input
                    className="text-input create-modal__name"
                    placeholder="Give your Bot a name"
                    value={name}
                    maxLength={60}
                    onChange={(e) => setName(e.target.value)}
                    autoFocus
                    data-autofocus
                    aria-label="Bot name"
                  />
                  <div className="shape-grid" role="radiogroup" aria-label="Character shape">
                    {ROWS.map((row, i) => (
                      <div key={i} className="shape-grid__row">
                        {row.map((s) => (
                          <button key={s} type="button" role="radio" aria-checked={shape === s} aria-label={s} className="shape-cell" onClick={() => setShape(s)}>
                            <BotAvatar shape={s} color={color} size={36} ring={shape === s} />
                          </button>
                        ))}
                      </div>
                    ))}
                  </div>
                  <div className="swatches" role="radiogroup" aria-label="Character color">
                    {COLOR_ROWS.map((row, i) => (
                      <div key={i} className="swatches__row">
                        {row.map((c) => (
                          <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} className="swatch-cell" onClick={() => setColor(c)}>
                            <span className={`swatch${color === c ? ' is-selected' : ''}`} style={{ background: palette(c).fill }} />
                          </button>
                        ))}
                      </div>
                    ))}
                  </div>
                </>
              )}
              {error && <div className="card__error">{error}</div>}
            </>
          )}
        </div>
        <div className="modal__footer">
          {importSummary ? (
            <button type="submit" className="btn btn--primary btn--sm">Done / Open Bot</button>
          ) : (
            <>
              <button type="button" className="link-btn link-btn--small" style={{ marginRight: 'auto' }} onClick={() => setModal('group')}>New group chat instead</button>
              <button type="button" className="btn btn--secondary btn--sm" onClick={close}>Cancel</button>
              <button type="submit" className="btn btn--primary btn--sm" disabled={!canCreate}>{busy ? 'Creating…' : 'Create'}</button>
            </>
          )}
        </div>
      </form>
    </Modal>
  );
}
