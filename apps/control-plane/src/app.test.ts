import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HealthResponse } from '@noid-cloud/shared';
import { createApp, createFullApp } from './app.js';
import { loadConfig } from './config.js';
import {
  LocalAuthStore,
  createSqliteNodesRepository,
  createSqliteSharedApiKeysRepository,
  type NodesStore,
  type SharedApiKeysStore,
} from './db/index.js';
import { createLocalTokenVerifier, createUserAuthMiddleware } from './middleware/index.js';
import { createCipher, hashToken, type HardwareCheckResult } from './security/index.js';
import type { SharedPoolRouter } from './shared-pool/index.js';

const TEST_MASTER_KEY_HEX = '11'.repeat(32);

describe('control-plane app & /health', () => {
  const repos: NodesStore[] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) {
      repo.close();
    }
  });

  function setup(hardwareCheck: HardwareCheckResult | null = null) {
    const config = loadConfig({
      AUTH_MODE: 'local-test',
      ENCRYPTION_MASTER_KEY: TEST_MASTER_KEY_HEX,
      MAX_CONCURRENT_NODES: '5',
      ADMIN_API_KEY: 'super-secret-admin-key',
    });
    const cipher = createCipher(config.encryptionMasterKey);
    const { repo } = createSqliteNodesRepository(':memory:', cipher);
    repos.push(repo);
    const app = createApp({ config, repo, hardwareCheck });
    return { app, repo, config };
  }

  it('reports ok when db is healthy and hardware check passed', async () => {
    const { app, repo } = setup({
      status: 'pass',
      supported: true,
      message: 'Hardware check passed (NODE READY)',
      checkedAt: '2026-12-25T08:00:00.000Z',
    });

    const secretHash = hashToken('plain-bearer-token');
    await repo.create({
      id: 'n1',
      userId: 'u1',
      volumeName: 'v1',
      tokenHash: secretHash,
      status: 'active',
      paidUntil: '2027-01-25T08:00:00.000Z',
    });
    await repo.create({
      id: 'n2',
      userId: 'u2',
      volumeName: 'v2',
      tokenHash: secretHash,
      status: 'provisioning',
      paidUntil: '2027-01-25T08:00:00.000Z',
    });
    await repo.create({
      id: 'n3',
      userId: 'u3',
      volumeName: 'v3',
      tokenHash: secretHash,
      status: 'deleted',
      paidUntil: '2027-01-25T08:00:00.000Z',
    });

    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain('super-secret-admin-key');
    expect(raw).not.toContain(secretHash);

    expect(JSON.parse(raw) as HealthResponse).toEqual({
      status: 'ok',
      db: 'ok',
      activeNodes: 2,
      maxNodes: 5,
      hardwareCheck: 'pass',
      hardwareCheckMessage: 'Hardware check passed (NODE READY)',
    });
  });

  it('reports db error with HTTP 503 when database is closed', async () => {
    const { app, repo } = setup({
      status: 'pass',
      supported: true,
      message: 'Hardware check passed',
      checkedAt: '2026-12-25T08:00:00.000Z',
    });
    repo.close();

    const res = await app.request('/health');
    expect(res.status).toBe(503);
    const body = (await res.json()) as HealthResponse;
    expect(body.db).toBe('error');
    expect(body.status).toBe('degraded');
  });

  it('supports dynamic mountRoutes hook and sanitizes unhandled errors', async () => {
    const { app, config } = setup();
    const customApp = createApp({
      config,
      repo: repos[repos.length - 1]!,
      mountRoutes(instance) {
        instance.get('/boom', () => {
          throw new Error('sensitive internal details');
        });
      },
    });
    expect(app).toBeDefined();
    const boomRes = await customApp.request('/boom');
    expect(boomRes.status).toBe(500);
    const text = await boomRes.text();
    expect(text).not.toContain('sensitive internal details');
  });
});

