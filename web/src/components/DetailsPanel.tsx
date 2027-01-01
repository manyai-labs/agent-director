import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { Routine } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { api, navigateOAuthPopup, openPopup, type BotRunRecord, type RoutineRunRecord } from '../lib/api';
import { configApi } from '../lib/configApi';
import { botVars } from '../lib/colors';
import { computerStatusText } from '../lib/computer';
import { displayName, useSelectedBot, useStore } from '../store';
import { Icon } from './Icon';
import { lsGet, lsSet } from '../lib/storage';
import { VoiceSettings } from './VoiceSettings';
import type { ScreenMode } from './ComputerViewer';
import { EngineSettings } from './EngineSettings';
import { MembersCard } from './MembersCard';
import { useConfigUI, useVersion } from '../configStore';
import { useActiveMatter, useLegalStore } from '../legalStore';
import { Glyph } from './config/glyphs';
import { LibraryTab } from './config/LibraryTab';
import { BotTasks } from './config/TasksWidgets';
import { LegalDetailsTabs } from './legal/LegalDetailsTabs';

const ComputerScreen = lazy(() => import('./ComputerViewer').then((m) => ({ default: m.ComputerScreen })));
const CdpScreen = lazy(() => import('./CdpScreen').then((m) => ({ default: m.CdpScreen })));

export { computerStatusText };

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className={`toggle${on ? ' is-on' : ''}`} onClick={() => onChange(!on)}>
      <span className="toggle__knob" />
    </button>
  );
}

function RoutineRow({ r }: { r: Routine }) {
  const [enabled, setEnabled] = useState(r.enabled);
  useEffect(() => setEnabled(r.enabled), [r.enabled]);
  const toggle = async (v: boolean) => {
    setEnabled(v);
    try { await api.setRoutine(r.id, v); } catch { setEnabled(!v); }
  };
  return (
    <div className="panel-row panel-row--routine" title={r.prompt}>
      <span className="panel-row__icon"><Icon name="clock" opacity={0.52} /></span>
      <span className="panel-row__text">
        <span className="panel-row__title">{r.name}</span>
        <span className="panel-row__sub">{enabled ? r.description || r.schedule : 'Paused'}</span>
      </span>
      <Toggle on={enabled} onChange={toggle} label={`${r.name} ${enabled ? 'on' : 'off'}`} />
    </div>
  );
}

const TAINT_LABEL = ['Untainted', 'Local Ratified', 'Team', 'External Untrusted'];

type ReplayData = Awaited<ReturnType<typeof configApi.runReplay>>;

