import type { ServerEvent } from '@shared/types';
import { api } from './api';
import { useStore } from '../store';

const HEARTBEAT_TIMEOUT_MS = 45_000;

/**
 * One EventSource for the whole app. Handles server restarts, mobile/Tailscale sleep-wake
 * half-open sockets via a 45s heartbeat watchdog + visibility/online listeners, and session expiry.
 */
export function startEvents(): () => void {
  let es: EventSource | null = null;
  let stopped = false;
  let retry = 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let lastEventAt = Date.now();
  let everConnected = false;
  let consecutiveErrors = 0;

  const resync = () => {
    const st = useStore.getState();
    st.loadBots().catch(() => {});
    st.loadComputer().catch(() => {});
    if (st.selectedBotId) {
      st.loadRows(st.selectedBotId, { delta: true }).catch(() => {});
      st.loadRoutines(st.selectedBotId).catch(() => {});
    }
  };

  const closeCurrent = () => {
    if (es) {
      try { es.close(); } catch { /* ignore */ }
      es = null;
    }
  };

  const scheduleReconnect = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      open();
    }, retry);
    retry = Math.min(retry * 2, 15_000);
  };

  const open = () => {
    if (stopped) return;
    closeCurrent();
    lastEventAt = Date.now();
    es = new EventSource('/api/events', { withCredentials: true });
    es.onopen = () => {
      retry = 1000;
      consecutiveErrors = 0;
      lastEventAt = Date.now();
      useStore.getState().set({ sseConnected: true });
      if (everConnected) resync();
      everConnected = true;
    };
    es.onmessage = (m) => {
      lastEventAt = Date.now();
      try { useStore.getState().handleEvent(JSON.parse(m.data) as ServerEvent); } catch (e) { console.warn('bad event', e); }
    };
    es.onerror = () => {
      useStore.getState().set({ sseConnected: false });
      consecutiveErrors++;
      if (consecutiveErrors >= 2) {
        // Detect expired session (401) so we return to SignIn instead of spinning forever.
        api.me().then((me) => {
          if (!me.user && !stopped) {
            stopped = true;
            closeCurrent();
            useStore.getState().set({ user: null, sseConnected: false });
          }
        }).catch(() => {});
      }
      if (es?.readyState === EventSource.CLOSED) {
        es = null;
        scheduleReconnect();
      }
    };
  };

  const onVisible = () => {
    if (stopped || document.visibilityState !== 'visible') return;
    const st = useStore.getState();
    if (st.selectedBotId) {
      const bot = st.bots.find((b) => b.id === st.selectedBotId);
      if (bot?.unread) api.markRead(bot.id).catch(() => {});
    }
    if (!es || es.readyState !== EventSource.OPEN || Date.now() - lastEventAt > HEARTBEAT_TIMEOUT_MS) {
      retry = 1000;
      open();
    } else {
      resync();
    }
  };

  const onOnline = () => {
    if (stopped) return;
    retry = 1000;
    open();
  };

  watchdog = setInterval(() => {
    if (stopped) return;
    if (es && es.readyState === EventSource.OPEN && Date.now() - lastEventAt > HEARTBEAT_TIMEOUT_MS) {
      useStore.getState().set({ sseConnected: false });
      open();
    }
  }, 15_000);

  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('online', onOnline);
  open();

  return () => {
    stopped = true;
    clearTimeout(timer);
    if (watchdog) clearInterval(watchdog);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('online', onOnline);
    closeCurrent();
    useStore.getState().set({ sseConnected: false });
  };
}
