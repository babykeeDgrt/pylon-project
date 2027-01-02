import { isIPv6 } from 'node:net';
import {
  DEFAULT_DOCKER_NETWORK,
  DEFAULT_SHARED_POOL_POLL_INTERVAL_MS,
  DEFAULT_SHARED_POOL_SIZE,
  MAX_RPC_BODY_BYTES,
  RPC_GATEWAY_PORT,
  SHARED_POOL_MAX_TIP_LAG_BLOCKS,
  SHARED_POOL_MIN_PEERS,
  stripTrailingSlashes,
  type SharedPoolHealthStatus,
  type SharedPoolStatusResponse,
} from '@noid-cloud/shared';
import { isContentLengthTooLarge, readStreamWithLimit } from '../middleware/body.js';
import type { ContainerInspectInfo, DockerClient } from '../provisioner/docker.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_PARANO1D_IMAGE = 'noid-cloud/parano1d-node:local';
const DEFAULT_PARANO1D_NETWORK = 'mainnet';

export interface SharedPoolNodeTarget {
  id: string;
  url: string;
}

export interface SharedPoolNodeHealth {
  id: string;
  url: string;
  reachable: boolean;
  tipHeight: number | null;
  peers: number | null;
  synced: boolean | null;
  healthy: boolean;
  lastCheckedAt: string | null;
}

export interface SharedPoolRouter {
  getStatus(): SharedPoolStatusResponse;
  getRoutableNodes(excludeIds?: ReadonlySet<string>): SharedPoolNodeTarget[];
}

export type SharedPoolDockerClient = Pick<
  DockerClient,
  'ensureNetwork' | 'createVolume' | 'inspectContainer' | 'startContainer' | 'runNodeContainer'
>;

export interface SharedPoolManagerOptions {
  sharedPoolUrls?: readonly string[];
  sharedPoolSize?: number;
  docker?: SharedPoolDockerClient;
  dockerNetwork?: string;
  parano1dImage?: string;
  parano1dNetwork?: string;
  nodeMemoryLimit?: string;
  nodeCpuLimit?: string;
  rpcGatewayPort?: number;
  pollIntervalMs?: number;
  minPeers?: number;
  maxTipLagBlocks?: number;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

function getErrorText(err: unknown): string {
  if (err instanceof Error) {
    const stderr = (err as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string' && stderr.trim().length > 0) {
      return `${err.message}: ${stderr.trim()}`;
    }
    return err.message;
  }
  return String(err);
}

export function isDockerNotFoundError(err: unknown): boolean {
  const text = getErrorText(err).toLowerCase();
  return text.includes('no such container') || text.includes('no such object');
}

function isDockerAlreadyExistsError(err: unknown): boolean {
  return getErrorText(err).toLowerCase().includes('already exists');
}

function formatInternalRpcUrl(internalIp: string, rpcGatewayPort: number): string {
  const host = isIPv6(internalIp) ? `[${internalIp}]` : internalIp;
  return `http://${host}:${rpcGatewayPort}/`;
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

function extractTipHeight(result: unknown): number | null {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return null;
  }
  return parseNonNegativeInt((result as Record<string, unknown>).height);
}

function extractPeerCount(result: unknown): number | null {
  const direct = parseNonNegativeInt(result);
  if (direct !== null) {
    return direct;
  }
  if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
    const obj = result as Record<string, unknown>;
    return parseNonNegativeInt(obj.peers ?? obj.count);
  }
  return null;
}

function extractSynced(result: unknown): boolean | null {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return null;
  }
  const value = (result as Record<string, unknown>).synced;
  return typeof value === 'boolean' ? value : null;
}

