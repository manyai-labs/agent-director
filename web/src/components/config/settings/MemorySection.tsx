import { useCallback, useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { PageHead } from './PageHead';

export function MemorySection() {
  const [status, setStatus] = useState<Awaited<ReturnType<typeof api.memoryStatus>> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    api.memoryStatus().then(setStatus).catch((e) => setError((e as Error).message));
  }, []);

  useEffect(() => { load(); }, [load]);

  const isAli = status?.provider === 'ali-memory';
  const healthy = status?.healthy ?? !status?.circuitOpen;

  return (
    <>
      <PageHead
        title="Memory"
        sub="Inspect the active memory backend, circuit health, and fallback diagnostics across your Bots."
      />
      {error && <div className="cfg-error">{error}</div>}
      <section className="cfg-section">
        <div className="cfg-section__label">Active Backend</div>
        <div className="cfg-card">
          {!status ? (
            <div className="cfg-empty cfg-empty--flat">Checking memory backend…</div>
          ) : (
            <div className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">
                  <span>{isAli ? 'Ali Memory' : 'Embedded SQLite'}</span>
                  <span className={`wb-pill ${healthy ? 'wb-pill--ok' : 'wb-pill--danger'}`}>
                    {healthy ? 'Healthy' : 'Unhealthy'}
                  </span>
                  {status.circuitOpen && (
                    <span className="wb-pill wb-pill--warn">Circuit open</span>
                  )}
                  {status.configured !== undefined && (
                    <span className="wb-pill">{status.configured ? 'Ali URL configured' : 'Local SQLite only'}</span>
                  )}
                </div>
                <div className="cfg-row__sub">
                  {status.fallbackReason
                    ? `Fallback active: ${status.fallbackReason}`
                    : isAli
                      ? 'Connected to Ali Memory with belief graph, contradictions, and skill drafts.'
                      : 'Running on local embedded SQLite memory store.'}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button type="button" className="cfg-btn cfg-btn--secondary" onClick={load}>Refresh</button>
                {status.dashboardUrl && (
                  <a
                    href={status.dashboardUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="cfg-btn cfg-btn--primary"
                  >
                    Ali Memory Studio ↗
                  </a>
                )}
              </div>
            </div>
          )}
        </div>
      </section>
    </>
  );
}
