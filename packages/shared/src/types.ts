/**
 * Canonical contract types shared across control-plane, web UI, and tests.
 */

import type { AuthMode } from './constants.js';

export const NODE_STATUSES = ['provisioning', 'active', 'suspended', 'deleted'] as const;

export type NodeStatus = (typeof NODE_STATUSES)[number];

export const NODE_PLANS = ['dedicated', 'sandbox'] as const;

export type NodePlan = (typeof NODE_PLANS)[number];

/** Decrypted JSON shape stored in `nodes.encrypted_meta`. */
export interface NodeEncryptedMeta {
  internalHost?: string | null;
  containerName?: string | null;
  ownerEmail?: string | null;
  label?: string | null;
  network?: string | null;
}

/** Canonical camelCase representation of a row in the `nodes` table. */
export interface NodeRecord {
  id: string;
  userId: string;
  containerId: string | null;
  volumeName: string;
  internalHost: string | null;
  rpcPort: number;
  tokenHash: string;
  allowedOrigins: string[];
  status: NodeStatus;
  plan: NodePlan;
  paidUntil: string;
  suspendedAt: string | null;
  encryptedMeta: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Safe public view of a node that never exposes internal hosts, volume/container IDs, token hashes, or ciphertext. */
export interface PublicNodeSummary {
  nodeId: string;
  rpcUrl: string;
  allowedOrigins: string[];
  status: NodeStatus;
  plan: NodePlan;
  paidUntil: string;
  suspendedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateNodeRequest {
  plan?: NodePlan;
  label?: string;
}

export interface CreateNodeResponse {
  nodeId: string;
  rpcUrl: string;
  token: string;
  status: NodeStatus;
  plan: NodePlan;
  paidUntil: string;
  suspendedAt: string | null;
  createdAt: string;
}

export interface NodeWalletInfo {
  address: string | null;
  balanceMicronoid: string | null;
}

export interface NodeMetrics {
  totalRequests: number;
  errorCount: number;
  lastRequestAt: string | null;
}

export interface NodeStatusResponse {
  status: NodeStatus;
  plan: NodePlan;
  blockHeight: number | null;
  peers: number | null;
  synced: boolean;
  paidUntil: string;
  suspendedAt: string | null;
  wallet?: NodeWalletInfo;
  metrics?: NodeMetrics;
}

export interface BillingEvent {
  id: string;
  userId: string;
  eventType: string;
  amountDisplay: string;
  status: string;
  createdAt: string;
}

export interface AccountUser {
  id: string;
  email: string | null;
}

export interface AccountResponse {
  user: AccountUser;
  node: PublicNodeSummary | null;
  billingEvents: BillingEvent[];
}

export interface PlanSpec {
  name: string;
  cpu: string;
  ram: string;
  memoryLimit: string;
  cpuLimit: string;
}

export interface PublicConfigResponse {
  authMode: AuthMode;
  supabaseUrl: string | null;
  supabaseAnonKey: string | null;
  suspendedGraceDays: number;
  planSpec: PlanSpec;
}

export interface AdminLifecycleResponse {
  nodeId: string;
  status: NodeStatus;
  paidUntil: string;
  suspendedAt: string | null;
}

export interface LocalAuthResponse {
  accessToken: string;
  user: AccountUser;
}

export interface RotateTokenResponse {
  token: string;
}

export interface NodeLogsResponse {
  lines: string[];
  tail: number;
  truncated: boolean;
}

export type HealthCheckStatus = 'ok' | 'degraded';
export type DatabaseHealthStatus = 'ok' | 'error';
export type HardwareCheckStatus = 'pass' | 'fail' | 'unknown';

export const SHARED_POOL_HEALTH_STATUSES = [
  'healthy',
  'syncing',
  'degraded',
  'unavailable',
] as const;

export type SharedPoolHealthStatus = (typeof SHARED_POOL_HEALTH_STATUSES)[number];

export interface SharedPoolStatusResponse {
  status: SharedPoolHealthStatus;
  healthyNodes: number;
  totalNodes: number;
  highestTip: number | null;
  lastPolledAt: string | null;
}

export interface SharedApiKeySummary {
  id: string;
  label: string;
  keyPrefix: string;
  allowedOrigins: string[];
  rateLimitRpm: number;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface SharedApiKeyRecord extends SharedApiKeySummary {
  userId: string;
  keyHash: string;
}

export interface CreateSharedApiKeyRequest {
  label: string;
}

export interface CreateSharedApiKeyResponse {
  key: SharedApiKeySummary;
  secret: string;
}

export interface ListSharedApiKeysResponse {
  keys: SharedApiKeySummary[];
}

export interface RevokeSharedApiKeyResponse {
  id: string;
  revokedAt: string;
}

export interface HealthResponse {
  status: HealthCheckStatus;
  db: DatabaseHealthStatus;
  activeNodes: number;
  maxNodes: number;
  hardwareCheck: HardwareCheckStatus;
  hardwareCheckMessage?: string;
}

export type JsonRpcId = string | number | null;

export type JsonRpcParams = readonly unknown[] | Record<string, unknown>;

export interface JsonRpcRequest<TParams = unknown> {
  jsonrpc: '2.0';
  method: string;
  params?: TParams;
  id?: JsonRpcId;
}

export interface JsonRpcErrorObject<TData = unknown> {
  code: number;
  message: string;
  data?: TData;
}

export interface JsonRpcSuccessResponse<TResult = unknown> {
  jsonrpc: '2.0';
  result: TResult;
  id: JsonRpcId;
}

export interface JsonRpcErrorResponse<TData = unknown> {
  jsonrpc: '2.0';
  error: JsonRpcErrorObject<TData>;
  id: JsonRpcId;
}

export type JsonRpcResponse<TResult = unknown, TData = unknown> =
  | JsonRpcSuccessResponse<TResult>
  | JsonRpcErrorResponse<TData>;

/** Standard JSON-RPC 2.0 error payload returned by the RPC gateway. */
export type RpcErrorResponse<TData = unknown> = JsonRpcErrorResponse<TData>;

/**
 * Unsigned 64-bit integer represented safely in JSON.
 * Prefer decimal strings when values can exceed `Number.MAX_SAFE_INTEGER` (2^53 - 1).
 */
export type U64JsonString = string;
