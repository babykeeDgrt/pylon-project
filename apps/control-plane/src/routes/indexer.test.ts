import { describe, expect, it, vi } from 'vitest';
import {
  MAX_RPC_BODY_BYTES,
  SHARED_API_KEY_PREFIX,
  SHARED_API_KEY_PREFIX_VISIBLE_LEN,
  type SharedApiKeyRecord,
} from '@noid-cloud/shared';
import { loadConfig } from '../config.js';
import type { SharedApiKeysStore } from '../db/types.js';
import { hashToken } from '../security/tokens.js';
import {
  PUBLIC_INDEXER_READ_LIMIT_PER_MIN,
  PUBLIC_INDEXER_VERIFY_LIMIT_PER_MIN,
  createIndexerRoute,
  type IndexerRouteDeps,
} from './indexer.js';

const BASE_TIME_MS = Date.parse('2026-12-26T12:00:00.000Z');
const INDEXER_URL = 'http://indexer.internal:8090';
const ALLOWED_ORIGIN = 'https://console.example.com';

function makeKeyRecord(
  overrides: Partial<SharedApiKeyRecord> & { secret?: string } = {},
): { record: SharedApiKeyRecord; secret: string } {
  const secret = overrides.secret ?? `${SHARED_API_KEY_PREFIX}indexertestsecret123456`;
  const { secret: _ignored, ...rest } = overrides;
  const record: SharedApiKeyRecord = {
    id: 'key-1',
    userId: 'user-1',
    label: 'Indexer Key',
    keyPrefix: secret.slice(0, SHARED_API_KEY_PREFIX_VISIBLE_LEN),
    keyHash: hashToken(secret),
    rateLimitRpm: 120,
    allowedOrigins: [],
    lastUsedAt: null,
    revokedAt: null,
    createdAt: '2026-12-26T10:00:00.000Z',
    ...rest,
  };
  return { record, secret };
}

function makeKeysRepo(
  records: SharedApiKeyRecord[],
): Pick<SharedApiKeysStore, 'findActiveByHash' | 'touchLastUsed'> & {
  touchLastUsed: ReturnType<typeof vi.fn<SharedApiKeysStore['touchLastUsed']>>;
} {
  const byHash = new Map(records.map((r) => [r.keyHash, { ...r }]));
  const touchLastUsed = vi.fn<SharedApiKeysStore['touchLastUsed']>(async () => {});
  return {
    async findActiveByHash(keyHash: string): Promise<SharedApiKeyRecord | null> {
      const found = byHash.get(keyHash);
      if (!found || found.revokedAt !== null) {
        return null;
      }
      return { ...found };
    },
    touchLastUsed,
  };
}

function makeApp(overrides: Partial<IndexerRouteDeps> & { keys?: SharedApiKeyRecord[] } = {}) {
  const { keys = [], ...rest } = overrides;
  const sharedKeysRepo = rest.sharedKeysRepo ?? makeKeysRepo(keys);
  const fetchImpl =
    rest.fetchImpl ??
    vi.fn<typeof fetch>(async () => new Response('{"ok":true}', { status: 200 }));
  const app = createIndexerRoute({
    indexerUrl: INDEXER_URL,
    config: { allowedOrigins: [ALLOWED_ORIGIN] },
    sharedKeysRepo,
    fetchImpl,
    now: () => BASE_TIME_MS,
    getClientIp: () => '203.0.113.10',
    ...rest,
  });
  return { app, fetchImpl, sharedKeysRepo };
}

describe('loadConfig INDEXER_URL', () => {
  it('defaults indexerUrl to undefined when unset', () => {
    const cfg = loadConfig({ AUTH_MODE: 'local-test' });
    expect(cfg.indexerUrl).toBeUndefined();
  });

  it('trims and strips trailing slashes from INDEXER_URL', () => {
    const cfg = loadConfig({
      AUTH_MODE: 'local-test',
      INDEXER_URL: '  http://indexer:8090///  ',
    });
    expect(cfg.indexerUrl).toBe('http://indexer:8090');
  });
});

