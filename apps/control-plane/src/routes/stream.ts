import { Hono, type Context } from 'hono';
import {
  RPC_ORIGIN_DENIED_MESSAGE,
  SHARED_API_KEY_PREFIX,
  matchRpcRequestOrigin,
  stripTrailingSlashes,
} from '@noid-cloud/shared';
import type { SharedApiKeysStore } from '../db/types.js';
import { applyRateLimitHeaders, type RateLimitResult } from '../middleware/rate-limit.js';
import { extractBearerToken, hashToken, verifyToken } from '../security/tokens.js';
import {
  createSlidingWindowKeyRateLimiter,
  type SlidingWindowKeyRateLimiter,
} from '../shared-pool/index.js';

const RATE_LIMIT_WINDOW_MS = 60_000;
const TOUCH_LAST_USED_INTERVAL_MS = 60_000;
const ALLOWED_STREAM_QUERY_KEYS = new Set(['since_seq', 'types', 'raw_ints']);
const CORS_EXPOSE_HEADERS =
  'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After, X-Indexer-Lossless-Ints';

interface CorsHeaders {
  allowOrigin: string;
  varyOrigin: boolean;
}

const WILDCARD_CORS: CorsHeaders = {
  allowOrigin: '*',
  varyOrigin: false,
};

function applyCorsHeaders(
  headers: Headers,
  cors: CorsHeaders,
  isPreflight = false,
): void {
  headers.set('Access-Control-Allow-Origin', cors.allowOrigin);
  if (cors.varyOrigin) {
    const existing = headers.get('Vary');
    if (!existing) {
      headers.set('Vary', 'Origin');
    } else {
      const tokens = existing
        .split(',')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);
      if (!tokens.includes('origin')) {
        headers.set('Vary', `${existing}, Origin`);
      }
    }
  }
  headers.set('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
  if (isPreflight) {
    headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Authorization, Last-Event-ID');
    headers.set('Access-Control-Max-Age', '600');
  }
}

function buildStreamQueryString(c: Context): string {
  const rawQuery = c.req.query();
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(rawQuery)) {
    if (ALLOWED_STREAM_QUERY_KEYS.has(key) && value !== undefined && value.length > 0) {
      params.set(key, value);
    }
  }
  const encoded = params.toString();
  return encoded.length > 0 ? `?${encoded}` : '';
}

