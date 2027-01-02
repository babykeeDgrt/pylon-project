import { Hono, type Context } from 'hono';
import {
  MAX_RPC_BODY_BYTES,
  RPC_ORIGIN_DENIED_MESSAGE,
  SHARED_API_KEY_PREFIX,
  matchRpcRequestOrigin,
  stripTrailingSlashes,
} from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import type { SharedApiKeysStore } from '../db/types.js';
import { isContentLengthTooLarge, readStreamWithLimit } from '../middleware/body.js';
import { createCorsPolicy } from '../middleware/cors.js';
import {
  applyRateLimitHeaders,
  createRateLimiter,
  extractClientIp,
  type RateLimiter,
  type RateLimitResult,
} from '../middleware/rate-limit.js';
import { extractBearerToken, hashToken, verifyToken } from '../security/tokens.js';
import {
  createSlidingWindowKeyRateLimiter,
  type SlidingWindowKeyRateLimiter,
} from '../shared-pool/index.js';

export const INDEXER_UPSTREAM_TIMEOUT_MS = 15_000;
export const PUBLIC_INDEXER_READ_LIMIT_PER_MIN = 30;
export const PUBLIC_INDEXER_VERIFY_LIMIT_PER_MIN = 10;

const RATE_LIMIT_WINDOW_MS = 60_000;
const TOUCH_LAST_USED_INTERVAL_MS = 60_000;
const MAX_LAST_TOUCH_ENTRIES = 10_000;
const ALLOWED_QUERY_KEYS = new Set(['cursor', 'limit', 'kind']);
const CORS_EXPOSE_HEADERS =
  'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After';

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
  allowMethods: string,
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
    headers.set('Access-Control-Allow-Methods', allowMethods);
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    headers.set('Access-Control-Max-Age', '600');
  }
}

function isTimeoutError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

function buildAllowedQueryString(c: Context): string {
  const rawQuery = c.req.query();
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(rawQuery)) {
    if (ALLOWED_QUERY_KEYS.has(key) && value !== undefined) {
      params.set(key, value);
    }
  }
  const encoded = params.toString();
  return encoded.length > 0 ? `?${encoded}` : '';
}

function isSafePathParam(value: string): boolean {
  if (value.length === 0 || value.length > 256) {
    return false;
  }
  // Reject control chars, whitespace, slashes, and dot segments before encoding.
  if (/[\x00-\x1f\x7f\s/\\]/.test(value) || value === '.' || value === '..') {
    return false;
  }
  return true;
}

export interface IndexerRouteDeps {
  indexerUrl: string;
  config: Pick<AppConfig, 'allowedOrigins'>;
  sharedKeysRepo?: Pick<SharedApiKeysStore, 'findActiveByHash' | 'touchLastUsed'>;
  keyLimiter?: SlidingWindowKeyRateLimiter;
  publicReadLimiter?: RateLimiter;
  publicVerifyLimiter?: RateLimiter;
  fetchImpl?: typeof fetch;
  now?: () => number;
  upstreamTimeoutMs?: number;
  getClientIp?: (c: Context) => string;
  trustProxy?: boolean;
  trustedProxyHops?: number;
}

/**
 * Mounts authenticated `/v1/indexer/*` routes (reusing `pyl_sk_` API keys, per-key
 * origin allowlists, and sliding-window rate limiting) and strictly IP-rate-limited
 * public demo routes under `/api/public/indexer/*`.
 *
 * All upstream responses are read and forwarded verbatim so `u64` integer strings
 * and raw JSON fields never lose precision. `Authorization` and `Origin` headers
 * are stripped before forwarding.
 */
