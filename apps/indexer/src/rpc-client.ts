import { MAX_RPC_BODY_BYTES } from '@noid-cloud/shared';
import { extractJsonRpcEnvelopeRaw } from './raw-json.js';

const CONTENT_LENGTH_RE = /^\d+$/;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export class RpcError extends Error {
  readonly code: number | null;
  readonly errorRaw: string;
  readonly url: string;

  constructor(message: string, code: number | null, errorRaw: string, url: string) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.errorRaw = errorRaw;
    this.url = url;
  }
}

export class RpcTransportError extends Error {
  readonly url: string;
  readonly status?: number;

  constructor(message: string, url: string, status?: number) {
    super(message);
    this.name = 'RpcTransportError';
    this.url = url;
    this.status = status;
  }
}

export interface RpcClientOptions {
  urls: readonly string[];
  timeoutMs?: number;
  maxBodyBytes?: number;
  fetchImpl?: typeof fetch;
}

export interface RpcCallResult {
  resultRaw: string;
  nodeUrl: string;
  failedOver: boolean;
}

function isContentLengthTooLarge(rawHeader: string | null, maxBytes: number): boolean {
  if (rawHeader === null) return false;
  const trimmed = rawHeader.trim();
  if (!CONTENT_LENGTH_RE.test(trimmed)) return false;
  const value = Number(trimmed);
  return !Number.isFinite(value) || value > maxBytes;
}

async function readStreamUtf8WithLimit(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  url: string,
): Promise<string> {
  if (stream === null) return '';

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new RpcTransportError(
          `RPC response exceeded MAX_RPC_BODY_BYTES (${maxBytes})`,
          url,
        );
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (err instanceof RpcTransportError) throw err;
    throw new RpcTransportError(
      `Failed reading RPC response body: ${err instanceof Error ? err.message : String(err)}`,
      url,
    );
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return UTF8_DECODER.decode(combined);
  } catch {
    throw new RpcTransportError('RPC response body is not valid UTF-8', url);
  }
}

/**
 * Sticky-primary HTTP JSON-RPC 2.0 client for Parano1d nodes.
 *
 * Security & precision guarantees:
 * - HTTP JSON-RPC 2.0 only (no WebSockets).
 * - `redirect: 'manual'` refuses any 3xx redirect.
 * - Strict `MAX_RPC_BODY_BYTES` cap via Content-Length + streaming byte counter.
 * - Reads verbatim UTF-8 body so u64 values are never rounded by JSON.parse.
 * - Fails over to secondary URLs only on transport errors, HTTP 5xx, or timeouts;
 *   never retries HTTP 200 JSON-RPC application errors.
 */
export class Parano1dRpcClient {
  private readonly urls: string[];
  private readonly timeoutMs: number;
  private readonly maxBodyBytes: number;
  private readonly fetchImpl: typeof fetch;
  private primaryIndex = 0;
  private nextId = 1;

  constructor(options: RpcClientOptions) {
    if (options.urls.length === 0) {
      throw new Error('Parano1dRpcClient requires at least one URL');
    }
    this.urls = options.urls.map((u) => u.trim());
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxBodyBytes = options.maxBodyBytes ?? MAX_RPC_BODY_BYTES;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getActiveUrl(): string {
    return this.urls[this.primaryIndex]!;
  }

  getUrls(): readonly string[] {
    return this.urls;
  }

  /**
   * Calls a JSON-RPC method and returns the verbatim raw JSON string of `result`.
   */
  async callRaw(
    method: string,
    params: unknown = [],
    signal?: AbortSignal,
  ): Promise<RpcCallResult> {
    const startIndex = this.primaryIndex;
    let lastError: unknown;

    for (let attempt = 0; attempt < this.urls.length; attempt += 1) {
      const idx = (startIndex + attempt) % this.urls.length;
      const url = this.urls[idx]!;
      const id = this.nextId++;

      try {
        const resultRaw = await this.callSingleNode(url, method, params, id, signal);
        const failedOver = idx !== startIndex;
        if (failedOver) {
          this.primaryIndex = idx;
        }
        return { resultRaw, nodeUrl: url, failedOver };
      } catch (err) {
        // Never fail over on HTTP 200 JSON-RPC application errors or caller aborts.
        if (err instanceof RpcError) {
          throw err;
        }
        if (signal?.aborted) {
          throw err;
        }
        lastError = err;
        // Do not retry non-5xx 4xx HTTP errors except 408/429.
        if (
          err instanceof RpcTransportError &&
          err.status !== undefined &&
          err.status >= 400 &&
          err.status < 500 &&
          err.status !== 408 &&
          err.status !== 429
        ) {
          throw err;
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new RpcTransportError(`All RPC endpoints failed for ${method}`, this.getActiveUrl());
  }

  private async callSingleNode(
    url: string,
    method: string,
    params: unknown,
    id: number,
    externalSignal?: AbortSignal,
  ): Promise<string> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutSignal])
      : timeoutSignal;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
        redirect: 'manual',
        signal,
      });
    } catch (err) {
      throw new RpcTransportError(
        `RPC transport error calling ${method} on ${url}: ${err instanceof Error ? err.message : String(err)}`,
        url,
      );
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new RpcTransportError(
        `Unexpected redirect (${response.status}) from ${url}`,
        url,
        response.status,
      );
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new RpcTransportError(
        `RPC ${method} returned HTTP ${response.status}`,
        url,
        response.status,
      );
    }

    if (isContentLengthTooLarge(response.headers.get('content-length'), this.maxBodyBytes)) {
      await response.body?.cancel().catch(() => {});
      throw new RpcTransportError(
        `RPC ${method} response exceeds MAX_RPC_BODY_BYTES (${this.maxBodyBytes})`,
        url,
      );
    }

    const bodyText = await readStreamUtf8WithLimit(response.body, this.maxBodyBytes, url);
    const envelope = extractJsonRpcEnvelopeRaw(bodyText);
    if (!envelope.ok) {
      if (envelope.kind === 'rpc_error') {
        throw new RpcError(envelope.message, envelope.code, envelope.errorRaw, url);
      }
      throw new RpcTransportError(envelope.message, url);
    }

    return envelope.resultRaw;
  }
}
