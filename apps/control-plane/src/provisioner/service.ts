import { randomUUID } from 'node:crypto';
import {
  validateTtlHours,
  type CreateNodeResponse,
  type NodeLogsResponse,
  type NodeRecord,
  type NodeStatusResponse,
  type RotateTokenResponse,
} from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import type { NodesRepository } from '../db/nodes-repository.js';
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
  | 'parano1dMockImage'
  | 'parano1dMock'
  | 'parano1dNetwork'
  | 'maxConcurrentNodes'
  | 'defaultNodeTtlHours'
  | 'rpcGatewayPort'
  | 'publicBaseUrl'
  | 'port'
> &
  Partial<Pick<AppConfig, 'nodeMemoryLimit' | 'nodeCpuLimit'>>;

export interface NodeProvisionerServiceDeps {
  config: NodeProvisionerConfig;
  repo: NodesRepository;
  docker: DockerClient;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  generateId?: () => string;
  generateToken?: () => string;
}

export interface BackupStreamResult extends DockerSpawnResult {
  node: NodeRecord;
}

/**
 * Coordinates node provisioning lifecycle (DB record, Docker network/volume/container,
 * inspect & rollback on failure), status polling, backup streaming, and teardown.
 */
export class NodeProvisionerService {
  private readonly config: NodeProvisionerConfig;
  private readonly repo: NodesRepository;
  private readonly docker: DockerClient;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly generateId: () => string;
  private readonly generateToken: () => string;

  constructor(deps: NodeProvisionerServiceDeps) {
    this.config = deps.config;
    this.repo = deps.repo;
    this.docker = deps.docker;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? (() => new Date());
    this.generateId = deps.generateId ?? randomUUID;
    this.generateToken = deps.generateToken ?? generateBearerToken;
  }

  private buildPublicRpcUrl(nodeId: string): string {
    if (this.config.publicBaseUrl) {
      return `${this.config.publicBaseUrl.replace(/\/+$/, '')}/rpc/${nodeId}`;
    }
    return `http://127.0.0.1:${this.config.port}/rpc/${nodeId}`;
  }

  async createNode(ttlHours?: number): Promise<CreateNodeResponse> {
    const ttlValidation = validateTtlHours(
      ttlHours === undefined ? this.config.defaultNodeTtlHours : ttlHours,
    );
    if (!ttlValidation.ok) {
      throw new InvalidNodeInputError(ttlValidation.error);
    }

    if (this.repo.countActive() >= this.config.maxConcurrentNodes) {
      throw new NodeCapacityError(this.config.maxConcurrentNodes);
    }

    const nodeId = this.generateId();
    const token = this.generateToken();
    const tokenHash = hashToken(token);
    const volumeName = formatNodeVolumeName(nodeId);
    const containerName = formatNodeContainerName(nodeId);
    const nowDate = this.now();
    const createdAt = nowDate.toISOString();
    const expiresAt = new Date(nowDate.getTime() + ttlValidation.ttlHours * 3_600_000).toISOString();
    const image = this.config.parano1dMock
      ? this.config.parano1dMockImage
      : this.config.parano1dImage;

    this.repo.create({
      id: nodeId,
      volumeName,
      rpcPort: this.config.rpcGatewayPort,
      tokenHash,
      status: 'provisioning',
      createdAt,
      expiresAt,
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
        mock: this.config.parano1dMock,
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

      this.repo.updateContainerInfo(nodeId, {
        containerId: containerRef,
        internalHost: inspect.internalIp,
        rpcPort: this.config.rpcGatewayPort,
        status: 'running',
      });

      return {
        nodeId,
        rpcUrl: this.buildPublicRpcUrl(nodeId),
        token,
        expiresAt,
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
        this.repo.markDestroyed(nodeId);
      } else {
        this.repo.updateStatus(nodeId, 'error');
      }

      throw err;
    }
  }

  async getStatus(nodeId: string): Promise<NodeStatusResponse> {
    const node = this.repo.findById(nodeId);
    if (!node || node.status === 'destroyed' || Date.parse(node.expiresAt) <= this.now().getTime()) {
      throw new NodeNotFoundError(nodeId);
    }
    const status = await pollNodeStatus(node, this.docker, this.fetchImpl);
    return {
      ...status,
      metrics: this.repo.getRpcMetrics(nodeId),
    };
  }

  /**
   * Generates a fresh 32-byte Bearer token, atomically replaces the stored SHA-256 hash
   * for a live non-expired node, and returns the new plaintext token once.
   */
  rotateToken(nodeId: string): RotateTokenResponse {
    const node = this.repo.findById(nodeId);
    if (!node || node.status === 'destroyed' || Date.parse(node.expiresAt) <= this.now().getTime()) {
      throw new NodeNotFoundError(nodeId);
    }
    const token = this.generateToken();
    const tokenHash = hashToken(token);
    const updated = this.repo.updateTokenHash(nodeId, tokenHash);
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
    const node = this.repo.findById(nodeId);
    if (!node || node.status === 'destroyed' || Date.parse(node.expiresAt) <= this.now().getTime()) {
      throw new NodeNotFoundError(nodeId);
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
    const node = this.repo.findById(nodeId);
    if (!node || node.status === 'destroyed' || Date.parse(node.expiresAt) <= this.now().getTime()) {
      throw new NodeNotFoundError(nodeId);
    }
    if (node.status !== 'running' || !node.containerId) {
      throw new NodeNotReadyError(nodeId);
    }
    return this.docker.hasBackupState(node.containerId);
  }

  openBackupStream(nodeId: string, includeWallet = false): BackupStreamResult {
    const node = this.repo.findById(nodeId);
    if (!node || node.status === 'destroyed' || Date.parse(node.expiresAt) <= this.now().getTime()) {
      throw new NodeNotFoundError(nodeId);
    }
    if (node.status !== 'running' || !node.containerId) {
      throw new NodeNotReadyError(nodeId);
    }
    const spawnResult = this.docker.streamBackupTar(node.containerId, includeWallet);
    return {
      ...spawnResult,
      node,
    };
  }

  async destroyNode(nodeId: string): Promise<boolean> {
    const node = this.repo.findById(nodeId);
    if (!node || node.status === 'destroyed') {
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

    return this.repo.markDestroyed(node.id);
  }
}

export function createNodeProvisionerService(
  deps: NodeProvisionerServiceDeps,
): NodeProvisionerService {
  return new NodeProvisionerService(deps);
}
