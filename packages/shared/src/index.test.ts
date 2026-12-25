import { describe, expect, it } from 'vitest';
import {
  API_CREATE_NODE_RATE_LIMIT_PER_HOUR,
  API_NODES_RATE_LIMIT_PER_MIN,
  AUTH_MODES,
  BLOCKED_MINING_RPC_METHODS,
  BLOCKED_PROCESS_RPC_METHODS,
  BLOCKED_RPC_METHODS,
  BLOCKED_RPC_METHODS_LIST,
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_DOCKER_NETWORK,
  DEFAULT_NODE_TTL_HOURS,
  DEFAULT_PAID_PERIOD_DAYS,
  DEFAULT_PLAN_SPEC,
  DEFAULT_SUSPENDED_GRACE_DAYS,
  JSON_RPC_ERROR_CODES,
  MAX_CONCURRENT_NODES,
  MAX_NODE_TTL_HOURS,
  MAX_RPC_BATCH_SIZE,
  MAX_RPC_BODY_BYTES,
  MAX_U64,
  MICRONOID_PER_NOID,
  MIN_NODE_TTL_HOURS,
  NODE_CUSTODY_NOTICE,
  NODE_PLANS,
  NODE_STATUSES,
  NOID_DECIMALS,
  PARANO1D_LOOPBACK_RPC_PORT,
  RPC_GATEWAY_PORT,
  RPC_RATE_LIMIT_PER_MIN,
  RPC_UPSTREAM_TIMEOUT_MS,
  SEALED_KEY_FILES,
  createRpcErrorResponse,
  isAuthMode,
  isBlockedRpcMethod,
  isNodePlan,
  isNodeStatus,
  isPlainObject,
  isValidU64String,
  parseJsonRpcPayload,
  parseJsonRpcRequest,
  parseU64,
  toSafeU64String,
  validateTtlHours,
} from './index.js';

describe('constants', () => {
  it('exports expected numeric and string limits', () => {
    expect(MAX_RPC_BODY_BYTES).toBe(2_237_632);
    expect(MAX_RPC_BATCH_SIZE).toBe(20);
    expect(NOID_DECIMALS).toBe(6);
    expect(MICRONOID_PER_NOID).toBe(1_000_000n);
    expect(DEFAULT_NODE_TTL_HOURS).toBe(24);
    expect(MIN_NODE_TTL_HOURS).toBe(1);
    expect(MAX_NODE_TTL_HOURS).toBe(72);
    expect(MAX_CONCURRENT_NODES).toBe(5);
    expect(RPC_GATEWAY_PORT).toBe(9602);
    expect(PARANO1D_LOOPBACK_RPC_PORT).toBe(9601);
    expect(DEFAULT_DOCKER_NETWORK).toBe('noid-cloud-net');
    expect(DEFAULT_ALLOWED_ORIGINS).toEqual(['http://127.0.0.1:5173', 'http://127.0.0.1:8787']);
    expect(RPC_UPSTREAM_TIMEOUT_MS).toBe(30_000);
    expect(RPC_RATE_LIMIT_PER_MIN).toBe(120);
    expect(API_NODES_RATE_LIMIT_PER_MIN).toBe(30);
    expect(API_CREATE_NODE_RATE_LIMIT_PER_HOUR).toBe(5);
    expect(DEFAULT_SUSPENDED_GRACE_DAYS).toBe(7);
    expect(DEFAULT_PAID_PERIOD_DAYS).toBe(30);
    expect(AUTH_MODES).toEqual(['supabase', 'local-test']);
    expect(DEFAULT_PLAN_SPEC).toEqual({
      name: 'Dedicated Node',
      cpu: '1 vCPU',
      ram: '2 GiB RAM',
      memoryLimit: '2g',
      cpuLimit: '1',
    });
    expect(SEALED_KEY_FILES).toEqual(['wallet.key', 'p2p_identity.key']);
    expect(NODE_STATUSES).toEqual(['provisioning', 'active', 'suspended', 'deleted']);
    expect(NODE_PLANS).toEqual(['dedicated', 'sandbox']);
    expect(JSON_RPC_ERROR_CODES.PAYMENT_REQUIRED).toBe(-32002);
    expect(NODE_CUSTODY_NOTICE).toContain('01');
    expect(NODE_CUSTODY_NOTICE).toContain('AES-256-GCM');
    expect(NODE_CUSTODY_NOTICE.toLowerCase()).not.toContain('ephemeral');
    expect(NODE_CUSTODY_NOTICE.toLowerCase()).not.toContain('disposable');
  });

  it('exports the exact 6 blocked RPC methods (2 process, 4 mining)', () => {
    expect(BLOCKED_PROCESS_RPC_METHODS).toEqual(['stop', 'paranoid_stop']);
    expect(BLOCKED_MINING_RPC_METHODS).toEqual([
      'getBlockTemplate',
      'submitBlock',
      'paranoid_getBlockTemplate',
      'paranoid_submitBlock',
    ]);
    expect(BLOCKED_RPC_METHODS_LIST).toHaveLength(6);
    expect(BLOCKED_RPC_METHODS.size).toBe(6);
    for (const method of BLOCKED_RPC_METHODS_LIST) {
      expect(isBlockedRpcMethod(method)).toBe(true);
    }
  });

  it('does not block standard, wallet, contract, or non-string method values', () => {
    const nonBlocked = [
      'paranoid_getContractProtocol',
      'paranoid_getChainInfo',
      'paranoid_walletGetBalance',
      'paranoid_walletStatus',
      'paranoid_walletActiveAddress',
      'paranoid_prepareNativeIntent',
      'paranoid_submitTxIntent',
      'paranoid_walletSend',
      'paranoid_walletCallObject',
      'eth_sendTransaction',
      '',
      null,
      undefined,
      123,
    ];
    for (const method of nonBlocked) {
      expect(isBlockedRpcMethod(method)).toBe(false);
    }
  });
});

