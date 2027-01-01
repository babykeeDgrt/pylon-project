import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../db/database.js';
import { createCipher, parseMasterKey } from '../security/crypto.js';
import {
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_EVENT_TYPE_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  assertWebhookUrlResolvesPublic,
  generateWebhookSecret,
  isPrivateOrBlockedIp,
  signWebhookPayload,
  validateWebhookUrl,
  verifyWebhookSignature,
} from './signing.js';
import { createSqliteWebhookStore } from './store.js';
import {
  WEBHOOK_BACKOFF_MS,
  computeRetryDelayMs,
  createWebhookWorker,
} from './worker.js';

const TEST_KEY = parseMasterKey(
  '30312d6c6f63616c2d746573742d6f6e6c792d6b65792d303030303030303031',
);

describe('webhook SSRF URL validation', () => {
  it('accepts public https URLs and rejects http in prod mode', () => {
    expect(validateWebhookUrl('https://hooks.example.com/pylon')).toEqual({
      ok: true,
      url: 'https://hooks.example.com/pylon',
    });
    expect(validateWebhookUrl('http://hooks.example.com/pylon').ok).toBe(false);
    expect(validateWebhookUrl('http://localhost:3000/hook').ok).toBe(false);
    expect(validateWebhookUrl('http://127.0.0.1:8080/hook').ok).toBe(false);
  });

  it('allows http localhost only when allowInsecureLocalhost is enabled', () => {
    expect(
      validateWebhookUrl('http://localhost:3000/hook', { allowInsecureLocalhost: true }).ok,
    ).toBe(true);
    expect(
      validateWebhookUrl('http://127.0.0.1:3000/hook', { allowInsecureLocalhost: true }).ok,
    ).toBe(true);
    expect(
      validateWebhookUrl('http://[::1]:3000/hook', { allowInsecureLocalhost: true }).ok,
    ).toBe(true);
    expect(
      validateWebhookUrl('http://10.0.0.5:3000/hook', { allowInsecureLocalhost: true }).ok,
    ).toBe(false);
    expect(
      validateWebhookUrl('http://169.254.169.254/latest/meta-data', { allowInsecureLocalhost: true }).ok,
    ).toBe(false);
  });

  it('blocks private, loopback, link-local, metadata, and IPv4-mapped IPv6 addresses', () => {
    const blocked = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.10',
      '224.0.0.1',
      '::1',
      'fc00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.5',
      '::ffff:7f00:1',
    ];
    for (const ip of blocked) {
      expect(isPrivateOrBlockedIp(ip), `expected ${ip} to be blocked`).toBe(true);
    }

    expect(isPrivateOrBlockedIp('93.184.216.34')).toBe(false);
    expect(isPrivateOrBlockedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);

    expect(validateWebhookUrl('https://metadata.google.internal/computeMetadata').ok).toBe(false);
    expect(validateWebhookUrl('https://user:pass@hooks.example.com/hook').ok).toBe(false);
    expect(validateWebhookUrl('https://hooks.example.com/hook#frag').ok).toBe(false);
    expect(validateWebhookUrl('ftp://hooks.example.com/hook').ok).toBe(false);
  });

  it('checks DNS resolution against private IPs', async () => {
    const blocked = await assertWebhookUrlResolvesPublic('https://evil.example.com/hook', {
      lookupFn: async () => [{ address: '10.0.1.20' }],
    });
    expect(blocked.ok).toBe(false);

    const allowed = await assertWebhookUrlResolvesPublic('https://good.example.com/hook', {
      lookupFn: async () => [{ address: '93.184.216.34' }],
    });
    expect(allowed.ok).toBe(true);
  });
});

