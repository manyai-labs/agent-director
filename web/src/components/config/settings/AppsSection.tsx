import { useCallback, useEffect, useState } from 'react';
import type { McpServerSummary, Toolkit } from '@shared/types';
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
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const [mcpName, setMcpName] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpAuthMode, setMcpAuthMode] = useState<'none' | 'bearer' | 'api_key'>('none');
  const [mcpSecret, setMcpSecret] = useState('');
  const [mcpBusy, setMcpBusy] = useState<string | null>(null);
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
    configApi.mcpServers().then((r) => setMcpServers(r.servers ?? [])).catch(() => {});
  }, []);

  const addMcpServer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpName.trim() || !mcpUrl.trim() || mcpBusy) return;
    setMcpBusy('add');
    setError(null);
    setNotice(null);
    try {
      const { server } = await configApi.createMcpServer({
        name: mcpName.trim(),
        url: mcpUrl.trim(),
        authMode: mcpAuthMode,
        ...(mcpAuthMode !== 'none' && mcpSecret.trim() ? { secret: mcpSecret.trim() } : {}),
      });
      setMcpName('');
      setMcpUrl('');
      setMcpSecret('');
      setMcpAuthMode('none');
      setNotice(`Added MCP server "${server.name}" (${server.toolCount} tools discovered). Assign it to teammates in Bot Settings → Permissions.`);
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setMcpBusy(null);
    }
  };

  const addBotDirectoryPreset = async () => {
    if (mcpBusy) return;
    setMcpBusy('preset');
    setError(null);
    setNotice(null);
    try {
      const { server } = await configApi.createMcpServer({
        name: 'BotDirectory',
        slug: 'botdirectory',
        url: 'https://api.botdirectory.ai/mcp',
        authMode: 'none',
      });
      setNotice(`Added BotDirectory MCP (${server.toolCount} tools). Assign it to any teammate in Bot Settings → Permissions.`);
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setMcpBusy(null);
    }
  };

  const testMcp = async (id: string) => {
    setMcpBusy(`test:${id}`);
    setError(null);
    setNotice(null);
    try {
      const res = await configApi.testMcpServer(id);
      if (res.ok) setNotice(`MCP server reachable (${res.latencyMs}ms · ${res.tools.length} tools cached).`);
      else setError(res.error || 'MCP test failed.');
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setMcpBusy(null);
    }
  };

  const toggleMcp = async (s: McpServerSummary) => {
    setMcpBusy(`toggle:${s.id}`);
    setError(null);
    try {
      await configApi.updateMcpServer(s.id, { status: s.status === 'disabled' ? 'active' : 'disabled' });
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setMcpBusy(null);
    }
  };

  const removeMcp = async (id: string) => {
    setMcpBusy(`del:${id}`);
    setError(null);
    try {
      await configApi.deleteMcpServer(id);
      setNotice('MCP server removed.');
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setMcpBusy(null);
    }
  };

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

      <section className="cfg-section">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="cfg-section__label">External MCP Servers · {mcpServers.length}</div>
          {!mcpServers.some((s) => s.slug === 'botdirectory') && (
            <button
              type="button"
              className="cfg-btn cfg-btn--secondary text-xs"
              disabled={mcpBusy !== null}
              onClick={addBotDirectoryPreset}
            >
              {mcpBusy === 'preset' ? 'Connecting…' : '+ Add BotDirectory MCP'}
            </button>
          )}
        </div>
        <div className="cfg-card p-4 space-y-3">
          <div className="text-xs text-[var(--wb-ink-subtle)]">
            Connect any Streamable HTTP MCP server (no Composio key required). External MCP calls are SSRF-guarded, taint-3 fenced, and approval-gated via PolicyBroker.
          </div>
          <form onSubmit={addMcpServer} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <input
              className="text-input"
              placeholder="Server name (e.g. GitHub MCP)"
              aria-label="MCP server name"
              value={mcpName}
              onChange={(e) => setMcpName(e.target.value)}
            />
            <input
              className="text-input font-mono"
              placeholder="https://api.botdirectory.ai/mcp"
              aria-label="MCP server URL"
              value={mcpUrl}
              onChange={(e) => setMcpUrl(e.target.value)}
            />
            <select
              className="text-input"
              aria-label="MCP auth mode"
              value={mcpAuthMode}
              onChange={(e) => setMcpAuthMode(e.target.value as 'none' | 'bearer' | 'api_key')}
            >
              <option value="none">No auth (public MCP)</option>
              <option value="bearer">Bearer token (encrypted in vault)</option>
              <option value="api_key">X-API-Key header (encrypted in vault)</option>
            </select>
            <div className="flex items-center gap-2">
              {mcpAuthMode !== 'none' && (
                <input
                  type="password"
                  autoComplete="off"
                  className="text-input flex-1 font-mono"
                  placeholder="Secret token…"
                  aria-label="MCP secret token"
                  value={mcpSecret}
                  onChange={(e) => setMcpSecret(e.target.value)}
                />
              )}
              <button type="submit" className="cfg-btn cfg-btn--primary" disabled={mcpBusy !== null || !mcpName.trim() || !mcpUrl.trim()}>
                {mcpBusy === 'add' ? 'Adding…' : 'Add MCP'}
              </button>
            </div>
          </form>

          {mcpServers.length > 0 && (
            <div className="divide-y divide-[var(--wb-border)] border-t border-[var(--wb-border)] pt-2">
              {mcpServers.map((s) => (
                <div key={s.id} className="cfg-row px-0">
                  <div className="cfg-row__text">
                    <div className="cfg-row__title">
                      <span>{s.name}</span>
                      <code className="cfg-code">mcp__{s.slug}__*</code>
                      <span className={`wb-pill ${s.status === 'active' ? 'wb-pill--ok' : s.status === 'error' ? 'wb-pill--warn' : ''}`}>
                        {s.status} · {s.toolCount} tool{s.toolCount === 1 ? '' : 's'}
                      </span>
                    </div>
                    <div className="cfg-row__sub font-mono truncate">{s.url}{s.secretHint ? ` · key ${s.secretHint}` : ''}</div>
                    {s.lastError && <div className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5">{s.lastError}</div>}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button type="button" className="cfg-btn cfg-btn--secondary" disabled={mcpBusy !== null} onClick={() => testMcp(s.id)}>
                      {mcpBusy === `test:${s.id}` ? 'Testing…' : 'Test'}
                    </button>
                    <button type="button" className="cfg-btn cfg-btn--secondary" disabled={mcpBusy !== null} onClick={() => toggleMcp(s)}>
                      {s.status === 'disabled' ? 'Enable' : 'Disable'}
                    </button>
                    <ConfirmButton confirmLabel="Delete MCP" onConfirm={() => removeMcp(s.id)}>Delete</ConfirmButton>
                  </div>
                </div>
              ))}
            </div>
          )}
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
