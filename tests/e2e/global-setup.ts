import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CONTROL_PLANE_ENTRY,
  E2E_ADMIN_API_KEY,
  E2E_ALLOWED_ORIGINS,
  E2E_BASE_URL,
  E2E_DOCKER_NETWORK,
  E2E_ENCRYPTION_MASTER_KEY,
  E2E_HOST,
  E2E_MAX_CONCURRENT_NODES,
  E2E_PAID_PERIOD_DAYS,
  E2E_PORT,
  E2E_REAL_NODE_IMAGE,
  E2E_STATE_FILE,
  E2E_SUSPENDED_GRACE_DAYS,
  REPO_ROOT,
  WEB_BUILD_DIR,
  type E2EState,
} from './env.js';
import { startV210RpcStub } from './v210-rpc-stub.js';

async function waitForHealth(baseUrl: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) {
        return;
      }
      lastError = new Error(`/health returned HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Control plane did not become healthy within ${timeoutMs}ms: ${String(lastError)}`);
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  if (!existsSync(CONTROL_PLANE_ENTRY)) {
    throw new Error(`Built control plane missing at ${CONTROL_PLANE_ENTRY}. Run "pnpm build" first.`);
  }
  if (!existsSync(path.join(WEB_BUILD_DIR, 'index.html'))) {
    throw new Error(`Built web UI missing at ${WEB_BUILD_DIR}. Run "pnpm build" first.`);
  }

  const stub = await startV210RpcStub();
  const tempDir = mkdtempSync(path.join(tmpdir(), 'noid-cloud-e2e-'));
  const dbPath = path.join(tempDir, 'noid-cloud-e2e.db');

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    HOST: E2E_HOST,
    PORT: String(E2E_PORT),
    DATABASE_PATH: dbPath,
    STATIC_DIR: WEB_BUILD_DIR,
    AUTH_MODE: 'local-test',
    ENCRYPTION_MASTER_KEY: E2E_ENCRYPTION_MASTER_KEY,
    ADMIN_API_KEY: E2E_ADMIN_API_KEY,
    SUSPENDED_GRACE_DAYS: String(E2E_SUSPENDED_GRACE_DAYS),
    PAID_PERIOD_DAYS: String(E2E_PAID_PERIOD_DAYS),
    ALLOWED_ORIGINS: E2E_ALLOWED_ORIGINS,
    DOCKER_NETWORK: E2E_DOCKER_NETWORK,
    MAX_CONCURRENT_NODES: String(E2E_MAX_CONCURRENT_NODES),
    SHARED_POOL_URLS: stub.url,
    SHARED_POOL_POLL_INTERVAL_MS: '1000',
    // Keep rate limits generous enough for assertions while still active.
    RPC_RATE_LIMIT_PER_MIN: '120',
    API_NODES_RATE_LIMIT_PER_MIN: '120',
    API_CREATE_NODE_RATE_LIMIT_PER_HOUR: '20',
  };

  if (E2E_REAL_NODE_IMAGE) {
    env.PARANO1D_IMAGE = E2E_REAL_NODE_IMAGE;
  }

  const child = spawn(process.execPath, [CONTROL_PLANE_ENTRY], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (!child.pid) {
    await stub.close();
    throw new Error('Failed to spawn control plane process');
  }

  let startupOutput = '';
  const onData = (chunk: Buffer) => {
    if (startupOutput.length < 8192) {
      startupOutput += chunk.toString('utf8');
    }
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);

  const state: E2EState = {
    pid: child.pid,
    tempDir,
    dbPath,
    dockerNetwork: E2E_DOCKER_NETWORK,
    baseUrl: E2E_BASE_URL,
    stubUrl: stub.url,
    createdNodeIds: [],
  };
  writeFileSync(E2E_STATE_FILE, JSON.stringify(state, null, 2), 'utf8');

  try {
    await waitForHealth(E2E_BASE_URL, 20_000);
  } catch (err) {
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore already exited process.
    }
    await stub.close();
    throw new Error(`${String(err)}\nControl plane output:\n${startupOutput}`);
  }

  // Detach listeners and unref so Playwright runner can exit cleanly.
  child.stdout?.off('data', onData);
  child.stderr?.off('data', onData);
  child.stdout?.resume();
  child.stderr?.resume();
  child.unref();

  return async () => {
    await stub.close();
  };
}
