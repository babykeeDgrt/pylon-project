import {
  AUTH_MODES,
  BLOCKED_RPC_METHODS,
  DEFAULT_NODE_TTL_HOURS,
  MAX_NODE_TTL_HOURS,
  MAX_RPC_BATCH_SIZE,
  MAX_U64,
  MIN_NODE_TTL_HOURS,
  type AuthMode,
  type BlockedRpcMethod,
} from './constants.js';
import {
  NODE_PLANS,
  NODE_STATUSES,
  type JsonRpcId,
  type JsonRpcRequest,
  type NodePlan,
  type NodeStatus,
  type RpcErrorResponse,
} from './types.js';

const NODE_STATUS_SET: ReadonlySet<string> = new Set<string>(NODE_STATUSES);
const NODE_PLAN_SET: ReadonlySet<string> = new Set<string>(NODE_PLANS);
const AUTH_MODE_SET: ReadonlySet<string> = new Set<string>(AUTH_MODES);
const U64_DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;

/**
 * Returns true if `value` is a non-null, non-array plain object (`{}` or `Object.create(null)`).
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isBlockedRpcMethod(method: unknown): method is BlockedRpcMethod {
  return typeof method === 'string' && BLOCKED_RPC_METHODS.has(method as BlockedRpcMethod);
}

export function isNodeStatus(value: unknown): value is NodeStatus {
  return typeof value === 'string' && NODE_STATUS_SET.has(value);
}

export function isNodePlan(value: unknown): value is NodePlan {
  return typeof value === 'string' && NODE_PLAN_SET.has(value);
}

export function isAuthMode(value: unknown): value is AuthMode {
  return typeof value === 'string' && AUTH_MODE_SET.has(value);
}

export type ValidateTtlResult =
  | { ok: true; ttlHours: number }
  | { ok: false; error: string };

/**
 * Validates optional node TTL in hours. `undefined` resolves to `DEFAULT_NODE_TTL_HOURS`.
 */
export function validateTtlHours(value: unknown): ValidateTtlResult {
  if (value === undefined) {
    return { ok: true, ttlHours: DEFAULT_NODE_TTL_HOURS };
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return {
      ok: false,
      error: `ttlHours must be an integer between ${MIN_NODE_TTL_HOURS} and ${MAX_NODE_TTL_HOURS}`,
    };
  }
  if (value < MIN_NODE_TTL_HOURS || value > MAX_NODE_TTL_HOURS) {
    return {
      ok: false,
      error: `ttlHours must be between ${MIN_NODE_TTL_HOURS} and ${MAX_NODE_TTL_HOURS}`,
    };
  }
  return { ok: true, ttlHours: value };
}

export function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  if (value === null || typeof value === 'string') {
    return true;
  }
  return typeof value === 'number' && Number.isFinite(value);
}

export type ParseJsonRpcRequestResult =
  | { ok: true; request: JsonRpcRequest }
  | { ok: false; code: 'batch_not_allowed' | 'invalid_request'; error: string };

/**
 * Validates an already-parsed JSON value as a single JSON-RPC 2.0 request object.
 * Batch arrays are explicitly rejected.
 */
export function parseJsonRpcRequest(body: unknown): ParseJsonRpcRequestResult {
  if (Array.isArray(body)) {
    return {
      ok: false,
      code: 'batch_not_allowed',
      error: 'Batch JSON-RPC requests are not allowed',
    };
  }
  if (!isPlainObject(body)) {
    return {
      ok: false,
      code: 'invalid_request',
      error: 'JSON-RPC request body must be a JSON object',
    };
  }
  if (body.jsonrpc !== '2.0') {
    return {
      ok: false,
      code: 'invalid_request',
      error: 'JSON-RPC request must specify "jsonrpc": "2.0"',
    };
  }
  if (typeof body.method !== 'string' || body.method.length === 0) {
    return {
      ok: false,
      code: 'invalid_request',
      error: 'JSON-RPC request must specify a non-empty string "method"',
    };
  }
  if (body.id !== undefined && !isValidJsonRpcId(body.id)) {
    return {
      ok: false,
      code: 'invalid_request',
      error: 'JSON-RPC "id" must be a string, finite number, or null',
    };
  }
  if (body.params !== undefined && !Array.isArray(body.params) && !isPlainObject(body.params)) {
    return {
      ok: false,
      code: 'invalid_request',
      error: 'JSON-RPC "params" must be an array or object when provided',
    };
  }

  const request: JsonRpcRequest = {
    jsonrpc: '2.0',
    method: body.method,
  };
  if (body.params !== undefined) {
    request.params = body.params;
  }
  if (body.id !== undefined) {
    request.id = body.id;
  }
  return { ok: true, request };
}

