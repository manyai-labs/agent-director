export const MAX_UPLOAD_BYTES = 1_500_000;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function encodeFileForUpload(file: File): Promise<{ content: string; encoding: 'utf8' | 'base64'; bytes: number }> {
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(`File exceeds ${(MAX_UPLOAD_BYTES / 1_000_000).toFixed(1)} MB upload limit.`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw new Error(`File exceeds ${(MAX_UPLOAD_BYTES / 1_000_000).toFixed(1)} MB upload limit.`);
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
