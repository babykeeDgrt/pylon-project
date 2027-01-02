import {
  AUTH_MODES,
  BLOCKED_RPC_METHODS_NORMALIZED,
  MAX_RPC_ALLOWED_ORIGINS,
  MAX_RPC_BATCH_SIZE,
  MAX_U64,
  SHARED_RPC_ALLOWLIST,
  type AuthMode,
  type BlockedRpcMethod,
  type SharedRpcAllowedMethod,
} from './constants.js';
import {
  NODE_PLANS,
  NODE_STATUSES,
  SHARED_POOL_HEALTH_STATUSES,
  type JsonRpcId,
  type JsonRpcRequest,
  type NodePlan,
  type NodeStatus,
  type RpcErrorResponse,
  type SharedPoolHealthStatus,
} from './types.js';

const NODE_STATUS_SET: ReadonlySet<string> = new Set<string>(NODE_STATUSES);
const NODE_PLAN_SET: ReadonlySet<string> = new Set<string>(NODE_PLANS);
const AUTH_MODE_SET: ReadonlySet<string> = new Set<string>(AUTH_MODES);
const SHARED_POOL_HEALTH_STATUS_SET: ReadonlySet<string> = new Set<string>(
  SHARED_POOL_HEALTH_STATUSES,
);
const U64_DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;
const RPC_ORIGIN_SCHEME_RE = /^https?:\/\/[^/]/i;
const RPC_ORIGIN_FORBIDDEN_CHARS_RE = /[*?#\s@\\]/;

export type ValidateRpcAllowedOriginsResult =
  | { ok: true; origins: string[] }
  | { ok: false; error: string };

export type MatchRpcRequestOriginResult =
  | { allowed: true; echoOrigin: string; varyOrigin: boolean }
  | { allowed: false };

/**
 * Strips any trailing `'/'` characters in linear time without regex backtracking.
 */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Strictly normalizes a single RPC allowed origin string into canonical `scheme://host[:port]`.
 * Returns `null` if the value is empty, `null`, contains wildcards/query/hash/whitespace/userinfo/
 * backslashes, uses a non-`http(s)` scheme, includes a path, or ends with a trailing slash or colon.
 */
export function normalizeRpcAllowedOrigin(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'null') {
    return null;
  }
  if (RPC_ORIGIN_FORBIDDEN_CHARS_RE.test(trimmed)) {
    return null;
  }
  if (!RPC_ORIGIN_SCHEME_RE.test(trimmed)) {
    return null;
  }
  if (trimmed.endsWith('/') || trimmed.endsWith(':')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  if (parsed.hostname.length === 0 || parsed.origin === 'null' || parsed.origin.length === 0) {
    return null;
  }

  return parsed.origin;
}

/**
 * Validates and normalizes an array of RPC allowed origin strings.
 * `undefined` resolves to an empty array (allow any origin).
 * Deduplicates preserving order and enforces `MAX_RPC_ALLOWED_ORIGINS`.
 */
export function validateRpcAllowedOrigins(input: unknown): ValidateRpcAllowedOriginsResult {
  if (input === undefined) {
    return { ok: true, origins: [] };
  }
  if (!Array.isArray(input)) {
    return { ok: false, error: 'allowedOrigins must be an array of strings' };
  }

  const origins: string[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < input.length; i += 1) {
    const item: unknown = input[i];
    if (typeof item !== 'string') {
      return { ok: false, error: `allowedOrigins[${i}] must be a string` };
    }
    const normalized = normalizeRpcAllowedOrigin(item);
    if (normalized === null) {
      return {
        ok: false,
        error: `Invalid origin at index ${i}: must be an exact http(s)://host[:port] origin without wildcards, paths, query strings, fragments, userinfo, or trailing slashes`,
      };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      origins.push(normalized);
    }
  }

  if (origins.length > MAX_RPC_ALLOWED_ORIGINS) {
    return {
      ok: false,
      error: `allowedOrigins must contain at most ${MAX_RPC_ALLOWED_ORIGINS} unique origins`,
    };
  }

  return { ok: true, origins };
}

/**
 * Checks an incoming RPC request's `Origin` header against a key's allowed origins.
 * Empty `allowedOrigins` permits any request (including non-browser requests without `Origin`)
 * with wildcard `*`. Non-empty `allowedOrigins` requires a strict normalized exact match.
 */
export function matchRpcRequestOrigin(
  originHeader: string | undefined,
  allowedOrigins: readonly string[],
): MatchRpcRequestOriginResult {
  if (allowedOrigins.length === 0) {
    return { allowed: true, echoOrigin: '*', varyOrigin: false };
  }
  if (typeof originHeader !== 'string') {
    return { allowed: false };
  }
  const normalized = normalizeRpcAllowedOrigin(originHeader);
  if (normalized === null) {
    return { allowed: false };
  }
  if (allowedOrigins.includes(normalized)) {
    return { allowed: true, echoOrigin: normalized, varyOrigin: true };
  }
  return { allowed: false };
}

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
  return (
    typeof method === 'string' &&
    BLOCKED_RPC_METHODS_NORMALIZED.has(method.trim().toLowerCase())
  );
}

