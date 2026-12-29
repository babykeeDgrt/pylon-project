import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono, type MiddlewareHandler } from 'hono';
import { createSqliteNodesRepository, type NodesStore } from '../db/index.js';
import type { AuthVariables } from '../middleware/auth.js';
import { createDockerClient, createNodeProvisionerService, type DockerRunner } from '../provisioner/index.js';
import { createCipher } from '../security/crypto.js';
import { createNodesRoute } from './nodes.js';

const TEST_MASTER_KEY = Buffer.alloc(32, 0x11);

function makeTarStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function createFakeUserAuth(): MiddlewareHandler<{ Variables: AuthVariables }> {
  const users = new Map([
    ['token-alice', { id: 'user-alice', email: 'alice@example.com' }],
    ['token-bob', { id: 'user-bob', email: 'bob@example.com' }],
  ]);

  return async (c, next) => {
    const auth = c.req.header('authorization') ?? '';
    const match = /^Bearer (\S+)$/i.exec(auth);
    const user = match ? users.get(match[1]!) : undefined;
    if (!user) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    c.set('user', user);
    await next();
  };
}

function createHarness(options: {
  maxConcurrentNodes?: number;
  allowedOrigins?: readonly string[];
  apiNodesRateLimitPerMin?: number;
  apiCreateNodeRateLimitPerHour?: number;
  existingBackupPaths?: readonly string[];
  containerLogs?: { stdout: string; stderr?: string };
  now?: () => number;
} = {}) {
  const cipher = createCipher(TEST_MASTER_KEY);
  const { repo } = createSqliteNodesRepository(':memory:', cipher);
  const dockerCalls: Array<{ kind: 'exec' | 'spawn'; args: readonly string[] }> = [];
  let seq = 0;

  const runner: DockerRunner = {
    async exec(args) {
      dockerCalls.push({ kind: 'exec', args: [...args] });
      if (args[0] === 'network' && args[1] === 'inspect') {
        throw new Error('No such network');
      }
      if (args[0] === 'run' && args.includes('--detach')) {
        seq += 1;
        return { stdout: `cid-${seq}\n`, stderr: '' };
      }
      if (args[0] === 'inspect') {
        return {
          stdout: JSON.stringify([
            {
              State: { Running: true, Status: 'running' },
              NetworkSettings: { Networks: { 'noid-cloud-net': { IPAddress: '172.18.0.15' } } },
            },
          ]),
          stderr: '',
        };
      }
      if (args[0] === 'exec' && args[2] === 'sh') {
        const paths = options.existingBackupPaths ?? [];
        return { stdout: paths.length > 0 ? `${paths.join('\n')}\n` : '', stderr: '' };
      }
      if (args[0] === 'run' && args.includes('--entrypoint') && args.includes('sh')) {
        const paths = options.existingBackupPaths ?? [];
        return { stdout: paths.length > 0 ? `${paths.join('\n')}\n` : '', stderr: '' };
      }
      if (args[0] === 'logs') {
        return {
          stdout: options.containerLogs?.stdout ?? '',
          stderr: options.containerLogs?.stderr ?? '',
        };
      }
      return { stdout: '', stderr: '' };
    },
    async execBuffer() {
      const err = new Error('exited with code 44');
      (err as { exitCode?: number }).exitCode = 44;
      throw err;
    },
    spawn(args) {
      dockerCalls.push({ kind: 'spawn', args: [...args] });
      const content = args.includes('.') ? 'full-backup-bytes' : 'state-backup-bytes';
      return {
        stream: makeTarStream(content),
        done: Promise.resolve(),
        kill: vi.fn(),
      };
    },
  };

  const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { method: string };
    if (body.method === 'paranoid_getChainInfo') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            height: 420,
            best_hash: 'b'.repeat(64),
            difficulty_target: '0'.repeat(64),
            active_slot_count: 64,
            log_slots: 6,
            circulating_supply_micronoid: '500000000',
          },
        }),
      );
    }
    if (body.method === 'paranoid_getPeerCount') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 5 }));
    }
    if (body.method === 'paranoid_getNodeStatus') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            testnet: false,
            synced: true,
            sync_stage: 'tip',
            mining: false,
            mining_ready: false,
            mining_confirmed_peers: 5,
            mining_required_peers: 2,
            isolated_mining: false,
            backend: 'native',
            available_threads: 4,
            worker_threads: 2,
            p2p_healthy: true,
            p2p_heartbeat_age_ms: 80,
            p2p_connected_peers: 5,
            p2p_dispatchable_peers: 5,
            p2p_relay_reservations: 0,
            p2p_control_queue: 0,
            p2p_header_queue: 0,
            p2p_data_queue: 0,
            p2p_pending_requests: 0,
          },
        }),
      );
    }
    if (body.method === 'paranoid_walletStatus') {
      return new Response(
        '{"jsonrpc":"2.0","id":1,"result":{"exists":true,"address":"o1statuswallet","active_index":0,"balance_micronoid":18446744073709551615,"balance_noid":18446744073709.55,"utxo_count":2,"address_count":1}}',
      );
    }
    return new Response('', { status: 404 });
  });

  const nowMs = options.now ?? (() => Date.parse('2026-06-01T12:00:00.000Z'));
  const docker = createDockerClient(runner);
  const provisioner = createNodeProvisionerService({
    config: {
      dockerNetwork: 'noid-cloud-net',
      parano1dImage: 'noid-cloud/parano1d-node:local',
      parano1dNetwork: 'mainnet',
      maxConcurrentNodes: options.maxConcurrentNodes ?? 5,
      paidPeriodDays: 30,
      rpcGatewayPort: 9602,
      publicBaseUrl: 'https://noid.test',
      port: 8080,
    },
    repo,
    docker,
    cipher,
    fetchImpl,
    now: () => new Date(nowMs()),
  });

  const app = new Hono();
  app.route(
    '/',
    createNodesRoute({
      config: {
        allowedOrigins: options.allowedOrigins ?? ['http://127.0.0.1:5173'],
        maxConcurrentNodes: options.maxConcurrentNodes ?? 5,
        apiNodesRateLimitPerMin: options.apiNodesRateLimitPerMin ?? 30,
        apiCreateNodeRateLimitPerHour: options.apiCreateNodeRateLimitPerHour ?? 5,
        publicBaseUrl: 'https://noid.test',
        port: 8080,
      },
      repo,
      provisioner,
      userAuth: createFakeUserAuth(),
      now: nowMs,
      getClientIp: (c) => c.req.header('x-test-ip') ?? '127.0.0.1',
    }),
  );

  return { app, repo, provisioner, dockerCalls };
}

