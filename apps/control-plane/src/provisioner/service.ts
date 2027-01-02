import { randomUUID } from 'node:crypto';
import {
  SEALED_KEY_FILES,
  isNodePlan,
  stripTrailingSlashes,
  type AdminLifecycleResponse,
  type CreateNodeResponse,
  type NodeLogsResponse,
  type NodePlan,
  type NodeRecord,
  type NodeStatusResponse,
  type RotateTokenResponse,
} from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import { DuplicateUserNodeError, type NodesStore } from '../db/types.js';
import type { Cipher } from '../security/crypto.js';
import { sanitizeLogLines } from '../security/redact.js';
import { generateBearerToken, hashToken } from '../security/tokens.js';
import {
  clampLogTail,
  formatNodeContainerName,
  formatNodeVolumeName,
  type DockerClient,
  type DockerSpawnResult,
} from './docker.js';
import { pollNodeStatus } from './status.js';
import { gzipStream, rewriteTarAndGzip } from './tar.js';

const DAY_MS = 86_400_000;

export class NodeCapacityError extends Error {
  constructor(maxNodes: number) {
    super(`Node capacity limit reached (${maxNodes} active nodes)`);
    this.name = 'NodeCapacityError';
  }
}

export class NodeNotFoundError extends Error {
  constructor(nodeId: string) {
    super(`Node not found: ${nodeId}`);
    this.name = 'NodeNotFoundError';
  }
}

export class NodeNotReadyError extends Error {
  constructor(nodeId: string) {
    super(`Node is not ready: ${nodeId}`);
    this.name = 'NodeNotReadyError';
  }
}

export class NodeSuspendedError extends Error {
  constructor(nodeId: string) {
    super(`Node is suspended: ${nodeId}`);
    this.name = 'NodeSuspendedError';
  }
}

export class InvalidNodeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidNodeInputError';
  }
}

export type NodeProvisionerConfig = Pick<
  AppConfig,
  | 'dockerNetwork'
  | 'parano1dImage'
  | 'parano1dNetwork'
  | 'maxConcurrentNodes'
  | 'paidPeriodDays'
  | 'rpcGatewayPort'
  | 'publicBaseUrl'
  | 'port'
> &
  Partial<Pick<AppConfig, 'nodeMemoryLimit' | 'nodeCpuLimit'>>;

export interface NodeProvisionerServiceDeps {
  config: NodeProvisionerConfig;
  repo: NodesStore;
  docker: DockerClient;
  cipher: Cipher;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  generateId?: () => string;
  generateToken?: () => string;
}

export interface CreateNodeOptions {
  plan?: NodePlan;
  label?: string;
  ownerEmail?: string | null;
}

export interface SuspendNodeOptions {
  reason?: string;
  forceNow?: boolean;
}

export interface BackupStreamResult extends DockerSpawnResult {
  node: NodeRecord;
}

/**
 * Coordinates dedicated node provisioning, AES-256-GCM key sealing/unsealing on
 * suspend/reactivate, status polling, live and suspended backup streaming, and deletion.
 *
 * `ENCRYPTION_MASTER_KEY` (encapsulated in `cipher`) never leaves the control plane process.
 */
export class NodeProvisionerService {
  private readonly config: NodeProvisionerConfig;
  private readonly repo: NodesStore;
  private readonly docker: DockerClient;
  private readonly cipher: Cipher;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly generateId: () => string;
  private readonly generateToken: () => string;

  constructor(deps: NodeProvisionerServiceDeps) {
    this.config = deps.config;
    this.repo = deps.repo;
    this.docker = deps.docker;
    this.cipher = deps.cipher;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? (() => new Date());
    this.generateId = deps.generateId ?? randomUUID;
    this.generateToken = deps.generateToken ?? generateBearerToken;
  }

  private getNodeImage(): string {
    return this.config.parano1dImage;
  }

  private buildPublicRpcUrl(nodeId: string): string {
    if (this.config.publicBaseUrl) {
      return `${stripTrailingSlashes(this.config.publicBaseUrl)}/rpc/${nodeId}`;
    }
    return `http://127.0.0.1:${this.config.port}/rpc/${nodeId}`;
  }

