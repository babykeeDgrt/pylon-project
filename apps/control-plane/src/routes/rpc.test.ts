import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  BLOCKED_RPC_METHODS_LIST,
  JSON_RPC_ERROR_CODES,
  MAX_RPC_BATCH_SIZE,
  MAX_RPC_BODY_BYTES,
  type NodeRecord,
} from '@noid-cloud/shared';
import { createCorsMiddleware } from '../middleware/cors.js';
import {
  RateLimiter,
  createIpRateLimitMiddleware,
  createRateLimiter,
  extractClientIp,
} from '../middleware/rate-limit.js';
import { generateBearerToken, hashToken } from '../security/tokens.js';
import { createRpcRoute, type RpcRouteDeps } from './rpc.js';

const BASE_TIME_MS = Date.parse('2026-12-25T10:00:00.000Z');
const FUTURE_PAID_UNTIL = '2027-01-25T10:00:00.000Z';
const PAST_PAID_UNTIL = '2026-12-25T09:59:59.000Z';

function makeNode(overrides: Partial<NodeRecord> = {}): { node: NodeRecord; token: string } {
  const token = generateBearerToken();
  const node: NodeRecord = {
    id: 'node-abc-123',
    userId: 'user-1',
    containerId: 'container-1',
    volumeName: 'noid-node-abc-123',
    internalHost: 'parano1d-node-abc-123',
    rpcPort: 9602,
    tokenHash: hashToken(token),
    status: 'active',
    plan: 'dedicated',
    paidUntil: FUTURE_PAID_UNTIL,
    suspendedAt: null,
    encryptedMeta: null,
    createdAt: '2026-12-25T09:00:00.000Z',
    updatedAt: '2026-12-25T09:00:00.000Z',
    ...overrides,
  };
  return { node, token };
}

function makeDeps(
  nodes: NodeRecord[],
  overrides: Partial<RpcRouteDeps> = {},
): RpcRouteDeps {
  const map = new Map(nodes.map((node) => [node.id, node]));
  return {
    config: {
      allowedOrigins: ['https://clause.example.com/'],
      rpcRateLimitPerMin: 120,
      rpcUpstreamTimeoutMs: 5_000,
    },
    repo: {
      findById: async (id: string) => map.get(id) ?? null,
    },
    now: () => BASE_TIME_MS,
    getClientIp: () => '203.0.113.10',
    ...overrides,
  };
}