describe('HMAC-SHA256 webhook signing and verification', () => {
  it('signs and verifies payloads with timestamp tolerance', () => {
    const secret = generateWebhookSecret();
    const payload = JSON.stringify({ seq: 1, event_id: 'evt_1', type: 'block.mined' });
    const nowSec = 1_760_000_000;
    const signed = signWebhookPayload({ secret, payload, timestampSec: nowSec });

    expect(signed.header).toBe(`t=${nowSec},v1=${signed.signature}`);
    expect(
      verifyWebhookSignature({ secret, payload, header: signed.header, nowSec: nowSec + 30 }),
    ).toBe(true);

    // Tampered payload
    expect(
      verifyWebhookSignature({
        secret,
        payload: `${payload} `,
        header: signed.header,
        nowSec,
      }),
    ).toBe(false);

    // Wrong secret
    expect(
      verifyWebhookSignature({
        secret: 'whsec_wrong',
        payload,
        header: signed.header,
        nowSec,
      }),
    ).toBe(false);

    // Outside tolerance window
    expect(
      verifyWebhookSignature({
        secret,
        payload,
        header: signed.header,
        nowSec: nowSec + 301,
      }),
    ).toBe(false);
  });
});

describe('SqliteWebhookStore encryption and CRUD', () => {
  it('encrypts secrets at rest and supports idempotent deliveries and cursor persistence', async () => {
    const db = openDatabase(':memory:');
    const cipher = createCipher(TEST_KEY);
    const store = createSqliteWebhookStore(db, cipher);

    const secret = generateWebhookSecret();
    const created = await store.createSubscription({
      ownerId: 'user-1',
      url: 'https://hooks.example.com/events',
      secretPlaintext: secret,
      eventTypes: ['block.mined'],
    });

    // Verify raw DB row stores AES-GCM envelope, never plaintext
    const rawRow = db
      .prepare('SELECT secret_enc FROM webhook_subscriptions WHERE id = ?')
      .get(created.id) as { secret_enc: string };
    expect(rawRow.secret_enc).not.toBe(secret);
    expect(rawRow.secret_enc.startsWith('v1:')).toBe(true);

    const fetched = await store.findSubscriptionById(created.id);
    expect(fetched).not.toBeNull();
    expect(store.decryptSecret(fetched!)).toBe(secret);

    // Cursor round-trip (monotonic: lower seq must not regress)
    expect(await store.getCursor()).toBe(0);
    await store.setCursor(42);
    expect(await store.getCursor()).toBe(42);
    await store.setCursor(10);
    expect(await store.getCursor()).toBe(42);
    await store.setCursor(43);
    expect(await store.getCursor()).toBe(43);

    // Idempotent enqueueDelivery
    const first = await store.enqueueDelivery({
      subscriptionId: created.id,
      eventSeq: 1,
      eventId: 'evt_1',
      eventType: 'block.mined',
      payloadJson: '{"seq":1}',
    });
    const dup = await store.enqueueDelivery({
      subscriptionId: created.id,
      eventSeq: 1,
      eventId: 'evt_1',
      eventType: 'block.mined',
      payloadJson: '{"seq":1}',
    });
    expect(first).not.toBeNull();
    expect(dup).toBeNull();

    // Owner isolation
    expect(await store.findSubscriptionByIdForOwner(created.id, 'other-user')).toBeNull();
    expect(await store.deleteSubscriptionForOwner(created.id, 'other-user')).toBe(false);
    expect(await store.deleteSubscriptionForOwner(created.id, 'user-1')).toBe(true);
    expect(await store.findSubscriptionById(created.id)).toBeNull();

    db.close();
  });
});

