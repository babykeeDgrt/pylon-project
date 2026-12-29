import { Hono } from 'hono';
import {
  JSON_RPC_ERROR_CODES,
  MAX_RPC_BODY_BYTES,
  PYLON_RPC_ERROR_CODES,
  RPC_ORIGIN_DENIED_MESSAGE,
  SHARED_API_KEY_PREFIX,
  SHARED_RPC_BLOCKED_MESSAGE,
  createRpcErrorResponse,
  findDuplicateJsonKey,
  isSharedRpcAllowedMethod,
  matchRpcRequestOrigin,
  parseJsonRpcPayload,
  type JsonRpcId,
} from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import type { SharedApiKeysStore } from '../db/types.js';
import { isContentLengthTooLarge, readStreamWithLimit } from '../middleware/body.js';
import { applyRateLimitHeaders, type RateLimitResult } from '../middleware/rate-limit.js';
import { extractBearerToken, hashToken, verifyToken } from '../security/tokens.js';
import {
  createSlidingWindowKeyRateLimiter,
  type SharedPoolNodeTarget,
  type SharedPoolRouter,
  type SlidingWindowKeyRateLimiter,
} from '../shared-pool/index.js';

const RATE_LIMIT_WINDOW_MS = 60_000;
const TOUCH_LAST_USED_INTERVAL_MS = 60_000;
const MAX_LAST_TOUCH_ENTRIES = 10_000;
const RPC_CORS_EXPOSE_HEADERS =
  'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After';

interface RpcCorsHeaders {
  allowOrigin: string;
  varyOrigin: boolean;
}

const WILDCARD_RPC_CORS: RpcCorsHeaders = {
  allowOrigin: '*',
  varyOrigin: false,
};

function applyRpcCorsHeaders(headers: Headers, cors: RpcCorsHeaders, isPreflight = false): void {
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
  headers.set('Access-Control-Expose-Headers', RPC_CORS_EXPOSE_HEADERS);
  if (isPreflight) {
    headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    headers.set('Access-Control-Max-Age', '600');
  }
}

export interface SharedRpcRouteDeps {
  config: Pick<AppConfig, 'rpcUpstreamTimeoutMs'> & Partial<Pick<AppConfig, 'allowedOrigins'>>;
  sharedKeysRepo: Pick<SharedApiKeysStore, 'findActiveByHash' | 'touchLastUsed'>;
  sharedPool: Pick<SharedPoolRouter, 'getRoutableNodes'>;
  keyLimiter?: SlidingWindowKeyRateLimiter;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

type UpstreamAttemptResult =
  | { ok: true; response: Response }
  | { ok: false; kind: 'timeout' | 'redirect' | 'error' };

function isTimeoutError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

function isFailoverHttpStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/**
 * Creates the authenticated, per-key-origin-enforced CORS shared-pool JSON-RPC gateway router.
 * Mounts `OPTIONS /v1/rpc` and `POST /v1/rpc`.
 *
 * Enforces a strict `SHARED_RPC_ALLOWLIST` (single and batch) and forwards raw request
 * and response bodies verbatim so unsigned 64-bit integers never lose precision.
 * Browser `Origin` and gateway `Authorization` headers are stripped before forwarding.
 */
export function createSharedRpcRoute(deps: SharedRpcRouteDeps): Hono {
  const router = new Hono();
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

    // Refresh insertion order so eviction drops the least recently touched entry.
    if (previous !== undefined) {
      lastTouchByKey.delete(keyId);
    }
    lastTouchByKey.set(keyId, nowMs);

    try {
      void Promise.resolve(
        deps.sharedKeysRepo.touchLastUsed(keyId, new Date(nowMs).toISOString()),
      ).catch(() => {
        // Never fail or slow down RPC forwarding when last_used_at updates fail.
      });
    } catch {
      // Ignore synchronous errors from touchLastUsed.
    }
  };

  const rpcError = (
    status: 400 | 401 | 403 | 413 | 429 | 502 | 503 | 504,
    code: number,
    message: string,
    options: {
      id?: JsonRpcId;
      data?: unknown;
      cors?: RpcCorsHeaders;
      rateLimit?: RateLimitResult;
    } = {},
  ): Response => {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (options.cors) {
      applyRpcCorsHeaders(headers, options.cors, false);
    }
    if (options.rateLimit) {
      applyRateLimitHeaders(headers, options.rateLimit);
    }
    const payload = createRpcErrorResponse(options.id ?? null, code, message, options.data);
    return new Response(JSON.stringify(payload), { status, headers });
  };

