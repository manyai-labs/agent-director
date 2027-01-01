import { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { legalApi } from '../../../lib/legalApi';

export interface ExternalCrmPresetCardProps {
  disabled: boolean;
  onInstalled: (message: string) => void;
  onError: (message: string) => void;
}

/**
 * Stage 2 Optional External Business-Development CRM MCP Presets:
 * - #1 Relaticle (self-hosted or cloud Streamable HTTP MCP, AGPLv3 §7 MCP exception)
 * - #2 Twenty CRM (strictly for non-privileged `standard_cloud` marketing/BD leads)
 * Protected server-side by `crm-mcp-guard.ts` + SHA-256 tool-fingerprint drift audit.
 */
export function ExternalCrmPresetCard({ disabled, onInstalled, onError }: ExternalCrmPresetCardProps) {
  const [preset, setPreset] = useState<'relaticle' | 'twenty'>('relaticle');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim() || busy || disabled) return;
    setBusy(true);
    try {
      const res = await legalApi.installCrmMcpPreset({
        preset,
        url: url.trim(),
        authMode: secret.trim() ? 'bearer' : 'none',
        ...(secret.trim() ? { secret: secret.trim() } : {}),
      });
      setUrl('');
      setSecret('');
      onInstalled(
        `Configured ${res.server.name} (${res.server.toolCount} tools, SHA-256 fingerprinted). ` +
          `Pre-retention BD only — privileged/R.30.1/By-Law 7.1 outbound writes are hard-blocked.`,
      );
    } catch (err) {
      onError((err as Error).message || 'Failed to install external CRM MCP preset.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-3 space-y-2.5"
      data-testid="crm-external-presets"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-semibold text-[var(--wb-ink)]">
          External Business-Development CRM MCP Bridge (Optional · Pre-Retention Only)
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className={`cfg-btn text-xs ${preset === 'relaticle' ? 'cfg-btn--primary' : 'cfg-btn--secondary'}`}
            onClick={() => {
              setPreset('relaticle');
              if (!url) setUrl('http://127.0.0.1:8080/mcp');
            }}
          >
            + Add Relaticle BD CRM
          </button>
          <button
            type="button"
            className={`cfg-btn text-xs ${preset === 'twenty' ? 'cfg-btn--primary' : 'cfg-btn--secondary'}`}
            onClick={() => {
              setPreset('twenty');
              if (!url || url.startsWith('http://127.0.0.1')) setUrl('https://crm.example.com/mcp');
            }}
          >
            + Add Twenty BD CRM
          </button>
        </div>
      </div>

      <div className="flex items-start gap-1.5 text-[11px] text-amber-800 dark:text-amber-300">
        <ShieldAlert size={13} className="shrink-0 mt-0.5" />
        <span>
          <strong>Privilege Wall:</strong> Use only for pre-retention marketing/BD leads.{' '}
          <code>strict_local</code> matters, ON R. 30.1 discovery, Crown disclosure, and By-Law 7.1 KYC data are
          fail-closed blocked from leaving Chief of Staff.
        </span>
      </div>

      <form onSubmit={submit} className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <input
          className="text-input font-mono sm:col-span-2"
          placeholder={
            preset === 'relaticle'
              ? 'Relaticle Streamable HTTP MCP URL (e.g. http://127.0.0.1:8080/mcp)'
              : 'Twenty CRM MCP URL (standard_cloud only)'
          }
          aria-label="External CRM MCP URL"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <div className="flex items-center gap-1.5">
          <input
            type="password"
            autoComplete="off"
            className="text-input flex-1 min-w-0 font-mono"
            placeholder="Bearer token (optional)"
            aria-label="External CRM Bearer token"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
          />
          <button
            type="submit"
            className="cfg-btn cfg-btn--primary shrink-0"
            disabled={disabled || busy || !url.trim()}
          >
            {busy ? 'Saving…' : 'Connect'}
          </button>
        </div>
      </form>
    </div>
  );
}
