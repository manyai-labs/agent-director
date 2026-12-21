import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DelegationRecord } from '@shared/types';
import { api, type AttentionPayload } from '../../lib/api';
import { configApi, type FleetHealthResponse } from '../../lib/configApi';
import { useConfigUI, useVersion } from '../../configStore';
import { useStore } from '../../store';
import { Glyph } from './glyphs';
import { Icon } from '../Icon';
import { StandupPanel } from './StandupPanel';
import { sortTasks, TaskRow } from './TasksWidgets';
import './ui';

type ViewTab = 'attention' | 'tasks' | 'fleet';
type Filter = 'all' | 'open' | 'done';

/**
 * Unified Attention & Tasks Inbox (Phase 2A):
 * Combines pending Approvals, Crash Recovery alerts, Ali Memory Studio ratification cards
 * (beliefs, contradictions, SKILL.md diffs, Morning Digest + one-click link to Ali Memory /dashboard),
 * and multi-bot Tasks in one monochrome inbox.
 */
export function TasksView() {
  const bots = useStore((s) => s.bots);
  const v = useVersion('tasks');
  const [tab, setTab] = useState<ViewTab>('attention');
  const [filter, setFilter] = useState<Filter>('open');
  const [attention, setAttention] = useState<AttentionPayload | null>(null);
  const [standupOpen, setStandupOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [botScopedById, setBotScopedById] = useState<Record<string, boolean>>({});
  const [beliefForm, setBeliefForm] = useState<{ id: string; kind: 'edit' | 'supersede'; statement: string; reason: string } | null>(null);
  const [briefBotId, setBriefBotId] = useState('');
  const [briefSection, setBriefSection] = useState<'overview' | 'decisions' | 'active_work'>('decisions');
  const [briefStatement, setBriefStatement] = useState('');
  const [briefNotice, setBriefNotice] = useState<string | null>(null);
  const [fleet, setFleet] = useState<FleetHealthResponse | null>(null);
  const [delegations, setDelegations] = useState<DelegationRecord[]>([]);
  const [fleetNotice, setFleetNotice] = useState<string | null>(null);

  const loadAttention = useCallback(() => {
    api.attention().then(setAttention).catch((e) => setError((e as Error).message));
    configApi.fleetHealth(7).then(setFleet).catch(() => {});
    configApi.delegations().then((r) => setDelegations(r.delegations ?? [])).catch(() => {});
  }, []);

  useEffect(() => { loadAttention(); }, [loadAttention, v]);

  const byId = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const defaultBotId = useMemo(() => (bots.find((b) => b.isPrimary) ?? bots[0])?.id ?? 'default', [bots]);
  useEffect(() => {
    if (!briefBotId && defaultBotId) setBriefBotId(defaultBotId);
  }, [briefBotId, defaultBotId]);
  const tasks = attention?.tasks ?? null;
  const counts = useMemo(
    () => {
      const memTotal = Math.max(
        attention?.memoryInbox.counts.total ?? 0,
        (attention?.memoryInbox.beliefs.length ?? 0) +
          (attention?.memoryInbox.contradictions.length ?? 0) +
          (attention?.memoryInbox.skillDrafts.length ?? 0),
      );
      return {
        open: tasks?.filter((t) => t.state !== 'done').length ?? 0,
        done: tasks?.filter((t) => t.state === 'done').length ?? 0,
        attention:
          (attention?.approvals.length ?? 0) +
          (attention?.indeterminateRuns.length ?? 0) +
          memTotal,
      };
    },
    [tasks, attention],
  );
  const shown = useMemo(
    () => sortTasks((tasks ?? []).filter((t) => filter === 'all' || (filter === 'done' ? t.state === 'done' : t.state !== 'done'))),
    [tasks, filter],
  );

  const jumpToBot = (botId: string) => {
    useStore.getState().selectBot(botId);
    useConfigUI.getState().setView('chat');
  };

  const quickApprove = async (id: string, decision: 'allow' | 'always' | 'deny', botScoped?: boolean) => {
    setBusyKey(id); setError(null);
    try {
      await api.approve(id, decision, decision === 'always' ? { botScoped: botScoped ?? true } : undefined);
      loadAttention();
    } catch (e) { setError((e as Error).message); }
    finally { setBusyKey(null); }
  };

  const recoverRun = async (runId: string, action: 'verify' | 'retry') => {
    setBusyKey(`${runId}:${action}`); setError(null);
    try { await api.recoverRun(runId, action); loadAttention(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusyKey(null); }
  };

  const runMemoryAction = async (action: string, payload: Record<string, unknown>, key: string): Promise<boolean> => {
    setBusyKey(key); setError(null);
    try { await api.memoryStudioAction(action, payload); loadAttention(); return true; }
    catch (e) { setError((e as Error).message); return false; }
    finally { setBusyKey(null); }
  };

  const submitBeliefForm = async (b: any) => {
    if (!beliefForm || beliefForm.id !== b.id) return;
    const statement = beliefForm.statement.trim();
    if (!statement) return;
    const project = typeof b.project === 'string' && b.project.trim()
      ? b.project.trim()
      : `bothq:bot:${b.botId ?? b.bot_id ?? defaultBotId}`;
    const compartment = typeof b.compartment === 'string' && b.compartment.trim() ? b.compartment.trim() : 'engineering';
    const ok = beliefForm.kind === 'edit'
      ? await runMemoryAction('edit_belief', {
          id: b.id,
          project,
          compartment,
          statement,
          confirmedByUser: true,
        }, `${b.id}:edit`)
      : await runMemoryAction('supersede_belief', {
          id: b.id,
          project,
          compartment,
          statement,
          ...(beliefForm.reason.trim() ? { reason: beliefForm.reason.trim() } : {}),
          confirmedByUser: true,
        }, `${b.id}:supersede`);
    if (ok) setBeliefForm(null);
  };

  const submitBriefLock = async (e: React.FormEvent) => {
    e.preventDefault();
    const section = briefSection;
    const statement = briefStatement.trim();
    if (!section || !statement) return;
    setBriefNotice(null);
    const targetBotId = briefBotId || defaultBotId;
    const ok = await runMemoryAction('lock_brief_section', {
      project: `bothq:bot:${targetBotId}`,
      compartment: 'engineering',
      section,
      lines: [statement],
      locked: true,
      confirmedByUser: true,
    }, 'lock_brief_section');
    if (ok) {
      setBriefStatement('');
      setBriefNotice(`Locked brief section "${section}".`);
    }
  };

  const syncDirectoryNow = async () => {
    setBusyKey('fleet:sync');
    setError(null);
    setFleetNotice(null);
    try {
      const res = await configApi.syncCatalog({ maxPages: 3 });
      setFleetNotice(
        res.ok
          ? `Synced ${res.synced} remote + ${res.localSynced} local template(s).`
          : `Directory sync note: ${res.error || 'offline — using cached catalog.'}`,
      );
      loadAttention();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const applyFleetUpdate = async (botId: string, botName: string) => {
    setBusyKey(`fleet:upgrade:${botId}`);
    setError(null);
    setFleetNotice(null);
    try {
      const res = await configApi.applyCatalogUpdate(botId);
      if (!res.ok || !res.bot) {
        setError(res.error || 'Failed to apply template upgrade.');
      } else {
        useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === res.bot!.id ? res.bot! : b)) }));
        setFleetNotice(`Upgraded ${botName} to ${res.applied?.version ?? 'latest template'}.`);
        loadAttention();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyKey(null);
    }
  };

  const mem = attention?.memoryInbox;

  return (
    <main className="chat tasks-view">
      <header className="tasks-view__header flex-wrap gap-2">
        <div className="flex items-center gap-3">
          <button
            type="button"
            className="icon-btn icon-btn--bordered mobile-menu-btn"
            onClick={() => useStore.getState().set({ mobileSidebarOpen: true })}
            aria-label="Open navigation"
          >
            <Icon name="sidebar" opacity={0.66} />
          </button>
          <div className="tasks-view__title">Attention &amp; Tasks</div>
          <div className="segmented" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'attention'} className={tab === 'attention' ? 'is-active' : ''} onClick={() => setTab('attention')}>
              Attention{counts.attention ? ` ${counts.attention}` : ''}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'tasks'} className={tab === 'tasks' ? 'is-active' : ''} onClick={() => setTab('tasks')}>
              Tasks{counts.open ? ` ${counts.open}` : ''}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'fleet'} className={tab === 'fleet' ? 'is-active' : ''} onClick={() => setTab('fleet')}>
              Fleet{fleet?.summary.circuitBrokenRoutines ? ` · ${fleet.summary.circuitBrokenRoutines}!` : ''}
            </button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="cfg-btn cfg-btn--primary text-xs" onClick={() => setStandupOpen((o) => !o)}>
            {standupOpen ? 'Hide Standup' : 'Morning Standup'}
          </button>
          {mem?.dashboardUrl && (
            <a href={mem.dashboardUrl} target="_blank" rel="noreferrer" className="cfg-btn cfg-btn--secondary no-underline text-xs">
              Open Ali Memory Studio ↗
            </a>
          )}
          {tab === 'tasks' && (
            <div className="segmented" role="tablist" aria-label="Filter tasks">
              {([['open', `In progress${counts.open ? ` ${counts.open}` : ''}`], ['done', 'Done'], ['all', 'All']] as [Filter, string][]).map(([f, label]) => (
                <button key={f} type="button" role="tab" aria-selected={filter === f} className={filter === f ? 'is-active' : ''} onClick={() => setFilter(f)}>{label}</button>
              ))}
            </div>
          )}
        </div>
      </header>

      <div className="tasks-view__scroll">
        <div className="tasks-view__inner space-y-6">
          {error && <div className="cfg-error">{error}</div>}


          {standupOpen && <StandupPanel onRefreshAttention={loadAttention} onError={setError} />}

          {tab === 'attention' ? (
            !attention ? (
              <div className="cfg-empty">Loading inbox…</div>
            ) : (
              <>
                {/* 1. Pending Approvals */}
                <section className="space-y-2">
                  <div className="text-xs font-semibold uppercase tracking-wide text-[var(--wb-ink-subtle)]">
                    Pending Approvals ({attention.approvals.length})
                  </div>
                  {attention.approvals.length === 0 ? (
                    <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] px-4 py-3 text-xs text-[var(--wb-ink-subtle)]">
                      No approvals waiting right now.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {attention.approvals.map((ap) => {
                        const botScoped = botScopedById[ap.id] ?? true;
                        return (
                          <div key={ap.id} className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3.5 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 text-sm font-medium flex-wrap">
                                <span>{ap.botName}</span>
                                <span className="wb-pill">{ap.category}</span>
                                <code className="text-xs">{ap.tool}</code>
                              </div>
                              <button type="button" className="link-btn link-btn--small" onClick={() => jumpToBot(ap.botId)}>Open chat</button>
                            </div>
                            {ap.fullArgsJson && <pre className="wb-code-block !max-h-36">{ap.fullArgsJson}</pre>}
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <label className="flex items-center gap-2 text-[11px] text-[var(--wb-ink-subtle)] cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={botScoped}
                                  onChange={(e) => setBotScopedById((prev) => ({ ...prev, [ap.id]: e.target.checked }))}
                                />
                                <span>Scope Always allow to this Bot only</span>
                              </label>
                              <div className="flex flex-wrap items-center gap-2">
                                <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busyKey === ap.id} onClick={() => quickApprove(ap.id, 'deny')}>Deny</button>
                                <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busyKey === ap.id} onClick={() => quickApprove(ap.id, 'always', botScoped)}>Always allow</button>
                                <button type="button" className="cfg-btn cfg-btn--primary" disabled={busyKey === ap.id} onClick={() => quickApprove(ap.id, 'allow')}>Allow once</button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* 2. Indeterminate Crash Recovery */}
                {attention.indeterminateRuns.length > 0 && (
                  <section className="space-y-2">
                    <div className="text-xs font-semibold uppercase tracking-wide text-red-600 dark:text-red-400">
                      Interrupted Actions to Verify ({attention.indeterminateRuns.length})
                    </div>
                    {attention.indeterminateRuns.map((run) => (
                      <div key={run.id} className="rounded-xl border border-red-500/30 bg-red-500/5 p-3.5 flex flex-wrap items-center justify-between gap-3">
                        <div className="text-xs space-y-1 min-w-0 flex-1">
                          <div className="font-semibold">{run.botName}</div>
                          <div>{run.error || 'Server restarted mid-execution.'}</div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => jumpToBot(run.botId)}>Inspect</button>
                          <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busyKey === `${run.id}:verify` || busyKey === `${run.id}:retry`} onClick={() => recoverRun(run.id, 'verify')}>
                            {busyKey === `${run.id}:verify` ? 'Verifying…' : 'Mark verified'}
                          </button>
                          <button type="button" className="cfg-btn cfg-btn--primary" disabled={busyKey === `${run.id}:verify` || busyKey === `${run.id}:retry`} onClick={() => recoverRun(run.id, 'retry')}>
                            {busyKey === `${run.id}:retry` ? 'Retrying…' : 'Retry'}
                          </button>
                        </div>
                      </div>
                    ))}
                  </section>
                )}

                {/* 3. Ali Memory Morning Digest & Ratification Queue */}
                <section className="space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="text-xs font-semibold uppercase tracking-wide text-[var(--wb-ink-subtle)]">
                      Ali Memory Cortex &amp; Skill Evolution
                    </div>
                    {mem?.dashboardUrl && (
                      <a href={mem.dashboardUrl} target="_blank" rel="noreferrer" className="link-btn link-btn--small">Full Studio Cockpit ↗</a>
                    )}
                  </div>

                  {!mem?.available ? (
                    <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] px-4 py-3 text-xs text-[var(--wb-ink-subtle)]">
                      Running on embedded SQLite memory fallback. Configure <code>ALI_MEMORY_URL</code> + <code>ALI_MEMORY_RO_TOKEN</code> / <code>ALI_MEMORY_RW_TOKEN</code> to enable bi-temporal memory beliefs, Contradiction Radar, Morning Digests, and self-evolving skill diffs.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {mem.morningDigest && (
                        <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3.5 space-y-1.5">
                          <div className="text-xs font-semibold">Morning Digest</div>
                          <div className="text-xs whitespace-pre-wrap text-[var(--wb-ink-muted)]">
                            {typeof mem.morningDigest === 'string'
                              ? mem.morningDigest
                              : String(mem.morningDigest.summary_markdown ?? mem.morningDigest.summary ?? mem.morningDigest.rendered ?? JSON.stringify(mem.morningDigest, null, 2))}
                          </div>
                        </div>
                      )}

                      {mem.beliefs.map((b: any) => {
                        const editingThis = beliefForm?.id === b.id;
                        const currentStatement = String(b.statement ?? b.text ?? '');
                        return (
                          <div key={b.id} className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3.5 space-y-2">
                            <div className="flex items-center gap-2 text-xs font-semibold flex-wrap">
                              <span className="wb-pill">Working Belief</span>
                              {b.compartment && <span className="wb-pill">{b.compartment}</span>}
                              <span>{b.project || 'engineering'}</span>
                            </div>
                            <div className="text-xs">{currentStatement}</div>
                            {editingThis && beliefForm ? (
                              <div className="space-y-2 pt-1 border-t border-[var(--wb-border)]">
                                <label className="block space-y-1">
                                  <span className="text-[11px] text-[var(--wb-ink-subtle)]">
                                    {beliefForm.kind === 'edit' ? 'Updated belief statement' : 'Replacement belief statement'}
                                  </span>
                                  <textarea
                                    rows={2}
                                    maxLength={1200}
                                    className="text-input cfg-textarea w-full text-xs"
                                    value={beliefForm.statement}
                                    onChange={(e) => setBeliefForm({ ...beliefForm, statement: e.target.value })}
                                  />
                                </label>
                                {beliefForm.kind === 'supersede' && (
                                  <label className="block space-y-1">
                                    <span className="text-[11px] text-[var(--wb-ink-subtle)]">Reason for superseding</span>
                                    <input
                                      type="text"
                                      maxLength={500}
                                      className="text-input w-full text-xs"
                                      placeholder="Why this belief is being superseded"
                                      value={beliefForm.reason}
                                      onChange={(e) => setBeliefForm({ ...beliefForm, reason: e.target.value })}
                                    />
                                  </label>
                                )}
                                <div className="flex justify-end gap-2">
                                  <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setBeliefForm(null)}>Cancel</button>
                                  <button
                                    type="button"
                                    className="cfg-btn cfg-btn--primary"
                                    disabled={!beliefForm.statement.trim() || busyKey === `${b.id}:edit` || busyKey === `${b.id}:supersede`}
                                    onClick={() => submitBeliefForm(b)}
                                  >
                                    {beliefForm.kind === 'edit' ? 'Save edit' : 'Confirm supersede'}
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex flex-wrap justify-end gap-2">
                                <button
                                  type="button"
                                  className="cfg-btn cfg-btn--secondary"
                                  disabled={busyKey === b.id}
                                  onClick={() => setBeliefForm({ id: b.id, kind: 'edit', statement: currentStatement, reason: '' })}
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  className="cfg-btn cfg-btn--secondary"
                                  disabled={busyKey === b.id}
                                  onClick={() => setBeliefForm({ id: b.id, kind: 'supersede', statement: currentStatement, reason: '' })}
                                >
                                  Supersede
                                </button>
                                <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busyKey === b.id} onClick={() => runMemoryAction('reject_belief', { id: b.id }, b.id)}>Reject</button>
                                <button type="button" className="cfg-btn cfg-btn--primary" disabled={busyKey === b.id} onClick={() => runMemoryAction('approve_belief', { id: b.id }, b.id)}>Approve</button>
                              </div>
                            )}
                          </div>
                        );
                      })}

                      {(mem.contradictions ?? []).map((c: any) => (
                        <div key={c.id} className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-3.5 space-y-2">
                          <div className="flex items-center gap-2 text-xs font-semibold">
                            <span className="wb-pill wb-pill--warn">Contradiction</span>
                            {c.compartment && <span className="wb-pill">{c.compartment}</span>}
                            <span>{c.topic || c.title || c.project || 'memory conflict'}</span>
                          </div>
                          {(c.statement || c.summary || c.description) && (
                            <div className="text-xs">{c.statement || c.summary || c.description}</div>
                          )}
                          {(c.fact_a || c.fact_b || c.claim_a || c.claim_b || c.existing || c.incoming) && (
                            <div className="grid gap-1.5 text-[11px] text-[var(--wb-ink-muted)] sm:grid-cols-2">
                              {(c.fact_a || c.claim_a || c.existing) && (
                                <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] p-2">
                                  <div className="font-semibold text-[10px] uppercase text-[var(--wb-ink-subtle)]">Existing</div>
                                  <div>{String(c.fact_a ?? c.claim_a ?? c.existing)}</div>
                                </div>
                              )}
                              {(c.fact_b || c.claim_b || c.incoming) && (
                                <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] p-2">
                                  <div className="font-semibold text-[10px] uppercase text-[var(--wb-ink-subtle)]">Conflicting</div>
                                  <div>{String(c.fact_b ?? c.claim_b ?? c.incoming)}</div>
                                </div>
                              )}
                            </div>
                          )}
                          <div className="flex justify-end gap-2">
                            <button
                              type="button"
                              className="cfg-btn cfg-btn--secondary"
                              disabled={busyKey === c.id}
                              onClick={() => runMemoryAction('resolve_contradiction', { id: c.id, compartment: c.compartment, resolution: 'dismissed', confirmedByUser: true }, c.id)}
                            >
                              Dismiss
                            </button>
                            <button
                              type="button"
                              className="cfg-btn cfg-btn--primary"
                              disabled={busyKey === c.id}
                              onClick={() => runMemoryAction('resolve_contradiction', { id: c.id, compartment: c.compartment, resolution: 'resolved', confirmedByUser: true }, c.id)}
                            >
                              Mark resolved
                            </button>
                          </div>
                        </div>
                      ))}

                      {mem.skillDrafts.map((d: any) => (
                        <div key={d.id} className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3.5 space-y-2">
                          <div className="flex items-center gap-2 text-xs font-semibold">
                            <span className="wb-pill wb-pill--ok">Skill Diff Draft</span>
                            <span>{d.skill_name || d.name || d.id}</span>
                          </div>
                          {(d.diff_text || d.diff) && <pre className="wb-code-block">{d.diff_text ?? d.diff}</pre>}
                          <div className="flex justify-end gap-2">
                            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busyKey === d.id} onClick={() => runMemoryAction('reject_skill_draft', { id: d.id }, d.id)}>Reject</button>
                            <button
                              type="button"
                              className="cfg-btn cfg-btn--primary"
                              disabled={busyKey === d.id}
                              onClick={() => runMemoryAction('apply_skill_draft', {
                                id: d.id,
                                ...(d.project ? { project: d.project } : {}),
                                ...(d.skill_name || d.name || d.title ? { skill_name: d.skill_name || d.name || d.title } : {}),
                                ...(d.description ? { description: d.description } : {}),
                                ...(d.body || d.content || d.skill_body ? { body: d.body || d.content || d.skill_body } : {}),
                                ...(d.diff_text || d.diff ? { diff_text: d.diff_text ?? d.diff } : {}),
                              }, d.id)}
                            >
                              Apply Skill Diff
                            </button>
                          </div>
                        </div>
                      ))}

                      {mem.beliefs.length === 0 && mem.skillDrafts.length === 0 && mem.contradictions.length === 0 && !mem.morningDigest && (
                        <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] px-4 py-3 text-xs text-[var(--wb-ink-subtle)]">
                          Ali Memory inbox is clear — nothing waiting for ratification.
                        </div>
                      )}

                      <form onSubmit={submitBriefLock} className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3.5 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-xs font-semibold">Lock Brief Section</div>
                          {bots.length > 0 && (
                            <select
                              aria-label="Brief target Bot"
                              className="text-input w-auto h-[28px] py-0 px-2 text-xs"
                              value={briefBotId || defaultBotId}
                              onChange={(e) => setBriefBotId(e.target.value)}
                            >
                              {bots.filter((b) => b.kind !== 'room').map((b) => (
                                <option key={b.id} value={b.id}>{b.name}</option>
                              ))}
                            </select>
                          )}
                        </div>
                        <div className="grid gap-2 sm:grid-cols-2">
                          <select
                            className="text-input w-full text-xs"
                            aria-label="Brief section"
                            value={briefSection}
                            onChange={(e) => setBriefSection(e.target.value as 'overview' | 'decisions' | 'active_work')}
                          >
                            <option value="overview">overview</option>
                            <option value="decisions">decisions</option>
                            <option value="active_work">active_work</option>
                          </select>
                          <input
                            type="text"
                            maxLength={1200}
                            className="text-input w-full text-xs"
                            placeholder="Locked statement"
                            aria-label="Brief statement"
                            value={briefStatement}
                            onChange={(e) => setBriefStatement(e.target.value)}
                          />
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] text-[var(--wb-ink-subtle)]">
                            {briefNotice ?? 'Pins an authoritative fact in the project brief.'}
                          </span>
                          <button
                            type="submit"
                            className="cfg-btn cfg-btn--secondary"
                            disabled={!briefSection.trim() || !briefStatement.trim() || busyKey === 'lock_brief_section'}
                          >
                            {busyKey === 'lock_brief_section' ? 'Locking…' : 'Lock Brief Section'}
                          </button>
                        </div>
                      </form>
                    </div>
                  )}
                </section>
              </>
            )
          ) : tab === 'fleet' ? (
            !fleet ? (
              <div className="cfg-empty">Loading fleet health…</div>
            ) : (
              <div className="space-y-5">
                <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 flex flex-wrap items-center justify-between gap-2 text-xs" data-testid="fleet-catalog-bar">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-[var(--wb-ink)]">BotDirectory Auto-Sync</span>
                    <span className="text-[var(--wb-ink-subtle)]">
                      {fleet.summary.lastCatalogSyncAt
                        ? `Last synced ${new Date(fleet.summary.lastCatalogSyncAt).toLocaleString()}`
                        : 'Daily background sync active (starter cache ready)'}
                    </span>
                    {(fleet.summary.availableCatalogUpdates ?? 0) > 0 && (
                      <span className="wb-pill wb-pill--warn">
                        {fleet.summary.availableCatalogUpdates} template update{fleet.summary.availableCatalogUpdates === 1 ? '' : 's'} available
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="cfg-btn cfg-btn--secondary text-xs"
                    disabled={busyKey === 'fleet:sync'}
                    onClick={syncDirectoryNow}
                  >
                    {busyKey === 'fleet:sync' ? 'Syncing…' : 'Sync Directory Now'}
                  </button>
                </div>
                {fleetNotice && (
                  <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
                    {fleetNotice}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3">
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">Active Teammates</div>
                    <div className="text-lg font-semibold text-[var(--wb-ink)]">{fleet.summary.totalBots}</div>
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">{fleet.summary.verifiedBots} verified</div>
                  </div>
                  <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3">
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">Today’s Spend</div>
                    <div className="text-lg font-semibold text-[var(--wb-ink)]">${fleet.summary.totalTodayUsd.toFixed(2)}</div>
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">across all bots</div>
                  </div>
                  <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3">
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">Circuit-Broken Routines</div>
                    <div className="text-lg font-semibold text-[var(--wb-ink)]">{fleet.summary.circuitBrokenRoutines}</div>
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">{fleet.summary.degradedBots} degraded bot(s)</div>
                  </div>
                  <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3">
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">Active Delegations</div>
                    <div className="text-lg font-semibold text-[var(--wb-ink)]">{fleet.summary.activeDelegations}</div>
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">{delegations.length} recent total</div>
                  </div>
                </div>

                <section className="space-y-2">
                  <div className="text-xs font-semibold uppercase tracking-wide text-[var(--wb-ink-subtle)]">
                    Teammate Reliability Scorecards (7d)
                  </div>
                  <div className="space-y-2">
                    {fleet.scorecards.map((sc) => (
                      <div key={sc.botId} className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3.5 flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0 space-y-0.5">
                          <div className="text-sm font-semibold text-[var(--wb-ink)] flex items-center gap-2 flex-wrap">
                            <span>{sc.botName}</span>
                            {sc.role && <span className="text-xs font-normal text-[var(--wb-ink-subtle)]">{sc.role}</span>}
                            <span className={`wb-pill ${sc.healthTier === 'verified' || sc.healthTier === 'healthy' ? 'wb-pill--ok' : sc.healthTier === 'degraded' ? 'wb-pill--warn' : ''}`}>
                              {sc.healthTier}
                            </span>
                            {sc.catalogUpdateAvailable && (
                              <span className="wb-pill wb-pill--warn">Update available</span>
                            )}
                            {sc.circuitBrokenRoutines > 0 && (
                              <span className="wb-pill wb-pill--warn">{sc.circuitBrokenRoutines} circuit-broken</span>
                            )}
                          </div>
                          <div className="text-xs text-[var(--wb-ink-subtle)]">
                            Runs: <strong>{sc.completedRuns}/{sc.totalRuns}</strong> ({sc.passRate}%) · Median: <strong>${sc.medianCostUsd.toFixed(4)}</strong> · Today: <strong>${sc.todayCostUsd.toFixed(2)}</strong>
                            {sc.maxDailySpendUsd != null ? ` / $${sc.maxDailySpendUsd.toFixed(2)} cap` : ''} · Draft edits: {sc.draftEditRate}%
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {sc.catalogUpdateAvailable && (
                            <button
                              type="button"
                              className="cfg-btn cfg-btn--primary text-xs"
                              disabled={busyKey === `fleet:upgrade:${sc.botId}`}
                              onClick={() => applyFleetUpdate(sc.botId, sc.botName)}
                            >
                              {busyKey === `fleet:upgrade:${sc.botId}` ? 'Updating…' : 'Apply Update'}
                            </button>
                          )}
                          <button type="button" className="cfg-btn cfg-btn--secondary text-xs" onClick={() => jumpToBot(sc.botId)}>
                            Open Bot
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="space-y-2">
                  <div className="text-xs font-semibold uppercase tracking-wide text-[var(--wb-ink-subtle)]">
                    Structured Delegations ({delegations.length})
                  </div>
                  {delegations.length === 0 ? (
                    <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] px-4 py-3 text-xs text-[var(--wb-ink-subtle)]">
                      No structured delegations yet. Bots use <code>delegate_task</code> to fan out parallel specialist work.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {delegations.slice(0, 15).map((d) => (
                        <div key={d.id} className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 text-xs space-y-1">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="font-semibold text-[var(--wb-ink)]">
                              {d.parentBotName ?? d.parentBotId} → {d.childBotName ?? d.childBotId}
                            </span>
                            <span className={`wb-pill ${d.status === 'completed' ? 'wb-pill--ok' : d.status === 'failed' || d.status === 'timed_out' ? 'wb-pill--warn' : ''}`}>
                              {d.status}
                            </span>
                          </div>
                          <div className="text-[var(--wb-ink-subtle)]">{d.objective}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )
          ) : tasks === null ? (
            <div className="cfg-empty">Loading…</div>
          ) : shown.length === 0 ? (
            <div className="tasks-empty">
              <Glyph name="tasks" size={28} opacity={0.35} />
              <div className="tasks-empty__title">{filter === 'done' ? 'Nothing finished yet' : 'Nothing in progress'}</div>
              <div className="tasks-empty__sub">Give a Bot a multi-part request and every piece gets its own row here, so progress is easy to follow.</div>
            </div>
          ) : (
            <div className="task-list">{shown.map((t) => <TaskRow key={t.id} t={t} bot={byId.get(t.botId)} showBot />)}</div>
          )}
        </div>
      </div>
    </main>
  );
}