describe('isPlainObject', () => {
  it('accepts plain objects and null-prototype objects', () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);
  });

  it('rejects arrays, null, primitives, and class instances', () => {
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject(undefined)).toBe(false);
    expect(isPlainObject('str')).toBe(false);
    expect(isPlainObject(42)).toBe(false);
    expect(isPlainObject(new Date())).toBe(false);
    expect(isPlainObject(new Map())).toBe(false);
  });
});

describe('isNodeStatus', () => {
  it('validates canonical node statuses', () => {
    expect(isNodeStatus('provisioning')).toBe(true);
    expect(isNodeStatus('active')).toBe(true);
    expect(isNodeStatus('suspended')).toBe(true);
    expect(isNodeStatus('deleted')).toBe(true);
    expect(isNodeStatus('running')).toBe(false);
    expect(isNodeStatus('error')).toBe(false);
    expect(isNodeStatus('destroyed')).toBe(false);
    expect(isNodeStatus('stopped')).toBe(false);
    expect(isNodeStatus(null)).toBe(false);
  });
});

describe('isNodePlan', () => {
  it('validates canonical node plans', () => {
    expect(isNodePlan('dedicated')).toBe(true);
    expect(isNodePlan('sandbox')).toBe(true);
    expect(isNodePlan('enterprise')).toBe(false);
    expect(isNodePlan('')).toBe(false);
    expect(isNodePlan(null)).toBe(false);
    expect(isNodePlan(undefined)).toBe(false);
  });
});

describe('isAuthMode', () => {
  it('validates supported auth modes', () => {
    expect(isAuthMode('supabase')).toBe(true);
    expect(isAuthMode('local-test')).toBe(true);
    expect(isAuthMode('local')).toBe(false);
    expect(isAuthMode('dev')).toBe(false);
    expect(isAuthMode(null)).toBe(false);
    expect(isAuthMode(undefined)).toBe(false);
  });
});

describe('validateTtlHours', () => {
  it('defaults undefined to DEFAULT_NODE_TTL_HOURS', () => {
    expect(validateTtlHours(undefined)).toEqual({ ok: true, ttlHours: DEFAULT_NODE_TTL_HOURS });
  });

  it('accepts integer values in [1, 72]', () => {
    expect(validateTtlHours(1)).toEqual({ ok: true, ttlHours: 1 });
    expect(validateTtlHours(24)).toEqual({ ok: true, ttlHours: 24 });
    expect(validateTtlHours(72)).toEqual({ ok: true, ttlHours: 72 });
  });

  it('rejects out-of-range and non-integer values', () => {
    for (const invalid of [0, -1, 73, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '24', null, {}]) {
      expect(validateTtlHours(invalid).ok).toBe(false);
    }
  });
});