describe('authenticated /v1/indexer/* routes', () => {
  it('rejects missing, malformed, and revoked API keys with 401', async () => {
    const { record: revoked, secret: revokedSecret } = makeKeyRecord({
      id: 'revoked-1',
      revokedAt: '2026-12-26T11:00:00.000Z',
    });
    const { app, fetchImpl } = makeApp({ keys: [revoked] });

    const r1 = await app.request('/v1/indexer/status');
    expect(r1.status).toBe(401);

    const r2 = await app.request('/v1/indexer/status', {
      headers: { Authorization: 'Bearer not_a_pylon_key' },
    });
    expect(r2.status).toBe(401);

    const r3 = await app.request('/v1/indexer/status', {
      headers: { Authorization: `Bearer ${revokedSecret}` },
    });
    expect(r3.status).toBe(401);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('enforces per-key allowedOrigins before calling upstream', async () => {
    const { record, secret } = makeKeyRecord({ allowedOrigins: [ALLOWED_ORIGIN] });
    const { app, fetchImpl } = makeApp({ keys: [record] });

    const denied = await app.request('/v1/indexer/status', {
      headers: {
        Authorization: `Bearer ${secret}`,
        Origin: 'https://evil.example.com',
      },
    });
    expect(denied.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();

    const allowed = await app.request('/v1/indexer/status', {
      headers: {
        Authorization: `Bearer ${secret}`,
        Origin: ALLOWED_ORIGIN,
      },
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe(ALLOWED_ORIGIN);
    expect(allowed.headers.get('Vary')).toContain('Origin');
  });

  it('proxies all 8 authenticated endpoints, strips Auth/Origin, sets redirect manual, and preserves raw u64 JSON', async () => {
    const { record, secret } = makeKeyRecord();
    const rawU64Body = '{"amount":18446744073709551615,"height":"99999"}';
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(rawU64Body, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { app } = makeApp({ keys: [record], fetchImpl });
    const authHeaders = {
      Authorization: `Bearer ${secret}`,
      Origin: 'https://app.example.com',
    };

    const routes: Array<{ path: string; method?: 'GET' | 'POST'; body?: string; expected: string }> = [
      { path: '/v1/indexer/status', expected: `${INDEXER_URL}/status` },
      {
        path: '/v1/indexer/blocks?cursor=10&limit=5&evil=1',
        expected: `${INDEXER_URL}/blocks?cursor=10&limit=5`,
      },
      {
        path: '/v1/indexer/blocks/42',
        expected: `${INDEXER_URL}/blocks/42`,
      },
      {
        path: '/v1/indexer/tx/abc123',
        expected: `${INDEXER_URL}/tx/abc123`,
      },
      {
        path: '/v1/indexer/txs?kind=call&limit=20&cursor=99&ignored=foo',
        expected: `${INDEXER_URL}/txs?kind=call&limit=20&cursor=99`,
      },
      {
        path: '/v1/indexer/contracts/openings/openhash_01',
        expected: `${INDEXER_URL}/contracts/openings/openhash_01`,
      },
      { path: '/v1/indexer/mempool', expected: `${INDEXER_URL}/mempool` },
      {
        path: '/v1/indexer/receipts/verify',
        method: 'POST',
        body: '{"receipt_hex":"deadbeef"}',
        expected: `${INDEXER_URL}/receipts/verify`,
      },
    ];

    for (const r of routes) {
      const res = await app.request(r.path, {
        method: r.method ?? 'GET',
        headers: r.method === 'POST' ? { ...authHeaders, 'Content-Type': 'application/json' } : authHeaders,
        body: r.body,
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(rawU64Body);
      expect(res.headers.get('X-RateLimit-Limit')).toBe(String(record.rateLimitRpm));
    }

    expect(calls).toHaveLength(routes.length);
    for (let i = 0; i < routes.length; i++) {
      expect(calls[i]!.url).toBe(routes[i]!.expected);
      expect(calls[i]!.init.redirect).toBe('manual');
      const sentHeaders = new Headers(calls[i]!.init.headers);
      expect(sentHeaders.get('authorization')).toBeNull();
      expect(sentHeaders.get('origin')).toBeNull();
    }
    expect(calls[7]!.init.body).toBe('{"receipt_hex":"deadbeef"}');
  });

  it('enforces per-key sliding-window rate limits with 429 and Retry-After', async () => {
    const { record, secret } = makeKeyRecord({ rateLimitRpm: 2 });
    const { app } = makeApp({ keys: [record] });
    const headers = { Authorization: `Bearer ${secret}` };

    expect((await app.request('/v1/indexer/status', { headers })).status).toBe(200);
    expect((await app.request('/v1/indexer/status', { headers })).status).toBe(200);
    const limited = await app.request('/v1/indexer/status', { headers });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBeTruthy();
    expect(limited.headers.get('X-RateLimit-Remaining')).toBe('0');
  });

  it('returns clean 503 on unreachable, timeout, and redirect responses', async () => {
    const { record, secret } = makeKeyRecord();
    const headers = { Authorization: `Bearer ${secret}` };

    const unreachable = makeApp({
      keys: [record],
      fetchImpl: vi.fn<typeof fetch>(async () => {
        throw new TypeError('fetch failed');
      }),
    });
    const r1 = await unreachable.app.request('/v1/indexer/status', { headers });
    expect(r1.status).toBe(503);
    expect(await r1.json()).toMatchObject({ reason: 'unreachable' });

    const timeout = makeApp({
      keys: [record],
      fetchImpl: vi.fn<typeof fetch>(async () => {
        const err = new Error('Timed out');
        err.name = 'TimeoutError';
        throw err;
      }),
    });
    const r2 = await timeout.app.request('/v1/indexer/status', { headers });
    expect(r2.status).toBe(503);
    expect(await r2.json()).toMatchObject({ reason: 'timeout' });

    const redirect = makeApp({
      keys: [record],
      fetchImpl: vi.fn<typeof fetch>(
        async () => new Response(null, { status: 302, headers: { Location: 'http://evil' } }),
      ),
    });
    const r3 = await redirect.app.request('/v1/indexer/status', { headers });
    expect(r3.status).toBe(503);
    expect(await r3.json()).toMatchObject({ reason: 'redirect_rejected' });
  });

  it('returns 413 for oversized POST bodies', async () => {
    const { record, secret } = makeKeyRecord();
    const { app, fetchImpl } = makeApp({ keys: [record] });
    const res = await app.request('/v1/indexer/receipts/verify', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'Content-Length': String(MAX_RPC_BODY_BYTES + 1),
      },
      body: 'x',
    });
    expect(res.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('handles OPTIONS preflight on /v1/indexer/*', async () => {
    const { app } = makeApp();
    const res = await app.request('/v1/indexer/status', { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('GET');
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
  });
});

describe('public /api/public/indexer/* routes', () => {
  it('proxies status, proof, and verify without API keys and enforces 30/min and 10/min IP limits', async () => {
    const seenUrls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      seenUrls.push(String(input));
      return new Response('{"height":"42"}', { status: 200 });
    });

    const { app } = makeApp({ fetchImpl });

    // 30 read requests succeed (mix of status and proof)
    for (let i = 0; i < PUBLIC_INDEXER_READ_LIMIT_PER_MIN; i++) {
      const path = i % 2 === 0 ? '/api/public/indexer/status' : '/api/public/indexer/proof/42';
      const res = await app.request(path, { headers: { Origin: ALLOWED_ORIGIN } });
      expect(res.status).toBe(200);
      expect(res.headers.get('X-RateLimit-Limit')).toBe(String(PUBLIC_INDEXER_READ_LIMIT_PER_MIN));
    }
    const readBlocked = await app.request('/api/public/indexer/proof/42');
    expect(readBlocked.status).toBe(429);

    // 10 verify requests succeed (independent IP bucket)
    for (let i = 0; i < PUBLIC_INDEXER_VERIFY_LIMIT_PER_MIN; i++) {
      const res = await app.request('/api/public/indexer/receipts/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"receipt_hex":"00"}',
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('X-RateLimit-Limit')).toBe(String(PUBLIC_INDEXER_VERIFY_LIMIT_PER_MIN));
    }
    const verifyBlocked = await app.request('/api/public/indexer/receipts/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"receipt_hex":"00"}',
    });
    expect(verifyBlocked.status).toBe(429);

    expect(seenUrls).toContain(`${INDEXER_URL}/status`);
    expect(seenUrls).toContain(`${INDEXER_URL}/proof/42`);
    expect(seenUrls).toContain(`${INDEXER_URL}/receipts/verify`);
  });

  it('rejects unsafe path parameters with 400', async () => {
    const { app, fetchImpl } = makeApp();
    const res = await app.request('/api/public/indexer/proof/bad%20query');
    expect(res.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();

    const resBackslash = await app.request('/api/public/indexer/proof/foo%5Cbar');
    expect(resBackslash.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();

    const resTooLong = await app.request(`/api/public/indexer/proof/${'a'.repeat(257)}`);
    expect(resTooLong.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
