import { describe, expect, it } from "vitest";
import {
  API_CREATE_NODE_RATE_LIMIT_PER_HOUR,
  API_NODES_RATE_LIMIT_PER_MIN,
  AUTH_MODES,
  BLOCKED_MINING_RPC_METHODS,
  BLOCKED_PROCESS_RPC_METHODS,
  BLOCKED_RPC_METHODS,
  BLOCKED_RPC_METHODS_LIST,
  BLOCKED_RPC_METHODS_NORMALIZED,
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_DOCKER_NETWORK,
  DEFAULT_PAID_PERIOD_DAYS,
  DEFAULT_PLAN_SPEC,
  DEFAULT_SHARED_KEY_RATE_LIMIT_RPM,
  DEFAULT_SHARED_POOL_POLL_INTERVAL_MS,
  DEFAULT_SHARED_POOL_SIZE,
  DEFAULT_SUSPENDED_GRACE_DAYS,
  JSON_RPC_ERROR_CODES,
  PYLON_RPC_ERROR_CODES,
  MAX_CONCURRENT_NODES,
  MAX_RPC_ALLOWED_ORIGINS,
  MAX_RPC_BATCH_SIZE,
  MAX_RPC_BODY_BYTES,
  MAX_U64,
  MICRONOID_PER_NOID,
  NODE_CUSTODY_NOTICE,
  NODE_PLANS,
  NODE_STATUSES,
  NOID_DECIMALS,
  PARANO1D_LOOPBACK_RPC_PORT,
  RPC_GATEWAY_PORT,
  RPC_ORIGIN_DENIED_MESSAGE,
  RPC_RATE_LIMIT_PER_MIN,
  RPC_UPSTREAM_TIMEOUT_MS,
  SEALED_KEY_FILES,
  SHARED_API_KEY_PREFIX,
  SHARED_API_KEY_PREFIX_VISIBLE_LEN,
  SHARED_CONTRACT_RPC_METHODS,
  SHARED_POOL_HEALTH_STATUSES,
  SHARED_POOL_MAX_TIP_LAG_BLOCKS,
  SHARED_POOL_MIN_PEERS,
  SHARED_READ_CHAIN_RPC_METHODS,
  SHARED_READ_NATIVE_RPC_METHODS,
  SHARED_RPC_ALLOWLIST,
  SHARED_RPC_ALLOWLIST_LIST,
  SHARED_RPC_BLOCKED_MESSAGE,
  SHARED_TX_INTENT_RPC_METHODS,
  createRpcErrorResponse,
  findDuplicateJsonKey,
  isAuthMode,
  isBlockedRpcMethod,
  isNodePlan,
  isNodeStatus,
  isPlainObject,
  isSharedPoolHealthStatus,
  isSharedRpcAllowedMethod,
  isValidU64String,
  matchRpcRequestOrigin,
  normalizeRpcAllowedOrigin,
  parseJsonRpcPayload,
  parseJsonRpcRequest,
  parseU64,
  stripTrailingSlashes,
  toSafeU64String,
  validateRpcAllowedOrigins,
} from "./index.js";

