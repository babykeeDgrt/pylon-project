import type {
  BillingEvent,
  NodeEncryptedMeta,
  NodeMetrics,
  NodePlan,
  NodeRecord,
  NodeStatus,
  RevokeSharedApiKeyResponse,
  SharedApiKeyRecord,
  SharedApiKeySummary,
} from '@noid-cloud/shared';

export class DuplicateUserNodeError extends Error {
  readonly userId: string;

  constructor(userId: string) {
    super(`User ${userId} already has a live node`);
    this.name = 'DuplicateUserNodeError';
    this.userId = userId;
  }
}

export interface CreateNodeRecordInput {
  id: string;
  userId: string;
  containerId?: string | null;
  volumeName: string;
  internalHost?: string | null;
  rpcPort?: number;
  tokenHash: string;
  status?: NodeStatus;
  plan?: NodePlan;
  allowedOrigins?: string[];
  paidUntil: string;
  suspendedAt?: string | null;
  meta?: NodeEncryptedMeta | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateContainerInfoInput {
  containerId: string | null;
  internalHost: string | null;
  rpcPort?: number;
  status?: NodeStatus;
  suspendedAt?: string | null;
  paidUntil?: string;
  meta?: NodeEncryptedMeta | null;
}

export interface CreateBillingEventInput {
  id?: string;
  userId: string;
  eventType: string;
  amountDisplay: string;
  status: string;
  createdAt?: string;
}

export interface NodesStore {
  create(input: CreateNodeRecordInput): Promise<NodeRecord>;
  findById(id: string): Promise<NodeRecord | null>;
  findLiveByUserId(userId: string): Promise<NodeRecord | null>;
  listActive(): Promise<NodeRecord[]>;
  countActive(): Promise<number>;
  countLive(): Promise<number>;
  updateStatus(
    id: string,
    status: NodeStatus,
    extra?: { suspendedAt?: string | null; paidUntil?: string },
  ): Promise<boolean>;
  updateContainerInfo(id: string, info: UpdateContainerInfoInput): Promise<boolean>;
  listDueForSuspension(nowIso?: string): Promise<NodeRecord[]>;
  listDueForDeletion(graceCutoffIso: string): Promise<NodeRecord[]>;
  markDeleted(id: string): Promise<boolean>;
  updateTokenHash(id: string, tokenHash: string): Promise<boolean>;
  updateAllowedOrigins(nodeId: string, allowedOrigins: string[]): Promise<NodeRecord | null>;
  recordRpcMetric(nodeId: string, isError: boolean, timestampIso?: string): Promise<void>;
  getRpcMetrics(nodeId: string): Promise<NodeMetrics>;
  recordBillingEvent(input: CreateBillingEventInput): Promise<BillingEvent>;
  listBillingEvents(userId: string, limit?: number): Promise<BillingEvent[]>;
  decryptMeta(record: NodeRecord): NodeEncryptedMeta | null;
  ping(): Promise<boolean>;
  close(): void;
}

export interface CreateSharedApiKeyInput {
  id?: string;
  userId: string;
  label: string;
  keyPrefix: string;
  keyHash: string;
  rateLimitRpm?: number;
  allowedOrigins?: string[];
  createdAt?: string;
}

export interface SharedApiKeysStore {
  create(input: CreateSharedApiKeyInput): Promise<SharedApiKeySummary>;
  findActiveByHash(keyHash: string): Promise<SharedApiKeyRecord | null>;
  listByUserId(userId: string): Promise<SharedApiKeySummary[]>;
  updateAllowedOriginsByIdForUser(
    id: string,
    userId: string,
    allowedOrigins: string[],
  ): Promise<SharedApiKeySummary | null>;
  revokeByIdForUser(
    id: string,
    userId: string,
    revokedAtIso?: string,
  ): Promise<RevokeSharedApiKeyResponse | null>;
  touchLastUsed(id: string, timestampIso?: string): Promise<void>;
  close(): void;
}
