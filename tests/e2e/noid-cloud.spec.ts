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
  E2E_MOCK_IMAGE,
  E2E_STATE_FILE,
  type E2EState,
} from './env.js';

const MAX_U64 = '18446744073709551615';
const ROUNDED_U64 = '18446744073709552000';
const MOCK_WALLET_ADDRESS = 'o1mock00000000000000000000000000000000000000000000000000000000';
const MOCK_WALLET_KEY_MARKER = 'MOCK_SENSITIVE_WALLET_KEY_DO_NOT_EXPORT_BY_DEFAULT';
const MOCK_P2P_KEY_MARKER = 'MOCK_SENSITIVE_P2P_IDENTITY_KEY_DO_NOT_EXPORT_BY_DEFAULT';
const TEST_USER_EMAIL = 'e2e-user-1@example.test';
const TEST_USER_PASSWORD = 'E2ePassword123!';
const BLOCKED_RPC_METHODS = [
  'stop',
  'paranoid_stop',
  'getBlockTemplate',
  'submitBlock',
  'paranoid_getBlockTemplate',
  'paranoid_submitBlock',
] as const;

function recordCreatedNodeId(nodeId: string): void {
  if (!existsSync(E2E_STATE_FILE)) {
    return;
  }
  try {
    const state = JSON.parse(readFileSync(E2E_STATE_FILE, 'utf8')) as E2EState;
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

function readTarEntry(archivePath: string, normalizedName: string): string {
  const rawMatch = listTarRawEntries(archivePath).find(
    (entry) => entry.replace(/^\.\//, '') === normalizedName,
  );
  if (!rawMatch) {
    throw new Error(`Tar entry "${normalizedName}" not found in ${archivePath}`);
  }
  return execFileSync('tar', ['-xOzf', archivePath, rawMatch], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function listVolumeFiles(volumeName: string): string[] {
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
      E2E_MOCK_IMAGE,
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

function parseFormattedInteger(raw: string): number {
  const digits = raw.replace(/[^0-9]/g, '');
  return digits ? Number(digits) : Number.NaN;
}

test('full multi-tenant 01 NaaS lifecycle: auth, deploy, single-node 409, RPC, wallet/backup, rotation, billing, suspend/seal/backup, reactivate, and terminate', async ({
  page,
  request,
}, testInfo) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const screenshotDir = getScreenshotDir(testInfo.outputDir);
  const tempDownloadDir = path.join(tmpdir(), `noid-cloud-e2e-dl-${Date.now()}`);
  mkdirSync(tempDownloadDir, { recursive: true });

  let nodeId = '';

  try {
    // 1. Visiting `/` while unauthenticated redirects to `/login` with clean 01 branding.
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
    await expect(page).toHaveTitle(/01/);
    await expect(page.locator('header')).toContainText('01');
    await expect(page.locator('header')).not.toContainText(/dev\s*\/\s*staging/i);
    await expect(page.getByTestId('safety-banner')).toHaveCount(0);
    await expect(page.getByTestId('login-email-input')).toBeVisible();
    await expect(page.getByTestId('login-password-input')).toBeVisible();

    // 2. Navigate to `/register`, verify password strength feedback, register, and land on LaunchView.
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
    await expect(page.getByTestId('launch-view')).toBeVisible();
    await expect(page.getByTestId('launch-view')).toContainText('Deploy Dedicated Node');
    await expect(page.getByTestId('launch-view')).not.toContainText(/ttl/i);
    await expect(page.getByTestId('capacity-readout')).toContainText(
      `0 / ${E2E_MAX_CONCURRENT_NODES}`,
    );
    await expect(page.getByTestId('health-db-status')).toContainText('DB: OK');
    await expect(page.getByTestId('health-hw-status')).toContainText('HW: Skipped');
    await expect(page.getByTestId('mock-mode-badge')).toBeVisible();
    await expect(page.getByTestId('safety-banner')).toHaveCount(0);

    await page.screenshot({
      path: path.join(screenshotDir, 'launch-view.png'),
      fullPage: true,
    });

    // 3. Deploy a dedicated node and verify ActiveNodeView + Docker isolation.
    await page.getByTestId('launch-button').click();
    await expect(page.getByTestId('active-node-view')).toBeVisible();
    await expect(page.getByTestId('safety-banner')).toHaveCount(0);
    await expect(page.getByTestId('ttl-countdown')).toHaveCount(0);
    await expect(page.locator('header').getByTestId('destroy-button')).toHaveCount(0);

    nodeId = (await page.getByTestId('node-id').innerText()).trim();
    expect(nodeId).toMatch(/^[a-zA-Z0-9-]+$/);
    recordCreatedNodeId(nodeId);

    await expect(page.getByTestId('status-badge')).toHaveText(/Dedicated · Active|Running|Synced/);
    await expect(page.getByTestId('block-height')).toHaveText(/^\d[\d,]*$/);
    await expect(page.getByTestId('peer-count')).toHaveText(/^\d[\d,]*$/);

    const expectedRpcUrl = `${E2E_BASE_URL}/rpc/${nodeId}`;
    await expect(page.getByTestId('rpc-url')).toHaveText(expectedRpcUrl);

    const tokenEl = page.getByTestId('bearer-token');
    const curlSnippetEl = page.getByTestId('curl-snippet');
    await expect(tokenEl).toHaveAttribute('data-revealed', 'false');
    await expect(curlSnippetEl).toContainText('<your-rpc-bearer-token>');

    await page.getByTestId('toggle-token-visibility-button').click();
    await expect(tokenEl).toHaveAttribute('data-revealed', 'true');
    const oldToken = (await tokenEl.innerText()).trim();
    expect(oldToken.length).toBeGreaterThanOrEqual(32);
    await expect(curlSnippetEl).toContainText(oldToken);

    await page.getByTestId('copy-token-button').click();
    await expect(page.getByTestId('copy-token-button')).toContainText('Copied');
    const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboardText).toBe(oldToken);

    // Mask token again before capturing screenshot.
    await page.getByTestId('toggle-token-visibility-button').click();
    await expect(tokenEl).toHaveAttribute('data-revealed', 'false');
    await expect(curlSnippetEl).not.toContainText(oldToken);

    await page.screenshot({
      path: path.join(screenshotDir, 'active-node-view.png'),
      fullPage: true,
    });

    const containerName = `parano1d-${nodeId}`;
    const volumeName = `noid-node-${nodeId}`;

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

    // 4. Capture user access token and enforce one live node per user (409 Conflict).
    const rawAuthSession = await page.evaluate(() =>
      window.sessionStorage.getItem('noid-cloud:auth-session'),
    );
    expect(rawAuthSession).toBeTruthy();
    const authSession = JSON.parse(rawAuthSession!) as { accessToken: string; user?: { email?: string } };
    expect(authSession.accessToken).toBeTruthy();
    const userJwt = authSession.accessToken;
    const userHeaders = { Authorization: `Bearer ${userJwt}` };

    const duplicateCreateRes = await request.post(`${E2E_BASE_URL}/api/nodes`, {
      headers: {
        ...userHeaders,
        'Content-Type': 'application/json',
      },
      data: JSON.stringify({ plan: 'dedicated' }),
    });
    expect(duplicateCreateRes.status()).toBe(409);

    // 5. RPC gateway: CORS allow/deny, allowed calls, denylist 403, batches, and lossless u64.
    const allowedPreflight = await request.fetch(expectedRpcUrl, {
      method: 'OPTIONS',
      headers: {
        Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization, Content-Type',
      },
    });
    expect(allowedPreflight.status()).toBe(204);
    expect(allowedPreflight.headers()['access-control-allow-origin']).toBe(
      E2E_ALLOWED_CLAUSE_ORIGIN,
    );

    const disallowedPreflight = await request.fetch(expectedRpcUrl, {
      method: 'OPTIONS',
      headers: {
        Origin: E2E_DISALLOWED_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization, Content-Type',
      },
    });
    expect(disallowedPreflight.status()).toBe(403);
    expect(disallowedPreflight.headers()['access-control-allow-origin']).toBeUndefined();

    const rpcHeaders = {
      'Content-Type': 'application/json',
      Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
      Authorization: `Bearer ${oldToken}`,
    };

    const protocolRes = await request.post(expectedRpcUrl, {
      headers: rpcHeaders,
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'paranoid_getContractProtocol',
        params: [],
      }),
    });
    expect(protocolRes.status()).toBe(200);
    expect(protocolRes.headers()['access-control-allow-origin']).toBe(E2E_ALLOWED_CLAUSE_ORIGIN);
    const protocolJson = (await protocolRes.json()) as {
      jsonrpc: string;
      id: number;
      result: { abi_version: number; runtime_available: boolean };
    };
    expect(protocolJson.result.abi_version).toBe(3);
    expect(protocolJson.result.runtime_available).toBe(true);

    const allowedCalls: Array<{ method: string; params: unknown[] }> = [
      { method: 'paranoid_getChainInfo', params: [] },
      { method: 'paranoid_getBalance', params: [] },
      { method: 'paranoid_walletStatus', params: [] },
      { method: 'paranoid_prepareNativeIntent', params: ['mock-intent'] },
      { method: 'paranoid_submitTxIntent', params: ['mock-signed'] },
    ];
    for (const [idx, call] of allowedCalls.entries()) {
      const res = await request.post(expectedRpcUrl, {
        headers: rpcHeaders,
        data: JSON.stringify({
          jsonrpc: '2.0',
          id: 10 + idx,
          method: call.method,
          params: call.params,
        }),
      });
      expect(res.status(), `Expected 200 for allowed method ${call.method}`).toBe(200);
      const body = (await res.json()) as { error?: unknown; result?: unknown };
      expect(body.error, `Unexpected RPC error for ${call.method}`).toBeUndefined();
      expect(body.result).toBeDefined();
    }

    for (const [idx, method] of BLOCKED_RPC_METHODS.entries()) {
      const blockedRes = await request.post(expectedRpcUrl, {
        headers: rpcHeaders,
        data: JSON.stringify({
          jsonrpc: '2.0',
          id: 100 + idx,
          method,
          params: [],
        }),
      });
      expect(blockedRes.status(), `Expected 403 for blocked method ${method}`).toBe(403);
    }

    const validBatchRes = await request.post(expectedRpcUrl, {
      headers: rpcHeaders,
      data: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'paranoid_getChainInfo', params: [] },
        { jsonrpc: '2.0', id: 2, method: 'paranoid_getContractProtocol', params: [] },
      ]),
    });
    expect(validBatchRes.status()).toBe(200);
    const validBatchJson = (await validBatchRes.json()) as Array<{ id: number }>;
    expect(validBatchJson.map((item) => item.id)).toEqual([1, 2]);

    const mixedBatchRes = await request.post(expectedRpcUrl, {
      headers: rpcHeaders,
      data: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'paranoid_getChainInfo', params: [] },
        { jsonrpc: '2.0', id: 2, method: 'paranoid_stop', params: [] },
      ]),
    });
    expect(mixedBatchRes.status()).toBe(403);

    const emptyBatchRes = await request.post(expectedRpcUrl, {
      headers: rpcHeaders,
      data: '[]',
    });
    expect(emptyBatchRes.status()).toBe(400);

    const oversizedBatch = Array.from({ length: 21 }, (_, idx) => ({
      jsonrpc: '2.0',
      id: idx + 1,
      method: 'paranoid_getChainInfo',
      params: [],
    }));
    const oversizedBatchRes = await request.post(expectedRpcUrl, {
      headers: rpcHeaders,
      data: JSON.stringify(oversizedBatch),
    });
    expect(oversizedBatchRes.status()).toBe(400);

    const rawU64Payload = `{"jsonrpc":"2.0","id":2,"method":"paranoid_createObject","params":[{"kind":"custom_program","definition":{"max_payout_micronoid":${MAX_U64},"deadline_height":${MAX_U64}}}]}`;
    const u64Res = await request.post(expectedRpcUrl, {
      headers: rpcHeaders,
      data: rawU64Payload,
    });
    expect(u64Res.status()).toBe(200);
    const u64RawText = await u64Res.text();
    expect(u64RawText).toContain(`"max_payout_micronoid":${MAX_U64}`);
    expect(u64RawText).toContain(`"deadline_height":${MAX_U64}`);
    expect(u64RawText).not.toContain(ROUNDED_U64);

    const batchU64Payload = `[{"jsonrpc":"2.0","id":1,"method":"paranoid_getChainInfo","params":[]},${rawU64Payload}]`;
    const batchU64Res = await request.post(expectedRpcUrl, {
      headers: rpcHeaders,
      data: batchU64Payload,
    });
    expect(batchU64Res.status()).toBe(200);
    const batchU64Text = await batchU64Res.text();
    expect(batchU64Text).toContain(`"max_payout_micronoid":${MAX_U64}`);
    expect(batchU64Text).toContain(`"deadline_height":${MAX_U64}`);
    expect(batchU64Text).not.toContain(ROUNDED_U64);

    // 6. Tab 2 (Node Wallet & Backup): balance formatting + default and ?include_wallet=1 backups.
    await page.getByTestId('tab-wallet').click();
    await expect(page.getByTestId('wallet-address')).toHaveText(MOCK_WALLET_ADDRESS);
    await expect(page.getByTestId('wallet-balance-noid')).toHaveText('250 NOID');
    await expect(page.getByTestId('wallet-balance-micronoid')).toHaveText('250,000,000 μNOID');

    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('backup-button').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.tar\.gz$/);
    const defaultBackupPath = path.join(tempDownloadDir, download.suggestedFilename());
    await download.saveAs(defaultBackupPath);

    const defaultEntries = listTarEntries(defaultBackupPath);
    expect(defaultEntries).toContain('wallet.receipts');
    expect(defaultEntries).not.toContain('wallet.key');
    expect(defaultEntries).not.toContain('p2p_identity.key');

    const fullBackupRes = await request.get(
      `${E2E_BASE_URL}/api/nodes/${nodeId}/backup?include_wallet=1`,
      { headers: userHeaders },
    );
    expect(fullBackupRes.status()).toBe(200);
    expect(fullBackupRes.headers()['x-noid-backup-includes-wallet']).toBe('true');
    const fullBackupPath = path.join(tempDownloadDir, `full-${nodeId}.tar.gz`);
    writeFileSync(fullBackupPath, await fullBackupRes.body());

    const fullEntries = listTarEntries(fullBackupPath);
    expect(fullEntries).toContain('wallet.receipts');
    expect(fullEntries).toContain('wallet.key');
    expect(fullEntries).toContain('p2p_identity.key');
    expect(readTarEntry(fullBackupPath, 'wallet.key')).toContain(MOCK_WALLET_KEY_MARKER);
    expect(readTarEntry(fullBackupPath, 'p2p_identity.key')).toContain(MOCK_P2P_KEY_MARKER);

    // 7. Tab 3 (RPC Playground) and Tab 4 (Logs & Metrics).
    await page.getByTestId('tab-playground').click();
    await page.getByTestId('rpc-preset-getChainInfo').click();
    await page.getByTestId('rpc-send-button').click();
    await expect(page.getByTestId('rpc-response-status')).toHaveText('HTTP 200');
    await expect(page.getByTestId('rpc-response-body')).toContainText('"jsonrpc": "2.0"');

    await page.getByTestId('tab-logs').click();
    await expect
      .poll(async () =>
        parseFormattedInteger(await page.getByTestId('metric-total-requests').innerText()),
      )
      .toBeGreaterThan(0);
    await expect
      .poll(async () =>
        parseFormattedInteger(await page.getByTestId('metric-error-count').innerText()),
      )
      .toBeGreaterThan(0);
    await expect(page.getByTestId('logs-output')).toContainText('mock-node');

    // 8. Token rotation on Overview tab invalidates old token and enables rotated token.
    await page.getByTestId('tab-overview').click();
    await page.getByTestId('rotate-token-button').click();
    await expect(page.getByTestId('rotate-token-confirm-panel')).toBeVisible();
    await page.getByTestId('confirm-rotate-token-button').click();
    await expect(page.getByTestId('rotate-token-success')).toBeVisible();

    await page.getByTestId('toggle-token-visibility-button').click();
    await expect(tokenEl).toHaveAttribute('data-revealed', 'true');
    const rotatedToken = (await tokenEl.innerText()).trim();
    expect(rotatedToken.length).toBeGreaterThanOrEqual(32);
    expect(rotatedToken).not.toBe(oldToken);

    const storedNodeSession = await page.evaluate(() =>
      window.sessionStorage.getItem('noid-cloud:active-node'),
    );
    expect(storedNodeSession).toBeTruthy();
    const parsedNodeSession = JSON.parse(storedNodeSession!) as { token: string; nodeId: string };
    expect(parsedNodeSession.nodeId).toBe(nodeId);
    expect(parsedNodeSession.token).toBe(rotatedToken);

    await page.getByTestId('toggle-token-visibility-button').click();
    await expect(tokenEl).toHaveAttribute('data-revealed', 'false');

    const oldTokenRpcRes = await request.post(expectedRpcUrl, {
      headers: {
        'Content-Type': 'application/json',
        Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
        Authorization: `Bearer ${oldToken}`,
      },
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 201,
        method: 'paranoid_getContractProtocol',
        params: [],
      }),
    });
    expect(oldTokenRpcRes.status()).toBe(401);

    const rotatedRpcHeaders = {
      'Content-Type': 'application/json',
      Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
      Authorization: `Bearer ${rotatedToken}`,
    };
    const newTokenRpcRes = await request.post(expectedRpcUrl, {
      headers: rotatedRpcHeaders,
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 202,
        method: 'paranoid_getContractProtocol',
        params: [],
      }),
    });
    expect(newTokenRpcRes.status()).toBe(200);

    const statusWithUserJwt = await request.get(`${E2E_BASE_URL}/api/nodes/${nodeId}/status`, {
      headers: userHeaders,
    });
    expect(statusWithUserJwt.status()).toBe(200);

    const logsRes = await request.get(`${E2E_BASE_URL}/api/nodes/${nodeId}/logs?tail=50`, {
      headers: userHeaders,
    });
    expect(logsRes.status()).toBe(200);
    const logsJson = (await logsRes.json()) as { lines: string[]; tail: number; truncated: boolean };
    const joinedLogs = logsJson.lines.join('\n');
    expect(joinedLogs).toContain('mock-node');
    expect(joinedLogs).not.toContain(oldToken);
    expect(joinedLogs).not.toContain(rotatedToken);

    // 9. Tab 5 (Billing & Settings): billing placeholders + Danger Zone.
    await page.getByTestId('tab-billing').click();
    await expect(page.getByTestId('billing-section')).toBeVisible();
    await expect(page.getByTestId('payment-rails-badge')).toBeVisible();
    await expect(page.getByTestId('pay-noid-button')).toBeDisabled();
    await expect(page.getByTestId('pay-card-button')).toBeDisabled();
    await expect(page.getByTestId('danger-zone')).toBeVisible();
    await expect(page.getByTestId('danger-zone').getByTestId('destroy-button')).toBeVisible();

    // 10. Suspend lifecycle: 402 on RPC, sealed .enc keys on volume, decrypted in-memory backup, UI banner.
    const adminHeaders = { Authorization: `Bearer ${E2E_ADMIN_API_KEY}` };
    const suspendRes = await request.post(`${E2E_BASE_URL}/api/admin/nodes/${nodeId}/suspend`, {
      headers: adminHeaders,
    });
    expect(suspendRes.status()).toBe(200);
    const suspendJson = (await suspendRes.json()) as { status: string };
    expect(suspendJson.status).toBe('suspended');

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
    const suspendedRpcBody = (await suspendedRpcRes.json()) as { error?: string };
    expect(suspendedRpcBody.error ?? '').toContain('Node suspended: payment required');

    const sealedFiles = listVolumeFiles(volumeName);
    expect(sealedFiles).toContain('wallet.key.enc');
    expect(sealedFiles).toContain('p2p_identity.key.enc');
    expect(sealedFiles).not.toContain('wallet.key');
    expect(sealedFiles).not.toContain('p2p_identity.key');

    const suspendedBackupRes = await request.get(
      `${E2E_BASE_URL}/api/nodes/${nodeId}/backup?include_wallet=1`,
      { headers: userHeaders },
    );
    expect(suspendedBackupRes.status()).toBe(200);
    const suspendedBackupPath = path.join(tempDownloadDir, `suspended-full-${nodeId}.tar.gz`);
    writeFileSync(suspendedBackupPath, await suspendedBackupRes.body());

    const suspendedBackupEntries = listTarEntries(suspendedBackupPath);
    expect(suspendedBackupEntries).toContain('wallet.key');
    expect(suspendedBackupEntries).toContain('p2p_identity.key');
    expect(suspendedBackupEntries.some((entry) => entry.endsWith('.enc'))).toBe(false);
    expect(readTarEntry(suspendedBackupPath, 'wallet.key')).toContain(MOCK_WALLET_KEY_MARKER);
    expect(readTarEntry(suspendedBackupPath, 'p2p_identity.key')).toContain(MOCK_P2P_KEY_MARKER);

    // Confirm plaintext keys were never written back into the dormant volume during backup.
    const postBackupFiles = listVolumeFiles(volumeName);
    expect(postBackupFiles).toContain('wallet.key.enc');
    expect(postBackupFiles).toContain('p2p_identity.key.enc');
    expect(postBackupFiles).not.toContain('wallet.key');
    expect(postBackupFiles).not.toContain('p2p_identity.key');

    await page.reload();
    await expect(page.getByTestId('suspended-banner')).toBeVisible();

    // 11. Reactivate lifecycle: unseal keys, remove .enc files, and restore RPC 200.
    const extendRes = await request.post(`${E2E_BASE_URL}/api/admin/nodes/${nodeId}/extend`, {
      headers: {
        ...adminHeaders,
        'Content-Type': 'application/json',
      },
      data: JSON.stringify({ days: 30 }),
    });
    expect(extendRes.status()).toBe(200);
    const extendJson = (await extendRes.json()) as { status: string };
    expect(extendJson.status).toBe('active');

    const restoredFiles = listVolumeFiles(volumeName);
    expect(restoredFiles).toContain('wallet.key');
    expect(restoredFiles).toContain('p2p_identity.key');
    expect(restoredFiles).not.toContain('wallet.key.enc');
    expect(restoredFiles).not.toContain('p2p_identity.key.enc');

    await expect
      .poll(
        async () => {
          const res = await request.post(expectedRpcUrl, {
            headers: rotatedRpcHeaders,
            data: JSON.stringify({
              jsonrpc: '2.0',
              id: 302,
              method: 'paranoid_getContractProtocol',
              params: [],
            }),
          });
          return res.status();
        },
        { timeout: 15_000, intervals: [250, 500, 1000] },
      )
      .toBe(200);

    await page.reload();
    await expect(page.getByTestId('active-node-view')).toBeVisible();
    await expect(page.getByTestId('suspended-banner')).toHaveCount(0);

    // 12. Terminate node via Billing & Settings -> Danger Zone.
    await page.getByTestId('tab-billing').click();
    await page.getByTestId('destroy-button').click();
    await expect(page.getByTestId('destroy-confirm-panel')).toBeVisible();
    await page.getByTestId('confirm-destroy-button').click();

    await expect(page.getByTestId('launch-view')).toBeVisible();
    await expect(page.getByTestId('capacity-readout')).toContainText(
      `0 / ${E2E_MAX_CONCURRENT_NODES}`,
    );

    const postDestroyRpc = await request.post(expectedRpcUrl, {
      headers: rotatedRpcHeaders,
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 303,
        method: 'paranoid_getContractProtocol',
        params: [],
      }),
    });
    expect(postDestroyRpc.status()).toBe(404);

    expect(dockerObjectExists('container', containerName)).toBe(false);
    expect(dockerObjectExists('volume', volumeName)).toBe(false);

    expect(pageErrors, `Unexpected browser page errors: ${pageErrors.join('; ')}`).toHaveLength(0);
  } finally {
    if (existsSync(tempDownloadDir)) {
      rmSync(tempDownloadDir, { recursive: true, force: true });
    }
  }
});