describe("constants", () => {
  it("exports expected numeric and string limits", () => {
    expect(MAX_RPC_BODY_BYTES).toBe(2_237_632);
    expect(MAX_RPC_BATCH_SIZE).toBe(20);
    expect(NOID_DECIMALS).toBe(6);
    expect(MICRONOID_PER_NOID).toBe(1_000_000n);
    expect(MAX_CONCURRENT_NODES).toBe(5);
    expect(RPC_GATEWAY_PORT).toBe(9602);
    expect(PARANO1D_LOOPBACK_RPC_PORT).toBe(9601);
    expect(DEFAULT_DOCKER_NETWORK).toBe("noid-cloud-net");
    expect(DEFAULT_ALLOWED_ORIGINS).toHaveLength(3);
    expect(DEFAULT_ALLOWED_ORIGINS).toEqual([
      "http://127.0.0.1:5173",
      "http://127.0.0.1:8787",
      "http://127.0.0.1:4173",
    ]);
    expect(MAX_RPC_ALLOWED_ORIGINS).toBe(10);
    expect(RPC_ORIGIN_DENIED_MESSAGE).toBe(
      "Origin not allowed for this API key",
    );
    for (let i = 0; i < DEFAULT_ALLOWED_ORIGINS.length; i += 1) {
      expect(i in DEFAULT_ALLOWED_ORIGINS).toBe(true);
      expect(typeof DEFAULT_ALLOWED_ORIGINS[i]).toBe("string");
    }
    expect(RPC_UPSTREAM_TIMEOUT_MS).toBe(30_000);
    expect(RPC_RATE_LIMIT_PER_MIN).toBe(120);
    expect(API_NODES_RATE_LIMIT_PER_MIN).toBe(30);
    expect(API_CREATE_NODE_RATE_LIMIT_PER_HOUR).toBe(5);
    expect(DEFAULT_SUSPENDED_GRACE_DAYS).toBe(7);
    expect(DEFAULT_PAID_PERIOD_DAYS).toBe(30);
    expect(AUTH_MODES).toEqual(["supabase", "local-test"]);
    expect(DEFAULT_PLAN_SPEC).toEqual({
      name: "Dedicated Node",
      cpu: "1 vCPU",
      ram: "2 GiB RAM",
      memoryLimit: "2g",
      cpuLimit: "1",
    });
    expect(SEALED_KEY_FILES).toEqual(["wallet.key", "p2p_identity.key"]);
    expect(NODE_STATUSES).toEqual([
      "provisioning",
      "active",
      "suspended",
      "deleted",
    ]);
    expect(NODE_PLANS).toEqual(["dedicated", "sandbox"]);
    expect(JSON_RPC_ERROR_CODES).toEqual({
      PARSE_ERROR: -32700,
      INVALID_REQUEST: -32600,
      METHOD_NOT_FOUND: -32601,
      INVALID_PARAMS: -32602,
      INTERNAL_ERROR: -32603,
    });
    expect(PYLON_RPC_ERROR_CODES).toEqual({
      UNAUTHORIZED: -32091,
      PAYMENT_REQUIRED: -32092,
      FORBIDDEN_METHOD: -32093,
      ORIGIN_DENIED: -32094,
      PAYLOAD_TOO_LARGE: -32095,
      RATE_LIMITED: -32096,
      NODE_UNAVAILABLE: -32097,
      UPSTREAM_ERROR: -32098,
      UPSTREAM_TIMEOUT: -32099,
    });
    expect(NODE_CUSTODY_NOTICE).toContain("Pylon");
    expect(NODE_CUSTODY_NOTICE).toContain("AES-256-GCM");
    expect(NODE_CUSTODY_NOTICE.toLowerCase()).not.toContain("ephemeral");
    expect(NODE_CUSTODY_NOTICE.toLowerCase()).not.toContain("disposable");
  });

  it("exports the exact 6 blocked RPC methods (2 process, 4 mining)", () => {
    expect(BLOCKED_PROCESS_RPC_METHODS).toEqual(["stop", "paranoid_stop"]);
    expect(BLOCKED_MINING_RPC_METHODS).toEqual([
      "getBlockTemplate",
      "submitBlock",
      "paranoid_getBlockTemplate",
      "paranoid_submitBlock",
    ]);
    expect(BLOCKED_RPC_METHODS_LIST).toHaveLength(6);
    expect(BLOCKED_RPC_METHODS.size).toBe(6);
    expect(BLOCKED_RPC_METHODS_NORMALIZED.size).toBe(6);
    for (const method of BLOCKED_RPC_METHODS_LIST) {
      expect(BLOCKED_RPC_METHODS_NORMALIZED.has(method.toLowerCase())).toBe(true);
      expect(isBlockedRpcMethod(method)).toBe(true);
    }
  });

  it("blocks case and whitespace variants of all 6 blocked RPC methods", () => {
    const blockedVariants = [
      " STOP ",
      "STOP",
      "stop\n",
      "stop\r\n",
      "\tstop\t",
      "PARANOID_STOP",
      " paranoid_stop ",
      "paranoid_stop\t",
      "Paranoid_Stop\n",
      "getblocktemplate",
      "GETBLOCKTEMPLATE",
      " getBlockTemplate\n",
      "SubmitBlock",
      "SUBMITBLOCK",
      "\tsubmitblock ",
      "paranoid_getblocktemplate",
      "PARANOID_GETBLOCKTEMPLATE",
      " paranoid_getBlockTemplate\r\n",
      "PARANOID_SUBMITBLOCK",
      "paranoid_submitblock",
      "\tparanoid_submitBlock\n",
    ];
    for (const method of blockedVariants) {
      expect(isBlockedRpcMethod(method)).toBe(true);
    }
  });

  it("keeps shared RPC allowlist exact-match (rejects casing and whitespace variants)", () => {
    expect(isSharedRpcAllowedMethod("paranoid_blockCount")).toBe(true);
    expect(isSharedRpcAllowedMethod("PARANOID_BLOCKCOUNT")).toBe(false);
    expect(isSharedRpcAllowedMethod(" paranoid_blockCount")).toBe(false);
    expect(isSharedRpcAllowedMethod("paranoid_blockCount\n")).toBe(false);
    expect(isSharedRpcAllowedMethod("paranoid_blockcount")).toBe(false);
  });

  it("does not block standard, wallet, contract, or non-string method values", () => {
    const nonBlocked = [
      "paranoid_getContractProtocol",
      "paranoid_getChainInfo",
      "paranoid_walletGetBalance",
      "paranoid_walletStatus",
      "paranoid_walletActiveAddress",
      "paranoid_prepareNativeIntent",
      "paranoid_submitTxIntent",
      "paranoid_walletSend",
      "paranoid_walletCallObject",
      "eth_sendTransaction",
      "",
      null,
      undefined,
      123,
    ];
    for (const method of nonBlocked) {
      expect(isBlockedRpcMethod(method)).toBe(false);
    }
  });

  it("exports shared RPC pool constants and health statuses", () => {
    expect(SHARED_API_KEY_PREFIX).toBe("pyl_sk_");
    expect(SHARED_API_KEY_PREFIX_VISIBLE_LEN).toBe(12);
    expect(DEFAULT_SHARED_KEY_RATE_LIMIT_RPM).toBe(120);
    expect(DEFAULT_SHARED_POOL_SIZE).toBe(1);
    expect(DEFAULT_SHARED_POOL_POLL_INTERVAL_MS).toBe(12_000);
    expect(SHARED_POOL_MAX_TIP_LAG_BLOCKS).toBe(2);
    expect(SHARED_POOL_MIN_PEERS).toBe(1);
    expect(SHARED_RPC_BLOCKED_MESSAGE).toBe(
      "RPC method is blocked on shared pool",
    );
    expect(SHARED_POOL_HEALTH_STATUSES).toEqual([
      "healthy",
      "syncing",
      "degraded",
      "unavailable",
    ]);
  });

  it("exports the exact 42-method canonical shared RPC allowlist with no duplicates", () => {
    expect(SHARED_READ_CHAIN_RPC_METHODS).toHaveLength(30);
    expect(SHARED_READ_NATIVE_RPC_METHODS).toHaveLength(4);
    expect(SHARED_CONTRACT_RPC_METHODS).toHaveLength(6);
    expect(SHARED_TX_INTENT_RPC_METHODS).toHaveLength(2);
    expect(SHARED_RPC_ALLOWLIST_LIST).toHaveLength(42);
    expect(SHARED_RPC_ALLOWLIST.size).toBe(42);

    for (const method of SHARED_RPC_ALLOWLIST_LIST) {
      expect(method.startsWith("paranoid_")).toBe(true);
      expect(isSharedRpcAllowedMethod(method)).toBe(true);
      expect(isBlockedRpcMethod(method)).toBe(false);
    }
  });

  it("rejects blocked, wallet, export, unprefixed, unknown, and non-string methods on shared pool", () => {
    const disallowed = [
      "paranoid_stop",
      "paranoid_getBlockTemplate",
      "paranoid_submitBlock",
      "paranoid_walletStatus",
      "paranoid_walletSend",
      "paranoid_walletGetBalance",
      "paranoid_walletFundObject",
      "paranoid_walletCallObject",
      "paranoid_exportObjectReceipt",
      "getChainInfo",
      "stop",
      "",
      null,
      undefined,
      123,
    ];
    for (const method of disallowed) {
      expect(isSharedRpcAllowedMethod(method)).toBe(false);
    }
  });
});

