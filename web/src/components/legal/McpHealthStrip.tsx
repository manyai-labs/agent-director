import { useCallback, useEffect, useState } from 'react';
import { Activity, Bell, RefreshCw, Sparkles } from 'lucide-react';
import { legalApi } from '../../lib/legalApi';
import type { LegalMcpHealthResponse, UpcomingDeadlineAlert } from '../../lib/legal/phase6Api';

export function McpHealthStrip() {
  const [health, setHealth] = useState<LegalMcpHealthResponse | null>(null);
  const [alerts, setAlerts] = useState<UpcomingDeadlineAlert[]>([]);
  const [criticalCount, setCriticalCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [h, up] = await Promise.all([
        legalApi.getMcpHealth().catch(() => null),
        legalApi.getUpcomingDeadlines(14).catch(() => null),
      ]);
      if (h) setHealth(h);
      if (up) {
        setAlerts(up.alerts);
        setCriticalCount(up.criticalCount);
      }
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCheckAlerts = async () => {
    setBusy(true);
    setSyncNotice(null);
    try {
      const res = await legalApi.checkDeadlineAlerts();
      setSyncNotice(
        res.triggered > 0
          ? `Dispatched ${res.triggered} deadline alert(s) (${res.externalChannelsSent} external channel(s)).`
          : `Checked ${res.checked} open deadline(s) — all alerts up to date.`,
      );
      await load();
    } catch (err) {
      setSyncNotice((err as Error).message || 'Could not check deadline alerts.');
    } finally {
      setBusy(false);
    }
  };

  const handleSyncPrompts = async () => {
    setBusy(true);
    setSyncNotice(null);
    try {
      const res = await legalApi.deployLegalTeam({ syncPrompts: true });
      const synced = res.promptsSynced ?? 0;
      setSyncNotice(
        synced > 0
          ? `Synced ${synced} legal specialist prompt(s) & ${res.skillsAttached} skill(s).`
          : 'All 6 legal specialist bots are already on the latest templates.',
      );
    } catch (err) {
      setSyncNotice((err as Error).message || 'Could not sync legal templates.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel-muted)] px-2.5 py-2 space-y-1.5 text-[11px]"
      data-testid="mcp-health-strip"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="inline-flex items-center gap-1 font-semibold text-[var(--wb-ink)]">
          <Activity size={11} />
          <span>Live Legal Stack</span>
        </span>
        <div className="flex flex-wrap items-center gap-1">
          <span
            className={`wb-pill ${health?.canlaw.active ? 'wb-pill--ok' : 'wb-pill--warn'}`}
            title={health?.canlaw.lastError || 'CanLaw (CanLII + A2AJ) local stdio MCP'}
          >
            CanLaw: {health ? (health.canlaw.active ? `${health.canlaw.toolCount} tools` : health.canlaw.status) : '…'}
          </span>
          <span
            className={`wb-pill ${health?.graphiti.active ? 'wb-pill--ok' : 'wb-pill--warn'}`}
            title={health?.graphiti.lastError || 'Matter-isolated Graphiti MCP'}
          >
            Graphiti:{' '}
            {health
              ? health.graphiti.active
                ? `${health.graphiti.latencyMs ?? 0}ms`
                : health.graphiti.status
              : '…'}
          </span>
          <span
            className={`wb-pill ${criticalCount > 0 ? 'wb-pill--danger font-semibold' : alerts.length > 0 ? 'wb-pill--warn' : 'wb-pill--ok'}`}
            data-testid="deadline-alerts-pill"
          >
            <Bell size={10} />
            <span>
              {criticalCount > 0
                ? `${criticalCount} critical deadline${criticalCount === 1 ? '' : 's'}`
                : `${alerts.length} due ≤14d`}
            </span>
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className="link-btn link-btn--small text-[10.5px]"
            disabled={busy}
            onClick={() => void handleCheckAlerts()}
            data-testid="check-deadline-alerts-btn"
          >
            Check Deadline Alerts
          </button>
          <button
            type="button"
            className="link-btn link-btn--small text-[10.5px] inline-flex items-center gap-1"
            disabled={busy}
            onClick={() => void handleSyncPrompts()}
            data-testid="sync-legal-templates-btn"
          >
            <Sparkles size={10} />
            <span>Sync Bot Templates</span>
          </button>
        </div>
        <button
          type="button"
          className="link-btn link-btn--small"
          disabled={busy}
          onClick={() => void load()}
          aria-label="Refresh legal stack health"
        >
          <RefreshCw size={10} />
        </button>
      </div>

      {syncNotice && <div className="text-[10.5px] text-[var(--wb-ink-muted)]">{syncNotice}</div>}
    </div>
  );
}
