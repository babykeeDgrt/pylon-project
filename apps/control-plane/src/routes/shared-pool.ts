import { randomBytes } from 'node:crypto';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import {
  DEFAULT_SHARED_KEY_RATE_LIMIT_RPM,
  SHARED_API_KEY_PREFIX,
  SHARED_API_KEY_PREFIX_VISIBLE_LEN,
  isPlainObject,
  validateRpcAllowedOrigins,
  type SharedApiKeySummary,
} from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import type { SharedApiKeysStore } from '../db/types.js';
import type { AuthVariables } from '../middleware/auth.js';
import { MAX_CONTROL_PLANE_BODY_BYTES, readBoundedBodyText } from '../middleware/body.js';
import { createCorsMiddleware } from '../middleware/cors.js';
import {
  createRateLimiter,
  createRateLimitMiddleware,
  type RateLimiter,
} from '../middleware/rate-limit.js';
import { isUuid } from '../security/ids.js';
import { hashToken } from '../security/tokens.js';
import type { SharedPoolRouter } from '../shared-pool/index.js';

const MINUTE_MS = 60_000;
const MIN_KEY_LABEL_LENGTH = 1;
const MAX_KEY_LABEL_LENGTH = 80;
const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

export interface SharedPoolRouteDeps {
  config: Pick<AppConfig, 'allowedOrigins' | 'apiNodesRateLimitPerMin'>;
  sharedKeysRepo: Pick<
    SharedApiKeysStore,
    'create' | 'listByUserId' | 'updateAllowedOriginsByIdForUser' | 'revokeByIdForUser'
  >;
  sharedPool: Pick<SharedPoolRouter, 'getStatus'>;
  userAuth: MiddlewareHandler<{ Variables: AuthVariables }>;
  now?: () => number;
  nodesRateLimiter?: RateLimiter;
  getClientIp?: (c: Context) => string;
  trustProxy?: boolean;
  trustedProxyHops?: number;
}

function toSafeKeySummary(key: SharedApiKeySummary): SharedApiKeySummary {
  return {
    id: key.id,
    label: key.label,
    keyPrefix: key.keyPrefix,
    rateLimitRpm: key.rateLimitRpm,
    allowedOrigins: key.allowedOrigins,
    lastUsedAt: key.lastUsedAt,
    revokedAt: key.revokedAt,
    createdAt: key.createdAt,
  };
}

/**
 * Mounts user-authenticated shared RPC pool status and API key management routes at `/`
 * (`app.route('/', createSharedPoolRoute(...))`).
 * Scopes all key reads and revocations strictly to `c.get('user').id` and never returns
 * `keyHash` (or previously issued secrets) after creation.
 */