describe("isSharedPoolHealthStatus", () => {
  it("validates canonical shared pool health statuses", () => {
    expect(isSharedPoolHealthStatus("healthy")).toBe(true);
    expect(isSharedPoolHealthStatus("syncing")).toBe(true);
    expect(isSharedPoolHealthStatus("degraded")).toBe(true);
    expect(isSharedPoolHealthStatus("unavailable")).toBe(true);
    expect(isSharedPoolHealthStatus("ok")).toBe(false);
    expect(isSharedPoolHealthStatus("online")).toBe(false);
    expect(isSharedPoolHealthStatus("")).toBe(false);
    expect(isSharedPoolHealthStatus(null)).toBe(false);
    expect(isSharedPoolHealthStatus(undefined)).toBe(false);
  });
});

describe("isPlainObject", () => {
  it("accepts plain objects and null-prototype objects", () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);
  });

  it("rejects arrays, null, primitives, and class instances", () => {
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject(undefined)).toBe(false);
    expect(isPlainObject("str")).toBe(false);
    expect(isPlainObject(42)).toBe(false);
    expect(isPlainObject(new Date())).toBe(false);
    expect(isPlainObject(new Map())).toBe(false);
  });
});

describe("isNodeStatus", () => {
  it("validates canonical node statuses", () => {
    expect(isNodeStatus("provisioning")).toBe(true);
    expect(isNodeStatus("active")).toBe(true);
    expect(isNodeStatus("suspended")).toBe(true);
    expect(isNodeStatus("deleted")).toBe(true);
    expect(isNodeStatus("running")).toBe(false);
    expect(isNodeStatus("error")).toBe(false);
    expect(isNodeStatus("destroyed")).toBe(false);
    expect(isNodeStatus("stopped")).toBe(false);
    expect(isNodeStatus(null)).toBe(false);
  });
});

