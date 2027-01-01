import { MAX_U64 } from '@noid-cloud/shared';

const UINT_RE = /^(?:0|[1-9][0-9]*)$/;
const SINT_RE = /^-?(?:0|[1-9][0-9]*)$/;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

/**
 * Skips ASCII JSON whitespace starting at `pos`.
 */
function skipWs(text: string, pos: number): number {
  let i = pos;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

/**
 * Finds the end index (exclusive) of a JSON string starting at `start` (which must point to `"`).
 */
function scanStringEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      i += 2;
      continue;
    }
    if (ch === 0x22 /* " */) {
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

/**
 * Finds the end index (exclusive) of any JSON value starting at `pos`.
 * Preserves verbatim raw slices so u64 integers are never converted to JS Number.
 */
function scanValueEnd(text: string, pos: number): number {
  const start = skipWs(text, pos);
  if (start >= text.length) return -1;
  const ch = text.charCodeAt(start);

  if (ch === 0x22 /* " */) {
    return scanStringEnd(text, start);
  }

  if (ch === 0x7b /* { */ || ch === 0x5b /* [ */) {
    const stack: number[] = [ch];
    let i = start + 1;
    while (i < text.length && stack.length > 0) {
      const c = text.charCodeAt(i);
      if (c === 0x22 /* " */) {
        const end = scanStringEnd(text, i);
        if (end < 0) return -1;
        i = end;
        continue;
      }
      if (c === 0x7b || c === 0x5b) {
        stack.push(c);
      } else if (c === 0x7d /* } */) {
        if (stack[stack.length - 1] !== 0x7b) return -1;
        stack.pop();
      } else if (c === 0x5d /* ] */) {
        if (stack[stack.length - 1] !== 0x5b) return -1;
        stack.pop();
      }
      i += 1;
    }
    return stack.length === 0 ? i : -1;
  }

  // Literal (true/false/null) or number
  let i = start;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (
      c === 0x2c /* , */ ||
      c === 0x7d /* } */ ||
      c === 0x5d /* ] */ ||
      c === 0x20 ||
      c === 0x09 ||
      c === 0x0a ||
      c === 0x0d
    ) {
      break;
    }
    i += 1;
  }
  return i > start ? i : -1;
}

/**
 * Extracts raw verbatim values for top-level keys of a JSON object string.
 * Returns `null` if `text` is not a JSON object.
 */
export function extractObjectFieldsRaw(text: string): Map<string, string> | null {
  const start = skipWs(text, 0);
  if (start >= text.length || text.charCodeAt(start) !== 0x7b /* { */) {
    return null;
  }
  const fields = new Map<string, string>();
  let i = skipWs(text, start + 1);
  if (i < text.length && text.charCodeAt(i) === 0x7d /* } */) {
    return fields;
  }
  while (i < text.length) {
    if (text.charCodeAt(i) !== 0x22 /* " */) {
      return null;
    }
    const keyEnd = scanStringEnd(text, i);
    if (keyEnd < 0) return null;
    let key: string;
    try {
      key = JSON.parse(text.slice(i, keyEnd)) as string;
    } catch {
      return null;
    }
    i = skipWs(text, keyEnd);
    if (i >= text.length || text.charCodeAt(i) !== 0x3a /* : */) {
      return null;
    }
    const valStart = skipWs(text, i + 1);
    const valEnd = scanValueEnd(text, valStart);
    if (valEnd < 0) return null;
    fields.set(key, text.slice(valStart, valEnd));
    i = skipWs(text, valEnd);
    if (i >= text.length) return null;
    const sep = text.charCodeAt(i);
    if (sep === 0x7d /* } */) {
      return fields;
    }
    if (sep !== 0x2c /* , */) {
      return null;
    }
    i = skipWs(text, i + 1);
  }
  return null;
}

/**
 * Extracts raw verbatim JSON slices for every element of a top-level JSON array.
 * Returns `null` if `text` is not a JSON array.
 */
export function extractArrayElementsRaw(text: string): string[] | null {
  const start = skipWs(text, 0);
  if (start >= text.length || text.charCodeAt(start) !== 0x5b /* [ */) {
    return null;
  }
  const elements: string[] = [];
  let i = skipWs(text, start + 1);
  if (i < text.length && text.charCodeAt(i) === 0x5d /* ] */) {
    return elements;
  }
  while (i < text.length) {
    const valStart = skipWs(text, i);
    const valEnd = scanValueEnd(text, valStart);
    if (valEnd < 0) return null;
    elements.push(text.slice(valStart, valEnd));
    i = skipWs(text, valEnd);
    if (i >= text.length) return null;
    const sep = text.charCodeAt(i);
    if (sep === 0x5d /* ] */) {
      return elements;
    }
    if (sep !== 0x2c /* , */) {
      return null;
    }
    i = skipWs(text, i + 1);
  }
  return null;
}

/**
 * Decodes a single raw JSON string token, returning `null` if it is not a string literal.
 */
