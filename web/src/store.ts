import { create } from 'zustand';
import type { AuthCapabilities, Bot, ComputerState, LiveState, Routine, Row, ServerEvent, User } from '@shared/types';
import { api } from './lib/api';
import { lsGet, lsSet } from './lib/storage';
import { useLegalStore } from './legalStore';

export type ModalKind = 'create' | 'search' | 'apps' | 'group' | null;

export interface Transcript {
  generation: number;
  rev: number;
  matterId: string | null;
  bySeq: Record<number, Row>;
  loaded: boolean;
  hasMore: boolean;
  error?: string | null;
}

type EventListener = (ev: ServerEvent) => void;
const eventListeners = new Set<EventListener>();
/** Direct in-process event subscription (replaces the old window 'bothq:event' DOM bridge). */
export function onServerEvent(fn: EventListener): () => void {
  eventListeners.add(fn);
  return () => { eventListeners.delete(fn); };
}

interface State {
  user: User | null;
  devLogin: boolean;
  auth: AuthCapabilities;
  authChecked: boolean;

  bots: Bot[];
  live: Record<string, LiveState>;
  selectedBotId: string | null;
  transcripts: Record<string, Transcript>;
  routines: Record<string, Routine[]>;
  computer: ComputerState | null;
  /** Bumped on every `connections` event so open views can refetch. */
  connectionsVersion: number;
  sseConnected: boolean;

  detailsOpen: boolean;
  workbenchWidth: number;
  artifactPreview: { botId: string; path: string } | null;
  sidebarCollapsed: boolean;
  mobileSidebarOpen: boolean;
  botNavSeq: number;
  modal: ModalKind;
  viewerOpen: boolean;
  /** How the large computer view opens, and the mode it is in while open. */
  viewerMode: 'watch' | 'control';
  /** One line shown under the large computer view while the person is driving (e.g. a sign-in to finish). */
  viewerHint: string | null;
  jumpToSeq: { botId: string; seq: number; generation?: number } | null;

  checkAuth(): Promise<void>;
  loadBots(): Promise<void>;
  selectBot(id: string): void;
  loadRows(id: string, opts?: { delta?: boolean }): Promise<void>;
  loadOlderRows(id: string): Promise<number>;
  loadRoutines(id: string): Promise<void>;
  loadComputer(): Promise<void>;
  upsertRows(botId: string, generation: number, rows: Row[]): void;
  handleEvent(ev: ServerEvent): void;
  setModal(m: ModalKind): void;
  set(p: Partial<State>): void;
}

const LS_SELECTED = 'selectedBot';
const LS_DETAILS = 'detailsOpen';
const LS_WORKBENCH_W = 'workbenchWidth';
const LS_SIDEBAR = 'sidebarCollapsed';
const PAGE_LIMIT = 200;

function readWorkbenchWidth(): number {
  const n = Number(lsGet(LS_WORKBENCH_W));
  return Number.isFinite(n) && n >= 300 && n <= 760 ? n : 380;
}

function maxRevOf(bySeq: Record<number, Row>, fallback = 0): number {
  let max = fallback;
  for (const r of Object.values(bySeq)) if (r.updatedSeq > max) max = r.updatedSeq;
  return max;
}