describe("isNodePlan", () => {
  it("validates canonical node plans", () => {
    expect(isNodePlan("dedicated")).toBe(true);
    expect(isNodePlan("sandbox")).toBe(true);
    expect(isNodePlan("enterprise")).toBe(false);
    expect(isNodePlan("")).toBe(false);
    expect(isNodePlan(null)).toBe(false);
    expect(isNodePlan(undefined)).toBe(false);
  });
});

describe("isAuthMode", () => {
  it("validates supported auth modes", () => {
    expect(isAuthMode("supabase")).toBe(true);
    expect(isAuthMode("local-test")).toBe(true);
    expect(isAuthMode("local")).toBe(false);
    expect(isAuthMode("dev")).toBe(false);
    expect(isAuthMode(null)).toBe(false);
    expect(isAuthMode(undefined)).toBe(false);
  });
});

describe("parseJsonRpcRequest", () => {
  it("accepts valid JSON-RPC 2.0 requests", () => {
    expect(
      parseJsonRpcRequest({
        jsonrpc: "2.0",
        method: "paranoid_getContractProtocol",
        params: [],
        id: 1,
      }),
    ).toEqual({
      ok: true,
      request: {
        jsonrpc: "2.0",
        method: "paranoid_getContractProtocol",
        params: [],
        id: 1,
      },
    });

    expect(
      parseJsonRpcRequest({
        jsonrpc: "2.0",
        method: "paranoid_getObjectStatus",
        params: { objectId: "abc" },
        id: "req-1",
      }),
    ).toEqual({
      ok: true,
      request: {
        jsonrpc: "2.0",
        method: "paranoid_getObjectStatus",
        params: { objectId: "abc" },
        id: "req-1",
      },
    });

    expect(
      parseJsonRpcRequest({
        jsonrpc: "2.0",
        method: "paranoid_getContractProtocol",
      }),
    ).toEqual({
      ok: true,
      request: {
        jsonrpc: "2.0",
        method: "paranoid_getContractProtocol",
      },
    });
  });

  it("rejects batch arrays explicitly", () => {
    const res = parseJsonRpcRequest([
      { jsonrpc: "2.0", method: "paranoid_getContractProtocol", id: 1 },
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("batch_not_allowed");
    }
  });

  it("rejects malformed payloads", () => {
    const invalidPayloads = [
      null,
      "string",
      42,
      { jsonrpc: "1.0", method: "paranoid_getContractProtocol", id: 1 },
      { jsonrpc: "2.0", method: "", id: 1 },
      { jsonrpc: "2.0", method: 123, id: 1 },
      { jsonrpc: "2.0", method: "paranoid_getContractProtocol", id: {} },
      {
        jsonrpc: "2.0",
        method: "paranoid_getContractProtocol",
        id: Number.NaN,
      },
      { jsonrpc: "2.0", method: "paranoid_getContractProtocol", params: "bad" },
    ];
    for (const payload of invalidPayloads) {
      const res = parseJsonRpcRequest(payload);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("invalid_request");
      }
    }
  });
});

