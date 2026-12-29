import { isIPv6 } from 'node:net';
import {
  MAX_RPC_BODY_BYTES,
  type NodeRecord,
  type NodeStatusResponse,
  type NodeWalletInfo,
} from '@noid-cloud/shared';
import { isContentLengthTooLarge, readStreamWithLimit } from '../middleware/body.js';
import { parseJsonLosslessU64, parseU64Field, type DockerClient } from './docker.js';

const STATUS_RPC_TIMEOUT_MS = 5_000;
const SAFE_HOST_LABEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/;
const MAX_HOST_LENGTH = 253;

function emptyWallet(): NodeWalletInfo {
  return { address: null, balanceMicronoid: null };
}

function isSafeInternalHost(host: string): boolean {
  if (host.length === 0 || host.length > MAX_HOST_LENGTH) {
    return false;
  }
  if (/[\s@/?#\\]/.test(host)) {
    return false;
  }
  return SAFE_HOST_LABEL_RE.test(host) || isIPv6(host) !== false;
}

function buildRpcUrl(internalHost: string, rpcPort: number): string | null {
  if (!isSafeInternalHost(internalHost)) {
    return null;
  }
  if (!Number.isInteger(rpcPort) || rpcPort < 1 || rpcPort > 65_535) {
    return null;
  }
  const formattedHost = isIPv6(internalHost) ? `[${internalHost}]` : internalHost;
  try {
    const url = new URL(`http://${formattedHost}:${rpcPort}/`);
    if (
      url.protocol !== 'http:' ||
      url.pathname !== '/' ||
      url.search !== '' ||
      url.hash !== '' ||
      url.username !== '' ||
      url.password !== '' ||
      Number(url.port) !== rpcPort
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

async function callInternalRpc(
  url: string,
  method: string,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params: [], id: 1 }),
    redirect: 'manual',
    signal: AbortSignal.timeout(STATUS_RPC_TIMEOUT_MS),
  });

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Unexpected redirect (${response.status}) from node RPC`);
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Node RPC ${method} returned HTTP ${response.status}`);
  }

  if (
    isContentLengthTooLarge(
      response.headers.get('content-length') ?? undefined,
      MAX_RPC_BODY_BYTES,
    )
  ) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Node RPC ${method} response exceeds ${MAX_RPC_BODY_BYTES} bytes`);
  }

  const bodyRead = await readStreamWithLimit(response.body, MAX_RPC_BODY_BYTES);
  if (!bodyRead.ok) {
    throw new Error(`Failed to read Node RPC ${method} response (${bodyRead.reason})`);
  }

  const payload = parseJsonLosslessU64(bodyRead.text);
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error(`Invalid JSON-RPC response for ${method}`);
  }

  const obj = payload as Record<string, unknown>;
  if ('error' in obj && obj.error !== undefined && obj.error !== null) {
    throw new Error(`JSON-RPC error from ${method}`);
  }

  return obj.result;
}

function baseStatusResponse(
  node: NodeRecord,
  status: NodeStatusResponse['status'] = node.status,
): NodeStatusResponse {
  return {
    status,
    plan: node.plan,
    blockHeight: null,
    peers: null,
    synced: false,
    paidUntil: node.paidUntil,
    suspendedAt: node.suspendedAt,
    wallet: emptyWallet(),
  };
}

/**
 * Polls container state via Docker inspect, then queries the tenant node's internal
 * RPC (`paranoid_getChainInfo`, `paranoid_getPeerCount`, `paranoid_getNodeStatus`,
 * `paranoid_walletStatus`) with no `Origin` or `Authorization` headers. Uses lossless
 * `u64` JSON parsing for `balance_micronoid` and falls back gracefully to
 * `docker.execCliStatus` / `docker.execCliWallet` for any missing fields.
 *
 * Skips Docker inspect and RPC immediately for `deleted` and `suspended` nodes.
 */
export async function pollNodeStatus(
  node: NodeRecord,
  docker: Pick<DockerClient, 'inspectContainer' | 'execCliStatus'> &
    Partial<Pick<DockerClient, 'execCliWallet'>>,
  fetchImpl: typeof fetch = fetch,
): Promise<NodeStatusResponse> {
  if (node.status === 'deleted' || node.status === 'suspended' || !node.containerId) {
    return baseStatusResponse(node);
  }

  let inspect: Awaited<ReturnType<DockerClient['inspectContainer']>>;
  try {
    inspect = await docker.inspectContainer(node.containerId);
  } catch {
    return baseStatusResponse(node);
  }

  if (!inspect.running) {
    return baseStatusResponse(node);
  }

  let blockHeight: number | null = null;
  let peers: number | null = null;
  let synced: boolean | null = null;
  const wallet: NodeWalletInfo = emptyWallet();

  const internalHost = node.internalHost ?? inspect.internalIp;
  const rpcUrl = internalHost ? buildRpcUrl(internalHost, node.rpcPort) : null;

  if (rpcUrl) {
    const [chainInfoRes, peerCountRes, nodeStatusRes, walletStatusRes] = await Promise.allSettled([
      callInternalRpc(rpcUrl, 'paranoid_getChainInfo', fetchImpl),
      callInternalRpc(rpcUrl, 'paranoid_getPeerCount', fetchImpl),
      callInternalRpc(rpcUrl, 'paranoid_getNodeStatus', fetchImpl),
      callInternalRpc(rpcUrl, 'paranoid_walletStatus', fetchImpl),
    ]);

    if (chainInfoRes.status === 'fulfilled') {
      const value = chainInfoRes.value;
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        blockHeight = parseNonNegativeInt((value as Record<string, unknown>).height);
      }
    }

    if (peerCountRes.status === 'fulfilled') {
      const value = peerCountRes.value;
      const direct = parseNonNegativeInt(value);
      if (direct !== null) {
        peers = direct;
      } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const obj = value as Record<string, unknown>;
        peers = parseNonNegativeInt(obj.peers ?? obj.count);
      }
    }

    if (nodeStatusRes.status === 'fulfilled') {
      const value = nodeStatusRes.value;
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const rawSynced = (value as Record<string, unknown>).synced;
        if (typeof rawSynced === 'boolean') {
          synced = rawSynced;
        }
      }
    }

    if (walletStatusRes.status === 'fulfilled') {
      const value = walletStatusRes.value;
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const obj = value as Record<string, unknown>;
        if (typeof obj.address === 'string' && obj.address.trim().length > 0) {
          wallet.address = obj.address.trim();
        }
        wallet.balanceMicronoid = parseU64Field(obj.balance_micronoid ?? obj.balanceMicronoid);
      }
    }
  }

  if (blockHeight === null || peers === null || synced === null) {
    try {
      const cli = await docker.execCliStatus(node.containerId);
      if (blockHeight === null) {
        blockHeight = cli.blockHeight;
      }
      if (peers === null) {
        peers = cli.peers;
      }
      if (synced === null) {
        synced = cli.synced;
      }
    } catch {
      // Gracefully keep whatever partial data RPC provided.
    }
  }

  if ((wallet.address === null || wallet.balanceMicronoid === null) && docker.execCliWallet) {
    try {
      const cliWallet = await docker.execCliWallet(node.containerId);
      if (wallet.address === null) {
        wallet.address = cliWallet.address;
      }
      if (wallet.balanceMicronoid === null) {
        wallet.balanceMicronoid = cliWallet.balanceMicronoid;
      }
    } catch {
      // Gracefully keep whatever partial wallet data RPC provided (real nodes take ~25-50s to init wallet.key).
    }
  }

  return {
    status: 'active',
    plan: node.plan,
    blockHeight,
    peers,
    synced: synced ?? false,
    paidUntil: node.paidUntil,
    suspendedAt: node.suspendedAt,
    wallet,
  };
}
