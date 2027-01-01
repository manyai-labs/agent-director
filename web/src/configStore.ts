import { create } from 'zustand';
import { onServerEvent, useStore } from './store';
import { lsGet, lsSet } from './lib/storage';

/** UI state for bot settings, app settings, the Tasks view and the theme. Kept apart from store.ts on purpose. */

export type Theme = 'system' | 'light' | 'dark';
export type BotSettingsTab = 'general' | 'model' | 'voice' | 'permissions' | 'skills' | 'memories' | 'routines';
export type AppSection = 'general' | 'providers' | 'notifications' | 'computer' | 'memory' | 'runtime' | 'permissions' | 'apps' | 'audit' | 'account';

interface ConfigUI {
  botSettings: { botId: string; tab: BotSettingsTab } | null;
  appSettings: AppSection | null;
  view: 'chat' | 'tasks' | 'crm';
  theme: Theme;
  /** Bumped by server events (tasks, memories) so open views refetch. Keys: 'tasks', 'memories:<botId>'. */
  versions: Record<string, number>;
  openBotSettings(botId: string, tab?: BotSettingsTab): void;
  closeBotSettings(): void;
  openAppSettings(section?: AppSection): void;
  closeAppSettings(): void;
  setView(v: 'chat' | 'tasks' | 'crm'): void;
  setTheme(t: Theme): void;
  bump(key: string): void;
}

const LS_THEME = 'theme';
const readTheme = (): Theme => {
  const t = lsGet(LS_THEME);
  return t === 'light' || t === 'dark' ? t : 'system';
};

const darkQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

export function applyTheme(t: Theme) {
  const resolved = t === 'system' ? (darkQuery?.matches ? 'dark' : 'light') : t;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.skin = resolved;
  document.documentElement.style.colorScheme = resolved;
}

export const useConfigUI = create<ConfigUI>((set, get) => ({
  botSettings: null,
  appSettings: null,
  view: 'chat',
  theme: readTheme(),
  versions: {},
  openBotSettings: (botId, tab = 'general') => set({ botSettings: { botId, tab }, appSettings: null }),
  closeBotSettings: () => set({ botSettings: null }),
  openAppSettings: (section = 'general') => set({ appSettings: section, botSettings: null }),
  closeAppSettings: () => set({ appSettings: null }),
  setView: (view) => set({ view }),
  setTheme: (theme) => {
    lsSet(LS_THEME, theme);
    applyTheme(theme);
    set({ theme });
  },
  bump: (key) => set({ versions: { ...get().versions, [key]: (get().versions[key] ?? 0) + 1 } }),
}));

// Apply the saved theme as early as possible, and follow the OS while on "system".
applyTheme(readTheme());
darkQuery?.addEventListener?.('change', () => { if (useConfigUI.getState().theme === 'system') applyTheme('system'); });

// Subscribe directly to store server events (no DOM CustomEvent bridge).
onServerEvent((ev) => {
  const { bump } = useConfigUI.getState();
  if (ev.type === 'tasks') { bump('tasks'); bump(`tasks:${ev.botId}`); }
  if (ev.type === 'memories') { bump(`memories:${ev.botId}`); bump('tasks'); }
  if (ev.type === 'skills') { bump(`skills:${ev.botId}`); }
  if (ev.type === 'run_update') { bump('runs'); bump(`runs:${ev.botId}`); bump('tasks'); }
});

// Explicitly picking a bot anywhere (sidebar, search, create modal, tasks) switches back to chat without clobbering cold-load #/attention.
useStore.subscribe((s, prev) => {
  if (s.botNavSeq !== prev.botNavSeq && useConfigUI.getState().view !== 'chat') useConfigUI.getState().setView('chat');
});

export const useVersion = (key: string) => useConfigUI((s) => s.versions[key] ?? 0);