export function createSharedPoolRoute(
  deps: SharedPoolRouteDeps,
): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>();
  const now = deps.now ?? Date.now;

  const corsMiddleware = createCorsMiddleware({
    allowedOrigins: deps.config.allowedOrigins,
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type'],
    exposeHeaders: [
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
    ],
  });

  const nodesLimiter =
    deps.nodesRateLimiter ??
    createRateLimiter({
      limit: deps.config.apiNodesRateLimitPerMin,
      windowMs: MINUTE_MS,
      now,
    });

  const nodesRateLimit = createRateLimitMiddleware({
    limiter: nodesLimiter,
    keyPrefix: 'api-nodes',
    getClientIp: deps.getClientIp,
    trustProxy: deps.trustProxy,
    trustedProxyHops: deps.trustedProxyHops,
  });

  // Register once per prefix (matching routes/nodes.ts) so requests are never double-counted.
  router.use('/api/shared-pool/*', corsMiddleware, nodesRateLimit, deps.userAuth);
  router.use('/api/shared-keys/*', corsMiddleware, nodesRateLimit, deps.userAuth);

  router.get('/api/shared-pool/status', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(deps.sharedPool.getStatus(), 200);
  });

  router.get('/api/shared-keys', async (c) => {
    const user = c.get('user');
    try {
      const keys = await deps.sharedKeysRepo.listByUserId(user.id);
      c.header('Cache-Control', 'no-store');
      return c.json({ keys: keys.map(toSafeKeySummary) }, 200);
    } catch {
      return c.json({ error: 'Failed to list API keys' }, 500);
    }
  });

  router.post('/api/shared-keys', async (c) => {
    const user = c.get('user');

    const bodyRead = await readBoundedBodyText(c, MAX_CONTROL_PLANE_BODY_BYTES);
    if (!bodyRead.ok) {
      if (bodyRead.reason === 'too_large') {
        return c.json(
          { error: `Request body exceeds ${MAX_CONTROL_PLANE_BODY_BYTES} bytes` },
          413,
        );
      }
      return c.json({ error: 'Failed to read request body' }, 400);
    }
    const rawBody = bodyRead.text;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'Invalid JSON request body' }, 400);
    }

    if (!isPlainObject(parsed)) {
      return c.json({ error: 'Request body must be a JSON object' }, 400);
    }

    if (typeof parsed.label !== 'string') {
      return c.json({ error: 'label must be a string' }, 400);
    }

    if (CONTROL_OR_BIDI_RE.test(parsed.label)) {
      return c.json(
        { error: 'label must not contain control or bidirectional characters' },
        400,
      );
    }

    const trimmedLabel = parsed.label.trim();
    if (
      trimmedLabel.length < MIN_KEY_LABEL_LENGTH ||
      trimmedLabel.length > MAX_KEY_LABEL_LENGTH
    ) {
      return c.json(
        {
          error: `label must be between ${MIN_KEY_LABEL_LENGTH} and ${MAX_KEY_LABEL_LENGTH} characters`,
        },
        400,
      );
    }

    let allowedOrigins: string[] = [];
    if (parsed.allowedOrigins !== undefined) {
      const validatedOrigins = validateRpcAllowedOrigins(parsed.allowedOrigins);
      if (!validatedOrigins.ok) {
        return c.json({ error: validatedOrigins.error }, 400);
      }
      allowedOrigins = validatedOrigins.origins;
    }

    const secret = `${SHARED_API_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
    const keyPrefix = secret.slice(0, SHARED_API_KEY_PREFIX_VISIBLE_LEN);
    const keyHash = hashToken(secret);

    try {
      const created = await deps.sharedKeysRepo.create({
        userId: user.id,
        label: trimmedLabel,
        keyPrefix,
        keyHash,
        rateLimitRpm: DEFAULT_SHARED_KEY_RATE_LIMIT_RPM,
        allowedOrigins,
      });
      c.header('Cache-Control', 'no-store');
      return c.json({ key: toSafeKeySummary(created), secret }, 201);
    } catch {
      return c.json({ error: 'Failed to create API key' }, 500);
    }
  });

  router.patch('/api/shared-keys/:id', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    if (!isUuid(id)) {
      return c.json({ error: 'API key not found' }, 404);
    }

    const bodyRead = await readBoundedBodyText(c, MAX_CONTROL_PLANE_BODY_BYTES);
    if (!bodyRead.ok) {
      if (bodyRead.reason === 'too_large') {
        return c.json(
          { error: `Request body exceeds ${MAX_CONTROL_PLANE_BODY_BYTES} bytes` },
          413,
        );
      }
      return c.json({ error: 'Failed to read request body' }, 400);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyRead.text);
    } catch {
      return c.json({ error: 'Invalid JSON request body' }, 400);
    }

    if (!isPlainObject(parsed)) {
      return c.json({ error: 'Request body must be a JSON object' }, 400);
    }

    if (parsed.allowedOrigins === undefined) {
      return c.json({ error: 'allowedOrigins must be an array of strings' }, 400);
    }

    const validatedOrigins = validateRpcAllowedOrigins(parsed.allowedOrigins);
    if (!validatedOrigins.ok) {
      return c.json({ error: validatedOrigins.error }, 400);
    }

    try {
      const updated = await deps.sharedKeysRepo.updateAllowedOriginsByIdForUser(
        id,
        user.id,
        validatedOrigins.origins,
      );
      if (!updated) {
        return c.json({ error: 'API key not found' }, 404);
      }
      c.header('Cache-Control', 'no-store');
      return c.json({ key: toSafeKeySummary(updated) }, 200);
    } catch {
      return c.json({ error: 'Failed to update API key' }, 500);
    }
  });

  router.delete('/api/shared-keys/:id', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    if (!isUuid(id)) {
      return c.json({ error: 'API key not found' }, 404);
    }

    try {
      const result = await deps.sharedKeysRepo.revokeByIdForUser(id, user.id);
      if (!result) {
        return c.json({ error: 'API key not found' }, 404);
      }
      c.header('Cache-Control', 'no-store');
      return c.json(result, 200);
    } catch {
      return c.json({ error: 'Failed to revoke API key' }, 500);
    }
  });

  return router;
}
