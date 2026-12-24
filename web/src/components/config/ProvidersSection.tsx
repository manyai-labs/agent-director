import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  type CliSubscriptionStatus,
  type ModelOption,
  type ProviderCatalogEntry,
  type SanitizedCredential,
  type UsageLimits,
} from '../../lib/api';
import { formatAgo, formatContextWindow, formatPricing } from '../../lib/format';
import { ConfirmButton, shortDate } from './ui';

/**
 * Settings -> Model Providers (Phase 2A + R1.2/R2.4):
 * - Local CLI Subscriptions (owner single-owner local mode): live status for `claude` & `codex` + copyable commands.
 * - MiniMax OAuth Device User-Code Flow (start -> code + verification link -> live polling).
 * - Encrypted API Key & Custom / Local Providers with inline edit/rotate, disable/enable, model inspection, and confirm remove.
 * - Spend & Step Guardrails (`maxStepsPerRun`, `maxUsdPerRun`, `maxUsdPerDay`) with live daily spend bar.
 */
export function ProvidersSection() {
  const [catalog, setCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [credentials, setCredentials] = useState<SanitizedCredential[]>([]);
  const [cliStatus, setCliStatus] = useState<CliSubscriptionStatus | null>(null);
  const [subAllowed, setSubAllowed] = useState(false);
  const [limits, setLimits] = useState<UsageLimits>({ maxStepsPerRun: 30, maxUsdPerRun: 2, maxUsdPerDay: 20 });
  const [todayUsd, setTodayUsd] = useState(0);
  const [initialLoading, setInitialLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Add API Key form state
  const [providerId, setProviderId] = useState('venice');
  const [label, setLabel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [zdrVerified, setZdrVerified] = useState(false);
  const [disablePromptCache, setDisablePromptCache] = useState(false);
  const [saving, setSaving] = useState(false);

  // Inline Edit / Rotate Key state
  const [editId, setEditId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editBaseUrl, setEditBaseUrl] = useState('');
  const [editSecret, setEditSecret] = useState('');
  const [editZdrVerified, setEditZdrVerified] = useState(false);
  const [editDisablePromptCache, setEditDisablePromptCache] = useState(false);
  const [editSaving, setEditSaving] = useState(false);

  // Test / toggle / models feedback per credential
  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  // Models inspector drawer/panel
  const [modelsFor, setModelsFor] = useState<SanitizedCredential | null>(null);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelQuery, setModelQuery] = useState('');

  // MiniMax OAuth device flow
  const [mmxSession, setMmxSession] = useState<{ sessionId: string; userCode: string; verificationUri: string } | null>(null);
  const [mmxPolling, setMmxPolling] = useState(false);

  // Usage limits draft
  const [savingLimits, setSavingLimits] = useState(false);

  const load = useCallback(async (showSpinner = false) => {
    if (showSpinner) setInitialLoading(true);
    setError(null);
    try {
      const [r, u] = await Promise.all([
        api.providers(true),
        api.usageLimits().catch(() => null),
      ]);
      if (!mountedRef.current) return;
      setCatalog(r.catalog);
      setCredentials(r.credentials);
      setCliStatus(r.cliStatus);
      setSubAllowed(r.subscriptionCliAllowed);
      setLimits(u?.limits ?? r.usageLimits);
      setTodayUsd(u?.todayUsd ?? r.todayUsd ?? 0);
    } catch (e) {
      if (mountedRef.current) setError((e as Error).message || 'Failed to load model providers.');
    } finally {
      if (mountedRef.current) setInitialLoading(false);
    }
  }, []);

  useEffect(() => { void load(true); }, [load]);

  // Poll MiniMax OAuth device flow when active
  useEffect(() => {
    if (!mmxSession) return;
    let alive = true;
    let inFlight = false;
    let failures = 0;
    const t = setInterval(async () => {
      if (!alive || inFlight) return;
      inFlight = true;
      setMmxPolling(true);
      try {
        const res = await api.minimaxOAuthPoll(mmxSession.sessionId);
        if (!alive) return;
        failures = 0;
        if (res.status === 'connected') {
          setMmxSession(null);
          setNotice('MiniMax OAuth connected and stored securely in the credential vault.');
          void load(false);
        } else if (res.status === 'expired' || res.status === 'error') {
          setMmxSession(null);
          setError(res.error || 'MiniMax OAuth flow ended.');
        }
      } catch (e) {
        if (!alive) return;
        failures += 1;
        if (failures >= 5) {
          setMmxSession(null);
          setError((e as Error).message || 'MiniMax OAuth polling stopped after repeated errors.');
        } else {
          setError((e as Error).message);
        }
      } finally {
        inFlight = false;
        if (alive) setMmxPolling(false);
      }
    }, 3000);
    return () => { alive = false; clearInterval(t); };
  }, [mmxSession, load]);

  const selectedEntry = catalog.find((c) => c.id === providerId);

  const refreshCli = async () => {
    setError(null);
    try {
      const r = await api.cliStatus(true);
      setCliStatus(r.cliStatus);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const copyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(cmd);
      setTimeout(() => setCopiedCmd(null), 1500);
    } catch { /* ignore */ }
  };

  const addCredential = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const { credential } = await api.createProvider({
        providerId,
        authMode: 'api_key',
        label: label.trim() || selectedEntry?.name || providerId,
        baseUrl: baseUrl.trim() || null,
        secret: secret.trim() || undefined,
        zdrVerified,
        disablePromptCache,
      });
      setSecret('');
      setLabel('');
      setBaseUrl('');
      setZdrVerified(false);
      setDisablePromptCache(false);
      setCredentials((prev) => [credential, ...prev]);
      setNotice(`Saved encrypted credential for ${credential.label}.`);
    } catch (err) {
      setError((err as Error).message || 'Could not save credential.');
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (cred: SanitizedCredential) => {
    setEditId(cred.id);
    setEditLabel(cred.label || '');
    setEditBaseUrl(cred.baseUrl || '');
    setEditSecret('');
    setEditZdrVerified(Boolean(cred.zdrVerified));
    setEditDisablePromptCache(Boolean(cred.disablePromptCache));
    setError(null);
    setNotice(null);
  };

  const cancelEdit = () => {
    setEditId(null);
    setEditLabel('');
    setEditBaseUrl('');
    setEditSecret('');
    setEditZdrVerified(false);
    setEditDisablePromptCache(false);
  };

  const saveEdit = async (e: React.FormEvent, cred: SanitizedCredential) => {
    e.preventDefault();
    if (editSaving) return;
    setEditSaving(true);
    setError(null);
    setNotice(null);
    try {
      const patch: {
        label?: string;
        baseUrl?: string | null;
        secret?: string;
        zdrVerified?: boolean;
        disablePromptCache?: boolean;
      } = {
        label: editLabel.trim() || cred.providerId,
        baseUrl: editBaseUrl.trim() || null,
        zdrVerified: editZdrVerified,
        disablePromptCache: editDisablePromptCache,
      };
      if (editSecret.trim()) patch.secret = editSecret.trim();
      const { credential } = await api.updateProvider(cred.id, patch);
      setCredentials((prev) => prev.map((x) => (x.id === cred.id ? credential : x)));
      cancelEdit();
      setNotice(`Updated credential "${credential.label}".`);
    } catch (err) {
      setError((err as Error).message || 'Could not update credential.');
    } finally {
      setEditSaving(false);
    }
  };

  const toggleStatus = async (cred: SanitizedCredential) => {
    const nextStatus = cred.status === 'active' ? 'disabled' : 'active';
    setTogglingId(cred.id);
    setError(null);
    setNotice(null);
    try {
      const { credential } = await api.updateProvider(cred.id, { status: nextStatus });
      setCredentials((prev) => prev.map((x) => (x.id === cred.id ? credential : x)));
      setNotice(`${credential.label} ${nextStatus === 'active' ? 'enabled' : 'disabled'}.`);
    } catch (err) {
      setError((err as Error).message || 'Could not change credential status.');
    } finally {
      setTogglingId(null);
    }
  };

  const inspectModels = async (cred: SanitizedCredential) => {
    if (modelsFor?.id === cred.id) {
      setModelsFor(null);
      return;
    }
    setModelsFor(cred);
    setModels([]);
    setModelsError(null);
    setModelQuery('');
    setModelsLoading(true);
    try {
      const res = await api.providerModels(cred.id);
      setModels(res.models);
    } catch (err) {
      setModelsError((err as Error).message || 'Failed to discover models.');
    } finally {
      setModelsLoading(false);
    }
  };

  const runTest = async (cred: SanitizedCredential) => {
    setTestingId(cred.id);
    setError(null);
    try {
      const r = await api.testProvider(cred.id);
      setTestResults((prev) => ({
        ...prev,
        [cred.id]: r.ok
          ? { ok: true, text: `OK · ${r.latencyMs}ms${r.modelsCount !== undefined ? ` · ${r.modelsCount} models` : ''}` }
          : { ok: false, text: r.error || 'Failed' },
      }));
      void load(false);
    } catch (e) {
      setTestResults((prev) => ({ ...prev, [cred.id]: { ok: false, text: (e as Error).message } }));
    } finally {
      setTestingId(null);
    }
  };

  const removeCred = async (id: string) => {
    setError(null);
    try {
      await api.deleteProvider(id);
      setCredentials((prev) => prev.filter((c) => c.id !== id));
      if (editId === id) cancelEdit();
      if (modelsFor?.id === id) setModelsFor(null);
    } catch (e) {
      setError((e as Error).message || 'Could not remove provider credential.');
    }
  };

  const startMinimax = async () => {
    setError(null);
    setNotice(null);
    try {
      const s = await api.minimaxOAuthStart();
      setMmxSession({ sessionId: s.sessionId, userCode: s.userCode, verificationUri: s.verificationUri });
    } catch (e) {
      setError((e as Error).message || 'Could not start MiniMax OAuth.');
    }
  };

  const saveLimits = async () => {
    setSavingLimits(true);
    setError(null);
    try {
      const r = await api.updateUsageLimits(limits);
      setLimits(r.limits);
      const u = await api.usageLimits().catch(() => null);
      if (u) setTodayUsd(u.todayUsd);
      setNotice('Saved spend and step guardrails.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSavingLimits(false);
    }
  };

  if (initialLoading) {
    return (
      <>
        <div className="app-settings__head"><h1>Model Providers</h1><p>Loading credentials and local subscriptions…</p></div>
      </>
    );
  }

  const maxDay = Math.max(0.01, limits.maxUsdPerDay || 0.01);
  const spendPct = Math.min(100, Math.max(0, (todayUsd / maxDay) * 100));
  const spendStateClass = spendPct >= 100 ? 'is-danger' : spendPct >= 80 ? 'is-warn' : '';
  const needle = modelQuery.trim().toLowerCase();
  const filteredModels = needle
    ? models.filter((m) => m.id.toLowerCase().includes(needle) || m.label.toLowerCase().includes(needle))
    : models;

  return (
    <div className="space-y-6">
      <div className="app-settings__head">
        <h1>Model Providers</h1>
        <p>Connect your local CLI subscriptions, MiniMax OAuth, or encrypted API keys (Venice AI, MiniMax, Anthropic, OpenAI, xAI, Gemini, OpenRouter, DeepSeek, Custom). Keys are AES-256-GCM encrypted and never exposed to bot containers.</p>
      </div>

      {error && <div className="cfg-error">{error}</div>}
      {notice && <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">{notice}</div>}

      {/* 1. Local CLI Subscriptions (owner local mode) */}
      {subAllowed && cliStatus && (
        <section className="cfg-section">
          <div className="flex items-center justify-between mb-2">
            <div className="cfg-section__label !mb-0">Personal CLI Subscriptions (Owner Local Only)</div>
            <button type="button" className="link-btn link-btn--small" onClick={refreshCli}>Re-check CLIs</button>
          </div>
          <div className="cfg-card">
            {([
              { key: 'claude', title: 'Claude Pro / Max', info: cliStatus.claude },
              { key: 'codex', title: 'ChatGPT Plus / Pro (Codex)', info: cliStatus.codex },
            ] as const).map(({ key, title, info }) => (
              <div key={key} className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__title">
                    <span>{title}</span>
                    <span className={`wb-pill ${info.authenticated ? 'wb-pill--ok' : 'wb-pill--warn'}`}>
                      {info.authenticated ? 'Connected' : info.installed ? 'Not signed in' : 'CLI missing'}
                    </span>
                  </div>
                  <div className="cfg-row__sub">{info.detail}</div>
                </div>
                <button
                  type="button"
                  className="cfg-btn cfg-btn--secondary"
                  onClick={() => copyCommand(info.loginCommand)}
                  title={`Copy "${info.loginCommand}"`}
                >
                  {copiedCmd === info.loginCommand ? 'Copied' : `Copy \`${info.loginCommand}\``}
                </button>
              </div>
            ))}
          </div>
          <div className="cfg-field__hint">
            Runs strictly for the owner account in single-owner local mode with a scrubbed environment and zero access to <code>bothq.db</code>. On 5-hour quota limits, bots automatically fall back to your configured API key (e.g. Venice AI or MiniMax).
          </div>
        </section>
      )}

      {/* 2. MiniMax OAuth Device Flow */}
      <section className="cfg-section">
        <div className="cfg-section__label">MiniMax OAuth (Anthropic Messages Endpoint)</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">MiniMax Account OAuth</div>
              <div className="cfg-row__sub">Uses <code>https://api.minimax.io/anthropic/v1</code> with automatic single-flight token refresh.</div>
            </div>
            {!mmxSession ? (
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={startMinimax}>Connect MiniMax OAuth</button>
            ) : (
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setMmxSession(null)}>Cancel</button>
            )}
          </div>
          {mmxSession && (
            <div className="border-t border-[var(--wb-border)] px-4 py-3 text-xs space-y-2">
              <div>1. Open <a href={mmxSession.verificationUri} target="_blank" rel="noreferrer" className="underline font-medium">{mmxSession.verificationUri}</a></div>
              <div className="flex items-center gap-2">
                <span>2. Enter verification code:</span>
                <code className="rounded bg-[var(--wb-panel-muted)] px-2 py-0.5 font-mono text-sm font-semibold">{mmxSession.userCode}</code>
                <button type="button" className="link-btn link-btn--small" onClick={() => copyCommand(mmxSession.userCode)}>
                  {copiedCmd === mmxSession.userCode ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className="text-[var(--wb-ink-subtle)]">{mmxPolling ? 'Checking authorization…' : 'Waiting for authorization…'}</div>
            </div>
          )}
        </div>
      </section>

      {/* 3. Add Encrypted API Key / Custom Provider */}
      <section className="cfg-section">
        <div className="cfg-section__label">Add API Key or Custom Endpoint</div>
        <form className="cfg-card p-4 space-y-3" onSubmit={addCredential}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-[var(--wb-ink-muted)]">Provider</span>
              <select
                className="w-full rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2.5 py-1.5 text-sm"
                value={providerId}
                onChange={(e) => setProviderId(e.target.value)}
              >
                {catalog.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-[var(--wb-ink-muted)]">Label</span>
              <input
                type="text"
                className="w-full rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2.5 py-1.5 text-sm"
                placeholder={selectedEntry?.name ?? 'My Key'}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>
          </div>
          {selectedEntry && <div className="text-xs text-[var(--wb-ink-subtle)]">{selectedEntry.description}</div>}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-[var(--wb-ink-muted)]">API Key {providerId === 'custom' ? '(optional for local Ollama)' : ''}</span>
              <input
                type="password"
                autoComplete="off"
                className="w-full rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2.5 py-1.5 text-sm font-mono"
                placeholder="Paste API key…"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                required={providerId !== 'custom'}
              />
            </label>
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-[var(--wb-ink-muted)]">Base URL {providerId === 'custom' ? '(required)' : '(optional override)'}</span>
              <input
                type="url"
                className="w-full rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2.5 py-1.5 text-sm font-mono"
                placeholder={selectedEntry?.defaultBaseUrl || 'https://api.example.com/v1'}
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                required={providerId === 'custom'}
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--wb-ink-muted)]">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={zdrVerified}
                onChange={(e) => setZdrVerified(e.target.checked)}
              />
              <span>ZDR Verified (Zero-Data-Retention DPA)</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={disablePromptCache}
                onChange={(e) => setDisablePromptCache(e.target.checked)}
              />
              <span>Disable Prompt Cache</span>
            </label>
          </div>
          <div className="flex justify-end">
            <button type="submit" className="cfg-btn cfg-btn--primary" disabled={saving}>
              {saving ? 'Encrypting & saving…' : 'Save encrypted key'}
            </button>
          </div>
        </form>
      </section>

      {/* 4. Saved Credentials */}
      <section className="cfg-section">
        <div className="cfg-section__label">Saved Credentials ({credentials.length})</div>
        <div className="cfg-card">
          {credentials.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No API keys stored yet. Add Venice AI, MiniMax, Anthropic, OpenAI, or any OpenAI-compatible endpoint above.</div>
          ) : (
            credentials.map((c) => {
              const tr = testResults[c.id];
              const isEditing = editId === c.id;
              const isActive = c.status === 'active';
              const isExpired = Boolean(c.expiresAt && c.expiresAt <= Date.now());
              const isInspecting = modelsFor?.id === c.id;
              return (
                <div key={c.id} className="border-b last:border-b-0 border-[var(--wb-border)]">
                  <div className="cfg-row">
                    <div className="cfg-row__text">
                      <div className="cfg-row__title">
                        <span>{c.label || c.providerId}</span>
                        <span className="wb-pill">{c.providerId} · {c.authMode}</span>
                        {c.keyHint && <code className="cfg-code">{c.keyHint}</code>}
                        <span className={`wb-pill ${isActive ? 'wb-pill--ok' : 'wb-pill--danger'}`}>{c.status}</span>
                        {c.zdrVerified && <span className="wb-pill wb-pill--ok">ZDR Verified</span>}
                        {c.disablePromptCache && <span className="wb-pill">Prompt Cache Off</span>}
                        {c.expiresAt && (
                          <span className={`wb-pill ${isExpired ? 'wb-pill--danger' : 'wb-pill--warn'}`}>
                            {isExpired ? 'Expired' : `Expires ${shortDate(c.expiresAt)}`}
                          </span>
                        )}
                      </div>
                      <div className="cfg-row__sub">
                        {c.baseUrl ? <code>{c.baseUrl}</code> : 'Default endpoint'}
                        {c.lastCheckedAt && <span> · Checked {formatAgo(c.lastCheckedAt)}</span>}
                        {tr && (
                          <span className={`ml-2 font-medium ${tr.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
                            · {tr.text}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button type="button" className="cfg-btn cfg-btn--secondary" disabled={testingId === c.id} onClick={() => runTest(c)}>
                        {testingId === c.id ? 'Testing…' : 'Test'}
                      </button>
                      <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => inspectModels(c)}>
                        {isInspecting ? 'Hide models' : 'Models'}
                      </button>
                      <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => (isEditing ? cancelEdit() : startEdit(c))}>
                        {isEditing ? 'Cancel' : 'Edit'}
                      </button>
                      <button
                        type="button"
                        className="cfg-btn cfg-btn--secondary"
                        disabled={togglingId === c.id}
                        onClick={() => toggleStatus(c)}
                      >
                        {togglingId === c.id ? 'Updating…' : isActive ? 'Disable' : 'Enable'}
                      </button>
                      <ConfirmButton
                        confirmLabel="Remove"
                        onConfirm={() => removeCred(c.id)}
                      >
                        Remove
                      </ConfirmButton>
                    </div>
                  </div>

                  {isEditing && (
                    <form onSubmit={(e) => saveEdit(e, c)} className="border-t border-[var(--wb-border)] bg-[var(--wb-panel)] px-3 py-3 space-y-2.5 text-xs">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <label className="block space-y-1">
                          <span className="font-medium text-[var(--wb-ink-muted)]">Label</span>
                          <input
                            type="text"
                            className="w-full rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-surface)] px-2.5 py-1.5 text-sm"
                            value={editLabel}
                            onChange={(e) => setEditLabel(e.target.value)}
                            maxLength={80}
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="font-medium text-[var(--wb-ink-muted)]">Base URL (optional)</span>
                          <input
                            type="url"
                            className="w-full rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-surface)] px-2.5 py-1.5 text-sm font-mono"
                            placeholder="Default endpoint"
                            value={editBaseUrl}
                            onChange={(e) => setEditBaseUrl(e.target.value)}
                          />
                        </label>
                        <label className="block space-y-1">
                          <span className="font-medium text-[var(--wb-ink-muted)]">Rotate Key (optional)</span>
                          <input
                            type="password"
                            autoComplete="off"
                            className="w-full rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-surface)] px-2.5 py-1.5 text-sm font-mono"
                            placeholder="Leave blank to keep current"
                            value={editSecret}
                            onChange={(e) => setEditSecret(e.target.value)}
                          />
                        </label>
                      </div>
                      <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--wb-ink-muted)]">
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={editZdrVerified}
                            onChange={(e) => setEditZdrVerified(e.target.checked)}
                          />
                          <span>ZDR Verified</span>
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={editDisablePromptCache}
                            onChange={(e) => setEditDisablePromptCache(e.target.checked)}
                          />
                          <span>Disable Prompt Cache</span>
                        </label>
                      </div>
                      <div className="flex items-center justify-end gap-2">
                        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={cancelEdit}>Cancel</button>
                        <button type="submit" className="cfg-btn cfg-btn--primary" disabled={editSaving}>
                          {editSaving ? 'Saving…' : 'Save changes'}
                        </button>
                      </div>
                    </form>
                  )}

                  {isInspecting && (
                    <div className="border-t border-[var(--wb-border)] bg-[var(--wb-panel)] px-3 py-3 space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[var(--wb-ink-muted)]">
                          Discovered models for {c.label || c.providerId} {!modelsLoading ? `(${filteredModels.length})` : ''}
                        </span>
                        <div className="flex items-center gap-2">
                          <input
                            type="search"
                            className="text-input text-xs w-48"
                            placeholder="Filter models…"
                            value={modelQuery}
                            onChange={(e) => setModelQuery(e.target.value)}
                            aria-label="Filter models"
                          />
                          <button type="button" className="link-btn link-btn--small" onClick={() => setModelsFor(null)}>Close</button>
                        </div>
                      </div>
                      {modelsLoading ? (
                        <div className="text-xs text-[var(--wb-ink-subtle)] py-2">Fetching models…</div>
                      ) : modelsError ? (
                        <div className="cfg-error cfg-error--small">{modelsError}</div>
                      ) : filteredModels.length === 0 ? (
                        <div className="text-xs text-[var(--wb-ink-subtle)] py-2">No matching models found.</div>
                      ) : (
                        <div className="max-h-56 overflow-y-auto divide-y divide-[var(--wb-border)] rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)]">
                          {filteredModels.map((m) => {
                            const ctx = formatContextWindow(m.contextWindow);
                            const price = formatPricing(m.pricingInputPerM, m.pricingOutputPerM);
                            return (
                              <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                                <div className="min-w-0">
                                  <div className="font-medium text-[var(--wb-ink)]">{m.label}</div>
                                  <code className="cfg-code">{m.id}</code>
                                </div>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  {ctx && <span className="wb-pill">{ctx}</span>}
                                  {price && <span className="wb-pill">{price}</span>}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* 5. Usage & Spend Guardrails */}
      <section className="cfg-section">
        <div className="cfg-section__label">Run Spend &amp; Step Guardrails</div>
        <div className="cfg-card p-4 space-y-4">
          <div className="spend-bar">
            <div className="spend-bar__head">
              <span className="font-medium text-[var(--wb-ink)]">Today’s spend</span>
              <span>
                <strong>${todayUsd.toFixed(2)}</strong> / ${limits.maxUsdPerDay.toFixed(2)} ({Math.round(spendPct)}%)
              </span>
            </div>
            <div className="spend-bar__track" role="progressbar" aria-valuenow={Math.round(spendPct)} aria-valuemin={0} aria-valuemax={100} aria-label="Daily spend">
              <span className={`spend-bar__fill ${spendStateClass}`} style={{ width: `${spendPct}%` }} />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <label className="space-y-1">
              <span className="font-medium text-[var(--wb-ink-muted)]">Max steps / run</span>
              <input
                type="number" min={1} max={100}
                className="w-full rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2.5 py-1.5 text-sm"
                value={limits.maxStepsPerRun}
                onChange={(e) => setLimits({ ...limits, maxStepsPerRun: Number(e.target.value) || 30 })}
              />
            </label>
            <label className="space-y-1">
              <span className="font-medium text-[var(--wb-ink-muted)]">Max USD / run</span>
              <input
                type="number" min={0.05} max={100} step={0.25}
                className="w-full rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2.5 py-1.5 text-sm"
                value={limits.maxUsdPerRun}
                onChange={(e) => setLimits({ ...limits, maxUsdPerRun: Number(e.target.value) || 2 })}
              />
            </label>
            <label className="space-y-1">
              <span className="font-medium text-[var(--wb-ink-muted)]">Max USD / day</span>
              <input
                type="number" min={0.1} max={1000} step={1}
                className="w-full rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2.5 py-1.5 text-sm"
                value={limits.maxUsdPerDay}
                onChange={(e) => setLimits({ ...limits, maxUsdPerDay: Number(e.target.value) || 20 })}
              />
            </label>
          </div>
          <div className="flex justify-end">
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={savingLimits} onClick={saveLimits}>
              {savingLimits ? 'Saving…' : 'Save limits'}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
