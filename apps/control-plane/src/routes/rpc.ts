import { isIPv6 } from 'node:net';
import { Hono, type Context } from 'hono';
import {
  JSON_RPC_ERROR_CODES,
  MAX_RPC_BODY_BYTES,
  PYLON_RPC_ERROR_CODES,
  RPC_ORIGIN_DENIED_MESSAGE,
  createRpcErrorResponse,
  findDuplicateJsonKey,
  isBlockedRpcMethod,
  matchRpcRequestOrigin,
  parseJsonRpcPayload,
  type JsonRpcId,
} from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import type { NodesStore } from '../db/types.js';
import { isContentLengthTooLarge, readStreamWithLimit } from '../middleware/body.js';
import {
  applyRateLimitHeaders,
  createRateLimiter,
  extractClientIp,
  type RateLimiter,
  type RateLimitResult,
} from '../middleware/rate-limit.js';
import { isUuid } from '../security/ids.js';
import { extractBearerToken, verifyToken } from '../security/tokens.js';

const RATE_LIMIT_WINDOW_MS = 60_000;
const DUMMY_TOKEN_HASH = '0'.repeat(64);
const SAFE_HOST_LABEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/;
const MAX_HOST_LENGTH = 253;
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

export interface RpcRouteDeps {
  config: Pick<AppConfig, 'rpcRateLimitPerMin' | 'rpcUpstreamTimeoutMs'> &
    Partial<Pick<AppConfig, 'allowedOrigins'>>;
  repo: Pick<NodesStore, 'findById'> & {
    recordRpcMetric?: (nodeId: string, isError: boolean) => Promise<void> | void;
  };
  fetchImpl?: typeof fetch;
  now?: () => number;
  ipLimiter?: RateLimiter;
  nodeLimiter?: RateLimiter;
  getClientIp?: (c: Context) => string;
  trustProxy?: boolean;
  trustedProxyHops?: number;
}

