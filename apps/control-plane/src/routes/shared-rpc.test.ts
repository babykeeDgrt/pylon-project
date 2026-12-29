import { describe, expect, it, vi } from 'vitest';
import { Hono, type MiddlewareHandler } from 'hono';
import {
  DEFAULT_SHARED_KEY_RATE_LIMIT_RPM,
  JSON_RPC_ERROR_CODES,
  MAX_RPC_BATCH_SIZE,
  MAX_RPC_BODY_BYTES,
  PYLON_RPC_ERROR_CODES,
  SHARED_API_KEY_PREFIX,
  SHARED_API_KEY_PREFIX_VISIBLE_LEN,
  SHARED_RPC_BLOCKED_MESSAGE,
  type RevokeSharedApiKeyResponse,
  type SharedApiKeyRecord,
  type SharedApiKeySummary,
  type SharedPoolStatusResponse,
} from '@noid-cloud/shared';
import type { CreateSharedApiKeyInput, SharedApiKeysStore } from '../db/types.js';
import type { AuthVariables } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rate-limit.js';
import { hashToken } from '../security/tokens.js';
import {
  createSlidingWindowKeyRateLimiter,
  type SharedPoolNodeTarget,
  type SharedPoolRouter,
} from '../shared-pool/index.js';
import { createSharedPoolRoute } from './shared-pool.js';
import { createSharedRpcRoute, type SharedRpcRouteDeps } from './shared-rpc.js';

const BASE_TIME_MS = Date.parse('2026-12-26T12:00:00.000Z');
const ALLOWED_ORIGIN = 'https://clause.example.com';

