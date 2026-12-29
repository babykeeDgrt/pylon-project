import type { RateLimitResult } from '../middleware/rate-limit.js';

export interface SlidingWindowKeyRateLimiterOptions {
  /** Sliding window duration in milliseconds. Defaults to `60_000`. */
  windowMs?: number;
  /** Injectable clock returning epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /** Upper bound on tracked key buckets in memory. Defaults to `10_000`. */
  maxBuckets?: number;
  /** Minimum interval between lazy stale-bucket sweeps. Defaults to `windowMs`. */
  pruneIntervalMs?: number;
}

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_BUCKETS = 10_000;

/**
 * In-memory sliding-window per-API-key rate limiter.
 * Stores sorted epoch-ms request timestamps per `keyId`, prunes expired entries on every check,
 * lazily sweeps stale buckets, and enforces a bounded `maxBuckets` cap.
 */
export class SlidingWindowKeyRateLimiter {
  readonly windowMs: number;
  private readonly now: () => number;
  private readonly maxBuckets: number;
  private readonly pruneIntervalMs: number;
  private readonly buckets = new Map<string, number[]>();
  private lastPruneMs: number;

  constructor(options: SlidingWindowKeyRateLimiterOptions = {}) {
    const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError(
        `SlidingWindowKeyRateLimiter windowMs must be positive (got ${windowMs})`,
      );
    }
    const maxBuckets = options.maxBuckets ?? DEFAULT_MAX_BUCKETS;
    if (!Number.isInteger(maxBuckets) || maxBuckets < 1) {
      throw new RangeError(
        `SlidingWindowKeyRateLimiter maxBuckets must be a positive integer (got ${maxBuckets})`,
      );
    }
    const pruneIntervalMs = options.pruneIntervalMs ?? windowMs;
    if (!Number.isFinite(pruneIntervalMs) || pruneIntervalMs <= 0) {
      throw new RangeError(
        `SlidingWindowKeyRateLimiter pruneIntervalMs must be positive (got ${pruneIntervalMs})`,
      );
    }

    this.windowMs = windowMs;
    this.now = options.now ?? Date.now;
    this.maxBuckets = maxBuckets;
    this.pruneIntervalMs = pruneIntervalMs;
    this.lastPruneMs = this.now();
  }

  get size(): number {
    return this.buckets.size;
  }

  /**
   * Evaluates and records a request with weight `cost` (default `1`) against `keyId`'s
   * sliding window limit (`limitRpm`). Denials are atomic and do not mutate the bucket.
   */
  check(keyId: string, limitRpm: number, cost = 1): RateLimitResult {
    if (!Number.isInteger(limitRpm) || limitRpm < 1) {
      throw new RangeError(
        `SlidingWindowKeyRateLimiter limitRpm must be a positive integer (got ${limitRpm})`,
      );
    }
    if (!Number.isInteger(cost) || cost < 1) {
      throw new RangeError(
        `SlidingWindowKeyRateLimiter cost must be a positive integer (got ${cost})`,
      );
    }

    const nowMs = this.now();
    if (nowMs - this.lastPruneMs >= this.pruneIntervalMs || this.buckets.size >= this.maxBuckets) {
      this.prune(nowMs);
    }

    const cutoff = nowMs - this.windowMs;
    let timestamps = this.buckets.get(keyId);
    if (timestamps) {
      pruneSortedInPlace(timestamps, cutoff);
      this.buckets.delete(keyId);
      this.buckets.set(keyId, timestamps);
    } else {
      if (this.buckets.size >= this.maxBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
      timestamps = [];
      this.buckets.set(keyId, timestamps);
    }

    if (timestamps.length + cost > limitRpm) {
      if (cost > limitRpm) {
        const resetAtMs = nowMs + this.windowMs;
        const retryAfterSeconds = Math.max(1, Math.ceil(this.windowMs / 1000));
        return {
          allowed: false,
          limit: limitRpm,
          remaining: 0,
          resetAtMs,
          retryAfterSeconds,
        };
      }
      const needed = timestamps.length + cost - limitRpm;
      const unblockTs = timestamps[needed - 1] ?? timestamps[0] ?? nowMs;
      const resetAtMs = unblockTs + this.windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
      return {
        allowed: false,
        limit: limitRpm,
        remaining: 0,
        resetAtMs,
        retryAfterSeconds,
      };
    }

    for (let i = 0; i < cost; i += 1) {
      timestamps.push(nowMs);
    }
    const oldest = timestamps[0] ?? nowMs;
    return {
      allowed: true,
      limit: limitRpm,
      remaining: limitRpm - timestamps.length,
      resetAtMs: oldest + this.windowMs,
      retryAfterSeconds: 0,
    };
  }

  /**
   * Removes expired timestamps from all buckets and deletes empty buckets.
   */
  prune(nowMs: number = this.now()): number {
    const cutoff = nowMs - this.windowMs;
    let removed = 0;
    for (const [key, timestamps] of this.buckets) {
      pruneSortedInPlace(timestamps, cutoff);
      if (timestamps.length === 0) {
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

function pruneSortedInPlace(timestamps: number[], cutoffMs: number): void {
  let dropCount = 0;
  while (dropCount < timestamps.length && timestamps[dropCount]! <= cutoffMs) {
    dropCount += 1;
  }
  if (dropCount > 0) {
    timestamps.splice(0, dropCount);
  }
}

export function createSlidingWindowKeyRateLimiter(
  options?: SlidingWindowKeyRateLimiterOptions,
): SlidingWindowKeyRateLimiter {
  return new SlidingWindowKeyRateLimiter(options);
}
