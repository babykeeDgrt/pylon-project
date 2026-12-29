import { createClient } from '@supabase/supabase-js';
import type { MiddlewareHandler } from 'hono';
import type { AccountUser } from '@noid-cloud/shared';
import type { LocalAuthStore } from '../db/local-auth.js';
import { extractBearerToken, hashToken, verifyToken } from '../security/tokens.js';

export type AuthVariables = {
  user: AccountUser;
};

export type UserTokenVerifier = (token: string) => Promise<AccountUser | null>;

const DEFAULT_TOKEN_CACHE_TTL_MS = 30_000;
const MAX_TOKEN_CACHE_ENTRIES = 1_000;

/**
 * Thrown when the upstream auth provider (Supabase Auth) is temporarily unreachable,
 * rate-limited, or returning 5xx. Middleware maps this to HTTP `503` instead of `401`
 * so transient outages never force users to log out of the dashboard.
 */
export class AuthServiceUnavailableError extends Error {
  constructor(message = 'Authentication service temporarily unavailable') {
    super(message);
    this.name = 'AuthServiceUnavailableError';
  }
}

export interface SupabaseTokenVerifierOptions {
  supabaseUrl: string;
  supabaseAnonKey: string;
  /** Short-lived positive verification cache TTL in ms (default `30_000`; `0` disables caching). */
  cacheTtlMs?: number;
  now?: () => number;
}

interface CachedUserEntry {
  user: AccountUser;
  expiresAtMs: number;
}

function isTransientSupabaseAuthError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as { name?: unknown; status?: unknown };
  if (record.name === 'AuthRetryableFetchError') {
    return true;
  }
  if (typeof record.status === 'number') {
    return record.status === 0 || record.status === 429 || record.status >= 500;
  }
  return false;
}

function readJwtExpMs(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      exp?: unknown;
    };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1_000
      : null;
  } catch {
    return null;
  }
}

/**
 * Verifies Supabase user access tokens remotely via `supabase.auth.getUser(token)`.
 * Never performs unverified JWT decoding and never reads `user_metadata` for authz.
 *
 * - Caches only positively verified tokens briefly (keyed by SHA-256 hash, bounded by `exp`)
 *   to avoid hammering Supabase on every dashboard poll.
 * - Throws `AuthServiceUnavailableError` on transient network/5xx/429 errors so callers
 *   receive HTTP `503` instead of a spurious `401` forced logout.
 */
export function createSupabaseTokenVerifier(
  options: SupabaseTokenVerifierOptions,
): UserTokenVerifier {
  const supabase = createClient(options.supabaseUrl, options.supabaseAnonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_TOKEN_CACHE_TTL_MS;
  const now = options.now ?? Date.now;
  const cache = new Map<string, CachedUserEntry>();

  const pruneCache = (nowMs: number): void => {
    for (const [key, entry] of cache) {
      if (entry.expiresAtMs <= nowMs) {
        cache.delete(key);
      }
    }
    while (cache.size >= MAX_TOKEN_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      cache.delete(oldestKey);
    }
  };

  return async (token: string): Promise<AccountUser | null> => {
    if (token.length === 0) {
      return null;
    }

    const cacheKey = cacheTtlMs > 0 ? hashToken(token) : null;
    if (cacheKey !== null) {
      const nowMs = now();
      const cached = cache.get(cacheKey);
      if (cached) {
        if (cached.expiresAtMs > nowMs) {
          return cached.user;
        }
        cache.delete(cacheKey);
      }
    }

    try {
      const { data, error } = await supabase.auth.getUser(token);
      if (error) {
        if (isTransientSupabaseAuthError(error)) {
          throw new AuthServiceUnavailableError();
        }
        return null;
      }
      if (!data?.user?.id) {
        return null;
      }
      const user: AccountUser = {
        id: data.user.id,
        email: data.user.email ?? null,
      };
      if (cacheKey !== null) {
        const nowMs = now();
        const expMs = readJwtExpMs(token);
        const upperBoundMs = expMs !== null ? Math.min(nowMs + cacheTtlMs, expMs) : nowMs + cacheTtlMs;
        if (upperBoundMs > nowMs) {
          if (cache.size >= MAX_TOKEN_CACHE_ENTRIES) {
            pruneCache(nowMs);
          }
          cache.set(cacheKey, { user, expiresAtMs: upperBoundMs });
        }
      }
      return user;
    } catch (err) {
      if (err instanceof AuthServiceUnavailableError) {
        throw err;
      }
      throw new AuthServiceUnavailableError();
    }
  };
}

/**
 * Verifies local-test session tokens against SQLite `local_sessions`.
 */
export function createLocalTokenVerifier(
  localAuth: Pick<LocalAuthStore, 'verifySession'>,
): UserTokenVerifier {
  return async (token: string): Promise<AccountUser | null> => {
    if (token.length === 0) {
      return null;
    }
    return localAuth.verifySession(token);
  };
}

/**
 * Hono middleware authenticating tenant requests via `Authorization: Bearer <token>`.
 * Rejects missing, malformed, or invalid tokens with `401` and populates `c.get('user')`.
 */
export function createUserAuthMiddleware(
  verifyTokenFn: UserTokenVerifier,
): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    const token = extractBearerToken(c.req.header('authorization'));
    if (!token) {
      return c.json({ error: 'Missing or malformed Bearer token' }, 401);
    }

    let user: AccountUser | null = null;
    try {
      user = await verifyTokenFn(token);
    } catch (err) {
      if (err instanceof AuthServiceUnavailableError) {
        return c.json({ error: err.message }, 503);
      }
      user = null;
    }

    if (!user) {
      return c.json({ error: 'Invalid or expired access token' }, 401);
    }

    c.set('user', user);
    await next();
  };
}

/**
 * Fail-closed Hono middleware protecting `/api/admin/*` routes.
 * Returns `503` when `ADMIN_API_KEY` is unset and `401` on missing/invalid Bearer tokens.
 */
export function createAdminAuthMiddleware(adminApiKey: string | undefined): MiddlewareHandler {
  const adminKeyHash = adminApiKey && adminApiKey.length > 0 ? hashToken(adminApiKey) : null;

  return async (c, next) => {
    if (adminKeyHash === null) {
      return c.json({ error: 'Admin API is not configured' }, 503);
    }

    const token = extractBearerToken(c.req.header('authorization'));
    if (!token || !verifyToken(token, adminKeyHash)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    await next();
  };
}
