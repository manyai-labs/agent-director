import { useCallback, useEffect, useState } from 'react';
import type { Toolkit } from '@shared/types';
import { useConfigUI } from '../../../configStore';
import { configApi, type IntegrationsResponse } from '../../../lib/configApi';
import { useStore } from '../../../store';
import { ToolkitLogo } from '../../ToolkitLogo';
import { ConfirmButton } from '../ui';
import { PageHead } from './PageHead';

export function AppsSection() {
  const version = useStore((s) => s.connectionsVersion);
  const [apps, setApps] = useState<Toolkit[] | null>(null);
  const [configured, setConfigured] = useState<boolean | undefined>(undefined);
  const [integrations, setIntegrations] = useState<IntegrationsResponse | null>(null);
  const [composioKey, setComposioKey] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    configApi.connectedApps()
      .then((r) => {
        setError(null);
        setApps(r.connectedApps ?? []);
        setConfigured(r.configured);
      })
      .catch((err) => {
        setApps([]);
        setConfigured(undefined);
        setError((err as Error).message || 'Failed to load Composio apps.');
      });
    configApi.integrations().then(setIntegrations).catch(() => {});
  }, []);

  useEffect(() => { load(); }, [load, version]);

  const openApps = () => { useConfigUI.getState().closeAppSettings(); useStore.getState().setModal('apps'); };

  const saveComposioKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!composioKey.trim()) return;
    setSavingKey(true);
    setError(null);
    setNotice(null);
    try {
      const res = await configApi.updateIntegrations({ composioApiKey: composioKey.trim() });
      setIntegrations(res);
      setComposioKey('');
      setNotice('Saved COMPOSIO_API_KEY in encrypted vault.');
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingKey(false);
    }
  };

  const clearComposioKey = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await configApi.updateIntegrations({ composioApiKey: null });
      setIntegrations(res);
      setNotice('Cleared vault COMPOSIO_API_KEY override (using .env if set).');
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const composioInfo = integrations?.integrations.composio;
  const isUnconfigured = configured === false;

  return (
    <>
      <PageHead title="Connected apps" sub="Apps your Bots can use for you, like email, calendar and docs." />
      {error && <div className="cfg-error">{error}</div>}
      {notice && <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">{notice}</div>}

      {isUnconfigured && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-800 dark:text-amber-200 space-y-1">
          <div className="font-semibold">Composio is not configured</div>
          <div>
            Add a Composio <strong>Project API key</strong> (<code className="cfg-code">ak_…</code>, not an org key <code className="cfg-code">oak_…</code>) below or in <code className="cfg-code">.env</code> to connect Slack, Gmail, GitHub, and 200+ apps.
          </div>
        </div>
      )}

      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">
                {apps === null
                  ? 'Checking…'
                  : isUnconfigured
                    ? 'Integrations unavailable (missing Composio API key)'
                    : apps.length
                      ? `${apps.length} app${apps.length === 1 ? '' : 's'} connected`
                      : 'No apps connected yet'}
              </div>
              <div className="cfg-row__sub">Bots ask before doing anything that changes data in an app.</div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--primary" disabled={isUnconfigured} onClick={openApps}>
              {apps?.length ? 'Manage apps' : 'Connect apps'}
            </button>
          </div>
          {apps?.map((a) => (
            <div key={a.slug} className="cfg-row">
              <ToolkitLogo name={a.name} logo={a.logo} size={28} radius={7} />
              <div className="cfg-row__text">
                <div className="cfg-row__title">{a.name}</div>
                {a.description && <div className="cfg-row__sub">{a.description}</div>}
              </div>
              <span className="cfg-chip">Connected</span>
            </div>
          ))}
        </div>
      </section>

      {integrations && (
        <section className="cfg-section">
          <div className="cfg-section__label">Composio API Key</div>
          <div className="cfg-card p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-medium text-[var(--wb-ink)]"><code>COMPOSIO_API_KEY</code></span>
                <span className={`wb-pill ${composioInfo?.configured ? 'wb-pill--ok' : 'wb-pill--warn'}`}>
                  {composioInfo?.configured ? `Configured (${composioInfo.source})` : 'Not configured'}
                </span>
                {composioInfo?.keyHint && <code className="cfg-code">{composioInfo.keyHint}</code>}
              </div>
              {integrations.canEdit && composioInfo?.source === 'vault' && (
                <ConfirmButton confirmLabel="Clear vault key" onConfirm={clearComposioKey}>
                  Clear vault key
                </ConfirmButton>
              )}
            </div>
            {integrations.canEdit ? (
              <>
                <form onSubmit={saveComposioKey} className="flex flex-wrap items-center gap-2">
                  <input
                    type="password"
                    autoComplete="off"
                    className="text-input flex-1 min-w-[200px] font-mono"
                    placeholder="Paste Project API key (ak_…) to store in vault…"
                    aria-label="Composio Project API key"
                    value={composioKey}
                    onChange={(e) => setComposioKey(e.target.value)}
                  />
                  <button type="submit" className="cfg-btn cfg-btn--primary" disabled={savingKey || !composioKey.trim()}>
                    {savingKey ? 'Saving…' : 'Save key'}
                  </button>
                </form>
                <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                  Requires a Composio <strong>Project API key</strong> (<code className="cfg-code">ak_…</code>) from Composio Dashboard → Project Settings → API Keys (takes effect immediately, no restart needed).
                </div>
              </>
            ) : (
              <div className="text-xs text-[var(--wb-ink-subtle)]">Only the instance owner can update the server Composio API key.</div>
            )}
          </div>
        </section>
      )}
    </>
  );
}
