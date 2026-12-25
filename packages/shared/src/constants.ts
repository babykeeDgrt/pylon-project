/**
 * Shared constants and RPC denylist for 01 (Parano1d NaaS).
 */

export const MAX_RPC_BODY_BYTES = 2_237_632;
export const MAX_RPC_BATCH_SIZE = 20;

export const NOID_DECIMALS = 6;
export const MICRONOID_PER_NOID = 1_000_000n;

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
  '01 Dedicated Parano1d Node — keys are sealed with AES-256-GCM when suspended.';

export const DEFAULT_SUSPENDED_GRACE_DAYS = 7;
export const DEFAULT_PAID_PERIOD_DAYS = 30;

export const AUTH_MODES = ['supabase', 'local-test'] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export const DEFAULT_PLAN_SPEC = {
  name: 'Dedicated Node',
  cpu: '1 vCPU',
  ram: '2 GiB RAM',
  memoryLimit: '2g',
  cpuLimit: '1',
} as const;

export const SEALED_KEY_FILES = ['wallet.key', 'p2p_identity.key'] as const;

export const BLOCKED_PROCESS_RPC_METHODS = ['stop', 'paranoid_stop'] as const;

export const BLOCKED_MINING_RPC_METHODS = [
  'getBlockTemplate',
  'submitBlock',
  'paranoid_getBlockTemplate',
  'paranoid_submitBlock',
] as const;

export type BlockedProcessRpcMethod = (typeof BLOCKED_PROCESS_RPC_METHODS)[number];
export type BlockedMiningRpcMethod = (typeof BLOCKED_MINING_RPC_METHODS)[number];
export type BlockedRpcMethod = BlockedProcessRpcMethod | BlockedMiningRpcMethod;

export const BLOCKED_RPC_METHODS_LIST: readonly BlockedRpcMethod[] = [
  ...BLOCKED_PROCESS_RPC_METHODS,
  ...BLOCKED_MINING_RPC_METHODS,
] as const;

export const BLOCKED_RPC_METHODS: ReadonlySet<BlockedRpcMethod> = new Set<BlockedRpcMethod>(
  BLOCKED_RPC_METHODS_LIST,
);

export const MAX_U64 = 18_446_744_073_709_551_615n;

/** Standard JSON-RPC 2.0 error codes used by the gateway. */
export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNAUTHORIZED: -32001,
  PAYMENT_REQUIRED: -32002,
  FORBIDDEN_METHOD: -32003,
  NODE_NOT_FOUND: -32004,
  PAYLOAD_TOO_LARGE: -32013,
  RATE_LIMITED: -32029,
  UPSTREAM_ERROR: -32052,
  UPSTREAM_TIMEOUT: -32054,
} as const;
