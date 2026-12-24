import { useCallback, useEffect, useRef, useState } from 'react';
import type { AvatarColor, AvatarShape, Bot, CatalogBot } from '@shared/types';
import { BotAvatar, PICKER_SHAPES } from '../../avatar/BotAvatar';
import { api } from '../../lib/api';
import { configApi } from '../../lib/configApi';
import { legalApi, type DeployLegalTeamResult } from '../../lib/legalApi';
import { COLOR_ORDER, palette } from '../../lib/colors';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import { Modal } from './Modal';

const ROWS = [PICKER_SHAPES.slice(0, 5), PICKER_SHAPES.slice(5, 10), PICKER_SHAPES.slice(10)];
const COLOR_ROWS = [COLOR_ORDER.slice(0, 6), COLOR_ORDER.slice(6)];

interface ImportSummary {
  bot: Bot;
  imported: {
    policies?: number;
    routines: number;
    skills: number;
    memories?: number;
    clampedAllowPolicies?: number;
    pausedRoutines?: number;
    enabledRoutines?: number;
    dryRunPendingRoutines?: number;
    assignedMcpServers?: number;
    lint?: { severity: 'clean' | 'warn' | 'high_risk'; findings: { level: string; message: string }[] };
  };
}

export function CreateBotModal() {
  const setModal = useStore((s) => s.setModal);
  const fileRef = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<'new' | 'directory' | 'import'>('new');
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

  // Live Directory state
  const [dirQuery, setDirQuery] = useState('');
  const [dirCategory, setDirCategory] = useState('All');
  const [dirCategories, setDirCategories] = useState<string[]>([]);
  const [dirBots, setDirBots] = useState<CatalogBot[] | null>(null);
  const [dirSyncing, setDirSyncing] = useState(false);
  const [dirNotice, setDirNotice] = useState<string | null>(null);
  const [hiringSlug, setHiringSlug] = useState<string | null>(null);
  const [deployingTeam, setDeployingTeam] = useState(false);
  const [teamSummary, setTeamSummary] = useState<DeployLegalTeamResult | null>(null);

  const close = useCallback(() => setModal(null), [setModal]);
  const isMarkdownInput = Boolean(
    fileName?.toLowerCase().endsWith('.md') || yamlText.trim().startsWith('---') || yamlText.trim().startsWith('# '),
  );
  const canCreate = mode === 'import' ? yamlText.trim().length > 10 && !busy : mode === 'new' ? name.trim().length > 0 && !busy : false;

  const loadDirectory = useCallback(async (q = dirQuery, cat = dirCategory) => {
    try {
      const res = await configApi.catalogBots({
        q: q.trim() || undefined,
        category: cat !== 'All' ? cat : undefined,
        limit: 30,
      });
      setDirBots(res.bots);
      setDirCategories(res.categories);
    } catch (e) {
      setDirBots([]);
      setError((e as Error).message);
    }
  }, [dirQuery, dirCategory]);

  useEffect(() => {
    if (mode !== 'directory') return;
    const t = setTimeout(() => { void loadDirectory(dirQuery, dirCategory); }, 120);
    return () => clearTimeout(t);
  }, [mode, dirQuery, dirCategory, loadDirectory]);

  const syncDirectory = async () => {
    if (dirSyncing) return;
    setDirSyncing(true);
    setError(null);
    setDirNotice(null);
    try {
      const res = await configApi.syncCatalog();
      if (res.ok) {
        setDirNotice(`Synced ${res.synced} bot${res.synced === 1 ? '' : 's'} from directory.`);
      } else {
        setDirNotice(`Using cached catalog (${res.error || 'offline'}).`);
      }
      await loadDirectory(dirQuery, dirCategory);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDirSyncing(false);
    }
  };

  const deployLegalTeam = async () => {
    if (deployingTeam) return;
    setDeployingTeam(true);
    setError(null);
    setDirNotice(null);
    try {
      const res = await legalApi.deployLegalTeam({
        includeOllama: true,
        includeCanlaw: true,
        createWarRoom: true,
      });
      setTeamSummary(res);
      await useStore.getState().loadBots();
      const createdCount = res.createdBots?.length ?? 0;
      const reusedCount = res.reusedBots?.length ?? 0;
      setDirNotice(
        res.message ||
          `Legal Team ready (${createdCount} created, ${reusedCount} reused${
            res.warRoom ? `, "${res.warRoom.name}" room active` : ''
          }).`,
      );
    } catch (e) {
      setError((e as Error).message || 'Could not deploy Legal Team.');
    } finally {
      setDeployingTeam(false);
    }
  };

  const hireFromDirectory = async (slug: string) => {
    if (hiringSlug) return;
    setHiringSlug(slug);
    setError(null);
    try {
      const res = await configApi.hireCatalogBot(slug);
      const st = useStore.getState();
      st.set({ bots: st.bots.some((b) => b.id === res.bot.id) ? st.bots : [...st.bots, res.bot] });
      setImportSummary({ bot: res.bot, imported: res.imported });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setHiringSlug(null);
    }
  };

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
        if (isMarkdownInput) {
          const res = await configApi.importMarkdownBot({ markdown: yamlText });
          const st = useStore.getState();
          st.set({ bots: st.bots.some((b) => b.id === res.bot.id) ? st.bots : [...st.bots, res.bot] });
          setImportSummary({ bot: res.bot, imported: res.imported });
          setBusy(false);
          return;
        }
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
                {importSummary.imported.policies !== undefined && <div>Policies: <strong>{importSummary.imported.policies}</strong></div>}
                {importSummary.imported.clampedAllowPolicies !== undefined && <div>Clamped allow policies: <strong>{importSummary.imported.clampedAllowPolicies}</strong></div>}
                <div>Routines: <strong>{importSummary.imported.routines}</strong></div>
                {importSummary.imported.dryRunPendingRoutines !== undefined ? (
                  <div>Dry-run required: <strong>{importSummary.imported.dryRunPendingRoutines}</strong></div>
                ) : (
                  <div>Paused routines: <strong>{importSummary.imported.pausedRoutines ?? 0}</strong></div>
                )}
                {importSummary.imported.enabledRoutines !== undefined && <div>Enabled routines: <strong>{importSummary.imported.enabledRoutines}</strong></div>}
                <div>Skills: <strong>{importSummary.imported.skills}</strong></div>
                {importSummary.imported.memories !== undefined && <div>Memories: <strong>{importSummary.imported.memories}</strong></div>}
                {importSummary.imported.assignedMcpServers !== undefined && <div>Assigned MCPs: <strong>{importSummary.imported.assignedMcpServers}</strong></div>}
                {importSummary.imported.lint && <div>Security lint: <strong>{importSummary.imported.lint.severity}</strong></div>}
              </div>
            </div>
          ) : (
            <>
              <div className="segmented mb-3" role="tablist">
                <button type="button" role="tab" aria-selected={mode === 'new'} className={mode === 'new' ? 'is-active' : ''} onClick={() => setMode('new')}>New Bot</button>
                <button type="button" role="tab" aria-selected={mode === 'directory'} className={mode === 'directory' ? 'is-active' : ''} onClick={() => setMode('directory')}>Directory</button>
                <button type="button" role="tab" aria-selected={mode === 'import'} className={mode === 'import' ? 'is-active' : ''} onClick={() => setMode('import')}>Import .bot.yaml</button>
              </div>
              {mode === 'directory' ? (
                <div className="w-full space-y-2.5 text-left">
                  <div className="rounded-xl border border-[var(--wb-border-strong)] bg-[var(--wb-surface)] p-3 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-[var(--wb-ink)]">
                          Canadian &amp; U.S. Legal AI Team Bundle
                        </div>
                        <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                          Deploy all 5 legal specialist bots + skill packs + CanLaw MCP + Local Ollama + Legal War Room in 1 click.
                        </div>
                      </div>
                      <button
                        type="button"
                        data-testid="deploy-legal-team-btn"
                        className="btn btn--primary btn--sm shrink-0"
                        disabled={deployingTeam || hiringSlug !== null}
                        onClick={() => void deployLegalTeam()}
                      >
                        {deployingTeam ? 'Deploying…' : 'Deploy 5-Bot Legal Team + War Room'}
                      </button>
                    </div>
                    {teamSummary && (
                      <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-[11px] text-emerald-700 dark:text-emerald-300 flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-0.5">
                          <div className="font-semibold">
                            5-Bot Legal Team deployed
                            {teamSummary.skillsAttached ? ` · ${teamSummary.skillsAttached} skill pack(s) attached` : ''}
                          </div>
                          <div className="opacity-90">
                            {teamSummary.canlaw?.ok ? 'CanLaw MCP active' : 'CanLaw MCP skipped'}
                            {' · '}
                            {teamSummary.ollama?.ok
                              ? `Ollama ready (${teamSummary.ollama.recommendedModel || 'local'})`
                              : 'Ollama offline'}
                            {teamSummary.warRoom ? ` · Room: ${teamSummary.warRoom.name}` : ''}
                          </div>
                        </div>
                        {teamSummary.warRoom?.id && (
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm text-xs shrink-0"
                            onClick={() => {
                              useStore.getState().selectBot(teamSummary.warRoom!.id);
                              close();
                            }}
                          >
                            Open Legal War Room
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      className="text-input flex-1 text-xs"
                      placeholder="Search botdirectory.ai & starter bots (e.g. inbox, github, research)…"
                      aria-label="Search bot directory"
                      value={dirQuery}
                      onChange={(e) => setDirQuery(e.target.value)}
                    />
                    <button type="button" className="btn btn--secondary btn--sm" disabled={dirSyncing} onClick={syncDirectory}>
                      {dirSyncing ? 'Syncing…' : 'Sync'}
                    </button>
                  </div>
                  {dirCategories.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {['All', ...dirCategories].map((cat) => (
                        <button
                          key={cat}
                          type="button"
                          className={`wb-pill cursor-pointer ${dirCategory === cat ? 'font-semibold border-[var(--wb-ink)]' : ''}`}
                          onClick={() => setDirCategory(cat)}
                        >
                          {cat}
                        </button>
                      ))}
                    </div>
                  )}
                  {dirNotice && <div className="text-[11px] text-[var(--wb-ink-subtle)]">{dirNotice}</div>}
                  <div className="max-h-72 overflow-y-auto space-y-2 pr-0.5">
                    {dirBots === null ? (
                      <div className="text-xs text-[var(--wb-ink-subtle)] py-4 text-center">Loading directory…</div>
                    ) : dirBots.length === 0 ? (
                      <div className="text-xs text-[var(--wb-ink-subtle)] py-4 text-center">No matching bots found.</div>
                    ) : (
                      dirBots.map((b) => (
                        <div key={b.slug} className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 space-y-1.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-[var(--wb-ink)] flex items-center gap-1.5 flex-wrap">
                                <span>{b.name}</span>
                                <span className="wb-pill">{b.category}</span>
                                {b.worksCount > 0 && <span className="wb-pill wb-pill--ok">{b.worksCount} works</span>}
                                {b.lint?.severity === 'high_risk' && <span className="wb-pill wb-pill--warn">High-risk lint</span>}
                              </div>
                              <div className="text-[11px] text-[var(--wb-ink-subtle)] mt-0.5">{b.description}</div>
                            </div>
                            <button
                              type="button"
                              className="btn btn--primary btn--sm shrink-0"
                              disabled={hiringSlug !== null}
                              onClick={() => hireFromDirectory(b.slug)}
                            >
                              {hiringSlug === b.slug ? 'Hiring…' : 'Hire'}
                            </button>
                          </div>
                          {b.requiredTools.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1 text-[10px] text-[var(--wb-ink-subtle)]">
                              <span>Tools:</span>
                              {b.requiredTools.map((t) => (
                                <span key={t} className={`wb-pill ${b.missingTools?.includes(t) ? 'wb-pill--warn' : 'wb-pill--ok'}`}>
                                  {t}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              ) : mode === 'import' ? (
                <div className="w-full space-y-2.5 text-left">
                  <div className="flex items-center justify-between gap-2">
                    <input
                      ref={fileRef}
                      type="file"
                      accept=".yaml,.yml,.bot.yaml,.md,text/yaml,text/markdown"
                      aria-label="Upload .bot.yaml or bots/*.md file"
                      className="hidden"
                      onChange={onFilePick}
                    />
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => fileRef.current?.click()}
                    >
                      <Icon name="upload" size={13} />
                      <span>Choose .bot.yaml or .md file</span>
                    </button>
                    {fileName && (
                      <span className="text-xs text-[var(--wb-ink-subtle)] truncate">{fileName}</span>
                    )}
                  </div>
                  <textarea
                    className="text-input h-auto w-full font-mono text-xs"
                    rows={9}
                    placeholder={'Paste .bot.yaml OR a botdirectory.ai bots/*.md file:\n---\nname: Ops Analyst\ncategory: Engineering\nschedule: "0 9 * * 1-5"\n---\nInstructions…'}
                    value={yamlText}
                    onChange={(e) => setYamlText(e.target.value)}
                  />
                  {!isMarkdownInput && (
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
                  )}
                  {isMarkdownInput && (
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                      Detected Markdown bot contract (<code>bots/*.md</code>): policies clamp to <code>ask</code> and schedules start in Supervised Dry-Run mode.
                    </div>
                  )}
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
              {mode !== 'directory' && (
                <button type="submit" className="btn btn--primary btn--sm" disabled={!canCreate}>{busy ? 'Creating…' : 'Create'}</button>
              )}
            </>
          )}
        </div>
      </form>
    </Modal>
  );
}