function isSafeInternalHost(host: string): boolean {
  if (host.length === 0 || host.length > MAX_HOST_LENGTH) {
    return false;
  }
  if (/[\s@/?#\\]/.test(host)) {
    return false;
  }
  return SAFE_HOST_LABEL_RE.test(host) || isIPv6(host) !== false;
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

function buildUpstreamUrl(internalHost: string, rpcPort: number): URL | null {
  if (!isSafeInternalHost(internalHost) || !isValidPort(rpcPort)) {
    return null;
  }
  const formattedHost = isIPv6(internalHost) ? `[${internalHost}]` : internalHost;
  let url: URL;
  try {
    url = new URL(`http://${formattedHost}:${rpcPort}/`);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'http:' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== '' ||
    Number(url.port) !== rpcPort
  ) {
    return null;
  }
  return url;
}

function isTimeoutError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

function isPaidPeriodExpired(paidUntil: string, nowMs: number): boolean {
  const paidUntilMs = Date.parse(paidUntil);
  return Number.isNaN(paidUntilMs) || paidUntilMs <= nowMs;
}

function pickTighterRateLimit(a: RateLimitResult, b: RateLimitResult): RateLimitResult {
  return a.remaining <= b.remaining ? a : b;
}

/**
 * Creates the authenticated, per-node-origin-enforced CORS JSON-RPC gateway router.
 * Mounts `OPTIONS /rpc/:nodeId` and `POST /rpc/:nodeId`.
 *
 * Raw JSON-RPC request and response bodies are forwarded **verbatim** so unsigned
 * 64-bit integers above `Number.MAX_SAFE_INTEGER` (2^53 - 1) never lose precision.
 * Browser `Origin` and gateway `Authorization` headers are intentionally stripped
 * before forwarding to tenant nodes.
 */
export function createRpcRoute(deps: RpcRouteDeps): Hono {
  const router = new Hono();
  const fetchFn = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;

  const ipLimiter =
    deps.ipLimiter ??
    createRateLimiter({
      limit: deps.config.rpcRateLimitPerMin,
      windowMs: RATE_LIMIT_WINDOW_MS,
      now,
    });

  const nodeLimiter =
    deps.nodeLimiter ??
    createRateLimiter({
      limit: deps.config.rpcRateLimitPerMin,
      windowMs: RATE_LIMIT_WINDOW_MS,
      now,
    });

  const resolveClientIp =
    deps.getClientIp ??
    ((c: Context) =>
      extractClientIp(c, {
        trustProxy: deps.trustProxy,
        trustedProxyHops: deps.trustedProxyHops,
      }));

  const recordMetric = (nodeId: string, isError: boolean): void => {
    try {
      void Promise.resolve(deps.repo.recordRpcMetric?.(nodeId, isError)).catch(() => {
        // Metrics recording must never break RPC forwarding.
      });
    } catch {
      // Metrics recording must never break RPC forwarding.
    }
  };

  const rpcError = (
    status: 400 | 401 | 402 | 403 | 413 | 429 | 502 | 503 | 504,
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

  router.options('/rpc/:nodeId', () => {
    const headers = new Headers();
    applyRpcCorsHeaders(headers, WILDCARD_RPC_CORS, true);
    return new Response(null, { status: 204, headers });
  });

  router.post('/rpc/:nodeId', async (c) => {
    // 1. Require a well-formed Authorization: Bearer <token> header before origin checks.
    const token = extractBearerToken(c.req.header('authorization'));
    if (!token) {
      return rpcError(
        401,
        PYLON_RPC_ERROR_CODES.UNAUTHORIZED,
        'Missing or malformed Bearer token',
        { cors: WILDCARD_RPC_CORS },
      );
    }

    // 2. Per-IP rate limit.
    const clientIp = resolveClientIp(c);
    const ipRateLimit = ipLimiter.check(`ip:${clientIp}`);
    if (!ipRateLimit.allowed) {
      return rpcError(429, PYLON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
        cors: WILDCARD_RPC_CORS,
        rateLimit: ipRateLimit,
      });
    }

    // 3. Look up node and run constant-time SHA-256 token verification uniformly
    //    (dummy hash when missing/deleted) to eliminate node ID existence oracles.
    const nodeId = c.req.param('nodeId');
    const node = isUuid(nodeId) ? await deps.repo.findById(nodeId) : null;
    const hasLiveNode = node !== null && node.status !== 'deleted';
    const tokenOk = verifyToken(token, hasLiveNode ? node.tokenHash : DUMMY_TOKEN_HASH);
    if (!hasLiveNode || !tokenOk) {
      return rpcError(401, PYLON_RPC_ERROR_CODES.UNAUTHORIZED, 'Invalid Bearer token', {
        cors: WILDCARD_RPC_CORS,
        rateLimit: ipRateLimit,
      });
    }

    // 4. Enforce per-node allowed RPC origins AFTER auth succeeds (no node quota charge / upstream call on denial).
    const originMatch = matchRpcRequestOrigin(c.req.header('origin'), node.allowedOrigins);
    if (!originMatch.allowed) {
      return rpcError(403, PYLON_RPC_ERROR_CODES.ORIGIN_DENIED, RPC_ORIGIN_DENIED_MESSAGE);
    }
    const cors: RpcCorsHeaders = {
      allowOrigin: originMatch.echoOrigin,
      varyOrigin: originMatch.varyOrigin,
    };

    // 5. Per-node rate limit (initial cost=1; extra batch weight charged after validation).
    let activeIpRateLimit = ipRateLimit;
    let activeNodeRateLimit = nodeLimiter.check(`node:${node.id}`, 1);
    let rateLimit = pickTighterRateLimit(activeIpRateLimit, activeNodeRateLimit);
    if (!activeNodeRateLimit.allowed) {
      recordMetric(node.id, true);
      return rpcError(429, PYLON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
        cors,
        rateLimit: activeNodeRateLimit,
      });
    }

    // 6. Enforce billing suspension / past-due gate (HTTP 402 Payment Required, JSON-RPC -32092).
    if (
      node.status === 'suspended' ||
      (node.status === 'active' && isPaidPeriodExpired(node.paidUntil, now()))
    ) {
      recordMetric(node.id, true);
      return rpcError(
        402,
        PYLON_RPC_ERROR_CODES.PAYMENT_REQUIRED,
        'Node suspended: payment required',
        { cors, rateLimit },
      );
    }

    // 7. Ensure node is active with a safe internal host and valid port (SSRF hardening).
    if (node.status !== 'active' || !node.internalHost) {
      recordMetric(node.id, true);
      return rpcError(503, PYLON_RPC_ERROR_CODES.NODE_UNAVAILABLE, 'Node is not ready', {
        cors,
        rateLimit,
      });
    }
    const upstreamUrl = buildUpstreamUrl(node.internalHost, node.rpcPort);
    if (!upstreamUrl) {
      recordMetric(node.id, true);
      return rpcError(503, PYLON_RPC_ERROR_CODES.NODE_UNAVAILABLE, 'Node is not ready', {
        cors,
        rateLimit,
      });
    }

    // 8. Early-reject oversized Content-Length before reading body.
    if (isContentLengthTooLarge(c.req.header('content-length'), MAX_RPC_BODY_BYTES)) {
      recordMetric(node.id, true);
      return rpcError(
        413,
        PYLON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE,
        `Request body exceeds ${MAX_RPC_BODY_BYTES} bytes`,
        { cors, rateLimit },
      );
    }

    // 9. Stream-read raw request body with strict byte cap.
    const bodyRead = await readStreamWithLimit(c.req.raw.body, MAX_RPC_BODY_BYTES);
    if (!bodyRead.ok) {
      recordMetric(node.id, true);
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

    // 10. Reject duplicate JSON object keys (parser differential guard) before parsing/forwarding.
    const duplicateKey = findDuplicateJsonKey(bodyRead.text);
    if (duplicateKey !== null) {
      recordMetric(node.id, true);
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

    // 11. Parse JSON only to validate envelope & method(s); never re-serialize before forwarding.
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyRead.text);
    } catch {
      recordMetric(node.id, true);
      return rpcError(400, JSON_RPC_ERROR_CODES.PARSE_ERROR, 'Invalid JSON payload', {
        cors,
        rateLimit,
      });
    }

    const validated = parseJsonRpcPayload(parsed);
    if (!validated.ok) {
      recordMetric(node.id, true);
      return rpcError(400, JSON_RPC_ERROR_CODES.INVALID_REQUEST, validated.error, {
        data: { code: validated.code },
        cors,
        rateLimit,
      });
    }

    // 12. Charge remaining batch weight (1 token was already charged per limiter up front).
    const requestCost = validated.kind === 'batch' ? validated.requests.length : 1;
    if (requestCost > 1) {
      const extraCost = requestCost - 1;
      activeIpRateLimit = ipLimiter.check(`ip:${clientIp}`, extraCost);
      if (!activeIpRateLimit.allowed) {
        recordMetric(node.id, true);
        return rpcError(429, PYLON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
          cors,
          rateLimit: activeIpRateLimit,
        });
      }
      activeNodeRateLimit = nodeLimiter.check(`node:${node.id}`, extraCost);
      rateLimit = pickTighterRateLimit(activeIpRateLimit, activeNodeRateLimit);
      if (!activeNodeRateLimit.allowed) {
        recordMetric(node.id, true);
        return rpcError(429, PYLON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
          cors,
          rateLimit: activeNodeRateLimit,
        });
      }
    }

    // 13. RPC method denylist check (reject single call or entire batch if any method is blocked).
    if (validated.kind === 'single') {
      if (isBlockedRpcMethod(validated.request.method)) {
        recordMetric(node.id, true);
        return rpcError(403, PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD, 'RPC method is blocked', {
          id: validated.request.id ?? null,
          data: { method: validated.request.method },
          cors,
          rateLimit,
        });
      }
    } else {
      const blockedRequest = validated.requests.find((req) => isBlockedRpcMethod(req.method));
      if (blockedRequest) {
        recordMetric(node.id, true);
        return rpcError(
          403,
          PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
          'Batch contains a blocked RPC method',
          {
            id: null,
            data: { method: blockedRequest.method },
            cors,
            rateLimit,
          },
        );
      }
    }

    const errorId: JsonRpcId =
      validated.kind === 'single' ? (validated.request.id ?? null) : null;

    // 14. Forward verbatim raw body with Origin & Authorization stripped.
    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetchFn(upstreamUrl.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyRead.text,
        redirect: 'manual',
        signal: AbortSignal.timeout(deps.config.rpcUpstreamTimeoutMs),
      });
    } catch (err) {
      recordMetric(node.id, true);
      if (isTimeoutError(err)) {
        return rpcError(504, PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT, 'Upstream RPC timeout', {
          id: errorId,
          cors,
          rateLimit,
        });
      }
      return rpcError(502, PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR, 'Upstream RPC request failed', {
        id: errorId,
        cors,
        rateLimit,
      });
    }

    // 15. Reject 3xx redirects, enforce upstream body size cap, and return raw response verbatim.
    if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
      await upstreamResponse.body?.cancel().catch(() => {});
      recordMetric(node.id, true);
      return rpcError(502, PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR, 'Upstream RPC redirect rejected', {
        id: errorId,
        cors,
        rateLimit,
      });
    }

    if (
      isContentLengthTooLarge(
        upstreamResponse.headers.get('content-length') ?? undefined,
        MAX_RPC_BODY_BYTES,
      )
    ) {
      await upstreamResponse.body?.cancel().catch(() => {});
      recordMetric(node.id, true);
      return rpcError(
        502,
        PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
        `Upstream RPC response exceeds ${MAX_RPC_BODY_BYTES} bytes`,
        {
          id: errorId,
          cors,
          rateLimit,
        },
      );
    }

    const upstreamBodyRead = await readStreamWithLimit(upstreamResponse.body, MAX_RPC_BODY_BYTES);
    if (!upstreamBodyRead.ok) {
      recordMetric(node.id, true);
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

    recordMetric(node.id, upstreamResponse.status >= 400);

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