describe("parseJsonRpcPayload", () => {
  it("accepts a valid single JSON-RPC 2.0 request", () => {
    expect(
      parseJsonRpcPayload({
        jsonrpc: "2.0",
        method: "paranoid_getChainInfo",
        params: [],
        id: 1,
      }),
    ).toEqual({
      ok: true,
      kind: "single",
      request: {
        jsonrpc: "2.0",
        method: "paranoid_getChainInfo",
        params: [],
        id: 1,
      },
    });
  });

  it("accepts valid batch arrays from length 1 up to MAX_RPC_BATCH_SIZE (20)", () => {
    const singleItemBatch = [
      { jsonrpc: "2.0", method: "paranoid_getChainInfo", params: [], id: 1 },
    ];
    expect(parseJsonRpcPayload(singleItemBatch)).toEqual({
      ok: true,
      kind: "batch",
      requests: singleItemBatch,
    });

    const maxBatch = Array.from({ length: MAX_RPC_BATCH_SIZE }, (_, idx) => ({
      jsonrpc: "2.0",
      method: "paranoid_getChainInfo",
      params: [],
      id: idx + 1,
    }));
    const res = parseJsonRpcPayload(maxBatch);
    expect(res.ok).toBe(true);
    if (res.ok && res.kind === "batch") {
      expect(res.requests).toHaveLength(20);
    }
  });

  it("rejects empty batch arrays", () => {
    const res = parseJsonRpcPayload([]);
    expect(res).toEqual({
      ok: false,
      code: "empty_batch",
      error: "JSON-RPC batch array must not be empty",
    });
  });

  it("rejects batch arrays exceeding MAX_RPC_BATCH_SIZE or custom maxBatchSize", () => {
    const oversized = Array.from(
      { length: MAX_RPC_BATCH_SIZE + 1 },
      (_, idx) => ({
        jsonrpc: "2.0",
        method: "paranoid_getChainInfo",
        id: idx,
      }),
    );
    const res = parseJsonRpcPayload(oversized);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("batch_too_large");
    }

    const customRes = parseJsonRpcPayload(
      [
        { jsonrpc: "2.0", method: "paranoid_getChainInfo", id: 1 },
        { jsonrpc: "2.0", method: "paranoid_walletStatus", id: 2 },
      ],
      1,
    );
    expect(customRes.ok).toBe(false);
    if (!customRes.ok) {
      expect(customRes.code).toBe("batch_too_large");
    }
  });

  it("rejects batch arrays containing a malformed element or nested array", () => {
    const resMalformed = parseJsonRpcPayload([
      { jsonrpc: "2.0", method: "paranoid_getChainInfo", id: 1 },
      { jsonrpc: "2.0", method: "", id: 2 },
    ]);
    expect(resMalformed.ok).toBe(false);
    if (!resMalformed.ok) {
      expect(resMalformed.code).toBe("invalid_request");
      expect(resMalformed.error).toContain("index 1");
    }

    const resNested = parseJsonRpcPayload([
      [{ jsonrpc: "2.0", method: "paranoid_getChainInfo", id: 1 }],
    ]);
    expect(resNested.ok).toBe(false);
    if (!resNested.ok) {
      expect(resNested.code).toBe("invalid_request");
    }
  });

  it("rejects malformed single payloads", () => {
    const res = parseJsonRpcPayload({
      jsonrpc: "1.0",
      method: "paranoid_getChainInfo",
      id: 1,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("invalid_request");
    }
  });
});

describe("createRpcErrorResponse", () => {
  it("builds a JSON-RPC 2.0 error response with optional data", () => {
    expect(
      createRpcErrorResponse(
        1,
        PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
        "Method not allowed",
      ),
    ).toEqual({
      jsonrpc: "2.0",
      error: {
        code: -32093,
        message: "Method not allowed",
      },
      id: 1,
    });

    expect(
      createRpcErrorResponse(
        null,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        "Batch rejected",
        {
          reason: "batch_not_allowed",
        },
      ),
    ).toEqual({
      jsonrpc: "2.0",
      error: {
        code: -32600,
        message: "Batch rejected",
        data: { reason: "batch_not_allowed" },
      },
      id: null,
    });
  });
});

