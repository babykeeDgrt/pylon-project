import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  E2E_ALLOWED_CLAUSE_ORIGIN,
  E2E_BASE_URL,
  E2E_DISALLOWED_ORIGIN,
  E2E_DOCKER_NETWORK,
  E2E_MAX_CONCURRENT_NODES,
  E2E_STATE_FILE,
  type E2EState,
} from './env.js';

const MAX_U64 = '18446744073709551615';
const ROUNDED_U64 = '18446744073709552000';
const MOCK_WALLET_ADDRESS = 'o1mock00000000000000000000000000000000000000000000000000000000';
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

function listTarEntries(archivePath: string): string[] {
  const output = execFileSync('tar', ['-tzf', archivePath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((entry) => entry.replace(/^\.\//, ''));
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

test('full lifecycle: 01 branding, denylist/batch RPC, lossless u64, wallet/backups, playground, logs/metrics, token rotation, and destroy', async ({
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
    // 1. Load Launch View and verify 01 branding, safety banner, and initial capacity.
    await page.goto('/');
    await expect(page).toHaveTitle(/01/);
    await expect(page.locator('header')).toContainText('01');
    await expect(page.getByTestId('safety-banner')).toBeVisible();
    await expect(page.getByTestId('launch-view')).toBeVisible();
    await expect(page.getByTestId('capacity-readout')).toContainText(
      `0 / ${E2E_MAX_CONCURRENT_NODES}`,
    );
    await expect(page.getByTestId('health-db-status')).toContainText('DB: OK');
    await expect(page.getByTestId('health-hw-status')).toContainText('HW: Skipped');
    await expect(page.getByTestId('mock-mode-badge')).toBeVisible();
    await expect(page.getByTestId('launch-view')).toContainText('No host ports published');
    await expect(page.getByTestId('launch-view')).not.toContainText('Internal network only');

    await page.screenshot({
      path: path.join(screenshotDir, 'launch-view.png'),
      fullPage: true,
    });

    // 2. Launch a dev node from the UI.
    await page.getByTestId('launch-button').click();
    await expect(page.getByTestId('active-node-view')).toBeVisible();
    await expect(page.getByTestId('safety-banner')).toBeVisible();

    nodeId = (await page.getByTestId('node-id').innerText()).trim();
    expect(nodeId).toMatch(/^[a-zA-Z0-9-]+$/);
    recordCreatedNodeId(nodeId);

    // 3. Wait for live status polling to report Synced/Running and populated metrics.
    await expect(page.getByTestId('status-badge')).toHaveText(/Running|Synced/);
    await expect(page.getByTestId('block-height')).toHaveText(/^\d[\d,]*$/);
    await expect(page.getByTestId('peer-count')).toHaveText(/^\d[\d,]*$/);
    await expect(page.getByTestId('ttl-countdown')).not.toHaveText(/^\s*$/);

    const expectedRpcUrl = `${E2E_BASE_URL}/rpc/${nodeId}`;
    await expect(page.getByTestId('rpc-url')).toHaveText(expectedRpcUrl);

    // 4. Verify bearer token starts masked, toggles reveal, and copies cleanly.
    const tokenEl = page.getByTestId('bearer-token');
    const curlSnippetEl = page.getByTestId('curl-snippet');
    await expect(tokenEl).toHaveAttribute('data-revealed', 'false');
    await expect(curlSnippetEl).toContainText('<your-bearer-token>');

    await page.getByTestId('toggle-token-visibility-button').click();
    await expect(tokenEl).toHaveAttribute('data-revealed', 'true');
    const oldToken = (await tokenEl.innerText()).trim();
    expect(oldToken.length).toBeGreaterThanOrEqual(32);
    await expect(curlSnippetEl).toContainText(oldToken);

    await page.getByTestId('copy-token-button').click();
    await expect(page.getByTestId('copy-token-button')).toContainText('Copied');
    const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboardText).toBe(oldToken);

    // Mask token again before capturing screenshot so no secret appears in images.
    await page.getByTestId('toggle-token-visibility-button').click();
    await expect(tokenEl).toHaveAttribute('data-revealed', 'false');
    await expect(curlSnippetEl).toContainText('<your-bearer-token>');
    await expect(curlSnippetEl).not.toContainText(oldToken);

    await page.screenshot({
      path: path.join(screenshotDir, 'active-node-view.png'),
      fullPage: true,
    });

    // 5. Verify tenant container isolation: zero published host ports + non-internal bridge network.
    const containerName = `parano1d-${nodeId}`;
    const volumeName = `noid-node-${nodeId}`;

    const containerInfo = dockerInspectJson<{
      HostConfig: { PortBindings: Record<string, unknown> | null };
      NetworkSettings: { Ports: Record<string, unknown[] | null> };
    }>([containerName]);

    const portBindings = containerInfo.HostConfig.PortBindings ?? {};
    expect(Object.keys(portBindings)).toHaveLength(0);

    const exposedMappings = Object.entries(containerInfo.NetworkSettings.Ports ?? {});
    for (const [portKey, bindings] of exposedMappings) {
      expect(bindings, `Expected zero host bindings for container port ${portKey}`).toBeNull();
    }

    const networkInfo = dockerInspectJson<{ Driver: string; Internal: boolean }>([
      E2E_DOCKER_NETWORK,
    ]);
    expect(networkInfo.Driver).toBe('bridge');
    expect(networkInfo.Internal).toBe(false);

    // 6. CORS preflight: allowed origin -> 204, disallowed origin -> 403.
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

    // 7. Allowed JSON-RPC methods succeed (200), including wallet and native-intent RPCs.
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
    expect(protocolJson.jsonrpc).toBe('2.0');
    expect(protocolJson.id).toBe(1);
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

    // 8. All 6 denylisted methods return 403.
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

    // 9. JSON-RPC batch arrays: valid 200, mixed with blocked method 403, empty/oversized 400.
    const validBatchRes = await request.post(expectedRpcUrl, {
      headers: rpcHeaders,
      data: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'paranoid_getChainInfo', params: [] },
        { jsonrpc: '2.0', id: 2, method: 'paranoid_getContractProtocol', params: [] },
      ]),
    });
    expect(validBatchRes.status()).toBe(200);
    const validBatchJson = (await validBatchRes.json()) as Array<{ id: number; result?: unknown }>;
    expect(Array.isArray(validBatchJson)).toBe(true);
    expect(validBatchJson).toHaveLength(2);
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

    // 10. Lossless u64 > 2^53 - 1 preserved verbatim (single call and inside a batch).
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

    // 11. Node Wallet & Backup tab: address, formatted NOID + μNOID balance, ABI 3 note, and backups.
    await page.getByTestId('tab-wallet').click();
    await expect(page.getByTestId('wallet-address')).toHaveText(MOCK_WALLET_ADDRESS);
    await expect(page.getByTestId('wallet-balance-noid')).toHaveText('250 NOID');
    await expect(page.getByTestId('wallet-balance-micronoid')).toHaveText('250,000,000 μNOID');
    await expect(page.getByTestId('wallet-funding-note')).toContainText('ABI 3');
    await expect(page.getByTestId('wallet-funding-note')).toContainText(
      'paranoid_prepareNativeIntent',
    );
    await expect(page.getByTestId('wallet-funding-note')).toContainText('paranoid_submitTxIntent');

    // Default backup via UI excludes key material.
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('backup-button').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.tar\.gz$/);
    const defaultBackupPath = path.join(tempDownloadDir, download.suggestedFilename());
    await download.saveAs(defaultBackupPath);

    const defaultEntries = listTarEntries(defaultBackupPath);
    expect(defaultEntries.length).toBeGreaterThan(0);
    expect(defaultEntries).toContain('wallet.receipts');
    expect(defaultEntries).not.toContain('wallet.key');
    expect(defaultEntries).not.toContain('p2p_identity.key');

    // Opt-in ?include_wallet=1 backup includes wallet.key and p2p_identity.key.
    const fullBackupRes = await request.get(
      `${E2E_BASE_URL}/api/nodes/${nodeId}/backup?include_wallet=1`,
      {
        headers: {
          Authorization: `Bearer ${oldToken}`,
        },
      },
    );
    expect(fullBackupRes.status()).toBe(200);
    expect(fullBackupRes.headers()['x-noid-backup-includes-wallet']).toBe('true');
    const fullBackupBuf = await fullBackupRes.body();
    expect(fullBackupBuf.byteLength).toBeGreaterThan(0);
    const fullBackupPath = path.join(tempDownloadDir, `full-${nodeId}.tar.gz`);
    writeFileSync(fullBackupPath, fullBackupBuf);

    const fullEntries = listTarEntries(fullBackupPath);
    expect(fullEntries).toContain('wallet.receipts');
    expect(fullEntries).toContain('wallet.key');
    expect(fullEntries).toContain('p2p_identity.key');

    // 12. RPC Playground tab: preset request returns HTTP 200 and renders in viewer.
    await page.getByTestId('tab-playground').click();
    await page.getByTestId('rpc-preset-getChainInfo').click();
    await page.getByTestId('rpc-send-button').click();
    await expect(page.getByTestId('rpc-response-status')).toHaveText('HTTP 200');
    await expect(page.getByTestId('rpc-response-body')).toContainText('"jsonrpc": "2.0"');

    // 13. Logs & Metrics tab: metrics reflect prior RPC calls and container logs render cleanly.
    await page.getByTestId('tab-logs').click();
    await expect
      .poll(async () => parseFormattedInteger(await page.getByTestId('metric-total-requests').innerText()))
      .toBeGreaterThan(0);
    await expect
      .poll(async () => parseFormattedInteger(await page.getByTestId('metric-error-count').innerText()))
      .toBeGreaterThan(0);
    await expect(page.getByTestId('logs-output')).toContainText('mock-node');

    // 14. Token rotation on Overview tab immediately invalidates old token and enables new token.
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

    const storedSession = await page.evaluate(() =>
      window.sessionStorage.getItem('noid-cloud:active-node'),
    );
    expect(storedSession).toBeTruthy();
    const parsedSession = JSON.parse(storedSession!) as { token: string; nodeId: string };
    expect(parsedSession.nodeId).toBe(nodeId);
    expect(parsedSession.token).toBe(rotatedToken);

    // Mask rotated token again.
    await page.getByTestId('toggle-token-visibility-button').click();
    await expect(tokenEl).toHaveAttribute('data-revealed', 'false');

    // Old token must fail with 401 on both RPC and status endpoints.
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

    const oldTokenStatusRes = await request.get(`${E2E_BASE_URL}/api/nodes/${nodeId}/status`, {
      headers: { Authorization: `Bearer ${oldToken}` },
    });
    expect(oldTokenStatusRes.status()).toBe(401);

    // New token must succeed with 200 on RPC, status, and logs endpoints.
    const newTokenRpcRes = await request.post(expectedRpcUrl, {
      headers: {
        'Content-Type': 'application/json',
        Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
        Authorization: `Bearer ${rotatedToken}`,
      },
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 202,
        method: 'paranoid_getContractProtocol',
        params: [],
      }),
    });
    expect(newTokenRpcRes.status()).toBe(200);

    const newTokenStatusRes = await request.get(`${E2E_BASE_URL}/api/nodes/${nodeId}/status`, {
      headers: { Authorization: `Bearer ${rotatedToken}` },
    });
    expect(newTokenStatusRes.status()).toBe(200);

    const logsRes = await request.get(`${E2E_BASE_URL}/api/nodes/${nodeId}/logs?tail=50`, {
      headers: { Authorization: `Bearer ${rotatedToken}` },
    });
    expect(logsRes.status()).toBe(200);
    const logsJson = (await logsRes.json()) as {
      lines: string[];
      tail: number;
      truncated: boolean;
    };
    expect(Array.isArray(logsJson.lines)).toBe(true);
    expect(logsJson.tail).toBe(50);
    expect(typeof logsJson.truncated).toBe('boolean');
    const joinedLogs = logsJson.lines.join('\n');
    expect(joinedLogs).toContain('mock-node');
    expect(joinedLogs).not.toContain(oldToken);
    expect(joinedLogs).not.toContain(rotatedToken);

    // 15. Destroy node via UI two-step confirmation (uses the rotated token).
    await page.getByTestId('destroy-button').click();
    await expect(page.getByTestId('destroy-confirm-panel')).toBeVisible();
    await page.getByTestId('confirm-destroy-button').click();

    await expect(page.getByTestId('launch-view')).toBeVisible();
    await expect(page.getByTestId('capacity-readout')).toContainText(
      `0 / ${E2E_MAX_CONCURRENT_NODES}`,
    );

    // 16. Confirm subsequent RPC call with rotated token returns 404, and Docker objects are gone.
    const postDestroyRpc = await request.post(expectedRpcUrl, {
      headers: {
        'Content-Type': 'application/json',
        Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
        Authorization: `Bearer ${rotatedToken}`,
      },
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 203,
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
