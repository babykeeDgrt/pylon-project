import { isIPv6 } from 'node:net';
import type { NodeRecord, NodeStatusResponse } from '@noid-cloud/shared';
import type { DockerClient } from './docker.js';

const STATUS_RPC_TIMEOUT_MS = 5_000;
const SAFE_HOST_LABEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/;
const MAX_HOST_LENGTH = 253;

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

  const payload: unknown = await response.json();
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error(`Invalid JSON-RPC response for ${method}`);
  }

  const obj = payload as Record<string, unknown>;
  if ('error' in obj && obj.error !== undefined && obj.error !== null) {
    throw new Error(`JSON-RPC error from ${method}`);
  }

  return obj.result;
}

/**
 * Polls container state via Docker inspect, then queries the tenant node's internal
 * RPC (`paranoid_getChainInfo`, `paranoid_getPeerCount`, `paranoid_getNodeStatus`)
 * with no `Origin` or `Authorization` headers. Falls back gracefully to
 * `docker.execCliStatus` for any missing fields.
 */
export async function pollNodeStatus(
  node: NodeRecord,
  docker: Pick<DockerClient, 'inspectContainer' | 'execCliStatus'>,
  fetchImpl: typeof fetch = fetch,
): Promise<NodeStatusResponse> {
  if (node.status === 'destroyed') {
    return {
      status: 'destroyed',
      blockHeight: null,
      peers: null,
      synced: false,
      expiresAt: node.expiresAt,
    };
  }

  if (!node.containerId) {
    return {
      status: node.status,
      blockHeight: null,
      peers: null,
      synced: false,
      expiresAt: node.expiresAt,
    };
  }

  let inspect: Awaited<ReturnType<DockerClient['inspectContainer']>>;
  try {
    inspect = await docker.inspectContainer(node.containerId);
  } catch {
    return {
      status: 'error',
      blockHeight: null,
      peers: null,
      synced: false,
      expiresAt: node.expiresAt,
    };
  }

  if (!inspect.running) {
    const mappedStatus =
      node.status === 'provisioning' &&
      (inspect.status === 'created' || inspect.status === 'restarting')
        ? 'provisioning'
        : 'error';
    return {
      status: mappedStatus,
      blockHeight: null,
      peers: null,
      synced: false,
      expiresAt: node.expiresAt,
    };
  }

  let blockHeight: number | null = null;
  let peers: number | null = null;
  let synced: boolean | null = null;

  const internalHost = node.internalHost ?? inspect.internalIp;
  const rpcUrl = internalHost ? buildRpcUrl(internalHost, node.rpcPort) : null;

  if (rpcUrl) {
    const [chainInfoRes, peerCountRes, nodeStatusRes] = await Promise.allSettled([
      callInternalRpc(rpcUrl, 'paranoid_getChainInfo', fetchImpl),
      callInternalRpc(rpcUrl, 'paranoid_getPeerCount', fetchImpl),
      callInternalRpc(rpcUrl, 'paranoid_getNodeStatus', fetchImpl),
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

  return {
    status: 'running',
    blockHeight,
    peers,
    synced: synced ?? false,
    expiresAt: node.expiresAt,
  };
}