async function callPoolNodeRpc(
  url: string,
  method: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params: [], id: 1 }),
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Unexpected redirect (${response.status}) from shared pool node`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Shared pool RPC ${method} returned HTTP ${response.status}`);
  }

  if (
    isContentLengthTooLarge(
      response.headers.get('content-length') ?? undefined,
      MAX_RPC_BODY_BYTES,
    )
  ) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Shared pool RPC ${method} response exceeds ${MAX_RPC_BODY_BYTES} bytes`);
  }

  const bodyRead = await readStreamWithLimit(response.body, MAX_RPC_BODY_BYTES);
  if (!bodyRead.ok) {
    throw new Error(`Failed to read shared pool RPC ${method} response (${bodyRead.reason})`);
  }

  const payload: unknown = JSON.parse(bodyRead.text);
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error(`Invalid JSON-RPC response for ${method}`);
  }
  const obj = payload as Record<string, unknown>;
  if ('error' in obj && obj.error !== undefined && obj.error !== null) {
    throw new Error(`JSON-RPC error from ${method}`);
  }
  return obj.result;
}

function createInitialHealth(target: SharedPoolNodeTarget): SharedPoolNodeHealth {
  return {
    id: target.id,
    url: target.url,
    reachable: false,
    tipHeight: null,
    peers: null,
    synced: null,
    healthy: false,
    lastCheckedAt: null,
  };
}

/**
 * Manages shared-pool Parano1d RPC nodes in either explicit-URL mode or Docker-managed mode
 * (reusing `DockerClient.runNodeContainer` so containers have zero published host ports and never
 * occupy dedicated-node `nodes` table slots).
 */
export class SharedPoolManager implements SharedPoolRouter {
  private readonly explicitUrls: readonly string[];
  private readonly sharedPoolSize: number;
  private readonly docker: SharedPoolDockerClient | undefined;
  private readonly dockerNetwork: string;
  private readonly parano1dImage: string;
  private readonly parano1dNetwork: string;
  private readonly nodeMemoryLimit: string | undefined;
  private readonly nodeCpuLimit: string | undefined;
  private readonly rpcGatewayPort: number;
  private readonly pollIntervalMs: number;
  private readonly minPeers: number;
  private readonly maxTipLagBlocks: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  private targets: SharedPoolNodeTarget[] = [];
  private healthById = new Map<string, SharedPoolNodeHealth>();
  private highestTip: number | null = null;
  private lastPolledAt: string | null = null;
  private rrCursor = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private lifecycleEpoch = 0;
  private inFlightPoll: Promise<SharedPoolStatusResponse> | null = null;

  constructor(options: SharedPoolManagerOptions = {}) {
    this.explicitUrls = (options.sharedPoolUrls ?? []).map((url) => stripTrailingSlashes(url));
    this.sharedPoolSize = options.sharedPoolSize ?? DEFAULT_SHARED_POOL_SIZE;
    this.docker = options.docker;
    this.dockerNetwork = options.dockerNetwork ?? DEFAULT_DOCKER_NETWORK;
    this.parano1dImage = options.parano1dImage ?? DEFAULT_PARANO1D_IMAGE;
    this.parano1dNetwork = options.parano1dNetwork ?? DEFAULT_PARANO1D_NETWORK;
    this.nodeMemoryLimit = options.nodeMemoryLimit;
    this.nodeCpuLimit = options.nodeCpuLimit;
    this.rpcGatewayPort = options.rpcGatewayPort ?? RPC_GATEWAY_PORT;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_SHARED_POOL_POLL_INTERVAL_MS;
    this.minPeers = options.minPeers ?? SHARED_POOL_MIN_PEERS;
    this.maxTipLagBlocks = options.maxTipLagBlocks ?? SHARED_POOL_MAX_TIP_LAG_BLOCKS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());

    if (this.explicitUrls.length > 0) {
      this.targets = this.explicitUrls.map((url, idx) => ({
        id: `shared-url-${idx + 1}`,
        url,
      }));
      this.healthById = new Map(this.targets.map((target) => [target.id, createInitialHealth(target)]));
    }
  }

  /**
   * Ensures Docker-managed shared-pool containers exist and are running.
   * No-op when explicit `sharedPoolUrls` are configured or `sharedPoolSize === 0`.
   */
  async ensurePoolContainers(): Promise<SharedPoolNodeTarget[]> {
    if (this.explicitUrls.length > 0 || this.sharedPoolSize <= 0) {
      return this.targets.map((target) => ({ ...target }));
    }
    if (!this.docker) {
      throw new Error(
        'Docker client is required when sharedPoolSize > 0 and sharedPoolUrls is empty',
      );
    }

    await this.docker.ensureNetwork(this.dockerNetwork);

    const image = this.parano1dImage;
    const discovered: SharedPoolNodeTarget[] = [];

    for (let i = 1; i <= this.sharedPoolSize; i += 1) {
      const nodeId = `shared-pool-${i}`;
      const containerName = `parano1d-${nodeId}`;
      const volumeName = `noid-shared-pool-${i}`;

      let info: ContainerInspectInfo | null = null;
      try {
        info = await this.docker.inspectContainer(containerName, this.dockerNetwork);
      } catch (err) {
        if (!isDockerNotFoundError(err)) {
          throw err;
        }
      }

      if (info !== null) {
        if (!info.running) {
          await this.docker.startContainer(containerName);
          info = await this.docker.inspectContainer(containerName, this.dockerNetwork);
        }
      } else {
        try {
          await this.docker.createVolume(volumeName);
        } catch (err) {
          if (!isDockerAlreadyExistsError(err)) {
            throw err;
          }
        }
        await this.docker.runNodeContainer({
          nodeId,
          volumeName,
          networkName: this.dockerNetwork,
          image,
          parano1dNetwork: this.parano1dNetwork,
          memoryLimit: this.nodeMemoryLimit,
          cpuLimit: this.nodeCpuLimit,
        });
        info = await this.docker.inspectContainer(containerName, this.dockerNetwork);
      }

      if (!info?.internalIp) {
        throw new Error(
          `Shared pool container ${containerName} has no internal IP on network ${this.dockerNetwork}`,
        );
      }

      discovered.push({
        id: nodeId,
        url: formatInternalRpcUrl(info.internalIp, this.rpcGatewayPort),
      });
    }

    const nextHealth = new Map<string, SharedPoolNodeHealth>();
    for (const target of discovered) {
      const previous = this.healthById.get(target.id);
      nextHealth.set(
        target.id,
        previous && previous.url === target.url ? previous : createInitialHealth(target),
      );
    }
    this.targets = discovered;
    this.healthById = nextHealth;
    return this.targets.map((target) => ({ ...target }));
  }

  /**
   * Probes all configured pool targets concurrently and updates health gating state.
   * Deduplicates overlapping calls via an in-flight guard and discards stale results
   * if `stop()` was called while polling was in flight.
   */
  pollOnce(): Promise<SharedPoolStatusResponse> {
    if (this.inFlightPoll !== null) {
      return this.inFlightPoll;
    }
    const run = this.executePollOnce().finally(() => {
      if (this.inFlightPoll === run) {
        this.inFlightPoll = null;
      }
    });
    this.inFlightPoll = run;
    return run;
  }

  private async executePollOnce(): Promise<SharedPoolStatusResponse> {
    const epoch = this.lifecycleEpoch;
    const targetsSnapshot = this.targets.slice();
    const checkedAt = this.now().toISOString();

    if (targetsSnapshot.length === 0) {
      if (!this.stopped && epoch === this.lifecycleEpoch) {
        this.highestTip = null;
        this.lastPolledAt = checkedAt;
      }
      return this.getStatus();
    }

    const probeResults = await Promise.allSettled(
      targetsSnapshot.map(async (target) => {
        const [chainInfoRes, peerCountRes, nodeStatusRes] = await Promise.allSettled([
          callPoolNodeRpc(target.url, 'paranoid_getChainInfo', this.requestTimeoutMs, this.fetchImpl),
          callPoolNodeRpc(target.url, 'paranoid_getPeerCount', this.requestTimeoutMs, this.fetchImpl),
          callPoolNodeRpc(target.url, 'paranoid_getNodeStatus', this.requestTimeoutMs, this.fetchImpl),
        ]);

        const tipHeight =
          chainInfoRes.status === 'fulfilled' ? extractTipHeight(chainInfoRes.value) : null;
        const peers =
          peerCountRes.status === 'fulfilled' ? extractPeerCount(peerCountRes.value) : null;
        const synced =
          nodeStatusRes.status === 'fulfilled' ? extractSynced(nodeStatusRes.value) : null;
        const reachable =
          chainInfoRes.status === 'fulfilled' || peerCountRes.status === 'fulfilled';

        return {
          target,
          reachable,
          tipHeight,
          peers,
          synced,
        };
      }),
    );

    if (this.stopped || epoch !== this.lifecycleEpoch) {
      return this.getStatus();
    }

    let highestTip: number | null = null;
    const preliminary = probeResults.map((result, idx) => {
      if (result.status === 'rejected') {
        return {
          target: targetsSnapshot[idx]!,
          reachable: false,
          tipHeight: null,
          peers: null,
          synced: null,
        };
      }
      const value = result.value;
      if (value.reachable && value.tipHeight !== null) {
        highestTip = highestTip === null ? value.tipHeight : Math.max(highestTip, value.tipHeight);
      }
      return value;
    });

    const nextHealth = new Map<string, SharedPoolNodeHealth>();
    for (const item of preliminary) {
      const healthy =
        item.reachable &&
        item.peers !== null &&
        item.peers >= this.minPeers &&
        item.tipHeight !== null &&
        highestTip !== null &&
        highestTip - item.tipHeight <= this.maxTipLagBlocks &&
        item.synced !== false;

      nextHealth.set(item.target.id, {
        id: item.target.id,
        url: item.target.url,
        reachable: item.reachable,
        tipHeight: item.tipHeight,
        peers: item.peers,
        synced: item.synced,
        healthy,
        lastCheckedAt: checkedAt,
      });
    }

    this.healthById = nextHealth;
    this.highestTip = highestTip;
    this.lastPolledAt = checkedAt;
    return this.getStatus();
  }

  getNodeHealth(): SharedPoolNodeHealth[] {
    return this.targets.map((target) => {
      const health = this.healthById.get(target.id) ?? createInitialHealth(target);
      return { ...health };
    });
  }

  getStatus(): SharedPoolStatusResponse {
    const totalNodes = this.targets.length;
    let healthyNodes = 0;
    let reachableNodes = 0;
    for (const target of this.targets) {
      const health = this.healthById.get(target.id);
      if (health?.reachable) {
        reachableNodes += 1;
      }
      if (health?.healthy) {
        healthyNodes += 1;
      }
    }

    let status: SharedPoolHealthStatus;
    if (totalNodes === 0 || (healthyNodes === 0 && reachableNodes === 0)) {
      status = 'unavailable';
    } else if (healthyNodes === 0) {
      status = 'syncing';
    } else if (healthyNodes < totalNodes) {
      status = 'degraded';
    } else {
      status = 'healthy';
    }

    return {
      status,
      healthyNodes,
      totalNodes,
      highestTip: this.highestTip,
      lastPolledAt: this.lastPolledAt,
    };
  }

  getRoutableNodes(excludeIds?: ReadonlySet<string>): SharedPoolNodeTarget[] {
    const healthyTargets = this.targets.filter((target) => this.healthById.get(target.id)?.healthy);
    if (healthyTargets.length === 0) {
      return [];
    }

    const start = this.rrCursor % healthyTargets.length;
    const rotated: SharedPoolNodeTarget[] = [];
    for (let i = 0; i < healthyTargets.length; i += 1) {
      const target = healthyTargets[(start + i) % healthyTargets.length]!;
      rotated.push({ id: target.id, url: target.url });
    }

    if (excludeIds === undefined || excludeIds.size === 0) {
      this.rrCursor = (start + 1) % healthyTargets.length;
      return rotated;
    }

    return rotated.filter((target) => !excludeIds.has(target.id));
  }

  start(): void {
    this.stopped = false;
    if (this.timer !== null) {
      return;
    }
    this.lifecycleEpoch += 1;
    void this.pollOnce().catch(() => {});
    this.timer = setInterval(() => {
      void this.pollOnce().catch(() => {});
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.lifecycleEpoch += 1;
    this.inFlightPoll = null;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export function createSharedPoolManager(options: SharedPoolManagerOptions = {}): SharedPoolManager {
  return new SharedPoolManager(options);
}
