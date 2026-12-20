import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Bot } from '@shared/types';
import { useConfigUI } from '../../../configStore';
import { configApi, type PolicyEntry } from '../../../lib/configApi';
import { humanizeTool, policyModeLabel, policyModeOf, TAINT_LABELS } from '../../../lib/format';
import { ConfirmButton } from '../ui';

export function PermissionsTab({ bot }: { bot: Bot }) {
  const [policies, setPolicies] = useState<PolicyEntry[] | null>(null);
  const [tool, setTool] = useState('');
  const [mode, setMode] = useState<'allow' | 'ask' | 'block'>('allow');
  const [requireMaxTaint, setRequireMaxTaint] = useState(2);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    configApi.policies(bot.id)
      .then((r) => setPolicies(r.policies))
      .catch((e) => { setPolicies([]); setError((e as Error).message); });
  }, [bot.id]);

  useEffect(() => { load(); }, [load]);

  const resetForm = () => {
    setTool('');
    setMode('allow');
    setRequireMaxTaint(2);
    setEditingId(null);
  };

  useEffect(() => {
    resetForm();
    setNote(null);
    setError(null);
  }, [bot.id]);

  const botRules = useMemo(() => (policies ?? []).filter((p) => p.botId === bot.id), [policies, bot.id]);
  const globalRules = useMemo(() => (policies ?? []).filter((p) => !p.botId), [policies]);

  const savePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = tool.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await configApi.upsertPolicy({
        tool: trimmed,
        mode,
        botId: bot.id,
        requireMaxTaint,
      });
      setNote(editingId ? 'Rule updated.' : 'Bot-scoped rule saved.');
      resetForm();
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (p: PolicyEntry, asOverride = false) => {
    setEditingId(asOverride ? null : p.id);
    setTool(p.tool);
    setMode(policyModeOf(p));
    setRequireMaxTaint(p.requireMaxTaint ?? 2);
    setError(null);
    setNote(asOverride ? `Creating bot override for ${p.tool}` : null);
  };

  const removePolicy = async (p: PolicyEntry) => {
    setError(null);
    setNote(null);
    try {
      await configApi.deletePolicy(p.id || p.tool, bot.id);
      if (editingId === p.id) resetForm();
      setNote('Rule removed.');
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="cfg-page">
      <div className="cfg-page__head">
        <div>
          <div className="cfg-page__title">Permissions</div>
          <div className="cfg-page__sub">Tool policies and taint ceilings for {bot.name}. Bot-scoped rules override inherited global rules (except block, which always wins).</div>
        </div>
      </div>

      <section className="cfg-section">
        <div className="cfg-section__label">{editingId ? `Edit rule for ${bot.name}` : `Add rule for ${bot.name}`}</div>
        <form onSubmit={savePolicy} className="cfg-card p-4 space-y-3">
          <input
            className="text-input w-full"
            placeholder="Tool or pattern (e.g. GMAIL_SEND_EMAIL, SLACK_*)"
            value={tool}
            onChange={(e) => setTool(e.target.value)}
            aria-label="Tool or pattern"
          />
          <div className="flex flex-wrap gap-2">
            <select
              className="text-input flex-1 min-w-[170px]"
              value={mode}
              onChange={(e) => setMode(e.target.value as 'allow' | 'ask' | 'block')}
              aria-label="Policy mode"
            >
              <option value="allow">Allow (auto-allow up to max taint)</option>
              <option value="ask">Ask first (require approval)</option>
              <option value="block">Block (never allow)</option>
            </select>
            <select
              className="text-input flex-1 min-w-[170px]"
              value={requireMaxTaint}
              onChange={(e) => setRequireMaxTaint(Number(e.target.value))}
              aria-label="Max taint level"
            >
              <option value={0}>Max Taint 0 · Untainted only</option>
              <option value={1}>Max Taint 1 · Local Ratified</option>
              <option value={2}>Max Taint 2 · Internal Team</option>
              <option value={3}>Max Taint 3 · External Untrusted</option>
            </select>
          </div>
          {error && <div className="cfg-error">{error}</div>}
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-[var(--wb-ink-subtle)]">{note ?? `Applies only to ${bot.name}.`}</span>
            <div className="flex items-center gap-2">
              {editingId && (
                <button type="button" className="cfg-btn cfg-btn--secondary" onClick={resetForm}>Cancel</button>
              )}
              <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy || !tool.trim()}>
                {busy ? 'Saving…' : editingId ? 'Update rule' : 'Save rule'}
              </button>
            </div>
          </div>
        </form>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Bot-scoped rules{policies ? ` · ${botRules.length}` : ''}</div>
        <div className="cfg-card">
          {policies === null ? (
            <div className="cfg-empty cfg-empty--flat">Loading…</div>
          ) : botRules.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No bot-specific rules for {bot.name} yet.</div>
          ) : (
            botRules.map((p) => {
              const h = humanizeTool(p.tool);
              return (
                <div key={p.id || p.tool} className="cfg-row">
                  <div className="cfg-row__text">
                    <div className="cfg-row__title">
                      <span>{h.app}{h.action ? ` · ${h.action}` : ''}</span>
                      <span className="wb-pill">{bot.name}</span>
                    </div>
                    <div className="cfg-row__sub">
                      {policyModeLabel(p)} · Max taint: {TAINT_LABELS[p.requireMaxTaint] ?? p.requireMaxTaint} · <code className="cfg-code">{p.tool}</code>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => startEdit(p)}>Edit</button>
                    <ConfirmButton confirmLabel="Remove" onConfirm={() => removePolicy(p)}>Delete</ConfirmButton>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      <section className="cfg-section">
        <div className="flex items-center justify-between gap-2">
          <div className="cfg-section__label">Inherited global rules{policies ? ` · ${globalRules.length}` : ''}</div>
          <button
            type="button"
            className="link-btn link-btn--small"
            onClick={() => useConfigUI.getState().openAppSettings('permissions')}
          >
            Manage global rules →
          </button>
        </div>
        <div className="cfg-card">
          {policies === null ? (
            <div className="cfg-empty cfg-empty--flat">Loading…</div>
          ) : globalRules.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No global rules configured.</div>
          ) : (
            globalRules.map((p) => {
              const h = humanizeTool(p.tool);
              return (
                <div key={p.id || `global:${p.tool}`} className="cfg-row">
                  <div className="cfg-row__text">
                    <div className="cfg-row__title">
                      <span>{h.app}{h.action ? ` · ${h.action}` : ''}</span>
                      <span className="wb-pill">Global</span>
                    </div>
                    <div className="cfg-row__sub">
                      {policyModeLabel(p)} · Max taint: {TAINT_LABELS[p.requireMaxTaint] ?? p.requireMaxTaint} · <code className="cfg-code">{p.tool}</code>
                    </div>
                  </div>
                  <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => startEdit(p, true)}>
                    Override
                  </button>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