export function createIndexerRoute(deps: IndexerRouteDeps): Hono {
  const router = new Hono();
  const baseUrl = stripTrailingSlashes(deps.indexerUrl);
  const fetchFn = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const upstreamTimeoutMs = deps.upstreamTimeoutMs ?? INDEXER_UPSTREAM_TIMEOUT_MS;

  const keyLimiter =
    deps.keyLimiter ??
    createSlidingWindowKeyRateLimiter({
      windowMs: RATE_LIMIT_WINDOW_MS,
      now,
    });

  const publicReadLimiter =
    deps.publicReadLimiter ??
    createRateLimiter({
      limit: PUBLIC_INDEXER_READ_LIMIT_PER_MIN,
      windowMs: RATE_LIMIT_WINDOW_MS,
      now,
    });

  const publicVerifyLimiter =
    deps.publicVerifyLimiter ??
    createRateLimiter({
      limit: PUBLIC_INDEXER_VERIFY_LIMIT_PER_MIN,
      windowMs: RATE_LIMIT_WINDOW_MS,
      now,
    });

  const publicCorsPolicy = createCorsPolicy({
    allowedOrigins: deps.config.allowedOrigins,
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Content-Type'],
    exposeHeaders: [
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
    ],
  });

  const resolveIp =
    deps.getClientIp ??
    ((c: Context) =>
      extractClientIp(c, {
        trustProxy: deps.trustProxy,
        trustedProxyHops: deps.trustedProxyHops,
      }));

  const lastTouchByKey = new Map<string, number>();

  const maybeTouchLastUsed = (keyId: string, nowMs: number): void => {
    const previous = lastTouchByKey.get(keyId);
    if (previous !== undefined && nowMs - previous < TOUCH_LAST_USED_INTERVAL_MS) {
      return;
    }

    if (previous === undefined && lastTouchByKey.size >= MAX_LAST_TOUCH_ENTRIES) {
      for (const [trackedId, touchedAt] of lastTouchByKey) {
        if (nowMs - touchedAt >= TOUCH_LAST_USED_INTERVAL_MS) {
          lastTouchByKey.delete(trackedId);
        }
      }
      if (lastTouchByKey.size >= MAX_LAST_TOUCH_ENTRIES) {
        const oldestKey = lastTouchByKey.keys().next().value;
        if (oldestKey !== undefined) {
          lastTouchByKey.delete(oldestKey);
        }
      }
    }

    if (previous !== undefined) {
      lastTouchByKey.delete(keyId);
    }
    lastTouchByKey.set(keyId, nowMs);

    if (!deps.sharedKeysRepo) {
      return;
    }
    try {
      void Promise.resolve(
        deps.sharedKeysRepo.touchLastUsed(keyId, new Date(nowMs).toISOString()),
      ).catch(() => {
        // Never fail or slow down indexer forwarding when last_used_at updates fail.
      });
    } catch {
      // Ignore synchronous errors from touchLastUsed.
    }
  };

  const jsonError = (
    status: 400 | 401 | 403 | 413 | 429 | 503,
    error: string,
    headers: Headers,
    extra: Record<string, unknown> = {},
  ): Response => {
    headers.set('Content-Type', 'application/json');
    return new Response(JSON.stringify({ error, ...extra }), { status, headers });
  };

  const forwardUpstream = async (
    targetUrl: string,
    options: {
      method: 'GET' | 'POST';
      body?: string;
      headers: Headers;
    },
  ): Promise<Response> => {
    const upstreamHeaders = new Headers();
    if (options.method === 'POST') {
      upstreamHeaders.set('Content-Type', 'application/json');
    }

    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetchFn(targetUrl, {
        method: options.method,
        headers: upstreamHeaders,
        body: options.method === 'POST' ? options.body : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(upstreamTimeoutMs),
      });
    } catch (err) {
      const reason = isTimeoutError(err) ? 'timeout' : 'unreachable';
      return jsonError(503, 'Indexer service unavailable', options.headers, { reason });
    }

    if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
      await upstreamResponse.body?.cancel().catch(() => {});
      return jsonError(503, 'Indexer service unavailable', options.headers, {
        reason: 'redirect_rejected',
      });
    }

    if (
      isContentLengthTooLarge(
        upstreamResponse.headers.get('content-length') ?? undefined,
        MAX_RPC_BODY_BYTES,
      )
    ) {
      await upstreamResponse.body?.cancel().catch(() => {});
      return jsonError(503, 'Indexer response exceeds size limit', options.headers);
    }

    const bodyRead = await readStreamWithLimit(upstreamResponse.body, MAX_RPC_BODY_BYTES);
    if (!bodyRead.ok) {
      const message =
        bodyRead.reason === 'too_large'
          ? 'Indexer response exceeds size limit'
          : 'Failed to read indexer response';
      return jsonError(503, message, options.headers);
    }

    const responseHeaders = new Headers(options.headers);
    responseHeaders.set('Content-Type', 'application/json');
    const losslessInts = upstreamResponse.headers.get('x-indexer-lossless-ints');
    if (losslessInts) {
      responseHeaders.set('X-Indexer-Lossless-Ints', losslessInts);
    }

    if (
      upstreamResponse.status === 204 ||
      upstreamResponse.status === 205 ||
      upstreamResponse.status === 304
    ) {
      return new Response(null, { status: upstreamResponse.status, headers: responseHeaders });
    }

    return new Response(bodyRead.text, {
      status: upstreamResponse.status,
      headers: responseHeaders,
    });
  };

  const readPostBody = async (
    c: Context,
    headers: Headers,
  ): Promise<{ ok: true; text: string } | { ok: false; response: Response }> => {
    if (isContentLengthTooLarge(c.req.header('content-length'), MAX_RPC_BODY_BYTES)) {
      return {
        ok: false,
        response: jsonError(
          413,
          `Request body exceeds ${MAX_RPC_BODY_BYTES} bytes`,
          headers,
        ),
      };
    }

    const bodyRead = await readStreamWithLimit(c.req.raw.body, MAX_RPC_BODY_BYTES);
    if (!bodyRead.ok) {
      if (bodyRead.reason === 'too_large') {
        return {
          ok: false,
          response: jsonError(
            413,
            `Request body exceeds ${MAX_RPC_BODY_BYTES} bytes`,
            headers,
          ),
        };
      }
      return {
        ok: false,
        response: jsonError(400, 'Invalid request body', headers),
      };
    }

    return { ok: true, text: bodyRead.text };
  };

  const authenticateBuilderRequest = async (
    c: Context,
    allowMethods: string,
  ): Promise<{ ok: true; headers: Headers; rateLimit: RateLimitResult } | { ok: false; response: Response }> => {
    if (!deps.sharedKeysRepo) {
      const headers = new Headers();
      applyCorsHeaders(headers, WILDCARD_CORS, allowMethods, false);
      return {
        ok: false,
        response: jsonError(503, 'Indexer API key auth is not configured', headers),
      };
    }

    const token = extractBearerToken(c.req.header('authorization'));
    if (
      !token ||
      !token.startsWith(SHARED_API_KEY_PREFIX) ||
      token.length <= SHARED_API_KEY_PREFIX.length
    ) {
      const headers = new Headers();
      applyCorsHeaders(headers, WILDCARD_CORS, allowMethods, false);
      return {
        ok: false,
        response: jsonError(401, 'Missing or malformed API key', headers),
      };
    }

    const keyHash = hashToken(token);
    const keyRecord = await deps.sharedKeysRepo.findActiveByHash(keyHash);
    if (!keyRecord || keyRecord.revokedAt !== null || !verifyToken(token, keyRecord.keyHash)) {
      const headers = new Headers();
      applyCorsHeaders(headers, WILDCARD_CORS, allowMethods, false);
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
    applyCorsHeaders(
      headers,
      { allowOrigin: originMatch.echoOrigin, varyOrigin: originMatch.varyOrigin },
      allowMethods,
      false,
    );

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

  const handleBuilderGet = async (
    c: Context,
    upstreamPath: string,
    includeQuery = false,
  ): Promise<Response> => {
    const auth = await authenticateBuilderRequest(c, 'GET, POST, OPTIONS');
    if (!auth.ok) {
      return auth.response;
    }
    const qs = includeQuery ? buildAllowedQueryString(c) : '';
    return forwardUpstream(`${baseUrl}${upstreamPath}${qs}`, {
      method: 'GET',
      headers: auth.headers,
    });
  };

  const handlePublicRequest = (
    c: Context,
    limiter: RateLimiter,
    keyPrefix: string,
  ): { ok: true; headers: Headers } | { ok: false; response: Response } => {
    const headers = new Headers();
    const decision = publicCorsPolicy.evaluate(c.req.header('origin'));
    publicCorsPolicy.applyHeaders(headers, decision, false);

    const ip = resolveIp(c);
    const rateLimit = limiter.check(`${keyPrefix}:${ip}`, 1);
    applyRateLimitHeaders(headers, rateLimit);
    if (!rateLimit.allowed) {
      return {
        ok: false,
        response: jsonError(429, 'Too Many Requests', headers, {
          retryAfterSeconds: rateLimit.retryAfterSeconds,
        }),
      };
    }

    return { ok: true, headers };
  };

  // --- Authenticated builder API (/v1/indexer/*) ---

  router.options('/v1/indexer/*', () => {
    const headers = new Headers();
    applyCorsHeaders(headers, WILDCARD_CORS, 'GET, POST, OPTIONS', true);
    return new Response(null, { status: 204, headers });
  });

  router.get('/v1/indexer/status', (c) => handleBuilderGet(c, '/status'));
  router.get('/v1/indexer/blocks', (c) => handleBuilderGet(c, '/blocks', true));
  router.get('/v1/indexer/blocks/:heightOrHash', async (c) => {
    const param = c.req.param('heightOrHash');
    if (!isSafePathParam(param)) {
      const auth = await authenticateBuilderRequest(c, 'GET, POST, OPTIONS');
      if (!auth.ok) {
        return auth.response;
      }
      return jsonError(400, 'Invalid block height or hash', auth.headers);
    }
    return handleBuilderGet(c, `/blocks/${encodeURIComponent(param)}`);
  });
  router.get('/v1/indexer/tx/:txid', async (c) => {
    const param = c.req.param('txid');
    if (!isSafePathParam(param)) {
      const auth = await authenticateBuilderRequest(c, 'GET, POST, OPTIONS');
      if (!auth.ok) {
        return auth.response;
      }
      return jsonError(400, 'Invalid txid', auth.headers);
    }
    return handleBuilderGet(c, `/tx/${encodeURIComponent(param)}`);
  });
  router.get('/v1/indexer/txs', (c) => handleBuilderGet(c, '/txs', true));
  router.get('/v1/indexer/contracts/openings/:txidOrOpeningHash', async (c) => {
    const param = c.req.param('txidOrOpeningHash');
    if (!isSafePathParam(param)) {
      const auth = await authenticateBuilderRequest(c, 'GET, POST, OPTIONS');
      if (!auth.ok) {
        return auth.response;
      }
      return jsonError(400, 'Invalid txid or opening hash', auth.headers);
    }
    return handleBuilderGet(c, `/contracts/openings/${encodeURIComponent(param)}`);
  });
  router.get('/v1/indexer/mempool', (c) => handleBuilderGet(c, '/mempool'));
  router.post('/v1/indexer/receipts/verify', async (c) => {
    const auth = await authenticateBuilderRequest(c, 'GET, POST, OPTIONS');
    if (!auth.ok) {
      return auth.response;
    }
    const body = await readPostBody(c, auth.headers);
    if (!body.ok) {
      return body.response;
    }
    return forwardUpstream(`${baseUrl}/receipts/verify`, {
      method: 'POST',
      body: body.text,
      headers: auth.headers,
    });
  });

  // --- Public console demo routes (/api/public/indexer/*) ---

  router.options('/api/public/indexer/*', (c) => {
    const headers = new Headers();
    const decision = publicCorsPolicy.evaluate(c.req.header('origin'));
    publicCorsPolicy.applyHeaders(headers, decision, true);
    return new Response(null, { status: decision.allowed ? 204 : 403, headers });
  });

  router.get('/api/public/indexer/status', (c) => {
    const check = handlePublicRequest(c, publicReadLimiter, 'indexer-public-read');
    if (!check.ok) {
      return check.response;
    }
    return forwardUpstream(`${baseUrl}/status`, {
      method: 'GET',
      headers: check.headers,
    });
  });

  router.get('/api/public/indexer/proof/:query', (c) => {
    const check = handlePublicRequest(c, publicReadLimiter, 'indexer-public-read');
    if (!check.ok) {
      return check.response;
    }
    const param = c.req.param('query');
    if (!isSafePathParam(param)) {
      return jsonError(400, 'Invalid proof query', check.headers);
    }
    return forwardUpstream(`${baseUrl}/proof/${encodeURIComponent(param)}`, {
      method: 'GET',
      headers: check.headers,
    });
  });

  router.post('/api/public/indexer/receipts/verify', async (c) => {
    const check = handlePublicRequest(c, publicVerifyLimiter, 'indexer-public-verify');
    if (!check.ok) {
      return check.response;
    }
    const body = await readPostBody(c, check.headers);
    if (!body.ok) {
      return body.response;
    }
    return forwardUpstream(`${baseUrl}/receipts/verify`, {
      method: 'POST',
      body: body.text,
      headers: check.headers,
    });
  });

  return router;
}
