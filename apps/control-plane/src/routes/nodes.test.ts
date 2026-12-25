import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createNodesRepository, type NodesRepository } from '../db/nodes-repository.js';
import { createDockerClient, createNodeProvisionerService, type DockerRunner } from '../provisioner/index.js';
import { generateBearerToken, hashToken } from '../security/tokens.js';
import { createNodesRoute } from './nodes.js';

function makeTarStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function createHarness(options: {
  adminApiKey?: string;
  maxConcurrentNodes?: number;
  allowedOrigins?: readonly string[];
  apiNodesRateLimitPerMin?: number;
  apiCreateNodeRateLimitPerHour?: number;
  existingBackupPaths?: readonly string[];
  containerLogs?: { stdout: string; stderr?: string };
  now?: () => number;
  fetchImpl?: typeof fetch;
} = {}) {
  const repo = createNodesRepository(':memory:');
  const dockerCalls: Array<{ kind: 'exec' | 'spawn'; args: readonly string[] }> = [];
  let seq = 0;

  const runner: DockerRunner = {
    async exec(args) {
      dockerCalls.push({ kind: 'exec', args: [...args] });
      if (args[0] === 'network' && args[1] === 'inspect') {
        throw new Error('No such network');
      }
      if (args[0] === 'run') {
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
      if (args[0] === 'logs') {
        return {
          stdout: options.containerLogs?.stdout ?? '',
          stderr: options.containerLogs?.stderr ?? '',
        };
      }
      return { stdout: '', stderr: '' };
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

  const fetchImpl =
    options.fetchImpl ??
    vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'paranoid_getChainInfo') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { height: 420 } }));
      }
      if (body.method === 'paranoid_getPeerCount') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 5 }));
      }
      if (body.method === 'paranoid_getNodeStatus') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { synced: true } }));
      }
      if (body.method === 'paranoid_walletStatus') {
        return new Response(
          '{"jsonrpc":"2.0","id":1,"result":{"exists":true,"address":"o1statuswallet","balance_micronoid":18446744073709551615}}',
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
      parano1dMockImage: 'noid-cloud/parano1d-node:mock',
      parano1dMock: true,
      parano1dNetwork: 'mainnet',
      maxConcurrentNodes: options.maxConcurrentNodes ?? 5,
      defaultNodeTtlHours: 24,
      rpcGatewayPort: 9602,
      publicBaseUrl: 'https://noid.test',
      port: 8080,
    },
    repo,
    docker,
    fetchImpl,
    now: () => new Date(nowMs()),
  });

  const app = new Hono();
  app.route(
    '/',
    createNodesRoute({
      config: {
        allowedOrigins: options.allowedOrigins ?? ['http://127.0.0.1:5173'],
        adminApiKey: options.adminApiKey,
        defaultNodeTtlHours: 24,
        maxConcurrentNodes: options.maxConcurrentNodes ?? 5,
        apiNodesRateLimitPerMin: options.apiNodesRateLimitPerMin ?? 30,
        apiCreateNodeRateLimitPerHour: options.apiCreateNodeRateLimitPerHour ?? 5,
      },
      repo,
      provisioner,
      now: nowMs,
      getClientIp: (c) => c.req.header('x-test-ip') ?? '127.0.0.1',
    }),
  );

  return { app, repo, dockerCalls };
}