describe('/api/nodes routes (user-authenticated multi-tenant)', () => {
  let activeRepos: NodesStore[] = [];

  beforeEach(() => {
    activeRepos = [];
  });

  afterEach(() => {
    for (const r of activeRepos) {
      r.close();
    }
  });

  function setup(opts?: Parameters<typeof createHarness>[0]) {
    const h = createHarness(opts);
    activeRepos.push(h.repo);
    return h;
  }

  it('handles CORS preflight OPTIONS without requiring auth', async () => {
    const { app } = setup();

    const ok = await app.request('/api/nodes/node-1/status', {
      method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:5173' },
    });
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
    expect(ok.headers.get('access-control-allow-methods')).toContain('PATCH');

    const blocked = await app.request('/api/nodes/node-1/backup', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    expect(blocked.status).toBe(403);
  });

  it('requires user authentication on all /api/nodes* endpoints', async () => {
    const { app } = setup();
    expect((await app.request('/api/nodes/current')).status).toBe(401);
    expect((await app.request('/api/nodes', { method: 'POST' })).status).toBe(401);
    expect((await app.request('/api/nodes/abc/status')).status).toBe(401);
    expect((await app.request('/api/nodes/abc/backup')).status).toBe(401);
    expect((await app.request('/api/nodes/abc', { method: 'DELETE' })).status).toBe(401);
  });

  it('creates one live dedicated node per user, returns 409 on duplicate, and enforces tenant isolation (404)', async () => {
    const { app, repo } = setup();
    const alice = { Authorization: 'Bearer token-alice', 'Content-Type': 'application/json' };
    const bob = { Authorization: 'Bearer token-bob', 'Content-Type': 'application/json' };

    const emptyCurrent = await app.request('/api/nodes/current', { headers: alice });
    expect(emptyCurrent.status).toBe(200);
    expect(await emptyCurrent.json()).toEqual({ node: null });

    const createRes = await app.request('/api/nodes', {
      method: 'POST',
      headers: { ...alice, Origin: 'http://127.0.0.1:5173' },
      body: JSON.stringify({ plan: 'dedicated', label: 'Alice Node' }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      nodeId: string;
      rpcUrl: string;
      token: string;
      status: string;
      plan: string;
      paidUntil: string;
      suspendedAt: string | null;
    };
    expect(created.status).toBe('active');
    expect(created.plan).toBe('dedicated');
    expect(created.suspendedAt).toBeNull();
    expect(created.paidUntil).toBe('2026-07-01T12:00:00.000Z');

    // Duplicate deploy by Alice -> 409 Conflict
    const dupRes = await app.request('/api/nodes', { method: 'POST', headers: alice });
    expect(dupRes.status).toBe(409);

    // GET /api/nodes/current returns safe PublicNodeSummary (no secrets/internal fields)
    const currentRes = await app.request('/api/nodes/current', { headers: alice });
    const currentRaw = await currentRes.text();
    expect(currentRaw).not.toContain('tokenHash');
    expect(currentRaw).not.toContain('encryptedMeta');
    expect(currentRaw).not.toContain('internalHost');
    expect(currentRaw).not.toContain('volumeName');
    expect(currentRaw).not.toContain('containerId');

    // Bob MUST get 404 on every endpoint targeting Alice's node (never leak existence)
    expect((await app.request(`/api/nodes/${created.nodeId}/status`, { headers: bob })).status).toBe(404);
    expect(
      (await app.request(`/api/nodes/${created.nodeId}/rotate-token`, { method: 'POST', headers: bob })).status,
    ).toBe(404);
    expect((await app.request(`/api/nodes/${created.nodeId}/logs`, { headers: bob })).status).toBe(404);
    expect((await app.request(`/api/nodes/${created.nodeId}/backup`, { headers: bob })).status).toBe(404);
    expect(
      (await app.request(`/api/nodes/${created.nodeId}`, { method: 'DELETE', headers: bob })).status,
    ).toBe(404);

    // Alice deletes node -> can deploy again
    const delRes = await app.request(`/api/nodes/${created.nodeId}`, {
      method: 'DELETE',
      headers: alice,
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ nodeId: created.nodeId, status: 'deleted' });
    expect((await repo.findById(created.nodeId))?.status).toBe('deleted');

    const redeploy = await app.request('/api/nodes', { method: 'POST', headers: alice });
    expect(redeploy.status).toBe(201);
  });

  it('allows status and backup while suspended, rejects rotate-token (402) and logs (503)', async () => {
    const { app, provisioner } = setup({ existingBackupPaths: ['wallet.receipts'] });
    const alice = { Authorization: 'Bearer token-alice' };

    const createRes = await app.request('/api/nodes', { method: 'POST', headers: alice });
    const { nodeId } = (await createRes.json()) as { nodeId: string };

    await provisioner.suspendNode(nodeId, { forceNow: true });

    const statusRes = await app.request(`/api/nodes/${nodeId}/status`, { headers: alice });
    expect(statusRes.status).toBe(200);
    expect((await statusRes.json()) as { status: string }).toMatchObject({ status: 'suspended' });

    const rotateRes = await app.request(`/api/nodes/${nodeId}/rotate-token`, {
      method: 'POST',
      headers: alice,
    });
    expect(rotateRes.status).toBe(402);

    const logsRes = await app.request(`/api/nodes/${nodeId}/logs`, { headers: alice });
    expect(logsRes.status).toBe(503);

    const backupRes = await app.request(`/api/nodes/${nodeId}/backup`, { headers: alice });
    expect(backupRes.status).toBe(200);
    expect(backupRes.headers.get('content-type')).toBe('application/gzip');
    expect(backupRes.headers.get('x-noid-backup-empty')).toBe('false');
  });

  it('validates create body, capacity limit (503), and returns sanitized logs', async () => {
    const { app } = setup({
      maxConcurrentNodes: 1,
      containerLogs: { stdout: 'hello\nAuthorization: Bearer secret\n' },
    });
    const alice = { Authorization: 'Bearer token-alice', 'Content-Type': 'application/json' };
    const bob = { Authorization: 'Bearer token-bob', 'Content-Type': 'application/json' };

    expect(
      (await app.request('/api/nodes', { method: 'POST', headers: alice, body: '{bad' })).status,
    ).toBe(400);
    expect(
      (await app.request('/api/nodes', { method: 'POST', headers: alice, body: '{"plan":"enterprise"}' })).status,
    ).toBe(400);

    const first = await app.request('/api/nodes', { method: 'POST', headers: alice });
    expect(first.status).toBe(201);
    const { nodeId } = (await first.json()) as { nodeId: string };

    // Bob hits capacity cap
    expect((await app.request('/api/nodes', { method: 'POST', headers: bob })).status).toBe(503);

    const logsRes = await app.request(`/api/nodes/${nodeId}/logs?tail=10`, { headers: alice });
    expect(logsRes.status).toBe(200);
    expect((await logsRes.json()) as { lines: string[] }).toMatchObject({
      lines: ['hello', 'Authorization: Bearer [REDACTED]'],
    });
  });

  it('enforces 30/min limit on /api/nodes* without double-counting', async () => {
    const { app } = setup({ apiNodesRateLimitPerMin: 30 });
    for (let i = 0; i < 30; i += 1) {
      const res = await app.request('/api/nodes/unknown/status', {
        headers: { Authorization: 'Bearer token-alice', 'x-test-ip': '10.0.0.9' },
      });
      expect(res.status).toBe(404);
    }
    const over = await app.request('/api/nodes/unknown/status', {
      headers: { Authorization: 'Bearer token-alice', 'x-test-ip': '10.0.0.9' },
    });
    expect(over.status).toBe(429);
  });

  it('sets Cache-Control: no-store on POST /api/nodes, caps body at 64 KiB, and validates label control/bidi chars', async () => {
    const { app } = setup();
    const alice = { Authorization: 'Bearer token-alice', 'Content-Type': 'application/json' };

    const huge = await app.request('/api/nodes', {
      method: 'POST',
      headers: alice,
      body: JSON.stringify({ label: 'x'.repeat(70_000) }),
    });
    expect(huge.status).toBe(413);

    for (const badLabel of ['bad\u0007', 'bad\u202e', 'bad\u007f']) {
      const res = await app.request('/api/nodes', {
        method: 'POST',
        headers: alice,
        body: JSON.stringify({ label: badLabel }),
      });
      expect(res.status).toBe(400);
    }

    const created = await app.request('/api/nodes', {
      method: 'POST',
      headers: alice,
      body: JSON.stringify({ label: '<img src=x onerror=alert(1)>' }),
    });
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');
  });

  it('rejects rotate-token with 402 when paidUntil is expired and parses include_wallet strictly', async () => {
    const { app, repo } = setup({ existingBackupPaths: ['wallet.receipts'] });
    const alice = { Authorization: 'Bearer token-alice' };

    const createRes = await app.request('/api/nodes', { method: 'POST', headers: alice });
    const { nodeId } = (await createRes.json()) as { nodeId: string };

    // Strict include_wallet parsing
    expect((await app.request(`/api/nodes/${nodeId}/backup?include_wallet=true`, { headers: alice })).headers.get('x-noid-backup-includes-wallet')).toBe('true');
    expect((await app.request(`/api/nodes/${nodeId}/backup?include_wallet=false`, { headers: alice })).headers.get('x-noid-backup-includes-wallet')).toBe('false');
    expect((await app.request(`/api/nodes/${nodeId}/backup?include_wallet=0`, { headers: alice })).headers.get('x-noid-backup-includes-wallet')).toBe('false');
    expect((await app.request(`/api/nodes/${nodeId}/backup?include_wallet=1`, { headers: alice })).headers.get('x-noid-backup-includes-wallet')).toBe('true');
    expect((await app.request(`/api/nodes/${nodeId}/backup?include_wallet=yes`, { headers: alice })).status).toBe(400);

    // Expired paidUntil rejects rotate-token with 402
    await repo.updateStatus(nodeId, 'active', { paidUntil: '2026-01-01T00:00:00.000Z' });
    const rotateRes = await app.request(`/api/nodes/${nodeId}/rotate-token`, {
      method: 'POST',
      headers: alice,
    });
    expect(rotateRes.status).toBe(402);
  });

  it('rejects non-UUID and encoded traversal :id params with 404 before calling repo.findById', async () => {
    const { app, repo } = setup();
    const findByIdSpy = vi.spyOn(repo, 'findById');
    const alice = { Authorization: 'Bearer token-alice' };

    for (const badId of ['%2e%2e%2faccount', '..%2faccount', 'not-a-uuid']) {
      for (const req of [
        { path: `/api/nodes/${badId}/status`, method: 'GET' },
        { path: `/api/nodes/${badId}/logs`, method: 'GET' },
        { path: `/api/nodes/${badId}/backup`, method: 'GET' },
        { path: `/api/nodes/${badId}/rotate-token`, method: 'POST' },
        { path: `/api/nodes/${badId}/origins`, method: 'PATCH' },
        { path: `/api/nodes/${badId}`, method: 'DELETE' },
      ]) {
        const res = await app.request(req.path, { method: req.method, headers: alice });
        expect(res.status, `expected 404 for ${req.method} ${req.path}`).toBe(404);
        expect(await res.json()).toEqual({ error: 'Node not found' });
      }
    }
    expect(findByIdSpy).not.toHaveBeenCalled();
  });

  it('updates and clears node allowedOrigins via PATCH /api/nodes/:id/origins with validation and ownership checks', async () => {
    const { app, repo } = setup();
    const alice = { Authorization: 'Bearer token-alice', 'Content-Type': 'application/json' };
    const bob = { Authorization: 'Bearer token-bob', 'Content-Type': 'application/json' };

    const createRes = await app.request('/api/nodes', { method: 'POST', headers: alice });
    const { nodeId } = (await createRes.json()) as { nodeId: string };

    // Initial summary includes allowedOrigins: []
    const currentInitial = (await (
      await app.request('/api/nodes/current', { headers: alice })
    ).json()) as { node: { allowedOrigins: string[] } };
    expect(currentInitial.node.allowedOrigins).toEqual([]);

    // Unauthenticated & cross-tenant rejected
    expect(
      (
        await app.request(`/api/nodes/${nodeId}/origins`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ allowedOrigins: ['https://dapp.example'] }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request(`/api/nodes/${nodeId}/origins`, {
          method: 'PATCH',
          headers: bob,
          body: JSON.stringify({ allowedOrigins: ['https://dapp.example'] }),
        })
      ).status,
    ).toBe(404);

    // Invalid payloads rejected with 400
    for (const badBody of [
      '{bad',
      '[]',
      JSON.stringify({}),
      JSON.stringify({ allowedOrigins: ['*'] }),
      JSON.stringify({ allowedOrigins: ['https://dapp.example/'] }),
      JSON.stringify({ allowedOrigins: ['https://dapp.example/path'] }),
      JSON.stringify({ allowedOrigins: 'https://dapp.example' }),
    ]) {
      const badRes = await app.request(`/api/nodes/${nodeId}/origins`, {
        method: 'PATCH',
        headers: alice,
        body: badBody,
      });
      expect(badRes.status).toBe(400);
    }

    // Valid update normalizes host casing and persists
    const patchRes = await app.request(`/api/nodes/${nodeId}/origins`, {
      method: 'PATCH',
      headers: alice,
      body: JSON.stringify({ allowedOrigins: ['https://DAPP.example'] }),
    });
    expect(patchRes.status).toBe(200);
    expect(patchRes.headers.get('cache-control')).toBe('no-store');
    const patched = (await patchRes.json()) as { node: { nodeId: string; allowedOrigins: string[] } };
    expect(patched.node.nodeId).toBe(nodeId);
    expect(patched.node.allowedOrigins).toEqual(['https://dapp.example']);
    expect((await repo.findById(nodeId))?.allowedOrigins).toEqual(['https://dapp.example']);

    // Clearing back to empty array allows any origin
    const clearRes = await app.request(`/api/nodes/${nodeId}/origins`, {
      method: 'PATCH',
      headers: alice,
      body: JSON.stringify({ allowedOrigins: [] }),
    });
    expect(clearRes.status).toBe(200);
    expect(((await clearRes.json()) as { node: { allowedOrigins: string[] } }).node.allowedOrigins).toEqual([]);

    // Deleted node returns 404
    await repo.markDeleted(nodeId);
    expect(
      (
        await app.request(`/api/nodes/${nodeId}/origins`, {
          method: 'PATCH',
          headers: alice,
          body: JSON.stringify({ allowedOrigins: [] }),
        })
      ).status,
    ).toBe(404);
  });
});