export type ParseJsonRpcPayloadResult =
  | { ok: true; kind: 'single'; request: JsonRpcRequest }
  | { ok: true; kind: 'batch'; requests: JsonRpcRequest[] }
  | {
      ok: false;
      code: 'invalid_request' | 'empty_batch' | 'batch_too_large';
      error: string;
    };

/**
 * Validates an already-parsed JSON value as either a single JSON-RPC 2.0 request object
 * or a bounded JSON-RPC 2.0 batch array.
 */
export function parseJsonRpcPayload(
  body: unknown,
  maxBatchSize: number = MAX_RPC_BATCH_SIZE,
): ParseJsonRpcPayloadResult {
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return {
        ok: false,
        code: 'empty_batch',
        error: 'JSON-RPC batch array must not be empty',
      };
    }
    if (body.length > maxBatchSize) {
      return {
        ok: false,
        code: 'batch_too_large',
        error: `JSON-RPC batch exceeds maximum of ${maxBatchSize} requests`,
      };
    }
    const requests: JsonRpcRequest[] = [];
    for (let i = 0; i < body.length; i += 1) {
      const parsed = parseJsonRpcRequest(body[i]);
      if (!parsed.ok) {
        return {
          ok: false,
          code: 'invalid_request',
          error: `Invalid JSON-RPC request at batch index ${i}: ${parsed.error}`,
        };
      }
      requests.push(parsed.request);
    }
    return { ok: true, kind: 'batch', requests };
  }

  const parsed = parseJsonRpcRequest(body);
  if (!parsed.ok) {
    return {
      ok: false,
      code: 'invalid_request',
      error: parsed.error,
    };
  }
  return { ok: true, kind: 'single', request: parsed.request };
}

/**
 * Constructs a standard JSON-RPC 2.0 error response payload.
 */
export function createRpcErrorResponse<TData = unknown>(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: TData,
): RpcErrorResponse<TData> {
  const error = data === undefined ? { code, message } : { code, message, data };
  return {
    jsonrpc: '2.0',
    error,
    id,
  };
}

/**
 * Checks whether a value is a canonical decimal string representing an unsigned 64-bit integer.
 */
export function isValidU64String(value: unknown): value is string {
  if (typeof value !== 'string' || !U64_DECIMAL_RE.test(value)) {
    return false;
  }
  const parsed = BigInt(value);
  return parsed >= 0n && parsed <= MAX_U64;
}

/**
 * Converts a safe integer `number`, `bigint`, or canonical decimal `string` to a validated
 * unsigned 64-bit decimal string. Throws a `RangeError` for unsafe numbers, negatives, or overflow.
 */
export function toSafeU64String(value: bigint | number | string): string {
  if (typeof value === 'bigint') {
    if (value < 0n || value > MAX_U64) {
      throw new RangeError(`u64 value out of range: ${value.toString()}`);
    }
    return value.toString(10);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`u64 number must be a non-negative safe integer: ${value}`);
    }
    return String(value);
  }
  if (!isValidU64String(value)) {
    throw new RangeError(`Invalid u64 decimal string: ${value}`);
  }
  return value;
}

/**
 * Parses a validated unsigned 64-bit integer from a `string`, `number`, or `bigint`.
 * Rejects numbers outside `Number.MAX_SAFE_INTEGER` to prevent silent precision loss.
 */
export function parseU64(value: bigint | number | string): bigint {
  return BigInt(toSafeU64String(value));
}
