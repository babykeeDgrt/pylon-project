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
const FUTURE_EXPIRES_AT = '2026-12-26T10:00:00.000Z';
const PAST_EXPIRES_AT = '2026-12-25T09:59:59.000Z';

function makeNode(overrides: Partial<NodeRecord> = {}): { node: NodeRecord; token: string } {
  const token = generateBearerToken();
  const node: NodeRecord = {
    id: 'node-abc-123',
    containerId: 'container-1',
    volumeName: 'noid-node-abc-123',
    internalHost: 'parano1d-node-abc-123',
    rpcPort: 9602,
    tokenHash: hashToken(token),
    status: 'running',
    createdAt: '2026-12-25T09:00:00.000Z',
    expiresAt: FUTURE_EXPIRES_AT,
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
      findById: (id: string) => map.get(id) ?? null,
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

    const r1 = limiter.check('ip:1.2.3.4');
    expect(r1.allowed).toBe(true);
    expect(r1.limit).toBe(2);
    expect(r1.remaining).toBe(1);

    const r2 = limiter.check('ip:1.2.3.4');
    expect(r2.allowed).toBe(true);
    expect(r2.remaining).toBe(0);

    current += 15_000;
    const r3 = limiter.check('ip:1.2.3.4');
    expect(r3.allowed).toBe(false);
    expect(r3.remaining).toBe(0);
    expect(r3.retryAfterSeconds).toBe(45);

    current += 45_000;
    const r4 = limiter.check('ip:1.2.3.4');
    expect(r4.allowed).toBe(true);
    expect(r4.remaining).toBe(1);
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
    expect(limiter.size).toBe(3);

    // Trigger oldest-key eviction while still in window.
    limiter.check('d');
    expect(limiter.size).toBe(3);

    // Advance past expiry and verify lazy prune clears stale buckets.
    current += 1_500;
    limiter.check('fresh');
    expect(limiter.size).toBe(1);
  });

  it('extracts X-Forwarded-For leftmost IP only when trustProxy is true', async () => {
    const app = new Hono();
    app.get('/untrusted', (c) => c.text(extractClientIp(c, { trustProxy: false })));
    app.get('/trusted', (c) => c.text(extractClientIp(c, { trustProxy: true })));

    const headers = { 'X-Forwarded-For': '198.51.100.7, 10.0.0.1' };
    const untrusted = await app.request('/untrusted', { headers });
    expect(await untrusted.text()).toBe('unknown');

    const trusted = await app.request('/trusted', { headers });
    expect(await trusted.text()).toBe('198.51.100.7');
  });

  it('wraps per-IP rate limiting as reusable Hono middleware with headers', async () => {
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

    const expectedReset = String(Math.ceil((BASE_TIME_MS + 60_000) / 1000));
    const ok = await app.request('/api/nodes/test');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('X-RateLimit-Limit')).toBe('1');
    expect(ok.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(ok.headers.get('X-RateLimit-Reset')).toBe(expectedReset);
    expect(Number(ok.headers.get('X-RateLimit-Reset'))).toBeGreaterThan(
      Math.floor(BASE_TIME_MS / 1000),
    );

    current += 10_000;
    const blocked = await app.request('/api/nodes/test');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('X-RateLimit-Limit')).toBe('1');
    expect(blocked.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(blocked.headers.get('X-RateLimit-Reset')).toBe(expectedReset);
    expect(blocked.headers.get('Retry-After')).toBe('50');
  });
});

