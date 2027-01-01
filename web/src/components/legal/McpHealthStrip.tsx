import { useCallback, useEffect, useState } from 'react';
import { Activity, Bell, RefreshCw, Sparkles } from 'lucide-react';
import { useLegalStore } from '../../legalStore';
import { legalApi } from '../../lib/legalApi';
import type { LegalMcpHealthResponse, UpcomingDeadlineAlert } from '../../lib/legal/phase6Api';
import { shortDate } from '../config/ui';

type AlertsSummary = Awaited<ReturnType<typeof legalApi.getAlertsSummary>>;

export function McpHealthStrip() {
  const selectMatter = useLegalStore((s) => s.selectMatter);
  const [health, setHealth] = useState<LegalMcpHealthResponse | null>(null);
  const [alerts, setAlerts] = useState<UpcomingDeadlineAlert[]>([]);
  const [criticalCount, setCriticalCount] = useState(0);
  const [summary, setSummary] = useState<AlertsSummary | null>(null);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [canlawQuotaLabel, setCanlawQuotaLabel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [h, up, sum, usage] = await Promise.all([
        legalApi.getMcpHealth().catch(() => null),
        legalApi.getUpcomingDeadlines(14).catch(() => null),
        legalApi.getAlertsSummary().catch(() => null),
        legalApi.getCanlawUsage().catch(() => null),
      ]);
      if (h) setHealth(h);
      if (up) {
        setAlerts(up.alerts);
        setCriticalCount(up.criticalCount);
      }
      if (sum) setSummary(sum);
      if (usage?.available && usage.usage) {
        const u = usage.usage as Record<string, any>;
        const rem = u.remaining ?? u.daily_remaining ?? u.quota_remaining;
        const used = u.used ?? u.daily_used ?? u.calls_today;
        const lim = u.limit ?? u.daily_limit;
        if (typeof rem === 'number') setCanlawQuotaLabel(`${rem} left`);
        else if (typeof used === 'number' && typeof lim === 'number') setCanlawQuotaLabel(`${used}/${lim}`);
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

  const totalAlerts = summary?.totalCount ?? alerts.length;
  const totalCritical = Math.max(criticalCount, summary?.criticalCount ?? 0);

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
            {canlawQuotaLabel ? ` · ${canlawQuotaLabel}` : ''}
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
          <button
            type="button"
            onClick={() => setAlertsOpen((v) => !v)}
            className={`wb-pill cursor-pointer ${
              totalCritical > 0
                ? 'wb-pill--danger font-semibold'
                : totalAlerts > 0
                  ? 'wb-pill--warn'
                  : 'wb-pill--ok'
            }`}
            data-testid="deadline-alerts-pill"
            title="Click to inspect all deadlines, pending attestations & CRM rechecks across matters"
          >
            <Bell size={10} />
            <span>
              {totalCritical > 0
                ? `${totalCritical} critical`
                : `${totalAlerts} alert${totalAlerts === 1 ? '' : 's'}`}
            </span>
          </button>
        </div>
      </div>

      {alertsOpen && summary && (
        <div
          className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] p-2 space-y-2 text-[11px]"
          data-testid="global-legal-alerts-drawer"
        >
          <div className="flex items-center justify-between font-semibold text-[var(--wb-ink)]">
            <span>Global Legal Alerts ({summary.totalCount})</span>
            <button type="button" className="link-btn link-btn--small" onClick={() => setAlertsOpen(false)}>
              Close
            </button>
          </div>
          {summary.totalCount === 0 ? (
            <div className="text-[var(--wb-ink-subtle)]">
              All clear — no overdue/upcoming deadlines, pending attestations, or due CRM rechecks.
            </div>
          ) : (
            <div className="space-y-1.5 max-h-48 overflow-y-auto">
              {summary.deadlines.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => {
                    selectMatter(d.matterId);
                    setAlertsOpen(false);
                  }}
                  className="w-full text-left rounded-md border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2 py-1 hover:border-[var(--wb-ink)] cursor-pointer"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--wb-ink)] truncate">{d.title}</span>
                    <span
                      className={`wb-pill shrink-0 ${
                        d.severity === 'overdue' || d.severity === 'critical'
                          ? 'wb-pill--danger'
                          : 'wb-pill--warn'
                      }`}
                    >
                      {d.daysUntil < 0 ? `${Math.abs(d.daysUntil)}d overdue` : `in ${d.daysUntil}d`}
                    </span>
                  </div>
                  <div className="text-[10px] text-[var(--wb-ink-subtle)] truncate">
                    {d.matterTitle} · {shortDate(d.dueAt)}
                  </div>
                </button>
              ))}
              {summary.pendingAttestations.map((fc) => (
                <button
                  key={fc.checkId}
                  type="button"
                  onClick={() => {
                    selectMatter(fc.matterId);
                    setAlertsOpen(false);
                  }}
                  className="w-full text-left rounded-md border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2 py-1 hover:border-[var(--wb-ink)] cursor-pointer"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--wb-ink)] truncate">
                      Unattested {fc.formCode} ({fc.verdict.toUpperCase()})
                    </span>
                    <span className="wb-pill wb-pill--warn shrink-0">Attest</span>
                  </div>
                  <div className="text-[10px] text-[var(--wb-ink-subtle)] truncate">{fc.matterTitle}</div>
                </button>
              ))}
              {summary.dueRechecks.map((r) => (
                <div
                  key={r.id}
                  className="rounded-md border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2 py-1"
                >
                  <div className="font-medium text-[var(--wb-ink)]">{r.recheckKind.replace(/_/g, ' ')}</div>
                  <div className="text-[10px] text-[var(--wb-ink-subtle)]">{r.reason}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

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
