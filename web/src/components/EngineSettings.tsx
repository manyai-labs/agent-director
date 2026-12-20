import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Bot } from '@shared/types';
import {
  api,
  type CliSubscriptionStatus,
  type ModelOption,
  type ProviderCatalogEntry,
  type SanitizedCredential,
} from '../lib/api';
import { configApi } from '../lib/configApi';
import { formatContextWindow, formatPricing } from '../lib/format';
import { useConfigUI } from '../configStore';
import { useStore } from '../store';
import { Icon } from './Icon';

function mergeModelOptions(live: ModelOption[], entry?: ProviderCatalogEntry): ModelOption[] {
  const map = new Map<string, ModelOption>();
  if (entry) {
    for (const m of entry.curatedModels) {
      map.set(m.id, {
        id: m.id,
        label: m.label,
        providerId: entry.id,
        contextWindow: m.contextWindow,
        pricingInputPerM: m.pricingInputPerM,
        pricingOutputPerM: m.pricingOutputPerM,
      });
    }
  }
  for (const m of live) {
    const prev = map.get(m.id);
    map.set(m.id, prev ? {
      ...prev,
      ...m,
      label: m.label || prev.label,
      contextWindow: m.contextWindow ?? prev.contextWindow,
      pricingInputPerM: m.pricingInputPerM ?? prev.pricingInputPerM,
      pricingOutputPerM: m.pricingOutputPerM ?? prev.pricingOutputPerM,
    } : m);
  }
  return Array.from(map.values());
}

interface ModelComboboxProps {
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: ModelOption[];
  placeholder?: string;
}