export interface StreamRouteDeps {
  indexerUrl: string;
  sharedKeysRepo?: Pick<SharedApiKeysStore, 'findActiveByHash' | 'touchLastUsed'>;
  keyLimiter?: SlidingWindowKeyRateLimiter;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Mounts authenticated `GET /v1/stream` (and `OPTIONS /v1/stream`) SSE proxy
 * forwarding directly to `${indexerUrl}/stream` without buffering.
 * Aborts the upstream fetch cleanly when the client disconnects.
 */
export function createStreamRoute(deps: StreamRouteDeps): Hono {
  const router = new Hono();
  const baseUrl = stripTrailingSlashes(deps.indexerUrl);
  const fetchFn = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;

  const keyLimiter =
    deps.keyLimiter ??
    createSlidingWindowKeyRateLimiter({
      windowMs: RATE_LIMIT_WINDOW_MS,
      now,
    });

  const lastTouchByKey = new Map<string, number>();

  const maybeTouchLastUsed = (keyId: string, nowMs: number): void => {
    const previous = lastTouchByKey.get(keyId);
    if (previous !== undefined && nowMs - previous < TOUCH_LAST_USED_INTERVAL_MS) {
      return;
    }
    lastTouchByKey.set(keyId, nowMs);
    if (!deps.sharedKeysRepo) {
      return;
    }
    try {
      void Promise.resolve(
        deps.sharedKeysRepo.touchLastUsed(keyId, new Date(nowMs).toISOString()),
      ).catch(() => {});
    } catch {
      // Best-effort telemetry update.
    }
  };

  const jsonError = (
    status: 400 | 401 | 403 | 429 | 502 | 503,
    error: string,
    headers: Headers,
    extra: Record<string, unknown> = {},
  ): Response => {
    headers.set('Content-Type', 'application/json');
    return new Response(JSON.stringify({ error, ...extra }), { status, headers });
  };

  const authenticate = async (
    c: Context,
  ): Promise<{ ok: true; headers: Headers; rateLimit: RateLimitResult } | { ok: false; response: Response }> => {
    if (!deps.sharedKeysRepo) {
      const headers = new Headers();
      applyCorsHeaders(headers, WILDCARD_CORS);
      return {
        ok: false,
        response: jsonError(503, 'Stream API key auth is not configured', headers),
      };
    }

    const token = extractBearerToken(c.req.header('authorization'));
    if (
      !token ||
      !token.startsWith(SHARED_API_KEY_PREFIX) ||
      token.length <= SHARED_API_KEY_PREFIX.length
    ) {
      const headers = new Headers();
      applyCorsHeaders(headers, WILDCARD_CORS);
      return {
        ok: false,
        response: jsonError(401, 'Missing or malformed API key', headers),
      };
    }

    const keyHash = hashToken(token);
    const keyRecord = await deps.sharedKeysRepo.findActiveByHash(keyHash);
    if (!keyRecord || keyRecord.revokedAt !== null || !verifyToken(token, keyRecord.keyHash)) {
      const headers = new Headers();
      applyCorsHeaders(headers, WILDCARD_CORS);
      return {
        ok: false,
        response: jsonError(401, 'Invalid or revoked API key', headers),
      };
    }

    const originMatch = matchRpcRequestOrigin(c.req.header('origin'), keyRecord.allowedOrigins);
    if (!originMatch.allowed) {
      return {
        ok: false,
        response: jsonError(403, RPC_ORIGIN_DENIED_MESSAGE, new Headers()),
      };
    }

    const headers = new Headers();
    applyCorsHeaders(headers, {
      allowOrigin: originMatch.echoOrigin,
      varyOrigin: originMatch.varyOrigin,
    });

    const rateLimit = keyLimiter.check(keyRecord.id, keyRecord.rateLimitRpm, 1);
    applyRateLimitHeaders(headers, rateLimit);
    if (!rateLimit.allowed) {
      return {
        ok: false,
        response: jsonError(429, 'Rate limit exceeded', headers, {
          retryAfterSeconds: rateLimit.retryAfterSeconds,
        }),
      };
    }

    maybeTouchLastUsed(keyRecord.id, now());
    return { ok: true, headers, rateLimit };
  };

  router.options('/v1/stream', () => {
    const headers = new Headers();
    applyCorsHeaders(headers, WILDCARD_CORS, true);
    return new Response(null, { status: 204, headers });
  });

  router.get('/v1/stream', async (c) => {
    const auth = await authenticate(c);
    if (!auth.ok) {
      return auth.response;
    }

    const sinceSeq = c.req.query('since_seq');
    if (sinceSeq !== undefined && sinceSeq !== '' && !/^\d+$/.test(sinceSeq)) {
      return jsonError(400, 'since_seq must be a non-negative integer', auth.headers);
    }

    const upstreamController = new AbortController();
    const clientSignal = c.req.raw.signal;
    const onClientAbort = (): void => {
      upstreamController.abort();
    };
    if (clientSignal.aborted) {
      return new Response(null, { status: 499 as number });
    }
    clientSignal.addEventListener('abort', onClientAbort, { once: true });

    const upstreamHeaders = new Headers({
      Accept: 'text/event-stream',
    });
    const lastEventId = c.req.header('last-event-id');
    if (lastEventId !== undefined && lastEventId.trim().length > 0) {
      upstreamHeaders.set('Last-Event-ID', lastEventId.trim());
    }

    const qs = buildStreamQueryString(c);
    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetchFn(`${baseUrl}/stream${qs}`, {
        method: 'GET',
        headers: upstreamHeaders,
        redirect: 'manual',
        signal: upstreamController.signal,
      });
    } catch {
      clientSignal.removeEventListener('abort', onClientAbort);
      if (upstreamController.signal.aborted) {
        return new Response(null, { status: 499 as number });
      }
      return jsonError(503, 'Indexer stream unavailable', auth.headers);
    }

    if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
      clientSignal.removeEventListener('abort', onClientAbort);
      await upstreamResponse.body?.cancel().catch(() => {});
      return jsonError(503, 'Indexer stream unavailable', auth.headers, {
        reason: 'redirect_rejected',
      });
    }

    if (!upstreamResponse.ok || !upstreamResponse.body) {
      clientSignal.removeEventListener('abort', onClientAbort);
      await upstreamResponse.body?.cancel().catch(() => {});
      return jsonError(502, `Indexer stream returned HTTP ${upstreamResponse.status}`, auth.headers);
    }

    const responseHeaders = new Headers(auth.headers);
    responseHeaders.set('Content-Type', 'text/event-stream; charset=utf-8');
    responseHeaders.set('Cache-Control', 'no-cache, no-transform');
    responseHeaders.set('Connection', 'keep-alive');
    responseHeaders.set('X-Accel-Buffering', 'no');

    const losslessInts = upstreamResponse.headers.get('x-indexer-lossless-ints');
    if (losslessInts) {
      responseHeaders.set('X-Indexer-Lossless-Ints', losslessInts);
    }

    const reader = upstreamResponse.body.getReader();
    const cleanup = (): void => {
      clientSignal.removeEventListener('abort', onClientAbort);
    };

    const passthrough = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            cleanup();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch {
          cleanup();
          upstreamController.abort();
          try {
            controller.close();
          } catch {
            // Stream may already be closed/cancelled.
          }
        }
      },
      async cancel() {
        cleanup();
        upstreamController.abort();
        await reader.cancel().catch(() => {});
      },
    });

    return new Response(passthrough, {
      status: 200,
      headers: responseHeaders,
    });
  });

  return router;
}