describe('parseJsonRpcRequest', () => {
  it('accepts valid JSON-RPC 2.0 requests', () => {
    expect(
      parseJsonRpcRequest({
        jsonrpc: '2.0',
        method: 'paranoid_getContractProtocol',
        params: [],
        id: 1,
      }),
    ).toEqual({
      ok: true,
      request: {
        jsonrpc: '2.0',
        method: 'paranoid_getContractProtocol',
        params: [],
        id: 1,
      },
    });

    expect(
      parseJsonRpcRequest({
        jsonrpc: '2.0',
        method: 'paranoid_getObjectStatus',
        params: { objectId: 'abc' },
        id: 'req-1',
      }),
    ).toEqual({
      ok: true,
      request: {
        jsonrpc: '2.0',
        method: 'paranoid_getObjectStatus',
        params: { objectId: 'abc' },
        id: 'req-1',
      },
    });

    expect(
      parseJsonRpcRequest({
        jsonrpc: '2.0',
        method: 'paranoid_getContractProtocol',
      }),
    ).toEqual({
      ok: true,
      request: {
        jsonrpc: '2.0',
        method: 'paranoid_getContractProtocol',
      },
    });
  });

  it('rejects batch arrays explicitly', () => {
    const res = parseJsonRpcRequest([{ jsonrpc: '2.0', method: 'paranoid_getContractProtocol', id: 1 }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('batch_not_allowed');
    }
  });

  it('rejects malformed payloads', () => {
    const invalidPayloads = [
      null,
      'string',
      42,
      { jsonrpc: '1.0', method: 'paranoid_getContractProtocol', id: 1 },
      { jsonrpc: '2.0', method: '', id: 1 },
      { jsonrpc: '2.0', method: 123, id: 1 },
      { jsonrpc: '2.0', method: 'paranoid_getContractProtocol', id: {} },
      { jsonrpc: '2.0', method: 'paranoid_getContractProtocol', id: Number.NaN },
      { jsonrpc: '2.0', method: 'paranoid_getContractProtocol', params: 'bad' },
    ];
    for (const payload of invalidPayloads) {
      const res = parseJsonRpcRequest(payload);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('invalid_request');
      }
    }
  });
});