describe('createCorsMiddleware', () => {
  it('allows normalized allowlist origins with Vary: Origin and rejects disallowed origins', async () => {
    const app = new Hono();
    app.use(
      '/api/*',
      createCorsMiddleware({
        allowedOrigins: ['https://app.example.com/'],
        allowMethods: ['GET', 'POST', 'OPTIONS'],
      }),
    );
    app.get('/api/ping', (c) => c.json({ ok: true }));

    const preflightOk = await app.request('/api/ping', {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.example.com' },
    });
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example.com');
    expect(preflightOk.headers.get('Vary')).toBe('Origin');
    expect(preflightOk.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
    expect(preflightOk.headers.get('Access-Control-Allow-Headers')).toContain('Content-Type');
    const exposed = preflightOk.headers.get('Access-Control-Expose-Headers') ?? '';
    expect(exposed).toContain('X-RateLimit-Limit');
    expect(exposed).toContain('X-RateLimit-Remaining');
    expect(exposed).toContain('X-RateLimit-Reset');
    expect(exposed).toContain('Retry-After');
    expect(exposed).toContain('X-Noid-Backup-Empty');
    expect(exposed).toContain('X-Noid-Backup-Includes-Wallet');

    const preflightBad = await app.request('/api/ping', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(preflightBad.status).toBe(403);
    expect(preflightBad.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const noOrigin = await app.request('/api/ping');
    expect(noOrigin.status).toBe(200);
    expect(noOrigin.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const badGet = await app.request('/api/ping', {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(badGet.status).toBe(403);
  });
});

describe('createRpcRoute', () => {
  it('handles OPTIONS preflight for allowed, no-origin, disallowed, and wildcard origins', async () => {
    const { node } = makeNode();
    const app = createRpcRoute(makeDeps([node]));

    const allowed = await app.request(`/rpc/${node.id}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://clause.example.com' },
    });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://clause.example.com');
    expect(allowed.headers.get('Vary')).toBe('Origin');
    expect(allowed.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');
    expect(allowed.headers.get('Access-Control-Allow-Headers')).toBe('Authorization, Content-Type');
    expect(allowed.headers.get('Access-Control-Expose-Headers')).toContain('X-RateLimit-Reset');

    const noOrigin = await app.request(`/rpc/${node.id}`, { method: 'OPTIONS' });
    expect(noOrigin.status).toBe(204);

    const disallowed = await app.request(`/rpc/${node.id}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://attacker.example.com' },
    });
    expect(disallowed.status).toBe(403);
    expect(disallowed.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const wildcardApp = createRpcRoute(
      makeDeps([node], {
        config: {
          allowedOrigins: ['*'],
          rpcRateLimitPerMin: 120,
          rpcUpstreamTimeoutMs: 5_000,
        },
      }),
    );
    const wildcard = await wildcardApp.request(`/rpc/${node.id}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://anywhere.example.com' },
    });
    expect(wildcard.status).toBe(204);
    expect(wildcard.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(wildcard.headers.get('Vary')).toBeNull();
  });

  it('rejects disallowed Origin on POST with 403 before auth or upstream fetch', async () => {
    const { node, token } = makeNode();
    const fetchImpl = makeOkFetch();
    const findById = vi.fn(() => node);
    const app = createRpcRoute(makeDeps([node], { fetchImpl, repo: { findById } }));

    const res = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Origin: 'https://attacker.example.com',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: '{"jsonrpc":"2.0","method":"paranoid_getContractProtocol","params":[],"id":1}',
    });

    expect(res.status).toBe(403);
    expect(findById).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects missing, malformed, and wrong Bearer tokens with 401 without echoing secrets', async () => {
    const { node, token } = makeNode();
    const wrongToken = generateBearerToken();
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps([node], { fetchImpl }));
    const body = '{"jsonrpc":"2.0","method":"paranoid_getContractProtocol","params":[],"id":1}';

    for (const authHeader of [undefined, 'Basic abc', 'Bearer   ', 'Bearer a b', `Bearer ${wrongToken}`]) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authHeader !== undefined) {
        headers.Authorization = authHeader;
      }
      const res = await app.request(`/rpc/${node.id}`, { method: 'POST', headers, body });
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(text).not.toContain(token);
      expect(text).not.toContain(wrongToken);
      expect(text).not.toContain(node.tokenHash);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns 404 for unknown, destroyed, and expired nodes', async () => {
    const destroyed = makeNode({ id: 'destroyed-node', status: 'destroyed' });
    const expired = makeNode({ id: 'expired-node', expiresAt: PAST_EXPIRES_AT });
    const badExpiry = makeNode({ id: 'bad-expiry', expiresAt: 'not-a-date' });
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(
      makeDeps([destroyed.node, expired.node, badExpiry.node], { fetchImpl }),
    );
    const body = '{"jsonrpc":"2.0","method":"paranoid_getContractProtocol","params":[],"id":1}';

    const cases = [
      { id: 'does-not-exist', token: destroyed.token },
      { id: destroyed.node.id, token: destroyed.token },
      { id: expired.node.id, token: expired.token },
      { id: badExpiry.node.id, token: badExpiry.token },
    ];

    for (const entry of cases) {
      const res = await app.request(`/rpc/${entry.id}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${entry.token}`,
          'Content-Type': 'application/json',
        },
        body,
      });
      expect(res.status).toBe(404);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('returns 503 for non-running nodes or missing/unsafe internalHost (SSRF hardening)', async () => {
    const provisioning = makeNode({ id: 'prov', status: 'provisioning' });
    const errorNode = makeNode({ id: 'err', status: 'error' });
    const noHost = makeNode({ id: 'no-host', internalHost: null });
    const badHosts = [
      'evil.com@127.0.0.1',
      'parano1d/admin',
      'parano1d?redirect=1',
      'parano1d#frag',
      'bad host',
    ].map((host, idx) => makeNode({ id: `ssrf-${idx}`, internalHost: host }));

    const all = [provisioning, errorNode, noHost, ...badHosts];
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps(all.map((entry) => entry.node), { fetchImpl }));
    const body = '{"jsonrpc":"2.0","method":"paranoid_getContractProtocol","params":[],"id":1}';

    for (const entry of all) {
      const res = await app.request(`/rpc/${entry.node.id}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${entry.token}`,
          'Content-Type': 'application/json',
        },
        body,
      });
      expect(res.status).toBe(503);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects oversized request bodies with 413 via Content-Length and via streamed body', async () => {
    const { node, token } = makeNode();
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps([node], { fetchImpl }));

    const clRes = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': String(MAX_RPC_BODY_BYTES + 1),
      },
      body: '{}',
    });
    expect(clRes.status).toBe(413);

    const streamedReq = new Request(`http://localhost/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: makeChunkedStream(MAX_RPC_BODY_BYTES + 1),
      duplex: 'half',
    } as RequestInit);
    const streamRes = await app.request(streamedReq);
    expect(streamRes.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects invalid JSON, non-object payloads, empty batches, oversized batches, and malformed batch elements with 400', async () => {
    const { node, token } = makeNode();
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps([node], { fetchImpl }));
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const nonBatchPayloads = [
      '{not-json',
      'null',
      '"hello"',
      '42',
      '{"method":"paranoid_getContractProtocol","params":[],"id":1}',
    ];

    for (const payload of nonBatchPayloads) {
      const res = await app.request(`/rpc/${node.id}`, {
        method: 'POST',
        headers,
        body: payload,
      });
      expect(res.status).toBe(400);
    }

    const emptyBatch = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body: '[]',
    });
    expect(emptyBatch.status).toBe(400);
    expect(((await emptyBatch.json()) as { error: { data?: { code?: string } } }).error.data?.code).toBe(
      'empty_batch',
    );

    const oversized = Array.from({ length: MAX_RPC_BATCH_SIZE + 1 }, (_, i) => ({
      jsonrpc: '2.0',
      method: 'paranoid_getChainInfo',
      params: [],
      id: i,
    }));
    const oversizedBatch = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(oversized),
    });
    expect(oversizedBatch.status).toBe(400);
    expect(
      ((await oversizedBatch.json()) as { error: { data?: { code?: string } } }).error.data?.code,
    ).toBe('batch_too_large');

    const malformedElement = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body: JSON.stringify([
        { jsonrpc: '2.0', method: 'paranoid_getChainInfo', params: [], id: 1 },
        { jsonrpc: '1.0', method: 'paranoid_getBalance', params: [], id: 2 },
      ]),
    });
    expect(malformedElement.status).toBe(400);
    expect(
      ((await malformedElement.json()) as { error: { data?: { code?: string } } }).error.data?.code,
    ).toBe('invalid_request');

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('blocks all 6 denylisted RPC methods with 403 and allows parano1d v2.1.0 wallet/chain/contract methods', async () => {
    const { node, token } = makeNode();
    const fetchImpl = makeOkFetch();
    const app = createRpcRoute(makeDeps([node], { fetchImpl }));
    const blockedMethods = [
      'stop',
      'paranoid_stop',
      'getBlockTemplate',
      'submitBlock',
      'paranoid_getBlockTemplate',
      'paranoid_submitBlock',
    ];
    expect(new Set(BLOCKED_RPC_METHODS_LIST)).toEqual(new Set(blockedMethods));

    for (const method of blockedMethods) {
      const res = await app.request(`/rpc/${node.id}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', method, params: [], id: `blk-${method}` }),
      });
      expect(res.status).toBe(403);
      const json = (await res.json()) as {
        id: string;
        error: { code: number; message: string };
      };
      expect(json.error.code).toBe(JSON_RPC_ERROR_CODES.FORBIDDEN_METHOD);
      expect(json.error.message).toBe('RPC method is blocked');
      expect(json.id).toBe(`blk-${method}`);
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    const allowedMethods = [
      'paranoid_getChainInfo',
      'paranoid_getBalance',
      'paranoid_walletStatus',
      'paranoid_walletGetBalance',
      'paranoid_prepareNativeIntent',
      'paranoid_submitTxIntent',
      'paranoid_getContractProtocol',
    ];

    for (const method of allowedMethods) {
      const res = await app.request(`/rpc/${node.id}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', method, params: [], id: method }),
      });
      expect(res.status).toBe(200);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(allowedMethods.length);
  });

  it('forwards valid JSON-RPC batch arrays verbatim (lossless u64) and rejects mixed batches containing blocked methods', async () => {
    const { node, token } = makeNode();
    const rawBatchRequest =
      '[\n  {"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1},\n  {"jsonrpc":"2.0","method":"paranoid_prepareNativeIntent","params":["o1dest",18446744073709551615],"id":2}\n]';
    const rawBatchResponse =
      '[{"jsonrpc":"2.0","result":{"height":42},"id":1},{"jsonrpc":"2.0","result":{"amount_micronoid":18446744073709551615},"id":2}]';

    let capturedBody: RequestInit['body'];
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      capturedBody = init?.body;
      return new Response(rawBatchResponse, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const app = createRpcRoute(makeDeps([node], { fetchImpl }));
    const headers = {
      Origin: 'https://clause.example.com',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const okRes = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers,
      body: rawBatchRequest,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe(rawBatchResponse);
    expect(capturedBody).toBe(rawBatchRequest);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    for (const blockedMethod of ['paranoid_stop', 'paranoid_getBlockTemplate', 'submitBlock']) {
      const mixedRes = await app.request(`/rpc/${node.id}`, {
        method: 'POST',
        headers,
        body: JSON.stringify([
          { jsonrpc: '2.0', method: 'paranoid_getChainInfo', params: [], id: 1 },
          { jsonrpc: '2.0', method: blockedMethod, params: [], id: 2 },
        ]),
      });
      expect(mixedRes.status).toBe(403);
      const json = (await mixedRes.json()) as {
        id: null;
        error: { code: number; message: string; data?: { method?: string } };
      };
      expect(json.id).toBeNull();
      expect(json.error.code).toBe(JSON_RPC_ERROR_CODES.FORBIDDEN_METHOD);
      expect(json.error.message).toBe('Batch contains a blocked RPC method');
      expect(json.error.data?.method).toBe(blockedMethod);
    }

    // Upstream was never hit for any of the mixed batches.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('records per-node RPC metrics for authenticated valid-node requests and ignores metric errors', async () => {
    const { node, token } = makeNode();
    const wrongToken = generateBearerToken();
    const recordRpcMetric = vi.fn<(nodeId: string, isError: boolean) => void>();
    const map = new Map([[node.id, node]]);

    const makeApp = (fetchImpl: typeof fetch, extra: Partial<RpcRouteDeps> = {}) =>
      createRpcRoute(
        makeDeps([node], {
          fetchImpl,
          repo: {
            findById: (id: string) => map.get(id) ?? null,
            recordRpcMetric,
          },
          ...extra,
        }),
      );

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    const validBody = '{"jsonrpc":"2.0","method":"paranoid_getChainInfo","params":[],"id":1}';

    // Unauthenticated / disallowed origin / unknown node must NOT record metrics.
    const appOk = makeApp(makeOkFetch());
    expect(
      (
        await appOk.request(`/rpc/${node.id}`, {
          method: 'POST',
          headers: { ...authHeaders, Origin: 'https://evil.example.com' },
          body: validBody,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await appOk.request(`/rpc/${node.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: validBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await appOk.request(`/rpc/${node.id}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${wrongToken}`, 'Content-Type': 'application/json' },
          body: validBody,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await appOk.request('/rpc/missing-node', {
          method: 'POST',
          headers: authHeaders,
          body: validBody,
        })
      ).status,
    ).toBe(404);
    expect(recordRpcMetric).not.toHaveBeenCalled();

    // 200 single -> (node.id, false)
    expect((await appOk.request(`/rpc/${node.id}`, { method: 'POST', headers: authHeaders, body: validBody })).status).toBe(200);
    expect(recordRpcMetric).toHaveBeenLastCalledWith(node.id, false);

    // 200 batch -> single metric entry (node.id, false)
    const callsBeforeBatch = recordRpcMetric.mock.calls.length;
    expect(
      (
        await appOk.request(`/rpc/${node.id}`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify([
            { jsonrpc: '2.0', method: 'paranoid_getChainInfo', params: [], id: 1 },
            { jsonrpc: '2.0', method: 'paranoid_walletStatus', params: [], id: 2 },
          ]),
        })
      ).status,
    ).toBe(200);
    expect(recordRpcMetric).toHaveBeenCalledTimes(callsBeforeBatch + 1);
    expect(recordRpcMetric).toHaveBeenLastCalledWith(node.id, false);

    // 403 blocked method -> (node.id, true)
    expect(
      (
        await appOk.request(`/rpc/${node.id}`, {
          method: 'POST',
          headers: authHeaders,
          body: '{"jsonrpc":"2.0","method":"paranoid_stop","params":[],"id":1}',
        })
      ).status,
    ).toBe(403);
    expect(recordRpcMetric).toHaveBeenLastCalledWith(node.id, true);

    // 400 invalid JSON -> (node.id, true)
    expect(
      (
        await appOk.request(`/rpc/${node.id}`, {
          method: 'POST',
          headers: authHeaders,
          body: '{broken',
        })
      ).status,
    ).toBe(400);
    expect(recordRpcMetric).toHaveBeenLastCalledWith(node.id, true);

    // 403 blocked batch -> (node.id, true)
    expect(
      (
        await appOk.request(`/rpc/${node.id}`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify([
            { jsonrpc: '2.0', method: 'paranoid_getChainInfo', params: [], id: 1 },
            { jsonrpc: '2.0', method: 'submitBlock', params: [], id: 2 },
          ]),
        })
      ).status,
    ).toBe(403);
    expect(recordRpcMetric).toHaveBeenLastCalledWith(node.id, true);

    // 413 oversized request -> (node.id, true)
    expect(
      (
        await appOk.request(`/rpc/${node.id}`, {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Length': String(MAX_RPC_BODY_BYTES + 1) },
          body: '{}',
        })
      ).status,
    ).toBe(413);
    expect(recordRpcMetric).toHaveBeenLastCalledWith(node.id, true);

    // 429 per-node rate limit -> (node.id, true)
    const limitedApp = makeApp(makeOkFetch(), {
      nodeLimiter: createRateLimiter({ limit: 1, windowMs: 60_000, now: () => BASE_TIME_MS }),
    });
    expect(
      (await limitedApp.request(`/rpc/${node.id}`, { method: 'POST', headers: authHeaders, body: validBody }))
        .status,
    ).toBe(200);
    expect(recordRpcMetric).toHaveBeenLastCalledWith(node.id, false);
    expect(
      (await limitedApp.request(`/rpc/${node.id}`, { method: 'POST', headers: authHeaders, body: validBody }))
        .status,
    ).toBe(429);
    expect(recordRpcMetric).toHaveBeenLastCalledWith(node.id, true);

    // 502 fetch failure -> (node.id, true)
    const app502 = makeApp(
      vi.fn<typeof fetch>(async () => {
        throw new TypeError('connection refused');
      }),
    );
    expect((await app502.request(`/rpc/${node.id}`, { method: 'POST', headers: authHeaders, body: validBody })).status).toBe(502);
    expect(recordRpcMetric).toHaveBeenLastCalledWith(node.id, true);

    // 504 timeout -> (node.id, true)
    const app504 = makeApp(
      vi.fn<typeof fetch>(async () => {
        throw new DOMException('timed out', 'TimeoutError');
      }),
    );
    expect((await app504.request(`/rpc/${node.id}`, { method: 'POST', headers: authHeaders, body: validBody })).status).toBe(504);
    expect(recordRpcMetric).toHaveBeenLastCalledWith(node.id, true);

    // Upstream HTTP 500 -> (node.id, true)
    const appUpstream500 = makeApp(makeOkFetch('{"error":"boom"}', 500));
    expect(
      (await appUpstream500.request(`/rpc/${node.id}`, { method: 'POST', headers: authHeaders, body: validBody }))
        .status,
    ).toBe(500);
    expect(recordRpcMetric).toHaveBeenLastCalledWith(node.id, true);

    // Throwing recordRpcMetric must not break RPC forwarding
    recordRpcMetric.mockImplementationOnce(() => {
      throw new Error('metrics db down');
    });
    const resilientRes = await appOk.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: authHeaders,
      body: validBody,
    });
    expect(resilientRes.status).toBe(200);
    expect(await resilientRes.text()).toBe('{"jsonrpc":"2.0","result":{"ok":true},"id":1}');
  });

  it('forwards verbatim raw JSON preserving u64 > 2^53-1 and strips Origin & Authorization', async () => {
    const { node, token } = makeNode();
    const rawRequest =
      '{\n  "jsonrpc": "2.0",\n  "method": "paranoid_walletFundObject",\n  "params": ["00aa", 18446744073709551615, 9007199254740993],\n  "id": 7\n}';
    const rawResponse =
      '{"jsonrpc":"2.0","result":{"amount_micronoid":18446744073709551615,"tip":9007199254740993},"id":7}';

    let capturedUrl: string | undefined;
    let capturedInit: RequestInit | undefined;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(rawResponse, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const app = createRpcRoute(makeDeps([node], { fetchImpl }));
    const res = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Origin: 'https://clause.example.com',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: rawRequest,
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(rawResponse);
    expect(res.headers.get('Content-Type')).toBe('application/json');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://clause.example.com');
    expect(res.headers.get('Vary')).toBe('Origin');

    expect(capturedUrl).toBe(`http://${node.internalHost}:${node.rpcPort}/`);
    expect(capturedInit?.method).toBe('POST');
    expect(capturedInit?.redirect).toBe('manual');
    expect(capturedInit?.body).toBe(rawRequest);
    expect(capturedInit?.signal).toBeInstanceOf(AbortSignal);

    const upstreamHeaders = new Headers(capturedInit?.headers);
    expect(upstreamHeaders.get('Content-Type')).toBe('application/json');
    expect(upstreamHeaders.get('Origin')).toBeNull();
    expect(upstreamHeaders.get('Authorization')).toBeNull();
  });

  it('rejects 3xx redirects, oversized upstream responses, fetch errors (502), and timeouts (504)', async () => {
    const { node, token } = makeNode();
    const body = '{"jsonrpc":"2.0","method":"paranoid_getContractProtocol","params":[],"id":1}';
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    const redirectApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(
          async () => new Response(null, { status: 302, headers: { Location: 'http://evil/' } }),
        ),
      }),
    );
    expect((await redirectApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body })).status).toBe(502);

    const largeClApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response('{}', {
              status: 200,
              headers: { 'Content-Length': String(MAX_RPC_BODY_BYTES + 1) },
            }),
        ),
      }),
    );
    expect((await largeClApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body })).status).toBe(502);

    const largeStreamApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(
          async () => new Response(makeChunkedStream(MAX_RPC_BODY_BYTES + 1), { status: 200 }),
        ),
      }),
    );
    expect((await largeStreamApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body })).status).toBe(502);

    const timeoutApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new DOMException('The operation timed out.', 'TimeoutError');
        }),
      }),
    );
    expect((await timeoutApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body })).status).toBe(504);

    const netErrApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new TypeError('fetch failed');
        }),
      }),
    );
    expect((await netErrApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body })).status).toBe(502);
  });

  it('enforces per-IP and per-node 429 rate limits with Retry-After headers', async () => {
    const { node, token } = makeNode();
    let current = BASE_TIME_MS;
    let clientIp = '203.0.113.1';
    const body = '{"jsonrpc":"2.0","method":"paranoid_getContractProtocol","params":[],"id":1}';
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // Per-IP limit of 2
    const ipApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: makeOkFetch(),
        now: () => current,
        getClientIp: () => clientIp,
        ipLimiter: createRateLimiter({ limit: 2, windowMs: 60_000, now: () => current }),
        nodeLimiter: createRateLimiter({ limit: 100, windowMs: 60_000, now: () => current }),
      }),
    );

    const expectedReset = String(Math.ceil((BASE_TIME_MS + 60_000) / 1000));
    const ok1 = await ipApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body });
    expect(ok1.status).toBe(200);
    expect(ok1.headers.get('X-RateLimit-Reset')).toBe(expectedReset);
    expect((await ipApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body })).status).toBe(200);
    current += 5_000;
    const ipBlocked = await ipApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body });
    expect(ipBlocked.status).toBe(429);
    expect(ipBlocked.headers.get('X-RateLimit-Limit')).toBe('2');
    expect(ipBlocked.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(ipBlocked.headers.get('X-RateLimit-Reset')).toBe(expectedReset);
    expect(ipBlocked.headers.get('Retry-After')).toBe('55');

    // Per-node limit of 2 across distinct client IPs
    current = BASE_TIME_MS;
    const nodeApp = createRpcRoute(
      makeDeps([node], {
        fetchImpl: makeOkFetch(),
        now: () => current,
        getClientIp: () => clientIp,
        ipLimiter: createRateLimiter({ limit: 100, windowMs: 60_000, now: () => current }),
        nodeLimiter: createRateLimiter({ limit: 2, windowMs: 60_000, now: () => current }),
      }),
    );

    clientIp = '203.0.113.10';
    expect((await nodeApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body })).status).toBe(200);
    clientIp = '203.0.113.11';
    expect((await nodeApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body })).status).toBe(200);
    current += 20_000;
    clientIp = '203.0.113.12';
    const nodeBlocked = await nodeApp.request(`/rpc/${node.id}`, { method: 'POST', headers, body });
    expect(nodeBlocked.status).toBe(429);
    expect(nodeBlocked.headers.get('X-RateLimit-Limit')).toBe('2');
    expect(nodeBlocked.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(nodeBlocked.headers.get('X-RateLimit-Reset')).toBe(expectedReset);
    expect(nodeBlocked.headers.get('Retry-After')).toBe('40');
  });

  it('brackets IPv6 internalHost literals safely when constructing upstream URL', async () => {
    const { node, token } = makeNode({ internalHost: '::1' });
    let capturedUrl = '';
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      capturedUrl = String(input);
      return new Response('{"jsonrpc":"2.0","result":{},"id":1}', { status: 200 });
    });

    const app = createRpcRoute(makeDeps([node], { fetchImpl }));
    const res = await app.request(`/rpc/${node.id}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: '{"jsonrpc":"2.0","method":"paranoid_getContractProtocol","params":[],"id":1}',
    });
    expect(res.status).toBe(200);
    expect(capturedUrl).toBe(`http://[::1]:${node.rpcPort}/`);
  });
});
