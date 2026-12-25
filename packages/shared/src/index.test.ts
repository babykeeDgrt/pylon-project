import { describe, expect, it } from 'vitest';
import {
  ALLOWED_RPC_METHODS,
  ALLOWED_RPC_METHODS_LIST,
  API_CREATE_NODE_RATE_LIMIT_PER_HOUR,
  API_NODES_RATE_LIMIT_PER_MIN,
  CONTRACT_OWNER_RPC_METHODS,
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_DOCKER_NETWORK,
  DEFAULT_NODE_TTL_HOURS,
  JSON_RPC_ERROR_CODES,
  MAX_CONCURRENT_NODES,
  MAX_NODE_TTL_HOURS,
  MAX_RPC_BODY_BYTES,
  MAX_U64,
  MIN_NODE_TTL_HOURS,
  NODE_STATUSES,
  PARANO1D_LOOPBACK_RPC_PORT,
  READ_ONLY_RPC_METHODS,
  RPC_GATEWAY_PORT,
  RPC_RATE_LIMIT_PER_MIN,
  RPC_UPSTREAM_TIMEOUT_MS,
  createRpcErrorResponse,
  isAllowedRpcMethod,
  isContractOwnerRpcMethod,
  isNodeStatus,
  isPlainObject,
  isReadOnlyRpcMethod,
  isValidU64String,
  parseJsonRpcRequest,
  parseU64,
  toSafeU64String,
  validateTtlHours,
} from './index.js';

describe('constants', () => {
  it('exports expected numeric and string limits', () => {
    expect(MAX_RPC_BODY_BYTES).toBe(2_237_632);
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
    expect(NODE_STATUSES).toEqual(['provisioning', 'running', 'error', 'destroyed']);
  });

  it('exports the exact 10 allowed RPC methods (6 read-only, 4 contract-owner)', () => {
    expect(READ_ONLY_RPC_METHODS).toEqual([
      'paranoid_getContractProtocol',
      'paranoid_createObject',
      'paranoid_getObjectStatus',
      'paranoid_getObjectInstances',
      'paranoid_verifyReceipt',
      'paranoid_verifyObjectReceipt',
    ]);
    expect(CONTRACT_OWNER_RPC_METHODS).toEqual([
      'paranoid_walletWatchObject',
      'paranoid_walletFundObject',
      'paranoid_previewObjectCall',
      'paranoid_walletCallObject',
    ]);
    expect(ALLOWED_RPC_METHODS_LIST).toHaveLength(10);
    expect(ALLOWED_RPC_METHODS.size).toBe(10);
    for (const method of ALLOWED_RPC_METHODS_LIST) {
      expect(isAllowedRpcMethod(method)).toBe(true);
    }
    expect(isReadOnlyRpcMethod('paranoid_getContractProtocol')).toBe(true);
    expect(isReadOnlyRpcMethod('paranoid_walletCallObject')).toBe(false);
    expect(isContractOwnerRpcMethod('paranoid_walletCallObject')).toBe(true);
    expect(isContractOwnerRpcMethod('paranoid_getContractProtocol')).toBe(false);
  });

  it('rejects disallowed wallet and unknown RPC methods', () => {
    const blocked = [
      'paranoid_walletSend',
      'paranoid_sendRawTransaction',
      'paranoid_walletExportSeed',
      'paranoid_walletUnlock',
      'eth_sendTransaction',
      '',
      null,
      undefined,
      123,
    ];
    for (const method of blocked) {
      expect(isAllowedRpcMethod(method)).toBe(false);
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
    expect(isNodeStatus('running')).toBe(true);
    expect(isNodeStatus('error')).toBe(true);
    expect(isNodeStatus('destroyed')).toBe(true);
    expect(isNodeStatus('stopped')).toBe(false);
    expect(isNodeStatus(null)).toBe(false);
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
