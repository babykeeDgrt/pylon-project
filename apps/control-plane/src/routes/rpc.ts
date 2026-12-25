import { isIPv6 } from 'node:net';
import { Hono, type Context } from 'hono';
import {
  JSON_RPC_ERROR_CODES,
  MAX_RPC_BODY_BYTES,
  createRpcErrorResponse,
  isBlockedRpcMethod,
  parseJsonRpcPayload,
  type JsonRpcId,
} from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import type { NodesStore } from '../db/types.js';
import { createCorsPolicy, type CorsDecision } from '../middleware/cors.js';
import {
  applyRateLimitHeaders,
  createRateLimiter,
  extractClientIp,
  type RateLimiter,
  type RateLimitResult,
} from '../middleware/rate-limit.js';
import { extractBearerToken, verifyToken } from '../security/tokens.js';

const RATE_LIMIT_WINDOW_MS = 60_000;
const CONTENT_LENGTH_RE = /^\d+$/;
const SAFE_HOST_LABEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/;
const MAX_HOST_LENGTH = 253;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export interface RpcRouteDeps {
  config: Pick<AppConfig, 'allowedOrigins' | 'rpcRateLimitPerMin' | 'rpcUpstreamTimeoutMs'>;
  repo: Pick<NodesStore, 'findById'> & {
    recordRpcMetric?: (nodeId: string, isError: boolean) => Promise<void> | void;
  };
  fetchImpl?: typeof fetch;
  now?: () => number;
  ipLimiter?: RateLimiter;
  nodeLimiter?: RateLimiter;
  getClientIp?: (c: Context) => string;
  trustProxy?: boolean;
}

type BodyReadResult =
  | { ok: true; text: string; byteLength: number }
  | { ok: false; reason: 'too_large' | 'invalid_utf8' | 'read_error' };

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

function isContentLengthTooLarge(rawHeader: string | undefined, maxBytes: number): boolean {
  if (rawHeader === undefined) {
    return false;
  }
  const trimmed = rawHeader.trim();
  if (!CONTENT_LENGTH_RE.test(trimmed)) {
    return false;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) && value > maxBytes;
}

