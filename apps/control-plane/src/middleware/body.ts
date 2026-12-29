import type { Context } from 'hono';

export const MAX_CONTROL_PLANE_BODY_BYTES = 64 * 1024;

const CONTENT_LENGTH_RE = /^\d+$/;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export type BodyReadResult =
  | { ok: true; text: string; byteLength: number }
  | { ok: false; reason: 'too_large' | 'invalid_utf8' | 'read_error' };

export function isContentLengthTooLarge(rawHeader: string | undefined, maxBytes: number): boolean {
  if (rawHeader === undefined) {
    return false;
  }
  const trimmed = rawHeader.trim();
  if (!CONTENT_LENGTH_RE.test(trimmed)) {
    return false;
  }
  const value = Number(trimmed);
  return !Number.isFinite(value) || value > maxBytes;
}

/**
 * Reads a Web `ReadableStream<Uint8Array>` as strict UTF-8 up to `maxBytes`.
 * Cancels the underlying reader as soon as the limit is exceeded.
 */
export async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<BodyReadResult> {
  if (stream === null) {
    return { ok: true, text: '', byteLength: 0 };
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return { ok: false, reason: 'read_error' };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return { ok: true, text: UTF8_DECODER.decode(combined), byteLength: totalBytes };
  } catch {
    return { ok: false, reason: 'invalid_utf8' };
  }
}

/**
 * Early-checks `Content-Length` and stream-reads a Hono request body with a strict byte cap.
 */
export async function readBoundedBodyText(
  c: Context,
  maxBytes: number = MAX_CONTROL_PLANE_BODY_BYTES,
): Promise<BodyReadResult> {
  if (isContentLengthTooLarge(c.req.header('content-length'), maxBytes)) {
    return { ok: false, reason: 'too_large' };
  }
  return readStreamWithLimit(c.req.raw.body, maxBytes);
}
