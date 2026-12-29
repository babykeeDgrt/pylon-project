import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  E2E_ADMIN_API_KEY,
  E2E_ALLOWED_CLAUSE_ORIGIN,
  E2E_BASE_URL,
  E2E_DISALLOWED_ORIGIN,
  E2E_DOCKER_NETWORK,
  E2E_MAX_CONCURRENT_NODES,
  E2E_REAL_NODE_IMAGE,
  E2E_STATE_FILE,
  type E2EState,
} from './env.js';

const MAX_U64 = '18446744073709551615';
const ROUNDED_U64 = '18446744073709552000';
// Mirrors PYLON_RPC_ERROR_CODES in packages/shared/src/constants.ts (tests/e2e has no workspace package.json).
const PYLON_GATEWAY_ERROR_CODES = {
  UNAUTHORIZED: -32091,
  PAYMENT_REQUIRED: -32092,
  FORBIDDEN_METHOD: -32093,
  ORIGIN_DENIED: -32094,
} as const;
const TEST_USER_EMAIL = 'e2e-user-1@example.test';
const TEST_USER_PASSWORD = 'E2ePassword123!';
const REAL_NODE_USER_EMAIL = 'e2e-real-node-user@example.test';
const TEST_OWNER_ADDRESS = 'o1qpzry9x8gf2tvdw0s3jn54khce6mua7l000000000000000000000000';
const TEST_RECIPIENT_ADDRESS = 'o1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
const TEST_ASSET_ID = '11'.repeat(32);
const TEST_INTENT_HEX = `4e4f49444e543231${'22'.repeat(32)}`;
const BLOCKED_RPC_METHODS = [
  'stop',
  'paranoid_stop',
  'getBlockTemplate',
  'submitBlock',
  'paranoid_getBlockTemplate',
  'paranoid_submitBlock',
] as const;
const SHARED_DISALLOWED_METHODS = [
  'paranoid_walletStatus',
  'paranoid_walletSend',
  'paranoid_walletGetBalance',
  ...BLOCKED_RPC_METHODS,
] as const;

function readE2EState(): E2EState | null {
  if (!existsSync(E2E_STATE_FILE)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(E2E_STATE_FILE, 'utf8')) as E2EState;
  } catch {
    return null;
  }
}