describe("findDuplicateJsonKey", () => {
  it("detects top-level duplicate keys including method", () => {
    expect(
      findDuplicateJsonKey(
        '{"jsonrpc":"2.0","method":"stop","method":"paranoid_blockCount","id":1}',
      ),
    ).toEqual({ duplicateKey: "method" });
  });

  it("detects unicode-escaped and escape-equivalent duplicate keys", () => {
    expect(
      findDuplicateJsonKey(
        '{"jsonrpc":"2.0","\\u006dethod":"stop","method":"paranoid_blockCount","id":1}',
      ),
    ).toEqual({ duplicateKey: "method" });

    expect(
      findDuplicateJsonKey(
        '{"jsonrpc":"2.0","\\u006Dethod":"stop","method":"paranoid_blockCount"}',
      ),
    ).toEqual({ duplicateKey: "method" });

    expect(findDuplicateJsonKey('{"a\\u0022b":1,"a\\"b":2}')).toEqual({
      duplicateKey: 'a"b',
    });

    expect(findDuplicateJsonKey('{"\\u002f":1,"\\/":2}')).toEqual({
      duplicateKey: "/",
    });

    expect(findDuplicateJsonKey('{"\\uD83D\\uDE00":1,"😀":2}')).toEqual({
      duplicateKey: "😀",
    });

    expect(findDuplicateJsonKey('{"":1,"":2}')).toEqual({
      duplicateKey: "",
    });
  });

  it("detects duplicates inside batch arrays and nested objects", () => {
    expect(
      findDuplicateJsonKey(
        '[{"jsonrpc":"2.0","method":"paranoid_blockCount","id":1},{"jsonrpc":"2.0","method":"stop","method":"paranoid_blockCount","id":2}]',
      ),
    ).toEqual({ duplicateKey: "method" });

    expect(
      findDuplicateJsonKey(
        '{"jsonrpc":"2.0","method":"paranoid_blockCount","params":{"nested":{"x":1,"\\u0078":2}},"id":1}',
      ),
    ).toEqual({ duplicateKey: "x" });
  });

  it("detects duplicate prototype-sensitive keys safely", () => {
    expect(findDuplicateJsonKey('{"__proto__":1,"__proto__":2}')).toEqual({
      duplicateKey: "__proto__",
    });
    expect(findDuplicateJsonKey('{"constructor":1,"constructor":2}')).toEqual({
      duplicateKey: "constructor",
    });
    expect(findDuplicateJsonKey('{"__proto__":1,"constructor":2}')).toBeNull();
  });

  it("does not false-positive on sibling objects, nested scopes, or fake JSON inside strings", () => {
    expect(
      findDuplicateJsonKey(
        '[{"jsonrpc":"2.0","method":"paranoid_blockCount","id":1},{"jsonrpc":"2.0","method":"paranoid_getChainInfo","id":2}]',
      ),
    ).toBeNull();

    expect(
      findDuplicateJsonKey(
        '{"jsonrpc":"2.0","method":"paranoid_submitTxIntent","params":{"method":"inner","note":"{\\"method\\":\\"stop\\",\\"method\\":\\"ok\\"}"},"id":1}',
      ),
    ).toBeNull();

    expect(
      findDuplicateJsonKey(
        '{"jsonrpc":"2.0","method":"paranoid_blockCount","params":[18446744073709551615, -0, 1.25e+3, true, false, null],"id":null}',
      ),
    ).toBeNull();

    expect(findDuplicateJsonKey('  {"a":1,"b":[{},[],{"a":2}]}  \n')).toBeNull();
  });

  it("returns null for malformed JSON so JSON.parse handles syntax errors", () => {
    const malformed = [
      "",
      "   ",
      "{",
      '{"method":"stop","method":"ok"',
      '{"a":1,}',
      "[1,]",
      '{"a":1} {"b":2}',
      '{"a":01}',
      '{"a":1.}',
      '{"a":1e}',
      '{"a":1e+}',
      '{"a":"unterminated',
      '{"a":"bad\nescape"}',
      '{"a":"\\x20"}',
      '{"a":"\\u123"}',
      '{"a":"\\u123g"}',
      '{"a":undefined}',
      '{"a":NaN}',
      "true false",
    ];
    for (const input of malformed) {
      expect(findDuplicateJsonKey(input)).toBeNull();
    }
  });
});

