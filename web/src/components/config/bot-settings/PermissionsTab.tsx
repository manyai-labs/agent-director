import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Bot, McpServerSummary } from '@shared/types';
import { useConfigUI } from '../../../configStore';
import { configApi, type PolicyEntry } from '../../../lib/configApi';
import { humanizeTool, policyModeLabel, policyModeOf, TAINT_LABELS } from '../../../lib/format';
import { useStore } from '../../../store';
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

  // Per-bot governance: daily/monthly spend caps, allowed toolkits, assigned MCP servers, egress domain allowlist
  const [dailyCap, setDailyCap] = useState(bot.maxDailySpendUsd != null ? String(bot.maxDailySpendUsd) : '');
  const [monthlyCap, setMonthlyCap] = useState(bot.maxMonthlySpendUsd != null ? String(bot.maxMonthlySpendUsd) : '');
  const [toolkitsCsv, setToolkitsCsv] = useState(bot.allowedToolkits ? bot.allowedToolkits.join(', ') : '');
  const [egressCsv, setEgressCsv] = useState(bot.egressAllowlist ? bot.egressAllowlist.join(', ') : '');
  const [allMcpServers, setAllMcpServers] = useState<McpServerSummary[]>([]);
  const [assignedMcpIds, setAssignedMcpIds] = useState<string[]>([]);
  const [govBusy, setGovBusy] = useState(false);
  const [govNote, setGovNote] = useState<string | null>(null);

  const load = useCallback(() => {
    configApi.policies(bot.id)
      .then((r) => setPolicies(r.policies))
      .catch((e) => { setPolicies([]); setError((e as Error).message); });
    configApi.botMcpServers(bot.id)
      .then((r) => {
        setAllMcpServers(r.servers ?? []);
        setAssignedMcpIds(r.serverIds ?? []);
      })
      .catch(() => {});
  }, [bot.id]);

  useEffect(() => {
    setDailyCap(bot.maxDailySpendUsd != null ? String(bot.maxDailySpendUsd) : '');
    setMonthlyCap(bot.maxMonthlySpendUsd != null ? String(bot.maxMonthlySpendUsd) : '');
    setToolkitsCsv(bot.allowedToolkits ? bot.allowedToolkits.join(', ') : '');
    setEgressCsv(bot.egressAllowlist ? bot.egressAllowlist.join(', ') : '');
  }, [bot.id, bot.maxDailySpendUsd, bot.maxMonthlySpendUsd, bot.allowedToolkits, bot.egressAllowlist]);

  useEffect(() => {
    setGovNote(null);
  }, [bot.id]);

  const toggleMcpAssign = (serverId: string) => {
    setAssignedMcpIds((prev) => (prev.includes(serverId) ? prev.filter((id) => id !== serverId) : [...prev, serverId]));
  };

  const saveGovernance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (govBusy) return;
    setGovBusy(true);
    setError(null);
    setGovNote(null);
    try {
      const parseNum = (v: string): number | null => {
        const t = v.trim();
        if (!t) return null;
        const n = Number(t);
        if (!Number.isFinite(n) || n <= 0) throw new Error('Spend caps must be positive numbers or blank.');
        return n;
      };
      const parseCsv = (v: string): string[] | null => {
        const list = v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        return list.length ? [...new Set(list)] : null;
      };
      const [{ bot: updated }] = await Promise.all([
        configApi.updateBot(bot.id, {
          maxDailySpendUsd: parseNum(dailyCap),
          maxMonthlySpendUsd: parseNum(monthlyCap),
          allowedToolkits: parseCsv(toolkitsCsv),
          egressAllowlist: parseCsv(egressCsv),
        }),
        configApi.setBotMcpServers(bot.id, assignedMcpIds),
      ]);
      const st = useStore.getState();
      st.set({ bots: st.bots.map((b) => (b.id === updated.id ? updated : b)) });
      setGovNote('Saved per-bot budget, tool scope, MCP servers, and egress allowlist.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setGovBusy(false);
    }
  };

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
        <div className="cfg-section__label">Budget, Tool Scope, MCP Servers &amp; Egress Allowlist</div>
        <form onSubmit={saveGovernance} className="cfg-card p-4 space-y-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="block text-[11px] text-[var(--wb-ink-subtle)] mb-1" htmlFor="cfg-bot-daily-cap">Daily spend cap (USD, blank = global)</label>
              <input
                id="cfg-bot-daily-cap"
                className="text-input w-full font-mono"
                placeholder="e.g. 2.00"
                value={dailyCap}
                onChange={(e) => setDailyCap(e.target.value)}
              />
            </div>
            <div>
              <label className="block text-[11px] text-[var(--wb-ink-subtle)] mb-1" htmlFor="cfg-bot-monthly-cap">Monthly spend cap (USD, blank = global)</label>
              <input
                id="cfg-bot-monthly-cap"
                className="text-input w-full font-mono"
                placeholder="e.g. 25.00"
                value={monthlyCap}
                onChange={(e) => setMonthlyCap(e.target.value)}
              />
            </div>
          </div>
          <div>
            <label className="block text-[11px] text-[var(--wb-ink-subtle)] mb-1" htmlFor="cfg-bot-toolkits">Allowed Composio toolkits (comma-separated, blank = all connected apps)</label>
            <input
              id="cfg-bot-toolkits"
              className="text-input w-full font-mono"
              placeholder="e.g. github, slack, gmail"
              value={toolkitsCsv}
              onChange={(e) => setToolkitsCsv(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-[11px] text-[var(--wb-ink-subtle)] mb-1" htmlFor="cfg-bot-egress">Sandbox egress domain allowlist (blank = all public hosts minus private/IMDS)</label>
            <input
              id="cfg-bot-egress"
              className="text-input w-full font-mono"
              placeholder="e.g. api.github.com, *.docs.rs"
              value={egressCsv}
              onChange={(e) => setEgressCsv(e.target.value)}
            />
          </div>
          <div>
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-[11px] text-[var(--wb-ink-subtle)]">Assigned External MCP Servers</span>
              <button
                type="button"
                className="link-btn link-btn--small"
                onClick={() => useConfigUI.getState().openAppSettings('apps')}
              >
                Manage MCP servers →
              </button>
            </div>
            {allMcpServers.length === 0 ? (
              <div className="text-xs text-[var(--wb-ink-subtle)]">No external MCP servers added yet.</div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {allMcpServers.map((s) => (
                  <label key={s.id} className="flex items-center gap-1.5 rounded-lg border border-[var(--wb-border)] px-2.5 py-1 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={assignedMcpIds.includes(s.id)}
                      onChange={() => toggleMcpAssign(s.id)}
                    />
                    <span>{s.name}</span>
                    <span className="text-[10px] text-[var(--wb-ink-subtle)]">({s.toolCount})</span>
                  </label>
                ))}
              </div>
            )}
          </div>
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-xs text-[var(--wb-ink-subtle)]">{govNote ?? 'Applies immediately on the next run.'}</span>
            <button type="submit" className="cfg-btn cfg-btn--primary" disabled={govBusy}>
              {govBusy ? 'Saving…' : 'Save governance'}
            </button>
          </div>
        </form>
      </section>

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
