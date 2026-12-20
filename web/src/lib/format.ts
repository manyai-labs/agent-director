import type { PolicyEntry } from './configApi';
import { relativeShort } from './time';

export function formatAgo(ts: number): string {
  const r = relativeShort(ts);
  if (r === 'now') return 'just now';
  if (r === 'Yesterday') return 'yesterday';
  return `${r} ago`;
}

export function humanizeTool(slug: string): { app: string; action: string } {
  const parts = slug.split(/[_:]/).filter(Boolean);
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  if (parts.length < 2) return { app: cap(slug), action: '' };
  return { app: cap(parts[0]), action: cap(parts.slice(1).join(' ')) };
}

export const TAINT_LABELS: Record<number, string> = {
  0: '0 · Untainted only',
  1: '1 · Local Ratified',
  2: '2 · Internal Team',
  3: '3 · External Untrusted',
};

export function policyModeOf(p: PolicyEntry): 'allow' | 'ask' | 'block' {
  if (p.v2Mode === 'allow' || p.mode === 'always_allow') return 'allow';
  if (p.v2Mode === 'block' || p.mode === 'blocked') return 'block';
  return 'ask';
}

export function policyModeLabel(p: PolicyEntry): string {
  const m = policyModeOf(p);
  if (m === 'allow') return 'Always allowed';
  if (m === 'block') return 'Never allowed';
  return 'Asks first';
}

export function formatContextWindow(ctx?: number): string | null {
  if (!ctx || !Number.isFinite(ctx) || ctx <= 0) return null;
  if (ctx >= 1_000_000) {
    const m = ctx / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M ctx`;
  }
  if (ctx >= 1_000) return `${Math.round(ctx / 1_000)}k ctx`;
  return `${ctx} ctx`;
}

function formatPriceValue(n: number): string {
  if (n >= 10) return String(Number(n.toFixed(1)));
  if (n >= 1) return String(Number(n.toFixed(2)));
  return String(Number(n.toFixed(4)));
}

export function formatPricing(inPerM?: number, outPerM?: number): string | null {
  if (inPerM === undefined && outPerM === undefined) return null;
  const i = inPerM !== undefined ? `$${formatPriceValue(inPerM)}` : '—';
  const o = outPerM !== undefined ? `$${formatPriceValue(outPerM)}` : '—';
  return `${i} / ${o} per 1M`;
}
