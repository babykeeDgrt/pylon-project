import type { Context, MiddlewareHandler } from 'hono';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
}

export interface RateLimiterOptions {
  /** Maximum number of requests allowed per key within `windowMs`. */
  limit: number;
  /** Fixed window length in milliseconds. */
  windowMs: number;
  /** Injectable clock returning epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /** Upper bound on tracked keys in memory. Defaults to `10_000`. */
  maxBuckets?: number;
  /** Minimum interval between lazy stale-bucket sweeps. Defaults to `windowMs`. */
  pruneIntervalMs?: number;
}

interface RateLimitBucket {
  count: number;
  resetAtMs: number;
}

const DEFAULT_MAX_BUCKETS = 10_000;
const MAX_IP_LENGTH = 128;
const INVALID_IP_CHARS_RE = /[\s\x00-\x1f\x7f]/;

/**
 * Reusable in-memory fixed-window rate limiter with lazy stale-bucket pruning
 * and a hard bucket cap so memory usage stays bounded without timers or external deps.
 */
export class RateLimiter {
  readonly limit: number;
  readonly windowMs: number;
  private readonly now: () => number;
  private readonly maxBuckets: number;
  private readonly pruneIntervalMs: number;
  private readonly buckets = new Map<string, RateLimitBucket>();
  private lastPruneMs: number;

  constructor(options: RateLimiterOptions) {
    if (!Number.isInteger(options.limit) || options.limit < 1) {
      throw new RangeError(`RateLimiter limit must be a positive integer (got ${options.limit})`);
    }
    if (!Number.isFinite(options.windowMs) || options.windowMs <= 0) {
      throw new RangeError(`RateLimiter windowMs must be positive (got ${options.windowMs})`);
    }
    const maxBuckets = options.maxBuckets ?? DEFAULT_MAX_BUCKETS;
    if (!Number.isInteger(maxBuckets) || maxBuckets < 1) {
      throw new RangeError(`RateLimiter maxBuckets must be a positive integer (got ${maxBuckets})`);
    }
    const pruneIntervalMs = options.pruneIntervalMs ?? options.windowMs;
    if (!Number.isFinite(pruneIntervalMs) || pruneIntervalMs <= 0) {
      throw new RangeError(
        `RateLimiter pruneIntervalMs must be positive (got ${pruneIntervalMs})`,
      );
    }

    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.now = options.now ?? Date.now;
    this.maxBuckets = maxBuckets;
    this.pruneIntervalMs = pruneIntervalMs;
    this.lastPruneMs = this.now();
  }

  get size(): number {
    return this.buckets.size;
  }

