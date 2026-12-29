import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  BLOCKED_RPC_METHODS_LIST,
  JSON_RPC_ERROR_CODES,
  MAX_RPC_BATCH_SIZE,
  MAX_RPC_BODY_BYTES,
  PYLON_RPC_ERROR_CODES,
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
    id: '10000000-0000-4000-8000-000000000001',
    userId: 'user-1',
    containerId: 'container-1',
    volumeName: 'noid-node-abc-123',
    internalHost: 'parano1d-node-abc-123',
    rpcPort: 9602,
    tokenHash: hashToken(token),
    status: 'active',
    plan: 'dedicated',
    allowedOrigins: [],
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

const CHAIN_INFO_JSON = JSON.stringify({
  jsonrpc: '2.0',
  result: {
    height: 12345,
    best_hash: 'a'.repeat(64),
    difficulty_target: '0'.repeat(64),
    active_slot_count: 1024,
    log_slots: 10,
    circulating_supply_micronoid: '250000000',
  },
  id: 1,
});

function makeOkFetch(rawResponse = CHAIN_INFO_JSON, status = 200) {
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

  it('extracts rightmost untrusted X-Forwarded-For IP only when trustProxy is true', async () => {
    const app = new Hono();
    app.get('/untrusted', (c) => c.text(extractClientIp(c, { trustProxy: false })));
    app.get('/trusted', (c) => c.text(extractClientIp(c, { trustProxy: true })));
    app.get('/two-hops', (c) =>
      c.text(extractClientIp(c, { trustProxy: true, trustedProxyHops: 2 })),
    );

    const headers = { 'X-Forwarded-For': '203.0.113.99, 198.51.100.7, 10.0.0.1' };
    expect(await (await app.request('/untrusted', { headers })).text()).toBe('unknown');
    expect(await (await app.request('/trusted', { headers })).text()).toBe('10.0.0.1');
    expect(await (await app.request('/two-hops', { headers })).text()).toBe('198.51.100.7');
  });

  it('supports weighted check(key, cost) and avoids evicting penalized buckets before under-limit buckets', () => {
    let current = BASE_TIME_MS;
    const limiter = new RateLimiter({
      limit: 5,
      windowMs: 60_000,
      now: () => current,
      maxBuckets: 2,
    });

    expect(limiter.check('heavy', 5)).toMatchObject({ allowed: true, remaining: 0 });
    expect(limiter.check('light', 1)).toMatchObject({ allowed: true, remaining: 4 });
    // Atomic rejection when cost exceeds remaining budget
    expect(limiter.check('light', 5)).toMatchObject({ allowed: false, remaining: 0 });
    expect(limiter.check('light', 1)).toMatchObject({ allowed: true, remaining: 3 });

    // Adding a 3rd bucket must evict 'light' (under limit), NOT penalized 'heavy'
    expect(limiter.check('new-ip', 1)).toMatchObject({ allowed: true, remaining: 4 });
    expect(limiter.check('heavy', 1)).toMatchObject({ allowed: false, remaining: 0 });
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
  it('always responds 204 wildcard CORS on OPTIONS preflight without credentials or console origin lock', async () => {
    const { node } = makeNode({ allowedOrigins: ['https://dapp.example'] });
    const app = createRpcRoute(makeDeps([node]));

    for (const origin of ['https://clause.example.com', 'https://attacker.example.com', 'https://dapp.example']) {
      const res = await app.request(`/rpc/${node.id}`, {
        method: 'OPTIONS',
        headers: { Origin: origin },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(res.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');
      expect(res.headers.get('Access-Control-Allow-Headers')).toBe('Authorization, Content-Type');
      expect(res.headers.get('Access-Control-Expose-Headers')).toBe(
        'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After',
      );
      expect(res.headers.get('Access-Control-Max-Age')).toBe('600');
      expect(res.headers.get('Access-Control-Allow-Credentials')).toBeNull();
    }
  });

  it('authenticates first (401 with ACAO *) and allows unrestricted nodes from browser & non-browser origins', async () => {
    const { node, token } = makeNode({ allowedOrigins: [] });
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps([node], { fetchImpl }));
    const body = '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}';

    // Missing auth -> 401 with wildcard ACAO so browser dApps can read JSON error cleanly
    const unauth = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: { Origin: 'https://any-dapp.example', 'Content-Type': 'application/json' },
      body,
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(unauth.headers.get('Access-Control-Allow-Credentials')).toBeNull();

    // Arbitrary browser origin succeeds with ACAO *
    const browserRes = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Origin: 'https://any-dapp.example',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(browserRes.status).toBe(200);
    expect(browserRes.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(browserRes.headers.get('Vary')).toBeNull();
    expect(browserRes.headers.get('Access-Control-Allow-Credentials')).toBeNull();

    // Non-browser request (no Origin header) succeeds with ACAO *
    const curlRes = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body,
    });
    expect(curlRes.status).toBe(200);
    expect(curlRes.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('enforces per-node allowedOrigins after auth: exact echo + Vary, 403 -32094 with no ACAO/quota/upstream on mismatch or missing Origin', async () => {
    const { node, token } = makeNode({ allowedOrigins: ['https://dapp.example'] });
    const fetchImpl = makeOkFetch();
    const recordRpcMetric = vi.fn(async () => {});
    const nodeLimiter = createRateLimiter({ limit: 120, windowMs: 60_000, now: () => BASE_TIME_MS });
    const nodeLimitSpy = vi.spyOn(nodeLimiter, 'check');
    const app = createRpcRoute(
      makeDeps([node], {
        fetchImpl,
        nodeLimiter,
        repo: {
          findById: async (id) => (id === node.id ? node : null),
          recordRpcMetric,
        },
      }),
    );
    const body = '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}';

    // Bad token from disallowed origin still gets 401 with ACAO *
    const badAuth = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        Authorization: `Bearer ${generateBearerToken()}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(badAuth.status).toBe(401);
    expect(badAuth.headers.get('Access-Control-Allow-Origin')).toBe('*');

    // Valid token + mismatched Origin -> 403 -32094, no ACAO, no node quota charge, no metric, no upstream
    const mismatch = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(mismatch.status).toBe(403);
    expect(mismatch.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(await mismatch.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: PYLON_RPC_ERROR_CODES.ORIGIN_DENIED, message: 'Origin not allowed for this API key' },
      id: null,
    });

    // Valid token + missing Origin -> 403 -32094, no ACAO, no node quota charge, no upstream
    const missingOrigin = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(missingOrigin.status).toBe(403);
    expect(missingOrigin.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(await missingOrigin.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: PYLON_RPC_ERROR_CODES.ORIGIN_DENIED, message: 'Origin not allowed for this API key' },
      id: null,
    });

    expect(nodeLimitSpy).not.toHaveBeenCalled();
    expect(recordRpcMetric).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    // Valid token + allowed Origin -> 200 with reflected ACAO + Vary: Origin
    const allowed = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Origin: 'https://dapp.example',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://dapp.example');
    expect(allowed.headers.get('Vary')).toBe('Origin');
    expect(allowed.headers.get('Access-Control-Allow-Credentials')).toBeNull();
    expect(nodeLimitSpy).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('returns uniform 401 (no node ID existence oracle) for unknown, deleted, and wrong-token requests', async () => {
    const active = makeNode({ id: '10000000-0000-4000-8000-000000000002', status: 'active' });
    const deleted = makeNode({ id: '10000000-0000-4000-8000-000000000003', status: 'deleted' });
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps([active.node, deleted.node], { fetchImpl }));
    const body = '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}';

    const responses = [];
    for (const entry of [
      { id: '10000000-0000-4000-8000-999999999999', token: deleted.token },
      { id: deleted.node.id, token: deleted.token },
      { id: active.node.id, token: generateBearerToken() },
    ]) {
      const res = await app.request(`/rpc/${entry.id}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${entry.token}`, 'Content-Type': 'application/json' },
        body,
      });
      expect(res.status).toBe(401);
      responses.push(await res.json());
    }
    expect(responses[0]).toEqual(responses[1]);
    expect(responses[1]).toEqual(responses[2]);
    expect(responses[0]).toMatchObject({
      jsonrpc: '2.0',
      error: { code: PYLON_RPC_ERROR_CODES.UNAUTHORIZED },
      id: null,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('verifies Bearer token BEFORE returning 402 Payment Required for suspended or past-due nodes', async () => {
    const suspended = makeNode({
      id: '10000000-0000-4000-8000-000000000004',
      status: 'suspended',
      suspendedAt: '2026-12-25T09:00:00.000Z',
      paidUntil: PAST_PAID_UNTIL,
    });
    const pastDueActive = makeNode({
      id: '10000000-0000-4000-8000-000000000005',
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
    expect(suspRes.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(suspRes.headers.get('X-RateLimit-Limit')).toBe('120');
    expect(await suspRes.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: PYLON_RPC_ERROR_CODES.PAYMENT_REQUIRED, message: 'Node suspended: payment required' },
      id: null,
    });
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
    expect(await pastDueRes.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: PYLON_RPC_ERROR_CODES.PAYMENT_REQUIRED, message: 'Node suspended: payment required' },
      id: null,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns 503 for provisioning nodes or missing/unsafe internalHost (SSRF hardening)', async () => {
    const provisioning = makeNode({ id: '10000000-0000-4000-8000-000000000006', status: 'provisioning' });
    const noHost = makeNode({ id: '10000000-0000-4000-8000-000000000007', internalHost: null });
    const badHost = makeNode({ id: '10000000-0000-4000-8000-000000000008', internalHost: 'evil.com@127.0.0.1' });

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
      expect(((await res.json()) as { error: { code: number } }).error.code).toBe(
        PYLON_RPC_ERROR_CODES.NODE_UNAVAILABLE,
      );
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
      '{"jsonrpc":"2.0","method":"paranoid_walletFundObject","params":["00aa",18446744073709551615,1000,null],"id":7}';
    const rawResponse = `{"jsonrpc":"2.0","result":{"txid":"${'d'.repeat(64)}","amount_micronoid":18446744073709551615,"fee_micronoid":1000,"input_count":2,"output_count":2},"id":7}`;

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
      expect(await res.json()).toEqual({
        jsonrpc: '2.0',
        id: method,
        error: {
          code: PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
          message: 'RPC method is blocked',
          data: { method },
        },
      });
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
          return new Response(CHAIN_INFO_JSON, { status: 200 });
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
    const redirectRes = await redirectApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body });
    expect(redirectRes.status).toBe(502);
    expect(((await redirectRes.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
    );

    const timeoutApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new DOMException('timed out', 'TimeoutError');
        }),
      }),
    );
    const timeoutRes = await timeoutApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body });
    expect(timeoutRes.status).toBe(504);
    expect(((await timeoutRes.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT,
    );
  });

  it('rejects duplicate JSON object keys with 400 (-32600) and casing/whitespace blocked methods with 403', async () => {
    const { node, token } = makeNode();
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps([node], { fetchImpl }));
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const dupRes = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body: '{"jsonrpc":"2.0","method":"stop","method":"paranoid_getChainInfo","params":[],"id":1}',
    });
    expect(dupRes.status).toBe(400);
    expect(await dupRes.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST, data: { key: 'method' } },
      id: null,
    });

    for (const badMethod of [' STOP ', 'PARANOID_STOP', 'paranoid_stop\n', 'SubmitBlock']) {
      const blockedRes = await app.request(`/rpc/${node.id}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', method: badMethod, params: [], id: 2 }),
      });
      expect(blockedRes.status, `expected 403 for ${JSON.stringify(badMethod)}`).toBe(403);
      expect(((await blockedRes.json()) as { error: { code: number } }).error.code).toBe(
        PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
      );
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('enforces batch-weighted rate limiting on POST /rpc/:nodeId matching 120 calls/min', async () => {
    const { node, token } = makeNode();
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps([node], { fetchImpl }));
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const batch20 = JSON.stringify(
      Array.from({ length: 20 }, (_, i) => ({
        jsonrpc: '2.0',
        method: 'paranoid_getChainInfo',
        params: [],
        id: i + 1,
      })),
    );

    const remaining: Array<string | null> = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await app.request(`/rpc/${node.id}`, { method: 'POST', headers, body: batch20 });
      expect(res.status).toBe(200);
      remaining.push(res.headers.get('X-RateLimit-Remaining'));
    }
    expect(remaining).toEqual(['100', '80', '60', '40', '20', '0']);

    const limited = await app.request(`/rpc/${node.id}`, { method: 'POST', headers, body: batch20 });
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.RATE_LIMITED,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('returns uniform 401 without calling repo.findById for non-UUID or encoded traversal :nodeId', async () => {
    const { node, token } = makeNode();
    const findById = vi.fn(async () => node);
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps([node], { fetchImpl, repo: { findById } }));
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const body = '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}';

    for (const badId of ['%2e%2e%2faccount', '..%2faccount', 'not-a-uuid']) {
      const res = await app.request(`/rpc/${badId}`, { method: 'POST', headers, body });
      expect(res.status, `expected 401 for ${badId}`).toBe(401);
      expect(await res.json()).toMatchObject({
        jsonrpc: '2.0',
        error: { code: PYLON_RPC_ERROR_CODES.UNAUTHORIZED },
        id: null,
      });
    }
    expect(findById).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('covers upstream 5xx, transport errors, malformed bodies, size caps, empty/mixed batches, invalid UTF-8, and 204/205/304', async () => {
    const { node, token } = makeNode();
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const body = '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}';

    // Request Content-Length caps (normal > max and 400-digit overflow).
    const noCallFetch = makeOkFetch();
    const capApp = createRpcRoute(makeDeps([node], { fetchImpl: noCallFetch }));
    for (const contentLength of [String(MAX_RPC_BODY_BYTES + 1), '9'.repeat(400)]) {
      const res = await capApp.request(`/rpc/${node.id}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Length': contentLength },
        body: '{}',
      });
      expect(res.status).toBe(413);
      expect(((await res.json()) as { error: { code: number } }).error.code).toBe(
        PYLON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE,
      );
    }

    // Invalid UTF-8, empty batch, and mixed batch containing a blocked method.
    const invalidUtf8 = await capApp.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body: new Uint8Array([0xff, 0xfe]),
    });
    expect(invalidUtf8.status).toBe(400);
    expect(((await invalidUtf8.json()) as { error: { code: number } }).error.code).toBe(
      JSON_RPC_ERROR_CODES.PARSE_ERROR,
    );

    const emptyBatch = await capApp.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body: '[]',
    });
    expect(emptyBatch.status).toBe(400);
    expect(((await emptyBatch.json()) as { error: { code: number } }).error.code).toBe(
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
    );

    const mixedBatch = await capApp.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'paranoid_getChainInfo', params: [] },
        { jsonrpc: '2.0', id: 2, method: 'paranoid_stop', params: [] },
      ]),
    });
    expect(mixedBatch.status).toBe(403);
    expect(await mixedBatch.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
        data: { method: 'paranoid_stop' },
      },
    });
    expect(noCallFetch).not.toHaveBeenCalled();

    // Upstream HTTP 500/502/503 are surfaced verbatim with status preserved.
    for (const status of [500, 502, 503]) {
      const app5xx = createRpcRoute(
        makeDeps([node], {
          fetchImpl: vi.fn<typeof fetch>(async () => new Response(`upstream-${status}`, { status })),
        }),
      );
      const res = await app5xx.request(`/rpc/${node.id}`, { method: 'POST', headers, body });
      expect(res.status).toBe(status);
      expect(await res.text()).toBe(`upstream-${status}`);
    }

    // Upstream transport TypeError -> 502 -32098.
    const transportApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new TypeError('fetch failed');
        }),
      }),
    );
    const transportRes = await transportApp.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body,
    });
    expect(transportRes.status).toBe(502);
    expect(((await transportRes.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
    );

    // Upstream malformed non-JSON body is forwarded verbatim without re-serialization.
    const malformedApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response('{not-valid-json', {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        ),
      }),
    );
    const malformedRes = await malformedApp.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body,
    });
    expect(malformedRes.status).toBe(200);
    expect(await malformedRes.text()).toBe('{not-valid-json');

    // Upstream oversized response (Content-Length header and streamed body) -> 502 -32098.
    const oversizedHeaderApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response('{}', {
              status: 200,
              headers: { 'Content-Length': '9'.repeat(400) },
            }),
        ),
      }),
    );
    const oversizedHeaderRes = await oversizedHeaderApp.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body,
    });
    expect(oversizedHeaderRes.status).toBe(502);
    expect(((await oversizedHeaderRes.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
    );

    const oversizedStreamApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(makeChunkedStream(MAX_RPC_BODY_BYTES + 1), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
        ),
      }),
    );
    const oversizedStreamRes = await oversizedStreamApp.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body,
    });
    expect(oversizedStreamRes.status).toBe(502);
    expect(((await oversizedStreamRes.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
    );

    // Upstream 204/205 pass through null body; 304 is rejected in the 3xx guard with 502.
    for (const status of [204, 205]) {
      const appNullBody = createRpcRoute(
        makeDeps([node], {
          fetchImpl: vi.fn<typeof fetch>(async () => new Response(null, { status })),
        }),
      );
      const res = await appNullBody.request(`/rpc/${node.id}`, { method: 'POST', headers, body });
      expect(res.status).toBe(status);
      expect(await res.text()).toBe('');
    }
    const app304 = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(async () => new Response(null, { status: 304 })),
      }),
    );
    const res304 = await app304.request(`/rpc/${node.id}`, { method: 'POST', headers, body });
    expect(res304.status).toBe(502);
  });

  it('passes upstream noid_rpc error codes (-32001/-32002/-32003/-32011/-32041) through verbatim', async () => {
    const { node, token } = makeNode();
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const body = '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}';

    const upstreamErrors = [
      { code: -32001, message: 'mining credential is restricted to getBlockTemplate and submitBlock' },
      { code: -32002, message: 'operator credential is restricted to the accounting and payout allowlist' },
      { code: -32003, message: 'RPC request is missing an authenticated access scope' },
      { code: -32011, message: 'InputLimitExceeded', data: { max_inputs: 16 } },
      {
        code: -32041,
        message: 'native planning State changed; prepare the operation again',
        data: { height: 12345, block_hash: 'b'.repeat(64) },
      },
    ];

    for (const err of upstreamErrors) {
      const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, error: err });
      const app = createRpcRoute(
        makeDeps([node], {
          fetchImpl: vi.fn<typeof fetch>(
            async () =>
              new Response(raw, {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
          ),
        }),
      );
      const res = await app.request(`/rpc/${node.id}`, { method: 'POST', headers, body });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(raw);
    }
  });
});
