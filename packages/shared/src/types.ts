/**
 * Canonical contract types shared across control-plane, web UI, and tests.
 */

export const NODE_STATUSES = ['provisioning', 'running', 'error', 'destroyed'] as const;

export type NodeStatus = (typeof NODE_STATUSES)[number];

/** Canonical camelCase representation of a row in the SQLite `nodes` table. */
export interface NodeRecord {
  id: string;
  containerId: string | null;
  volumeName: string;
  internalHost: string | null;
  rpcPort: number;
  tokenHash: string;
  status: NodeStatus;
  createdAt: string;
  expiresAt: string;
}

export interface CreateNodeRequest {
  /** Requested node lifetime in whole hours (`1..72`). Defaults to `DEFAULT_NODE_TTL_HOURS`. */
  ttlHours?: number;
}

export interface CreateNodeResponse {
  nodeId: string;
  rpcUrl: string;
  token: string;
  expiresAt: string;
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
  blockHeight: number | null;
  peers: number | null;
  synced: boolean;
  expiresAt: string;
  wallet?: NodeWalletInfo;
  metrics?: NodeMetrics;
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
export type HardwareCheckStatus = 'pass' | 'fail' | 'skipped' | 'unknown';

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