function BotRunsInspector({ botId }: { botId: string }) {
  const v = useVersion(`runs:${botId}`);
  const [runs, setRuns] = useState<BotRunRecord[] | null>(null);
  const [routineRuns, setRoutineRuns] = useState<RoutineRunRecord[]>([]);
  const [replay, setReplay] = useState<ReplayData | null>(null);
  const [stepIdx, setStepIdx] = useState(0);
  const [forkPrompt, setForkPrompt] = useState('');
  const [forkBusy, setForkBusy] = useState(false);
  const [replayNote, setReplayNote] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setReplay(null);
    setStepIdx(0);
    setForkPrompt('');
    setReplayNote(null);
    Promise.all([api.botRuns(botId), api.botRoutineRuns(botId)])
      .then(([r1, r2]) => {
        if (!alive) return;
        setRuns(r1.runs);
        setRoutineRuns(r2.routineRuns);
      })
      .catch(() => { if (alive) setRuns([]); });
    return () => { alive = false; };
  }, [botId, v]);

  const openReplay = async (runId: string) => {
    setReplayNote(null);
    try {
      const data = await configApi.runReplay(runId);
      setReplay(data);
      setStepIdx(Math.max(0, data.steps.length - 1));
      setForkPrompt('');
    } catch (e) {
      setReplayNote((e as Error).message);
    }
  };

  const doFork = async () => {
    if (!replay) return;
    setForkBusy(true);
    setReplayNote(null);
    const activeStep = replay.steps[stepIdx];
    const fromStepSeq = activeStep ? activeStep.seq : 0;
    try {
      const res = await configApi.forkRun(replay.run.id, {
        fromStepSeq,
        prompt: forkPrompt.trim() || undefined,
      });
      setReplayNote(`Forked new run ${res.runId.slice(-8)} from step #${fromStepSeq}.`);
      setForkPrompt('');
    } catch (e) {
      setReplayNote((e as Error).message);
    } finally {
      setForkBusy(false);
    }
  };

  const activeStep = replay?.steps[stepIdx] ?? null;
  const activeFrame = (() => {
    if (!replay?.keyframes.length) return null;
    if (!activeStep) return replay.keyframes[0];
    const exact = replay.keyframes.find((k) => k.stepSeq === activeStep.seq);
    if (exact) return exact;
    const prior = replay.keyframes.filter((k) => k.stepSeq <= activeStep.seq).sort((a, b) => b.stepSeq - a.stepSeq);
    return prior[0] ?? null;
  })();

  return (
    <div className="details__sections space-y-4">
      {replay && (
        <section className="space-y-2">
          <div className="section-label section-label--row">
            <span>DVR Replay · {replay.run.id.slice(-8)}</span>
            <button type="button" className="link-btn link-btn--small" onClick={() => setReplay(null)}>Close</button>
          </div>
          <div className="panel-card p-3 space-y-2.5 text-xs">
            {activeFrame && (
              <div className="rounded-lg overflow-hidden border border-[var(--wb-border)] bg-zinc-950">
                <img
                  src={`data:${activeFrame.mime};base64,${activeFrame.imageB64}`}
                  alt={activeFrame.caption ?? `Step ${activeFrame.stepSeq}`}
                  className="w-full max-h-44 object-contain"
                />
              </div>
            )}
            {replay.steps.length > 0 ? (
              <>
                <div className="flex items-center justify-between text-[11px] text-[var(--wb-ink-subtle)]">
                  <span>Step {stepIdx + 1} / {replay.steps.length}</span>
                  <span className="wb-pill">{activeStep?.dispatchState}</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0, replay.steps.length - 1)}
                  value={stepIdx}
                  onChange={(e) => setStepIdx(Number(e.target.value))}
                  aria-label="Scrub run steps"
                  className="w-full"
                />
                {activeStep && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <code className="font-semibold">{activeStep.toolName}</code>
                      <span className="text-[11px] text-[var(--wb-ink-subtle)]">
                        {activeStep.durationMs ? `${activeStep.durationMs}ms · ` : ''}Taint {activeStep.taintLevel}
                      </span>
                    </div>
                    <pre className="wb-code-block !max-h-28">{activeStep.argsJson}</pre>
                    {activeStep.resultOutput && (
                      <pre className="wb-code-block !max-h-28">{activeStep.resultOutput}</pre>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="text-[11px] text-[var(--wb-ink-subtle)]">No tool steps recorded; you can still fork from step 0.</div>
            )}
            {replay.canFork && (
              <div className="pt-2 border-t border-[var(--wb-border)] space-y-1.5">
                <input
                  className="text-input w-full text-xs"
                  placeholder="Optional revised instruction for forked branch…"
                  value={forkPrompt}
                  onChange={(e) => setForkPrompt(e.target.value)}
                />
                <button type="button" className="cfg-btn cfg-btn--primary w-full text-xs" disabled={forkBusy} onClick={doFork}>
                  {forkBusy ? 'Forking…' : `Fork run from step #${activeStep ? activeStep.seq : 0}`}
                </button>
              </div>
            )}
            {replayNote && <div className="text-[11px] text-[var(--wb-ink-muted)]">{replayNote}</div>}
          </div>
        </section>
      )}

      <section>
        <div className="section-label">Recent Runs</div>
        <div className="panel-card divide-y divide-[var(--wb-border)]">
          {runs === null ? (
            <div className="panel-empty">Loading runs…</div>
          ) : runs.length === 0 ? (
            <div className="panel-empty">No recorded v2 runs for this Bot yet.</div>
          ) : (
            runs.slice(0, 12).map((r) => (
              <div key={r.id} className="p-3 text-xs space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">{r.servedProvider ?? r.runtimeId} · {r.servedModel ?? 'default'}</span>
                  <div className="flex items-center gap-1.5">
                    <span className={`wb-pill ${r.status === 'completed' ? 'wb-pill--ok' : r.status === 'indeterminate' || r.status === 'failed' ? 'wb-pill--danger' : 'wb-pill--warn'}`}>
                      {r.status}
                    </span>
                    <button type="button" className="link-btn link-btn--small" onClick={() => openReplay(r.id)}>Replay</button>
                  </div>
                </div>
                <div className="text-[11px] text-[var(--wb-ink-subtle)] flex flex-wrap gap-2">
                  <span>{r.steps} step{r.steps === 1 ? '' : 's'}</span>
                  <span>·</span>
                  <span>{(r.inputTokens + r.outputTokens).toLocaleString()} tok</span>
                  {r.costUsd > 0 && <><span>·</span><span>${r.costUsd.toFixed(4)}{r.costEstimated ? ' est' : ''}</span></>}
                  <span>·</span>
                  <span>Taint: {TAINT_LABEL[r.taintLevel] ?? r.taintLevel}</span>
                </div>
                {r.error && <div className="text-[11px] text-red-600 dark:text-red-400">{r.error}</div>}
              </div>
            ))
          )}
        </div>
      </section>

      {routineRuns.length > 0 && (
        <section>
          <div className="section-label">Isolated Routine Runs</div>
          <div className="panel-card divide-y divide-[var(--wb-border)]">
            {routineRuns.slice(0, 10).map((rr) => (
              <div key={rr.id} className="p-3 text-xs space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">{rr.routineName}</span>
                  <span className={`wb-pill ${rr.status === 'completed' ? 'wb-pill--ok' : 'wb-pill--warn'}`}>{rr.status}</span>
                </div>
                {rr.summary && <div className="text-[11px] text-[var(--wb-ink-muted)] line-clamp-3">{rr.summary}</div>}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

/**
 * Resizable Right Workbench Pane (Phase 2A Hybrid Own-UI):
 * Switches cleanly between Activity/Screen + Engine Routing, Runs/Routine Inspector, Tasks, and Artifacts/Library.
 */
export function DetailsPanel() {
  const bot = useSelectedBot();
  const routines = useStore((s) => (bot ? s.routines[bot.id] : undefined));
  const computer = useStore((s) => s.computer);
  const connectionsVersion = useStore((s) => s.connectionsVersion);
  const viewerOpen = useStore((s) => s.viewerOpen);
  const workbenchWidth = useStore((s) => s.workbenchWidth);
  const set = useStore((s) => s.set);
  const activeMatter = useActiveMatter();
  const legalProfile = useLegalStore((s) => s.profile);
  const [tab, setTab] = useState<'activity' | 'runs' | 'tasks' | 'library' | 'legal'>('activity');
  const [dragging, setDragging] = useState(false);
  const [hideSuggested, setHideSuggested] = useState(() => lsGet('hideSuggested') === '1');
  const [appsState, setAppsState] = useState<{ configured: boolean; connected: string[] }>({ configured: false, connected: [] });
  const panelRef = useRef<HTMLElement>(null);
  const startRef = useRef<{ x: number; w: number } | null>(null);

  useEffect(() => {
    if (bot?.kind === 'room' && tab === 'runs') {
      setTab('activity');
    }
  }, [bot?.kind, tab]);

  const prevMatterIdRef = useRef<string | null>(activeMatter?.id ?? null);
  useEffect(() => {
    const curId = activeMatter?.id ?? null;
    if (!curId && tab === 'legal') {
      setTab('activity');
    } else if (curId && curId !== prevMatterIdRef.current) {
      setTab('legal');
    }
    prevMatterIdRef.current = curId;
  }, [activeMatter?.id, tab]);

  useEffect(() => {
    let alive = true;
    configApi.connectedApps()
      .then((r) => {
        if (!alive) return;
        setAppsState({
          configured: r.configured === true,
          connected: r.connected ?? [],
        });
      })
      .catch(() => {
        if (alive) setAppsState({ configured: false, connected: [] });
      });
    return () => { alive = false; };
  }, [connectionsVersion]);

  useEffect(() => {
    if (!dragging) return;
    const prevSelect = document.body.style.userSelect;
    document.body.style.userSelect = 'none';
    const appEl = panelRef.current?.closest('.app') as HTMLElement | null;
    let latest = startRef.current?.w ?? useStore.getState().workbenchWidth;
    const onMove = (e: PointerEvent) => {
      if (!startRef.current) return;
      const sidebarEl = appEl?.querySelector('.sidebar') as HTMLElement | null;
      const sidebarW = sidebarEl?.getBoundingClientRect().width ?? 272;
      const maxW = appEl ? Math.max(280, Math.min(720, appEl.clientWidth - sidebarW - 280)) : 720;
      const next = Math.max(280, Math.min(maxW, Math.round(startRef.current.w + (startRef.current.x - e.clientX))));
      latest = next;
      if (appEl) appEl.style.setProperty('--workbench-w', `${next}px`);
    };
    const onUp = () => {
      setDragging(false);
      startRef.current = null;
      set({ workbenchWidth: latest });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      document.body.style.userSelect = prevSelect;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [dragging, set]);

  if (!bot) return null;

  const openComputer = (mode: ScreenMode) => set({ viewerOpen: true, viewerMode: mode, viewerHint: null });
  const addSlack = async () => {
    const popup = openPopup('about:blank');
    try {
      const { redirectUrl } = await api.connect('slack');
      navigateOAuthPopup(popup, redirectUrl);
    } catch {
      popup?.close();
    }
  };

  const tier = bot.computeTier ?? 'headless';
  const showCdp = bot.kind !== 'room' && tier === 'browser';
  const showVnc = bot.kind !== 'room' && tier === 'desktop';

  return (
    <aside ref={panelRef} className="details" style={botVars(bot.avatarColor)} aria-label="Workbench panel">
      <div
        className={`wb-resize-handle${dragging ? ' is-dragging' : ''}`}
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="Resize workbench panel"
        aria-valuemin={280}
        aria-valuemax={720}
        aria-valuenow={workbenchWidth}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') {
            e.preventDefault();
            set({ workbenchWidth: Math.min(720, workbenchWidth + 24) });
          } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            set({ workbenchWidth: Math.max(280, workbenchWidth - 24) });
          } else if (e.key === 'Home') {
            e.preventDefault();
            set({ workbenchWidth: 720 });
          } else if (e.key === 'End') {
            e.preventDefault();
            set({ workbenchWidth: 280 });
          }
        }}
        onPointerDown={(e) => {
          e.preventDefault();
          const actualW = panelRef.current?.getBoundingClientRect().width || workbenchWidth;
          startRef.current = { x: e.clientX, w: actualW };
          setDragging(true);
        }}
      />
      <div className="details__top">
        <button type="button" className="icon-btn icon-btn--bordered details__gear" onClick={() => useConfigUI.getState().openBotSettings(bot.id)} aria-label="Bot settings" title="Bot settings">
          <Glyph name="gear" size={16} opacity={0.7} />
        </button>
        <button type="button" className="icon-btn icon-btn--bordered" onClick={() => set({ detailsOpen: false })} aria-label="Close workbench">
          <Icon name="close" opacity={0.92} />
        </button>
      </div>
      <div className="details__scroll">
        {bot.kind === 'room' ? (
          <div className="details__identity">
            <BotAvatarFor bot={bot} size={64} />
            <div className="details__name" title={displayName(bot)}>{displayName(bot)}</div>
          </div>
        ) : showCdp ? (
          <div className="details__hero space-y-2">
            <Suspense fallback={<div className="panel-card p-3 text-xs text-[var(--wb-ink-subtle)]">Loading browser viewport…</div>}>
              <CdpScreen key={bot.id} bot={bot} paused={viewerOpen} />
            </Suspense>
            <div className="details__who">
              <BotAvatarFor bot={bot} size={32} />
              <div className="details__who-text">
                <div className="details__who-head">
                  <span className="details__who-name" title={displayName(bot)}>{displayName(bot)}</span>
                  {bot.model && <span className="details__model">{bot.model}</span>}
                </div>
                <div className="details__who-sub">Tier 2 · Chromium CDP (~300 MB)</div>
              </div>
              <button type="button" className="btn btn--sm btn--secondary details__open" onClick={() => openComputer('watch')}>Open</button>
            </div>
          </div>
        ) : showVnc ? (
          <div className="details__hero">
            <Suspense fallback={<div className="panel-card p-3 text-xs text-[var(--wb-ink-subtle)]">Loading desktop viewport…</div>}>
              <ComputerScreen key={bot.id} bot={bot} variant="panel" paused={viewerOpen} onExpand={openComputer} />
            </Suspense>
            <div className="details__who">
              <BotAvatarFor bot={bot} size={36} />
              <div className="details__who-text">
                <div className="details__who-head">
                  <span className="details__who-name" title={displayName(bot)}>{displayName(bot)}</span>
                  {bot.model && <span className="details__model" title={bot.provider ? `${bot.provider} · ${bot.model}` : bot.model}>{bot.model}</span>}
                </div>
                <div className="details__who-sub">Tier 3 · Full X11 Desktop · {computerStatusText(computer).toLowerCase()}</div>
              </div>
              <button type="button" className="btn btn--sm btn--secondary details__open" onClick={() => openComputer('watch')}>Open</button>
            </div>
          </div>
        ) : (
          <div className="details__who px-4 pt-2 pb-1">
            <BotAvatarFor bot={bot} size={36} />
            <div className="details__who-text">
              <div className="details__who-head">
                <span className="details__who-name" title={displayName(bot)}>{displayName(bot)}</span>
                {bot.model && <span className="details__model">{bot.model}</span>}
              </div>
              <div className="details__who-sub flex items-center gap-1.5">
                <span className="wb-pill">Tier 1 · Headless (0 MB)</span>
                {bot.contextWindow ? (
                  <span className="text-[11px] text-[var(--wb-ink-subtle)]">
                    {Math.min(100, Math.round(((bot.contextUsedTokens ?? 0) / bot.contextWindow) * 100))}% ctx
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        )}

        <div className="details__tabs">
          <div className="segmented" role="tablist" aria-label="Workbench sections">
            <button type="button" role="tab" aria-selected={tab === 'activity'} className={tab === 'activity' ? 'is-active' : ''} onClick={() => setTab('activity')}>Workbench</button>
            {bot.kind !== 'room' && <button type="button" role="tab" aria-selected={tab === 'runs'} className={tab === 'runs' ? 'is-active' : ''} onClick={() => setTab('runs')}>Runs</button>}
            <button type="button" role="tab" aria-selected={tab === 'tasks'} className={tab === 'tasks' ? 'is-active' : ''} onClick={() => setTab('tasks')}>Tasks</button>
            <button type="button" role="tab" aria-selected={tab === 'library'} className={tab === 'library' ? 'is-active' : ''} onClick={() => setTab('library')}>Artifacts</button>
            {activeMatter && (
              <button type="button" role="tab" aria-selected={tab === 'legal'} className={tab === 'legal' ? 'is-active' : ''} onClick={() => setTab('legal')}>Legal</button>
            )}
          </div>
        </div>

        {tab === 'activity' ? (
          <div className="details__sections">
            <section>
              <div className="section-label section-label--row">
                <span>Upcoming</span>
                <button type="button" className="link-btn link-btn--small" onClick={() => useConfigUI.getState().openBotSettings(bot.id, 'routines')}>Manage</button>
              </div>
              <div className="panel-card">
                {routines?.length ? routines.map((r) => <RoutineRow key={r.id} r={r} />) : (
                  <div className="panel-empty">Nothing scheduled. Try asking in chat, for example “send me a summary every weekday at 8am”.</div>
                )}
              </div>
            </section>
            {bot.kind === 'room' && (
              <section>
                <div className="section-label">Members</div>
                <MembersCard room={bot} />
              </section>
            )}
            {bot.kind !== 'room' && appsState.configured && !appsState.connected.includes('slack') && !hideSuggested && (
              <section>
                <div className="section-label section-label--row">
                  <span>Suggested</span>
                  <button type="button" className="link-btn link-btn--small" onClick={() => { setHideSuggested(true); lsSet('hideSuggested', '1'); }}>Hide</button>
                </div>
                <div className="panel-card">
                  <button type="button" className="panel-row panel-row--link" onClick={addSlack}>
                    <span className="panel-row__glyph"><Icon name="slack" size={16} /></span>
                    <span className="panel-row__title" style={{ flex: 1 }}>Add to Slack</span>
                    <Icon name="chev_right" size={12} opacity={0.56} />
                  </button>
                </div>
              </section>
            )}
            {bot.kind !== 'room' && (
              <>
                <section>
                  <div className="section-label">Model &amp; Compute</div>
                  <EngineSettings bot={bot} />
                </section>
                <section>
                  <div className="section-label">Voice chat</div>
                  <VoiceSettings bot={bot} />
                </section>
              </>
            )}
          </div>
        ) : tab === 'runs' && bot.kind !== 'room' ? (
          <BotRunsInspector key={bot.id} botId={bot.id} />
        ) : tab === 'tasks' ? (
          <BotTasks bot={bot} />
        ) : tab === 'legal' && activeMatter ? (
          <LegalDetailsTabs
            matter={activeMatter}
            workspaceMode={legalProfile?.workspaceMode ?? activeMatter.workspaceMode ?? 'lawyer'}
            onOpenCreateMatter={() => useLegalStore.getState().setCreateMatterOpen(true)}
          />
        ) : (
          <LibraryTab bot={bot} />
        )}
      </div>
    </aside>
  );
}
