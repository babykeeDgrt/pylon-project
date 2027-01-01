import { randomUUID } from 'node:crypto';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { isPlainObject } from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import type { AuthVariables } from '../middleware/auth.js';
import { MAX_CONTROL_PLANE_BODY_BYTES, readBoundedBodyText } from '../middleware/body.js';
import { createCorsMiddleware } from '../middleware/cors.js';
import {
  createRateLimiter,
  createRateLimitMiddleware,
  type RateLimiter,
} from '../middleware/rate-limit.js';
import { isUuid } from '../security/ids.js';
import {
  generateWebhookSecret,
  validateWebhookUrl,
  type WebhookDeliveryRecord,
  type WebhookStore,
  type WebhookSubscriptionSummary,
} from '../webhooks/index.js';

const MINUTE_MS = 60_000;
const MAX_EVENT_TYPES = 32;
const EVENT_TYPE_RE = /^(\*|[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,3})$/;

export interface WebhooksRouteDeps {
  config: Pick<AppConfig, 'allowedOrigins' | 'apiNodesRateLimitPerMin'>;
  webhookStore: WebhookStore;
  userAuth: MiddlewareHandler<{ Variables: AuthVariables }>;
  allowInsecureLocalhost?: boolean;
  now?: () => number;
  rateLimiter?: RateLimiter;
  getClientIp?: (c: Context) => string;
  trustProxy?: boolean;
  trustedProxyHops?: number;
}

function validateEventTypes(raw: unknown): { ok: true; eventTypes: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'eventTypes must be a non-empty array of strings' };
  }
  if (raw.length === 0 || raw.length > MAX_EVENT_TYPES) {
    return { ok: false, error: `eventTypes must contain between 1 and ${MAX_EVENT_TYPES} entries` };
  }
  const unique = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      return { ok: false, error: 'Each eventType must be a string' };
    }
    const trimmed = entry.trim();
    if (!EVENT_TYPE_RE.test(trimmed)) {
      return { ok: false, error: `Invalid eventType: "${trimmed}"` };
    }
    unique.add(trimmed);
  }
  return { ok: true, eventTypes: [...unique] };
}

function toSafeSubscription(sub: WebhookSubscriptionSummary): WebhookSubscriptionSummary {
  return {
    id: sub.id,
    ownerId: sub.ownerId,
    url: sub.url,
    eventTypes: sub.eventTypes,
    active: sub.active,
    consecutiveFailures: sub.consecutiveFailures,
    pausedReason: sub.pausedReason,
    createdAt: sub.createdAt,
    updatedAt: sub.updatedAt,
  };
}

