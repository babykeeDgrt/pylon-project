import type { MiddlewareHandler } from 'hono';
import { stripTrailingSlashes } from '@noid-cloud/shared';

export interface CorsOptions {
  /** Allowed browser origins. Supports `'*'` or an explicit allowlist (trailing slashes ignored). */
  allowedOrigins: readonly string[];
  /** Allowed HTTP methods for preflight responses. Defaults to `['GET', 'POST', 'DELETE', 'OPTIONS']`. */
  allowMethods?: readonly string[];
  /** Allowed request headers for preflight responses. Defaults to `['Authorization', 'Content-Type']`. */
  allowHeaders?: readonly string[];
  /** Response headers exposed to browsers. Defaults to rate-limit headers. */
  exposeHeaders?: readonly string[];
  /** Preflight cache duration in seconds. Defaults to `600`. */
  maxAgeSeconds?: number;
}

export type CorsDecision =
  | { allowed: true; allowOrigin: string | null; varyOrigin: boolean }
  | { allowed: false };

export interface CorsPolicy {
  evaluate(origin: string | undefined): CorsDecision;
  applyHeaders(headers: Headers, decision: CorsDecision, isPreflight?: boolean): void;
  buildHeaders(decision: CorsDecision, isPreflight?: boolean): Headers;
  preflight(origin: string | undefined): Response;
}

const DEFAULT_ALLOW_METHODS = ['GET', 'POST', 'DELETE', 'OPTIONS'] as const;
const DEFAULT_ALLOW_HEADERS = ['Authorization', 'Content-Type'] as const;
const DEFAULT_EXPOSE_HEADERS = [
  'X-RateLimit-Limit',
  'X-RateLimit-Remaining',
  'X-RateLimit-Reset',
  'Retry-After',
  'X-Noid-Backup-Empty',
  'X-Noid-Backup-Includes-Wallet',
] as const;
const DEFAULT_MAX_AGE_SECONDS = 600;

function normalizeOrigin(raw: string): string {
  return stripTrailingSlashes(raw.trim());
}

function appendVary(headers: Headers, token: string): void {
  const existing = headers.get('Vary');
  if (!existing) {
    headers.set('Vary', token);
    return;
  }
  const values = existing
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  if (!values.includes(token.toLowerCase())) {
    headers.set('Vary', `${existing}, ${token}`);
  }
}

/**
 * Builds a reusable, fail-closed CORS policy.
 * - Wildcard `'*'` allows all requests with `Access-Control-Allow-Origin: *`.
 * - Explicit allowlists normalize trailing slashes, echo the matched origin with
 *   `Vary: Origin`, and reject any disallowed `Origin` header with `403`.
 * - Non-browser requests with no `Origin` header are allowed without CORS echo headers.
 */
export function createCorsPolicy(options: CorsOptions): CorsPolicy {
  const normalizedList = options.allowedOrigins
    .map(normalizeOrigin)
    .filter((entry) => entry.length > 0);
  const allowAll = normalizedList.includes('*');
  const allowSet = new Set(normalizedList);

  const allowMethodsHeader = (options.allowMethods ?? DEFAULT_ALLOW_METHODS).join(', ');
  const allowHeadersHeader = (options.allowHeaders ?? DEFAULT_ALLOW_HEADERS).join(', ');
  const exposeHeadersHeader = (options.exposeHeaders ?? DEFAULT_EXPOSE_HEADERS).join(', ');
  const maxAgeHeader = String(options.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS);

  const evaluate = (origin: string | undefined): CorsDecision => {
    if (allowAll) {
      return { allowed: true, allowOrigin: '*', varyOrigin: false };
    }
    if (origin === undefined) {
      return { allowed: true, allowOrigin: null, varyOrigin: false };
    }
    const normalized = normalizeOrigin(origin);
    if (normalized.length > 0 && allowSet.has(normalized)) {
      return { allowed: true, allowOrigin: normalized, varyOrigin: true };
    }
    return { allowed: false };
  };

  const applyHeaders = (headers: Headers, decision: CorsDecision, isPreflight = false): void => {
    if (!decision.allowed) {
      return;
    }
    if (decision.allowOrigin !== null) {
      headers.set('Access-Control-Allow-Origin', decision.allowOrigin);
    }
    if (decision.varyOrigin) {
      appendVary(headers, 'Origin');
    }
    if (exposeHeadersHeader.length > 0 && decision.allowOrigin !== null) {
      headers.set('Access-Control-Expose-Headers', exposeHeadersHeader);
    }
    if (isPreflight && decision.allowOrigin !== null) {
      headers.set('Access-Control-Allow-Methods', allowMethodsHeader);
      headers.set('Access-Control-Allow-Headers', allowHeadersHeader);
      headers.set('Access-Control-Max-Age', maxAgeHeader);
    }
  };

  const buildHeaders = (decision: CorsDecision, isPreflight = false): Headers => {
    const headers = new Headers();
    applyHeaders(headers, decision, isPreflight);
    return headers;
  };

  const preflight = (origin: string | undefined): Response => {
    const decision = evaluate(origin);
    if (!decision.allowed) {
      return new Response(JSON.stringify({ error: 'Origin not allowed' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(null, {
      status: 204,
      headers: buildHeaders(decision, true),
    });
  };

  return {
    evaluate,
    applyHeaders,
    buildHeaders,
    preflight,
  };
}

/**
 * Reusable fail-closed Hono CORS middleware for `/api/*` or other routes.
 * Preflight `OPTIONS` requests return `204` when allowed (or no `Origin`) and `403` when disallowed.
 */
export function createCorsMiddleware(options: CorsOptions): MiddlewareHandler {
  const policy = createCorsPolicy(options);

  return async (c, next) => {
    const origin = c.req.header('origin');

    if (c.req.method === 'OPTIONS') {
      return policy.preflight(origin);
    }

    const decision = policy.evaluate(origin);
    if (!decision.allowed) {
      return c.json({ error: 'Origin not allowed' }, 403);
    }

    await next();
    policy.applyHeaders(c.res.headers, decision, false);
  };
}