  async createNode(userId: string, opts: CreateNodeOptions = {}): Promise<CreateNodeResponse> {
    if (typeof userId !== 'string' || userId.trim().length === 0) {
      throw new InvalidNodeInputError('userId is required');
    }

    const plan: NodePlan = opts.plan ?? 'dedicated';
    if (!isNodePlan(plan)) {
      throw new InvalidNodeInputError(`Invalid node plan: ${String(plan)}`);
    }

    const existing = await this.repo.findLiveByUserId(userId);
    if (existing) {
      throw new DuplicateUserNodeError(userId);
    }

    if ((await this.repo.countActive()) >= this.config.maxConcurrentNodes) {
      throw new NodeCapacityError(this.config.maxConcurrentNodes);
    }

    const nodeId = this.generateId();
    const token = this.generateToken();
    const tokenHash = hashToken(token);
    const volumeName = formatNodeVolumeName(nodeId);
    const containerName = formatNodeContainerName(nodeId);
    const nowDate = this.now();
    const createdAt = nowDate.toISOString();
    const paidUntil = new Date(nowDate.getTime() + this.config.paidPeriodDays * DAY_MS).toISOString();
    const image = this.getNodeImage();

    await this.repo.create({
      id: nodeId,
      userId,
      volumeName,
      rpcPort: this.config.rpcGatewayPort,
      tokenHash,
      status: 'provisioning',
      plan,
      paidUntil,
      suspendedAt: null,
      meta: {
        internalHost: null,
        containerName,
        ownerEmail: opts.ownerEmail ?? null,
        label: opts.label ?? null,
        network: this.config.parano1dNetwork,
      },
      createdAt,
      updatedAt: createdAt,
    });

    let volumeCreated = false;
    let containerRef: string | null = null;

    try {
      await this.docker.ensureNetwork(this.config.dockerNetwork);

      await this.docker.createVolume(volumeName);
      volumeCreated = true;

      containerRef = await this.docker.runNodeContainer({
        nodeId,
        volumeName,
        networkName: this.config.dockerNetwork,
        image,
        parano1dNetwork: this.config.parano1dNetwork,
        memoryLimit: this.config.nodeMemoryLimit,
        cpuLimit: this.config.nodeCpuLimit,
      });

      const inspect = await this.docker.inspectContainer(containerRef, this.config.dockerNetwork);
      if (!inspect.running) {
        throw new Error(`Container ${containerName} is not running (state: ${inspect.status})`);
      }
      if (!inspect.internalIp) {
        throw new Error(`Container ${containerName} did not receive an internal IP address`);
      }

      await this.repo.updateContainerInfo(nodeId, {
        containerId: containerRef,
        internalHost: inspect.internalIp,
        rpcPort: this.config.rpcGatewayPort,
        status: 'active',
        suspendedAt: null,
        meta: {
          internalHost: inspect.internalIp,
          containerName,
          ownerEmail: opts.ownerEmail ?? null,
          label: opts.label ?? null,
          network: this.config.parano1dNetwork,
        },
      });

      await this.repo.recordBillingEvent({
        userId,
        eventType: 'node_deployed',
        amountDisplay: 'Included (beta)',
        status: 'completed',
        createdAt,
      });

      return {
        nodeId,
        rpcUrl: this.buildPublicRpcUrl(nodeId),
        token,
        status: 'active',
        plan,
        paidUntil,
        suspendedAt: null,
        createdAt,
      };
    } catch (err) {
      let rollbackClean = true;

      if (containerRef !== null) {
        try {
          await this.docker.removeContainer(containerRef);
        } catch {
          rollbackClean = false;
        }
      } else {
        try {
          await this.docker.removeContainer(containerName);
        } catch {
          rollbackClean = false;
        }
      }

      if (volumeCreated) {
        try {
          await this.docker.removeVolume(volumeName);
        } catch {
          rollbackClean = false;
        }
      }

      if (rollbackClean) {
        await this.repo.markDeleted(nodeId);
      }

      throw err;
    }
  }

