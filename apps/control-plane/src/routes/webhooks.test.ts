import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import type { MiddlewareHandler } from 'hono';
import type { AuthVariables } from '../middleware/auth.js';
import { createCipher, parseMasterKey } from '../security/crypto.js';
import { createSqliteWebhookStore } from '../webhooks/store.js';
import { createWebhooksRoute } from './webhooks.js';

const TEST_KEY = parseMasterKey(
  '30312d6c6f63616c2d746573742d6f6e6c792d6b65792d303030303030303031',
);

function makeFakeUserAuth(): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    const userId = c.req.header('x-test-user');
    if (!userId) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    c.set('user', { id: userId, email: `${userId}@example.com` });
    await next();
  };
}

function setup() {
  const db = openDatabase(':memory:');
  const store = createSqliteWebhookStore(db, createCipher(TEST_KEY));
  const app = createWebhooksRoute({
    config: {
      allowedOrigins: ['https://console.example.com'],
      apiNodesRateLimitPerMin: 120,
    },
    webhookStore: store,
    userAuth: makeFakeUserAuth(),
    allowInsecureLocalhost: false,
    getClientIp: () => '203.0.113.1',
  });
  return { db, store, app };
}

describe('/api/webhooks CRUD routes', () => {
  it('creates, lists without leaking secret, patches, enqueues test ping, and deletes', async () => {
    const { db, store, app } = setup();

    // Unauthenticated rejected
    expect((await app.request('/api/webhooks')).status).toBe(401);

    // Invalid URL rejected (SSRF / http)
    const badUrl = await app.request('/api/webhooks', {
      method: 'POST',
      headers: { 'x-test-user': 'user-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/meta', eventTypes: ['block.mined'] }),
    });
    expect(badUrl.status).toBe(400);

    // Invalid eventTypes rejected
    const badEvents = await app.request('/api/webhooks', {
      method: 'POST',
      headers: { 'x-test-user': 'user-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://hooks.example.com/a', eventTypes: [] }),
    });
    expect(badEvents.status).toBe(400);

    // Create returns plaintext secret ONCE
    const createRes = await app.request('/api/webhooks', {
      method: 'POST',
      headers: { 'x-test-user': 'user-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://hooks.example.com/a',
        eventTypes: ['block.mined', 'tx.confirmed'],
      }),
    });
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('cache-control')).toBe('no-store');
    const createdBody = (await createRes.json()) as {
      webhook: { id: string; url: string; active: boolean; secretEnc?: string };
      secret: string;
    };
    expect(createdBody.secret.startsWith('whsec_')).toBe(true);
    expect(createdBody.webhook.secretEnc).toBeUndefined();

    // GET never leaks secret or secretEnc and isolates per user
    const listRes = await app.request('/api/webhooks', {
      headers: { 'x-test-user': 'user-1' },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { webhooks: Array<Record<string, unknown>> };
    expect(listBody.webhooks).toHaveLength(1);
    expect(listBody.webhooks[0]!.secret).toBeUndefined();
    expect(listBody.webhooks[0]!.secretEnc).toBeUndefined();

    const otherList = await app.request('/api/webhooks', {
      headers: { 'x-test-user': 'user-2' },
    });
    expect(((await otherList.json()) as { webhooks: unknown[] }).webhooks).toHaveLength(0);

    // Simulate auto-pause then re-activate via PATCH
    await store.recordSubscriptionFailure(createdBody.webhook.id, {
      consecutiveFailures: 10,
      active: false,
      pausedReason: 'Auto-paused',
    });

    const patchRes = await app.request(`/api/webhooks/${createdBody.webhook.id}`, {
      method: 'PATCH',
      headers: { 'x-test-user': 'user-1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: true, url: 'https://hooks.example.com/b' }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      webhook: { active: boolean; consecutiveFailures: number; pausedReason: string | null; url: string };
    };
    expect(patched.webhook.active).toBe(true);
    expect(patched.webhook.consecutiveFailures).toBe(0);
    expect(patched.webhook.pausedReason).toBeNull();
    expect(patched.webhook.url).toBe('https://hooks.example.com/b');

    // Other user cannot patch/test/delete
    expect(
      (
        await app.request(`/api/webhooks/${createdBody.webhook.id}`, {
          method: 'DELETE',
          headers: { 'x-test-user': 'user-2' },
        })
      ).status,
    ).toBe(404);

    // Test ping enqueues webhook.test delivery
    const testRes = await app.request(`/api/webhooks/${createdBody.webhook.id}/test`, {
      method: 'POST',
      headers: { 'x-test-user': 'user-1' },
    });
    expect(testRes.status).toBe(202);
    const testBody = (await testRes.json()) as { delivery: { eventType: string; status: string } };
    expect(testBody.delivery.eventType).toBe('webhook.test');
    expect(testBody.delivery.status).toBe('pending');

    // Deliveries endpoint returns the enqueued test delivery
    const delivRes = await app.request(`/api/webhooks/${createdBody.webhook.id}/deliveries`, {
      headers: { 'x-test-user': 'user-1' },
    });
    expect(delivRes.status).toBe(200);
    const delivBody = (await delivRes.json()) as { deliveries: Array<{ eventType: string }> };
    expect(delivBody.deliveries).toHaveLength(1);
    expect(delivBody.deliveries[0]!.eventType).toBe('webhook.test');

    // Delete succeeds for owner
    const delRes = await app.request(`/api/webhooks/${createdBody.webhook.id}`, {
      method: 'DELETE',
      headers: { 'x-test-user': 'user-1' },
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ id: createdBody.webhook.id, deleted: true });

    db.close();
  });
});
