import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HealthResponse } from '@noid-cloud/shared';
import { createApp, createFullApp } from './app.js';
import { loadConfig } from './config.js';
import { createNodesRepository, type NodesRepository } from './db/index.js';
import type { NodeProvisionerService } from './provisioner/index.js';
import { hashToken, type HardwareCheckResult } from './security/index.js';

describe('control-plane app & /health', () => {
  const repos: NodesRepository[] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) {
      repo.close();
    }
  });

  function setup(hardwareCheck: HardwareCheckResult | null = null) {
    const repo = createNodesRepository(':memory:');
    repos.push(repo);
    const config = loadConfig({
      MAX_CONCURRENT_NODES: '5',
      ADMIN_API_KEY: 'super-secret-admin-key',
    });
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
    repo.create({
      id: 'n1',
      volumeName: 'v1',
      tokenHash: secretHash,
      status: 'running',
      expiresAt: '2026-12-26T08:00:00.000Z',
    });
    repo.create({
      id: 'n2',
      volumeName: 'v2',
      tokenHash: secretHash,
      status: 'provisioning',
      expiresAt: '2026-12-26T08:00:00.000Z',
    });
    repo.create({
      id: 'n3',
      volumeName: 'v3',
      tokenHash: secretHash,
      status: 'destroyed',
      expiresAt: '2026-12-26T08:00:00.000Z',
    });

    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).not.toContain('super-secret-admin-key');
    expect(raw).not.toContain(secretHash);

    const body = JSON.parse(raw) as HealthResponse;
    expect(body).toEqual({
      status: 'ok',
      db: 'ok',
      activeNodes: 2,
      maxNodes: 5,
      hardwareCheck: 'pass',
      hardwareCheckMessage: 'Hardware check passed (NODE READY)',
    });
  });

  it('maps skipped_mock to skipped with status ok and HTTP 200', async () => {
    const { app } = setup({
      status: 'skipped_mock',
      supported: true,
      message: 'Hardware check skipped because PARANO1D_MOCK=1',
      checkedAt: '2026-12-25T08:00:00.000Z',
    });

    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthResponse;
    expect(body.status).toBe('ok');
    expect(body.hardwareCheck).toBe('skipped');
  });

  it('reports degraded with HTTP 200 when hardware check has not run yet', async () => {
    const { app } = setup(null);

    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as HealthResponse;
    expect(body).toEqual({
      status: 'degraded',
      db: 'ok',
      activeNodes: 0,
      maxNodes: 5,
      hardwareCheck: 'unknown',
    });
  });

  it('reports degraded with HTTP 503 when hardware check fails', async () => {
    const { app } = setup({
      status: 'fail',
      supported: false,
      message: 'Missing SSE4.1',
      checkedAt: '2026-12-25T08:00:00.000Z',
    });

    const res = await app.request('/health');
    expect(res.status).toBe(503);
    const body = (await res.json()) as HealthResponse;
    expect(body.status).toBe('degraded');
    expect(body.hardwareCheck).toBe('fail');
    expect(body.hardwareCheckMessage).toBe('Missing SSE4.1');
  });

  it('reports db error with HTTP 503 when database is closed', async () => {
    const { app, repo } = setup({
      status: 'pass',
      supported: true,
      message: 'Hardware check passed (NODE READY)',
      checkedAt: '2026-12-25T08:00:00.000Z',
    });
    repo.close();

    const res = await app.request('/health');
    expect(res.status).toBe(503);
    const body = (await res.json()) as HealthResponse;
    expect(body).toEqual({
      status: 'degraded',
      db: 'error',
      activeNodes: 0,
      maxNodes: 5,
      hardwareCheck: 'pass',
      hardwareCheckMessage: 'Hardware check passed (NODE READY)',
    });
  });

  it('supports dynamic mountRoutes hook and sanitizes unhandled errors', async () => {
    const repo = createNodesRepository(':memory:');
    repos.push(repo);
    const config = loadConfig({});
    const app = createApp({
      config,
      repo,
      mountRoutes(instance, ctx) {
        instance.get('/custom-check', (c) => c.json({ maxNodes: ctx.config.maxConcurrentNodes }));
        instance.get('/boom', () => {
          throw new Error('sensitive internal details');
        });
      },
    });

    const customRes = await app.request('/custom-check');
    expect(customRes.status).toBe(200);
    expect(await customRes.json()).toEqual({ maxNodes: 5 });

    const boomRes = await app.request('/boom');
    expect(boomRes.status).toBe(500);
    const boomText = await boomRes.text();
    expect(boomText).not.toContain('sensitive internal details');
    expect(JSON.parse(boomText)).toEqual({ error: 'Internal Server Error' });
  });
});

