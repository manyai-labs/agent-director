import { useEffect, useMemo, useState } from 'react';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { api } from '../lib/api';
import { botVars } from '../lib/colors';
import { displayName, sortedRows, useSelectedBot, useStore } from '../store';
import { useConfigUI } from '../configStore';
import { useLegalStore } from '../legalStore';
import { Composer } from './Composer';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { Transcript } from './Transcript';
import { VoiceCallBar } from './VoiceCallBar';
import { MatterBanner } from './legal/MatterBanner';

export function ChatView() {
  const bot = useSelectedBot();
  const transcript = useStore((s) => (bot ? s.transcripts[bot.id] : undefined));
  const live = useStore((s) => (bot ? s.live[bot.id] : undefined));
  const detailsOpen = useStore((s) => s.detailsOpen);
  const sseConnected = useStore((s) => s.sseConnected);
  const set = useStore((s) => s.set);
  const matters = useLegalStore((s) => s.matters);
  const activeMatterId = useLegalStore((s) => s.activeMatterId);
  const legalProfile = useLegalStore((s) => s.profile);
  const legalJurisdictions = useLegalStore((s) => s.jurisdictions);
  const selectMatter = useLegalStore((s) => s.selectMatter);
  const setCreateMatterOpen = useLegalStore((s) => s.setCreateMatterOpen);
  const switchWorkspaceMode = useLegalStore((s) => s.switchWorkspaceMode);
  const setSrlModalOpen = useLegalStore((s) => s.setSrlModalOpen);
  const workspaceMode = legalProfile?.workspaceMode ?? 'lawyer';
  const showMatterBanner = Boolean(activeMatterId) || workspaceMode === 'srl';
  const [menu, setMenu] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [everConnected, setEverConnected] = useState(sseConnected);
  const [bootGraceDone, setBootGraceDone] = useState(false);
  const rows = useMemo(() => {
    const targetMatter = activeMatterId ?? null;
    return sortedRows(transcript).filter((r) => (r.matterId ?? null) === targetMatter);
  }, [transcript, activeMatterId]);

  // Reload isolated matter transcript whenever user switches active legal matter or bot
  useEffect(() => {
    if (!bot?.id) return;
    const targetMatter = activeMatterId ?? null;
    const cur = useStore.getState().transcripts[bot.id];
    if (!cur?.loaded || (cur.matterId ?? null) !== targetMatter) {
      useStore.getState().loadRows(bot.id).catch(console.error);
    }
  }, [bot?.id, activeMatterId]);

  useEffect(() => {
    if (sseConnected) setEverConnected(true);
  }, [sseConnected]);

  useEffect(() => {
    const t = setTimeout(() => setBootGraceDone(true), 1500);
    return () => clearTimeout(t);
  }, []);

  const showReconnecting = !sseConnected && (everConnected || bootGraceDone);

  if (!bot) {
    return (
      <main className="chat chat--empty">
        <header className="chat__header">
          <div className="chat__header-left">
            <button type="button" className="icon-btn icon-btn--bordered mobile-menu-btn" onClick={() => set({ mobileSidebarOpen: true })} aria-label="Open navigation">
              <Icon name="sidebar" opacity={0.66} />
            </button>
          </div>
        </header>
        <div className="empty-chat"><div className="empty-chat__sub">No Bot selected.</div></div>
      </main>
    );
  }

  const flash = (t: string) => { setToast(t); setTimeout(() => setToast(null), 2000); };
  const tier = bot.computeTier ?? 'headless';
  const screenMenuItem =
    bot.kind !== 'room' && tier !== 'headless'
      ? [{
          label: tier === 'browser' ? 'Open Tier 2 · Chromium CDP' : 'Open Tier 3 · Full X11 Desktop',
          onSelect: () => set({ viewerOpen: true, viewerMode: 'watch', viewerHint: null }),
        }]
      : [];

  return (
    <main className="chat" style={botVars(bot.avatarColor)}>
      {showMatterBanner && (
        <div className="pt-[60px] shrink-0 z-[4]">
          <MatterBanner
            matters={matters}
            activeMatterId={activeMatterId}
            workspaceMode={workspaceMode}
            jurisdictions={legalJurisdictions}
            activeBotProvider={bot.provider}
            activeBotModel={bot.model}
            onSelectMatter={selectMatter}
            onCreateMatter={() => setCreateMatterOpen(true)}
            onSwitchMode={(mode) => void switchWorkspaceMode(mode)}
            onOpenSrlNotice={() => setSrlModalOpen(true)}
          />
        </div>
      )}
      <Transcript bot={bot} rows={rows} live={live} loaded={!!transcript?.loaded} />
      <VoiceCallBar />
      <Composer bot={bot} running={!!live?.isRunning} />
      <header className="chat__header">
        <div className="chat__header-left">
          <button type="button" className="icon-btn icon-btn--bordered mobile-menu-btn" onClick={() => set({ mobileSidebarOpen: true })} aria-label="Open navigation">
            <Icon name="sidebar" opacity={0.66} />
          </button>
        </div>
        <span className="chat__pill-anchor">
          <button type="button" className="chat__pill" onClick={() => setMenu(!menu)} aria-haspopup="menu" aria-expanded={menu}>
            <BotAvatarFor bot={bot} size={24} />
            <span className="chat__pill-name">{displayName(bot)}</span>
          </button>
          {menu && (
            <Menu
              align="center"
              onClose={() => setMenu(false)}
              items={[
                { label: detailsOpen ? 'Hide details' : 'Show details', hint: '⇧⌘,', onSelect: () => set({ detailsOpen: !detailsOpen }) },
                ...screenMenuItem,
                { label: 'New conversation', onSelect: () => api.fresh(bot.id).then(() => flash('Started a new conversation')).catch((e) => flash(e.message)) },
                { label: 'Bot settings', onSelect: () => useConfigUI.getState().openBotSettings(bot.id) },
              ]}
            />
          )}
        </span>
        <div className="chat__header-right items-center">
          {showReconnecting && (
            <span className="sse-pill" role="status" aria-live="polite" title="Connection lost — reconnecting">
              <span className="sse-pill__dot" aria-hidden />
              <span>Reconnecting…</span>
            </span>
          )}
          {!detailsOpen && (
            <button type="button" className="icon-btn icon-btn--bordered" onClick={() => set({ detailsOpen: true })} aria-label="Show details" title="Show details">
              <Icon name="sidebar" opacity={0.66} style={{ transform: 'scaleX(-1)' }} />
            </button>
          )}
        </div>
      </header>
      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  );
}
