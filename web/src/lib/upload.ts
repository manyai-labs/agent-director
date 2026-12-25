import { ApiError } from './http';

export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MB streaming upload cap
export const MAX_JSON_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MB legacy base64/JSON cap

export interface UploadProgress {
  loaded: number;
  total: number;
  percent: number;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Legacy base64/UTF-8 encoder retained for small JSON-only callers.
 * For large files (up to 500 MB), use `uploadBinaryWithProgress`.
 */
export async function encodeFileForUpload(file: File): Promise<{ content: string; encoding: 'utf8' | 'base64'; bytes: number }> {
  if (file.size > MAX_JSON_UPLOAD_BYTES) {
    throw new Error(`File exceeds ${(MAX_JSON_UPLOAD_BYTES / (1024 * 1024)).toFixed(0)} MB JSON upload limit.`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > MAX_JSON_UPLOAD_BYTES) {
    throw new Error(`File exceeds ${(MAX_JSON_UPLOAD_BYTES / (1024 * 1024)).toFixed(0)} MB JSON upload limit.`);
  }
  const forceBinary =
    file.type.startsWith('image/') ||
    file.type.startsWith('audio/') ||
    file.type.startsWith('video/') ||
    file.type === 'application/pdf' ||
    file.type === 'application/zip' ||
    file.type === 'application/octet-stream' ||
    bytes.includes(0);

  if (!forceBinary) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { content: text, encoding: 'utf8', bytes: bytes.length };
    } catch {
      // Invalid UTF-8 bytes -> encode as base64 binary
    }
  }
  return { content: bytesToBase64(bytes), encoding: 'base64', bytes: bytes.length };
}

/**
 * Stream a browser `File` directly as raw binary via XMLHttpRequest (zero JS memory
 * buffering / zero base64 expansion) with real-time upload progress callbacks.
 */
export function uploadBinaryWithProgress<T>(
  url: string,
  file: File,
  headers: Record<string, string> = {},
  onProgress?: (p: UploadProgress) => void,
  maxBytes: number = MAX_UPLOAD_BYTES,
  signal?: AbortSignal,
): Promise<T> {
  if (file.size > maxBytes) {
    const capMb = Math.round(maxBytes / (1024 * 1024));
    const fileMb = (file.size / (1024 * 1024)).toFixed(1);
    return Promise.reject(new ApiError(413, `File exceeds the ${capMb} MB upload limit (${fileMb} MB).`));
  }
  if (signal?.aborted) {
    return Promise.reject(new ApiError(0, 'File upload was cancelled.'));
  }

  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || 'upload.bin'));
    xhr.setRequestHeader('X-File-Mime', file.type || 'application/octet-stream');
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined && v !== '') xhr.setRequestHeader(k, v);
    }

    const onAbortSignal = () => {
      try {
        xhr.abort();
      } catch {
        /* ignore */
      }
    };
    const cleanupSignal = () => {
      signal?.removeEventListener('abort', onAbortSignal);
    };
    signal?.addEventListener('abort', onAbortSignal, { once: true });

    if (onProgress) {
      xhr.upload.onprogress = (ev) => {
        const total = ev.lengthComputable && ev.total > 0 ? ev.total : file.size || 1;
        const loaded = Math.min(ev.loaded, total);
        const percent = Math.min(100, Math.max(0, Math.round((loaded / total) * 100)));
        onProgress({ loaded, total, percent });
      };
    }

    xhr.onload = () => {
      cleanupSignal();
      const text = xhr.responseText || '';
      let parsed: any = null;
      let parseFailed = false;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
          parseFailed = true;
        }
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (parseFailed) {
          reject(new ApiError(xhr.status, 'Server returned an invalid non-JSON upload response.'));
          return;
        }
        resolve((parsed ?? {}) as T);
      } else {
        const msg = parsed?.error || xhr.statusText || `Upload failed (HTTP ${xhr.status}).`;
        reject(new ApiError(xhr.status || 500, String(msg)));
      }
    };

    xhr.onerror = () => {
      cleanupSignal();
      reject(new ApiError(0, 'Network error during file upload. Check your connection and retry.'));
    };

    xhr.onabort = () => {
      cleanupSignal();
      reject(new ApiError(0, 'File upload was cancelled.'));
    };

    xhr.send(file);
  });
}