describe('createFullApp integration', () => {
  const repos: NodesRepository[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) {
      repo.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupFull(options: { hardwareCheck?: HardwareCheckResult | null; withStatic?: boolean } = {}) {
    const repo = createNodesRepository(':memory:');
    repos.push(repo);

    let staticDir: string | undefined;
    if (options.withStatic !== false) {
      staticDir = mkdtempSync(join(tmpdir(), 'noid-full-app-'));
      tempDirs.push(staticDir);
      mkdirSync(join(staticDir, '_app', 'immutable'), { recursive: true });
      writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>NOID UI</body></html>');
      writeFileSync(join(staticDir, '_app', 'immutable', 'main.js'), 'console.log("ok")');
    }

    const config = loadConfig({
      ALLOWED_ORIGINS: 'https://clause.example.com',
      MAX_CONCURRENT_NODES: '5',
      PARANO1D_MOCK: '1',
      STATIC_DIR: staticDir,
    });

    const token = 'test-node-bearer-token';
    const tokenHash = hashToken(token);
    const provisioner: Pick<
      NodeProvisionerService,
      'createNode' | 'getStatus' | 'openBackupStream' | 'destroyNode'
    > = {
      createNode: vi.fn(async () => {
        repo.create({
          id: 'node-int-1',
          volumeName: 'noid-vol-node-int-1',
          containerId: 'cid-int-1',
          internalHost: '172.18.0.5',
          rpcPort: 9602,
          tokenHash,
          status: 'running',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        });
        return {
          nodeId: 'node-int-1',
          rpcUrl: 'http://127.0.0.1:8080/rpc/node-int-1',
          token,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
      }),
      getStatus: vi.fn(async (nodeId: string) => ({
        nodeId,
        status: 'running' as const,
        blockHeight: 42,
        peers: 3,
        synced: true,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })),
      openBackupStream: vi.fn(() => {
        throw new Error('not needed in smoke test');
      }),
      destroyNode: vi.fn(async (nodeId: string) => repo.markDestroyed(nodeId)),
    };

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response('{"jsonrpc":"2.0","id":1,"result":{"tip_height":18446744073709551615}}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const app = createFullApp({
      config,
      repo,
      provisioner,
      hardwareCheck:
        options.hardwareCheck !== undefined
          ? options.hardwareCheck
          : {
              status: 'skipped_mock',
              supported: true,
              message: 'Hardware check skipped because PARANO1D_MOCK=1',
              checkedAt: '2026-12-25T08:00:00.000Z',
            },
      fetchImpl,
    });

    return { app, repo, provisioner, fetchImpl, token };
  }

  it('wires /health, /api/nodes, /rpc/:nodeId, JSON 404s, and static serving together', async () => {
    const { app, fetchImpl, token } = setupFull();

    // 1. Health endpoint
    const healthRes = await app.request('/health');
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as HealthResponse;
    expect(health.status).toBe('ok');
    expect(health.hardwareCheck).toBe('skipped');

    // 2. Static SPA and immutable assets
    const indexRes = await app.request('/');
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get('cache-control')).toBe('no-cache');
    expect(await indexRes.text()).toContain('NOID UI');

    const assetRes = await app.request('/_app/immutable/main.js');
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

    // 3. Unknown API/RPC routes return JSON 404 (not index.html)
    const api404 = await app.request('/api/unknown');
    expect(api404.status).toBe(404);
    expect(api404.headers.get('content-type')).toContain('application/json');

    const rpc404 = await app.request('/rpc/unknown');
    expect(rpc404.status).toBe(404);
    expect(rpc404.headers.get('content-type')).toContain('application/json');

    const postApi404 = await app.request('/api/unknown', { method: 'POST' });
    expect(postApi404.status).toBe(404);
    expect(postApi404.headers.get('content-type')).toContain('application/json');

    // 4. Create node
    const createRes = await app.request('/api/nodes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://clause.example.com',
      },
      body: JSON.stringify({ ttlHours: 1 }),
    });
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('access-control-allow-origin')).toBe('https://clause.example.com');
    const created = (await createRes.json()) as { nodeId: string; token: string };
    expect(created.nodeId).toBe('node-int-1');

    // 5. Status check
    const statusRes = await app.request(`/api/nodes/${created.nodeId}/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(statusRes.status).toBe(200);
    expect((await statusRes.json()) as { peers: number }).toMatchObject({ peers: 3 });

    // 6. Authenticated CORS RPC proxy (preserves lossless u64)
    const rpcRes = await app.request(`/rpc/${created.nodeId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://clause.example.com',
        Authorization: `Bearer ${token}`,
      },
      body: '{"jsonrpc":"2.0","id":1,"method":"paranoid_getContractProtocol","params":[]}',
    });
    expect(rpcRes.status).toBe(200);
    expect(rpcRes.headers.get('access-control-allow-origin')).toBe('https://clause.example.com');
    expect(await rpcRes.text()).toBe(
      '{"jsonrpc":"2.0","id":1,"result":{"tip_height":18446744073709551615}}',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // 7. Destroy node
    const delRes = await app.request(`/api/nodes/${created.nodeId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(200);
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

    const healthRes = await app.request('/health');
    expect(healthRes.status).toBe(503);

    const createRes = await app.request('/api/nodes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://clause.example.com',
      },
      body: JSON.stringify({ ttlHours: 1 }),
    });
    expect(createRes.status).toBe(503);
    expect(createRes.headers.get('access-control-allow-origin')).toBe('https://clause.example.com');
    expect(provisioner.createNode).not.toHaveBeenCalled();
  });
});