  /**
   * Stops the node container, seals `wallet.key` and `p2p_identity.key` in memory using
   * AES-256-GCM, verifies round-trip decryption before securely removing plaintext files,
   * and marks the node `suspended`. Idempotent when already suspended.
   */
  async suspendNode(
    nodeId: string,
    options: SuspendNodeOptions = {},
  ): Promise<AdminLifecycleResponse> {
    const node = await this.repo.findById(nodeId);
    if (!node || node.status === 'deleted') {
      throw new NodeNotFoundError(nodeId);
    }
    if (node.status === 'suspended') {
      return {
        nodeId: node.id,
        status: 'suspended',
        paidUntil: node.paidUntil,
        suspendedAt: node.suspendedAt,
      };
    }

    const containerTarget = node.containerId ?? formatNodeContainerName(node.id);
    await this.docker.stopContainer(containerTarget);

    const image = this.getNodeImage();
    for (const keyFile of SEALED_KEY_FILES) {
      const plaintext = await this.docker.readVolumeFile(node.volumeName, image, keyFile);
      if (plaintext === null) {
        continue;
      }

      const encryptedName = `${keyFile}.enc`;
      const envelope = this.cipher.encryptBuffer(plaintext);
      await this.docker.writeVolumeFile(
        node.volumeName,
        image,
        encryptedName,
        Buffer.from(envelope, 'utf8'),
      );

      const readBack = await this.docker.readVolumeFile(node.volumeName, image, encryptedName);
      if (readBack === null) {
        throw new Error(`Failed to verify sealed key file ${encryptedName} for node ${node.id}`);
      }
      const roundTrip = this.cipher.decryptBuffer(readBack.toString('utf8'));
      if (Buffer.compare(plaintext, roundTrip) !== 0) {
        throw new Error(`Sealed key round-trip verification failed for ${keyFile}`);
      }

      await this.docker.secureRemoveVolumeFile(node.volumeName, image, keyFile);
    }

    const nowDate = this.now();
    const nowIso = nowDate.toISOString();
    const nowMs = nowDate.getTime();
    const existingPaidMs = Date.parse(node.paidUntil);
    const paidUntil =
      Number.isNaN(existingPaidMs) || existingPaidMs > nowMs ? nowIso : node.paidUntil;

    await this.repo.updateStatus(node.id, 'suspended', {
      suspendedAt: nowIso,
      paidUntil,
    });

    await this.repo.recordBillingEvent({
      userId: node.userId,
      eventType: 'node_suspended',
      amountDisplay: '$0.00',
      status: 'completed',
      createdAt: nowIso,
    });

    return {
      nodeId: node.id,
      status: 'suspended',
      paidUntil,
      suspendedAt: nowIso,
    };
  }