describe('parseJsonRpcPayload', () => {
  it('accepts a valid single JSON-RPC 2.0 request', () => {
    expect(
      parseJsonRpcPayload({
        jsonrpc: '2.0',
        method: 'paranoid_getChainInfo',
        params: [],
        id: 1,
      }),
    ).toEqual({
      ok: true,
      kind: 'single',
      request: {
        jsonrpc: '2.0',
        method: 'paranoid_getChainInfo',
        params: [],
        id: 1,
      },
    });
  });

  it('accepts valid batch arrays from length 1 up to MAX_RPC_BATCH_SIZE (20)', () => {
    const singleItemBatch = [{ jsonrpc: '2.0', method: 'paranoid_getChainInfo', params: [], id: 1 }];
    expect(parseJsonRpcPayload(singleItemBatch)).toEqual({
      ok: true,
      kind: 'batch',
      requests: singleItemBatch,
    });

    const maxBatch = Array.from({ length: MAX_RPC_BATCH_SIZE }, (_, idx) => ({
      jsonrpc: '2.0',
      method: 'paranoid_getChainInfo',
      params: [],
      id: idx + 1,
    }));
    const res = parseJsonRpcPayload(maxBatch);
    expect(res.ok).toBe(true);
    if (res.ok && res.kind === 'batch') {
      expect(res.requests).toHaveLength(20);
    }
  });

  it('rejects empty batch arrays', () => {
    const res = parseJsonRpcPayload([]);
    expect(res).toEqual({
      ok: false,
      code: 'empty_batch',
      error: 'JSON-RPC batch array must not be empty',
    });
  });

  it('rejects batch arrays exceeding MAX_RPC_BATCH_SIZE or custom maxBatchSize', () => {
    const oversized = Array.from({ length: MAX_RPC_BATCH_SIZE + 1 }, (_, idx) => ({
      jsonrpc: '2.0',
      method: 'paranoid_getChainInfo',
      id: idx,
    }));
    const res = parseJsonRpcPayload(oversized);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('batch_too_large');
    }

    const customRes = parseJsonRpcPayload(
      [
        { jsonrpc: '2.0', method: 'paranoid_getChainInfo', id: 1 },
        { jsonrpc: '2.0', method: 'paranoid_walletStatus', id: 2 },
      ],
      1,
    );
    expect(customRes.ok).toBe(false);
    if (!customRes.ok) {
      expect(customRes.code).toBe('batch_too_large');
    }
  });

  it('rejects batch arrays containing a malformed element or nested array', () => {
    const resMalformed = parseJsonRpcPayload([
      { jsonrpc: '2.0', method: 'paranoid_getChainInfo', id: 1 },
      { jsonrpc: '2.0', method: '', id: 2 },
    ]);
    expect(resMalformed.ok).toBe(false);
    if (!resMalformed.ok) {
      expect(resMalformed.code).toBe('invalid_request');
      expect(resMalformed.error).toContain('index 1');
    }

    const resNested = parseJsonRpcPayload([
      [{ jsonrpc: '2.0', method: 'paranoid_getChainInfo', id: 1 }],
    ]);
    expect(resNested.ok).toBe(false);
    if (!resNested.ok) {
      expect(resNested.code).toBe('invalid_request');
    }
  });

  it('rejects malformed single payloads', () => {
    const res = parseJsonRpcPayload({ jsonrpc: '1.0', method: 'paranoid_getChainInfo', id: 1 });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('invalid_request');
    }
  });
});

describe('createRpcErrorResponse', () => {
  it('builds a JSON-RPC 2.0 error response with optional data', () => {
    expect(
      createRpcErrorResponse(1, JSON_RPC_ERROR_CODES.FORBIDDEN_METHOD, 'Method not allowed'),
    ).toEqual({
      jsonrpc: '2.0',
      error: {
        code: -32003,
        message: 'Method not allowed',
      },
      id: 1,
    });

    expect(
      createRpcErrorResponse(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'Batch rejected', {
        reason: 'batch_not_allowed',
      }),
    ).toEqual({
      jsonrpc: '2.0',
      error: {
        code: -32600,
        message: 'Batch rejected',
        data: { reason: 'batch_not_allowed' },
      },
      id: null,
    });
  });
});

describe('u64 helpers', () => {
  it('validates canonical u64 decimal strings', () => {
    expect(isValidU64String('0')).toBe(true);
    expect(isValidU64String('42')).toBe(true);
    expect(isValidU64String(MAX_U64.toString(10))).toBe(true);
    expect(isValidU64String('18446744073709551616')).toBe(false);
    expect(isValidU64String('01')).toBe(false);
    expect(isValidU64String('-1')).toBe(false);
    expect(isValidU64String('1.5')).toBe(false);
    expect(isValidU64String(42)).toBe(false);
  });

  it('converts and parses safe u64 values and rejects unsafe numbers', () => {
    expect(toSafeU64String(0)).toBe('0');
    expect(toSafeU64String(Number.MAX_SAFE_INTEGER)).toBe(String(Number.MAX_SAFE_INTEGER));
    expect(toSafeU64String(MAX_U64)).toBe('18446744073709551615');
    expect(toSafeU64String('18446744073709551615')).toBe('18446744073709551615');
    expect(parseU64('18446744073709551615')).toBe(MAX_U64);

    expect(() => toSafeU64String(Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
    expect(() => toSafeU64String(-1)).toThrow(RangeError);
    expect(() => toSafeU64String(1.5)).toThrow(RangeError);
    expect(() => toSafeU64String(-1n)).toThrow(RangeError);
    expect(() => toSafeU64String(MAX_U64 + 1n)).toThrow(RangeError);
    expect(() => toSafeU64String('01')).toThrow(RangeError);
  });
});
