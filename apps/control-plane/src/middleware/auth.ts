import { createClient } from '@supabase/supabase-js';
import type { MiddlewareHandler } from 'hono';
import type { AccountUser } from '@noid-cloud/shared';
import type { LocalAuthStore } from '../db/local-auth.js';
import { extractBearerToken, hashToken, verifyToken } from '../security/tokens.js';

export type AuthVariables = {
  user: AccountUser;
};

export type UserTokenVerifier = (token: string) => Promise<AccountUser | null>;

export interface SupabaseTokenVerifierOptions {
  supabaseUrl: string;
  supabaseAnonKey: string;
}

/**
 * Verifies Supabase user access tokens remotely via `supabase.auth.getUser(token)`.
 * Never performs unverified JWT decoding and never reads `user_metadata` for authz.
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

  return async (token: string): Promise<AccountUser | null> => {
    if (token.length === 0) {
      return null;
    }
    try {
      const { data, error } = await supabase.auth.getUser(token);
      if (error || !data?.user?.id) {
        return null;
      }
      return {
        id: data.user.id,
        email: data.user.email ?? null,
      };
    } catch {
      return null;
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
    } catch {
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
