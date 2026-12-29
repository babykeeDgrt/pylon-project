/**
 * Shared constants and RPC denylist for Pylon (Parano1d NaaS).
 */

export const MAX_RPC_BODY_BYTES = 2_237_632;
export const MAX_RPC_BATCH_SIZE = 20;

export const NOID_DECIMALS = 6;
export const MICRONOID_PER_NOID = 1_000_000n;

export const MAX_CONCURRENT_NODES = 5;

/** In-container socat forwarder port exposed on the internal Docker network. */
export const RPC_GATEWAY_PORT = 9602;

/** Loopback-only RPC port bound by parano1d inside the container (127.0.0.1:9601). */
export const PARANO1D_LOOPBACK_RPC_PORT = 9601;

export const DEFAULT_DOCKER_NETWORK = "noid-cloud-net";

/** Control-plane console origins allowed on `/api/*` routes. */
export const DEFAULT_ALLOWED_ORIGINS = [
  "http://127.0.0.1:5173",
  "http://127.0.0.1:8787",
  "http://127.0.0.1:4173",
] as const;

export const MAX_RPC_ALLOWED_ORIGINS = 10;
export const RPC_ORIGIN_DENIED_MESSAGE = "Origin not allowed for this API key";

export const RPC_UPSTREAM_TIMEOUT_MS = 30_000;

export const RPC_RATE_LIMIT_PER_MIN = 120;
export const API_NODES_RATE_LIMIT_PER_MIN = 30;
export const API_CREATE_NODE_RATE_LIMIT_PER_HOUR = 5;

export const NODE_CUSTODY_NOTICE =
  "Pylon Dedicated Parano1d Node — keys are sealed with AES-256-GCM when suspended.";

export const DEFAULT_SUSPENDED_GRACE_DAYS = 7;
export const DEFAULT_PAID_PERIOD_DAYS = 30;

