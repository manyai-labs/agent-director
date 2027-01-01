import { Component, lazy, Suspense, useEffect, type CSSProperties, type ReactNode } from 'react';
import { startEvents } from './lib/events';
import { api, isConnectedMessage, onConnectedChannel } from './lib/api';
import { useStore } from './store';
import { ChatView } from './components/ChatView';
import { DetailsPanel } from './components/DetailsPanel';
import { Sidebar } from './components/Sidebar';
import { SignIn } from './components/SignIn';
import { ConfigLayer } from './components/config/ConfigLayer';
import { useConfigUI } from './configStore';
import { useLegalStore } from './legalStore';

const ComputerViewer = lazy(() => import('./components/ComputerViewer').then((m) => ({ default: m.ComputerViewer })));
const ConnectAppsModal = lazy(() => import('./components/modals/ConnectAppsModal').then((m) => ({ default: m.ConnectAppsModal })));
const CreateBotModal = lazy(() => import('./components/modals/CreateBotModal').then((m) => ({ default: m.CreateBotModal })));
const CreateGroupModal = lazy(() => import('./components/modals/CreateGroupModal').then((m) => ({ default: m.CreateGroupModal })));
const CreateMatterModal = lazy(() => import('./components/modals/CreateMatterModal').then((m) => ({ default: m.CreateMatterModal })));
const SearchModal = lazy(() => import('./components/modals/SearchModal').then((m) => ({ default: m.SearchModal })));
const SrlOnboardingModal = lazy(() => import('./components/modals/SrlOnboardingModal').then((m) => ({ default: m.SrlOnboardingModal })));
const TasksView = lazy(() => import('./components/config/TasksView').then((m) => ({ default: m.TasksView })));
const LegalCrmView = lazy(() => import('./components/legal/crm/LegalCrmView').then((m) => ({ default: m.LegalCrmView })));