async function readStreamWithLimit(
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
 * Creates the authenticated, fail-closed CORS JSON-RPC gateway router.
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

  const corsPolicy = createCorsPolicy({
    allowedOrigins: deps.config.allowedOrigins,
    allowMethods: ['POST', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type'],
    exposeHeaders: [
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
    ],
  });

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
    deps.getClientIp ?? ((c: Context) => extractClientIp(c, { trustProxy: deps.trustProxy }));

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
    status: 400 | 401 | 402 | 403 | 404 | 413 | 429 | 502 | 503 | 504,
    code: number,
    message: string,
    options: {
      id?: JsonRpcId;
      data?: unknown;
      corsDecision?: CorsDecision;
      rateLimit?: RateLimitResult;
    } = {},
  ): Response => {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (options.corsDecision) {
      corsPolicy.applyHeaders(headers, options.corsDecision, false);
    }
    if (options.rateLimit) {
      applyRateLimitHeaders(headers, options.rateLimit);
    }
    const payload = createRpcErrorResponse(options.id ?? null, code, message, options.data);
    return new Response(JSON.stringify(payload), { status, headers });
  };

  router.options('/rpc/:nodeId', (c) => {
    return corsPolicy.preflight(c.req.header('origin'));
  });

  router.post('/rpc/:nodeId', async (c) => {
    // 1. Reject disallowed browser Origin before doing any auth/DB/upstream work.
    const corsDecision = corsPolicy.evaluate(c.req.header('origin'));
    if (!corsDecision.allowed) {
      return rpcError(403, JSON_RPC_ERROR_CODES.FORBIDDEN_METHOD, 'Origin not allowed');
    }

    // 2. Require a well-formed Authorization: Bearer <token> header.
    const token = extractBearerToken(c.req.header('authorization'));
    if (!token) {
      return rpcError(
        401,
        JSON_RPC_ERROR_CODES.UNAUTHORIZED,
        'Missing or malformed Bearer token',
        { corsDecision },
      );
    }

    // 3. Per-IP rate limit.
    const clientIp = resolveClientIp(c);
    const ipRateLimit = ipLimiter.check(`ip:${clientIp}`);
    if (!ipRateLimit.allowed) {
      return rpcError(429, JSON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
        corsDecision,
        rateLimit: ipRateLimit,
      });
    }

    // 4. Look up node and reject missing or deleted records.
    const nodeId = c.req.param('nodeId');
    const node = await deps.repo.findById(nodeId);
    if (!node || node.status === 'deleted') {
      return rpcError(404, JSON_RPC_ERROR_CODES.NODE_NOT_FOUND, 'Node not found', {
        corsDecision,
        rateLimit: ipRateLimit,
      });
    }

    // 5. Constant-time SHA-256 token verification (before revealing 402 suspended state).
    if (!verifyToken(token, node.tokenHash)) {
      return rpcError(401, JSON_RPC_ERROR_CODES.UNAUTHORIZED, 'Invalid Bearer token', {
        corsDecision,
        rateLimit: ipRateLimit,
      });
    }

    // 6. Per-node rate limit.
    const nodeRateLimit = nodeLimiter.check(`node:${node.id}`);
    const rateLimit = pickTighterRateLimit(ipRateLimit, nodeRateLimit);
    if (!nodeRateLimit.allowed) {
      recordMetric(node.id, true);
      return rpcError(429, JSON_RPC_ERROR_CODES.RATE_LIMITED, 'Rate limit exceeded', {
        corsDecision,
        rateLimit: nodeRateLimit,
      });
    }

    // 7. Enforce billing suspension / past-due gate (HTTP 402 Payment Required).
    if (
      node.status === 'suspended' ||
      (node.status === 'active' && isPaidPeriodExpired(node.paidUntil, now()))
    ) {
      recordMetric(node.id, true);
      const headers = new Headers({ 'Content-Type': 'application/json' });
      corsPolicy.applyHeaders(headers, corsDecision, false);
      applyRateLimitHeaders(headers, rateLimit);
      return new Response(
        JSON.stringify({ error: 'Node suspended: payment required' }),
        { status: 402, headers },
      );
    }

    // 8. Ensure node is active with a safe internal host and valid port (SSRF hardening).
    if (node.status !== 'active' || !node.internalHost) {
      recordMetric(node.id, true);
      return rpcError(503, JSON_RPC_ERROR_CODES.UPSTREAM_ERROR, 'Node is not ready', {
        corsDecision,
        rateLimit,
      });
    }
    const upstreamUrl = buildUpstreamUrl(node.internalHost, node.rpcPort);
    if (!upstreamUrl) {
      recordMetric(node.id, true);
      return rpcError(503, JSON_RPC_ERROR_CODES.UPSTREAM_ERROR, 'Node is not ready', {
        corsDecision,
        rateLimit,
      });
    }

    // 9. Early-reject oversized Content-Length before reading body.
    if (isContentLengthTooLarge(c.req.header('content-length'), MAX_RPC_BODY_BYTES)) {
      recordMetric(node.id, true);
      return rpcError(
        413,
        JSON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE,
        `Request body exceeds ${MAX_RPC_BODY_BYTES} bytes`,
        { corsDecision, rateLimit },
      );
    }

    // 10. Stream-read raw request body with strict byte cap.
    const bodyRead = await readStreamWithLimit(c.req.raw.body, MAX_RPC_BODY_BYTES);
    if (!bodyRead.ok) {
      recordMetric(node.id, true);
      if (bodyRead.reason === 'too_large') {
        return rpcError(
          413,
          JSON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE,
          `Request body exceeds ${MAX_RPC_BODY_BYTES} bytes`,
          { corsDecision, rateLimit },
        );
      }
      return rpcError(400, JSON_RPC_ERROR_CODES.PARSE_ERROR, 'Invalid JSON request body', {
        corsDecision,
        rateLimit,
      });
    }

    // 11. Parse JSON only to validate envelope & method(s); never re-serialize before forwarding.
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyRead.text);
    } catch {
      recordMetric(node.id, true);
      return rpcError(400, JSON_RPC_ERROR_CODES.PARSE_ERROR, 'Invalid JSON payload', {
        corsDecision,
        rateLimit,
      });
    }

    const validated = parseJsonRpcPayload(parsed);
    if (!validated.ok) {
      recordMetric(node.id, true);
      return rpcError(400, JSON_RPC_ERROR_CODES.INVALID_REQUEST, validated.error, {
        data: { code: validated.code },
        corsDecision,
        rateLimit,
      });
    }

    // 12. RPC method denylist check (reject single call or entire batch if any method is blocked).
    if (validated.kind === 'single') {
      if (isBlockedRpcMethod(validated.request.method)) {
        recordMetric(node.id, true);
        return rpcError(403, JSON_RPC_ERROR_CODES.FORBIDDEN_METHOD, 'RPC method is blocked', {
          id: validated.request.id ?? null,
          corsDecision,
          rateLimit,
        });
      }
    } else {
      const blockedRequest = validated.requests.find((req) => isBlockedRpcMethod(req.method));
      if (blockedRequest) {
        recordMetric(node.id, true);
        return rpcError(
          403,
          JSON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
          'Batch contains a blocked RPC method',
          {
            id: null,
            data: { method: blockedRequest.method },
            corsDecision,
            rateLimit,
          },
        );
      }
    }

    const errorId: JsonRpcId =
      validated.kind === 'single' ? (validated.request.id ?? null) : null;

    // 13. Forward verbatim raw body with Origin & Authorization stripped.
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
        return rpcError(504, JSON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT, 'Upstream RPC timeout', {
          id: errorId,
          corsDecision,
          rateLimit,
        });
      }
      return rpcError(502, JSON_RPC_ERROR_CODES.UPSTREAM_ERROR, 'Upstream RPC request failed', {
        id: errorId,
        corsDecision,
        rateLimit,
      });
    }

    // 14. Reject 3xx redirects, enforce upstream body size cap, and return raw response verbatim.
    if (upstreamResponse.status >= 300 && upstreamResponse.status < 400) {
      await upstreamResponse.body?.cancel().catch(() => {});
      recordMetric(node.id, true);
      return rpcError(502, JSON_RPC_ERROR_CODES.UPSTREAM_ERROR, 'Upstream RPC redirect rejected', {
        id: errorId,
        corsDecision,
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
        JSON_RPC_ERROR_CODES.UPSTREAM_ERROR,
        `Upstream RPC response exceeds ${MAX_RPC_BODY_BYTES} bytes`,
        {
          id: errorId,
          corsDecision,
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
      return rpcError(502, JSON_RPC_ERROR_CODES.UPSTREAM_ERROR, message, {
        id: errorId,
        corsDecision,
        rateLimit,
      });
    }

    recordMetric(node.id, upstreamResponse.status >= 400);

    const responseHeaders = new Headers({ 'Content-Type': 'application/json' });
    corsPolicy.applyHeaders(responseHeaders, corsDecision, false);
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