describe("u64 helpers", () => {
  it("validates canonical u64 decimal strings", () => {
    expect(isValidU64String("0")).toBe(true);
    expect(isValidU64String("42")).toBe(true);
    expect(isValidU64String(MAX_U64.toString(10))).toBe(true);
    expect(isValidU64String("18446744073709551616")).toBe(false);
    expect(isValidU64String("01")).toBe(false);
    expect(isValidU64String("-1")).toBe(false);
    expect(isValidU64String("1.5")).toBe(false);
    expect(isValidU64String(42)).toBe(false);
  });

  it("converts and parses safe u64 values and rejects unsafe numbers", () => {
    expect(toSafeU64String(0)).toBe("0");
    expect(toSafeU64String(Number.MAX_SAFE_INTEGER)).toBe(
      String(Number.MAX_SAFE_INTEGER),
    );
    expect(toSafeU64String(MAX_U64)).toBe("18446744073709551615");
    expect(toSafeU64String("18446744073709551615")).toBe(
      "18446744073709551615",
    );
    expect(parseU64("18446744073709551615")).toBe(MAX_U64);

    expect(() => toSafeU64String(Number.MAX_SAFE_INTEGER + 1)).toThrow(
      RangeError,
    );
    expect(() => toSafeU64String(-1)).toThrow(RangeError);
    expect(() => toSafeU64String(1.5)).toThrow(RangeError);
    expect(() => toSafeU64String(-1n)).toThrow(RangeError);
    expect(() => toSafeU64String(MAX_U64 + 1n)).toThrow(RangeError);
    expect(() => toSafeU64String("01")).toThrow(RangeError);
  });
});

describe("normalizeRpcAllowedOrigin", () => {
  it("accepts and canonicalizes valid http/https origins", () => {
    expect(normalizeRpcAllowedOrigin("http://localhost:5174")).toBe(
      "http://localhost:5174",
    );
    expect(normalizeRpcAllowedOrigin("https://dapp.example.com")).toBe(
      "https://dapp.example.com",
    );
    expect(normalizeRpcAllowedOrigin("https://dapp.example.com:8443")).toBe(
      "https://dapp.example.com:8443",
    );
    expect(normalizeRpcAllowedOrigin("http://127.0.0.1:5174")).toBe(
      "http://127.0.0.1:5174",
    );
    expect(normalizeRpcAllowedOrigin("  HTTPS://DAPP.EXAMPLE.COM:443  ")).toBe(
      "https://dapp.example.com",
    );
    expect(normalizeRpcAllowedOrigin("HTTP://LOCALHOST:80")).toBe(
      "http://localhost",
    );
    expect(normalizeRpcAllowedOrigin("http://[::1]:5174")).toBe(
      "http://[::1]:5174",
    );
    expect(normalizeRpcAllowedOrigin("\thttp://example.com\t")).toBe(
      "http://example.com",
    );
  });

  it("rejects empty, null, wildcard, path, trailing slash, query, hash, userinfo, whitespace, and non-http(s) origins", () => {
    const invalid = [
      "",
      "   ",
      "null",
      "NULL",
      "Null",
      "*",
      "https://*.example.com",
      "http://example.com/",
      "http://example.com/path",
      "https://dapp.example.com:8443/",
      "https://example.com?a=1",
      "https://example.com?",
      "https://example.com#x",
      "https://example.com#",
      "https://user:pass@example.com",
      "https://user@example.com",
      "https://@example.com",
      "javascript:alert(1)",
      "ftp://example.com",
      "ws://example.com",
      "wss://example.com",
      "file:///etc/passwd",
      "http://exa mple.com",
      "http://exa\tmple.com",
      "http://example.com\nhttps://evil.com",
      "http:///example.com",
      "http://example.com\\",
      "http://example.com:",
      "http://example.com:99999",
      "http://example.com:abc",
      "//example.com",
      "example.com",
    ];
    for (const value of invalid) {
      expect(normalizeRpcAllowedOrigin(value), `should reject ${JSON.stringify(value)}`).toBeNull();
    }
  });
});

