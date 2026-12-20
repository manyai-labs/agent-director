import { useCallback, useEffect, useMemo, useState } from 'react';
import { configApi, type PolicyEntry } from '../../../lib/configApi';
import { humanizeTool, TAINT_LABELS } from '../../../lib/format';
import { useStore } from '../../../store';
import { PageHead } from './PageHead';

export function PermissionsSection() {
  const bots = useStore((s) => s.bots);
  const [policies, setPolicies] = useState<PolicyEntry[] | null>(null);
  const [tool, setTool] = useState('');
  const [botId, setBotId] = useState('');
  const [mode, setMode] = useState<'allow' | 'ask' | 'block'>('allow');
  const [requireMaxTaint, setRequireMaxTaint] = useState(2);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(() => { configApi.policies().then((r) => setPolicies(r.policies)).catch(() => setPolicies([])); }, []);
  useEffect(() => { load(); }, [load]);

  const botById = new Map(bots.map((b) => [b.id, b]));
  const resetForm = () => {
    setTool('');
    setBotId('');
    setMode('allow');
    setRequireMaxTaint(2);
    setEditingId(null);
  };

  const savePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = tool.trim();
    if (!trimmed) return;
    setBusy(true); setNote(null);
    try {
      await configApi.upsertPolicy({
        tool: trimmed,
        mode,
        botId: botId || null,
        requireMaxTaint,
      });
      setNote(editingId ? 'Policy updated.' : 'Policy saved.');
      resetForm();
      load();
    } catch (err) {
      setNote((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (p: PolicyEntry) => {
    setEditingId(p.id);
    setTool(p.tool);
    setBotId(p.botId ?? '');
    setMode(p.v2Mode ?? (p.mode === 'always_allow' ? 'allow' : p.mode === 'blocked' ? 'block' : 'ask'));
    setRequireMaxTaint(p.requireMaxTaint ?? 2);
    setNote(null);
  };

  const removePolicy = async (p: PolicyEntry) => {
    setNote(null);
    try {
      await configApi.deletePolicy(p.id || p.tool, p.botId);
      if (editingId === p.id) resetForm();
      load();
    } catch (err) {
      setNote((err as Error).message);
    }
  };

  const globalWildcard = useMemo(
    () => (policies ?? []).find((p) => !p.botId && p.tool.trim() === '*') ?? null,
    [policies],
  );
  const globalWildcardMode = globalWildcard
    ? (globalWildcard.v2Mode ?? (globalWildcard.mode === 'always_allow' ? 'allow' : globalWildcard.mode === 'blocked' ? 'block' : 'ask'))
    : null;
  const activePreset: 'ask' | 'auto_safe' | 'full_auto' =
    globalWildcardMode === 'allow'
      ? ((globalWildcard?.requireMaxTaint ?? 2) >= 3 ? 'full_auto' : 'auto_safe')
      : 'ask';

  const applyPreset = async (preset: 'ask' | 'auto_safe' | 'full_auto') => {
    setBusy(true);
    setNote(null);
    try {
      if (preset === 'ask') {
        if (globalWildcard) {
          await configApi.deletePolicy(globalWildcard.id || '*', null);
        }
        setNote('Switched to Ask first (default). Bots will ask before running app actions unless allowed below.');
      } else if (preset === 'auto_safe') {
        await configApi.upsertPolicy({ tool: '*', mode: 'allow', botId: null, requireMaxTaint: 2 });
        setNote('Auto-allow enabled with taint guard (Max Taint 2). Specific Ask/Block rules below still apply.');
      } else {
        await configApi.upsertPolicy({ tool: '*', mode: 'allow', botId: null, requireMaxTaint: 3 });
        // Align any existing lower-taint 'allow' rules so bot-scoped entries don't shadow Full Auto.
        const toUpgrade = (policies ?? []).filter((p) => {
          const m = p.v2Mode ?? (p.mode === 'always_allow' ? 'allow' : p.mode === 'blocked' ? 'block' : 'ask');
          return m === 'allow' && p.tool.trim() !== '*' && (p.requireMaxTaint ?? 2) < 3;
        });
        for (const p of toUpgrade) {
          await configApi.upsertPolicy({ tool: p.tool, mode: 'allow', botId: p.botId, requireMaxTaint: 3 });
        }
        setNote('Full Auto enabled. Bots will run all tools without asking unless you add an Ask or Block rule below.');
      }
      load();
    } catch (err) {
      setNote((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const addQuickSafeguard = async (pattern: string, label: string) => {
    setBusy(true);
    setNote(null);
    try {
      await configApi.upsertPolicy({ tool: pattern, mode: 'ask', botId: null, requireMaxTaint: 2 });
      setNote(`Added safeguard: ${label} (${pattern} → Ask first).`);
      load();
    } catch (err) {
      setNote((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const hasException = (pattern: string) =>
    (policies ?? []).some((p) => {
      const m = p.v2Mode ?? (p.mode === 'always_allow' ? 'allow' : p.mode === 'blocked' ? 'block' : 'ask');
      return !p.botId && p.tool.trim().toUpperCase() === pattern.toUpperCase() && (m === 'ask' || m === 'block');
    });

  return (
    <>
      <PageHead title="Permissions" sub="Choose how autonomously your Bots act, and manage global or per-bot exceptions. Block always overrides allow; specific rules override wildcards (*)." />

      <section className="cfg-section">
        <div className="cfg-section__label">Default Approval Mode</div>
        <div className="cfg-card p-4 space-y-3">
          <div className="grid gap-2 sm:grid-cols-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => applyPreset('ask')}
              className={`rounded-xl border p-3 text-left transition ${
                activePreset === 'ask'
                  ? 'border-[var(--wb-accent)] bg-[var(--wb-surface-2)]'
                  : 'border-[var(--wb-border)] hover:bg-[var(--wb-surface-2)]/60'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--wb-ink)]">Ask first</span>
                {activePreset === 'ask' && <span className="wb-pill wb-pill--ok">Active</span>}
              </div>
              <div className="mt-1 text-[11px] text-[var(--wb-ink-subtle)]">
                Confirm app actions and side effects until you choose Always allow.
              </div>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => applyPreset('auto_safe')}
              className={`rounded-xl border p-3 text-left transition ${
                activePreset === 'auto_safe'
                  ? 'border-[var(--wb-accent)] bg-[var(--wb-surface-2)]'
                  : 'border-[var(--wb-border)] hover:bg-[var(--wb-surface-2)]/60'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--wb-ink)]">Auto-allow + Guard</span>
                {activePreset === 'auto_safe' && <span className="wb-pill wb-pill--ok">Active</span>}
              </div>
              <div className="mt-1 text-[11px] text-[var(--wb-ink-subtle)]">
                Allow all tools automatically, but still confirm after reading untrusted external data.
              </div>
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => applyPreset('full_auto')}
              className={`rounded-xl border p-3 text-left transition ${
                activePreset === 'full_auto'
                  ? 'border-[var(--wb-accent)] bg-[var(--wb-surface-2)]'
                  : 'border-[var(--wb-border)] hover:bg-[var(--wb-surface-2)]/60'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--wb-ink)]">Full Auto</span>
                {activePreset === 'full_auto' && <span className="wb-pill wb-pill--ok">Active</span>}
              </div>
              <div className="mt-1 text-[11px] text-[var(--wb-ink-subtle)]">
                Never ask for permission on anything unless you add an Ask or Block rule below.
              </div>
            </button>
          </div>
          {activePreset === 'full_auto' && (
            <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200">
              Full Auto runs tools without pausing even after reading external emails or pages. Add specific <strong>Ask first</strong> or <strong>Block</strong> exceptions below for high-stakes actions.
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span className="text-[11px] text-[var(--wb-ink-subtle)] mr-1">Quick safeguards:</span>
            {[
              { pattern: 'GMAIL_SEND_EMAIL', label: 'Ask before sending email' },
              { pattern: '*_SEND_*', label: 'Ask before any send' },
              { pattern: '*_DELETE_*', label: 'Ask before any delete' },
            ].map((s) => {
              const active = hasException(s.pattern);
              return (
                <button
                  key={s.pattern}
                  type="button"
                  disabled={busy || active}
                  onClick={() => addQuickSafeguard(s.pattern, s.label)}
                  className="cfg-btn cfg-btn--secondary !py-1 !px-2.5 !text-[11px]"
                >
                  {active ? `✓ ${s.label}` : `+ ${s.label}`}
                </button>
              );
            })}
          </div>
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">{editingId ? 'Edit Policy' : 'Add Policy'}</div>
        <form onSubmit={savePolicy} className="cfg-card p-4 space-y-3">
          <div className="flex flex-wrap gap-2">
            <input
              className="text-input flex-1 min-w-[200px]"
              placeholder="Tool or glob pattern (e.g. *, GMAIL_SEND_EMAIL, SLACK_*, *_DELETE_*)"
              aria-label="Tool or glob pattern"
              value={tool}
              onChange={(e) => setTool(e.target.value)}
            />
            <select className="text-input w-auto" value={botId} onChange={(e) => setBotId(e.target.value)} aria-label="Bot scope">
              <option value="">Global (all Bots)</option>
              {bots.filter((b) => b.kind !== 'room').map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </select>
          </div>
          <div className="flex flex-wrap gap-2">
            <select className="text-input flex-1 min-w-[160px]" value={mode} onChange={(e) => setMode(e.target.value as 'allow' | 'ask' | 'block')} aria-label="Policy mode">
              <option value="allow">Allow (auto-allow up to max taint)</option>
              <option value="ask">Ask first (require approval)</option>
              <option value="block">Block (never allow)</option>
            </select>
            <select className="text-input flex-1 min-w-[180px]" value={requireMaxTaint} onChange={(e) => setRequireMaxTaint(Number(e.target.value))} aria-label="Max taint level">
              <option value={0}>Max Taint 0 · Untainted only</option>
              <option value={1}>Max Taint 1 · Local Ratified</option>
              <option value={2}>Max Taint 2 · Internal Team</option>
              <option value={3}>Max Taint 3 · External Untrusted</option>
            </select>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-[var(--wb-ink-subtle)]">{note ?? 'Bot-scoped rules apply only to the selected Bot.'}</span>
            <div className="flex items-center gap-2">
              {editingId && (
                <button type="button" className="cfg-btn cfg-btn--secondary" onClick={resetForm}>Cancel</button>
              )}
              <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy || !tool.trim()}>
                {busy ? 'Saving…' : editingId ? 'Update Policy' : 'Save Policy'}
              </button>
            </div>
          </div>
        </form>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Active Policies{policies ? ` · ${policies.length}` : ''}</div>
        <div className="cfg-card">
          {policies === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : policies.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">Nothing here yet. When you choose “Always allow” on an approval or add a policy above, it shows up here.</div>
          ) : policies.map((p) => {
            const h = humanizeTool(p.tool);
            const scopeBot = p.botId ? botById.get(p.botId) : null;
            const scopeLabel = p.botId ? (scopeBot?.name ?? p.botId) : 'Global';
            const modeLabel = p.v2Mode === 'allow' || p.mode === 'always_allow'
              ? 'Always allowed'
              : p.v2Mode === 'block' || p.mode === 'blocked'
                ? 'Never allowed'
                : 'Asks first';
            return (
              <div key={p.id || `${p.tool}:${p.botId ?? 'global'}`} className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__title">
                    <span>{h.app}{h.action ? ` · ${h.action}` : ''}</span>
                    <span className="wb-pill">{scopeLabel}</span>
                  </div>
                  <div className="cfg-row__sub">
                    {modeLabel} · Max taint: {TAINT_LABELS[p.requireMaxTaint] ?? p.requireMaxTaint} · <code className="cfg-code">{p.tool}</code>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => startEdit(p)}>Edit</button>
                  <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => removePolicy(p)}>Ask again</button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}