export function parseRawString(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === 'null' || !trimmed.startsWith('"')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Reads a lossless unsigned 64-bit integer from a raw JSON token (either bare JSON number or string).
 * Never passes the value through JS `Number`.
 */
export function parseRawU64String(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  let candidate = raw.trim();
  if (candidate === 'null') return null;
  if (candidate.startsWith('"')) {
    const decoded = parseRawString(candidate);
    if (decoded === null) return null;
    candidate = decoded.trim();
  }
  if (!UINT_RE.test(candidate)) {
    return null;
  }
  try {
    const parsed = BigInt(candidate);
    if (parsed < 0n || parsed > MAX_U64) return null;
    return parsed.toString(10);
  } catch {
    return null;
  }
}

/**
 * Reads a non-negative safe JS integer (for heights/indices/timestamps that fit safely in Number).
 */
export function parseRawSafeInt(raw: string | undefined): number | null {
  const u64 = parseRawU64String(raw);
  if (u64 === null) return null;
  const big = BigInt(u64);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(big);
}

/**
 * Reads a signed safe JS integer (e.g., standard negative JSON-RPC error codes like -32000).
 */
export function parseRawSignedSafeInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const candidate = raw.trim();
  if (!SINT_RE.test(candidate)) return null;
  try {
    const big = BigInt(candidate);
    const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
    if (big < -maxSafe || big > maxSafe) return null;
    return Number(big);
  } catch {
    return null;
  }
}

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Quotes bare RFC 8259 JSON integer tokens outside `±Number.MAX_SAFE_INTEGER` (skipping string
 * literals, floats, exponents, and safe integers) so standard `JSON.parse()` / `res.json()` never
 * silently rounds Parano1d `u64` fields such as `creation_id: 9223372036855223350`.
 */
export function quoteUnsafeJsonIntegers(rawText: string): string {
  let out = '';
  let lastCopied = 0;
  let i = 0;

  while (i < rawText.length) {
    const ch = rawText.charCodeAt(i);
    // Skip string literals verbatim (handling backslash escapes).
    if (ch === 0x22 /* " */) {
      const end = scanStringEnd(rawText, i);
      if (end < 0) {
        break;
      }
      i = end;
      continue;
    }

    // Inspect bare JSON numeric tokens.
    if (ch === 0x2d /* - */ || (ch >= 0x30 /* 0 */ && ch <= 0x39 /* 9 */)) {
      let j = i + 1;
      let isFloat = false;
      while (j < rawText.length) {
        const c = rawText.charCodeAt(j);
        if (c >= 0x30 && c <= 0x39) {
          j += 1;
        } else if (
          c === 0x2e /* . */ ||
          c === 0x65 /* e */ ||
          c === 0x45 /* E */ ||
          c === 0x2b /* + */ ||
          c === 0x2d /* - */
        ) {
          isFloat = true;
          j += 1;
        } else {
          break;
        }
      }

      if (!isFloat && j - i >= 16) {
        const token = rawText.slice(i, j);
        if (SINT_RE.test(token)) {
          const big = BigInt(token);
          if (big > MAX_SAFE_BIGINT || big < -MAX_SAFE_BIGINT) {
            out += rawText.slice(lastCopied, i) + `"${token}"`;
            lastCopied = j;
          }
        }
      }
      i = j;
      continue;
    }

    i += 1;
  }

  return lastCopied === 0 ? rawText : out + rawText.slice(lastCopied);
}

/**
 * Reads a boolean from a raw JSON token.
 */
export function parseRawBoolean(raw: string | undefined): boolean | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  return null;
}

/**
 * Normalizes a 64-char hex hash to lowercase, or returns `null` if invalid.
 */
export function normalizeHexHash(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!HEX_64_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

/**
 * Looks up the first matching key from an object's raw field map.
 */
export function getFirstRawField(
  fields: Map<string, string>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = fields.get(key);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/**
 * Extracts raw `result` or `error` verbatim from a JSON-RPC 2.0 response envelope.
 */
export function extractJsonRpcEnvelopeRaw(bodyText: string):
  | { ok: true; resultRaw: string }
  | { ok: false; kind: 'rpc_error'; errorRaw: string; code: number | null; message: string }
  | { ok: false; kind: 'invalid_envelope'; message: string } {
  const fields = extractObjectFieldsRaw(bodyText);
  if (fields === null) {
    return { ok: false, kind: 'invalid_envelope', message: 'RPC response is not a JSON object' };
  }
  const errorRaw = fields.get('error');
  if (errorRaw !== undefined && errorRaw.trim() !== 'null') {
    const errFields = extractObjectFieldsRaw(errorRaw);
    const code = errFields ? parseRawSignedSafeInt(errFields.get('code')) : null;
    const message =
      (errFields ? parseRawString(errFields.get('message')) : null) ?? 'Upstream JSON-RPC error';
    return { ok: false, kind: 'rpc_error', errorRaw, code, message };
  }
  const resultRaw = fields.get('result');
  if (resultRaw === undefined) {
    return {
      ok: false,
      kind: 'invalid_envelope',
      message: 'RPC response missing both result and error fields',
    };
  }
  return { ok: true, resultRaw };
}