function ModelCombobox({ id, label, value, onChange, options, placeholder }: ModelComboboxProps) {
  const [open, setOpen] = useState(false);
  const [typing, setTyping] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setTyping(false);
      }
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [open]);

  const filtered = useMemo(() => {
    const q = typing ? value.trim().toLowerCase() : '';
    if (!q) return options;
    return options.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q));
  }, [options, typing, value]);

  useEffect(() => {
    if (!open) return;
    if (!typing && value) {
      const idx = filtered.findIndex((m) => m.id === value);
      setHighlight(idx >= 0 ? idx : 0);
    } else {
      setHighlight(0);
    }
  }, [open, typing, filtered, value]);

  const pick = (modelId: string) => {
    onChange(modelId);
    setTyping(false);
    setOpen(false);
  };

  return (
    <div className="model-combo" ref={wrapRef}>
      <div className="model-combo__input-wrap">
        <input
          id={id}
          type="text"
          role="combobox"
          aria-label={label}
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-activedescendant={open && filtered[highlight] ? `${listboxId}-opt-${highlight}` : undefined}
          aria-autocomplete="list"
          className="model-combo__input"
          placeholder={placeholder}
          value={value}
          onFocus={() => {
            setOpen(true);
            setTyping(false);
          }}
          onChange={(e) => {
            onChange(e.target.value);
            setTyping(true);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              if (!open) setOpen(true);
              else if (filtered.length > 0) setHighlight((h) => (h + 1) % filtered.length);
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              if (!open) setOpen(true);
              else if (filtered.length > 0) setHighlight((h) => (h - 1 + filtered.length) % filtered.length);
            } else if (e.key === 'Enter' && open && filtered.length > 0) {
              const target = filtered[highlight];
              if (target) {
                e.preventDefault();
                pick(target.id);
              }
            } else if (e.key === 'Escape' && open) {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
              setTyping(false);
            }
          }}
        />
        <button
          type="button"
          tabIndex={-1}
          className="model-combo__toggle"
          aria-label={`Browse ${label} models`}
          onClick={() => {
            setOpen((o) => !o);
            setTyping(false);
          }}
        >
          <Icon name="chev_down" size={12} />
        </button>
      </div>
      {open && (options.length > 0 || value.trim().length > 0) && (
        <div id={listboxId} role="listbox" aria-label={`${label} options`} className="model-combo__menu">
          {filtered.length > 0 ? (
            filtered.map((m, idx) => {
              const ctx = formatContextWindow(m.contextWindow);
              const pricing = formatPricing(m.pricingInputPerM, m.pricingOutputPerM);
              const active = idx === highlight || (!typing && m.id === value);
              return (
                <button
                  key={m.id}
                  id={`${listboxId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={m.id === value}
                  className={`model-combo__option${active ? ' is-active' : ''}`}
                  onMouseEnter={() => setHighlight(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(m.id);
                  }}
                >
                  <div className="model-combo__option-top">
                    <span className="truncate">{m.label}</span>
                    {ctx && <span className="text-[11px] font-normal text-[var(--wb-ink-subtle)] shrink-0">{ctx}</span>}
                  </div>
                  <div className="model-combo__option-meta">
                    <span className="truncate">{m.id}</span>
                    {pricing && <span className="shrink-0">{pricing}</span>}
                  </div>
                </button>
              );
            })
          ) : (
            <div className="px-2 py-1.5 text-[11px] text-[var(--wb-ink-subtle)]">
              {value.trim()
                ? <>Custom model ID: <code className="font-mono text-[var(--wb-ink)]">{value.trim()}</code></>
                : 'Type any model ID'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Per-bot Model, Auth Preference, Ordered Fallback Chain (`BackupAis` pattern), and 3-Tier Compute Selector.
 */
export function EngineSettings({ bot }: { bot: Bot }) {
  const [catalog, setCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [creds, setCreds] = useState<SanitizedCredential[]>([]);
  const [cli, setCli] = useState<CliSubscriptionStatus | null>(null);
  const [subscriptionCliAllowed, setSubscriptionCliAllowed] = useState(true);
  const [envProviderKeys, setEnvProviderKeys] = useState<string[]>([]);
  const [providersLoaded, setProvidersLoaded] = useState(false);

  const [provider, setProvider] = useState(bot.provider ?? '');
  const [model, setModel] = useState(bot.model ?? '');
  const [authPref, setAuthPref] = useState<'subscription_first' | 'api_key_only' | 'subscription_only'>(bot.authPreference ?? 'subscription_first');
  const [fallbackProvider, setFallbackProvider] = useState(bot.fallbackProviderId ?? '');
  const [fallbackModel, setFallbackModel] = useState(bot.fallbackModelId ?? '');
  const [computeTier, setComputeTier] = useState<'headless' | 'browser' | 'desktop'>(bot.computeTier ?? 'headless');
  const [models, setModels] = useState<ModelOption[]>([]);
  const [fallbackModels, setFallbackModels] = useState<ModelOption[]>([]);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    setProvider(bot.provider ?? '');
    setModel(bot.model ?? '');
    setAuthPref(bot.authPreference ?? 'subscription_first');
    setFallbackProvider(bot.fallbackProviderId ?? '');
    setFallbackModel(bot.fallbackModelId ?? '');
    setComputeTier(bot.computeTier ?? 'headless');
    setNote(null);
  }, [bot.id, bot.provider, bot.model, bot.authPreference, bot.fallbackProviderId, bot.fallbackModelId, bot.computeTier]);

  const loadCatalog = useCallback(() => {
    api.providers()
      .then((r) => {
        setCatalog(r.catalog);
        setCreds(r.credentials);
        setCli(r.cliStatus);
        setSubscriptionCliAllowed(r.subscriptionCliAllowed);
        setEnvProviderKeys(r.envProviderKeys ?? []);
        setProvidersLoaded(true);
      })
      .catch(() => {});
  }, []);

  useEffect(() => { loadCatalog(); }, [loadCatalog]);

  useEffect(() => {
    if (!provider) { setModels([]); return; }
    if (!providersLoaded) return;
    let alive = true;
    const entry = catalog.find((c) => c.id === provider);
    if (entry) setModels(mergeModelOptions([], entry));
    api.providerModels(provider)
      .then((r) => { if (alive) setModels(mergeModelOptions(r.models, entry)); })
      .catch(() => {
        if (alive) setModels(mergeModelOptions([], entry));
      });
    return () => { alive = false; };
  }, [provider, catalog, providersLoaded]);

  useEffect(() => {
    if (!fallbackProvider) { setFallbackModels([]); return; }
    if (!providersLoaded) return;
    let alive = true;
    const entry = catalog.find((c) => c.id === fallbackProvider);
    if (entry) setFallbackModels(mergeModelOptions([], entry));
    api.providerModels(fallbackProvider)
      .then((r) => { if (alive) setFallbackModels(mergeModelOptions(r.models, entry)); })
      .catch(() => {
        if (alive) setFallbackModels(mergeModelOptions([], entry));
      });
    return () => { alive = false; };
  }, [fallbackProvider, catalog, providersLoaded]);

  const effectiveAuthPref = subscriptionCliAllowed ? authPref : 'api_key_only';
  const savedAuthPref = subscriptionCliAllowed ? (bot.authPreference ?? 'subscription_first') : 'api_key_only';

  const changed =
    provider !== (bot.provider ?? '') ||
    model.trim() !== (bot.model ?? '') ||
    effectiveAuthPref !== savedAuthPref ||
    fallbackProvider !== (bot.fallbackProviderId ?? '') ||
    fallbackModel.trim() !== (bot.fallbackModelId ?? '') ||
    computeTier !== (bot.computeTier ?? 'headless');

  const isConnected = (pid: string) => {
    if (creds.some((c) => c.providerId === pid && c.status !== 'disabled')) return true;
    if (subscriptionCliAllowed && pid === 'anthropic' && cli?.claude.authenticated) return true;
    if (subscriptionCliAllowed && pid === 'openai' && cli?.codex.authenticated) return true;
    if (envProviderKeys.includes(pid)) return true;
    return false;
  };

  const anyConnected = catalog.some((p) => isConnected(p.id));
  const missingProviderAuth = providersLoaded && (provider ? !isConnected(provider) : !anyConnected);

  const save = async () => {
    if (!changed || saving) return;
    setSaving(true);
    setNote(null);
    try {
      await configApi.setEngine(bot.id, {
        provider: provider || null,
        model: model.trim() || null,
        authPreference: effectiveAuthPref,
        fallbackProviderId: fallbackProvider || null,
        fallbackModelId: fallbackModel.trim() || null,
        computeTier,
      });
      await useStore.getState().loadBots();
      setNote('Saved.');
      setTimeout(() => setNote(null), 2000);
    } catch (e) {
      setNote(`Couldn’t save: ${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  const modelInputId = useId();
  const fallbackInputId = useId();
  const selectedEntry = catalog.find((c) => c.id === provider);
  const fbEntry = catalog.find((c) => c.id === fallbackProvider);

  return (
    <div className="panel-card p-3 space-y-2.5 text-xs">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[var(--wb-ink-muted)] shrink-0">Provider</span>
        <select
          aria-label="Provider"
          className="rounded-md border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2 py-1 text-xs flex-1 max-w-[260px] min-w-[140px]"
          value={provider}
          onChange={(e) => {
            const p = e.target.value;
            setProvider(p);
            const entry = catalog.find((c) => c.id === p);
            if (entry?.curatedModels[0]) setModel(entry.curatedModels[0].id);
          }}
        >
          <option value="">Auto (Default)</option>
          {catalog.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}{isConnected(p.id) ? ' ✓' : ''}
            </option>
          ))}
        </select>
      </div>

      {missingProviderAuth && (
        <div
          role="alert"
          className="rounded-lg px-2.5 py-2 text-[11px] flex flex-col gap-1 border border-[var(--wb-border)]"
          style={{ background: 'var(--wb-warn-bg)', color: 'var(--wb-warn-ink)' }}
        >
          <span>
            {provider
              ? `No active API key or CLI subscription found for ${selectedEntry?.name ?? provider}.`
              : 'No active model provider key or CLI subscription is connected yet.'}
          </span>
          <button
            type="button"
            className="link-btn link-btn--small self-start !px-0 underline"
            style={{ color: 'inherit' }}
            onClick={() => useConfigUI.getState().openAppSettings('providers')}
          >
            Manage providers &amp; keys →
          </button>
        </div>
      )}

      <div className="flex items-center justify-between gap-3">
        <label htmlFor={modelInputId} className="text-[var(--wb-ink-muted)] shrink-0">Model</label>
        <div className="flex-1 max-w-[260px] min-w-[140px]">
          <ModelCombobox
            id={modelInputId}
            label="Model"
            value={model}
            onChange={setModel}
            options={models}
            placeholder={selectedEntry?.curatedModels[0]?.id ?? 'Model id'}
          />
        </div>
      </div>

      <div className="flex items-center justify-between gap-3">
        <span className="text-[var(--wb-ink-muted)] shrink-0">Auth routing</span>
        <select
          aria-label="Auth preference"
          className="rounded-md border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2 py-1 text-xs flex-1 max-w-[260px] min-w-[140px]"
          value={effectiveAuthPref}
          onChange={(e) => setAuthPref(e.target.value as 'subscription_first' | 'api_key_only' | 'subscription_only')}
        >
          {subscriptionCliAllowed && (
            <option value="subscription_first">Subscription first → API fallback</option>
          )}
          <option value="api_key_only">API key / OAuth only</option>
          {subscriptionCliAllowed && (
            <option value="subscription_only">Local CLI subscription only</option>
          )}
        </select>
      </div>

      <div className="flex items-center justify-between gap-3">
        <span className="text-[var(--wb-ink-muted)] shrink-0">Fallback</span>
        <select
          aria-label="Fallback provider"
          className="rounded-md border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2 py-1 text-xs flex-1 max-w-[260px] min-w-[140px]"
          value={fallbackProvider}
          onChange={(e) => {
            const p = e.target.value;
            setFallbackProvider(p);
            const entry = catalog.find((c) => c.id === p);
            if (entry?.curatedModels[0]) setFallbackModel(entry.curatedModels[0].id);
            else if (!p) setFallbackModel('');
          }}
        >
          <option value="">Same-provider API key</option>
          {catalog.map((p) => (
            <option key={p.id} value={p.id}>{p.name}{isConnected(p.id) ? ' ✓' : ''}</option>
          ))}
        </select>
      </div>

      {fallbackProvider && (
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={fallbackInputId} className="text-[var(--wb-ink-muted)] shrink-0">Fallback model</label>
          <div className="flex-1 max-w-[260px] min-w-[140px]">
            <ModelCombobox
              id={fallbackInputId}
              label="Fallback model"
              value={fallbackModel}
              onChange={setFallbackModel}
              options={fallbackModels}
              placeholder={fbEntry?.curatedModels[0]?.id ?? 'Fallback model id'}
            />
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-3">
        <span className="text-[var(--wb-ink-muted)] shrink-0">Compute tier</span>
        <select
          aria-label="Compute tier"
          className="rounded-md border border-[var(--wb-border-strong)] bg-[var(--wb-panel)] px-2 py-1 text-xs flex-1 max-w-[260px] min-w-[140px]"
          value={computeTier}
          onChange={(e) => setComputeTier(e.target.value as 'headless' | 'browser' | 'desktop')}
        >
          <option value="headless">Tier 1 · Headless (0 MB)</option>
          <option value="browser">Tier 2 · Chromium CDP (~300 MB)</option>
          <option value="desktop">Tier 3 · Full X11 Desktop</option>
        </select>
      </div>

      <div className="flex items-center justify-between pt-1">
        <button
          type="button"
          className="link-btn link-btn--small"
          onClick={() => useConfigUI.getState().openAppSettings('providers')}
        >
          Manage providers &amp; keys →
        </button>
        <button type="button" className="btn btn--sm btn--bot" disabled={!changed || saving} onClick={save}>
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
      {note && <div className="text-[11px] text-[var(--wb-ink-muted)]">{note}</div>}
    </div>
  );
}