  const attemptUpstream = async (
    target: SharedPoolNodeTarget,
    rawBody: string,
  ): Promise<UpstreamAttemptResult> => {
    let response: Response;
    try {
      response = await fetchFn(target.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
        redirect: 'manual',
        signal: AbortSignal.timeout(deps.config.rpcUpstreamTimeoutMs),
      });
    } catch (err) {
      return { ok: false, kind: isTimeoutError(err) ? 'timeout' : 'error' };
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, kind: 'redirect' };
    }

    return { ok: true, response };
  };

  router.options('/v1/rpc', () => {
    const headers = new Headers();
    applyRpcCorsHeaders(headers, WILDCARD_RPC_CORS, true);
    return new Response(null, { status: 204, headers });
  });

  router.post('/v1/rpc', async (c) => {
    // 1. Require a Bearer token with the shared API key prefix before origin checks.
    const token = extractBearerToken(c.req.header('authorization'));
    if (
      !token ||
      !token.startsWith(SHARED_API_KEY_PREFIX) ||
      token.length <= SHARED_API_KEY_PREFIX.length
    ) {
      return rpcError(
        401,
        PYLON_RPC_ERROR_CODES.UNAUTHORIZED,
        'Missing or malformed API key',
        { cors: WILDCARD_RPC_CORS },
      );
    }

    // 2. Look up active API key by SHA-256 hash and verify in constant time.
    const keyHash = hashToken(token);
    const keyRecord = await deps.sharedKeysRepo.findActiveByHash(keyHash);
    if (!keyRecord || keyRecord.revokedAt !== null || !verifyToken(token, keyRecord.keyHash)) {
      return rpcError(
        401,
        PYLON_RPC_ERROR_CODES.UNAUTHORIZED,
        'Invalid or revoked API key',
        { cors: WILDCARD_RPC_CORS },
      );
    }

    // 3. Enforce per-key allowed RPC origins AFTER auth succeeds (no quota charge / upstream call on denial).
    const originMatch = matchRpcRequestOrigin(c.req.header('origin'), keyRecord.allowedOrigins);
    if (!originMatch.allowed) {
      return rpcError(403, PYLON_RPC_ERROR_CODES.ORIGIN_DENIED, RPC_ORIGIN_DENIED_MESSAGE);
    }
    const cors: RpcCorsHeaders = {
      allowOrigin: originMatch.echoOrigin,
      varyOrigin: originMatch.varyOrigin,
    };

    // 4. Early-reject oversized Content-Length, then stream-read raw body with strict byte cap.
    // Charge cost=1 on malformed/oversized rejections so authenticated clients cannot spam unthrottled errors.
    const chargeAndCheck = (cost: number): RateLimitResult =>
      keyLimiter.check(keyRecord.id, keyRecord.rateLimitRpm, cost);

    if (isContentLengthTooLarge(c.req.header('content-length'), MAX_RPC_BODY_BYTES)) {
      const rateLimit = chargeAndCheck(1);
      if (!rateLimit.allowed) {
        return rpcError(429, PYLON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
          cors,
          rateLimit,
        });
      }
      return rpcError(
        413,
        PYLON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE,
        `Request body exceeds ${MAX_RPC_BODY_BYTES} bytes`,
        { cors, rateLimit },
      );
    }

    const bodyRead = await readStreamWithLimit(c.req.raw.body, MAX_RPC_BODY_BYTES);
    if (!bodyRead.ok) {
      const rateLimit = chargeAndCheck(1);
      if (!rateLimit.allowed) {
        return rpcError(429, PYLON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
          cors,
          rateLimit,
        });
      }
      if (bodyRead.reason === 'too_large') {
        return rpcError(
          413,
          PYLON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE,
          `Request body exceeds ${MAX_RPC_BODY_BYTES} bytes`,
          { cors, rateLimit },
        );
      }
      return rpcError(400, JSON_RPC_ERROR_CODES.PARSE_ERROR, 'Invalid JSON request body', {
        cors,
        rateLimit,
      });
    }

    // 5. Reject duplicate JSON object keys (parser differential guard) before parsing/forwarding.
    const duplicateKey = findDuplicateJsonKey(bodyRead.text);
    if (duplicateKey !== null) {
      const rateLimit = chargeAndCheck(1);
      if (!rateLimit.allowed) {
        return rpcError(429, PYLON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
          cors,
          rateLimit,
        });
      }
      return rpcError(
        400,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Duplicate JSON object key is not allowed',
        {
          data: { key: duplicateKey.duplicateKey },
          cors,
          rateLimit,
        },
      );
    }

    // 6. Parse JSON only to validate envelope and method(s); never re-serialize before forwarding.
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyRead.text);
    } catch {
      const rateLimit = chargeAndCheck(1);
      if (!rateLimit.allowed) {
        return rpcError(429, PYLON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
          cors,
          rateLimit,
        });
      }
      return rpcError(400, JSON_RPC_ERROR_CODES.PARSE_ERROR, 'Invalid JSON payload', {
        cors,
        rateLimit,
      });
    }

    // 7. Validate single or bounded batch JSON-RPC 2.0 request envelope.
    const validated = parseJsonRpcPayload(parsed);
    if (!validated.ok) {
      const rateLimit = chargeAndCheck(1);
      if (!rateLimit.allowed) {
        return rpcError(429, PYLON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
          cors,
          rateLimit,
        });
      }
      return rpcError(400, JSON_RPC_ERROR_CODES.INVALID_REQUEST, validated.error, {
        data: { code: validated.code },
        cors,
        rateLimit,
      });
    }

    // 8. Enforce per-key sliding-window rate limit weighted by batch length (prevents 20x batch bypass).
    const requestCost = validated.kind === 'batch' ? validated.requests.length : 1;
    const rateLimit = chargeAndCheck(requestCost);
    if (!rateLimit.allowed) {
      return rpcError(429, PYLON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
        cors,
        rateLimit,
      });
    }

    // 9. Throttled async last-used timestamp update (never blocks or fails the request).
    maybeTouchLastUsed(keyRecord.id, now());

    // 10. Strict fail-closed allowlist check (reject entire batch if any element is disallowed).
    if (validated.kind === 'single') {
      if (!isSharedRpcAllowedMethod(validated.request.method)) {
        return rpcError(403, PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD, SHARED_RPC_BLOCKED_MESSAGE, {
          id: validated.request.id ?? null,
          data: { method: validated.request.method },
          cors,
          rateLimit,
        });
      }
    } else {
      const disallowed = validated.requests.find((req) => !isSharedRpcAllowedMethod(req.method));
      if (disallowed) {
        return rpcError(403, PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD, SHARED_RPC_BLOCKED_MESSAGE, {
          id: null,
          data: { method: disallowed.method },
          cors,
          rateLimit,
        });
      }
    }

    const errorId: JsonRpcId =
      validated.kind === 'single' ? (validated.request.id ?? null) : null;

    // 11. Select healthy pool node and forward verbatim raw body (one failover retry on transport/502/503/504 error).
    const candidates = deps.sharedPool.getRoutableNodes();
    if (candidates.length === 0) {
      return rpcError(
        503,
        PYLON_RPC_ERROR_CODES.NODE_UNAVAILABLE,
        'No healthy shared pool nodes available',
        { id: errorId, cors, rateLimit },
      );
    }

    const primary = candidates[0]!;
    let attempt = await attemptUpstream(primary, bodyRead.text);
    const shouldFailover = !attempt.ok || isFailoverHttpStatus(attempt.response.status);
    if (shouldFailover) {
      const alternate =
        deps.sharedPool.getRoutableNodes(new Set([primary.id]))[0] ??
        candidates.find((candidate) => candidate.id !== primary.id);
      if (alternate) {
        if (attempt.ok) {
          await attempt.response.body?.cancel().catch(() => {});
        }
        attempt = await attemptUpstream(alternate, bodyRead.text);
      }
    }

    if (!attempt.ok) {
      if (attempt.kind === 'timeout') {
        return rpcError(504, PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT, 'Upstream RPC timeout', {
          id: errorId,
          cors,
          rateLimit,
        });
      }
      const message =
        attempt.kind === 'redirect'
          ? 'Upstream RPC redirect rejected'
          : 'Upstream RPC request failed';
      return rpcError(502, PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR, message, {
        id: errorId,
        cors,
        rateLimit,
      });
    }

    const upstreamResponse = attempt.response;

    if (
      isContentLengthTooLarge(
        upstreamResponse.headers.get('content-length') ?? undefined,
        MAX_RPC_BODY_BYTES,
      )
    ) {
      await upstreamResponse.body?.cancel().catch(() => {});
      return rpcError(
        502,
        PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
        `Upstream RPC response exceeds ${MAX_RPC_BODY_BYTES} bytes`,
        { id: errorId, cors, rateLimit },
      );
    }

    const upstreamBodyRead = await readStreamWithLimit(upstreamResponse.body, MAX_RPC_BODY_BYTES);
    if (!upstreamBodyRead.ok) {
      const message =
        upstreamBodyRead.reason === 'too_large'
          ? `Upstream RPC response exceeds ${MAX_RPC_BODY_BYTES} bytes`
          : 'Failed to read upstream RPC response';
      return rpcError(502, PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR, message, {
        id: errorId,
        cors,
        rateLimit,
      });
    }

    const responseHeaders = new Headers({ 'Content-Type': 'application/json' });
    applyRpcCorsHeaders(responseHeaders, cors, false);
    applyRateLimitHeaders(responseHeaders, rateLimit);

    if (
      upstreamResponse.status === 204 ||
      upstreamResponse.status === 205 ||
      upstreamResponse.status === 304
    ) {
      return new Response(null, { status: upstreamResponse.status, headers: responseHeaders });
    }

    return new Response(upstreamBodyRead.text, {
      status: upstreamResponse.status,
      headers: responseHeaders,
    });
  });

  return router;
}