describe('/api/nodes routes', () => {
  let activeRepos: NodesRepository[] = [];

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

  it('handles CORS preflight OPTIONS on /api/nodes and /api/nodes/:id/*', async () => {
    const { app } = setup();

    const ok1 = await app.request('/api/nodes', {
      method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:5173' },
    });
    expect(ok1.status).toBe(204);
    expect(ok1.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
    expect(ok1.headers.get('access-control-allow-methods')).toContain('DELETE');
    expect(ok1.headers.get('access-control-allow-headers')).toContain('Authorization');
    expect(ok1.headers.get('vary')).toContain('Origin');

    const ok2 = await app.request('/api/nodes/node-1/status', {
      method: 'OPTIONS',
      headers: { Origin: 'http://127.0.0.1:5173' },
    });
    expect(ok2.status).toBe(204);

    const blocked = await app.request('/api/nodes/node-1/backup', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    expect(blocked.status).toBe(403);
  });

  it('creates a node when ADMIN_API_KEY is unset and returns 201 CreateNodeResponse', async () => {
    const { app, dockerCalls } = setup();

    const res = await app.request('/api/nodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173' },
      body: JSON.stringify({ ttlHours: 6 }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');

    const body = (await res.json()) as {
      nodeId: string;
      rpcUrl: string;
      token: string;
      expiresAt: string;
    };
    expect(body.nodeId).toBeTruthy();
    expect(body.rpcUrl).toBe(`https://noid.test/rpc/${body.nodeId}`);
    expect(body.token.length).toBeGreaterThanOrEqual(40);
    expect(body.expiresAt).toBe('2026-06-01T18:00:00.000Z');

    const createNetCall = dockerCalls.find(
      (c) => c.kind === 'exec' && c.args[0] === 'network' && c.args[1] === 'create',
    );
    expect(createNetCall?.args).not.toContain('--internal');

    const runCall = dockerCalls.find((c) => c.kind === 'exec' && c.args[0] === 'run');
    expect(runCall?.args).not.toContain('-p');
    expect(runCall?.args).not.toContain('--publish');
  });

  it('enforces ADMIN_API_KEY when configured', async () => {
    const { app } = setup({ adminApiKey: 'super-secret-admin-key' });

    const missing = await app.request('/api/nodes', { method: 'POST' });
    expect(missing.status).toBe(401);

    const wrong = await app.request('/api/nodes', {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-key' },
    });
    expect(wrong.status).toBe(401);

    const ok = await app.request('/api/nodes', {
      method: 'POST',
      headers: { Authorization: 'Bearer super-secret-admin-key' },
    });
    expect(ok.status).toBe(201);
  });

  it('validates ttlHours and request body', async () => {
    const { app } = setup({ apiCreateNodeRateLimitPerHour: 100 });

    for (const badBody of ['{not json', '[]', '{"ttlHours":0}', '{"ttlHours":73}', '{"ttlHours":1.5}', '{"ttlHours":"24"}', '{"ttlHours":null}']) {
      const res = await app.request('/api/nodes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: badBody,
      });
      expect(res.status, `expected 400 for body ${badBody}`).toBe(400);
    }

    const emptyOk = await app.request('/api/nodes', { method: 'POST' });
    expect(emptyOk.status).toBe(201);
  });

  it('returns 503 when capacity is full', async () => {
    const { app } = setup({ maxConcurrentNodes: 1 });

    const first = await app.request('/api/nodes', { method: 'POST' });
    expect(first.status).toBe(201);

    const second = await app.request('/api/nodes', { method: 'POST' });
    expect(second.status).toBe(503);
  });

  it('protects GET /api/nodes/:id/status with Bearer auth and handles 404 for unknown/destroyed/expired', async () => {
    const { app, repo } = setup();

    const createRes = await app.request('/api/nodes', { method: 'POST' });
    const { nodeId, token } = (await createRes.json()) as { nodeId: string; token: string };

    expect((await app.request(`/api/nodes/${nodeId}/status`)).status).toBe(401);
    expect(
      (
        await app.request(`/api/nodes/${nodeId}/status`, {
          headers: { Authorization: 'Bearer invalid-token' },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request('/api/nodes/nonexistent/status', {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(404);

    repo.recordRpcMetric(nodeId, false, '2026-06-01T12:00:01.000Z');
    repo.recordRpcMetric(nodeId, true, '2026-06-01T12:00:02.000Z');

    const ok = await app.request(`/api/nodes/${nodeId}/status`, {
      headers: { Authorization: `Bearer ${token}`, Origin: 'http://127.0.0.1:5173' },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
    expect(await ok.json()).toEqual({
      status: 'running',
      blockHeight: 420,
      peers: 5,
      synced: true,
      expiresAt: '2026-06-02T12:00:00.000Z',
      wallet: {
        address: 'o1statuswallet',
        balanceMicronoid: '18446744073709551615',
      },
      metrics: {
        totalRequests: 2,
        errorCount: 1,
        lastRequestAt: '2026-06-01T12:00:02.000Z',
      },
    });

    const expToken = generateBearerToken();
    repo.create({
      id: 'expired-node',
      containerId: 'cid-exp',
      volumeName: 'noid-node-expired-node',
      internalHost: '172.18.0.99',
      tokenHash: hashToken(expToken),
      status: 'running',
      expiresAt: '2026-05-01T00:00:00.000Z',
    });
    expect(
      (
        await app.request('/api/nodes/expired-node/status', {
          headers: { Authorization: `Bearer ${expToken}` },
        })
      ).status,
    ).toBe(404);
  });

  it('streams backup tarballs excluding keys by default and including . only when include_wallet=1', async () => {
    const { app, dockerCalls } = setup({ existingBackupPaths: ['wallet.receipts'] });

    const createRes = await app.request('/api/nodes', { method: 'POST' });
    const { nodeId, token } = (await createRes.json()) as { nodeId: string; token: string };

    expect((await app.request(`/api/nodes/${nodeId}/backup`)).status).toBe(401);

    const defRes = await app.request(`/api/nodes/${nodeId}/backup`, {
      headers: { Authorization: `Bearer ${token}`, Origin: 'http://127.0.0.1:5173' },
    });
    expect(defRes.status).toBe(200);
    expect(defRes.headers.get('content-type')).toBe('application/gzip');
    expect(defRes.headers.get('x-noid-backup-includes-wallet')).toBe('false');
    expect(defRes.headers.get('x-noid-backup-empty')).toBe('false');
    expect(defRes.headers.get('content-disposition')).toBe(
      `attachment; filename="noid-node-${nodeId}-backup.tar.gz"`,
    );
    expect(defRes.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
    expect(defRes.headers.get('access-control-expose-headers')).toContain('X-RateLimit-Reset');
    expect(defRes.headers.get('access-control-expose-headers')).toContain('X-Noid-Backup-Empty');
    expect(defRes.headers.get('x-ratelimit-limit')).toBe('30');
    expect(defRes.headers.get('x-ratelimit-reset')).toMatch(/^\d+$/);
    expect(await defRes.text()).toBe('state-backup-bytes');

    const defSpawn = dockerCalls.filter((c) => c.kind === 'spawn').at(-1);
    expect(defSpawn?.args.slice(2, 4)).toEqual(['sh', '-c']);
    expect(defSpawn?.args).not.toContain('--ignore-failed-read');
    expect(defSpawn?.args).not.toContain('wallet.key');
    expect(defSpawn?.args).not.toContain('p2p_identity.key');
    expect(defSpawn?.args).not.toContain('.');

    // Non-'1' values must fail closed.
    const strictRes = await app.request(`/api/nodes/${nodeId}/backup?include_wallet=true`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(strictRes.headers.get('x-noid-backup-includes-wallet')).toBe('false');
    expect(strictRes.headers.get('x-noid-backup-empty')).toBe('false');

    const fullRes = await app.request(`/api/nodes/${nodeId}/backup?include_wallet=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get('x-noid-backup-includes-wallet')).toBe('true');
    expect(fullRes.headers.get('x-noid-backup-empty')).toBe('false');
    expect(fullRes.headers.get('content-disposition')).toBe(
      `attachment; filename="noid-node-${nodeId}-full-backup.tar.gz"`,
    );
    expect(await fullRes.text()).toBe('full-backup-bytes');

    const fullSpawn = dockerCalls.filter((c) => c.kind === 'spawn').at(-1);
    expect(fullSpawn?.args).toContain('--exclude=./snapshot-header-staging');
    expect(fullSpawn?.args).toContain('--exclude=./snapshot-staging');
    expect(fullSpawn?.args).toContain('--exclude=./snapshot-exports');
    expect(fullSpawn?.args).toContain('--exclude=./mdbx.lck');
    expect(fullSpawn?.args).toContain('.');
  });

  it('sets X-Noid-Backup-Empty: true on default backup when no state paths exist', async () => {
    const { app } = setup({ existingBackupPaths: [] });

    const createRes = await app.request('/api/nodes', { method: 'POST' });
    const { nodeId, token } = (await createRes.json()) as { nodeId: string; token: string };

    const emptyRes = await app.request(`/api/nodes/${nodeId}/backup`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers.get('x-noid-backup-includes-wallet')).toBe('false');
    expect(emptyRes.headers.get('x-noid-backup-empty')).toBe('true');

    const fullRes = await app.request(`/api/nodes/${nodeId}/backup?include_wallet=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get('x-noid-backup-includes-wallet')).toBe('true');
    expect(fullRes.headers.get('x-noid-backup-empty')).toBe('false');
  });

  it('destroys node, removes container + volume, and returns 404 on repeat DELETE', async () => {
    const { app, repo, dockerCalls } = setup();

    const createRes = await app.request('/api/nodes', { method: 'POST' });
    const { nodeId, token } = (await createRes.json()) as { nodeId: string; token: string };

    expect((await app.request(`/api/nodes/${nodeId}`, { method: 'DELETE' })).status).toBe(401);

    const del = await app.request(`/api/nodes/${nodeId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ nodeId, status: 'destroyed' });
    expect(repo.findById(nodeId)?.status).toBe('destroyed');
    expect(dockerCalls.some((c) => c.args[0] === 'rm')).toBe(true);
    expect(dockerCalls.some((c) => c.args[0] === 'volume' && c.args[1] === 'rm')).toBe(true);

    const second = await app.request(`/api/nodes/${nodeId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(second.status).toBe(404);
  });

  it('enforces 5/hour rate limit on POST /api/nodes and 30/min limit on /api/nodes* without double-counting', async () => {
    const { app } = setup({
      maxConcurrentNodes: 100,
      apiCreateNodeRateLimitPerHour: 5,
      apiNodesRateLimitPerMin: 30,
    });

    for (let i = 0; i < 5; i += 1) {
      const res = await app.request('/api/nodes', {
        method: 'POST',
        headers: { 'x-test-ip': '10.0.0.1' },
      });
      expect(res.status).toBe(201);
    }

    const sixthCreate = await app.request('/api/nodes', {
      method: 'POST',
      headers: { 'x-test-ip': '10.0.0.1' },
    });
    expect(sixthCreate.status).toBe(429);
    expect(sixthCreate.headers.get('retry-after')).toBeTruthy();

    // Separate IP hits /api/nodes/unknown/status exactly 30 times; 31st is 429 (proves no double count).
    for (let i = 0; i < 30; i += 1) {
      const res = await app.request('/api/nodes/unknown/status', {
        headers: { Authorization: 'Bearer tok', 'x-test-ip': '10.0.0.2' },
      });
      expect(res.status).toBe(404);
    }
    const over30 = await app.request('/api/nodes/unknown/status', {
      headers: { Authorization: 'Bearer tok', 'x-test-ip': '10.0.0.2' },
    });
    expect(over30.status).toBe(429);
    expect(over30.headers.get('retry-after')).toBeTruthy();
  });

  it('rotates Bearer token immediately invalidating the previous token', async () => {
    const { app } = setup();

    const createRes = await app.request('/api/nodes', { method: 'POST' });
    const { nodeId, token: oldToken } = (await createRes.json()) as { nodeId: string; token: string };

    expect((await app.request(`/api/nodes/${nodeId}/rotate-token`, { method: 'POST' })).status).toBe(401);

    const rotateRes = await app.request(`/api/nodes/${nodeId}/rotate-token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oldToken}`, Origin: 'http://127.0.0.1:5173' },
    });
    expect(rotateRes.status).toBe(200);
    expect(rotateRes.headers.get('cache-control')).toBe('no-store');
    expect(rotateRes.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
    const { token: newToken } = (await rotateRes.json()) as { token: string };
    expect(newToken).not.toBe(oldToken);
    expect(newToken.length).toBeGreaterThanOrEqual(40);

    // Old token is immediately invalid.
    expect(
      (
        await app.request(`/api/nodes/${nodeId}/status`, {
          headers: { Authorization: `Bearer ${oldToken}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request(`/api/nodes/${nodeId}/rotate-token`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${oldToken}` },
        })
      ).status,
    ).toBe(401);

    // New token works.
    expect(
      (
        await app.request(`/api/nodes/${nodeId}/status`, {
          headers: { Authorization: `Bearer ${newToken}` },
        })
      ).status,
    ).toBe(200);
  });

  it('serves sanitized container logs as JSON or text/plain with tail validation and redaction', async () => {
    const blockHash = '860e7045a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c';
    const { app, dockerCalls } = setup({
      containerLogs: {
        stdout: `\x1b[32mbooted\x1b[0m tip=${blockHash}\n`,
        stderr: 'Authorization: Bearer supersecretvalue999\n',
      },
    });

    const createRes = await app.request('/api/nodes', { method: 'POST' });
    const { nodeId, token } = (await createRes.json()) as { nodeId: string; token: string };

    expect((await app.request(`/api/nodes/${nodeId}/logs`)).status).toBe(401);

    for (const badTail of ['0', '-5', 'abc', '1.5', '']) {
      const badRes = await app.request(`/api/nodes/${nodeId}/logs?tail=${encodeURIComponent(badTail)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(badRes.status, `expected 400 for tail=${badTail}`).toBe(400);
    }

    const jsonRes = await app.request(`/api/nodes/${nodeId}/logs?tail=999`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get('cache-control')).toBe('no-store');
    expect(await jsonRes.json()).toEqual({
      lines: [`booted tip=${blockHash}`, 'Authorization: Bearer [REDACTED]'],
      tail: 200,
      truncated: false,
    });
    expect(dockerCalls.filter((c) => c.args[0] === 'logs').at(-1)?.args.slice(0, 3)).toEqual([
      'logs',
      '--tail',
      '200',
    ]);

    const plainRes = await app.request(`/api/nodes/${nodeId}/logs`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'text/plain' },
    });
    expect(plainRes.status).toBe(200);
    expect(plainRes.headers.get('content-type')).toContain('text/plain');
    expect(await plainRes.text()).toBe(
      `booted tip=${blockHash}\nAuthorization: Bearer [REDACTED]`,
    );
    expect(dockerCalls.filter((c) => c.args[0] === 'logs').at(-1)?.args.slice(0, 3)).toEqual([
      'logs',
      '--tail',
      '101',
    ]);
  });

  it('redacts the caller node token when it appears verbatim in container logs', async () => {
    const { app, repo } = setup();
    const createRes = await app.request('/api/nodes', { method: 'POST' });
    const { nodeId, token } = (await createRes.json()) as { nodeId: string; token: string };

    // Swap in a second app instance sharing the node record where logs echo `token`.
    const leaking = setup({
      containerLogs: { stdout: `leaked ${token} here\n` },
    });
    leaking.repo.create({
      id: nodeId,
      containerId: 'cid-leak',
      volumeName: 'noid-node-leak',
      internalHost: '172.18.0.50',
      tokenHash: hashToken(token),
      status: 'running',
      expiresAt: '2026-06-02T12:00:00.000Z',
    });

    const res = await leaking.app.request(`/api/nodes/${nodeId}/logs`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { lines: string[] };
    expect(body.lines).toEqual(['leaked [REDACTED] here']);
    expect(repo.findById(nodeId)).not.toBeNull();
  });
});