function makeOkFetch(
  rawResponse = '{"jsonrpc":"2.0","result":{"ok":true},"id":1}',
  status = 200,
) {
  return vi.fn<typeof fetch>(async () => {
    return new Response(rawResponse, {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

function makeChunkedStream(totalBytes: number, chunkSize = 64 * 1024): ReadableStream<Uint8Array> {
  let remaining = totalBytes;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (remaining <= 0) {
        controller.close();
        return;
      }
      const size = Math.min(chunkSize, remaining);
      controller.enqueue(new Uint8Array(size).fill(0x20));
      remaining -= size;
    },
  });
}

describe('RateLimiter & middleware', () => {
  it('enforces limit, reports remaining/Retry-After, and resets after window', () => {
    let current = BASE_TIME_MS;
    const limiter = createRateLimiter({ limit: 2, windowMs: 60_000, now: () => current });

    expect(limiter.check('ip:1.2.3.4')).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.check('ip:1.2.3.4')).toMatchObject({ allowed: true, remaining: 0 });
    current += 15_000;
    expect(limiter.check('ip:1.2.3.4')).toMatchObject({
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 45,
    });
    current += 45_000;
    expect(limiter.check('ip:1.2.3.4')).toMatchObject({ allowed: true, remaining: 1 });
  });

  it('prunes expired buckets lazily and enforces maxBuckets bound', () => {
    let current = BASE_TIME_MS;
    const limiter = new RateLimiter({
      limit: 5,
      windowMs: 1_000,
      now: () => current,
      maxBuckets: 3,
      pruneIntervalMs: 500,
    });

    limiter.check('a');
    limiter.check('b');
    limiter.check('c');
    limiter.check('d');
    expect(limiter.size).toBe(3);

    current += 1_500;
    limiter.check('fresh');
    expect(limiter.size).toBe(1);
  });

  it('extracts X-Forwarded-For leftmost IP only when trustProxy is true', async () => {
    const app = new Hono();
    app.get('/untrusted', (c) => c.text(extractClientIp(c, { trustProxy: false })));
    app.get('/trusted', (c) => c.text(extractClientIp(c, { trustProxy: true })));

    const headers = { 'X-Forwarded-For': '198.51.100.7, 10.0.0.1' };
    expect(await (await app.request('/untrusted', { headers })).text()).toBe('unknown');
    expect(await (await app.request('/trusted', { headers })).text()).toBe('198.51.100.7');
  });

  it('wraps per-IP rate limiting as reusable Hono middleware', async () => {
    let current = BASE_TIME_MS;
    const app = new Hono();
    app.use(
      '/api/nodes/*',
      createIpRateLimitMiddleware({
        limit: 1,
        windowMs: 60_000,
        now: () => current,
        keyPrefix: 'api-nodes',
        getClientIp: () => '192.0.2.5',
      }),
    );
    app.get('/api/nodes/test', (c) => c.json({ ok: true }));

    expect((await app.request('/api/nodes/test')).status).toBe(200);
    current += 10_000;
    const blocked = await app.request('/api/nodes/test');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('50');
  });
});

describe('createCorsMiddleware', () => {
  it('allows allowlist origins and rejects disallowed origins', async () => {
    const app = new Hono();
    app.use(
      '/api/*',
      createCorsMiddleware({
        allowedOrigins: ['https://app.example.com/'],
        allowMethods: ['GET', 'POST', 'OPTIONS'],
      }),
    );
    app.get('/api/ping', (c) => c.json({ ok: true }));

    const ok = await app.request('/api/ping', {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example.com' },
    });
    expect(ok.status).toBe(204);
    expect(ok.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');

    const bad = await app.request('/api/ping', {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(bad.status).toBe(403);
  });
});

describe('createRpcRoute', () => {
  it('handles OPTIONS preflight for allowed and disallowed origins', async () => {
    const { node } = makeNode();
    const app = createRpcRoute(makeDeps([node]));

    const allowed = await app.request(`/rpc/${node.id}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://clause.example.com' },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://clause.example.com');

    const disallowed = await app.request(`/rpc/${node.id}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://attacker.example.com' },
    });
    expect(disallowed.status).toBe(403);
  });

  it('rejects disallowed Origin on POST with 403 before auth or DB lookup', async () => {
    const { node, token } = makeNode();
    const fetchImpl = makeOkFetch();
    const findById = vi.fn(async () => node);
    const app = createRpcRoute(makeDeps([node], { fetchImpl, repo: { findById } }));

    const res = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Origin: 'https://attacker.example.com',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}',
    });
    expect(res.status).toBe(403);
    expect(findById).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns 404 for unknown and deleted nodes', async () => {
    const deleted = makeNode({ id: 'deleted-node', status: 'deleted' });
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps([deleted.node], { fetchImpl }));
    const body = '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}';

    for (const entry of [
      { id: 'does-not-exist', token: deleted.token },
      { id: deleted.node.id, token: deleted.token },
    ]) {
      const res = await app.request(`/rpc/${entry.id}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${entry.token}`, 'Content-Type': 'application/json' },
        body,
      });
      expect(res.status).toBe(404);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('verifies Bearer token BEFORE returning 402 Payment Required for suspended or past-due nodes', async () => {
    const suspended = makeNode({
      id: 'susp-node',
      status: 'suspended',
      suspendedAt: '2026-12-25T09:00:00.000Z',
      paidUntil: PAST_PAID_UNTIL,
    });
    const pastDueActive = makeNode({
      id: 'past-due-node',
      status: 'active',
      paidUntil: PAST_PAID_UNTIL,
    });
    const badToken = generateBearerToken();
    const fetchImpl = makeOkFetch();
    const recordRpcMetric = vi.fn(async () => {});
    const map = new Map([
      [suspended.node.id, suspended.node],
      [pastDueActive.node.id, pastDueActive.node],
    ]);

    const app = createRpcRoute(
      makeDeps([suspended.node, pastDueActive.node], {
        fetchImpl,
        repo: {
          findById: async (id) => map.get(id) ?? null,
          recordRpcMetric,
        },
      }),
    );
    const body = '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}';

    // Wrong token MUST return 401 (never reveal 402 suspended state)
    const unauthRes = await app.request(`/rpc/${suspended.node.id}`, {
      method: 'POST',
      headers: {
        Origin: 'https://clause.example.com',
        Authorization: `Bearer ${badToken}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(unauthRes.status).toBe(401);
    expect(recordRpcMetric).not.toHaveBeenCalled();

    // Valid token on suspended node -> 402 with CORS + rate-limit headers
    const suspRes = await app.request(`/rpc/${suspended.node.id}`, {
      method: 'POST',
      headers: {
        Origin: 'https://clause.example.com',
        Authorization: `Bearer ${suspended.token}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(suspRes.status).toBe(402);
    expect(suspRes.headers.get('Access-Control-Allow-Origin')).toBe('https://clause.example.com');
    expect(suspRes.headers.get('X-RateLimit-Limit')).toBe('120');
    expect(await suspRes.json()).toEqual({ error: 'Node suspended: payment required' });
    expect(recordRpcMetric).toHaveBeenLastCalledWith(suspended.node.id, true);

    // Valid token on active node past paidUntil -> 402
    const pastDueRes = await app.request(`/rpc/${pastDueActive.node.id}`, {
      method: 'POST',
      headers: {
        Origin: 'https://clause.example.com',
        Authorization: `Bearer ${pastDueActive.token}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(pastDueRes.status).toBe(402);
    expect(await pastDueRes.json()).toEqual({ error: 'Node suspended: payment required' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns 503 for provisioning nodes or missing/unsafe internalHost (SSRF hardening)', async () => {
    const provisioning = makeNode({ id: 'prov', status: 'provisioning' });
    const noHost = makeNode({ id: 'no-host', internalHost: null });
    const badHost = makeNode({ id: 'ssrf', internalHost: 'evil.com@127.0.0.1' });

    const all = [provisioning, noHost, badHost];
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps(all.map((entry) => entry.node), { fetchImpl }));
    const body = '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}';

    for (const entry of all) {
      const res = await app.request(`/rpc/${entry.node.id}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${entry.token}`, 'Content-Type': 'application/json' },
        body,
      });
      expect(res.status).toBe(503);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects oversized bodies (413), malformed JSON (400), and oversized batches (400)', async () => {
    const { node, token } = makeNode();
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps([node], { fetchImpl }));
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const streamedReq = new Request(`http://localhost/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body: makeChunkedStream(MAX_RPC_BODY_BYTES + 1),
      duplex: 'half',
    } as RequestInit);
    expect((await app.request(streamedReq)).status).toBe(413);
    expect((await app.request(`/rpc/${node.id}`, { method: 'POST', headers, body: '{bad' })).status).toBe(400);

    const oversized = Array.from({ length: MAX_RPC_BATCH_SIZE + 1 }, (_, i) => ({
      jsonrpc: '2.0',
      method: 'paranoid_getChainInfo',
      params: [],
      id: i,
    }));
    expect(
      (await app.request(`/rpc/${node.id}`, { method: 'POST', headers, body: JSON.stringify(oversized) })).status,
    ).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('blocks all 6 denylisted RPC methods with 403 and forwards verbatim lossless u64 payloads', async () => {
    const { node, token } = makeNode();
    const rawRequest =
      '{"jsonrpc":"2.0","method":"paranoid_walletFundObject","params":["00aa",18446744073709551615],"id":7}';
    const rawResponse =
      '{"jsonrpc":"2.0","result":{"amount_micronoid":18446744073709551615},"id":7}';

    let capturedBody: RequestInit['body'];
    let capturedHeaders: Headers | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      capturedBody = init?.body;
      capturedHeaders = new Headers(init?.headers);
      return new Response(rawResponse, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const app = createRpcRoute(makeDeps([node], { fetchImpl }));

    for (const method of BLOCKED_RPC_METHODS_LIST) {
      const res = await app.request(`/rpc/${node.id}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method, params: [], id: method }),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: { code: number } }).error.code).toBe(
        JSON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
      );
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    const okRes = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Origin: 'https://clause.example.com',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: rawRequest,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe(rawResponse);
    expect(capturedBody).toBe(rawRequest);
    expect(capturedHeaders?.get('Origin')).toBeNull();
    expect(capturedHeaders?.get('Authorization')).toBeNull();
  });

  it('ignores async rejections from recordRpcMetric', async () => {
    const { node, token } = makeNode();
    const recordRpcMetric = vi.fn(async () => {
      throw new Error('metrics db down');
    });
    const app = createRpcRoute(
      makeDeps([node], {
        fetchImpl: makeOkFetch(),
        repo: {
          findById: async (id) => (id === node.id ? node : null),
          recordRpcMetric,
        },
      }),
    );

    const res = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}',
    });
    expect(res.status).toBe(200);
    expect(recordRpcMetric).toHaveBeenCalledWith(node.id, false);
  });

  it('brackets IPv6 internalHost literals safely and handles redirects/timeouts', async () => {
    const { node, token } = makeNode({ internalHost: '::1' });
    let capturedUrl = '';
    const app = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(async (input) => {
          capturedUrl = String(input);
          return new Response('{"jsonrpc":"2.0","result":{},"id":1}', { status: 200 });
        }),
      }),
    );
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const body = '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}';

    expect((await app.request(`/rpc/${node.id}`, { method: 'POST', headers, body })).status).toBe(200);
    expect(capturedUrl).toBe(`http://[::1]:${node.rpcPort}/`);

    const redirectApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(
          async () => new Response(null, { status: 302, headers: { Location: 'http://evil/' } }),
        ),
      }),
    );
    expect((await redirectApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body })).status).toBe(502);

    const timeoutApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new DOMException('timed out', 'TimeoutError');
        }),
      }),
    );
    expect((await timeoutApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body })).status).toBe(504);
  });
});
