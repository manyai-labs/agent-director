import { useCallback, useEffect, useState } from 'react';
import {
  configApi,
  type IntegrationsResponse,
  type RuntimeSettings,
  type RuntimeSettingsResponse,
} from '../../../lib/configApi';
import { ConfirmButton, Switch } from '../ui';
import { providerLabel } from './ComputerSection';
import { PageHead } from './PageHead';

export function RuntimeSection() {
  const [data, setData] = useState<RuntimeSettingsResponse | null>(null);
  const [integrations, setIntegrations] = useState<IntegrationsResponse | null>(null);
  const [draft, setDraft] = useState<RuntimeSettings | null>(null);
  const [e2bKey, setE2bKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [rt, intg] = await Promise.all([
        configApi.runtimeSettings(),
        configApi.integrations().catch(() => null),
      ]);
      setData(rt);
      setDraft(rt.settings);
      if (intg) setIntegrations(intg);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const saveRuntime = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft || !data?.canEdit) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await configApi.updateRuntimeSettings(draft);
      setData(updated);
      setDraft(updated.settings);
      setNotice('Runtime settings saved.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const resetRuntime = async () => {
    setError(null);
    setNotice(null);
    try {
      const updated = await configApi.resetRuntimeSettings();
      setData(updated);
      setDraft(updated.settings);
      setNotice('Reset runtime overrides to .env defaults.');
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const saveE2bKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!e2bKey.trim()) return;
    setSavingKey(true);
    setError(null);
    setNotice(null);
    try {
      const res = await configApi.updateIntegrations({ e2bApiKey: e2bKey.trim() });
      setIntegrations(res);
      setE2bKey('');
      setNotice('Saved E2B_API_KEY in encrypted vault.');
      void load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingKey(false);
    }
  };

  const clearE2bKey = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await configApi.updateIntegrations({ e2bApiKey: null });
      setIntegrations(res);
      setNotice('Cleared vault E2B_API_KEY override (using .env if set).');
      void load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const canEdit = Boolean(data?.canEdit);
  const overrides = data?.overrides;
  const diag = data?.diagnostics;
  const e2bInfo = integrations?.integrations.e2b;

  const sourceBadge = (key: keyof RuntimeSettings) => (
    <span className={`wb-pill ${overrides?.[key] ? 'wb-pill--warn' : ''}`}>
      {overrides?.[key] ? 'DB override' : '.env default'}
    </span>
  );

  return (
    <>
      <PageHead
        title="Runtime & System"
        sub="Database-backed runtime overrides with .env fallbacks, integration vault keys, and compute diagnostics."
      />
      {error && <div className="cfg-error">{error}</div>}
      {notice && <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">{notice}</div>}

      {data && !canEdit && (
        <div className="rounded-lg border border-[var(--wb-border-strong)] bg-[var(--wb-panel-muted)] px-3 py-2 text-xs text-[var(--wb-ink-muted)]">
          Read-only view — only the instance owner can modify runtime settings and integration vault keys.
        </div>
      )}

      <section className="cfg-section">
        <div className="cfg-section__label">Runtime Settings</div>
        <form onSubmit={saveRuntime} className="cfg-card p-4 space-y-4">
          {!draft ? (
            <div className="cfg-empty cfg-empty--flat">Loading runtime settings…</div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <label className="space-y-1 block">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--wb-ink-muted)]">Idle suspend (minutes)</span>
                    {sourceBadge('idleSuspendMin')}
                  </div>
                  <input
                    type="number" min={1} max={1440} disabled={!canEdit}
                    className="text-input w-full"
                    value={draft.idleSuspendMin}
                    onChange={(e) => setDraft({ ...draft, idleSuspendMin: Number(e.target.value) || 1 })}
                  />
                </label>

                <label className="space-y-1 block">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--wb-ink-muted)]">Run retention (days)</span>
                    {sourceBadge('retentionDays')}
                  </div>
                  <input
                    type="number" min={1} max={3650} disabled={!canEdit}
                    className="text-input w-full"
                    value={draft.retentionDays}
                    onChange={(e) => setDraft({ ...draft, retentionDays: Number(e.target.value) || 1 })}
                  />
                </label>

                <label className="space-y-1 block">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--wb-ink-muted)]">Max active containers</span>
                    {sourceBadge('maxActiveContainers')}
                  </div>
                  <input
                    type="number" min={1} max={32} disabled={!canEdit}
                    className="text-input w-full"
                    value={draft.maxActiveContainers}
                    onChange={(e) => setDraft({ ...draft, maxActiveContainers: Number(e.target.value) || 1 })}
                  />
                </label>

                <label className="space-y-1 block">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--wb-ink-muted)]">Default voice model</span>
                    {sourceBadge('voiceModel')}
                  </div>
                  <input
                    type="text" maxLength={120} disabled={!canEdit}
                    className="text-input w-full font-mono"
                    placeholder="gpt-realtime or grok-voice-latest"
                    value={draft.voiceModel}
                    onChange={(e) => setDraft({ ...draft, voiceModel: e.target.value })}
                  />
                </label>

                <label className="space-y-1 block">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--wb-ink-muted)]">Default STT model</span>
                    {sourceBadge('sttModel')}
                  </div>
                  <input
                    type="text" maxLength={120} disabled={!canEdit}
                    className="text-input w-full font-mono"
                    placeholder="gpt-4o-mini-transcribe or grok-voice-transcribe-2.0"
                    value={draft.sttModel}
                    onChange={(e) => setDraft({ ...draft, sttModel: e.target.value })}
                  />
                </label>
              </div>

              <div className="space-y-2 border-t border-[var(--wb-border)] pt-3">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-medium text-[var(--wb-ink)] flex items-center gap-2">
                      <span>Capture DVR keyframes</span>
                      {sourceBadge('dvrKeyframesEnabled')}
                    </div>
                    <div className="text-xs text-[var(--wb-ink-subtle)]">Record visual keyframes during browser/desktop steps for replay.</div>
                  </div>
                  <Switch
                    on={draft.dvrKeyframesEnabled}
                    disabled={!canEdit}
                    onChange={(v) => setDraft({ ...draft, dvrKeyframesEnabled: v })}
                    label="Capture DVR keyframes"
                  />
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-medium text-[var(--wb-ink)] flex items-center gap-2">
                      <span>Allow local model URLs</span>
                      {sourceBadge('allowLocalModelUrls')}
                    </div>
                    <div className="text-xs text-[var(--wb-ink-subtle)]">Permit loopback / LAN URLs (e.g. Ollama) for custom model providers.</div>
                  </div>
                  <Switch
                    on={draft.allowLocalModelUrls}
                    disabled={!canEdit}
                    onChange={(v) => setDraft({ ...draft, allowLocalModelUrls: v })}
                    label="Allow local model URLs"
                  />
                </div>
              </div>

              {canEdit && (
                <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                  <ConfirmButton
                    className="cfg-btn cfg-btn--secondary"
                    confirmLabel="Confirm reset"
                    onConfirm={resetRuntime}
                  >
                    Reset to .env defaults
                  </ConfirmButton>
                  <button type="submit" className="cfg-btn cfg-btn--primary" disabled={saving}>
                    {saving ? 'Saving…' : 'Save runtime settings'}
                  </button>
                </div>
              )}
            </>
          )}
        </form>
      </section>

      {/* Vault E2B_API_KEY */}
      {(diag?.computeProvider === 'e2b' || e2bInfo?.configured || canEdit) && (
        <section className="cfg-section">
          <div className="cfg-section__label">E2B Integration Key</div>
          <div className="cfg-card p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-medium text-[var(--wb-ink)]"><code>E2B_API_KEY</code></span>
                <span className={`wb-pill ${e2bInfo?.configured ? 'wb-pill--ok' : 'wb-pill--warn'}`}>
                  {e2bInfo?.configured ? `Configured (${e2bInfo.source})` : 'Not configured'}
                </span>
                {e2bInfo?.keyHint && <code className="cfg-code">{e2bInfo.keyHint}</code>}
              </div>
              {canEdit && e2bInfo?.source === 'vault' && (
                <ConfirmButton confirmLabel="Clear vault key" onConfirm={clearE2bKey}>
                  Clear vault key
                </ConfirmButton>
              )}
            </div>
            {canEdit && (
              <form onSubmit={saveE2bKey} className="flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  autoComplete="off"
                  className="text-input flex-1 min-w-[200px] font-mono"
                  placeholder="Paste E2B API key to store in vault…"
                  aria-label="E2B API key"
                  value={e2bKey}
                  onChange={(e) => setE2bKey(e.target.value)}
                />
                <button type="submit" className="cfg-btn cfg-btn--secondary" disabled={savingKey || !e2bKey.trim()}>
                  {savingKey ? 'Saving…' : 'Save E2B key'}
                </button>
              </form>
            )}
          </div>
        </section>
      )}

      {/* Read-only Diagnostics */}
      {diag && (
        <section className="cfg-section">
          <div className="cfg-section__label">Runtime Diagnostics</div>
          <div className="cfg-card">
            <div className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">
                  <span>Compute Provider: {providerLabel(diag.computeProvider)}</span>
                  <span className={`wb-pill ${diag.localOnly ? 'wb-pill--ok' : ''}`}>{diag.localOnly ? 'Local-only mode' : 'Multi-user mode'}</span>
                  <span className="wb-pill">{diag.subscriptionCliEnabled ? 'CLI subs enabled' : 'CLI subs disabled'}</span>
                  <span className="wb-pill">{diag.aliMemoryConfigured ? 'Ali Memory configured' : 'SQLite memory'}</span>
                </div>
                <div className="cfg-row__sub">
                  Docker: {diag.docker.ready ? 'Ready' : 'Not ready'} · {diag.docker.rootless ? 'Rootless' : 'Root/custom'} · Socket {diag.docker.socketPresent ? 'present' : 'missing'}
                  {diag.docker.dockerHost ? ` (${diag.docker.dockerHost})` : ''}
                </div>
                <div className="cfg-row__sub">
                  E2B: {diag.e2b.baseUrl} (template <code className="cfg-code">{diag.e2b.template}</code>) · key {diag.e2b.keyConfigured ? diag.e2b.keySource : 'missing'} · Composio key {diag.composio.keyConfigured ? diag.composio.keySource : 'missing'}
                </div>
                <div className="cfg-row__sub">
                  Env provider keys: {diag.envProviderKeys.length > 0 ? diag.envProviderKeys.join(', ') : (canEdit ? 'None' : 'Redacted')}
                </div>
              </div>
            </div>
          </div>
        </section>
      )}
    </>
  );
}