describe('createFullApp integration', () => {
  const repos: NodesStore[] = [];
  const sharedRepos: SharedApiKeysStore[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const sharedRepo of sharedRepos.splice(0)) {
      sharedRepo.close();
    }
    for (const repo of repos.splice(0)) {
      repo.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupFull(
    options: { hardwareCheck?: HardwareCheckResult | null; includeSharedPool?: boolean } = {},
  ) {
    const staticDir = mkdtempSync(join(tmpdir(), 'noid-full-app-'));
    tempDirs.push(staticDir);
    mkdirSync(join(staticDir, '_app', 'immutable'), { recursive: true });
    writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>NOID UI</body></html>');
    writeFileSync(join(staticDir, '_app', 'immutable', 'main.js'), 'console.log("ok")');

    const config = loadConfig({
      AUTH_MODE: 'local-test',
      ENCRYPTION_MASTER_KEY: TEST_MASTER_KEY_HEX,
      ADMIN_API_KEY: 'admin-int-key',
      ALLOWED_ORIGINS: 'https://clause.example.com',
      MAX_CONCURRENT_NODES: '5',
      STATIC_DIR: staticDir,
    });

    const cipher = createCipher(config.encryptionMasterKey);
    const { repo, db } = createSqliteNodesRepository(':memory:', cipher);
    repos.push(repo);
    const localAuth = new LocalAuthStore(db);
    const userAuth = createUserAuthMiddleware(createLocalTokenVerifier(localAuth));

    const rpcToken = 'test-node-rpc-token';
    const tokenHash = hashToken(rpcToken);
    const provisioner = {
      createNode: vi.fn(async (userId: string) => {
        const paidUntil = new Date(Date.now() + 30 * 86_400_000).toISOString();
        const createdAt = new Date().toISOString();
        const nodeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
        await repo.create({
          id: nodeId,
          userId,
          volumeName: `noid-vol-${nodeId}`,
          containerId: 'cid-int-1',
          internalHost: '172.18.0.5',
          rpcPort: 9602,
          tokenHash,
          status: 'active',
          plan: 'dedicated',
          paidUntil,
          suspendedAt: null,
        });
        return {
          nodeId,
          rpcUrl: `http://127.0.0.1:8080/rpc/${nodeId}`,
          token: rpcToken,
          status: 'active' as const,
          plan: 'dedicated' as const,
          paidUntil,
          suspendedAt: null,
          createdAt,
        };
      }),
      getStatus: vi.fn(async () => ({
        status: 'active' as const,
        plan: 'dedicated' as const,
        blockHeight: 42,
        peers: 3,
        synced: true,
        paidUntil: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        suspendedAt: null,
      })),
      openBackupStream: vi.fn(async () => {
        throw new Error('not needed');
      }),
      deleteNode: vi.fn(async (nodeId: string) => repo.markDeleted(nodeId)),
      suspendNode: vi.fn(async (nodeId: string) => {
        const nowIso = new Date().toISOString();
        await repo.updateStatus(nodeId, 'suspended', { suspendedAt: nowIso, paidUntil: nowIso });
        return { nodeId, status: 'suspended' as const, paidUntil: nowIso, suspendedAt: nowIso };
      }),
      extendAndReactivateNode: vi.fn(async (nodeId: string) => {
        const paidUntil = new Date(Date.now() + 30 * 86_400_000).toISOString();
        await repo.updateStatus(nodeId, 'active', { suspendedAt: null, paidUntil });
        return { nodeId, status: 'active' as const, paidUntil, suspendedAt: null };
      }),
    };

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(
        `{"jsonrpc":"2.0","id":1,"result":{"height":18446744073709551615,"best_hash":"${'a'.repeat(64)}","difficulty_target":"${'0'.repeat(64)}","active_slot_count":1024,"log_slots":10,"circulating_supply_micronoid":"250000000"}}`,
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    });

    const sharedKeysRepo = options.includeSharedPool
      ? createSqliteSharedApiKeysRepository(db)
      : undefined;
    if (sharedKeysRepo) {
      sharedRepos.push(sharedKeysRepo);
    }
    const sharedPool: SharedPoolRouter | undefined = options.includeSharedPool
      ? {
          getStatus: () => ({
            status: 'healthy',
            healthyNodes: 1,
            totalNodes: 1,
            highestTip: 420,
            lastPolledAt: '2026-12-26T12:00:00.000Z',
          }),
          getRoutableNodes: (excludeIds) => {
            const node = { id: 'shared-pool-1', url: 'http://172.18.0.20:9602/' };
            return excludeIds?.has(node.id) ? [] : [node];
          },
        }
      : undefined;

    const app = createFullApp({
      config,
      repo,
      provisioner,
      userAuth,
      localAuth,
      sharedKeysRepo,
      sharedPool,
      hardwareCheck: options.hardwareCheck ?? {
        status: 'pass',
        supported: true,
        message: 'Hardware check passed (NODE READY)',
        checkedAt: '2026-12-25T08:00:00.000Z',
      },
      fetchImpl,
    });

    return { app, repo, sharedKeysRepo, provisioner, fetchImpl, rpcToken };
  }

  it('wires /health, /api/config, /api/auth/*, /api/account, /api/nodes, /api/admin/*, /rpc/:nodeId, and static serving', async () => {
    const { app, fetchImpl, rpcToken } = setupFull();

    // 1. Public config
    const cfgRes = await app.request('/api/config');
    expect(cfgRes.status).toBe(200);
    const cfgBody = await cfgRes.text();
    expect(cfgBody).not.toContain(TEST_MASTER_KEY_HEX);
    expect(cfgBody).not.toContain('admin-int-key');

    // 2. Register local-test user
    const regRes = await app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://clause.example.com' },
      body: JSON.stringify({ email: 'dev@example.com', password: 'Password123!' }),
    });
    expect(regRes.status).toBe(201);
    const { accessToken } = (await regRes.json()) as { accessToken: string };
    const userHeaders = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Origin: 'https://clause.example.com',
    };

    // 3. Create node
    const createRes = await app.request('/api/nodes', {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({ plan: 'dedicated' }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { nodeId: string };

    // 4. Account endpoint shows node
    const acctRes = await app.request('/api/account', { headers: userHeaders });
    expect(acctRes.status).toBe(200);
    expect(((await acctRes.json()) as { node: { nodeId: string } }).node.nodeId).toBe(
      created.nodeId,
    );

    // 5. RPC proxy works when active
    const rpcRes = await app.request(`/rpc/${created.nodeId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://clause.example.com',
        Authorization: `Bearer ${rpcToken}`,
      },
      body: '{"jsonrpc":"2.0","id":1,"method":"paranoid_getContractProtocol","params":[]}',
    });
    expect(rpcRes.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // 6. Admin suspend -> RPC returns 402
    const suspRes = await app.request(`/api/admin/nodes/${created.nodeId}/suspend`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-int-key' },
    });
    expect(suspRes.status).toBe(200);

    const rpc402 = await app.request(`/rpc/${created.nodeId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${rpcToken}`,
      },
      body: '{"jsonrpc":"2.0","id":1,"method":"paranoid_getContractProtocol","params":[]}',
    });
    expect(rpc402.status).toBe(402);

    // 7. Unknown API route returns JSON 404 (not index.html)
    const api404 = await app.request('/api/unknown');
    expect(api404.status).toBe(404);
    expect(api404.headers.get('content-type')).toContain('application/json');

    // 8. Static UI
    expect((await app.request('/')).status).toBe(200);
  });

  it('blocks POST /api/nodes with 503 when hardware check failed', async () => {
    const { app, provisioner } = setupFull({
      hardwareCheck: {
        status: 'fail',
        supported: false,
        message: 'Missing PCLMULQDQ',
        checkedAt: '2026-12-25T08:00:00.000Z',
      },
    });

    expect((await app.request('/health')).status).toBe(503);
    const createRes = await app.request('/api/nodes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://clause.example.com',
      },
    });
    expect(createRes.status).toBe(503);
    expect(provisioner.createNode).not.toHaveBeenCalled();
  });

  it('wires /api/shared-pool/status, /api/shared-keys CRUD, and /v1/rpc end-to-end', async () => {
    const { app, fetchImpl } = setupFull({ includeSharedPool: true });

    const regRes = await app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://clause.example.com' },
      body: JSON.stringify({ email: 'shared@example.com', password: 'Password123!' }),
    });
    expect(regRes.status).toBe(201);
    const { accessToken } = (await regRes.json()) as { accessToken: string };
    const userHeaders = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Origin: 'https://clause.example.com',
    };

    const statusRes = await app.request('/api/shared-pool/status', { headers: userHeaders });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get('cache-control')).toBe('no-store');
    expect(await statusRes.json()).toEqual({
      status: 'healthy',
      healthyNodes: 1,
      totalNodes: 1,
      highestTip: 420,
      lastPolledAt: '2026-12-26T12:00:00.000Z',
    });

    const createKeyRes = await app.request('/api/shared-keys', {
      method: 'POST',
      headers: userHeaders,
      body: JSON.stringify({ label: 'Integration App' }),
    });
    expect(createKeyRes.status).toBe(201);
    const createdKey = (await createKeyRes.json()) as {
      key: { id: string; label: string; keyPrefix: string; revokedAt: string | null };
      secret: string;
    };
    expect(createdKey.secret.startsWith('pyl_sk_')).toBe(true);
    expect(createdKey.key.label).toBe('Integration App');
    expect(createdKey.key).not.toHaveProperty('keyHash');

    const listRes = await app.request('/api/shared-keys', { headers: userHeaders });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { keys: Array<Record<string, unknown>> };
    expect(listBody.keys).toHaveLength(1);
    expect(listBody.keys[0]).not.toHaveProperty('keyHash');
    expect(listBody.keys[0]).not.toHaveProperty('secret');

    const rpcRes = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://clause.example.com',
        Authorization: `Bearer ${createdKey.secret}`,
      },
      body: '{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]}',
    });
    expect(rpcRes.status).toBe(200);
    expect(await rpcRes.text()).toContain('18446744073709551615');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const blockedRes = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdKey.secret}`,
      },
      body: '{"jsonrpc":"2.0","id":2,"method":"paranoid_walletStatus","params":[]}',
    });
    expect(blockedRes.status).toBe(403);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const revokeRes = await app.request(`/api/shared-keys/${createdKey.key.id}`, {
      method: 'DELETE',
      headers: userHeaders,
    });
    expect(revokeRes.status).toBe(200);

    const afterRevokeRes = await app.request('/v1/rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${createdKey.secret}`,
      },
      body: '{"jsonrpc":"2.0","id":3,"method":"paranoid_getChainInfo","params":[]}',
    });
    expect(afterRevokeRes.status).toBe(401);

    const api404 = await app.request('/api/unknown');
    expect(api404.status).toBe(404);
    expect(api404.headers.get('content-type')).toContain('application/json');
  });

  it('sets security headers globally and HSTS only on HTTPS requests', async () => {
    const { app } = setupFull({
      hardwareCheck: {
        status: 'fail',
        supported: false,
        message: 'Command failed: /usr/bin/docker run secret',
        checkedAt: '2026-12-25T08:00:00.000Z',
      },
    });

    const httpRes = await app.request('/health');
    expect(httpRes.status).toBe(503);
    expect(httpRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(httpRes.headers.get('X-Frame-Options')).toBe('DENY');
    expect(httpRes.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(httpRes.headers.get('Strict-Transport-Security')).toBeNull();
    const healthJson = (await httpRes.json()) as { hardwareCheckMessage?: string };
    expect(healthJson.hardwareCheckMessage).toBe('Hardware check failed');

    const httpsRes = await app.request('/api/config', {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    expect(httpsRes.status).toBe(200);
    expect(httpsRes.headers.get('Strict-Transport-Security')).toBe(
      'max-age=31536000; includeSubDomains',
    );
  });
});