describe('webhook worker fan-out, backoff, dead-letter, and circuit breaker', () => {
  it('computes the expected exponential backoff schedule', () => {
    expect(WEBHOOK_BACKOFF_MS).toEqual([10_000, 60_000, 300_000, 1_800_000, 7_200_000]);
    expect(computeRetryDelayMs(1)).toBe(10_000);
    expect(computeRetryDelayMs(2)).toBe(60_000);
    expect(computeRetryDelayMs(3)).toBe(300_000);
    expect(computeRetryDelayMs(4)).toBe(1_800_000);
    expect(computeRetryDelayMs(5)).toBe(7_200_000);
  });

  it('fans out matching events and dispatches signed HMAC requests', async () => {
    const db = openDatabase(':memory:');
    const store = createSqliteWebhookStore(db, createCipher(TEST_KEY));
    const secret = generateWebhookSecret();
    const sub = await store.createSubscription({
      ownerId: 'user-1',
      url: 'https://hooks.example.com/pylon',
      secretPlaintext: secret,
      eventTypes: ['block.mined'],
    });

    const nowDate = new Date('2027-01-01T12:00:00.000Z');
    const received: Array<{ url: string; headers: Headers; body: string }> = [];

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('http://indexer.internal:8090/events')) {
        return new Response(
          JSON.stringify({
            events: [
              { seq: 1, event_id: 'evt_1', type: 'block.mined', block_height: 10 },
              { seq: 2, event_id: 'evt_2', type: 'tx.mempool', txid: 'abc' },
            ],
            latest_seq: 2,
          }),
          { status: 200 },
        );
      }
      received.push({
        url,
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ''),
      });
      return new Response('ok', { status: 200 });
    });

    const worker = createWebhookWorker({
      indexerUrl: 'http://indexer.internal:8090',
      store,
      fetchImpl,
      lookupFn: async () => [{ address: '93.184.216.34' }],
      now: () => nowDate,
    });

    const res = await worker.runOnce();
    expect(res.polledEvents).toBe(2);
    expect(res.enqueuedDeliveries).toBe(1);
    expect(res.delivered).toBe(1);
    expect(await store.getCursor()).toBe(2);

    expect(received).toHaveLength(1);
    const req = received[0]!;
    expect(req.url).toBe('https://hooks.example.com/pylon');
    expect(req.headers.get(WEBHOOK_EVENT_ID_HEADER)).toBe('evt_1');
    expect(req.headers.get(WEBHOOK_EVENT_TYPE_HEADER)).toBe('block.mined');
    expect(req.headers.get(WEBHOOK_TIMESTAMP_HEADER)).toBe(
      String(Math.floor(nowDate.getTime() / 1000)),
    );
    expect(
      verifyWebhookSignature({
        secret,
        payload: req.body,
        header: req.headers.get(WEBHOOK_SIGNATURE_HEADER) ?? '',
        nowSec: Math.floor(nowDate.getTime() / 1000),
      }),
    ).toBe(true);

    const deliveries = await store.listDeliveriesBySubscriptionForOwner(sub.id, 'user-1');
    expect(deliveries).toHaveLength(1);
    expect(deliveries![0]!.status).toBe('delivered');
    expect(deliveries![0]!.lastStatusCode).toBe(200);

    db.close();
  });

  it('retries with backoff, dead-letters after max attempts, and auto-pauses via circuit breaker', async () => {
    const db = openDatabase(':memory:');
    const store = createSqliteWebhookStore(db, createCipher(TEST_KEY));
    const sub = await store.createSubscription({
      ownerId: 'user-1',
      url: 'https://hooks.example.com/failing',
      secretPlaintext: generateWebhookSecret(),
      eventTypes: ['*'],
    });

    await store.enqueueDelivery({
      subscriptionId: sub.id,
      eventSeq: 1,
      eventId: 'evt_fail',
      eventType: 'block.mined',
      payloadJson: '{"seq":1}',
      nextRetryAt: '2027-01-01T00:00:00.000Z',
      createdAt: '2027-01-01T00:00:00.000Z',
    });

    let currentMs = Date.parse('2027-01-01T00:00:00.000Z');
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/events')) {
        return new Response(JSON.stringify({ events: [], latest_seq: 0 }), { status: 200 });
      }
      return new Response('boom', { status: 500 });
    });

    const worker = createWebhookWorker({
      indexerUrl: 'http://indexer.internal:8090',
      store,
      fetchImpl,
      maxAttempts: 3,
      circuitBreakerThreshold: 2,
      lookupFn: async () => [{ address: '93.184.216.34' }],
      now: () => new Date(currentMs),
    });

    // Attempt 1 -> pending, next retry in 10s
    const r1 = await worker.runOnce();
    expect(r1.retried).toBe(1);
    expect(r1.pausedSubscriptions).toBe(0);
    let [d] = (await store.listDeliveriesBySubscriptionForOwner(sub.id, 'user-1'))!;
    expect(d!.status).toBe('pending');
    expect(d!.attempts).toBe(1);
    expect(Date.parse(d!.nextRetryAt)).toBe(currentMs + 10_000);

    // Attempt 2 -> pending, circuit breaker auto-pauses subscription
    currentMs += 10_000;
    const r2 = await worker.runOnce();
    expect(r2.retried).toBe(1);
    expect(r2.pausedSubscriptions).toBe(1);
    const updatedSub = await store.findSubscriptionById(sub.id);
    expect(updatedSub!.active).toBe(false);
    expect(updatedSub!.consecutiveFailures).toBe(2);
    expect(updatedSub!.pausedReason).toContain('Auto-paused');

    // Attempt 3 on now-paused subscription -> dead-lettered
    currentMs += 60_000;
    const r3 = await worker.runOnce();
    expect(r3.deadLettered).toBe(1);
    [d] = (await store.listDeliveriesBySubscriptionForOwner(sub.id, 'user-1'))!;
    expect(d!.status).toBe('dead');

    db.close();
  });

  it('rejects redirects (3xx) without following them', async () => {
    const db = openDatabase(':memory:');
    const store = createSqliteWebhookStore(db, createCipher(TEST_KEY));
    const sub = await store.createSubscription({
      ownerId: 'user-1',
      url: 'https://hooks.example.com/redir',
      secretPlaintext: generateWebhookSecret(),
      eventTypes: ['*'],
    });

    await store.enqueueDelivery({
      subscriptionId: sub.id,
      eventSeq: 1,
      eventId: 'evt_redir',
      eventType: 'block.mined',
      payloadJson: '{"seq":1}',
      nextRetryAt: '2027-01-01T00:00:00.000Z',
    });

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/events')) {
        return new Response(JSON.stringify({ events: [], latest_seq: 0 }), { status: 200 });
      }
      expect(init?.redirect).toBe('manual');
      return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/' } });
    });

    const worker = createWebhookWorker({
      indexerUrl: 'http://indexer.internal:8090',
      store,
      fetchImpl,
      lookupFn: async () => [{ address: '93.184.216.34' }],
      now: () => new Date('2027-01-01T00:00:00.000Z'),
    });

    const res = await worker.runOnce();
    expect(res.retried).toBe(1);
    const [d] = (await store.listDeliveriesBySubscriptionForOwner(sub.id, 'user-1'))!;
    expect(d!.lastStatusCode).toBe(302);
    expect(d!.lastError).toContain('Redirect');

    db.close();
  });

  it('resumes from the persisted cursor on worker restart without replaying events', async () => {
    const db = openDatabase(':memory:');
    const cipher = createCipher(TEST_KEY);
    const store1 = createSqliteWebhookStore(db, cipher);
    const sub = await store1.createSubscription({
      ownerId: 'user-1',
      url: 'https://hooks.example.com/pylon',
      secretPlaintext: generateWebhookSecret(),
      eventTypes: ['block.mined'],
    });

    const allEvents = [
      { seq: 1, event_id: 'evt_1', type: 'block.mined', block_height: 10 },
      { seq: 2, event_id: 'evt_2', type: 'block.mined', block_height: 11 },
      { seq: 3, event_id: 'evt_3', type: 'block.mined', block_height: 12 },
    ];
    let availableEvents = allEvents.slice(0, 2);
    const requestedSinceSeq: number[] = [];
    const deliveredEventIds: string[] = [];

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/events') {
        const sinceSeq = Number(url.searchParams.get('since_seq') ?? '0');
        requestedSinceSeq.push(sinceSeq);
        const events = availableEvents.filter((e) => e.seq > sinceSeq);
        const latestSeq = availableEvents.length > 0 ? availableEvents[availableEvents.length - 1]!.seq : 0;
        return new Response(JSON.stringify({ events, latest_seq: latestSeq }), { status: 200 });
      }
      const headers = new Headers(init?.headers);
      const id = headers.get(WEBHOOK_EVENT_ID_HEADER);
      if (id) deliveredEventIds.push(id);
      return new Response('ok', { status: 200 });
    });

    const worker1 = createWebhookWorker({
      indexerUrl: 'http://indexer.internal:8090',
      store: store1,
      fetchImpl,
      lookupFn: async () => [{ address: '93.184.216.34' }],
      now: () => new Date('2027-01-01T12:00:00.000Z'),
    });

    const r1 = await worker1.runOnce();
    expect(r1.polledEvents).toBe(2);
    expect(r1.delivered).toBe(2);
    expect(await store1.getCursor()).toBe(2);
    expect(deliveredEventIds).toEqual(['evt_1', 'evt_2']);

    // Simulate process restart: new store + worker instance reading the same persisted DB
    availableEvents = allEvents;
    const store2 = createSqliteWebhookStore(db, cipher);
    const worker2 = createWebhookWorker({
      indexerUrl: 'http://indexer.internal:8090',
      store: store2,
      fetchImpl,
      lookupFn: async () => [{ address: '93.184.216.34' }],
      now: () => new Date('2027-01-01T12:01:00.000Z'),
    });

    const r2 = await worker2.runOnce();
    expect(requestedSinceSeq).toEqual([0, 2]);
    expect(r2.polledEvents).toBe(1);
    expect(r2.enqueuedDeliveries).toBe(1);
    expect(r2.delivered).toBe(1);
    expect(await store2.getCursor()).toBe(3);
    expect(deliveredEventIds).toEqual(['evt_1', 'evt_2', 'evt_3']);

    const deliveries = await store2.listDeliveriesBySubscriptionForOwner(sub.id, 'user-1');
    expect(deliveries).toHaveLength(3);

    db.close();
  });

  it('preserves unsafe u64 integers without precision loss during poll and delivery', async () => {
    const db = openDatabase(':memory:');
    const store = createSqliteWebhookStore(db, createCipher(TEST_KEY));
    const secret = generateWebhookSecret();
    await store.createSubscription({
      ownerId: 'user-1',
      url: 'https://hooks.example.com/pylon',
      secretPlaintext: secret,
      eventTypes: ['tx.confirmed'],
    });

    const nowDate = new Date('2027-01-01T12:00:00.000Z');
    const received: Array<{ headers: Headers; body: string }> = [];

    const rawEventsJson =
      '{"events":[{"seq":1,"event_id":"evt_u64","type":"tx.confirmed","block_height":10,"payload":{"amount":18446744073709551615,"nonce":9007199254740993}}],"latest_seq":1}';

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('http://indexer.internal:8090/events')) {
        return new Response(rawEventsJson, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      received.push({
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ''),
      });
      return new Response('ok', { status: 200 });
    });

    const worker = createWebhookWorker({
      indexerUrl: 'http://indexer.internal:8090',
      store,
      fetchImpl,
      lookupFn: async () => [{ address: '93.184.216.34' }],
      now: () => nowDate,
    });

    const res = await worker.runOnce();
    expect(res.delivered).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0]!.body).toContain('"amount":"18446744073709551615"');
    expect(received[0]!.body).toContain('"nonce":"9007199254740993"');
    expect(received[0]!.body).not.toContain('18446744073709552000');

    expect(
      verifyWebhookSignature({
        secret,
        payload: received[0]!.body,
        header: received[0]!.headers.get(WEBHOOK_SIGNATURE_HEADER) ?? '',
        nowSec: Math.floor(nowDate.getTime() / 1000),
      }),
    ).toBe(true);

    db.close();
  });
});
