import { useCallback, useEffect, useState } from 'react';
import type { McpAccessTokenSummary, McpServerSummary, Toolkit } from '@shared/types';
import { useConfigUI } from '../../../configStore';
import { configApi, type IntegrationsResponse } from '../../../lib/configApi';
import { legalApi } from '../../../lib/legalApi';
import { useStore } from '../../../store';
import { ToolkitLogo } from '../../ToolkitLogo';
import { ConfirmButton } from '../ui';
import { ExternalCrmPresetCard } from './ExternalCrmPresetCard';
import { PageHead } from './PageHead';

export function AppsSection() {
  const version = useStore((s) => s.connectionsVersion);
  const allBots = useStore((s) => s.bots);
  const agentBots = allBots.filter((b) => b.kind !== 'room');
  const [apps, setApps] = useState<Toolkit[] | null>(null);
  const [configured, setConfigured] = useState<boolean | undefined>(undefined);
  const [integrations, setIntegrations] = useState<IntegrationsResponse | null>(null);
  const [composioKey, setComposioKey] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState<'http' | 'stdio'>('http');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpTimeoutMs, setMcpTimeoutMs] = useState('20000');
  const [mcpAuthMode, setMcpAuthMode] = useState<'none' | 'bearer' | 'api_key'>('none');
  const [mcpSecret, setMcpSecret] = useState('');
  const [mcpBusy, setMcpBusy] = useState<string | null>(null);
  const [mcpTokens, setMcpTokens] = useState<McpAccessTokenSummary[]>([]);
  const [mcpEndpointUrl, setMcpEndpointUrl] = useState('');
  const [tokName, setTokName] = useState('');
  const [tokPerms, setTokPerms] = useState<'read_and_message' | 'read_only'>('read_and_message');
  const [tokScope, setTokScope] = useState<'all' | 'selected'>('all');
  const [tokBotIds, setTokBotIds] = useState<string[]>([]);
  const [tokExpiryDays, setTokExpiryDays] = useState<string>('30');
  const [createdToken, setCreatedToken] = useState<{ plaintextToken: string; clientConfigSnippet: string; name: string } | null>(null);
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
    configApi.mcpAccessTokens().then((r) => {
      setMcpTokens(r.tokens ?? []);
      setMcpEndpointUrl(r.endpointUrl || '');
    }).catch(() => {});
  }, []);

  const createAccessToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokName.trim() || mcpBusy) return;
    setMcpBusy('tok:add');
    setError(null);
    setNotice(null);
    setCreatedToken(null);
    try {
      const days = tokExpiryDays ? Number(tokExpiryDays) : null;
      const res = await configApi.createMcpAccessToken({
        name: tokName.trim(),
        scopeMode: tokScope,
        allowedBotIds: tokScope === 'selected' ? tokBotIds : [],
        permissions: tokPerms,
        expiresInDays: days,
      });
      setCreatedToken({
        name: res.token.name,
        plaintextToken: res.plaintextToken,
        clientConfigSnippet: res.clientConfigSnippet,
      });
      setTokName('');
      setNotice(`Created scoped MCP token "${res.token.name}". Copy it now — it will not be shown again.`);
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setMcpBusy(null);
    }
  };

  const revokeAccessToken = async (id: string) => {
    setMcpBusy(`tok:rev:${id}`);
    setError(null);
    try {
      await configApi.revokeMcpAccessToken(id);
      setNotice('MCP access token revoked.');
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setMcpBusy(null);
    }
  };

  const deleteAccessToken = async (id: string) => {
    setMcpBusy(`tok:del:${id}`);
    setError(null);
    try {
      await configApi.deleteMcpAccessToken(id);
      setNotice('MCP access token deleted.');
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setMcpBusy(null);
    }
  };

  const addMcpServer = async (e: React.FormEvent) => {
    e.preventDefault();
    const isStdio = mcpTransport === 'stdio';
    if (!mcpName.trim() || (isStdio ? !mcpCommand.trim() : !mcpUrl.trim()) || mcpBusy) return;
    setMcpBusy('add');
    setError(null);
    setNotice(null);
    try {
      const parsedTimeout = Number(mcpTimeoutMs);
      const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout >= 5_000 ? Math.min(120_000, Math.round(parsedTimeout)) : undefined;
      const parsedArgs = mcpArgs
        .split(/[\s,]+/)
        .map((a) => a.trim())
        .filter(Boolean);
      const { server } = await configApi.createMcpServer(
        isStdio
          ? {
              name: mcpName.trim(),
              transport: 'stdio',
              command: mcpCommand.trim(),
              args: parsedArgs,
              timeoutMs: timeoutMs ?? 60_000,
              authMode: 'none',
            }
          : {
              name: mcpName.trim(),
              transport: 'http',
              url: mcpUrl.trim(),
              timeoutMs,
              authMode: mcpAuthMode,
              ...(mcpAuthMode !== 'none' && mcpSecret.trim() ? { secret: mcpSecret.trim() } : {}),
            },
      );
      setMcpName('');
      setMcpUrl('');
      setMcpCommand('');
      setMcpArgs('');
      setMcpTimeoutMs('20000');
      setMcpSecret('');
      setMcpAuthMode('none');
      setMcpTransport('http');
      setNotice(`Added MCP server "${server.name}" (${server.toolCount} tools discovered). Assign it to teammates in Bot Settings → Permissions.`);
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setMcpBusy(null);
    }
  };

  const deployLegalTeam = async () => {
    if (mcpBusy) return;
    setMcpBusy('preset:legal-team');
    setError(null);
    setNotice(null);
    try {
      const res = await legalApi.deployLegalTeam({
        includeOllama: true,
        includeCanlaw: true,
        createWarRoom: true,
      });
      await useStore.getState().loadBots();
      const created = res.createdBots?.length ?? 0;
      const reused = res.reusedBots?.length ?? 0;
      const warRoomNote = res.warRoom ? ` · "${res.warRoom.name}" room ready` : '';
      const ollamaNote = res.ollama?.ok ? ` · Ollama (${res.ollama.recommendedModel || 'local'})` : '';
      setNotice(
        res.message ||
          `Deployed 5-Bot Legal Team (${created} created, ${reused} reused${warRoomNote}${ollamaNote}).`,
      );
      load();
    } catch (err) {
      setError((err as Error).message || 'Could not deploy Legal Team.');
    } finally {
      setMcpBusy(null);
    }
  };

  const addCanlawPreset = async () => {
    if (mcpBusy) return;
    setMcpBusy('preset:canlaw');
    setError(null);
    setNotice(null);
    try {
      const res = await legalApi.installCanlawPreset();
      const toolsNote = res.server?.toolCount !== undefined ? ` (${res.server.toolCount} tools)` : '';
      setNotice(
        res.message ||
          `Configured local CanLaw MCP${res.server ? ` ("${res.server.name}"${toolsNote})` : ''}. Assign it to your CanLII Researcher teammate in Bot Settings → Permissions.`,
      );
      load();
    } catch (err) {
      setError((err as Error).message || 'Could not install CanLaw MCP preset.');
    } finally {
      setMcpBusy(null);
    }
  };

  const addGraphitiPreset = async () => {
    if (mcpBusy) return;
    setMcpBusy('preset:graphiti');
    setError(null);
    setNotice(null);
    try {
      const res = await legalApi.installGraphitiPreset();
      const toolsNote = res.server?.toolCount !== undefined ? ` (${res.server.toolCount} tools)` : '';
      setNotice(
        res.message ||
          `Connected Matter-Isolated Graphiti Legal Graph${res.server ? ` ("${res.server.name}"${toolsNote})` : ''}. Every call is locked to group_id = matter_<id>.`,
      );
      load();
    } catch (err) {
      setError((err as Error).message || 'Could not connect local Graphiti Legal Graph MCP.');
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
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="cfg-btn cfg-btn--secondary text-xs"
              disabled={mcpBusy !== null}
              onClick={deployLegalTeam}
            >
              {mcpBusy === 'preset:legal-team' ? 'Deploying…' : 'Deploy 5-Bot Legal Team + War Room'}
            </button>
            {!mcpServers.some((s) => s.slug === 'canlaw') && (
              <button
                type="button"
                className="cfg-btn cfg-btn--secondary text-xs"
                disabled={mcpBusy !== null}
                onClick={addCanlawPreset}
              >
                {mcpBusy === 'preset:canlaw' ? 'Connecting…' : '+ Add CanLaw MCP'}
              </button>
            )}
            {!mcpServers.some((s) => s.slug === 'graphiti_legal') && (
              <button
                type="button"
                className="cfg-btn cfg-btn--secondary text-xs"
                disabled={mcpBusy !== null}
                onClick={addGraphitiPreset}
              >
                {mcpBusy === 'preset:graphiti' ? 'Connecting…' : '+ Add Graphiti Legal Graph'}
              </button>
            )}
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
        </div>
        <div className="cfg-card p-4 space-y-3">
          <ExternalCrmPresetCard
            disabled={mcpBusy !== null}
            onInstalled={(msg) => {
              setError(null);
              setNotice(msg);
              load();
            }}
            onError={(msg) => setError(msg)}
          />
          <div className="text-xs text-[var(--wb-ink-subtle)]">
            Connect any Streamable HTTP MCP server or owner-local Stdio MCP binary (no Composio key required). External MCP calls are SSRF-guarded, taint-3 fenced, and approval-gated via PolicyBroker.
          </div>
          <form onSubmit={addMcpServer} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <input
              className="text-input"
              placeholder="Server name (e.g. GitHub MCP)"
              aria-label="MCP server name"
              value={mcpName}
              onChange={(e) => setMcpName(e.target.value)}
            />
            <select
              className="text-input"
              aria-label="MCP transport"
              value={mcpTransport}
              onChange={(e) => {
                const next = e.target.value as 'http' | 'stdio';
                setMcpTransport(next);
                if (next === 'stdio' && mcpTimeoutMs === '20000') setMcpTimeoutMs('90000');
              }}
            >
              <option value="http">Transport: Streamable HTTP</option>
              <option value="stdio">Transport: Local Stdio (Owner local-only)</option>
            </select>
            {mcpTransport === 'stdio' ? (
              <>
                <input
                  className="text-input font-mono"
                  placeholder="Executable path (e.g. /mnt/data/projects/canlaw/.venv/bin/canlaw)"
                  aria-label="MCP stdio command"
                  value={mcpCommand}
                  onChange={(e) => setMcpCommand(e.target.value)}
                />
                <input
                  className="text-input font-mono"
                  placeholder="Arguments (e.g. mcp)"
                  aria-label="MCP stdio args"
                  value={mcpArgs}
                  onChange={(e) => setMcpArgs(e.target.value)}
                />
              </>
            ) : (
              <>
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
              </>
            )}
            <input
              type="number"
              min={5000}
              max={120000}
              step={1000}
              className="text-input font-mono"
              placeholder="Timeout ms (5000–120000)"
              aria-label="MCP timeout milliseconds"
              value={mcpTimeoutMs}
              onChange={(e) => setMcpTimeoutMs(e.target.value)}
            />
            <div className="flex items-center gap-2">
              {mcpTransport === 'http' && mcpAuthMode !== 'none' && (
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
              <button
                type="submit"
                className="cfg-btn cfg-btn--primary"
                disabled={
                  mcpBusy !== null ||
                  !mcpName.trim() ||
                  (mcpTransport === 'stdio' ? !mcpCommand.trim() : !mcpUrl.trim())
                }
              >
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
                      {s.transport === 'stdio' && <span className="wb-pill">stdio</span>}
                      <span className={`wb-pill ${s.status === 'active' ? 'wb-pill--ok' : s.status === 'error' ? 'wb-pill--warn' : ''}`}>
                        {s.status} · {s.toolCount} tool{s.toolCount === 1 ? '' : 's'}
                      </span>
                    </div>
                    <div className="cfg-row__sub font-mono truncate">
                      {s.transport === 'stdio'
                        ? `${s.command ?? ''}${s.args?.length ? ` ${s.args.join(' ')}` : ''}`
                        : s.url}
                      {s.timeoutMs ? ` · ${Math.round(s.timeoutMs / 1000)}s timeout` : ''}
                      {s.secretHint ? ` · key ${s.secretHint}` : ''}
                    </div>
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

      <section className="cfg-section" data-testid="inbound-mcp-gateway">
        <div className="cfg-section__label">Inbound MCP Gateway (Cursor · Claude Desktop · Windsurf) · {mcpTokens.filter((t) => !t.revokedAt).length} active</div>
        <div className="cfg-card p-4 space-y-3">
          <div className="text-xs text-[var(--wb-ink-subtle)]">
            Expose authorized teammates to external MCP clients at <code className="cfg-code">{mcpEndpointUrl || `${window.location.origin}/mcp/external`}</code> using revocable SHA-256-hashed Bearer tokens. Inbound messages run at <strong>taint 3</strong> so PolicyBroker approvals are never bypassed.
          </div>
          <form onSubmit={createAccessToken} className="space-y-2.5">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <input
                className="text-input"
                placeholder="Token label (e.g. Cursor IDE)"
                aria-label="MCP token name"
                maxLength={80}
                value={tokName}
                onChange={(e) => setTokName(e.target.value)}
              />
              <select
                className="text-input"
                aria-label="MCP token permissions"
                value={tokPerms}
                onChange={(e) => setTokPerms(e.target.value as 'read_and_message' | 'read_only')}
              >
                <option value="read_and_message">Read &amp; Message (Taint-3 gated)</option>
                <option value="read_only">Read-only (status, skills, files)</option>
              </select>
              <select
                className="text-input"
                aria-label="MCP token expiry"
                value={tokExpiryDays}
                onChange={(e) => setTokExpiryDays(e.target.value)}
              >
                <option value="30">Expires in 30 days</option>
                <option value="90">Expires in 90 days</option>
                <option value="">Never expires</option>
              </select>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="radio" name="mcp-tok-scope" checked={tokScope === 'all'} onChange={() => setTokScope('all')} />
                <span>All teammates</span>
              </label>
              <label className="flex items-center gap-1.5 cursor-pointer">
                <input type="radio" name="mcp-tok-scope" checked={tokScope === 'selected'} onChange={() => setTokScope('selected')} />
                <span>Selected teammates only</span>
              </label>
              <button
                type="submit"
                className="cfg-btn cfg-btn--primary ml-auto"
                disabled={mcpBusy !== null || !tokName.trim() || (tokScope === 'selected' && tokBotIds.length === 0)}
              >
                {mcpBusy === 'tok:add' ? 'Creating…' : 'Create Scoped Token'}
              </button>
            </div>
            {tokScope === 'selected' && (
              <div className="flex flex-wrap gap-2 pt-1">
                {agentBots.map((b) => {
                  const checked = tokBotIds.includes(b.id);
                  return (
                    <label key={b.id} className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--wb-border)] px-2.5 py-1 text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setTokBotIds((prev) => (e.target.checked ? [...prev, b.id] : prev.filter((id) => id !== b.id)))
                        }
                      />
                      <span>{b.name}</span>
                    </label>
                  );
                })}
              </div>
            )}
          </form>

          {createdToken && (
            <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 space-y-2 text-xs" data-testid="mcp-token-created">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                  One-time token for {createdToken.name}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    className="cfg-btn cfg-btn--secondary text-xs"
                    onClick={() => {
                      navigator.clipboard?.writeText(createdToken.plaintextToken).catch(() => {});
                      setNotice('Copied Bearer token to clipboard.');
                    }}
                  >
                    Copy token
                  </button>
                  <button
                    type="button"
                    className="cfg-btn cfg-btn--primary text-xs"
                    onClick={() => {
                      navigator.clipboard?.writeText(createdToken.clientConfigSnippet).catch(() => {});
                      setNotice('Copied mcp.json snippet for Cursor / Claude Desktop.');
                    }}
                  >
                    Copy mcp.json
                  </button>
                </div>
              </div>
              <pre className="text-[11px] font-mono whitespace-pre-wrap bg-[var(--wb-panel)] rounded p-2 border border-[var(--wb-border)] overflow-auto max-h-40">{createdToken.clientConfigSnippet}</pre>
            </div>
          )}

          {mcpTokens.length > 0 && (
            <div className="divide-y divide-[var(--wb-border)] border-t border-[var(--wb-border)] pt-2">
              {mcpTokens.map((t) => {
                const expired = Boolean(t.expiresAt && t.expiresAt <= Date.now());
                const revoked = Boolean(t.revokedAt);
                const statusLabel = revoked ? 'revoked' : expired ? 'expired' : 'active';
                return (
                  <div key={t.id} className="cfg-row px-0">
                    <div className="cfg-row__text">
                      <div className="cfg-row__title flex items-center gap-1.5 flex-wrap">
                        <span>{t.name}</span>
                        <code className="cfg-code">{t.tokenPrefix}</code>
                        <span className={`wb-pill ${statusLabel === 'active' ? 'wb-pill--ok' : 'wb-pill--warn'}`}>{statusLabel}</span>
                        <span className="wb-pill">{t.permissions === 'read_only' ? 'read-only' : 'read + message'}</span>
                      </div>
                      <div className="cfg-row__sub">
                        Scope: {t.scopeMode === 'all' ? 'All teammates' : `${t.allowedBotIds.length} teammate(s)`}
                        {t.lastUsedAt ? ` · Last used ${new Date(t.lastUsedAt).toLocaleString()}` : ' · Never used'}
                        {t.expiresAt ? ` · Expires ${new Date(t.expiresAt).toLocaleDateString()}` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {!revoked && (
                        <button type="button" className="cfg-btn cfg-btn--secondary" disabled={mcpBusy !== null} onClick={() => revokeAccessToken(t.id)}>
                          Revoke
                        </button>
                      )}
                      <ConfirmButton confirmLabel="Delete Token" onConfirm={() => deleteAccessToken(t.id)}>Delete</ConfirmButton>
                    </div>
                  </div>
                );
              })}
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