export const AUTH_MODES = ["supabase", "local-test"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export const DEFAULT_PLAN_SPEC = {
  name: "Dedicated Node",
  cpu: "1 vCPU",
  ram: "2 GiB RAM",
  memoryLimit: "2g",
  cpuLimit: "1",
} as const;

export const SEALED_KEY_FILES = ["wallet.key", "p2p_identity.key"] as const;

export const BLOCKED_PROCESS_RPC_METHODS = ["stop", "paranoid_stop"] as const;

export const BLOCKED_MINING_RPC_METHODS = [
  "getBlockTemplate",
  "submitBlock",
  "paranoid_getBlockTemplate",
  "paranoid_submitBlock",
] as const;

export type BlockedProcessRpcMethod =
  (typeof BLOCKED_PROCESS_RPC_METHODS)[number];
export type BlockedMiningRpcMethod =
  (typeof BLOCKED_MINING_RPC_METHODS)[number];
export type BlockedRpcMethod = BlockedProcessRpcMethod | BlockedMiningRpcMethod;

export const BLOCKED_RPC_METHODS_LIST: readonly BlockedRpcMethod[] = [
  ...BLOCKED_PROCESS_RPC_METHODS,
  ...BLOCKED_MINING_RPC_METHODS,
] as const;

export const BLOCKED_RPC_METHODS: ReadonlySet<BlockedRpcMethod> =
  new Set<BlockedRpcMethod>(BLOCKED_RPC_METHODS_LIST);

export const BLOCKED_RPC_METHODS_NORMALIZED: ReadonlySet<string> =
  new Set<string>(
    BLOCKED_RPC_METHODS_LIST.map((method) => method.trim().toLowerCase()),
  );

export const SHARED_API_KEY_PREFIX = "pyl_sk_";
export const SHARED_API_KEY_PREFIX_VISIBLE_LEN = 12;
export const DEFAULT_SHARED_KEY_RATE_LIMIT_RPM = 120;
export const DEFAULT_SHARED_POOL_SIZE = 1;
export const DEFAULT_SHARED_POOL_POLL_INTERVAL_MS = 12_000;
export const SHARED_POOL_MAX_TIP_LAG_BLOCKS = 2;
export const SHARED_POOL_MIN_PEERS = 1;
export const SHARED_RPC_BLOCKED_MESSAGE = "RPC method is blocked on shared pool";

export const SHARED_READ_CHAIN_RPC_METHODS = [
  "paranoid_blockCount",
  "paranoid_getChainInfo",
  "paranoid_getBlockHash",
  "paranoid_getBlockHeader",
  "paranoid_getBlockHeaderByHash",
  "paranoid_getHeaderByHeight",
  "paranoid_getHeaderByHash",
  "paranoid_getHistoryStepTerminal",
  "paranoid_getSlotsByOwner",
  "paranoid_getActiveSlotCount",
  "paranoid_getStateInfo",
  "paranoid_getStateMap",
  "paranoid_getTx",
  "paranoid_getBlock",
  "paranoid_getBlockDetails",
  "paranoid_getRecentTransactions",
  "paranoid_getMiningInfo",
  "paranoid_getPeerCount",
  "paranoid_getNodeStatus",
  "paranoid_estimateFee",
  "paranoid_estimateFeeDetailed",
  "paranoid_validateAddress",
  "paranoid_getSlotHints",
  "paranoid_getSlotHintsSalted",
  "paranoid_getEpochAnchor",
  "paranoid_getMempoolInfo",
  "paranoid_getMempoolSize",
  "paranoid_getMempoolStats",
  "paranoid_getMempoolEntry",
  "paranoid_verifyReceipt",
] as const;

export const SHARED_READ_NATIVE_RPC_METHODS = [
  "paranoid_getNativeProtocol",
  "paranoid_getNativeCatalog",
  "paranoid_getNativeMarket",
  "paranoid_getNativeHoldings",
] as const;

export const SHARED_CONTRACT_RPC_METHODS = [
  "paranoid_getContractProtocol",
  "paranoid_previewObjectCall",
  "paranoid_createObject",
  "paranoid_getObjectStatus",
  "paranoid_getObjectInstances",
  "paranoid_verifyObjectReceipt",
] as const;

export const SHARED_TX_INTENT_RPC_METHODS = [
  "paranoid_prepareNativeIntent",
  "paranoid_submitTxIntent",
] as const;

export type SharedReadChainRpcMethod =
  (typeof SHARED_READ_CHAIN_RPC_METHODS)[number];
export type SharedReadNativeRpcMethod =
  (typeof SHARED_READ_NATIVE_RPC_METHODS)[number];
export type SharedContractRpcMethod =
  (typeof SHARED_CONTRACT_RPC_METHODS)[number];
export type SharedTxIntentRpcMethod =
  (typeof SHARED_TX_INTENT_RPC_METHODS)[number];
export type SharedRpcAllowedMethod =
  | SharedReadChainRpcMethod
  | SharedReadNativeRpcMethod
  | SharedContractRpcMethod
  | SharedTxIntentRpcMethod;

export const SHARED_RPC_ALLOWLIST_LIST: readonly SharedRpcAllowedMethod[] = [
  ...SHARED_READ_CHAIN_RPC_METHODS,
  ...SHARED_READ_NATIVE_RPC_METHODS,
  ...SHARED_CONTRACT_RPC_METHODS,
  ...SHARED_TX_INTENT_RPC_METHODS,
] as const;

export const SHARED_RPC_ALLOWLIST: ReadonlySet<SharedRpcAllowedMethod> =
  new Set<SharedRpcAllowedMethod>(SHARED_RPC_ALLOWLIST_LIST);

export const MAX_U64 = 18_446_744_073_709_551_615n;

/** Standard JSON-RPC 2.0 protocol error codes. */
export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export type JsonRpcStandardErrorCode =
  (typeof JSON_RPC_ERROR_CODES)[keyof typeof JSON_RPC_ERROR_CODES];

/**
 * Pylon gateway-only JSON-RPC error codes (-32091..-32099), disjoint from upstream
 * parano1d/noid_rpc server codes (-32000..-32003, -32011, -32041).
 */
export const PYLON_RPC_ERROR_CODES = {
  UNAUTHORIZED: -32091,
  PAYMENT_REQUIRED: -32092,
  FORBIDDEN_METHOD: -32093,
  ORIGIN_DENIED: -32094,
  PAYLOAD_TOO_LARGE: -32095,
  RATE_LIMITED: -32096,
  NODE_UNAVAILABLE: -32097,
  UPSTREAM_ERROR: -32098,
  UPSTREAM_TIMEOUT: -32099,
} as const;

export type PylonRpcErrorCode =
  (typeof PYLON_RPC_ERROR_CODES)[keyof typeof PYLON_RPC_ERROR_CODES];