export function isSharedRpcAllowedMethod(method: unknown): method is SharedRpcAllowedMethod {
  return (
    typeof method === 'string' && SHARED_RPC_ALLOWLIST.has(method as SharedRpcAllowedMethod)
  );
}

export function isSharedPoolHealthStatus(value: unknown): value is SharedPoolHealthStatus {
  return typeof value === 'string' && SHARED_POOL_HEALTH_STATUS_SET.has(value);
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

export function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  if (value === null || typeof value === 'string') {
    return true;
  }
  return typeof value === 'number' && Number.isFinite(value);
}

export type ParseJsonRpcRequestResult =
  | { ok: true; request: JsonRpcRequest }
  | { ok: false; code: 'batch_not_allowed' | 'invalid_request'; error: string };

export type DuplicateJsonKeyMatch = {
  duplicateKey: string;
};

type JsonContainerFrame =
  | {
      kind: 'object';
      expect: 'key_or_end' | 'key' | 'colon' | 'value' | 'comma_or_end';
      keys: Set<string> | null;
    }
  | {
      kind: 'array';
      expect: 'value_or_end' | 'value' | 'comma_or_end';
    };

const CHAR_TAB = 0x09;
const CHAR_LF = 0x0a;
const CHAR_CR = 0x0d;
const CHAR_SPACE = 0x20;
const CHAR_QUOTE = 0x22;
const CHAR_PLUS = 0x2b;
const CHAR_COMMA = 0x2c;
const CHAR_MINUS = 0x2d;
const CHAR_DOT = 0x2e;
const CHAR_SLASH = 0x2f;
const CHAR_0 = 0x30;
const CHAR_9 = 0x39;
const CHAR_COLON = 0x3a;
const CHAR_E_UPPER = 0x45;
const CHAR_OPEN_BRACKET = 0x5b;
const CHAR_BACKSLASH = 0x5c;
const CHAR_CLOSE_BRACKET = 0x5d;
const CHAR_B = 0x62;
const CHAR_E_LOWER = 0x65;
const CHAR_F = 0x66;
const CHAR_N = 0x6e;
const CHAR_R = 0x72;
const CHAR_T = 0x74;
const CHAR_U = 0x75;
const CHAR_OPEN_BRACE = 0x7b;
const CHAR_CLOSE_BRACE = 0x7d;

function skipJsonWhitespace(raw: string, start: number, len: number): number {
  let pos = start;
  while (pos < len) {
    const ch = raw.charCodeAt(pos);
    if (ch !== CHAR_SPACE && ch !== CHAR_TAB && ch !== CHAR_LF && ch !== CHAR_CR) {
      break;
    }
    pos += 1;
  }
  return pos;
}

function hexDigitValue(code: number): number {
  if (code >= CHAR_0 && code <= CHAR_9) {
    return code - CHAR_0;
  }
  if (code >= 0x41 && code <= 0x46) {
    return code - 0x41 + 10;
  }
  if (code >= 0x61 && code <= 0x66) {
    return code - 0x61 + 10;
  }
  return -1;
}