  /**
   * Extends `paidUntil` by `extendMs`. If the node is `suspended`, unseals `*.enc` key files
   * in memory, verifies written plaintext files before removing `.enc` envelopes, restarts
   * the container, refreshes its internal Docker bridge IP, and marks the node `active`.
   */
  async extendAndReactivateNode(
    nodeId: string,
    extendMs: number,
  ): Promise<AdminLifecycleResponse> {
    if (!Number.isFinite(extendMs) || extendMs <= 0) {
      throw new InvalidNodeInputError('extendMs must be a positive finite number');
    }

    const node = await this.repo.findById(nodeId);
    if (!node || node.status === 'deleted') {
      throw new NodeNotFoundError(nodeId);
    }

    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const currentPaidMs = Date.parse(node.paidUntil);
    const baseMs = Number.isNaN(currentPaidMs) ? nowMs : Math.max(nowMs, currentPaidMs);
    const newPaidUntil = new Date(baseMs + extendMs).toISOString();

    if (node.status === 'suspended') {
      const image = this.getNodeImage();
      for (const keyFile of SEALED_KEY_FILES) {
        const encryptedName = `${keyFile}.enc`;
        const encryptedBuf = await this.docker.readVolumeFile(node.volumeName, image, encryptedName);
        if (encryptedBuf === null) {
          continue;
        }

        const plaintext = this.cipher.decryptBuffer(encryptedBuf.toString('utf8'));
        await this.docker.writeVolumeFile(node.volumeName, image, keyFile, plaintext);

        const readBack = await this.docker.readVolumeFile(node.volumeName, image, keyFile);
        if (readBack === null || Buffer.compare(plaintext, readBack) !== 0) {
          throw new Error(`Unsealed key verification failed for ${keyFile} on node ${node.id}`);
        }

        await this.docker.secureRemoveVolumeFile(node.volumeName, image, encryptedName);
      }

      const containerTarget = node.containerId ?? formatNodeContainerName(node.id);
      await this.docker.startContainer(containerTarget);
      const inspect = await this.docker.inspectContainer(containerTarget, this.config.dockerNetwork);
      if (!inspect.running) {
        throw new Error(`Container ${containerTarget} is not running (state: ${inspect.status})`);
      }
      if (!inspect.internalIp) {
        throw new Error(`Container ${containerTarget} did not receive an internal IP address`);
      }

      const existingMeta = this.repo.decryptMeta(node) ?? {};
      await this.repo.updateContainerInfo(node.id, {
        containerId: node.containerId ?? containerTarget,
        internalHost: inspect.internalIp,
        rpcPort: node.rpcPort,
        status: 'active',
        suspendedAt: null,
        paidUntil: newPaidUntil,
        meta: {
          ...existingMeta,
          internalHost: inspect.internalIp,
        },
      });

      await this.repo.recordBillingEvent({
        userId: node.userId,
        eventType: 'node_reactivated',
        amountDisplay: 'Manual extension',
        status: 'completed',
        createdAt: nowIso,
      });

      return {
        nodeId: node.id,
        status: 'active',
        paidUntil: newPaidUntil,
        suspendedAt: null,
      };
    }

    await this.repo.updateStatus(node.id, node.status, { paidUntil: newPaidUntil });
    await this.repo.recordBillingEvent({
      userId: node.userId,
      eventType: 'manual_extension',
      amountDisplay: 'Manual extension',
      status: 'completed',
      createdAt: nowIso,
    });

    return {
      nodeId: node.id,
      status: node.status,
      paidUntil: newPaidUntil,
      suspendedAt: node.suspendedAt,
    };
  }

  async getStatus(nodeId: string): Promise<NodeStatusResponse> {
    const node = await this.repo.findById(nodeId);
    if (!node || node.status === 'deleted') {
      throw new NodeNotFoundError(nodeId);
    }
    const status = await pollNodeStatus(node, this.docker, this.fetchImpl);
    return {
      ...status,
      metrics: await this.repo.getRpcMetrics(nodeId),
    };
  }

  /**
   * Generates a fresh 32-byte Bearer token, atomically replaces the stored SHA-256 hash
   * for a non-suspended live node, and returns the new plaintext token once.
   */
  async rotateToken(nodeId: string): Promise<RotateTokenResponse> {
    const node = await this.repo.findById(nodeId);
    if (!node || node.status === 'deleted') {
      throw new NodeNotFoundError(nodeId);
    }
    if (node.status === 'suspended') {
      throw new NodeSuspendedError(nodeId);
    }
    const token = this.generateToken();
    const tokenHash = hashToken(token);
    const updated = await this.repo.updateTokenHash(nodeId, tokenHash);
    if (!updated) {
      throw new NodeNotFoundError(nodeId);
    }
    return { token };
  }

  /**
   * Reads, strips ANSI codes, and redacts secrets from the node container's recent logs.
   */
  async getLogs(
    nodeId: string,
    tail: number,
    knownSecrets?: readonly string[],
  ): Promise<NodeLogsResponse> {
    const node = await this.repo.findById(nodeId);
    if (!node || node.status === 'deleted') {
      throw new NodeNotFoundError(nodeId);
    }
    if (node.status === 'suspended') {
      throw new NodeSuspendedError(nodeId);
    }
    if (!node.containerId) {
      throw new NodeNotReadyError(nodeId);
    }
    const clampedTail = clampLogTail(tail);
    const fetchTail = clampedTail < 200 ? clampedTail + 1 : clampedTail;
    const raw = await this.docker.getContainerLogs(node.containerId, fetchTail);
    const sanitized = sanitizeLogLines(raw, knownSecrets);
    const truncated =
      clampedTail < 200 ? sanitized.length > clampedTail : sanitized.length >= clampedTail;
    const lines =
      sanitized.length > clampedTail ? sanitized.slice(sanitized.length - clampedTail) : sanitized;
    return {
      lines,
      tail: clampedTail,
      truncated,
    };
  }