function recordCreatedNodeId(nodeId: string): void {
  const state = readE2EState();
  if (!state) {
    return;
  }
  try {
    if (!state.createdNodeIds.includes(nodeId)) {
      state.createdNodeIds.push(nodeId);
      writeFileSync(E2E_STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
    }
  } catch {
    // Best-effort tracking; globalTeardown also cleans by Docker network.
  }
}

function listTarRawEntries(archivePath: string): string[] {
  const output = execFileSync('tar', ['-tzf', archivePath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function listTarEntries(archivePath: string): string[] {
  return listTarRawEntries(archivePath).map((entry) => entry.replace(/^\.\//, ''));
}

function listVolumeFiles(volumeName: string, image: string): string[] {
  const output = execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'none',
      '-v',
      `${volumeName}:/data`,
      '--entrypoint',
      'sh',
      image,
      '-c',
      'ls -la /data',
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/\s+/);
      return parts[parts.length - 1] ?? '';
    })
    .filter((name) => name !== '' && name !== '.' && name !== '..');
}

function dockerInspectJson<T>(args: string[]): T {
  const stdout = execFileSync('docker', ['inspect', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(stdout) as T[];
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed[0] === undefined) {
    throw new Error(`Empty docker inspect output for: ${args.join(' ')}`);
  }
  return parsed[0];
}

function dockerObjectExists(kind: 'container' | 'volume', name: string): boolean {
  try {
    execFileSync('docker', [kind, 'inspect', name], {
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function getScreenshotDir(fallbackDir: string): string {
  const dir = process.env.E2E_SCREENSHOT_DIR?.trim() || fallbackDir;
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('offline E2E: auth, real HW gate health, shared-pool /v1/rpc v2.1.0 contract, API keys, origin rules, and Playground', async ({
  page,
  request,
}, testInfo) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const screenshotDir = getScreenshotDir(testInfo.outputDir);
  const state = readE2EState();
  expect(state?.stubUrl, 'Expected ephemeral v2.1.0 stub URL in E2E state file').toBeTruthy();
  const stubUrl = state!.stubUrl;

  // 1. Visiting `/` while unauthenticated redirects to `/login` with clean Pylon branding.
  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await expect(page).toHaveTitle(/Pylon/);
  await expect(page.locator('#login-heading')).toContainText('Pylon');
  await expect(page.locator('main')).not.toContainText(/dev\s*\/\s*staging/i);
  await expect(page.getByTestId('safety-banner')).toHaveCount(0);
  await expect(page.getByTestId('login-email-input')).toBeVisible();
  await expect(page.getByTestId('login-password-input')).toBeVisible();

  // 2. Register on `/register`, verify password strength feedback, and land on OverviewView.
  await page.locator('a[href="/register"]').click();
  await expect(page).toHaveURL(/\/register$/);

  await page.getByTestId('register-email-input').fill(TEST_USER_EMAIL);
  await page.getByTestId('register-password-input').fill('short');
  await expect(page.getByTestId('password-strength')).toContainText(/Weak/i);
  await page.getByTestId('register-confirm-input').fill('short');
  await page.getByTestId('register-submit-button').click();
  await expect(page.getByTestId('register-error')).toBeVisible();
  await expect(page).toHaveURL(/\/register$/);

  await page.getByTestId('register-password-input').fill(TEST_USER_PASSWORD);
  await expect(page.getByTestId('password-strength')).toContainText(/Strong|Fair/i);
  await page.getByTestId('register-confirm-input').fill(TEST_USER_PASSWORD);
  await page.getByTestId('register-submit-button').click();

  await expect(page).toHaveURL(`${E2E_BASE_URL}/`);
  await expect(page.getByTestId('overview-view')).toBeVisible();
  await expect(page.getByTestId('sidebar-mock-pill')).toHaveCount(0);
  await expect(page.getByTestId('mock-mode-badge')).toHaveCount(0);
  await expect(page.getByTestId('safety-banner')).toHaveCount(0);

  // Confirm `/api/config` no longer exposes `mockMode` and `/health` reports real `pass`.
  const configRes = await request.get(`${E2E_BASE_URL}/api/config`);
  expect(configRes.status()).toBe(200);
  const configJson = (await configRes.json()) as Record<string, unknown>;
  expect(configJson).not.toHaveProperty('mockMode');
  expect(configJson.authMode).toBe('local-test');

  const healthRes = await request.get(`${E2E_BASE_URL}/health`);
  expect(healthRes.status()).toBe(200);
  const healthJson = (await healthRes.json()) as {
    status: string;
    db: string;
    hardwareCheck: string;
  };
  expect(healthJson.status).toBe('ok');
  expect(healthJson.db).toBe('ok');
  expect(healthJson.hardwareCheck).toBe('pass');

  // Check LaunchView displays real DB/HW health without mock/skipped UI badges.
  await page.getByTestId('section-dedicated').click();
  await expect(page.getByTestId('launch-view')).toBeVisible();
  await expect(page.getByTestId('launch-view')).toContainText('Deploy Dedicated Node');
  await expect(page.getByTestId('capacity-readout')).toContainText(
    `0 / ${E2E_MAX_CONCURRENT_NODES}`,
  );
  await expect(page.getByTestId('health-db-status')).toContainText('DB: OK');
  await expect(page.getByTestId('health-hw-status')).toContainText('HW: Pass');
  await expect(page.getByTestId('sidebar-mock-pill')).toHaveCount(0);
  await expect(page.getByTestId('mock-mode-badge')).toHaveCount(0);

  await page.screenshot({
    path: path.join(screenshotDir, 'launch-view.png'),
    fullPage: true,
  });

  // 3. Shared RPC API view: verify healthy pool against ephemeral v2.1.0 stub & create API key.
  await page.getByTestId('section-shared-pool').click();
  await expect(page.getByTestId('shared-rpc-pool-view')).toBeVisible();
  await expect(page.getByTestId('shared-pool-status-badge')).toHaveText(/Healthy/, {
    timeout: 15_000,
  });

  await page.getByTestId('shared-key-label-input').fill('E2E Offline Key');
  await page.getByTestId('create-shared-key-button').click();
  await expect(page.getByTestId('shared-key-reveal')).toBeVisible();
  const sharedApiKey = (await page.getByTestId('shared-key-secret').innerText()).trim();
  expect(sharedApiKey.startsWith('pyl_sk_')).toBe(true);

  const rawAuthSession = await page.evaluate(() =>
    window.sessionStorage.getItem('noid-cloud:auth-session'),
  );
  expect(rawAuthSession).toBeTruthy();
  const authSession = JSON.parse(rawAuthSession!) as { accessToken: string };
  const userHeaders = {
    Authorization: `Bearer ${authSession.accessToken}`,
    'Content-Type': 'application/json',
  };

  // 4. Playground UI against `/v1/rpc` using the newly created `pyl_sk_` key.
  await page.getByTestId('test-new-key-playground-button').click();
  await expect(page.getByTestId('rpc-playground-view')).toBeVisible();
  await page.getByTestId('rpc-preset-getChainInfo').click();
  await page.getByTestId('rpc-send-button').click();
  await expect(page.getByTestId('rpc-response-status')).toHaveText('HTTP 200');
  await expect(page.getByTestId('rpc-response-body')).toContainText('"best_hash"');
  await expect(page.getByTestId('rpc-response-body')).toContainText(
    '"circulating_supply_micronoid"',
  );

  // 5. Verify `/v1/rpc` CORS decoupling, auth, v2.1.0 request/response contracts, and batch/u64 rules.
  const sharedRpcUrl = `${E2E_BASE_URL}/v1/rpc`;

  const preflightRes = await request.fetch(sharedRpcUrl, {
    method: 'OPTIONS',
    headers: {
      Origin: E2E_DISALLOWED_ORIGIN,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Authorization, Content-Type',
    },
  });
  expect(preflightRes.status()).toBe(204);
  expect(preflightRes.headers()['access-control-allow-origin']).toBe('*');
  expect(preflightRes.headers()['access-control-allow-credentials']).toBeUndefined();

  // Control-plane `/api/*` CORS remains locked to console ALLOWED_ORIGINS.
  const disallowedApiPreflight = await request.fetch(`${E2E_BASE_URL}/api/shared-keys`, {
    method: 'OPTIONS',
    headers: {
      Origin: E2E_DISALLOWED_ORIGIN,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'Authorization, Content-Type',
    },
  });
  expect(disallowedApiPreflight.status()).toBe(403);
  expect(disallowedApiPreflight.headers()['access-control-allow-origin']).toBeUndefined();

  const sharedRpcHeaders = {
    'Content-Type': 'application/json',
    Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
    Authorization: `Bearer ${sharedApiKey}`,
  };

  // ChainInfo
  const chainInfoRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'paranoid_getChainInfo', params: [] }),
  });
  expect(chainInfoRes.status()).toBe(200);
  const chainInfoJson = (await chainInfoRes.json()) as {
    result: {
      height: number;
      best_hash: string;
      difficulty_target: string;
      active_slot_count: number;
      log_slots: number;
      circulating_supply_micronoid: string;
    };
  };
  expect(chainInfoJson.result.height).toBe(431_430);
  expect(chainInfoJson.result.best_hash).toMatch(/^[0-9a-f]{64}$/);
  expect(chainInfoJson.result.difficulty_target).toMatch(/^[0-9a-f]{64}$/);
  expect(typeof chainInfoJson.result.active_slot_count).toBe('number');
  expect(typeof chainInfoJson.result.log_slots).toBe('number');
  expect(chainInfoJson.result.circulating_supply_micronoid).toMatch(/^\d+$/);

  // PeerCount (bare integer usize)
  const peerRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'paranoid_getPeerCount', params: [] }),
  });
  expect(peerRes.status()).toBe(200);
  const peerJson = (await peerRes.json()) as { result: unknown };
  expect(typeof peerJson.result).toBe('number');

  // NodeStatus
  const nodeStatusRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'paranoid_getNodeStatus', params: [] }),
  });
  expect(nodeStatusRes.status()).toBe(200);
  const nodeStatusJson = (await nodeStatusRes.json()) as {
    result: { synced: boolean; sync_stage: string; backend: string };
  };
  expect(nodeStatusJson.result.synced).toBe(true);
  expect(nodeStatusJson.result.sync_stage).toBe('tip');
  expect(nodeStatusJson.result.backend).toBe('pclmul');

  // ContractProtocol
  const contractRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'paranoid_getContractProtocol',
      params: [],
    }),
  });
  expect(contractRes.status()).toBe(200);
  const contractJson = (await contractRes.json()) as {
    result: { abi_version: number; runtime_available: boolean; classes: unknown[] };
  };
  expect(contractJson.result.abi_version).toBe(3);
  expect(contractJson.result.runtime_available).toBe(true);
  expect(Array.isArray(contractJson.result.classes)).toBe(true);

  // NativeProtocol
  const nativeProtoRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'paranoid_getNativeProtocol',
      params: [],
    }),
  });
  expect(nativeProtoRes.status()).toBe(200);
  const nativeProtoJson = (await nativeProtoRes.json()) as {
    result: { token_decimals: number; active_at_next_block: boolean };
  };
  expect(nativeProtoJson.result.token_decimals).toBe(6);
  expect(nativeProtoJson.result.active_at_next_block).toBe(true);

  // NativeCatalog
  const catalogRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify({
      jsonrpc: '2.0',
      id: 6,
      method: 'paranoid_getNativeCatalog',
      params: ['markets', null, 10],
    }),
  });
  expect(catalogRes.status()).toBe(200);
  const catalogJson = (await catalogRes.json()) as {
    result: { kind: string; items: unknown[]; next: unknown };
  };
  expect(catalogJson.result.kind).toBe('markets');
  expect(catalogJson.result.items).toEqual([]);
  expect(catalogJson.result.next).toBeNull();

  // prepareNativeIntent (valid v2.1.0 3-tuple)
  const prepareRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'paranoid_prepareNativeIntent',
      params: [
        TEST_OWNER_ADDRESS,
        {
          action: 'transfer_token',
          asset_id: TEST_ASSET_ID,
          units: '1000000',
          recipient: TEST_RECIPIENT_ADDRESS,
        },
        null,
      ],
    }),
  });
  expect(prepareRes.status()).toBe(200);
  const prepareJson = (await prepareRes.json()) as {
    result: {
      schema_version: number;
      owner_authorization_version: number;
      owner: string;
      intent_kind: string;
      parent_header_hex: string;
      unsigned_intent_hex: string;
      review: { parent_hash: string; fee_micronoid: string };
    };
  };
  expect(prepareJson.result.schema_version).toBe(1);
  expect(prepareJson.result.owner_authorization_version).toBe(4);
  expect(prepareJson.result.owner).toBe(TEST_OWNER_ADDRESS);
  expect(prepareJson.result.intent_kind).toBe('operation');
  expect(prepareJson.result.parent_header_hex).toMatch(/^[0-9a-f]{424}$/);
  expect(prepareJson.result.unsigned_intent_hex.startsWith('4e4f49444e543231')).toBe(true);
  expect(prepareJson.result.review.fee_micronoid).toMatch(/^\d+$/);

  // prepareNativeIntent rejects invalid params with real JSON-RPC -32602.
  const badPrepareRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify({
      jsonrpc: '2.0',
      id: 8,
      method: 'paranoid_prepareNativeIntent',
      params: ['invalid-single-arg'],
    }),
  });
  expect(badPrepareRes.status()).toBe(200);
  const badPrepareJson = (await badPrepareRes.json()) as { error?: { code: number } };
  expect(badPrepareJson.error?.code).toBe(-32602);

  // submitTxIntent returns bare 64-char lowercase hex txid string (never { txid, accepted, mock }).
  const submitRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'paranoid_submitTxIntent',
      params: [TEST_INTENT_HEX],
    }),
  });
  expect(submitRes.status()).toBe(200);
  const submitJson = (await submitRes.json()) as { result: unknown; error?: unknown };
  expect(submitJson.error).toBeUndefined();
  expect(typeof submitJson.result).toBe('string');
  expect(submitJson.result).toMatch(/^[0-9a-f]{64}$/);

  // submitTxIntent rejects invalid hex with real application error -32000.
  const badSubmitRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'paranoid_submitTxIntent',
      params: ['not-hex!'],
    }),
  });
  expect(badSubmitRes.status()).toBe(200);
  const badSubmitJson = (await badSubmitRes.json()) as { error?: { code: number } };
  expect(badSubmitJson.error?.code).toBe(-32000);

  // Confirm `paranoid_getTip` does not exist on the v2.1.0 stub (-32601) and is blocked on `/v1/rpc` (403 -32093).
  const directTipRes = await request.post(stubUrl, {
    headers: { 'Content-Type': 'application/json' },
    data: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'paranoid_getTip', params: [] }),
  });
  expect(directTipRes.status()).toBe(200);
  const directTipJson = (await directTipRes.json()) as { error?: { code: number } };
  expect(directTipJson.error?.code).toBe(-32601);

  const gatewayTipRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'paranoid_getTip', params: [] }),
  });
  expect(gatewayTipRes.status()).toBe(403);
  const gatewayTipJson = (await gatewayTipRes.json()) as { error?: { code: number } };
  expect(gatewayTipJson.error?.code).toBe(PYLON_GATEWAY_ERROR_CODES.FORBIDDEN_METHOD);

  // Disallowed methods on `/v1/rpc` return 403 -32093.
  for (const [idx, method] of SHARED_DISALLOWED_METHODS.entries()) {
    const blockedRes = await request.post(sharedRpcUrl, {
      headers: sharedRpcHeaders,
      data: JSON.stringify({ jsonrpc: '2.0', id: 100 + idx, method, params: [] }),
    });
    expect(blockedRes.status(), `Expected 403 for ${method}`).toBe(403);
    const blockedJson = (await blockedRes.json()) as { error?: { code: number } };
    expect(blockedJson.error?.code).toBe(PYLON_GATEWAY_ERROR_CODES.FORBIDDEN_METHOD);
  }

  // Batch handling: valid, mixed blocked (403), empty (400), and >20 (400).
  const validBatchRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'paranoid_getChainInfo', params: [] },
      { jsonrpc: '2.0', id: 2, method: 'paranoid_getContractProtocol', params: [] },
    ]),
  });
  expect(validBatchRes.status()).toBe(200);
  const validBatchJson = (await validBatchRes.json()) as Array<{ id: number }>;
  expect(validBatchJson.map((item) => item.id)).toEqual([1, 2]);

  const mixedBatchRes = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'paranoid_getChainInfo', params: [] },
      { jsonrpc: '2.0', id: 2, method: 'paranoid_stop', params: [] },
    ]),
  });
  expect(mixedBatchRes.status()).toBe(403);

  expect(
    (await request.post(sharedRpcUrl, { headers: sharedRpcHeaders, data: '[]' })).status(),
  ).toBe(400);

  const oversizedBatch = Array.from({ length: 21 }, (_, idx) => ({
    jsonrpc: '2.0',
    id: idx + 1,
    method: 'paranoid_getChainInfo',
    params: [],
  }));
  expect(
    (
      await request.post(sharedRpcUrl, {
        headers: sharedRpcHeaders,
        data: JSON.stringify(oversizedBatch),
      })
    ).status(),
  ).toBe(400);

  // Lossless u64 preservation through `/v1/rpc` (single & batch) using real `prepareNativeIntent` trade `valid_until`.
  const rawU64Payload = `{"jsonrpc":"2.0","id":2,"method":"paranoid_prepareNativeIntent","params":["${TEST_OWNER_ADDRESS}",{"action":"trade","asset_id":"${TEST_ASSET_ID}","buy":true,"gross_input":"1000000","minimum_output":null,"slippage_bps":100,"valid_until":${MAX_U64}},null]}`;
  const u64Res = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: rawU64Payload,
  });
  expect(u64Res.status()).toBe(200);
  const u64Text = await u64Res.text();
  expect(u64Text).toContain(`"valid_until":${MAX_U64}`);
  expect(u64Text).not.toContain(ROUNDED_U64);

  const batchU64Payload = `[{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]},${rawU64Payload}]`;
  const batchU64Res = await request.post(sharedRpcUrl, {
    headers: sharedRpcHeaders,
    data: batchU64Payload,
  });
  expect(batchU64Res.status()).toBe(200);
  const batchU64Text = await batchU64Res.text();
  expect(batchU64Text).toContain(`"valid_until":${MAX_U64}`);
  expect(batchU64Text).not.toContain(ROUNDED_U64);

  // 6. Per-key allowedOrigins enforcement and key revocation.
  const restrictedKeyRes = await request.post(`${E2E_BASE_URL}/api/shared-keys`, {
    headers: userHeaders,
    data: JSON.stringify({
      label: 'Origin-Locked Key',
      allowedOrigins: [E2E_ALLOWED_CLAUSE_ORIGIN],
    }),
  });
  expect(restrictedKeyRes.status()).toBe(201);
  const restrictedKey = (await restrictedKeyRes.json()) as {
    key: { id: string };
    secret: string;
  };

  const allowedOriginRes = await request.post(sharedRpcUrl, {
    headers: {
      'Content-Type': 'application/json',
      Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
      Authorization: `Bearer ${restrictedKey.secret}`,
    },
    data: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'paranoid_getChainInfo', params: [] }),
  });
  expect(allowedOriginRes.status()).toBe(200);
  expect(allowedOriginRes.headers()['access-control-allow-origin']).toBe(
    E2E_ALLOWED_CLAUSE_ORIGIN,
  );

  const deniedOriginRes = await request.post(sharedRpcUrl, {
    headers: {
      'Content-Type': 'application/json',
      Origin: E2E_DISALLOWED_ORIGIN,
      Authorization: `Bearer ${restrictedKey.secret}`,
    },
    data: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'paranoid_getChainInfo', params: [] }),
  });
  expect(deniedOriginRes.status()).toBe(403);
  const deniedOriginJson = (await deniedOriginRes.json()) as {
    error?: { code: number; message: string };
  };
  expect(deniedOriginJson.error?.code).toBe(PYLON_GATEWAY_ERROR_CODES.ORIGIN_DENIED);
  expect(deniedOriginJson.error?.message).toContain('Origin not allowed');

  const revokeRes = await request.delete(
    `${E2E_BASE_URL}/api/shared-keys/${restrictedKey.key.id}`,
    { headers: { Authorization: `Bearer ${authSession.accessToken}` } },
  );
  expect(revokeRes.status()).toBe(200);

  const revokedRpcRes = await request.post(sharedRpcUrl, {
    headers: {
      'Content-Type': 'application/json',
      Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
      Authorization: `Bearer ${restrictedKey.secret}`,
    },
    data: JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'paranoid_getChainInfo', params: [] }),
  });
  expect(revokedRpcRes.status()).toBe(401);
  const revokedRpcJson = (await revokedRpcRes.json()) as { error?: { code: number } };
  expect(revokedRpcJson.error?.code).toBe(PYLON_GATEWAY_ERROR_CODES.UNAUTHORIZED);

  expect(pageErrors, `Unexpected browser page errors: ${pageErrors.join('; ')}`).toHaveLength(0);
});