function parseJsonString(
  raw: string,
  start: number,
  len: number,
  decode: boolean,
): { value: string | null; nextPos: number } | null {
  let pos = start + 1;
  let segmentStart = pos;
  let decoded: string | null = null;

  while (pos < len) {
    const ch = raw.charCodeAt(pos);
    if (ch === CHAR_QUOTE) {
      if (!decode) {
        return { value: null, nextPos: pos + 1 };
      }
      const value =
        decoded === null ? raw.slice(segmentStart, pos) : decoded + raw.slice(segmentStart, pos);
      return { value, nextPos: pos + 1 };
    }
    if (ch < 0x20) {
      return null;
    }
    if (ch !== CHAR_BACKSLASH) {
      pos += 1;
      continue;
    }
    if (pos + 1 >= len) {
      return null;
    }
    const esc = raw.charCodeAt(pos + 1);
    let replacement = '';
    let advance = 2;
    switch (esc) {
      case CHAR_QUOTE:
        replacement = '"';
        break;
      case CHAR_BACKSLASH:
        replacement = '\\';
        break;
      case CHAR_SLASH:
        replacement = '/';
        break;
      case CHAR_B:
        replacement = '\b';
        break;
      case CHAR_F:
        replacement = '\f';
        break;
      case CHAR_N:
        replacement = '\n';
        break;
      case CHAR_R:
        replacement = '\r';
        break;
      case CHAR_T:
        replacement = '\t';
        break;
      case CHAR_U: {
        if (pos + 5 >= len) {
          return null;
        }
        const h0 = hexDigitValue(raw.charCodeAt(pos + 2));
        const h1 = hexDigitValue(raw.charCodeAt(pos + 3));
        const h2 = hexDigitValue(raw.charCodeAt(pos + 4));
        const h3 = hexDigitValue(raw.charCodeAt(pos + 5));
        if (h0 === -1 || h1 === -1 || h2 === -1 || h3 === -1) {
          return null;
        }
        if (decode) {
          replacement = String.fromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
        }
        advance = 6;
        break;
      }
      default:
        return null;
    }
    if (decode) {
      const slice = raw.slice(segmentStart, pos);
      decoded = decoded === null ? slice + replacement : decoded + slice + replacement;
      segmentStart = pos + advance;
    }
    pos += advance;
  }

  return null;
}

function skipJsonNumber(raw: string, start: number, len: number): number {
  let pos = start;
  if (raw.charCodeAt(pos) === CHAR_MINUS) {
    pos += 1;
    if (pos >= len) {
      return -1;
    }
  }
  const firstDigit = raw.charCodeAt(pos);
  if (firstDigit === CHAR_0) {
    pos += 1;
  } else if (firstDigit >= CHAR_0 + 1 && firstDigit <= CHAR_9) {
    pos += 1;
    while (pos < len) {
      const d = raw.charCodeAt(pos);
      if (d < CHAR_0 || d > CHAR_9) {
        break;
      }
      pos += 1;
    }
  } else {
    return -1;
  }

  if (pos < len && raw.charCodeAt(pos) === CHAR_DOT) {
    pos += 1;
    if (pos >= len) {
      return -1;
    }
    const fracStart = raw.charCodeAt(pos);
    if (fracStart < CHAR_0 || fracStart > CHAR_9) {
      return -1;
    }
    pos += 1;
    while (pos < len) {
      const d = raw.charCodeAt(pos);
      if (d < CHAR_0 || d > CHAR_9) {
        break;
      }
      pos += 1;
    }
  }

  if (pos < len) {
    const exp = raw.charCodeAt(pos);
    if (exp === CHAR_E_LOWER || exp === CHAR_E_UPPER) {
      pos += 1;
      if (pos >= len) {
        return -1;
      }
      const sign = raw.charCodeAt(pos);
      if (sign === CHAR_PLUS || sign === CHAR_MINUS) {
        pos += 1;
        if (pos >= len) {
          return -1;
        }
      }
      const expDigit = raw.charCodeAt(pos);
      if (expDigit < CHAR_0 || expDigit > CHAR_9) {
        return -1;
      }
      pos += 1;
      while (pos < len) {
        const d = raw.charCodeAt(pos);
        if (d < CHAR_0 || d > CHAR_9) {
          break;
        }
        pos += 1;
      }
    }
  }

  return pos;
}

function skipJsonPrimitive(raw: string, pos: number, len: number): number {
  const ch = raw.charCodeAt(pos);
  if (ch === CHAR_QUOTE) {
    const parsed = parseJsonString(raw, pos, len, false);
    return parsed === null ? -1 : parsed.nextPos;
  }
  if (ch === CHAR_MINUS || (ch >= CHAR_0 && ch <= CHAR_9)) {
    return skipJsonNumber(raw, pos, len);
  }
  if (ch === CHAR_T && raw.startsWith('true', pos)) {
    return pos + 4;
  }
  if (ch === CHAR_F && raw.startsWith('false', pos)) {
    return pos + 5;
  }
  if (ch === CHAR_N && raw.startsWith('null', pos)) {
    return pos + 4;
  }
  return -1;
}

