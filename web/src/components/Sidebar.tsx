import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { Briefcase, Scale } from 'lucide-react';
import { useConfigUI, useVersion } from '../configStore';
import { useLegalStore } from '../legalStore';
import { formatJurisdictionLabel, legalApi } from '../lib/legalApi';
import { TasksIsland } from './config/TasksWidgets';
import type { Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { displayName, useStore } from '../store';
import { api } from '../lib/api';
import { Icon } from './Icon';
import { Menu } from './Menu';

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}

function previewFor(bot: Bot, running: boolean, awaiting: string | null) {
  if (awaiting) return `Waiting for you: ${awaiting}`;
  if (running && !bot.lastPreview) return 'Working…';
  return bot.lastPreview ?? 'No messages yet';
}

const BotRow = memo(function BotRow({
  bot, selected, running, awaiting, onSelect, onTogglePin,
}: {
  bot: Bot;
  selected: boolean;
  running: boolean;
  awaiting: string | null;
  onSelect: (id: string) => void;
  onTogglePin: (bot: Bot) => void;
}) {
  return (
    <div className={`bot-row${selected ? ' is-selected' : ''}`}>
      <button
        type="button"
        className="bot-row__main"
        onClick={() => onSelect(bot.id)}
        aria-current={selected || undefined}
      >
        <span className="bot-row__avatar">
          <BotAvatarFor bot={bot} size={36} />
          {(running || awaiting || bot.unread > 0) && (
            <span role="status" className={`status-dot ${awaiting ? 'is-attention' : running ? 'is-working' : 'is-unread'}`} aria-label={awaiting ? 'Needs attention' : running ? 'Working' : 'Unread activity'} />
          )}
        </span>
        <span className="bot-row__text">
          <span className="bot-row__name">{displayName(bot)}</span>
          <span className="bot-row__preview">{previewFor(bot, running, awaiting)}</span>
        </span>
      </button>
      <button
        type="button"
        className={`bot-row__pin${bot.pinned ? ' is-pinned' : ''}`}
        onClick={() => onTogglePin(bot)}
        aria-label={bot.pinned ? `Unpin ${bot.name}` : `Pin ${bot.name}`}
        aria-pressed={bot.pinned}
        title={bot.pinned ? 'Unpin' : 'Pin'}
      >
        <Icon name="pin" size={13} />
      </button>
    </div>
  );
});