  /**
   * Consumes one token for `key` and returns the rate-limit decision and metadata.
   */
  check(key: string): RateLimitResult {
    const nowMs = this.now();

    if (nowMs - this.lastPruneMs >= this.pruneIntervalMs || this.buckets.size >= this.maxBuckets) {
      this.prune(nowMs);
    }

    const existing = this.buckets.get(key);
    if (!existing || nowMs >= existing.resetAtMs) {
      if (!existing && this.buckets.size >= this.maxBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }

      const resetAtMs = nowMs + this.windowMs;
      this.buckets.set(key, { count: 1, resetAtMs });
      return {
        allowed: true,
        limit: this.limit,
        remaining: Math.max(0, this.limit - 1),
        resetAtMs,
        retryAfterSeconds: 0,
      };
    }

    if (existing.count >= this.limit) {
      const retryAfterMs = Math.max(1, existing.resetAtMs - nowMs);
      return {
        allowed: false,
        limit: this.limit,
        remaining: 0,
        resetAtMs: existing.resetAtMs,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      limit: this.limit,
      remaining: Math.max(0, this.limit - existing.count),
      resetAtMs: existing.resetAtMs,
      retryAfterSeconds: 0,
    };
  }

  /**
   * Removes all expired buckets and returns the number of entries pruned.
   */
  prune(nowMs: number = this.now()): number {
    let removed = 0;
    for (const [key, bucket] of this.buckets) {
      if (nowMs >= bucket.resetAtMs) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    this.lastPruneMs = nowMs;
    return removed;
  }

  reset(): void {
    this.buckets.clear();
    this.lastPruneMs = this.now();
  }
}

export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  return new RateLimiter(options);
}

function sanitizeIp(raw: string | undefined): string | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IP_LENGTH || INVALID_IP_CHARS_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function getSocketRemoteAddress(c: Context): string | null {
  const env: unknown = c.env;
  if (typeof env === 'object' && env !== null && 'incoming' in env) {
    const incoming = (env as { incoming?: { socket?: { remoteAddress?: unknown } } }).incoming;
    const remoteAddress = incoming?.socket?.remoteAddress;
    if (typeof remoteAddress === 'string') {
      return sanitizeIp(remoteAddress);
    }
  }
  return null;
}

export interface ClientIpOptions {
  /**
   * Only trust `X-Forwarded-For` / `X-Real-IP` when running behind a trusted reverse proxy
   * (such as Caddy). Defaults to `false`.
   */
  trustProxy?: boolean;
}

/**
 * Extracts the client IP address for rate limiting.
 * Reads the leftmost `X-Forwarded-For` entry only when `trustProxy` is `true`,
 * falling back to `X-Real-IP`, the Node socket remote address, or `'unknown'`.
 */
export function extractClientIp(c: Context, options: ClientIpOptions = {}): string {
  if (options.trustProxy === true) {
    const forwardedFor = c.req.header('x-forwarded-for');
    if (forwardedFor !== undefined) {
      const leftmost = forwardedFor.split(',')[0];
      const parsed = sanitizeIp(leftmost);
      if (parsed !== null) {
        return parsed;
      }
    }
    const realIp = sanitizeIp(c.req.header('x-real-ip'));
    if (realIp !== null) {
      return realIp;
    }
  }

  return getSocketRemoteAddress(c) ?? 'unknown';
}

/**
 * Applies standard rate-limit headers to a `Headers` instance.
 * Sets `Retry-After` (in seconds) when the request is rejected (`allowed === false`).
 */
export function applyRateLimitHeaders(headers: Headers, result: RateLimitResult): void {
  headers.set('X-RateLimit-Limit', String(result.limit));
  headers.set('X-RateLimit-Remaining', String(result.remaining));
  headers.set('X-RateLimit-Reset', String(Math.ceil(result.resetAtMs / 1000)));
  if (!result.allowed) {
    headers.set('Retry-After', String(Math.max(1, result.retryAfterSeconds)));
  }
}

export interface RateLimitMiddlewareOptions {
  limiter: RateLimiter;
  /** Custom key generator. Overrides `getClientIp` / `trustProxy` when provided. */
  keyGenerator?: (c: Context) => string;
  /** Optional key prefix when using default IP-based keying (e.g. `'api-nodes'`). */
  keyPrefix?: string;
  /** Injectable IP extractor for tests. */
  getClientIp?: (c: Context) => string;
  /** Trust `X-Forwarded-For` / `X-Real-IP`. Defaults to `false`. */
  trustProxy?: boolean;
  /** Optional custom `429` response factory. */
  onLimited?: (c: Context, result: RateLimitResult) => Response;
}

/**
 * Wraps a `RateLimiter` as reusable Hono middleware (suitable for `/api/nodes*`
 * and `POST /api/nodes` in FEAT-04 as well as custom composite keys).
 */
export function createRateLimitMiddleware(options: RateLimitMiddlewareOptions): MiddlewareHandler {
  const resolveIp =
    options.getClientIp ?? ((c: Context) => extractClientIp(c, { trustProxy: options.trustProxy }));
  const prefix = options.keyPrefix ? `${options.keyPrefix}:` : '';

  return async (c, next) => {
    const key = options.keyGenerator ? options.keyGenerator(c) : `${prefix}${resolveIp(c)}`;
    const result = options.limiter.check(key);

    if (!result.allowed) {
      if (options.onLimited) {
        const res = options.onLimited(c, result);
        applyRateLimitHeaders(res.headers, result);
        return res;
      }
      const headers = new Headers({ 'Content-Type': 'application/json' });
      applyRateLimitHeaders(headers, result);
      return new Response(
        JSON.stringify({ error: 'Too Many Requests', retryAfterSeconds: result.retryAfterSeconds }),
        { status: 429, headers },
      );
    }

    await next();
    applyRateLimitHeaders(c.res.headers, result);
  };
}

export interface IpRateLimitMiddlewareOptions extends RateLimiterOptions {
  keyPrefix?: string;
  getClientIp?: (c: Context) => string;
  trustProxy?: boolean;
  onLimited?: (c: Context, result: RateLimitResult) => Response;
}

/**
 * Convenience helper creating both an in-memory `RateLimiter` and per-IP Hono middleware.
 */
export function createIpRateLimitMiddleware(
  options: IpRateLimitMiddlewareOptions,
): MiddlewareHandler {
  const limiter = createRateLimiter({
    limit: options.limit,
    windowMs: options.windowMs,
    now: options.now,
    maxBuckets: options.maxBuckets,
    pruneIntervalMs: options.pruneIntervalMs,
  });
  return createRateLimitMiddleware({
    limiter,
    keyPrefix: options.keyPrefix,
    getClientIp: options.getClientIp,
    trustProxy: options.trustProxy,
    onLimited: options.onLimited,
  });
}