function toSafeDelivery(d: WebhookDeliveryRecord): WebhookDeliveryRecord {
  return {
    id: d.id,
    subscriptionId: d.subscriptionId,
    eventSeq: d.eventSeq,
    eventId: d.eventId,
    eventType: d.eventType,
    payloadJson: d.payloadJson,
    status: d.status,
    attempts: d.attempts,
    nextRetryAt: d.nextRetryAt,
    lastStatusCode: d.lastStatusCode,
    lastError: d.lastError,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

/**
 * Mounts user-authenticated webhook management routes under `/api/webhooks*`.
 * Signing secrets are encrypted at rest and returned in plaintext ONLY once on `POST /api/webhooks`.
 */
export function createWebhooksRoute(
  deps: WebhooksRouteDeps,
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

  const limiter =
    deps.rateLimiter ??
    createRateLimiter({
      limit: deps.config.apiNodesRateLimitPerMin,
      windowMs: MINUTE_MS,
      now,
    });

  const rateLimit = createRateLimitMiddleware({
    limiter,
    keyPrefix: 'api-webhooks',
    getClientIp: deps.getClientIp,
    trustProxy: deps.trustProxy,
    trustedProxyHops: deps.trustedProxyHops,
  });

  router.use('/api/webhooks', corsMiddleware, rateLimit, deps.userAuth);
  router.use('/api/webhooks/*', corsMiddleware, rateLimit, deps.userAuth);

  router.get('/api/webhooks', async (c) => {
    const user = c.get('user');
    try {
      const subscriptions = await deps.webhookStore.listSubscriptionsByOwner(user.id);
      c.header('Cache-Control', 'no-store');
      return c.json({ webhooks: subscriptions.map(toSafeSubscription) }, 200);
    } catch {
      return c.json({ error: 'Failed to list webhooks' }, 500);
    }
  });

  router.post('/api/webhooks', async (c) => {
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

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyRead.text);
    } catch {
      return c.json({ error: 'Invalid JSON request body' }, 400);
    }
    if (!isPlainObject(parsed)) {
      return c.json({ error: 'Request body must be a JSON object' }, 400);
    }

    const urlResult = validateWebhookUrl(parsed.url as string, {
      allowInsecureLocalhost: deps.allowInsecureLocalhost,
    });
    if (!urlResult.ok) {
      return c.json({ error: urlResult.error }, 400);
    }

    const rawEventTypes = parsed.eventTypes ?? parsed.event_types;
    const eventTypesResult = validateEventTypes(rawEventTypes);
    if (!eventTypesResult.ok) {
      return c.json({ error: eventTypesResult.error }, 400);
    }

    const secret = generateWebhookSecret();
    try {
      const created = await deps.webhookStore.createSubscription({
        ownerId: user.id,
        url: urlResult.url,
        secretPlaintext: secret,
        eventTypes: eventTypesResult.eventTypes,
        active: true,
        createdAt: new Date(now()).toISOString(),
      });
      c.header('Cache-Control', 'no-store');
      return c.json({ webhook: toSafeSubscription(created), secret }, 201);
    } catch {
      return c.json({ error: 'Failed to create webhook' }, 500);
    }
  });

  router.patch('/api/webhooks/:id', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    if (!isUuid(id)) {
      return c.json({ error: 'Webhook not found' }, 404);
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

    const patch: {
      url?: string;
      eventTypes?: string[];
      active?: boolean;
      consecutiveFailures?: number;
      pausedReason?: string | null;
      updatedAt: string;
    } = {
      updatedAt: new Date(now()).toISOString(),
    };

    if (parsed.url !== undefined) {
      const urlResult = validateWebhookUrl(parsed.url as string, {
        allowInsecureLocalhost: deps.allowInsecureLocalhost,
      });
      if (!urlResult.ok) {
        return c.json({ error: urlResult.error }, 400);
      }
      patch.url = urlResult.url;
    }

    const rawEventTypes = parsed.eventTypes ?? parsed.event_types;
    if (rawEventTypes !== undefined) {
      const eventTypesResult = validateEventTypes(rawEventTypes);
      if (!eventTypesResult.ok) {
        return c.json({ error: eventTypesResult.error }, 400);
      }
      patch.eventTypes = eventTypesResult.eventTypes;
    }

    if (parsed.active !== undefined) {
      if (typeof parsed.active !== 'boolean') {
        return c.json({ error: 'active must be a boolean' }, 400);
      }
      patch.active = parsed.active;
      if (parsed.active) {
        patch.consecutiveFailures = 0;
        patch.pausedReason = null;
      }
    }

    if (
      patch.url === undefined &&
      patch.eventTypes === undefined &&
      patch.active === undefined
    ) {
      return c.json({ error: 'Provide at least one of url, eventTypes, or active' }, 400);
    }

    try {
      const updated = await deps.webhookStore.updateSubscriptionForOwner(id, user.id, patch);
      if (!updated) {
        return c.json({ error: 'Webhook not found' }, 404);
      }
      c.header('Cache-Control', 'no-store');
      return c.json({ webhook: toSafeSubscription(updated) }, 200);
    } catch {
      return c.json({ error: 'Failed to update webhook' }, 500);
    }
  });

  router.delete('/api/webhooks/:id', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    if (!isUuid(id)) {
      return c.json({ error: 'Webhook not found' }, 404);
    }

    try {
      const deleted = await deps.webhookStore.deleteSubscriptionForOwner(id, user.id);
      if (!deleted) {
        return c.json({ error: 'Webhook not found' }, 404);
      }
      c.header('Cache-Control', 'no-store');
      return c.json({ id, deleted: true }, 200);
    } catch {
      return c.json({ error: 'Failed to delete webhook' }, 500);
    }
  });

  router.get('/api/webhooks/:id/deliveries', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    if (!isUuid(id)) {
      return c.json({ error: 'Webhook not found' }, 404);
    }

    const rawLimit = c.req.query('limit');
    let limit = 50;
    if (rawLimit !== undefined && rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) {
        return c.json({ error: 'limit must be a positive integer' }, 400);
      }
      limit = Math.max(1, Math.min(100, Number(rawLimit)));
    }

    try {
      const deliveries = await deps.webhookStore.listDeliveriesBySubscriptionForOwner(
        id,
        user.id,
        limit,
      );
      if (deliveries === null) {
        return c.json({ error: 'Webhook not found' }, 404);
      }
      c.header('Cache-Control', 'no-store');
      return c.json({ deliveries: deliveries.map(toSafeDelivery) }, 200);
    } catch {
      return c.json({ error: 'Failed to list webhook deliveries' }, 500);
    }
  });

  router.post('/api/webhooks/:id/test', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    if (!isUuid(id)) {
      return c.json({ error: 'Webhook not found' }, 404);
    }

    try {
      const sub = await deps.webhookStore.findSubscriptionByIdForOwner(id, user.id);
      if (!sub) {
        return c.json({ error: 'Webhook not found' }, 404);
      }
      const nowIso = new Date(now()).toISOString();
      const eventId = `test_${randomUUID()}`;
      const payloadJson = JSON.stringify({
        seq: 0,
        event_id: eventId,
        type: 'webhook.test',
        payload: { subscription_id: sub.id, message: 'Pylon webhook test ping' },
        created_at: nowIso,
      });

      const delivery = await deps.webhookStore.enqueueDelivery({
        subscriptionId: sub.id,
        eventSeq: 0,
        eventId,
        eventType: 'webhook.test',
        payloadJson,
        nextRetryAt: nowIso,
        createdAt: nowIso,
      });

      c.header('Cache-Control', 'no-store');
      return c.json({ delivery: delivery ? toSafeDelivery(delivery) : null }, 202);
    } catch {
      return c.json({ error: 'Failed to enqueue test webhook' }, 500);
    }
  });

  return router;
}