/**
 * Performs a strict single-pass RFC 8259 scan over raw JSON text to detect duplicate object keys
 * without parsing numbers (preserving full u64 precision). Decodes JSON string escapes (including
 * `\uXXXX` and surrogate pairs) so escaped equivalents are detected as duplicates.
 *
 * Returns `{ duplicateKey }` for the first duplicate key found in a syntactically valid JSON
 * document, or `null` when no duplicates exist or the input is malformed JSON (leaving syntax
 * rejection to `JSON.parse`).
 */
export function findDuplicateJsonKey(raw: string): DuplicateJsonKeyMatch | null {
  const len = raw.length;
  const stack: JsonContainerFrame[] = [];
  let pos = 0;
  let rootDone = false;
  let duplicateKey: string | null = null;

  const markContainerClosed = (): void => {
    if (stack.length === 0) {
      rootDone = true;
    } else {
      stack[stack.length - 1]!.expect = 'comma_or_end';
    }
  };

  while (pos < len) {
    pos = skipJsonWhitespace(raw, pos, len);
    if (pos >= len) {
      break;
    }

    const ch = raw.charCodeAt(pos);

    if (stack.length === 0) {
      if (rootDone) {
        return null;
      }
      if (ch === CHAR_OPEN_BRACE) {
        stack.push({
          kind: 'object',
          expect: 'key_or_end',
          keys: duplicateKey === null ? new Set<string>() : null,
        });
        pos += 1;
        continue;
      }
      if (ch === CHAR_OPEN_BRACKET) {
        stack.push({ kind: 'array', expect: 'value_or_end' });
        pos += 1;
        continue;
      }
      const nextPos = skipJsonPrimitive(raw, pos, len);
      if (nextPos === -1) {
        return null;
      }
      pos = nextPos;
      rootDone = true;
      continue;
    }

    const top = stack[stack.length - 1]!;

    if (top.kind === 'object') {
      if (top.expect === 'key_or_end' || top.expect === 'key') {
        if (top.expect === 'key_or_end' && ch === CHAR_CLOSE_BRACE) {
          stack.pop();
          markContainerClosed();
          pos += 1;
          continue;
        }
        if (ch !== CHAR_QUOTE) {
          return null;
        }
        const parsedKey = parseJsonString(raw, pos, len, top.keys !== null);
        if (parsedKey === null) {
          return null;
        }
        pos = parsedKey.nextPos;
        if (top.keys !== null && parsedKey.value !== null) {
          if (top.keys.has(parsedKey.value)) {
            duplicateKey = parsedKey.value;
            top.keys = null;
          } else {
            top.keys.add(parsedKey.value);
          }
        }
        top.expect = 'colon';
        continue;
      }

      if (top.expect === 'colon') {
        if (ch !== CHAR_COLON) {
          return null;
        }
        top.expect = 'value';
        pos += 1;
        continue;
      }

      if (top.expect === 'comma_or_end') {
        if (ch === CHAR_CLOSE_BRACE) {
          stack.pop();
          markContainerClosed();
          pos += 1;
          continue;
        }
        if (ch === CHAR_COMMA) {
          top.expect = 'key';
          pos += 1;
          continue;
        }
        return null;
      }
    } else if (top.expect === 'value_or_end') {
      if (ch === CHAR_CLOSE_BRACKET) {
        stack.pop();
        markContainerClosed();
        pos += 1;
        continue;
      }
    } else if (top.expect === 'comma_or_end') {
      if (ch === CHAR_CLOSE_BRACKET) {
        stack.pop();
        markContainerClosed();
        pos += 1;
        continue;
      }
      if (ch === CHAR_COMMA) {
        top.expect = 'value';
        pos += 1;
        continue;
      }
      return null;
    }

    if (ch === CHAR_OPEN_BRACE) {
      stack.push({
        kind: 'object',
        expect: 'key_or_end',
        keys: duplicateKey === null ? new Set<string>() : null,
      });
      pos += 1;
      continue;
    }
    if (ch === CHAR_OPEN_BRACKET) {
      stack.push({ kind: 'array', expect: 'value_or_end' });
      pos += 1;
      continue;
    }
    const nextPos = skipJsonPrimitive(raw, pos, len);
    if (nextPos === -1) {
      return null;
    }
    pos = nextPos;
    top.expect = 'comma_or_end';
  }

  if (!rootDone || stack.length !== 0) {
    return null;
  }

  return duplicateKey !== null ? { duplicateKey } : null;
}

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