export function Sidebar() {
  const bots = useStore((s) => s.bots);
  const live = useStore((s) => s.live);
  const storeSelectedBotId = useStore((s) => s.selectedBotId);
  const view = useConfigUI((s) => s.view);
  const crmVersion = useVersion('crm');
  const selectedBotId = view !== 'chat' ? null : storeSelectedBotId; // nothing highlighted while Tasks or CRM view is open
  const [crmBadge, setCrmBadge] = useState(0);
  useEffect(() => {
    let alive = true;
    legalApi
      .getCrmSummary()
      .then((res) => {
        if (alive) setCrmBadge((res.uncheckedConflicts ?? 0) + (res.dueRechecks ?? 0));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [crmVersion]);
  const user = useStore((s) => s.user);
  const collapsed = useStore((s) => s.sidebarCollapsed);
  const set = useStore((s) => s.set);
  const storeSelectBot = useStore((s) => s.selectBot);
  // Picking a bot (even the one already selected) leaves the Tasks view.
  const selectBot = useCallback((id: string) => {
    useConfigUI.getState().setView('chat');
    storeSelectBot(id);
  }, [storeSelectBot]);
  const togglePin = useCallback(async (bot: Bot) => {
    const nextPinned = !bot.pinned;
    useStore.setState((st) => ({
      bots: st.bots.map((b) => (b.id === bot.id ? { ...b, pinned: nextPinned } : b)),
    }));
    try {
      const { bot: updated } = await api.pinBot(bot.id, nextPinned);
      useStore.setState((st) => ({
        bots: st.bots.map((b) => (b.id === updated.id ? updated : b)),
      }));
    } catch {
      useStore.setState((st) => ({
        bots: st.bots.map((b) => (b.id === bot.id ? { ...b, pinned: bot.pinned } : b)),
      }));
    }
  }, []);
  const setModal = useStore((s) => s.setModal);
  const matters = useLegalStore((s) => s.matters);
  const activeMatterId = useLegalStore((s) => s.activeMatterId);
  const workspaceMode = useLegalStore((s) => s.profile?.workspaceMode ?? 'lawyer');
  const jurisdictions = useLegalStore((s) => s.jurisdictions);
  const selectMatter = useLegalStore((s) => s.selectMatter);
  const setCreateMatterOpen = useLegalStore((s) => s.setCreateMatterOpen);
  const [accountMenu, setAccountMenu] = useState(false);
  const logout = async () => {
    try { localStorage.removeItem('bothq.selectedBot'); } catch { /* ignore */ }
    await api.logout().catch(() => {});
    location.reload();
  };

  const primary = useMemo(() => bots.find((b) => b.isPrimary), [bots]);
  const others = useMemo(
    () =>
      bots
        .filter((b) => !b.isPrimary)
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastActivityAt - a.lastActivityAt),
    [bots],
  );

  return (
    <aside className={`sidebar${collapsed ? ' is-collapsed' : ''}`}>
      <div className="sidebar__titlebar">
        <div className="sidebar__controls">
          <button type="button" className="icon-btn icon-btn--plain" onClick={() => set({ sidebarCollapsed: !collapsed })} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title="Toggle sidebar (⌘B)">
            <Icon name="sidebar" opacity={0.66} />
          </button>
          {!collapsed && (
            <>
              <button type="button" className="icon-btn" onClick={() => setModal('search')} aria-label="Search" title="Search (⌘K)">
                <Icon name="search" opacity={0.66} />
              </button>
              <button type="button" className="icon-btn" onClick={() => setModal('group')} aria-label="New group chat" title="New group chat">
                <Icon name="users" opacity={0.66} />
              </button>
              <button type="button" className="icon-btn" onClick={() => setModal('create')} aria-label="New Bot" title="New Bot">
                <Icon name="plus" opacity={0.66} />
              </button>
            </>
          )}
        </div>
      </div>

      {!collapsed && (
        <div className="px-3 pb-2 shrink-0">
          <div className="flex items-center gap-1.5 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] px-2 py-1">
            <Scale size={13} className="shrink-0 text-[var(--wb-ink-subtle)]" aria-hidden />
            <select
              aria-label="Active legal matter"
              className="flex-1 min-w-0 bg-transparent border-0 outline-none text-xs text-[var(--wb-ink)] truncate cursor-pointer"
              value={activeMatterId ?? ''}
              onChange={(e) => selectMatter(e.target.value || null)}
            >
              <option value="">None (General)</option>
              {matters.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title} · {formatJurisdictionLabel(m.jurisdiction, jurisdictions)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="cfg-icon-btn !w-6 !h-6"
              onClick={() => setCreateMatterOpen(true)}
              aria-label="New Matter"
              title="New Legal Matter"
            >
              <Icon name="plus" size={12} opacity={0.75} />
            </button>
          </div>
        </div>
      )}

      <div className="sidebar__scroll">
        {workspaceMode !== 'srl' && (
          <div className={collapsed ? 'px-2 pb-1.5 flex justify-center' : 'px-3 pb-1.5'}>
            <button
              type="button"
              data-testid="sidebar-crm-btn"
              onClick={() => {
                useConfigUI.getState().setView('crm');
                set({ mobileSidebarOpen: false });
              }}
              aria-current={view === 'crm' ? 'page' : undefined}
              title="Clients & Intake CRM"
              className={`w-full flex items-center ${collapsed ? 'justify-center p-2' : 'justify-between gap-2 px-2.5 py-1.5'} rounded-xl border text-xs font-medium transition-colors cursor-pointer ${
                view === 'crm'
                  ? 'border-[var(--wb-accent)] bg-[var(--wb-accent-soft,rgba(99,102,241,0.12))] text-[var(--wb-ink)]'
                  : 'border-[var(--wb-border)] bg-[var(--wb-panel)] text-[var(--wb-ink-muted)] hover:text-[var(--wb-ink)]'
              }`}
            >
              <span className="inline-flex items-center gap-1.5 min-w-0">
                <Briefcase size={13} className="shrink-0" />
                {!collapsed && <span className="truncate">Clients &amp; Intake</span>}
              </span>
              {!collapsed && crmBadge > 0 && (
                <span className="wb-pill wb-pill--warn text-[10px] font-mono shrink-0">{crmBadge}</span>
              )}
            </button>
          </div>
        )}
        <TasksIsland />
        {primary && (() => {
          const pRunning = !!live[primary.id]?.isRunning;
          const pAwaiting = live[primary.id]?.awaiting?.reason ?? null;
          return (
            <div className="pinned">
              <button type="button" className={`pinned__tile${selectedBotId === primary.id ? ' is-selected' : ''}`} onClick={() => selectBot(primary.id)} title={displayName(primary)} aria-label={displayName(primary)} aria-current={selectedBotId === primary.id || undefined}>
                <span className="pinned__avatar">
                  <BotAvatarFor bot={primary} size={collapsed ? 44 : 60} star />
                  {(pRunning || pAwaiting || primary.unread > 0) && (
                    <span role="status" className={`status-dot ${pAwaiting ? 'is-attention' : pRunning ? 'is-working' : 'is-unread'} pinned__dot`} aria-label={pAwaiting ? 'Needs attention' : pRunning ? 'Working' : 'Unread activity'} />
                  )}
                </span>
                {!collapsed && <span className="pinned__label">{displayName(primary)}</span>}
              </button>
            </div>
          );
        })()}
        <div className="bot-list">
          {others.map((b) => {
            const running = !!live[b.id]?.isRunning;
            const awaiting = live[b.id]?.awaiting?.reason ?? null;
            return collapsed ? (
              <button key={b.id} type="button" className={`bot-rail-item${selectedBotId === b.id ? ' is-selected' : ''}`} onClick={() => selectBot(b.id)} title={displayName(b)} aria-label={displayName(b)} aria-current={selectedBotId === b.id || undefined}>
                <span className="bot-row__avatar">
                  <BotAvatarFor bot={b} size={36} />
                  {(running || awaiting || b.unread > 0) && (
                    <span role="status" className={`status-dot ${awaiting ? 'is-attention' : running ? 'is-working' : 'is-unread'}`} aria-label={awaiting ? 'Needs attention' : running ? 'Working' : 'Unread activity'} />
                  )}
                </span>
              </button>
            ) : (
              <BotRow key={b.id} bot={b} selected={selectedBotId === b.id} running={running} awaiting={awaiting} onSelect={selectBot} onTogglePin={togglePin} />
            );
          })}
          {!collapsed && others.length === 0 && (
            <button type="button" className="bot-list__empty" onClick={() => setModal('create')}>
              <span className="bot-list__empty-plus"><Icon name="plus" size={14} opacity={0.66} /></span>
              <span>
                <span className="bot-row__name">Create a Bot</span>
                <span className="bot-row__preview">Give it a job, like research or inbox triage</span>
              </span>
            </button>
          )}
        </div>
      </div>

      <div className="sidebar__footer">
        <div className="sidebar__fade" />
        {!collapsed && (
          <div className="account">
            <button type="button" className="account__btn" onClick={() => setAccountMenu(!accountMenu)} aria-haspopup="menu" aria-expanded={accountMenu} title={user?.email}>
              <span className="account__initials">{initials(user?.name ?? user?.email ?? '')}</span>
              <span className="account__name">{user?.name ?? user?.email}</span>
            </button>
            {accountMenu && (
              <Menu
                placement="above"
                onClose={() => setAccountMenu(false)}
                items={[
                  { label: 'Settings', hint: '⌘,', onSelect: () => useConfigUI.getState().openAppSettings() },
                  { label: 'Connect apps', onSelect: () => setModal('apps') },
                  { label: 'Log out', danger: true, onSelect: logout },
                ]}
              >
                <div className="menu__header">{user?.email}</div>
              </Menu>
            )}
          </div>
        )}
        {collapsed && (
          <>
            <button type="button" className="icon-btn icon-btn--bordered" onClick={() => setModal('create')} aria-label="New Bot" title="New Bot">
              <Icon name="plus" />
            </button>
            <button type="button" className="icon-btn icon-btn--bordered" onClick={() => setModal('group')} aria-label="New group chat" title="New group chat">
              <Icon name="users" />
            </button>
          </>
        )}
        <button type="button" className="icon-btn icon-btn--bordered" onClick={() => useConfigUI.getState().openAppSettings()} aria-label="Settings" title="Settings (⌘,)">
          <Icon name="settings" />
        </button>
        <button type="button" className="icon-btn icon-btn--bordered" onClick={() => setModal('apps')} aria-label="Connect apps" title="Connect apps">
          <Icon name="apps" />
        </button>
      </div>
    </aside>
  );
}