class ErrorBoundary extends Component<{ children: ReactNode; label?: string; fullScreen?: boolean }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error(`[ErrorBoundary${this.props.label ? `:${this.props.label}` : ''}]`, error, info.componentStack);
  }
  render() {
    if (this.state.error) {
      return (
        <div className={`${this.props.fullScreen ? 'min-h-screen' : 'h-full'} flex items-center justify-center p-6 bg-[var(--wb-surface)] text-[var(--wb-ink)]`}>
          <div className="max-w-md w-full rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-5 space-y-3">
            <div className="text-sm font-semibold">Something went wrong{this.props.label ? ` in ${this.props.label}` : ' in the workbench'}</div>
            <pre className="wb-code-block text-xs">{this.state.error.message}</pre>
            <div className="flex items-center gap-2">
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => this.setState({ error: null })}>Try again</button>
              <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => window.location.reload()}>Reload</button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function parseHashRoute(hash: string): { view: 'tasks' } | { view: 'crm' } | { view: 'chat'; botId: string } | null {
  if (hash === '#/attention' || hash === '#/tasks') return { view: 'tasks' };
  if (hash === '#/crm') return { view: 'crm' };
  if (hash.startsWith('#/bot/')) {
    try {
      const id = decodeURIComponent(hash.slice('#/bot/'.length)).trim();
      if (id) return { view: 'chat', botId: id };
    } catch {
      return null;
    }
  }
  return null;
}

function Shell() {
  const detailsOpen = useStore((s) => s.detailsOpen);
  const workbenchWidth = useStore((s) => s.workbenchWidth);
  const modal = useStore((s) => s.modal);
  const viewerOpen = useStore((s) => s.viewerOpen);
  const collapsed = useStore((s) => s.sidebarCollapsed);
  const mobileSidebarOpen = useStore((s) => s.mobileSidebarOpen);
  const selectedBotId = useStore((s) => s.selectedBotId);
  const hasBot = !!selectedBotId;
  const view = useConfigUI((s) => s.view);
  const legalProfile = useLegalStore((s) => s.profile);
  const legalJurisdictions = useLegalStore((s) => s.jurisdictions);
  const createMatterOpen = useLegalStore((s) => s.createMatterOpen);
  const srlModalOpen = useLegalStore((s) => s.srlModalOpen);

  useEffect(() => {
    const st = useStore.getState();
    const applyHash = () => {
      const parsed = parseHashRoute(window.location.hash);
      if (!parsed) return;
      if (parsed.view === 'tasks' || parsed.view === 'crm') {
        useConfigUI.getState().setView(parsed.view);
      } else {
        useConfigUI.getState().setView('chat');
        const cur = useStore.getState();
        if (cur.selectedBotId !== parsed.botId) {
          cur.set({ selectedBotId: parsed.botId, mobileSidebarOpen: false });
          if (cur.bots.length && !cur.transcripts[parsed.botId]?.loaded) {
            cur.loadRows(parsed.botId).catch(() => {});
            cur.loadRoutines(parsed.botId).catch(() => {});
          }
        }
      }
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);

    st.loadBots().catch(console.error);
    st.loadComputer().catch(console.error);
    useLegalStore.getState().loadLegalContext().catch(() => {});
    const stop = startEvents();
    const handleConnected = () => {
      const s = useStore.getState();
      s.set({ connectionsVersion: s.connectionsVersion + 1 });
      if (s.selectedBotId) s.loadRows(s.selectedBotId).catch(() => {});
    };
    const onMsg = (e: MessageEvent) => {
      if (!isConnectedMessage(e)) return;
      handleConnected();
    };
    window.addEventListener('message', onMsg);
    const stopChannel = onConnectedChannel(handleConnected);
    const narrowMq = window.matchMedia?.('(max-width: 960px)');
    const onNarrowChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        if (useStore.getState().detailsOpen) useStore.setState({ detailsOpen: false });
      } else {
        try {
          if (localStorage.getItem('bothq.detailsOpen') !== '0') useStore.setState({ detailsOpen: true });
        } catch { /* ignore */ }
      }
    };
    narrowMq?.addEventListener?.('change', onNarrowChange);
    return () => {
      stop();
      window.removeEventListener('hashchange', applyHash);
      window.removeEventListener('message', onMsg);
      narrowMq?.removeEventListener?.('change', onNarrowChange);
      stopChannel();
    };
  }, []);

  // Keep lightweight URL hash synced with selected view/bot
  useEffect(() => {
    const nextHash =
      view === 'tasks'
        ? '#/attention'
        : view === 'crm'
          ? '#/crm'
          : selectedBotId
            ? `#/bot/${encodeURIComponent(selectedBotId)}`
            : '';
    if (nextHash && window.location.hash !== nextHash) {
      window.history.replaceState(null, '', nextHash);
    }
  }, [view, selectedBotId]);

  // Global shortcuts: ⌘K search, ⌘B sidebar, ⇧⌘, workbench, ⌘, settings, Esc closes mobile drawer/overlay details.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const st = useStore.getState();
        if (st.mobileSidebarOpen) { st.set({ mobileSidebarOpen: false }); return; }
        if (st.detailsOpen && !st.modal && !st.viewerOpen && window.matchMedia?.('(max-width: 960px)').matches) {
          st.set({ detailsOpen: false });
          return;
        }
      }
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const st = useStore.getState();
      const key = e.key.toLowerCase();
      if (key === 'k') { e.preventDefault(); st.setModal(st.modal === 'search' ? null : 'search'); }
      else if (key === 'b') { e.preventDefault(); st.set({ sidebarCollapsed: !st.sidebarCollapsed }); }
      else if (e.shiftKey && (key === ',' || key === '<')) { e.preventDefault(); st.set({ detailsOpen: !st.detailsOpen }); }
      else if (key === ',') { e.preventDefault(); useConfigUI.getState().openAppSettings(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  const showDetails = detailsOpen && hasBot && view === 'chat';
  const style = { ['--workbench-w' as string]: showDetails ? `${workbenchWidth}px` : '0px' } as CSSProperties;

  return (
    <div className={`app${collapsed ? ' is-sidebar-collapsed' : ''}${showDetails ? ' has-details' : ''}${mobileSidebarOpen ? ' is-mobile-sidebar-open' : ''}`} style={style}>
      <Sidebar />
      {mobileSidebarOpen && (
        <div className="mobile-scrim mobile-scrim--sidebar" aria-hidden onClick={() => useStore.getState().set({ mobileSidebarOpen: false })} />
      )}
      <ErrorBoundary label={view === 'tasks' ? 'Attention & Tasks' : view === 'crm' ? 'Legal CRM' : 'Chat'}>
        {view === 'tasks' ? (
          <Suspense fallback={<main className="main"><div className="cfg-empty">Loading…</div></main>}>
            <TasksView />
          </Suspense>
        ) : view === 'crm' ? (
          <Suspense fallback={<main className="main"><div className="cfg-empty">Loading…</div></main>}>
            <LegalCrmView />
          </Suspense>
        ) : <ChatView />}
      </ErrorBoundary>
      {showDetails && (
        <>
          <div className="mobile-scrim mobile-scrim--details" aria-hidden onClick={() => useStore.getState().set({ detailsOpen: false })} />
          <ErrorBoundary label="Details Panel">
            <DetailsPanel />
          </ErrorBoundary>
        </>
      )}
      <Suspense fallback={null}>
        {modal === 'create' && <CreateBotModal />}
        {modal === 'group' && <CreateGroupModal />}
        {modal === 'search' && <SearchModal />}
        {modal === 'apps' && <ConnectAppsModal />}
        {createMatterOpen && (
          <CreateMatterModal
            workspaceMode={legalProfile?.workspaceMode ?? 'lawyer'}
            defaultJurisdiction={legalProfile?.defaultJurisdiction ?? 'ca-on-scj-civil'}
            jurisdictions={legalJurisdictions}
            onCreated={(matter, meta) => {
              const ls = useLegalStore.getState();
              ls.addMatter(matter, true);
              ls.setCreateMatterOpen(false);
              if (meta?.autoIntakeMount) {
                const mount = meta.autoIntakeMount;
                useConfigUI.getState().setView('chat');
                const st = useStore.getState();
                const currentBot = st.bots.find((b) => b.id === st.selectedBotId && b.kind !== 'room');
                const targetBot =
                  currentBot ??
                  st.bots.find((b) => b.isPrimary && b.kind !== 'room') ??
                  st.bots.find((b) => b.kind !== 'room');
                if (targetBot) {
                  if (st.selectedBotId !== targetBot.id) {
                    st.selectBot(targetBot.id);
                  }
                  const kickoff = `I linked the read-only case folder "${mount.label}" (${mount.fileCount} files, origin: ${mount.sourceOrigin}) to this matter. Please inspect the filings inside it, run the firm-wide blind conflict check across all firm matters and CRM records, and propose auto-populating this matter (court name, court file #, practice area, parties, deadlines, CRM client/entity, and key originating pleadings) in a single populate_matter_from_intake approval card.`;
                  void api.send(targetBot.id, kickoff, { matterId: matter.id }).catch(() => {});
                }
              }
            }}
            onClose={() => useLegalStore.getState().setCreateMatterOpen(false)}
          />
        )}
        {srlModalOpen && (
          <SrlOnboardingModal
            onAccepted={(profile) => {
              const ls = useLegalStore.getState();
              ls.setProfile(profile);
              ls.setSrlModalOpen(false);
            }}
            onCancel={() => useLegalStore.getState().setSrlModalOpen(false)}
          />
        )}
      </Suspense>
      {viewerOpen && (
        <ErrorBoundary label="Computer Viewer">
          <Suspense fallback={null}>
            <ComputerViewer />
          </Suspense>
        </ErrorBoundary>
      )}
      <ErrorBoundary label="Settings">
        <ConfigLayer />
      </ErrorBoundary>
    </div>
  );
}

export function App() {
  const authChecked = useStore((s) => s.authChecked);
  const user = useStore((s) => s.user);
  useEffect(() => { useStore.getState().checkAuth(); }, []);
  if (!authChecked) return <div className="boot" />;
  return (
    <ErrorBoundary fullScreen>
      {user ? <Shell /> : <SignIn />}
    </ErrorBoundary>
  );
}
