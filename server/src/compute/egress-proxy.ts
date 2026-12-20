import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { isBlockedIp } from '../lib/vault.js';

/**
 * Host-side DNS-pinned SSRF-guarded HTTP/HTTPS CONNECT proxy for `--internal` Docker containers.
 *
 * Security invariants:
 * - Containers run on a Docker `--internal` network (`bothq-isolated`), so the Linux kernel
 *   drops ALL direct IPv4/IPv6 egress (RFC1918, IMDS 169.254.169.254, Tailscale 100.64.0.0/10,
 *   IPv6 ULA/link-local, host gateway) even in unprivileged rootless Docker with zero CAP_NET_ADMIN.
 * - Browser traffic exits ONLY via this host Unix socket (`/sockets/egress.sock`), where every
 *   destination hostname is resolved, checked against `isBlockedIp()` (IPv4 + IPv6, allowLoopback=false),
 *   and TCP-pinned directly to the verified IP.
 */

const ALLOWED_PROXY_PORTS = new Set([80, 443, 8080, 8443]);

export function normalizeDomainAllowlist(raw?: string[] | null): string[] | null {
  if (!raw || !Array.isArray(raw)) return null;
  const cleaned = raw
    .map((h) => String(h).trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0])
    .filter(Boolean);
  return cleaned.length ? [...new Set(cleaned)] : null;
}

export function isHostAllowedByList(hostname: string, allowlist?: string[] | null): boolean {
  const list = normalizeDomainAllowlist(allowlist);
  if (!list || !list.length) return true;
  const host = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
  for (const pattern of list) {
    if (pattern === host) return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      if (suffix && (host === suffix || host.endsWith(`.${suffix}`))) return true;
    }
  }
  return false;
}

export async function resolveVerifiedEgressHost(
  hostname: string,
  port?: number,
  allowlist?: string[] | null,
): Promise<{ address: string; family: 4 | 6 }> {
  if (port !== undefined && !ALLOWED_PROXY_PORTS.has(port)) {
    throw new Error(`Forbidden proxy port: ${port}`);
  }
  const clean = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!clean) throw new Error('Empty proxy target host');
  if (clean === 'localhost' || clean.endsWith('.localhost') || clean.endsWith('.internal')) {
    throw new Error(`Blocked private hostname: ${clean}`);
  }
  if (!isHostAllowedByList(clean, allowlist)) {
    throw new Error(`Blocked by bot egress domain allowlist: ${clean}`);
  }
  const literalFamily = net.isIP(clean);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isBlockedIp(clean, false)) {
      throw new Error(`Blocked private/link-local IP: ${clean}`);
    }
    return { address: clean, family: literalFamily };
  }
  const addrs = await dns.lookup(clean, { all: true, verbatim: true });
  if (!addrs.length) throw new Error(`DNS lookup failed for ${clean}`);
  for (const a of addrs) {
    if (isBlockedIp(a.address, false)) {
      throw new Error(`Blocked private/link-local resolved IP for ${clean}: ${a.address}`);
    }
  }
  const first = addrs[0];
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

export interface EgressProxyHandle {
  socketPath: string;
  setAllowlist(allowlist: string[] | null): void;
  close(): Promise<void>;
}

const activeProxies = new Map<string, EgressProxyHandle>();

export function updateEgressProxyAllowlist(botId: string, allowlist: string[] | null): void {
  const existing = activeProxies.get(botId);
  if (existing) existing.setAllowlist(normalizeDomainAllowlist(allowlist));
}

export async function ensureEgressProxy(
  botId: string,
  socketPath: string,
  allowlist?: string[] | null,
): Promise<EgressProxyHandle> {
  let currentAllowlist = normalizeDomainAllowlist(allowlist);
  const existing = activeProxies.get(botId);
  if (existing && existing.socketPath === socketPath && fs.existsSync(socketPath)) {
    existing.setAllowlist(currentAllowlist);
    return existing;
  }
  if (existing) {
    await existing.close().catch(() => {});
  }
  try { fs.rmSync(socketPath, { force: true }); } catch { /* ignore */ }

  const trackedSockets = new Set<net.Socket>();
  const trackSocket = (sock: net.Socket) => {
    trackedSockets.add(sock);
    sock.once('close', () => trackedSockets.delete(sock));
  };

  const server = http.createServer(async (req, res) => {
    try {
      const targetUrl = new URL(req.url ?? '');
      if (targetUrl.protocol !== 'http:') {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('Use HTTP CONNECT for HTTPS tunnels');
        return;
      }
      const port = Number(targetUrl.port || 80);
      if (!ALLOWED_PROXY_PORTS.has(port)) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('Forbidden port');
        return;
      }
      const target = await resolveVerifiedEgressHost(targetUrl.hostname, port, currentAllowlist);
      const headers = { ...req.headers };
      delete headers['proxy-connection'];
      delete headers['proxy-authorization'];
      headers.host = targetUrl.host;

      const upstream = http.request(
        {
          host: target.address,
          family: target.family,
          port,
          method: req.method,
          path: targetUrl.pathname + targetUrl.search,
          headers,
          timeout: 20_000,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upstream.on('socket', (sock) => trackSocket(sock));
      upstream.on('timeout', () => {
        upstream.destroy(new Error('Upstream timeout'));
      });
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('Upstream error');
      });
      req.pipe(upstream);
    } catch (e: any) {
      if (!res.headersSent) res.writeHead(403, { 'content-type': 'text/plain' });
      res.end(String(e?.message ?? 'Blocked by egress policy'));
    }
  });
  server.on('connection', (sock) => trackSocket(sock));

  server.on('connect', async (req, clientSocket, head) => {
    trackSocket(clientSocket as net.Socket);
    try {
      const authority = String(req.url ?? '');
      const m = authority.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
      if (!m) {
        clientSocket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      const host = m[1];
      const port = Number(m[2]);
      if (!ALLOWED_PROXY_PORTS.has(port)) {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      const target = await resolveVerifiedEgressHost(host, port, currentAllowlist);
      const upstream = net.createConnection({ host: target.address, port, family: target.family }, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      trackSocket(upstream);
      upstream.setTimeout(30_000, () => upstream.destroy());
      upstream.on('error', () => {
        try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch { /* ignore */ }
        clientSocket.destroy();
      });
      clientSocket.on('error', () => upstream.destroy());
    } catch {
      try { clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch { /* ignore */ }
      clientSocket.destroy();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      try { fs.chmodSync(socketPath, 0o660); } catch { /* ignore */ }
      resolve();
    });
  });

  const handle: EgressProxyHandle = {
    socketPath,
    setAllowlist: (next) => {
      currentAllowlist = normalizeDomainAllowlist(next);
    },
    close: () =>
      new Promise<void>((resolve) => {
        activeProxies.delete(botId);
        for (const s of trackedSockets) {
          try { s.destroy(); } catch { /* ignore */ }
        }
        trackedSockets.clear();
        server.close(() => {
          try { fs.rmSync(socketPath, { force: true }); } catch { /* ignore */ }
          resolve();
        });
        server.closeAllConnections?.();
      }),
  };
  activeProxies.set(botId, handle);
  return handle;
}

export async function closeEgressProxy(botId: string): Promise<void> {
  const existing = activeProxies.get(botId);
  if (existing) await existing.close().catch(() => {});
}