function makeKeyRecord(
  overrides: Partial<SharedApiKeyRecord> & { secret?: string } = {},
): { record: SharedApiKeyRecord; secret: string } {
  const secret = overrides.secret ?? `${SHARED_API_KEY_PREFIX}testsecretvalue1234567890`;
  const { secret: _ignored, ...rest } = overrides;
  const record: SharedApiKeyRecord = {
    id: 'key-1',
    userId: 'user-1',
    label: 'Primary App',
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

function makeInMemoryKeysRepo(
  initial: SharedApiKeyRecord[] = [],
  now: () => number = () => BASE_TIME_MS,
): SharedApiKeysStore & {
  records: Map<string, SharedApiKeyRecord>;
  touchLastUsed: ReturnType<typeof vi.fn<SharedApiKeysStore['touchLastUsed']>>;
} {
  const records = new Map(initial.map((r) => [r.id, { ...r }]));
  let nextSeq = initial.length + 1;

  const toSummary = (r: SharedApiKeyRecord): SharedApiKeySummary => ({
    id: r.id,
    label: r.label,
    keyPrefix: r.keyPrefix,
    rateLimitRpm: r.rateLimitRpm,
    allowedOrigins: [...r.allowedOrigins],
    lastUsedAt: r.lastUsedAt,
    revokedAt: r.revokedAt,
    createdAt: r.createdAt,
  });

  const touchLastUsed = vi.fn<SharedApiKeysStore['touchLastUsed']>(
    async (id: string, timestampIso?: string) => {
      const existing = records.get(id);
      if (existing) {
        existing.lastUsedAt = timestampIso ?? new Date(now()).toISOString();
      }
    },
  );

  return {
    records,
    async create(input: CreateSharedApiKeyInput): Promise<SharedApiKeySummary> {
      const record: SharedApiKeyRecord = {
        id: input.id ?? `00000000-0000-4000-8000-${String(nextSeq++).padStart(12, '0')}`,
        userId: input.userId,
        label: input.label,
        keyPrefix: input.keyPrefix,
        keyHash: input.keyHash,
        rateLimitRpm: input.rateLimitRpm ?? DEFAULT_SHARED_KEY_RATE_LIMIT_RPM,
        allowedOrigins: input.allowedOrigins ? [...input.allowedOrigins] : [],
        lastUsedAt: null,
        revokedAt: null,
        createdAt: input.createdAt ?? new Date(now()).toISOString(),
      };
      records.set(record.id, record);
      return toSummary(record);
    },
    async findActiveByHash(keyHash: string): Promise<SharedApiKeyRecord | null> {
      for (const record of records.values()) {
        if (record.keyHash === keyHash && record.revokedAt === null) {
          return { ...record };
        }
      }
      return null;
    },
    async listByUserId(userId: string): Promise<SharedApiKeySummary[]> {
      return [...records.values()]
        .filter((r) => r.userId === userId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(toSummary);
    },
    async updateAllowedOriginsByIdForUser(
      id: string,
      userId: string,
      allowedOrigins: string[],
    ): Promise<SharedApiKeySummary | null> {
      const existing = records.get(id);
      if (!existing || existing.userId !== userId || existing.revokedAt !== null) {
        return null;
      }
      existing.allowedOrigins = [...allowedOrigins];
      return toSummary(existing);
    },
    async revokeByIdForUser(
      id: string,
      userId: string,
      revokedAtIso?: string,
    ): Promise<RevokeSharedApiKeyResponse | null> {
      const existing = records.get(id);
      if (!existing || existing.userId !== userId) {
        return null;
      }
      if (existing.revokedAt === null) {
        existing.revokedAt = revokedAtIso ?? new Date(now()).toISOString();
      }
      return { id: existing.id, revokedAt: existing.revokedAt };
    },
    touchLastUsed,
    close(): void {},
  };
}

function makeRoundRobinPool(
  nodes: SharedPoolNodeTarget[],
  statusOverride?: Partial<SharedPoolStatusResponse>,
): SharedPoolRouter {
  let cursor = 0;
  return {
    getStatus: () => ({
      status: nodes.length > 0 ? 'healthy' : 'unavailable',
      healthyNodes: nodes.length,
      totalNodes: nodes.length,
      highestTip: nodes.length > 0 ? 100 : null,
      lastPolledAt: '2026-12-26T12:00:00.000Z',
      ...statusOverride,
    }),
    getRoutableNodes: (excludeIds?: ReadonlySet<string>) => {
      if (nodes.length === 0) {
        return [];
      }
      const rotated = nodes.map((_, i) => nodes[(cursor + i) % nodes.length]!);
      if (!excludeIds || excludeIds.size === 0) {
        cursor = (cursor + 1) % nodes.length;
        return rotated;
      }
      return rotated.filter((n) => !excludeIds.has(n.id));
    },
  };
}

const OWNER_ADDRESS = 'o1qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const RECIPIENT_ADDRESS = 'o1q95k5t4x2s9m8r7v6w5c4d3e2f1a0b9c';
const ASSET_ID = 'a'.repeat(64);
const BEST_HASH = 'b'.repeat(64);
const TXID_HEX = 'f'.repeat(64);
const UNSIGNED_INTENT_HEX = `4e4f49444e543231${'00'.repeat(32)}`;
const TRANSFER_TOKEN_REQUEST = {
  action: 'transfer_token',
  asset_id: ASSET_ID,
  units: '1000000',
  recipient: RECIPIENT_ADDRESS,
};

function makeV210Result(method: string, params: unknown): unknown {
  switch (method) {
    case 'paranoid_getChainInfo':
      return {
        height: 12345,
        best_hash: BEST_HASH,
        difficulty_target: '0'.repeat(64),
        active_slot_count: 1024,
        log_slots: 10,
        circulating_supply_micronoid: '250000000',
      };
    case 'paranoid_getContractProtocol':
      return {
        tip_height: 12345,
        activation_height: 1000,
        active_at_next_block: true,
        runtime_available: true,
        next_block_time_seconds: 1735214400,
        abi_version: 3,
        instructions: 64,
        persistent_registers: 16,
        classes: [{ class: 'standard', pages: 1, live_inputs: 4, contract_calls: 2 }],
      };
    case 'paranoid_getNativeCatalog':
      return {
        kind: Array.isArray(params) && typeof params[0] === 'string' ? params[0] : 'markets',
        height: 12345,
        block_hash: BEST_HASH,
        state_root: 'c'.repeat(64),
        scanned: 0,
        items: [],
        next: null,
      };
    case 'paranoid_prepareNativeIntent': {
      const request =
        Array.isArray(params) && typeof params[1] === 'object' && params[1] !== null
          ? params[1]
          : TRANSFER_TOKEN_REQUEST;
      return {
        schema_version: 1,
        plan_id: '1'.repeat(64),
        intent_id: '2'.repeat(64),
        owner: OWNER_ADDRESS,
        candidate_height: 12346,
        parent_header_hex: '0'.repeat(424),
        chain_id: '3'.repeat(64),
        epoch_anchor: '4'.repeat(64),
        owner_authorization_version: 4,
        intent_kind: 'operation',
        unsigned_intent_hex: UNSIGNED_INTENT_HEX,
        review: {
          parent_hash: BEST_HASH,
          state_root: 'c'.repeat(64),
          request,
          fee_micronoid: '1000',
          fee_limit_micronoid: null,
          noid_debit_micronoid: '1000',
          noid_credit_micronoid: '0',
          reserve_deposit_micronoid: null,
          initial_buy_cost_micronoid: null,
          redemption_micronoid: null,
          quoted_output: null,
          minimum_output: null,
          valid_until: null,
          asset_id: ASSET_ID,
          collection_id: null,
          serial: null,
          last_serial: null,
          input_count: 2,
          output_count: 2,
          pending_quote: null,
        },
      };
    }
    case 'paranoid_submitTxIntent':
      return TXID_HEX;
    default:
      return null;
  }
}

function makeRpcDeps(
  records: SharedApiKeyRecord[],
  nodes: SharedPoolNodeTarget[] = [{ id: 'shared-pool-1', url: 'http://172.18.0.10:9602/' }],
  overrides: Partial<SharedRpcRouteDeps> = {},
) {
  let currentNow = BASE_TIME_MS;
  const now = overrides.now ?? (() => currentNow);
  const sharedKeysRepo = makeInMemoryKeysRepo(records, now);
  const sharedPool = makeRoundRobinPool(nodes);
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as
      | { id?: unknown; method?: string; params?: unknown }
      | Array<{ id?: unknown; method?: string; params?: unknown }>;
    const respondOne = (req: { id?: unknown; method?: string; params?: unknown }) => {
      const result = makeV210Result(req.method ?? '', req.params);
      if (result === null) {
        return {
          jsonrpc: '2.0',
          id: req.id ?? null,
          error: { code: -32601, message: 'Method not found' },
        };
      }
      return { jsonrpc: '2.0', id: req.id ?? null, result };
    };
    const payload = Array.isArray(parsed) ? parsed.map(respondOne) : respondOne(parsed);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  const deps: SharedRpcRouteDeps = {
    config: {
      allowedOrigins: [`${ALLOWED_ORIGIN}/`],
      rpcUpstreamTimeoutMs: 5_000,
    },
    sharedKeysRepo,
    sharedPool,
    keyLimiter: createSlidingWindowKeyRateLimiter({ windowMs: 60_000, now }),
    fetchImpl,
    now,
    ...overrides,
  };

  return {
    deps,
    sharedKeysRepo,
    fetchImpl,
    advanceMs: (ms: number) => {
      currentNow += ms;
    },
  };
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

describe('POST /v1/rpc allowlist & security', () => {
  it.each([
    { method: 'paranoid_getChainInfo', params: [] },
    { method: 'paranoid_getContractProtocol', params: [] },
    { method: 'paranoid_getNativeCatalog', params: ['markets', null, 10] },
    {
      method: 'paranoid_prepareNativeIntent',
      params: [OWNER_ADDRESS, TRANSFER_TOKEN_REQUEST, null],
    },
    { method: 'paranoid_submitTxIntent', params: [UNSIGNED_INTENT_HEX] },
  ])('allows safe method $method as a single call', async ({ method, params }) => {
    const { record, secret } = makeKeyRecord();
    const { deps, fetchImpl } = makeRpcDeps([record]);
    const app = createSharedRpcRoute(deps);

    const res = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        Origin: ALLOWED_ORIGIN,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const body = (await res.json()) as { result: unknown; error?: unknown };
    expect(body.error).toBeUndefined();
    if (method === 'paranoid_submitTxIntent') {
      expect(body.result).toBe(TXID_HEX);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('allows a batch containing only allowlisted methods', async () => {
    const { record, secret } = makeKeyRecord();
    const { deps, fetchImpl } = makeRpcDeps([record]);
    const app = createSharedRpcRoute(deps);

    const res = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'paranoid_getChainInfo', params: [] },
        { jsonrpc: '2.0', id: 2, method: 'paranoid_getContractProtocol', params: [] },
        { jsonrpc: '2.0', id: 3, method: 'paranoid_getNativeCatalog', params: ['markets', null, 10] },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'paranoid_prepareNativeIntent',
          params: [OWNER_ADDRESS, TRANSFER_TOKEN_REQUEST, null],
        },
        { jsonrpc: '2.0', id: 5, method: 'paranoid_submitTxIntent', params: [UNSIGNED_INTENT_HEX] },
      ]),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ id: number; result: unknown }>;
    expect(body).toHaveLength(5);
    expect(body[4]?.result).toBe(TXID_HEX);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    'paranoid_walletStatus',
    'paranoid_walletSend',
    'paranoid_walletGetBalance',
    'paranoid_walletFundObject',
    'paranoid_exportObjectReceipt',
    'paranoid_stop',
    'paranoid_getBlockTemplate',
    'paranoid_submitBlock',
    'getChainInfo',
    'paranoid_nonExistentFutureMethod',
  ])('blocks disallowed method %s pre-upstream with 403 -32093', async (method) => {
    const { record, secret } = makeKeyRecord();
    const { deps, fetchImpl } = makeRpcDeps([record]);
    const app = createSharedRpcRoute(deps);

    const res = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        Origin: ALLOWED_ORIGIN,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 42, method, params: [] }),
    });

    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      id: 42,
      error: {
        code: PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
        message: SHARED_RPC_BLOCKED_MESSAGE,
        data: { method },
      },
    });
  });

  it('rejects the entire mixed batch when any element is disallowed', async () => {
    const { record, secret } = makeKeyRecord();
    const { deps, fetchImpl } = makeRpcDeps([record]);
    const app = createSharedRpcRoute(deps);

    const res = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'paranoid_getChainInfo', params: [] },
        { jsonrpc: '2.0', id: 2, method: 'paranoid_walletSend', params: [] },
        { jsonrpc: '2.0', id: 3, method: 'paranoid_getNativeCatalog', params: [] },
      ]),
    });

    expect(res.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
        message: SHARED_RPC_BLOCKED_MESSAGE,
        data: { method: 'paranoid_walletSend' },
      },
    });
  });

  it('handles wildcard OPTIONS preflight without credentials and enforces per-key allowedOrigins after auth', async () => {
    const { record: unrestrictedRecord, secret: unrestrictedSecret } = makeKeyRecord({
      id: 'unrestricted-1',
      allowedOrigins: [],
    });
    const { record: restrictedRecord, secret: restrictedSecret } = makeKeyRecord({
      id: 'restricted-1',
      secret: `${SHARED_API_KEY_PREFIX}restrictedkey12345678`,
      allowedOrigins: ['https://dapp.example'],
    });
    const { deps, fetchImpl, sharedKeysRepo } = makeRpcDeps([
      unrestrictedRecord,
      restrictedRecord,
    ]);
    const keyLimiter = deps.keyLimiter!;
    const limiterSpy = vi.spyOn(keyLimiter, 'check');
    const app = createSharedRpcRoute(deps);
    const body = '{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]}';

    // OPTIONS is always 204 + ACAO * + no credentials, even for arbitrary origins
    for (const origin of ['https://evil.example', ALLOWED_ORIGIN, 'https://dapp.example']) {
      const preflight = await app.request('/v1/rpc', {
        method: 'OPTIONS',
        headers: { Origin: origin },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
      expect(preflight.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
      expect(preflight.headers.get('access-control-allow-headers')).toBe(
        'Authorization, Content-Type',
      );
      expect(preflight.headers.get('access-control-expose-headers')).toBe(
        'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After',
      );
      expect(preflight.headers.get('access-control-max-age')).toBe('600');
      expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
    }

    // Auth-first 401 returns ACAO * so browser dApps can read JSON error cleanly
    const unauth = await app.request('/v1/rpc', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body,
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('access-control-allow-origin')).toBe('*');
    expect(unauth.headers.get('access-control-allow-credentials')).toBeNull();

    // Unrestricted key allows arbitrary browser origin and non-browser (no Origin) with ACAO *
    const openBrowser = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Origin: 'https://any-dapp.example',
        Authorization: `Bearer ${unrestrictedSecret}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(openBrowser.status).toBe(200);
    expect(openBrowser.headers.get('access-control-allow-origin')).toBe('*');
    expect(openBrowser.headers.get('vary')).toBeNull();

    const openServer = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${unrestrictedSecret}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(openServer.status).toBe(200);
    expect(openServer.headers.get('access-control-allow-origin')).toBe('*');

    limiterSpy.mockClear();
    fetchImpl.mockClear();

    // Restricted key rejects mismatched AND missing Origin with 403 -32094, no ACAO, no quota charge, no upstream
    const evilPost = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        Authorization: `Bearer ${restrictedSecret}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(evilPost.status).toBe(403);
    expect(evilPost.headers.get('access-control-allow-origin')).toBeNull();
    expect(await evilPost.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: PYLON_RPC_ERROR_CODES.ORIGIN_DENIED,
        message: 'Origin not allowed for this API key',
      },
    });

    const missingOriginPost = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${restrictedSecret}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(missingOriginPost.status).toBe(403);
    expect(missingOriginPost.headers.get('access-control-allow-origin')).toBeNull();
    expect(await missingOriginPost.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: PYLON_RPC_ERROR_CODES.ORIGIN_DENIED,
        message: 'Origin not allowed for this API key',
      },
    });

    expect(limiterSpy).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(sharedKeysRepo.touchLastUsed).not.toHaveBeenCalledWith(
      restrictedRecord.id,
      expect.anything(),
    );

    // Restricted key allows exact match with reflected ACAO + Vary: Origin + no credentials
    const allowedPost = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Origin: 'https://dapp.example',
        Authorization: `Bearer ${restrictedSecret}`,
        'Content-Type': 'application/json',
      },
      body,
    });
    expect(allowedPost.status).toBe(200);
    expect(allowedPost.headers.get('access-control-allow-origin')).toBe('https://dapp.example');
    expect(allowedPost.headers.get('vary')).toBe('Origin');
    expect(allowedPost.headers.get('access-control-allow-credentials')).toBeNull();
    expect(limiterSpy).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects missing, malformed, unknown, and revoked API keys with 401 -32091', async () => {
    const { record: activeRecord } = makeKeyRecord({ id: 'active-1' });
    const { record: revokedRecord, secret: revokedSecret } = makeKeyRecord({
      id: 'revoked-1',
      secret: `${SHARED_API_KEY_PREFIX}revokedkey1234567890`,
      revokedAt: '2026-12-26T11:00:00.000Z',
    });
    const { deps, fetchImpl } = makeRpcDeps([activeRecord, revokedRecord]);
    const app = createSharedRpcRoute(deps);

    const cases = [
      { label: 'missing', header: undefined },
      { label: 'wrong prefix', header: 'Bearer dedicated-token-xyz' },
      { label: 'prefix only', header: `Bearer ${SHARED_API_KEY_PREFIX}` },
      { label: 'unknown key', header: `Bearer ${SHARED_API_KEY_PREFIX}doesnotexist000000` },
      { label: 'revoked key', header: `Bearer ${revokedSecret}` },
    ];

    for (const tc of cases) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (tc.header) {
        headers.Authorization = tc.header;
      }
      const res = await app.request('/v1/rpc', {
        method: 'POST',
        headers,
        body: '{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]}',
      });
      expect(res.status, tc.label).toBe(401);
      const body = (await res.json()) as { error: { code: number } };
      expect(body.error.code, tc.label).toBe(PYLON_RPC_ERROR_CODES.UNAUTHORIZED);
    }

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('enforces per-key sliding-window rateLimitRpm and returns 429 headers', async () => {
    const { record, secret } = makeKeyRecord({ rateLimitRpm: 2 });
    const { deps, advanceMs } = makeRpcDeps([record]);
    const app = createSharedRpcRoute(deps);

    const send = () =>
      app.request('/v1/rpc', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
          Origin: ALLOWED_ORIGIN,
        },
        body: '{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]}',
      });

    const r1 = await send();
    expect(r1.status).toBe(200);
    expect(r1.headers.get('x-ratelimit-limit')).toBe('2');
    expect(r1.headers.get('x-ratelimit-remaining')).toBe('1');

    advanceMs(30_000);
    const r2 = await send();
    expect(r2.status).toBe(200);
    expect(r2.headers.get('x-ratelimit-remaining')).toBe('0');

    advanceMs(10_000);
    const r3 = await send();
    expect(r3.status).toBe(429);
    expect(r3.headers.get('access-control-allow-origin')).toBe('*');
    expect(r3.headers.get('x-ratelimit-limit')).toBe('2');
    expect(r3.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(r3.headers.get('x-ratelimit-reset')).toBeTruthy();
    expect(Number(r3.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const errBody = (await r3.json()) as { error: { code: number } };
    expect(errBody.error.code).toBe(PYLON_RPC_ERROR_CODES.RATE_LIMITED);

    // At +60s from r1, r1 has slid out while r2 is still active -> 1 slot opens.
    advanceMs(20_000);
    const r4 = await send();
    expect(r4.status).toBe(200);
  });

  it('charges JSON-RPC batch length against rateLimitRpm and blocks 20x batch amplification', async () => {
    const { record, secret } = makeKeyRecord({ rateLimitRpm: 120 });
    const { deps, fetchImpl } = makeRpcDeps([record]);
    const app = createSharedRpcRoute(deps);

    const makeBatch = (count: number) =>
      JSON.stringify(
        Array.from({ length: count }, (_, idx) => ({
          jsonrpc: '2.0',
          id: idx + 1,
          method: 'paranoid_getChainInfo',
          params: [],
        })),
      );

    const sendBatch = (count: number) =>
      app.request('/v1/rpc', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
          Origin: ALLOWED_ORIGIN,
        },
        body: makeBatch(count),
      });

    for (let i = 1; i <= 6; i += 1) {
      const res = await sendBatch(20);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-ratelimit-limit')).toBe('120');
      expect(res.headers.get('x-ratelimit-remaining')).toBe(String(120 - i * 20));
    }

    const seventh = await sendBatch(20);
    expect(seventh.status).toBe(429);
    expect(seventh.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(Number(seventh.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    const errBody = (await seventh.json()) as { error: { code: number } };
    expect(errBody.error.code).toBe(PYLON_RPC_ERROR_CODES.RATE_LIMITED);
  });

  it('throttles touchLastUsed to once per 60s and ignores failures', async () => {
    const { record, secret } = makeKeyRecord();
    const { deps, sharedKeysRepo, advanceMs } = makeRpcDeps([record]);
    sharedKeysRepo.touchLastUsed.mockRejectedValue(new Error('db write hiccup'));
    const app = createSharedRpcRoute(deps);

    const call = () =>
      app.request('/v1/rpc', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: '{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]}',
      });

    expect((await call()).status).toBe(200);
    advanceMs(59_999);
    expect((await call()).status).toBe(200);
    expect(sharedKeysRepo.touchLastUsed).toHaveBeenCalledTimes(1);

    advanceMs(1);
    expect((await call()).status).toBe(200);
    expect(sharedKeysRepo.touchLastUsed).toHaveBeenCalledTimes(2);
    expect(sharedKeysRepo.touchLastUsed).toHaveBeenLastCalledWith(
      record.id,
      new Date(BASE_TIME_MS + 60_000).toISOString(),
    );
  });

  it('forwards raw body verbatim (lossless u64) and strips Origin & Authorization', async () => {
    const { record, secret } = makeKeyRecord();
    const rawRequest = `{"jsonrpc":"2.0","id":1,"method":"paranoid_prepareNativeIntent","params":["${OWNER_ADDRESS}",{"action":"list_nft","collection_id":"${ASSET_ID}","serial":"1","ask_micronoid":"1000000","expiry_height":18446744073709551615},null]}`;
    const rawResponse = `{"jsonrpc":"2.0","id":1,"result":{"height":18446744073709551615,"best_hash":"${BEST_HASH}","difficulty_target":"${'0'.repeat(64)}","active_slot_count":1024,"log_slots":10,"circulating_supply_micronoid":"250000000"}}`;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(rawResponse, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { deps } = makeRpcDeps([record], undefined, { fetchImpl });
    const app = createSharedRpcRoute(deps);

    const res = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        Origin: ALLOWED_ORIGIN,
        'Content-Type': 'application/json',
      },
      body: rawRequest,
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(rawResponse);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(init?.body).toBe(rawRequest);
    const forwardedHeaders = new Headers(init?.headers);
    expect(forwardedHeaders.get('origin')).toBeNull();
    expect(forwardedHeaders.get('authorization')).toBeNull();
    expect(forwardedHeaders.get('content-type')).toBe('application/json');
    expect(init?.redirect).toBe('manual');
  });

  it('enforces body size cap, UTF-8 validity, JSON parsing, and batch limits', async () => {
    const { record, secret } = makeKeyRecord();
    const { deps, fetchImpl } = makeRpcDeps([record]);
    const app = createSharedRpcRoute(deps);

    const oversizedHeader = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'Content-Length': String(MAX_RPC_BODY_BYTES + 1),
      },
      body: '{}',
    });
    expect(oversizedHeader.status).toBe(413);
    expect(((await oversizedHeader.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE,
    );

    const oversizedStream = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: makeChunkedStream(MAX_RPC_BODY_BYTES + 1),
      duplex: 'half',
    });
    expect(oversizedStream.status).toBe(413);

    const invalidUtf8 = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: new Uint8Array([0xff, 0xfe]),
    });
    expect(invalidUtf8.status).toBe(400);
    expect(((await invalidUtf8.json()) as { error: { code: number } }).error.code).toBe(
      JSON_RPC_ERROR_CODES.PARSE_ERROR,
    );

    const badJson = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: '{not-json',
    });
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as { error: { code: number } }).error.code).toBe(
      JSON_RPC_ERROR_CODES.PARSE_ERROR,
    );

    const tooManyBatch = Array.from({ length: MAX_RPC_BATCH_SIZE + 1 }, (_, i) => ({
      jsonrpc: '2.0',
      id: i,
      method: 'paranoid_getChainInfo',
    }));
    const batchRes = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(tooManyBatch),
    });
    expect(batchRes.status).toBe(400);
    expect(((await batchRes.json()) as { error: { code: number } }).error.code).toBe(
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
    );

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('round-robins across healthy nodes, fails over once on transport error, and does not retry RPC errors', async () => {
    const { record, secret } = makeKeyRecord();
    const nodes: SharedPoolNodeTarget[] = [
      { id: 'pool-1', url: 'http://172.18.0.11:9602/' },
      { id: 'pool-2', url: 'http://172.18.0.12:9602/' },
    ];
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: makeV210Result('paranoid_getChainInfo', []),
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    });
    const { deps } = makeRpcDeps([record], nodes, { fetchImpl });
    const app = createSharedRpcRoute(deps);

    const send = () =>
      app.request('/v1/rpc', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: '{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]}',
      });

    await send();
    await send();
    expect(fetchImpl.mock.calls[0]![0]).toBe('http://172.18.0.11:9602/');
    expect(fetchImpl.mock.calls[1]![0]).toBe('http://172.18.0.12:9602/');

    // Failover retry when first node rejects with transport error.
    fetchImpl.mockReset();
    const recoveredBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: makeV210Result('paranoid_getChainInfo', []),
    });
    fetchImpl
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(
        new Response(recoveredBody, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    const failoverRes = await send();
    expect(failoverRes.status).toBe(200);
    expect(await failoverRes.text()).toBe(recoveredBody);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0]![0]).not.toBe(fetchImpl.mock.calls[1]![0]);

    // No retry on normal HTTP 200 JSON-RPC error response (-32602 or -32000).
    fetchImpl.mockReset();
    fetchImpl.mockResolvedValueOnce(
      new Response('{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"Invalid params"}}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const rpcErrRes = await send();
    expect(rpcErrRes.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // Timeout (and AbortError) on both attempts yields 504 -32099.
    fetchImpl.mockReset();
    const timeoutErr = new DOMException('timed out', 'TimeoutError');
    fetchImpl.mockRejectedValue(timeoutErr);
    const timeoutRes = await send();
    expect(timeoutRes.status).toBe(504);
    expect(((await timeoutRes.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    // Redirect is rejected as transport error and retried once, then returns 502 -32098.
    fetchImpl.mockReset();
    fetchImpl.mockResolvedValue(new Response(null, { status: 302, headers: { Location: 'http://evil' } }));
    const redirectRes = await send();
    expect(redirectRes.status).toBe(502);
    expect(((await redirectRes.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('fails over once on upstream 502/503/504 (canceling discarded body) and never retries 500 or 4xx', async () => {
    const { record, secret } = makeKeyRecord();
    const nodes: SharedPoolNodeTarget[] = [
      { id: 'pool-1', url: 'http://172.18.0.11:9602/' },
      { id: 'pool-2', url: 'http://172.18.0.12:9602/' },
    ];
    const okPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: makeV210Result('paranoid_getChainInfo', []),
    });
    const fetchImpl = vi.fn<typeof fetch>();
    const { deps } = makeRpcDeps([record], nodes, { fetchImpl });
    const app = createSharedRpcRoute(deps);

    const send = () =>
      app.request('/v1/rpc', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: '{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]}',
      });

    // Transient 502/503/504 cancel primary body and fail over once to healthy secondary.
    for (const status of [502, 503, 504]) {
      fetchImpl.mockReset();
      const cancelSpy = vi.fn(async () => {});
      const primaryBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`err-${status}`));
        },
        cancel: cancelSpy,
      });
      fetchImpl
        .mockResolvedValueOnce(new Response(primaryBody, { status }))
        .mockResolvedValueOnce(
          new Response(okPayload, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      const res = await send();
      expect(res.status, `failover for ${status}`).toBe(200);
      expect(await res.text()).toBe(okPayload);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(fetchImpl.mock.calls[0]![0]).not.toBe(fetchImpl.mock.calls[1]![0]);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    }

    // Double 502/503/504 returns secondary response verbatim with no third retry.
    for (const status of [502, 503, 504]) {
      fetchImpl.mockReset();
      fetchImpl
        .mockResolvedValueOnce(new Response(`first-${status}`, { status }))
        .mockResolvedValueOnce(new Response(`second-${status}`, { status }));
      const res = await send();
      expect(res.status).toBe(status);
      expect(await res.text()).toBe(`second-${status}`);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    }

    // Non-transient 500 and 4xx are surfaced immediately without retrying.
    for (const status of [400, 429, 500]) {
      fetchImpl.mockReset();
      fetchImpl.mockResolvedValueOnce(new Response(`no-retry-${status}`, { status }));
      const res = await send();
      expect(res.status).toBe(status);
      expect(await res.text()).toBe(`no-retry-${status}`);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }

    // Single-node pool returning 503 surfaces the response directly without canceling it.
    const singleFetch = vi.fn<typeof fetch>(async () => new Response('single-503', { status: 503 }));
    const { deps: singleDeps } = makeRpcDeps([record], [nodes[0]!], { fetchImpl: singleFetch });
    const singleApp = createSharedRpcRoute(singleDeps);
    const singleRes = await singleApp.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: '{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]}',
    });
    expect(singleRes.status).toBe(503);
    expect(await singleRes.text()).toBe('single-503');
    expect(singleFetch).toHaveBeenCalledTimes(1);
  });

  it('handles empty batch, double transport error, AbortError, malformed upstream body, oversized Content-Length, and 204/205/304', async () => {
    const { record, secret } = makeKeyRecord();
    const nodes: SharedPoolNodeTarget[] = [
      { id: 'pool-1', url: 'http://172.18.0.11:9602/' },
      { id: 'pool-2', url: 'http://172.18.0.12:9602/' },
    ];
    const headers = {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
    };
    const body = '{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]}';

    // Empty batch -> 400 -32600 pre-upstream.
    const { deps: emptyDeps, fetchImpl: emptyFetch } = makeRpcDeps([record], nodes);
    const emptyApp = createSharedRpcRoute(emptyDeps);
    const emptyRes = await emptyApp.request('/v1/rpc', { method: 'POST', headers, body: '[]' });
    expect(emptyRes.status).toBe(400);
    expect(((await emptyRes.json()) as { error: { code: number } }).error.code).toBe(
      JSON_RPC_ERROR_CODES.INVALID_REQUEST,
    );
    expect(emptyFetch).not.toHaveBeenCalled();

    // Double transport error -> 502 -32098.
    const doubleErrFetch = vi.fn<typeof fetch>(async () => {
      throw new TypeError('connection refused');
    });
    const doubleErrApp = createSharedRpcRoute(
      makeRpcDeps([record], nodes, { fetchImpl: doubleErrFetch }).deps,
    );
    const doubleErrRes = await doubleErrApp.request('/v1/rpc', { method: 'POST', headers, body });
    expect(doubleErrRes.status).toBe(502);
    expect(((await doubleErrRes.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
    );
    expect(doubleErrFetch).toHaveBeenCalledTimes(2);

    // AbortError -> 504 -32099.
    const abortFetch = vi.fn<typeof fetch>(async () => {
      throw new DOMException('aborted', 'AbortError');
    });
    const abortApp = createSharedRpcRoute(
      makeRpcDeps([record], nodes, { fetchImpl: abortFetch }).deps,
    );
    const abortRes = await abortApp.request('/v1/rpc', { method: 'POST', headers, body });
    expect(abortRes.status).toBe(504);
    expect(((await abortRes.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT,
    );
    expect(abortFetch).toHaveBeenCalledTimes(2);

    // Upstream malformed non-JSON body is forwarded verbatim without re-serializing.
    const malformedFetch = vi.fn<typeof fetch>(
      async () =>
        new Response('{bad-upstream-json', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    const malformedApp = createSharedRpcRoute(
      makeRpcDeps([record], [nodes[0]!], { fetchImpl: malformedFetch }).deps,
    );
    const malformedRes = await malformedApp.request('/v1/rpc', { method: 'POST', headers, body });
    expect(malformedRes.status).toBe(200);
    expect(await malformedRes.text()).toBe('{bad-upstream-json');

    // Upstream oversized Content-Length (including 400-digit overflow) -> 502 -32098.
    for (const contentLength of [String(MAX_RPC_BODY_BYTES + 1), '9'.repeat(400)]) {
      const clFetch = vi.fn<typeof fetch>(
        async () => new Response('{}', { status: 200, headers: { 'Content-Length': contentLength } }),
      );
      const clApp = createSharedRpcRoute(
        makeRpcDeps([record], [nodes[0]!], { fetchImpl: clFetch }).deps,
      );
      const clRes = await clApp.request('/v1/rpc', { method: 'POST', headers, body });
      expect(clRes.status).toBe(502);
      expect(((await clRes.json()) as { error: { code: number } }).error.code).toBe(
        PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
      );
    }

    // Upstream 204/205 pass through null body; 304 is rejected in 3xx guard with 502.
    for (const status of [204, 205]) {
      const nullFetch = vi.fn<typeof fetch>(async () => new Response(null, { status }));
      const nullApp = createSharedRpcRoute(
        makeRpcDeps([record], [nodes[0]!], { fetchImpl: nullFetch }).deps,
      );
      const res = await nullApp.request('/v1/rpc', { method: 'POST', headers, body });
      expect(res.status).toBe(status);
      expect(await res.text()).toBe('');
    }
    const fetch304 = vi.fn<typeof fetch>(async () => new Response(null, { status: 304 }));
    const app304 = createSharedRpcRoute(
      makeRpcDeps([record], [nodes[0]!], { fetchImpl: fetch304 }).deps,
    );
    expect((await app304.request('/v1/rpc', { method: 'POST', headers, body })).status).toBe(502);
  });

  it('passes upstream noid_rpc error codes (-32001/-32002/-32003/-32011/-32041) through verbatim without retry', async () => {
    const { record, secret } = makeKeyRecord();
    const nodes: SharedPoolNodeTarget[] = [
      { id: 'pool-1', url: 'http://172.18.0.11:9602/' },
      { id: 'pool-2', url: 'http://172.18.0.12:9602/' },
    ];
    const headers = {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
    };
    const body = '{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]}';

    const upstreamErrors = [
      { code: -32001, message: 'mining credential is restricted to getBlockTemplate and submitBlock' },
      { code: -32002, message: 'operator credential is restricted to the accounting and payout allowlist' },
      { code: -32003, message: 'RPC request is missing an authenticated access scope' },
      { code: -32011, message: 'InputLimitExceeded', data: { max_inputs: 16 } },
      {
        code: -32041,
        message: 'native planning State changed; prepare the operation again',
        data: { height: 12345, block_hash: BEST_HASH },
      },
    ];

    for (const err of upstreamErrors) {
      const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, error: err });
      const fetchImpl = vi.fn<typeof fetch>(
        async () =>
          new Response(raw, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      );
      const app = createSharedRpcRoute(makeRpcDeps([record], nodes, { fetchImpl }).deps);
      const res = await app.request('/v1/rpc', { method: 'POST', headers, body });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(raw);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('returns 503 -32097 when no healthy shared pool nodes are available', async () => {
    const { record, secret } = makeKeyRecord();
    const { deps, fetchImpl } = makeRpcDeps([record], []);
    const app = createSharedRpcRoute(deps);

    const res = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: '{"jsonrpc":"2.0","id":9,"method":"paranoid_getChainInfo","params":[]}',
    });

    expect(res.status).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      id: 9,
      error: {
        code: PYLON_RPC_ERROR_CODES.NODE_UNAVAILABLE,
        message: 'No healthy shared pool nodes available',
      },
    });
  });

  it('rejects oversized upstream response with 502 -32098', async () => {
    const { record, secret } = makeKeyRecord();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(makeChunkedStream(MAX_RPC_BODY_BYTES + 1), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const { deps } = makeRpcDeps([record], undefined, { fetchImpl });
    const app = createSharedRpcRoute(deps);

    const res = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: '{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]}',
    });

    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(
      PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR,
    );
  });
});

describe('shared pool & API key management routes', () => {
  function setupManagement(options: { rateLimit?: number } = {}) {
    const sharedKeysRepo = makeInMemoryKeysRepo();
    const sharedPool = makeRoundRobinPool(
      [{ id: 'shared-pool-1', url: 'http://172.18.0.10:9602/' }],
      { highestTip: 777 },
    );

    const userAuth: MiddlewareHandler<{ Variables: AuthVariables }> = async (c, next) => {
      const auth = c.req.header('authorization');
      if (auth === 'Bearer user-1-jwt') {
        c.set('user', { id: 'user-1', email: 'u1@example.com' });
        await next();
        return;
      }
      if (auth === 'Bearer user-2-jwt') {
        c.set('user', { id: 'user-2', email: 'u2@example.com' });
        await next();
        return;
      }
      return c.json({ error: 'Unauthorized' }, 401);
    };

    const app = new Hono();
    app.route(
      '/',
      createSharedPoolRoute({
        config: {
          allowedOrigins: [ALLOWED_ORIGIN],
          apiNodesRateLimitPerMin: options.rateLimit ?? 30,
        },
        sharedKeysRepo,
        sharedPool,
        userAuth,
        nodesRateLimiter: createRateLimiter({
          limit: options.rateLimit ?? 30,
          windowMs: 60_000,
          now: () => BASE_TIME_MS,
        }),
        getClientIp: () => '198.51.100.1',
      }),
    );

    return { app, sharedKeysRepo };
  }

  it('returns status, creates keys with one-time pyl_sk_ secret, omits keyHash on list, and scopes revoke to owner', async () => {
    const { app, sharedKeysRepo } = setupManagement();
    const u1 = {
      Authorization: 'Bearer user-1-jwt',
      'Content-Type': 'application/json',
      Origin: ALLOWED_ORIGIN,
    };
    const u2 = {
      Authorization: 'Bearer user-2-jwt',
      'Content-Type': 'application/json',
      Origin: ALLOWED_ORIGIN,
    };

    // Unauthenticated rejected
    expect((await app.request('/api/shared-pool/status')).status).toBe(401);

    // Disallowed origin rejected before auth on /api/shared-pool/status (console CORS stays locked)
    expect(
      (await app.request('/api/shared-pool/status', { headers: { Origin: 'https://evil.example' } }))
        .status,
    ).toBe(403);

    // OPTIONS preflight allows PATCH for console origin
    const preflightRes = await app.request('/api/shared-keys/some-id', {
      method: 'OPTIONS',
      headers: { Origin: ALLOWED_ORIGIN },
    });
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get('access-control-allow-methods')).toContain('PATCH');

    // Status
    const statusRes = await app.request('/api/shared-pool/status', { headers: u1 });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get('cache-control')).toBe('no-store');
    expect(statusRes.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    expect(await statusRes.json()).toMatchObject({
      status: 'healthy',
      healthyNodes: 1,
      totalNodes: 1,
      highestTip: 777,
    });

    // Label validation
    for (const badBody of ['{', '[]', JSON.stringify({ label: '   ' }), JSON.stringify({ label: 'x'.repeat(81) }), JSON.stringify({ label: 123 })]) {
      const badRes = await app.request('/api/shared-keys', {
        method: 'POST',
        headers: u1,
        body: badBody,
      });
      expect(badRes.status).toBe(400);
    }

    // Invalid allowedOrigins rejected on create
    for (const badOrigins of [
      ['*'],
      ['https://dapp.example/'],
      ['https://dapp.example/path'],
      'https://dapp.example',
    ]) {
      const badRes = await app.request('/api/shared-keys', {
        method: 'POST',
        headers: u1,
        body: JSON.stringify({ label: 'Bad Origins', allowedOrigins: badOrigins }),
      });
      expect(badRes.status).toBe(400);
    }

    // Create key with optional allowedOrigins
    const createRes = await app.request('/api/shared-keys', {
      method: 'POST',
      headers: u1,
      body: JSON.stringify({
        label: '  My Backend  ',
        allowedOrigins: ['https://DAPP.example'],
      }),
    });
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('cache-control')).toBe('no-store');
    const created = (await createRes.json()) as { key: SharedApiKeySummary; secret: string };
    expect(created.secret.startsWith(SHARED_API_KEY_PREFIX)).toBe(true);
    expect(created.key.label).toBe('My Backend');
    expect(created.key.keyPrefix).toBe(created.secret.slice(0, SHARED_API_KEY_PREFIX_VISIBLE_LEN));
    expect(created.key.rateLimitRpm).toBe(DEFAULT_SHARED_KEY_RATE_LIMIT_RPM);
    expect(created.key.allowedOrigins).toEqual(['https://dapp.example']);
    expect(created.key).not.toHaveProperty('keyHash');

    // Stored hash verifies against secret
    const stored = sharedKeysRepo.records.get(created.key.id)!;
    expect(stored.keyHash).toBe(hashToken(created.secret));
    expect(stored.keyHash).not.toBe(created.secret);

    // List omits keyHash and secret, includes allowedOrigins
    const listRes = await app.request('/api/shared-keys', { headers: u1 });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('cache-control')).toBe('no-store');
    const listed = (await listRes.json()) as { keys: Array<Record<string, unknown>> };
    expect(listed.keys).toHaveLength(1);
    expect(listed.keys[0]).not.toHaveProperty('keyHash');
    expect(listed.keys[0]).not.toHaveProperty('secret');
    expect(listed.keys[0]?.allowedOrigins).toEqual(['https://dapp.example']);

    // PATCH validation, cross-tenant 404, update, and clear
    expect(
      (
        await app.request(`/api/shared-keys/${created.key.id}`, {
          method: 'PATCH',
          headers: u2,
          body: JSON.stringify({ allowedOrigins: [] }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/shared-keys/${created.key.id}`, {
          method: 'PATCH',
          headers: u1,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request(`/api/shared-keys/${created.key.id}`, {
          method: 'PATCH',
          headers: u1,
          body: JSON.stringify({ allowedOrigins: ['*'] }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request(`/api/shared-keys/${created.key.id}`, {
          method: 'PATCH',
          headers: u1,
          body: JSON.stringify({ allowedOrigins: ['https://dapp.example/'] }),
        })
      ).status,
    ).toBe(400);
    const patchRes = await app.request(`/api/shared-keys/${created.key.id}`, {
      method: 'PATCH',
      headers: u1,
      body: JSON.stringify({ allowedOrigins: ['https://updated.example'] }),
    });
    expect(patchRes.status).toBe(200);
    expect(patchRes.headers.get('cache-control')).toBe('no-store');
    expect(
      ((await patchRes.json()) as { key: SharedApiKeySummary }).key.allowedOrigins,
    ).toEqual(['https://updated.example']);
    const clearRes = await app.request(`/api/shared-keys/${created.key.id}`, {
      method: 'PATCH',
      headers: u1,
      body: JSON.stringify({ allowedOrigins: [] }),
    });
    expect(clearRes.status).toBe(200);
    expect(
      ((await clearRes.json()) as { key: SharedApiKeySummary }).key.allowedOrigins,
    ).toEqual([]);

    // Another user cannot revoke it
    const otherRevoke = await app.request(`/api/shared-keys/${created.key.id}`, {
      method: 'DELETE',
      headers: u2,
    });
    expect(otherRevoke.status).toBe(404);

    // Owner revokes it
    const revokeRes = await app.request(`/api/shared-keys/${created.key.id}`, {
      method: 'DELETE',
      headers: u1,
    });
    expect(revokeRes.status).toBe(200);
    const revoked = (await revokeRes.json()) as RevokeSharedApiKeyResponse;
    expect(revoked.id).toBe(created.key.id);
    expect(revoked.revokedAt).toBeTruthy();

    // Revoked key cannot be patched
    expect(
      (
        await app.request(`/api/shared-keys/${created.key.id}`, {
          method: 'PATCH',
          headers: u1,
          body: JSON.stringify({ allowedOrigins: ['https://dapp.example'] }),
        })
      ).status,
    ).toBe(404);
  });

  it('does not double-count requests against nodesRateLimiter', async () => {
    const { app } = setupManagement({ rateLimit: 2 });
    const headers = { Authorization: 'Bearer user-1-jwt' };

    expect((await app.request('/api/shared-keys', { headers })).status).toBe(200);
    expect((await app.request('/api/shared-pool/status', { headers })).status).toBe(200);
    expect((await app.request('/api/shared-keys', { headers })).status).toBe(429);
  });

  it('rejects duplicate JSON object keys on /v1/rpc with 400 (-32600) and charges cost 1', async () => {
    const { record, secret } = makeKeyRecord();
    const { deps, fetchImpl } = makeRpcDeps([record]);
    const app = createSharedRpcRoute(deps);
    const res = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: '{"jsonrpc":"2.0","method":"stop","method":"paranoid_getChainInfo","params":[],"id":1}',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32600, data: { key: 'method' } },
      id: null,
    });
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('119');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('caps POST /api/shared-keys body at 64 KiB and rejects control/bidi chars while allowing printable HTML text', async () => {
    const { app } = setupManagement();
    const headers = { Authorization: 'Bearer user-1-jwt', 'Content-Type': 'application/json' };

    const huge = await app.request('/api/shared-keys', {
      method: 'POST',
      headers,
      body: JSON.stringify({ label: 'a'.repeat(70_000) }),
    });
    expect(huge.status).toBe(413);

    for (const badLabel of ['bad\u0000name', 'bad\u001fname', 'bad\u202ename', 'bad\u0085name']) {
      const res = await app.request('/api/shared-keys', {
        method: 'POST',
        headers,
        body: JSON.stringify({ label: badLabel }),
      });
      expect(res.status).toBe(400);
    }

    const htmlLabel = await app.request('/api/shared-keys', {
      method: 'POST',
      headers,
      body: JSON.stringify({ label: '<img src=x onerror=alert(1)>' }),
    });
    expect(htmlLabel.status).toBe(201);
    expect(((await htmlLabel.json()) as { key: { label: string } }).key.label).toBe(
      '<img src=x onerror=alert(1)>',
    );
  });

  it('rejects non-UUID and encoded traversal :id params on DELETE /api/shared-keys/:id with 404 before calling repo', async () => {
    const { app, sharedKeysRepo } = setupManagement();
    const revokeSpy = vi.spyOn(sharedKeysRepo, 'revokeByIdForUser');
    const headers = { Authorization: 'Bearer user-1-jwt' };

    for (const badId of ['%2e%2e%2faccount', '..%2faccount', 'not-a-uuid']) {
      const res = await app.request(`/api/shared-keys/${badId}`, {
        method: 'DELETE',
        headers,
      });
      expect(res.status, `expected 404 for ${badId}`).toBe(404);
      expect(await res.json()).toEqual({ error: 'API key not found' });
    }
    expect(revokeSpy).not.toHaveBeenCalled();
  });
});
