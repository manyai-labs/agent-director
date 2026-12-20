import { useCallback, useEffect, useRef, useState } from 'react';
import { configApi, type AuditLogEntry } from '../../../lib/configApi';
import { dividerLabel } from '../../../lib/time';
import { useStore } from '../../../store';
import { PageHead } from './PageHead';

export function AuditLogSection() {
  const bots = useStore((s) => s.bots);
  const [entries, setEntries] = useState<AuditLogEntry[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [botId, setBotId] = useState('');
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setError(null);
    try {
      const res = await configApi.auditLog({
        botId: botId || undefined,
        actor: actor || undefined,
        action: action.trim() || undefined,
        limit: 50,
      });
      if (reqId !== reqIdRef.current) return;
      setEntries(res.entries);
      setHasMore(res.hasMore);
      setNextCursor(res.nextCursor);
    } catch (e) {
      if (reqId !== reqIdRef.current) return;
      setError((e as Error).message);
      setEntries([]);
    }
  }, [botId, actor, action]);

  useEffect(() => {
    const t = setTimeout(() => { void load(); }, 120);
    return () => { clearTimeout(t); reqIdRef.current++; };
  }, [load]);

  const loadOlder = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await configApi.auditLog({
        botId: botId || undefined,
        actor: actor || undefined,
        action: action.trim() || undefined,
        before: nextCursor,
        limit: 50,
      });
      setEntries((prev) => [...(prev ?? []), ...res.entries]);
      setHasMore(res.hasMore);
      setNextCursor(res.nextCursor);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <>
      <PageHead title="Audit Log" sub="Security, policy, routine, and configuration events recorded for your account." />
      {error && <div className="cfg-error">{error}</div>}

      <section className="cfg-section">
        <div className="cfg-card p-3 flex flex-wrap gap-2">
          <select className="text-input w-auto" value={botId} onChange={(e) => setBotId(e.target.value)} aria-label="Filter by Bot">
            <option value="">All Bots</option>
            {bots.map((b) => (
              <option key={b.id} value={b.id}>{b.name}</option>
            ))}
          </select>
          <select className="text-input w-auto" value={actor} onChange={(e) => setActor(e.target.value)} aria-label="Filter by Actor">
            <option value="">All actors</option>
            <option value="user">user</option>
            <option value="bot">bot</option>
            <option value="system">system</option>
            <option value="policy">policy</option>
          </select>
          <input
            type="search"
            className="text-input flex-1 min-w-[180px]"
            placeholder="Filter by action (e.g. policy, runtime_settings, routine)…"
            value={action}
            onChange={(e) => setAction(e.target.value)}
            aria-label="Filter by action"
          />
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Events{entries ? ` · ${entries.length}${hasMore ? '+' : ''}` : ''}</div>
        <div className="cfg-card">
          {entries === null ? (
            <div className="cfg-empty cfg-empty--flat">Loading audit log…</div>
          ) : entries.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No matching audit entries found.</div>
          ) : (
            entries.map((entry) => {
              const isOpen = Boolean(expanded[entry.id]);
              return (
                <div key={entry.id} className="border-b last:border-b-0 border-[var(--wb-border)]">
                  <div className="cfg-row">
                    <div className="cfg-row__text">
                      <div className="cfg-row__title">
                        <span className="wb-pill">{entry.actor}</span>
                        <code className="cfg-code text-[12px] text-[var(--wb-ink)]">{entry.action}</code>
                        {entry.botName && <span className="wb-pill">{entry.botName}</span>}
                        {entry.runId && <span className="wb-pill">run {entry.runId.slice(-8)}</span>}
                      </div>
                      <div className="cfg-row__sub">{dividerLabel(entry.createdAt)}</div>
                    </div>
                    <button
                      type="button"
                      className="cfg-btn cfg-btn--secondary"
                      onClick={() => setExpanded((prev) => ({ ...prev, [entry.id]: !isOpen }))}
                    >
                      {isOpen ? 'Hide detail' : 'Detail'}
                    </button>
                  </div>
                  {isOpen && (
                    <div className="px-3 pb-3">
                      <pre className="audit-detail">{JSON.stringify(entry.detail, null, 2)}</pre>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
        {hasMore && (
          <div className="flex justify-center pt-1">
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={loadingMore} onClick={loadOlder}>
              {loadingMore ? 'Loading…' : 'Load older'}
            </button>
          </div>
        )}
      </section>
    </>
  );
}
