/**
 * Shared constants and RPC allowlist for noid-cloud.
 */

export const MAX_RPC_BODY_BYTES = 2_237_632;

export const DEFAULT_NODE_TTL_HOURS = 24;
export const MIN_NODE_TTL_HOURS = 1;
export const MAX_NODE_TTL_HOURS = 72;

export const MAX_CONCURRENT_NODES = 5;

/** In-container socat forwarder port exposed on the internal Docker network. */
export const RPC_GATEWAY_PORT = 9602;

/** Loopback-only RPC port bound by parano1d inside the container (127.0.0.1:9601). */
export const PARANO1D_LOOPBACK_RPC_PORT = 9601;

export const DEFAULT_DOCKER_NETWORK = 'noid-cloud-net';

export const DEFAULT_ALLOWED_ORIGINS = [
  'http://127.0.0.1:5173',
  'http://127.0.0.1:8787',
] as const;

export const RPC_UPSTREAM_TIMEOUT_MS = 30_000;

export const RPC_RATE_LIMIT_PER_MIN = 120;
export const API_NODES_RATE_LIMIT_PER_MIN = 30;
export const API_CREATE_NODE_RATE_LIMIT_PER_HOUR = 5;

export const NODE_CUSTODY_NOTICE =
  'Ephemeral Dev/Staging Node — do not fund with mainnet or production funds.';

export const READ_ONLY_RPC_METHODS = [
  'paranoid_getContractProtocol',
  'paranoid_createObject',
  'paranoid_getObjectStatus',
  'paranoid_getObjectInstances',
  'paranoid_verifyReceipt',
  'paranoid_verifyObjectReceipt',
] as const;

export const CONTRACT_OWNER_RPC_METHODS = [
  'paranoid_walletWatchObject',
  'paranoid_walletFundObject',
  'paranoid_previewObjectCall',
  'paranoid_walletCallObject',
] as const;

export type ReadOnlyRpcMethod = (typeof READ_ONLY_RPC_METHODS)[number];
export type ContractOwnerRpcMethod = (typeof CONTRACT_OWNER_RPC_METHODS)[number];
export type AllowedRpcMethod = ReadOnlyRpcMethod | ContractOwnerRpcMethod;

export const ALLOWED_RPC_METHODS_LIST: readonly AllowedRpcMethod[] = [
  ...READ_ONLY_RPC_METHODS,
  ...CONTRACT_OWNER_RPC_METHODS,
] as const;

export const ALLOWED_RPC_METHODS: ReadonlySet<AllowedRpcMethod> = new Set<AllowedRpcMethod>(
  ALLOWED_RPC_METHODS_LIST,
);

export const READ_ONLY_RPC_METHOD_SET: ReadonlySet<ReadOnlyRpcMethod> = new Set<ReadOnlyRpcMethod>(
  READ_ONLY_RPC_METHODS,
);

export const CONTRACT_OWNER_RPC_METHOD_SET: ReadonlySet<ContractOwnerRpcMethod> =
  new Set<ContractOwnerRpcMethod>(CONTRACT_OWNER_RPC_METHODS);

export const MAX_U64 = 18_446_744_073_709_551_615n;

/** Standard JSON-RPC 2.0 error codes used by the gateway. */
export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAUTHORIZED: -32001,
  FORBIDDEN_METHOD: -32003,
  NODE_NOT_FOUND: -32004,
  PAYLOAD_TOO_LARGE: -32013,
  RATE_LIMITED: -32029,
  UPSTREAM_ERROR: -32052,
  UPSTREAM_TIMEOUT: -32054,
} as const;