  async hasBackupState(nodeId: string): Promise<boolean> {
    const node = await this.repo.findById(nodeId);
    if (!node || node.status === 'deleted') {
      throw new NodeNotFoundError(nodeId);
    }
    if (node.status === 'suspended') {
      return this.docker.volumeHasBackupState(node.volumeName, this.getNodeImage());
    }
    if (node.status !== 'active' || !node.containerId) {
      throw new NodeNotReadyError(nodeId);
    }
    return this.docker.hasBackupState(node.containerId);
  }

  /**
   * Streams a `.tar.gz` backup for both `active` and `suspended` nodes.
   * For suspended nodes with `includeWallet === true`, sealed `wallet.key.enc` and
   * `p2p_identity.key.enc` entries are decrypted in memory into the outgoing gzip stream
   * without writing plaintext keys to disk on the host or inside the volume.
   */
  async openBackupStream(nodeId: string, includeWallet = false): Promise<BackupStreamResult> {
    const node = await this.repo.findById(nodeId);
    if (!node || node.status === 'deleted') {
      throw new NodeNotFoundError(nodeId);
    }

    if (node.status === 'active') {
      if (!node.containerId) {
        throw new NodeNotReadyError(nodeId);
      }
      if (!includeWallet) {
        const spawnResult = this.docker.streamBackupTar(node.containerId, false);
        return {
          ...spawnResult,
          node,
        };
      }

      // Stream uncompressed tar out of the container and compress on the host (level 1)
      // so gzip does not compete with `parano1d` inside the container's 1-CPU quota.
      const source = this.docker.streamBackupTar(node.containerId, true, true);
      const compressed = gzipStream(source.stream, { level: 1 });
      const kill = () => {
        compressed.abort();
        source.kill();
      };
      const done = compressed.done
        .catch((err) => {
          kill();
          throw err;
        })
        .then(() => source.done);

      return {
        stream: compressed.stream,
        done,
        kill,
        node,
      };
    }

    if (node.status === 'suspended') {
      const image = this.getNodeImage();
      if (!includeWallet) {
        const spawnResult = this.docker.streamVolumeBackupTar(node.volumeName, image, false, false);
        return {
          ...spawnResult,
          node,
        };
      }

      const source = this.docker.streamVolumeBackupTar(node.volumeName, image, true, true);
      const sealedMap = new Map<string, string>(
        SEALED_KEY_FILES.map((name) => [`${name}.enc`, name]),
      );

      const rewritten = rewriteTarAndGzip(source.stream, {
        matchEncryptedName: (normalizedName) => sealedMap.has(normalizedName),
        replaceEncrypted: (normalizedName, content) => {
          const targetName = sealedMap.get(normalizedName);
          if (!targetName) {
            return null;
          }
          const decrypted = this.cipher.decryptBuffer(content.toString('utf8'));
          return {
            name: targetName,
            content: decrypted,
            mode: 0o600,
          };
        },
      });

      const kill = () => {
        rewritten.abort();
        source.kill();
      };
      const done = rewritten.done
        .catch((err) => {
          kill();
          throw err;
        })
        .then(() => source.done);

      return {
        stream: rewritten.stream,
        done,
        kill,
        node,
      };
    }

    throw new NodeNotReadyError(nodeId);
  }

  async deleteNode(nodeId: string): Promise<boolean> {
    const node = await this.repo.findById(nodeId);
    if (!node || node.status === 'deleted') {
      return false;
    }

    const containerTarget = node.containerId ?? formatNodeContainerName(node.id);
    let containerErr: unknown = null;
    try {
      await this.docker.removeContainer(containerTarget);
    } catch (err) {
      containerErr = err;
    }

    let volumeErr: unknown = null;
    try {
      await this.docker.removeVolume(node.volumeName);
    } catch (err) {
      volumeErr = err;
    }

    if (containerErr !== null || volumeErr !== null) {
      throw containerErr ?? volumeErr;
    }

    return this.repo.markDeleted(node.id);
  }
}

export function createNodeProvisionerService(
  deps: NodeProvisionerServiceDeps,
): NodeProvisionerService {
  return new NodeProvisionerService(deps);
}