export const useStore = create<State>((set, get) => ({
  user: null,
  devLogin: false,
  auth: { google: false, github: false, devLogin: false },
  authChecked: false,
  bots: [],
  live: {},
  selectedBotId: lsGet(LS_SELECTED),
  transcripts: {},
  routines: {},
  computer: null,
  connectionsVersion: 0,
  sseConnected: false,
  detailsOpen: lsGet(LS_DETAILS) !== '0' && !(typeof window !== 'undefined' && window.matchMedia?.('(max-width: 960px)').matches),
  workbenchWidth: readWorkbenchWidth(),
  artifactPreview: null,
  sidebarCollapsed: lsGet(LS_SIDEBAR) === '1',
  mobileSidebarOpen: false,
  botNavSeq: 0,
  modal: null,
  viewerOpen: false,
  viewerMode: 'watch',
  viewerHint: null,
  jumpToSeq: null,

  async checkAuth() {
    try {
      const { user, devLogin, auth } = await api.me();
      set({
        user,
        devLogin,
        auth: auth ?? { google: false, github: false, devLogin },
        authChecked: true,
      });
    } catch {
      set({ user: null, authChecked: true });
    }
  },

  async loadBots() {
    const { bots, live } = await api.bots();
    const liveMap: Record<string, LiveState> = {};
    for (const l of live) liveMap[l.botId] = l;
    const sel = get().selectedBotId;
    const selectedBotId = sel && bots.some((b) => b.id === sel) ? sel : (bots.find((b) => b.isPrimary) ?? bots[0])?.id ?? null;
    set({ bots, live: liveMap, selectedBotId });
    if (selectedBotId) {
      lsSet(LS_SELECTED, selectedBotId);
      const t = get().transcripts[selectedBotId];
      const activeMatterId = useLegalStore.getState().activeMatterId ?? null;
      if (!t?.loaded || (t.matterId ?? null) !== activeMatterId) get().loadRows(selectedBotId).catch(console.error);
      get().loadRoutines(selectedBotId).catch(console.error);
    }
  },

  selectBot(id) {
    set((s) => ({ selectedBotId: id, mobileSidebarOpen: false, botNavSeq: s.botNavSeq + 1 }));
    lsSet(LS_SELECTED, id);
    const t = get().transcripts[id];
    const activeMatterId = useLegalStore.getState().activeMatterId ?? null;
    if (!t?.loaded || (t.matterId ?? null) !== activeMatterId) get().loadRows(id).catch(console.error);
    get().loadRoutines(id).catch(console.error);
    const bot = get().bots.find((b) => b.id === id);
    if (bot?.unread) api.markRead(id).catch(() => {});
  },

  async loadRows(id, opts = {}) {
    const matterId = useLegalStore.getState().activeMatterId ?? null;
    const prev = get().transcripts[id];
    const sameMatter = prev && (prev.matterId ?? null) === matterId;
    const useDelta = Boolean(opts.delta && prev?.loaded && sameMatter);
    try {
      const { generation, rev, reset, rows } = useDelta
        ? await api.rows(id, { afterRev: prev!.rev, generation: prev!.generation, limit: PAGE_LIMIT, matterId })
        : await api.rows(id, { limit: PAGE_LIMIT, matterId });

      // Drop stale response if the user switched matters while the request was in flight
      if ((useLegalStore.getState().activeMatterId ?? null) !== matterId) return;

      set((s) => {
        const latest = s.transcripts[id];
        const keepPrev =
          !reset &&
          Boolean(useDelta) &&
          latest &&
          latest.generation === generation &&
          (latest.matterId ?? null) === matterId;
        const bySeq: Record<number, Row> = keepPrev ? { ...latest.bySeq } : {};
        for (const r of rows) {
          if ((r.matterId ?? null) !== matterId) continue;
          const cur = bySeq[r.seq];
          if (!cur || r.updatedSeq >= cur.updatedSeq) bySeq[r.seq] = r;
        }
        const nextRev = maxRevOf(bySeq, Math.max(rev, keepPrev ? latest.rev : 0));
        const hasMore = useDelta && !reset
          ? (latest?.hasMore ?? false)
          : rows.length >= PAGE_LIMIT && (rows[0]?.seq ?? 1) > 1;
        return {
          transcripts: {
            ...s.transcripts,
            [id]: { generation, rev: nextRev, matterId, bySeq, loaded: true, hasMore, error: null },
          },
        };
      });

      if (import.meta.env.DEV && new URLSearchParams(location.search).has('fixtures')) {
        import('./dev/fixtures').then((m) => m.injectFixtures());
      }
    } catch (e) {
      const msg = (e as Error).message || 'Could not load conversation.';
      set((s) => {
        const cur = s.transcripts[id];
        return {
          transcripts: {
            ...s.transcripts,
            [id]: cur
              ? { ...cur, error: msg }
              : { generation: 0, rev: 0, matterId, bySeq: {}, loaded: false, hasMore: false, error: msg },
          },
        };
      });
      throw e;
    }
  },

  async loadOlderRows(id) {
    const prev = get().transcripts[id];
    if (!prev || !prev.loaded || !prev.hasMore) return 0;
    const seqs = Object.keys(prev.bySeq).map(Number);
    if (!seqs.length) return 0;
    const oldest = Math.min(...seqs);
    if (oldest <= 1) {
      set((s) => ({ transcripts: { ...s.transcripts, [id]: { ...prev, hasMore: false } } }));
      return 0;
    }
    const matterId = prev.matterId ?? null;
    const { generation, rev, rows } = await api.rows(id, { beforeSeq: oldest, limit: PAGE_LIMIT, matterId });
    set((s) => {
      const cur = s.transcripts[id];
      if (!cur || cur.generation !== generation || (cur.matterId ?? null) !== matterId) return {};
      const bySeq = { ...cur.bySeq };
      for (const r of rows) {
        if ((r.matterId ?? null) !== matterId) continue;
        const existing = bySeq[r.seq];
        if (!existing || r.updatedSeq >= existing.updatedSeq) bySeq[r.seq] = r;
      }
      const hasMore = rows.length >= PAGE_LIMIT && (rows[0]?.seq ?? 1) > 1;
      return { transcripts: { ...s.transcripts, [id]: { ...cur, rev: maxRevOf(bySeq, Math.max(cur.rev, rev)), bySeq, hasMore } } };
    });
    return rows.length;
  },

  async loadRoutines(id) {
    const { routines } = await api.routines(id);
    set((s) => ({ routines: { ...s.routines, [id]: routines } }));
  },

  async loadComputer() {
    const { computer } = await api.computer();
    set({ computer });
  },

  upsertRows(botId, generation, rows) {
    const activeMatterId = useLegalStore.getState().activeMatterId ?? null;
    const scopedRows = rows.filter((r) => (r.matterId ?? null) === activeMatterId);
    if (!scopedRows.length) return;
    set((s) => {
      const prev = s.transcripts[botId];
      if (prev && generation < prev.generation) return {};
      const base: Transcript =
        !prev || generation > prev.generation || (prev.matterId ?? null) !== activeMatterId
          ? { generation, rev: 0, matterId: activeMatterId, bySeq: {}, loaded: prev?.loaded ?? false, hasMore: false }
          : prev;
      const bySeq = { ...base.bySeq };
      let nextRev = base.rev;
      for (const r of scopedRows) {
        const cur = bySeq[r.seq];
        if (!cur || r.updatedSeq >= cur.updatedSeq) bySeq[r.seq] = r;
        if (r.updatedSeq > nextRev) nextRev = r.updatedSeq;
      }
      return { transcripts: { ...s.transcripts, [botId]: { ...base, generation, rev: nextRev, bySeq } } };
    });
  },

  handleEvent(ev) {
    const s = get();
    switch (ev.type) {
      case 'hello':
      case 'ping':
        return;
      case 'rows':
        s.upsertRows(ev.botId, ev.generation, ev.rows);
        if (
          ev.rows.some(
            (r) =>
              r.body.type === 'tool-call' &&
              r.body.status === 'done' &&
              [
                'populate_matter_from_intake',
                'link_disclosure_folder',
                'promote_disclosure_exhibit',
                'save_matter_deadline',
                'update_matter_record',
                'update_case_guide_step',
                'apply_srl_guided_intake',
                'fill_official_form',
                'redact_exhibit_pdf',
                'bates_stamp_exhibits',
                'ocr_evidence',
                'transcribe_media_evidence',
                'crm_convert_lead_to_matter',
                'draft_matter_invoice',
                'promote_to_precedent',
              ].includes(r.body.name),
          )
        ) {
          useLegalStore.getState().loadLegalContext().catch(() => {});
        }
        return;
      case 'cleared': {
        const activeMatterId = useLegalStore.getState().activeMatterId ?? null;
        set((st) => ({
          transcripts: {
            ...st.transcripts,
            [ev.botId]: { generation: ev.generation, rev: 0, matterId: activeMatterId, bySeq: {}, loaded: true, hasMore: false },
          },
        }));
        return;
      }
      case 'live':
        set((st) => ({ live: { ...st.live, [ev.state.botId]: ev.state } }));
        return;
      case 'roster':
        s.loadBots().catch(console.error);
        return;
      case 'bot': {
        const exists = s.bots.some((b) => b.id === ev.bot.id);
        // Opening a bot marks it read; keep the open bot at 0 unread.
        if (ev.bot.id === s.selectedBotId && ev.bot.unread > 0 && document.visibilityState === 'visible') api.markRead(ev.bot.id).catch(() => {});
        set((st) => ({ bots: exists ? st.bots.map((b) => (b.id === ev.bot.id ? ev.bot : b)) : [...st.bots, ev.bot] }));
        return;
      }
      case 'computer':
        set({ computer: ev.state });
        return;
      case 'routines':
        if (s.routines[ev.botId] || ev.botId === s.selectedBotId) s.loadRoutines(ev.botId).catch(console.error);
        return;
      case 'tasks':
      case 'memories':
      case 'skills':
      case 'run_update':
        for (const fn of eventListeners) fn(ev);
        return;
      case 'connections':
        set((st) => ({ connectionsVersion: st.connectionsVersion + 1 }));
        return;
    }
  },

  setModal(modal) { set({ modal }); },

  set(p) {
    if (p.detailsOpen !== undefined) lsSet(LS_DETAILS, p.detailsOpen ? '1' : '0');
    if (p.workbenchWidth !== undefined) lsSet(LS_WORKBENCH_W, String(Math.round(p.workbenchWidth)));
    if (p.sidebarCollapsed !== undefined) lsSet(LS_SIDEBAR, p.sidebarCollapsed ? '1' : '0');
    set(p);
  },
}));

/** Rows for a bot, ordered by seq. */
export function sortedRows(t: Transcript | undefined): Row[] {
  if (!t) return [];
  return Object.values(t.bySeq).sort((a, b) => a.seq - b.seq);
}

export const displayName = (b: Pick<Bot, 'name' | 'label'>) => (b.label ? `${b.name} · ${b.label}` : b.name);

export function useSelectedBot(): Bot | undefined {
  return useStore((s) => s.bots.find((b) => b.id === s.selectedBotId));
}
