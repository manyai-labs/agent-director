import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { MiddlewareHandler } from 'hono';

/** Error thrown when an incoming streaming upload exceeds the configured byte cap. */
export class PayloadTooLargeError extends Error {
  readonly status = 413;
  readonly maxBytes: number;
  constructor(maxBytes: number, message?: string) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    super(message ?? `File exceeds the ${mb} MB upload limit.`);
    this.name = 'PayloadTooLargeError';
    this.maxBytes = maxBytes;
  }
}

/**
 * Safely decode a URI-encoded header value (such as `X-File-Name`), stripping
 * control characters so malformed client headers cannot corrupt logs or paths.
 */
export function decodeHeaderValue(raw: string | undefined | null, fallback = ''): string {
  if (!raw) return fallback;
  let value = raw.trim();
  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep raw value if it was not percent-encoded
  }
  value = value.replace(/[\r\n\0]+/g, ' ').trim();
  return value || fallback;
}

/**
 * Zero-buffering Content-Length guard for large streaming upload routes.
 *
 * Unlike `hono/body-limit`, this middleware NEVER buffers chunked request streams
 * into RAM. It fast-fails obvious over-limit requests that send `Content-Length`,
 * while `streamToFile()` enforces the exact byte cap chunk-by-chunk as bytes land
 * on disk.
 */
export function streamingContentLengthGuard(maxBytes: number): MiddlewareHandler {
  return async (c, next) => {
    const rawLen = c.req.header('content-length');
    if (rawLen) {
      const parsed = Number.parseInt(rawLen, 10);
      if (Number.isFinite(parsed) && parsed > maxBytes) {
        const mb = Math.round(maxBytes / (1024 * 1024));
        return c.json(
          { error: `Payload too large (exceeds ${mb} MB limit).` },
          413,
          { Connection: 'close' },
        );
      }
    }
    return next();
  };
}

export interface StreamToFileOptions {
  stream: ReadableStream<Uint8Array>;
  destPath: string;
  flags: number;
  mode: number;
  maxBytes: number;
  computeSha256?: boolean;
}

export interface StreamToFileResult {
  byteSize: number;
  sha256: string | null;
}

/**
 * Stream a Web `ReadableStream<Uint8Array>` directly to disk with constant memory
 * overhead, strict incremental byte-limit enforcement, and optional on-the-fly SHA-256.
 * Always closes the handle and removes partial files on error or limit overflow.
 */
export async function streamToFile(opts: StreamToFileOptions): Promise<StreamToFileResult> {
  const fh = await fsp.open(opts.destPath, opts.flags, opts.mode);
  const hash = opts.computeSha256 ? crypto.createHash('sha256') : null;
  const reader = opts.stream.getReader();
  let byteSize = 0;
  let failed = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (byteSize + value.byteLength > opts.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError(opts.maxBytes);
      }

      if (hash) hash.update(value);

      let offset = 0;
      while (offset < value.byteLength) {
        const { bytesWritten } = await fh.write(value, offset, value.byteLength - offset);
        if (bytesWritten <= 0) {
          throw new Error('Short write while saving uploaded file.');
        }
        offset += bytesWritten;
      }
      byteSize += value.byteLength;
    }

    return {
      byteSize,
      sha256: hash ? hash.digest('hex') : null,
    };
  } catch (err) {
    failed = true;
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    try {
      await fh.close();
    } catch {
      /* ignore close errors */
    }
    if (failed) {
      await fsp.unlink(opts.destPath).catch(() => {});
    }
  }
}

/** Synchronous constant-memory (1 MB chunk) SHA-256 file digest. */
export function sha256FileSync(absPath: string): string {
  const fd = fs.openSync(absPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}
