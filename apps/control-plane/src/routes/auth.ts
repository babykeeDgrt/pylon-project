import { Hono, type Context } from 'hono';
import { isPlainObject, type AuthMode } from '@noid-cloud/shared';
import { LocalAuthError, type LocalAuthStore } from '../db/local-auth.js';
import { MAX_CONTROL_PLANE_BODY_BYTES, readBoundedBodyText } from '../middleware/body.js';
import { createCorsMiddleware } from '../middleware/cors.js';
import {
  createRateLimiter,
  createRateLimitMiddleware,
  type RateLimiter,
} from '../middleware/rate-limit.js';
import { extractBearerToken } from '../security/tokens.js';

const MINUTE_MS = 60_000;
const DEFAULT_AUTH_RATE_LIMIT_PER_MIN = 30;

export interface AuthRouteDeps {
  authMode: AuthMode;
  localAuth?: LocalAuthStore;
  allowedOrigins: readonly string[];
  rateLimiter?: RateLimiter;
  getClientIp?: (c: Context) => string;
  trustProxy?: boolean;
  trustedProxyHops?: number;
}

async function parseCredentialsBody(
  c: Context,
): Promise<
  | { ok: true; email: string; password: string }
  | { ok: false; status: 400 | 413; error: string }
> {
  const bodyRead = await readBoundedBodyText(c, MAX_CONTROL_PLANE_BODY_BYTES);
  if (!bodyRead.ok) {
    if (bodyRead.reason === 'too_large') {
      return {
        ok: false,
        status: 413,
        error: `Request body exceeds ${MAX_CONTROL_PLANE_BODY_BYTES} bytes`,
      };
    }
    return { ok: false, status: 400, error: 'Failed to read request body' };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(bodyRead.text);
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body' };
  }
  if (!isPlainObject(raw)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object' };
  }
  if (typeof raw.email !== 'string' || typeof raw.password !== 'string') {
    return { ok: false, status: 400, error: 'Email and password are required' };
  }
  return { ok: true, email: raw.email, password: raw.password };
}

/**
 * Mounts local email/password auth routes for `AUTH_MODE=local-test`.
 * Returns `404` on all endpoints when running with `AUTH_MODE=supabase`.
 */
export function createAuthRoute(deps: AuthRouteDeps): Hono {
  if (deps.authMode === 'local-test' && !deps.localAuth) {
    throw new Error('localAuth store is required when authMode is "local-test"');
  }

  const router = new Hono();
  const corsMiddleware = createCorsMiddleware({
    allowedOrigins: deps.allowedOrigins,
    allowMethods: ['POST', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type'],
  });

  const limiter =
    deps.rateLimiter ??
    createRateLimiter({
      limit: DEFAULT_AUTH_RATE_LIMIT_PER_MIN,
      windowMs: MINUTE_MS,
    });

  const rateLimitMiddleware = createRateLimitMiddleware({
    limiter,
    keyPrefix: 'api-auth',
    getClientIp: deps.getClientIp,
    trustProxy: deps.trustProxy,
    trustedProxyHops: deps.trustedProxyHops,
  });

  router.use('/api/auth/*', corsMiddleware, rateLimitMiddleware);

  if (deps.authMode !== 'local-test') {
    const disabled = (c: Context) => c.json({ error: 'Local auth is disabled' }, 404);
    router.post('/api/auth/register', disabled);
    router.post('/api/auth/login', disabled);
    router.post('/api/auth/logout', disabled);
    return router;
  }

  const localAuth = deps.localAuth!;

  router.post('/api/auth/register', async (c) => {
    const body = await parseCredentialsBody(c);
    if (!body.ok) {
      return c.json({ error: body.error }, body.status);
    }
    try {
      const result = localAuth.register(body.email, body.password);
      c.header('Cache-Control', 'no-store');
      return c.json(result, 201);
    } catch (err) {
      if (err instanceof LocalAuthError) {
        return c.json({ error: err.message }, err.status);
      }
      return c.json({ error: 'Registration failed' }, 500);
    }
  });

  router.post('/api/auth/login', async (c) => {
    const body = await parseCredentialsBody(c);
    if (!body.ok) {
      return c.json({ error: body.error }, body.status);
    }
    try {
      const result = localAuth.login(body.email, body.password);
      c.header('Cache-Control', 'no-store');
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof LocalAuthError) {
        return c.json({ error: err.message }, err.status);
      }
      return c.json({ error: 'Login failed' }, 500);
    }
  });

  router.post('/api/auth/logout', (c) => {
    const token = extractBearerToken(c.req.header('authorization'));
    if (token) {
      localAuth.logout(token);
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true }, 200);
  });

  return router;
}