test('real parano1d v2.1.0 Docker Dedicated Node lifecycle', async ({ page, request }) => {
  test.skip(
    !E2E_REAL_NODE_IMAGE,
    'Set E2E_REAL_NODE_IMAGE to run real parano1d v2.1.0 Docker Dedicated Node lifecycle E2E tests.',
  );
  test.setTimeout(360_000);

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const tempDownloadDir = path.join(tmpdir(), `noid-cloud-e2e-real-dl-${Date.now()}`);
  mkdirSync(tempDownloadDir, { recursive: true });
  let nodeId = '';

  try {
    // Register a fresh tenant dedicated to the real Docker node lifecycle test.
    await page.goto('/register');
    await page.getByTestId('register-email-input').fill(REAL_NODE_USER_EMAIL);
    await page.getByTestId('register-password-input').fill(TEST_USER_PASSWORD);
    await page.getByTestId('register-confirm-input').fill(TEST_USER_PASSWORD);
    await page.getByTestId('register-submit-button').click();

    await expect(page).toHaveURL(`${E2E_BASE_URL}/`);
    await page.getByTestId('section-dedicated').click();
    await expect(page.getByTestId('launch-view')).toBeVisible();
    await expect(page.getByTestId('health-hw-status')).toContainText('HW: Pass');

    await page.getByTestId('launch-button').click();
    await expect(page.getByTestId('active-node-view')).toBeVisible({ timeout: 60_000 });

    nodeId = ((await page.getByTestId('node-id').getAttribute('title')) ?? '').trim();
    expect(nodeId).toMatch(/^[a-zA-Z0-9-]+$/);
    recordCreatedNodeId(nodeId);

    const expectedRpcUrl = `${E2E_BASE_URL}/rpc/${nodeId}`;
    await expect(page.getByTestId('rpc-url')).toHaveText(expectedRpcUrl);

    const tokenEl = page.getByTestId('bearer-token');
    await page.getByTestId('toggle-token-visibility-button').click();
    const oldToken = (await tokenEl.innerText()).trim();
    expect(oldToken.length).toBeGreaterThanOrEqual(32);
    await page.getByTestId('toggle-token-visibility-button').click();

    const containerName = `parano1d-${nodeId}`;
    const volumeName = `noid-node-${nodeId}`;

    // Verify Docker isolation: zero published host ports, bridge network.
    const containerInfo = dockerInspectJson<{
      HostConfig: { PortBindings: Record<string, unknown> | null };
      NetworkSettings: { Ports: Record<string, unknown[] | null> };
    }>([containerName]);
    expect(Object.keys(containerInfo.HostConfig.PortBindings ?? {})).toHaveLength(0);
    for (const [portKey, bindings] of Object.entries(containerInfo.NetworkSettings.Ports ?? {})) {
      expect(bindings, `Expected zero host bindings for container port ${portKey}`).toBeNull();
    }

    const networkInfo = dockerInspectJson<{ Driver: string; Internal: boolean }>([
      E2E_DOCKER_NETWORK,
    ]);
    expect(networkInfo.Driver).toBe('bridge');
    expect(networkInfo.Internal).toBe(false);

    const rawAuthSession = await page.evaluate(() =>
      window.sessionStorage.getItem('noid-cloud:auth-session'),
    );
    const authSession = JSON.parse(rawAuthSession!) as { accessToken: string };
    const userHeaders = { Authorization: `Bearer ${authSession.accessToken}` };

    // Single live node per account (409).
    const duplicateCreateRes = await request.post(`${E2E_BASE_URL}/api/nodes`, {
      headers: { ...userHeaders, 'Content-Type': 'application/json' },
      data: JSON.stringify({ plan: 'dedicated' }),
    });
    expect(duplicateCreateRes.status()).toBe(409);

    const rpcHeaders = {
      'Content-Type': 'application/json',
      Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
      Authorization: `Bearer ${oldToken}`,
    };

    // Wait for real parano1d RPC listener to come up (~46s local, 60-90s VPS).
    // Pass an explicit per-probe timeout (10s) so a slow probe retries cleanly instead of racing the 30s gateway timeout.
    await expect
      .poll(
        async () => {
          try {
            const res = await request.post(expectedRpcUrl, {
              headers: rpcHeaders,
              timeout: 10_000,
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'paranoid_getContractProtocol',
                params: [],
              }),
            });
            return res.status();
          } catch {
            return 0;
          }
        },
        { timeout: 180_000, intervals: [1000, 2000] },
      )
      .toBe(200);

    for (const [idx, method] of BLOCKED_RPC_METHODS.entries()) {
      const blockedRes = await request.post(expectedRpcUrl, {
        headers: rpcHeaders,
        data: JSON.stringify({ jsonrpc: '2.0', id: 100 + idx, method, params: [] }),
      });
      expect(blockedRes.status(), `Expected 403 for blocked method ${method}`).toBe(403);
    }

    // Token rotation invalidates old token and enables rotated token.
    await page.getByTestId('rotate-token-button').click();
    await page.getByTestId('confirm-rotate-token-button').click();
    await expect(page.getByTestId('rotate-token-success')).toBeVisible();
    await page.getByTestId('toggle-token-visibility-button').click();
    const rotatedToken = (await tokenEl.innerText()).trim();
    expect(rotatedToken).not.toBe(oldToken);
    await page.getByTestId('toggle-token-visibility-button').click();

    const oldTokenRes = await request.post(expectedRpcUrl, {
      headers: rpcHeaders,
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 201,
        method: 'paranoid_getChainInfo',
        params: [],
      }),
    });
    expect(oldTokenRes.status()).toBe(401);

    const rotatedRpcHeaders = {
      'Content-Type': 'application/json',
      Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
      Authorization: `Bearer ${rotatedToken}`,
    };
    const newTokenRes = await request.post(expectedRpcUrl, {
      headers: rotatedRpcHeaders,
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 202,
        method: 'paranoid_getChainInfo',
        params: [],
      }),
    });
    expect(newTokenRes.status()).toBe(200);

    // Logs endpoint must succeed and never leak bearer tokens.
    const logsRes = await request.get(`${E2E_BASE_URL}/api/nodes/${nodeId}/logs?tail=50`, {
      headers: userHeaders,
    });
    expect(logsRes.status()).toBe(200);
    const logsJson = (await logsRes.json()) as { lines: string[] };
    const joinedLogs = logsJson.lines.join('\n');
    expect(joinedLogs).not.toContain(oldToken);
    expect(joinedLogs).not.toContain(rotatedToken);

    // Default backup must exclude private keys.
    const defaultBackupRes = await request.get(`${E2E_BASE_URL}/api/nodes/${nodeId}/backup`, {
      headers: userHeaders,
    });
    expect(defaultBackupRes.status()).toBe(200);
    const defaultBackupPath = path.join(tempDownloadDir, `default-${nodeId}.tar.gz`);
    writeFileSync(defaultBackupPath, await defaultBackupRes.body());
    const defaultEntries = listTarEntries(defaultBackupPath);
    expect(defaultEntries).not.toContain('wallet.key');
    expect(defaultEntries).not.toContain('p2p_identity.key');

    // Suspend lifecycle: HTTP 402 with structured JSON-RPC error object `{ code: -32092, message }`.
    const adminHeaders = { Authorization: `Bearer ${E2E_ADMIN_API_KEY}` };
    const suspendRes = await request.post(`${E2E_BASE_URL}/api/admin/nodes/${nodeId}/suspend`, {
      headers: adminHeaders,
      timeout: 60_000,
    });
    expect(suspendRes.status()).toBe(200);
    expect(((await suspendRes.json()) as { status: string }).status).toBe('suspended');

    const suspendedRpcRes = await request.post(expectedRpcUrl, {
      headers: rotatedRpcHeaders,
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 301,
        method: 'paranoid_getContractProtocol',
        params: [],
      }),
    });
    expect(suspendedRpcRes.status()).toBe(402);
    const suspendedRpcBody = (await suspendedRpcRes.json()) as {
      error?: { code?: number; message?: string };
    };
    expect(suspendedRpcBody.error?.code).toBe(PYLON_GATEWAY_ERROR_CODES.PAYMENT_REQUIRED);
    expect(suspendedRpcBody.error?.message).toContain('Node suspended: payment required');

    // If real wallet/p2p keys were initialized before suspend, verify they are sealed as `.enc`.
    const sealedFiles = listVolumeFiles(volumeName, E2E_REAL_NODE_IMAGE!);
    expect(sealedFiles).not.toContain('wallet.key');
    expect(sealedFiles).not.toContain('p2p_identity.key');

    await page.reload();
    await page.getByTestId('section-dedicated').click();
    await expect(page.getByTestId('suspended-banner')).toBeVisible();

    // Reactivate lifecycle and verify RPC recovers (~46s local, 60-90s VPS).
    const extendRes = await request.post(`${E2E_BASE_URL}/api/admin/nodes/${nodeId}/extend`, {
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      timeout: 60_000,
      data: JSON.stringify({ days: 30 }),
    });
    expect(extendRes.status()).toBe(200);
    expect(((await extendRes.json()) as { status: string }).status).toBe('active');

    await expect
      .poll(
        async () => {
          try {
            const res = await request.post(expectedRpcUrl, {
              headers: rotatedRpcHeaders,
              timeout: 10_000,
              data: JSON.stringify({
                jsonrpc: '2.0',
                id: 302,
                method: 'paranoid_getContractProtocol',
                params: [],
              }),
            });
            return res.status();
          } catch {
            return 0;
          }
        },
        { timeout: 180_000, intervals: [1000, 2000] },
      )
      .toBe(200);

    // Terminate node and confirm container/volume removal.
    await page.reload();
    await page.getByTestId('section-dedicated').click();
    await page.getByTestId('tab-settings').click();
    await page.getByTestId('destroy-button').click();
    await page.getByTestId('confirm-destroy-button').click();
    await expect(page.getByTestId('launch-view')).toBeVisible({ timeout: 60_000 });

    const postDestroyRpc = await request.post(expectedRpcUrl, {
      headers: rotatedRpcHeaders,
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 303,
        method: 'paranoid_getContractProtocol',
        params: [],
      }),
    });
    // Deleted nodes return uniform 401 (-32091) to avoid node ID existence oracles.
    expect(postDestroyRpc.status()).toBe(401);
    const postDestroyJson = (await postDestroyRpc.json()) as { error?: { code?: number } };
    expect(postDestroyJson.error?.code).toBe(PYLON_GATEWAY_ERROR_CODES.UNAUTHORIZED);
    expect(dockerObjectExists('container', containerName)).toBe(false);
    expect(dockerObjectExists('volume', volumeName)).toBe(false);
    expect(pageErrors, `Unexpected browser page errors: ${pageErrors.join('; ')}`).toHaveLength(0);
  } finally {
    if (existsSync(tempDownloadDir)) {
      rmSync(tempDownloadDir, { recursive: true, force: true });
    }
  }
});
