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

test('full lifecycle: launch UI, live status, CORS/RPC guardrails, lossless u64, backups, and destroy', async ({
  page,
}, testInfo) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const screenshotDir = getScreenshotDir(testInfo.outputDir);
  const tempDownloadDir = path.join(tmpdir(), `noid-cloud-e2e-dl-${Date.now()}`);
  mkdirSync(tempDownloadDir, { recursive: true });

  let nodeId = '';

  try {
    // 1. Load Launch View and verify safety banner + initial capacity.
    await page.goto('/');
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

    // 3. Wait for live status polling to report Running/Synced and populated metrics.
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
    const bearerToken = (await tokenEl.innerText()).trim();
    expect(bearerToken.length).toBeGreaterThanOrEqual(32);
    await expect(curlSnippetEl).toContainText(bearerToken);

    await page.getByTestId('copy-token-button').click();
    await expect(page.getByTestId('copy-token-button')).toContainText('Copied');
    const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboardText).toBe(bearerToken);

    // Mask token again before capturing screenshot so no secret appears in images.
    await page.getByTestId('toggle-token-visibility-button').click();
    await expect(tokenEl).toHaveAttribute('data-revealed', 'false');
    await expect(curlSnippetEl).toContainText('<your-bearer-token>');
    await expect(curlSnippetEl).not.toContainText(bearerToken);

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
    const allowedPreflight = await fetch(expectedRpcUrl, {
      method: 'OPTIONS',
      headers: {
        Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization, Content-Type',
      },
    });
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get('access-control-allow-origin')).toBe(
      E2E_ALLOWED_CLAUSE_ORIGIN,
    );

    const disallowedPreflight = await fetch(expectedRpcUrl, {
      method: 'OPTIONS',
      headers: {
        Origin: E2E_DISALLOWED_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Authorization, Content-Type',
      },
    });
    expect(disallowedPreflight.status).toBe(403);
    expect(disallowedPreflight.headers.get('access-control-allow-origin')).toBeNull();

    // 7. Allowed JSON-RPC request with allowed CORS origin + Bearer token -> 200.
    const protocolRes = await fetch(expectedRpcUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'paranoid_getContractProtocol',
        params: [],
      }),
    });
    expect(protocolRes.status).toBe(200);
    expect(protocolRes.headers.get('access-control-allow-origin')).toBe(
      E2E_ALLOWED_CLAUSE_ORIGIN,
    );
    const protocolJson = (await protocolRes.json()) as {
      jsonrpc: string;
      id: number;
      result: { abi_version: number; runtime_available: boolean };
    };
    expect(protocolJson.jsonrpc).toBe('2.0');
    expect(protocolJson.id).toBe(1);
    expect(protocolJson.result.abi_version).toBe(3);
    expect(protocolJson.result.runtime_available).toBe(true);

    // 8. Lossless u64 > 2^53 - 1 preserved verbatim across gateway + mock node.
    const rawU64Payload = `{"jsonrpc":"2.0","id":2,"method":"paranoid_createObject","params":[{"kind":"custom_program","definition":{"max_payout_micronoid":${MAX_U64},"deadline_height":${MAX_U64}}}]}`;
    const u64Res = await fetch(expectedRpcUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
        Authorization: `Bearer ${bearerToken}`,
      },
      body: rawU64Payload,
    });
    expect(u64Res.status).toBe(200);
    const u64RawText = await u64Res.text();
    expect(u64RawText).toContain(`"max_payout_micronoid":${MAX_U64}`);
    expect(u64RawText).toContain(`"deadline_height":${MAX_U64}`);
    expect(u64RawText).not.toContain(ROUNDED_U64);

    // 9. Batch JSON-RPC array -> 400.
    const batchRes = await fetch(expectedRpcUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'paranoid_getContractProtocol', params: [] },
        { jsonrpc: '2.0', id: 2, method: 'paranoid_getContractProtocol', params: [] },
      ]),
    });
    expect(batchRes.status).toBe(400);

    // 10. Blocked JSON-RPC method -> 403.
    const blockedRes = await fetch(expectedRpcUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'paranoid_getBalance',
        params: [],
      }),
    });
    expect(blockedRes.status).toBe(403);

    // 11. Default backup via UI download button excludes key material.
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

    // 12. Explicit ?include_wallet=1 backup via API includes wallet.key and p2p_identity.key.
    const fullBackupRes = await fetch(`${E2E_BASE_URL}/api/nodes/${nodeId}/backup?include_wallet=1`, {
      headers: {
        Authorization: `Bearer ${bearerToken}`,
      },
    });
    expect(fullBackupRes.status).toBe(200);
    expect(fullBackupRes.headers.get('x-noid-backup-includes-wallet')).toBe('true');
    const fullBackupBuf = Buffer.from(await fullBackupRes.arrayBuffer());
    expect(fullBackupBuf.byteLength).toBeGreaterThan(0);
    const fullBackupPath = path.join(tempDownloadDir, `full-${nodeId}.tar.gz`);
    writeFileSync(fullBackupPath, fullBackupBuf);

    const fullEntries = listTarEntries(fullBackupPath);
    expect(fullEntries).toContain('wallet.receipts');
    expect(fullEntries).toContain('wallet.key');
    expect(fullEntries).toContain('p2p_identity.key');

    // 13. Destroy node via UI two-step confirmation.
    await page.getByTestId('destroy-button').click();
    await expect(page.getByTestId('destroy-confirm-panel')).toBeVisible();
    await page.getByTestId('confirm-destroy-button').click();

    await expect(page.getByTestId('launch-view')).toBeVisible();
    await expect(page.getByTestId('capacity-readout')).toContainText(
      `0 / ${E2E_MAX_CONCURRENT_NODES}`,
    );

    // 14. Confirm subsequent RPC call returns 404, and Docker container + volume are gone.
    const postDestroyRpc = await fetch(expectedRpcUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: E2E_ALLOWED_CLAUSE_ORIGIN,
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'paranoid_getContractProtocol',
        params: [],
      }),
    });
    expect(postDestroyRpc.status).toBe(404);

    expect(dockerObjectExists('container', containerName)).toBe(false);
    expect(dockerObjectExists('volume', volumeName)).toBe(false);

    expect(pageErrors, `Unexpected browser page errors: ${pageErrors.join('; ')}`).toHaveLength(0);
  } finally {
    if (existsSync(tempDownloadDir)) {
      rmSync(tempDownloadDir, { recursive: true, force: true });
    }
  }
});