describe("validateRpcAllowedOrigins", () => {
  it("returns empty array for undefined", () => {
    expect(validateRpcAllowedOrigins(undefined)).toEqual({
      ok: true,
      origins: [],
    });
  });

  it("accepts empty array", () => {
    expect(validateRpcAllowedOrigins([])).toEqual({ ok: true, origins: [] });
  });

  it("normalizes and deduplicates preserving first-seen order", () => {
    expect(
      validateRpcAllowedOrigins([
        "  HTTPS://Dapp.Example.com  ",
        "http://localhost:5174",
        "https://dapp.example.com:443",
        "http://127.0.0.1:5174",
        "HTTP://LOCALHOST:5174",
      ]),
    ).toEqual({
      ok: true,
      origins: [
        "https://dapp.example.com",
        "http://localhost:5174",
        "http://127.0.0.1:5174",
      ],
    });
  });

  it("enforces MAX_RPC_ALLOWED_ORIGINS (10) after deduplication", () => {
    const tenOrigins = Array.from(
      { length: MAX_RPC_ALLOWED_ORIGINS },
      (_, idx) => `https://app-${idx}.example.com`,
    );
    expect(
      validateRpcAllowedOrigins([...tenOrigins, "HTTPS://APP-0.EXAMPLE.COM"]),
    ).toEqual({
      ok: true,
      origins: tenOrigins,
    });

    const elevenOrigins = [
      ...tenOrigins,
      `https://app-${MAX_RPC_ALLOWED_ORIGINS}.example.com`,
    ];
    const res = validateRpcAllowedOrigins(elevenOrigins);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("10");
    }
  });

  it("rejects non-array inputs, non-string items, and invalid origins", () => {
    for (const nonArray of [null, "https://example.com", 42, {}]) {
      const res = validateRpcAllowedOrigins(nonArray);
      expect(res.ok).toBe(false);
    }

    const nonStringItem = validateRpcAllowedOrigins([
      "https://example.com",
      123,
    ]);
    expect(nonStringItem.ok).toBe(false);
    if (!nonStringItem.ok) {
      expect(nonStringItem.error).toContain("[1]");
    }

    const badOrigin = validateRpcAllowedOrigins([
      "https://example.com",
      "https://*.example.com",
    ]);
    expect(badOrigin.ok).toBe(false);
    if (!badOrigin.ok) {
      expect(badOrigin.error).toContain("index 1");
    }
  });
});

describe("matchRpcRequestOrigin", () => {
  it("allows any request including missing or null origin with wildcard when allowlist is empty", () => {
    expect(matchRpcRequestOrigin(undefined, [])).toEqual({
      allowed: true,
      echoOrigin: "*",
      varyOrigin: false,
    });
    expect(matchRpcRequestOrigin("https://dapp.example.com", [])).toEqual({
      allowed: true,
      echoOrigin: "*",
      varyOrigin: false,
    });
    expect(matchRpcRequestOrigin("null", [])).toEqual({
      allowed: true,
      echoOrigin: "*",
      varyOrigin: false,
    });
  });

  it("requires exact normalized origin match when allowlist is non-empty", () => {
    const allowed = ["https://dapp.example.com", "http://localhost:5174"];

    expect(matchRpcRequestOrigin("https://dapp.example.com", allowed)).toEqual({
      allowed: true,
      echoOrigin: "https://dapp.example.com",
      varyOrigin: true,
    });
    expect(matchRpcRequestOrigin("HTTPS://DAPP.EXAMPLE.COM:443", allowed)).toEqual({
      allowed: true,
      echoOrigin: "https://dapp.example.com",
      varyOrigin: true,
    });
    expect(matchRpcRequestOrigin("http://localhost:5174", allowed)).toEqual({
      allowed: true,
      echoOrigin: "http://localhost:5174",
      varyOrigin: true,
    });

    const rejected = [
      undefined,
      "",
      "   ",
      "null",
      "https://evil.example.com",
      "https://dapp.example.com/",
      "https://dapp.example.com/path",
      "https://dapp.example.com:8443",
      "http://dapp.example.com",
      "https://sub.dapp.example.com",
      "*",
    ];
    for (const origin of rejected) {
      expect(
        matchRpcRequestOrigin(origin, allowed),
        `should deny ${String(origin)}`,
      ).toEqual({ allowed: false });
    }
  });
});

describe("stripTrailingSlashes", () => {
  it("strips zero, one, or many trailing slashes without altering internal slashes", () => {
    expect(stripTrailingSlashes("")).toBe("");
    expect(stripTrailingSlashes("/")).toBe("");
    expect(stripTrailingSlashes("////")).toBe("");
    expect(stripTrailingSlashes("https://example.com")).toBe("https://example.com");
    expect(stripTrailingSlashes("https://example.com/")).toBe("https://example.com");
    expect(stripTrailingSlashes("https://example.com///")).toBe("https://example.com");
    expect(stripTrailingSlashes("https://example.com/a/b///")).toBe("https://example.com/a/b");
  });

  it("handles pathological slash prefixes in linear time without backtracking", () => {
    const input = `${"/".repeat(100_000)}a`;
    expect(stripTrailingSlashes(input)).toBe(input);
  });
});
