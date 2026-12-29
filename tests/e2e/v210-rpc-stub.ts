import { createHash, randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Ephemeral, test-only in-memory HTTP server implementing verified `parano1d v2.1.0`
 * JSON-RPC 2.0 schemas for offline Playwright E2E tests.
 * Never imported by runtime application code.
 */

const MAX_RPC_BODY_BYTES = 2_237_632;
const MAX_CLIENT_REQUEST_BYTES = 32 * 1024;
const MAX_TX_INTENT_BYTES_GLOBAL = 303_495;
const MAX_U64 = 18_446_744_073_709_551_615n;
const MAX_SAFE_INT = BigInt(Number.MAX_SAFE_INTEGER);

const STUB_HEIGHT = 431_430;
const STUB_BEST_HASH = 'a'.repeat(64);
const STUB_STATE_ROOT = 'b'.repeat(64);
const STUB_CHAIN_ID = 'c'.repeat(64);
const STUB_EPOCH_ANCHOR = 'd'.repeat(64);
const STUB_DIFFICULTY_TARGET = `0000${'f'.repeat(60)}`;
const STUB_PARENT_HEADER_HEX = '10'.repeat(212); // 424 lowercase hex chars (212 bytes)
const OPERATION_MAGIC_HEX = '4e4f49444e543231'; // "NOIDNT21"
const TRADE_MAGIC_HEX = '4e4f4944544f3231'; // "NOIDTO21"

const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const EVEN_HEX_RE = /^(?:[0-9a-fA-F]{2})+$/;
const OWNER_RE = /^o1[a-z0-9]{6,126}$/;
const DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;

const VALID_CATALOG_KINDS = new Set(['markets', 'collections', 'nft_listings']);

class RpcStubError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcStubError';
    this.code = code;
    this.data = data;
  }
}

export interface RecordedStubRequest {
  rawBody: string;
  method: string | null;
}

export interface V210RpcStub {
  readonly url: string;
  readonly port: number;
  readonly requests: RecordedStubRequest[];
  close: () => Promise<void>;
}

function isLosslessU64Token(value: unknown, sentinelPrefix: string): string | null {
  if (typeof value !== 'string' || !value.startsWith(sentinelPrefix)) {
    return null;
  }
  const digits = value.slice(sentinelPrefix.length);
  return DECIMAL_RE.test(digits) ? digits : null;
}

function parseJsonWithLosslessU64(rawText: string, sentinelPrefix: string): unknown {
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < rawText.length) {
    const ch = rawText[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch >= '0' && ch <= '9') {
      let end = i;
      while (end < rawText.length && rawText[end]! >= '0' && rawText[end]! <= '9') {
        end += 1;
      }
      const nextCh = rawText[end];
      const isPlainInteger = nextCh !== '.' && nextCh !== 'e' && nextCh !== 'E';
      const digits = rawText.slice(i, end);
      const prevCh = out.length > 0 ? out[out.length - 1] : '';
      if (isPlainInteger && prevCh !== '-' && digits.length >= 16) {
        const parsedBig = BigInt(digits);
        if (parsedBig > MAX_SAFE_INT) {
          out += JSON.stringify(`${sentinelPrefix}${digits}`);
          i = end;
          continue;
        }
      }
      out += digits;
      i = end;
      continue;
    }

    out += ch;
    i += 1;
  }

  return JSON.parse(out);
}

function stringifyWithLosslessU64(value: unknown, sentinelPrefix: string): string {
  const json = JSON.stringify(value);
  const escapedPrefix = sentinelPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tokenRe = new RegExp(`"${escapedPrefix}(0|[1-9][0-9]*)"`, 'g');
  return json.replace(tokenRe, '$1');
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertExactKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!(key in obj)) {
      throw new RpcStubError(-32602, `Missing required field: ${key}`);
    }
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new RpcStubError(-32602, `Unknown field: ${key}`);
    }
  }
}

function requireOwner(value: unknown): string {
  if (typeof value !== 'string') {
    throw new RpcStubError(-32602, 'Expected owner address string');
  }
  if (!OWNER_RE.test(value)) {
    throw new RpcStubError(-32000, 'Invalid o1 owner address');
  }
  return value;
}

function requireDigest64(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new RpcStubError(-32602, `Expected ${label} hex string`);
  }
  if (!HEX64_RE.test(value)) {
    throw new RpcStubError(-32000, `Expected 64-character hex string for ${label}`);
  }
  return value.toLowerCase();
}

function requireAmountString(value: unknown, label: string, positive = false): string {
  if (typeof value !== 'string') {
    throw new RpcStubError(-32602, `Expected decimal integer string for ${label}`);
  }
  if (!DECIMAL_RE.test(value)) {
    throw new RpcStubError(-32000, `Invalid canonical decimal integer string for ${label}`);
  }
  const parsed = BigInt(value);
  if (parsed > MAX_U64) {
    throw new RpcStubError(-32000, `${label} exceeds u64::MAX`);
  }
  if (positive && parsed === 0n) {
    throw new RpcStubError(-32000, `${label} must be positive`);
  }
  return value;
}

function requireU64Value(
  value: unknown,
  label: string,
  sentinelPrefix: string,
): number | string {
  const lossless = isLosslessU64Token(value, sentinelPrefix);
  if (lossless !== null) {
    const parsed = BigInt(lossless);
    if (parsed > MAX_U64) {
      throw new RpcStubError(-32602, `${label} exceeds u64::MAX`);
    }
    // Preserve sentinel string so stringifyWithLosslessU64 restores bare integer digits.
    return value as string;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new RpcStubError(-32602, `Invalid u64 integer for ${label}`);
  }
  return value;
}

function requireU16Value(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new RpcStubError(-32602, `Invalid u16 integer for ${label}`);
  }
  return value;
}

function validateNativeWalletRequest(
  raw: unknown,
  sentinelPrefix: string,
): { canonical: Record<string, unknown>; intentKind: 'operation' | 'trade'; validUntil: number | string | null; assetId: string | null; collectionId: string | null; serial: string | null; minimumOutput: string | null } {
  if (!isPlainObject(raw) || typeof raw.action !== 'string') {
    throw new RpcStubError(-32602, 'Expected NativeWalletRequest object with action tag');
  }

  let canonical: Record<string, unknown>;
  let intentKind: 'operation' | 'trade' = 'operation';
  let validUntil: number | string | null = null;
  let assetId: string | null = null;
  let collectionId: string | null = null;
  let serial: string | null = null;
  let minimumOutput: string | null = null;

  switch (raw.action) {
    case 'transfer_token':
      assertExactKeys(raw, ['action', 'asset_id', 'units', 'recipient']);
      assetId = requireDigest64(raw.asset_id, 'asset_id');
      canonical = {
        action: 'transfer_token',
        asset_id: assetId,
        units: requireAmountString(raw.units, 'units', true),
        recipient: requireOwner(raw.recipient),
      };
      break;
    case 'burn_token':
      assertExactKeys(raw, ['action', 'asset_id', 'units']);
      assetId = requireDigest64(raw.asset_id, 'asset_id');
      canonical = {
        action: 'burn_token',
        asset_id: assetId,
        units: requireAmountString(raw.units, 'units', true),
      };
      break;
    case 'trade': {
      assertExactKeys(raw, [
        'action',
        'asset_id',
        'buy',
        'gross_input',
        'minimum_output',
        'slippage_bps',
        'valid_until',
      ]);
      if (typeof raw.buy !== 'boolean') {
        throw new RpcStubError(-32602, 'Expected boolean for buy');
      }
      assetId = requireDigest64(raw.asset_id, 'asset_id');
      minimumOutput =
        raw.minimum_output === null ? null : requireAmountString(raw.minimum_output, 'minimum_output');
      const slippageBps = raw.slippage_bps === null ? null : requireU16Value(raw.slippage_bps, 'slippage_bps');
      if (slippageBps !== null && slippageBps >= 10_000) {
        throw new RpcStubError(-32000, 'slippage_bps must be strictly less than 10000');
      }
      validUntil =
        raw.valid_until === null ? null : requireU64Value(raw.valid_until, 'valid_until', sentinelPrefix);
      intentKind = 'trade';
      canonical = {
        action: 'trade',
        asset_id: assetId,
        buy: raw.buy,
        gross_input: requireAmountString(raw.gross_input, 'gross_input', true),
        minimum_output: minimumOutput,
        slippage_bps: slippageBps,
        valid_until: validUntil,
      };
      break;
    }
    case 'create_token':
      assertExactKeys(raw, ['action', 'whole_tokens', 'metadata_hash'], ['initial_buy_units']);
      canonical = {
        action: 'create_token',
        whole_tokens: requireAmountString(raw.whole_tokens, 'whole_tokens', true),
        metadata_hash: requireDigest64(raw.metadata_hash, 'metadata_hash'),
      };
      if (raw.initial_buy_units !== undefined) {
        canonical.initial_buy_units = requireAmountString(raw.initial_buy_units, 'initial_buy_units');
      }
      break;
    case 'create_collection':
      assertExactKeys(raw, ['action', 'maximum_items', 'metadata_hash']);
      canonical = {
        action: 'create_collection',
        maximum_items: requireAmountString(raw.maximum_items, 'maximum_items', true),
        metadata_hash: requireDigest64(raw.metadata_hash, 'metadata_hash'),
      };
      break;
    case 'mint_nft':
      assertExactKeys(raw, ['action', 'collection_id', 'metadata_hash']);
      collectionId = requireDigest64(raw.collection_id, 'collection_id');
      canonical = {
        action: 'mint_nft',
        collection_id: collectionId,
        metadata_hash: requireDigest64(raw.metadata_hash, 'metadata_hash'),
      };
      break;
    case 'mint_nfts': {
      assertExactKeys(raw, ['action', 'collection_id', 'metadata_hashes']);
      collectionId = requireDigest64(raw.collection_id, 'collection_id');
      if (!Array.isArray(raw.metadata_hashes) || raw.metadata_hashes.length < 1 || raw.metadata_hashes.length > 128) {
        throw new RpcStubError(-32000, 'metadata_hashes length must be 1..=128');
      }
      canonical = {
        action: 'mint_nfts',
        collection_id: collectionId,
        metadata_hashes: raw.metadata_hashes.map((entry, idx) =>
          requireDigest64(entry, `metadata_hashes[${idx}]`),
        ),
      };
      break;
    }
    case 'transfer_nft':
      assertExactKeys(raw, ['action', 'collection_id', 'serial', 'recipient']);
      collectionId = requireDigest64(raw.collection_id, 'collection_id');
      serial = requireAmountString(raw.serial, 'serial', true);
      canonical = {
        action: 'transfer_nft',
        collection_id: collectionId,
        serial,
        recipient: requireOwner(raw.recipient),
      };
      break;
    case 'burn_nft':
      assertExactKeys(raw, ['action', 'collection_id', 'serial']);
      collectionId = requireDigest64(raw.collection_id, 'collection_id');
      serial = requireAmountString(raw.serial, 'serial', true);
      canonical = {
        action: 'burn_nft',
        collection_id: collectionId,
        serial,
      };
      break;
    case 'list_nft':
      assertExactKeys(raw, ['action', 'collection_id', 'serial', 'ask_micronoid', 'expiry_height']);
      collectionId = requireDigest64(raw.collection_id, 'collection_id');
      serial = requireAmountString(raw.serial, 'serial', true);
      canonical = {
        action: 'list_nft',
        collection_id: collectionId,
        serial,
        ask_micronoid: requireAmountString(raw.ask_micronoid, 'ask_micronoid', true),
        expiry_height: requireU64Value(raw.expiry_height, 'expiry_height', sentinelPrefix),
      };
      break;
    case 'buy_nft':
      assertExactKeys(raw, ['action', 'collection_id', 'serial', 'maximum_ask_micronoid']);
      collectionId = requireDigest64(raw.collection_id, 'collection_id');
      serial = requireAmountString(raw.serial, 'serial', true);
      canonical = {
        action: 'buy_nft',
        collection_id: collectionId,
        serial,
        maximum_ask_micronoid: requireAmountString(
          raw.maximum_ask_micronoid,
          'maximum_ask_micronoid',
          true,
        ),
      };
      break;
    case 'cancel_listing':
      assertExactKeys(raw, ['action', 'collection_id', 'serial']);
      collectionId = requireDigest64(raw.collection_id, 'collection_id');
      serial = requireAmountString(raw.serial, 'serial', true);
      canonical = {
        action: 'cancel_listing',
        collection_id: collectionId,
        serial,
      };
      break;
    default:
      throw new RpcStubError(-32602, `Unsupported native wallet action: ${raw.action}`);
  }

  const encodedBytes = Buffer.byteLength(stringifyWithLosslessU64(canonical, sentinelPrefix), 'utf8');
  if (encodedBytes > MAX_CLIENT_REQUEST_BYTES) {
    throw new RpcStubError(-32000, 'Native request exceeds 32 KiB limit');
  }

  return { canonical, intentKind, validUntil, assetId, collectionId, serial, minimumOutput };
}

function handleRpcMethod(method: string, rawParams: unknown, sentinelPrefix: string): unknown {
  const params = rawParams === undefined ? [] : rawParams;
  if (!Array.isArray(params)) {
    throw new RpcStubError(-32602, 'Invalid params: expected positional array');
  }

  switch (method) {
    case 'paranoid_getChainInfo': {
      if (params.length !== 0) {
        throw new RpcStubError(-32602, 'Invalid params: expected []');
      }
      return {
        height: STUB_HEIGHT,
        best_hash: STUB_BEST_HASH,
        difficulty_target: STUB_DIFFICULTY_TARGET,
        active_slot_count: 1024,
        log_slots: 10,
        circulating_supply_micronoid: '250000000000000',
      };
    }

    case 'paranoid_getPeerCount': {
      if (params.length !== 0) {
        throw new RpcStubError(-32602, 'Invalid params: expected []');
      }
      return 4;
    }

    case 'paranoid_getNodeStatus': {
      if (params.length !== 0) {
        throw new RpcStubError(-32602, 'Invalid params: expected []');
      }
      return {
        testnet: false,
        synced: true,
        sync_stage: 'tip',
        mining: false,
        mining_ready: false,
        mining_confirmed_peers: 4,
        mining_required_peers: 1,
        isolated_mining: false,
        backend: 'pclmul',
        available_threads: 4,
        worker_threads: 4,
        p2p_healthy: true,
        p2p_heartbeat_age_ms: 120,
        p2p_connected_peers: 4,
        p2p_dispatchable_peers: 4,
        p2p_relay_reservations: 1,
        p2p_control_queue: 0,
        p2p_header_queue: 0,
        p2p_data_queue: 0,
        p2p_pending_requests: 0,
      };
    }

    case 'paranoid_getContractProtocol': {
      if (params.length !== 0) {
        throw new RpcStubError(-32602, 'Invalid params: expected []');
      }
      return {
        tip_height: STUB_HEIGHT,
        activation_height: 279_370,
        active_at_next_block: true,
        runtime_available: true,
        next_block_time_seconds: 10,
        abi_version: 3,
        instructions: 16,
        persistent_registers: 2,
        classes: [
          { class: 'small', pages: 1, live_inputs: 4, contract_calls: 1 },
          { class: 'large', pages: 4, live_inputs: 16, contract_calls: 4 },
          { class: 'native', pages: 2, live_inputs: 8, contract_calls: 2 },
        ],
      };
    }

    case 'paranoid_getNativeProtocol': {
      if (params.length !== 0) {
        throw new RpcStubError(-32602, 'Invalid params: expected []');
      }
      return {
        tip_height: STUB_HEIGHT,
        activation_height: 279_370,
        active_at_next_block: true,
        runtime_available: true,
        initial_creator_purchase: true,
        nft_batch_limit: 128,
        token_decimals: 6,
        minimum_launch_whole_tokens: '1',
        maximum_launch_whole_tokens: '1000000000',
        minimum_backing_micronoid_per_whole_token: '1000',
        pages: 2,
        headers: 1,
        actions: 8,
        markets: 1,
        trade_policies: 4,
        trade_funding_inputs: 4,
      };
    }

    case 'paranoid_getNativeCatalog': {
      if (params.length !== 3) {
        throw new RpcStubError(-32602, 'Invalid params: expected [kind, cursor | null, limit]');
      }
      const [kind, cursor, limit] = params;
      if (typeof kind !== 'string' || !VALID_CATALOG_KINDS.has(kind)) {
        throw new RpcStubError(-32602, 'Invalid NativeCatalogKind');
      }
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0) {
        throw new RpcStubError(-32602, 'Invalid limit: expected unsigned integer');
      }
      if (limit < 1 || limit > 64) {
        throw new RpcStubError(-32000, 'native catalogue page limit must be 1..=64');
      }
      if (cursor !== null) {
        if (!isPlainObject(cursor)) {
          throw new RpcStubError(-32602, 'Invalid cursor: expected NativeCatalogCursor or null');
        }
        assertExactKeys(cursor, ['kind', 'height', 'block_hash', 'after_key']);
        if (cursor.kind !== kind) {
          throw new RpcStubError(-32000, 'native catalogue cursor binding');
        }
        requireDigest64(cursor.block_hash, 'cursor.block_hash');
        if (
          typeof cursor.after_key !== 'string' ||
          cursor.after_key.length > 84 ||
          (cursor.after_key.length > 0 && !EVEN_HEX_RE.test(cursor.after_key))
        ) {
          throw new RpcStubError(-32000, 'invalid native catalogue cursor key');
        }
      }
      return {
        kind,
        height: STUB_HEIGHT,
        block_hash: STUB_BEST_HASH,
        state_root: STUB_STATE_ROOT,
        scanned: 0,
        items: [],
        next: null,
      };
    }

    case 'paranoid_prepareNativeIntent': {
      if (params.length !== 3) {
        throw new RpcStubError(
          -32602,
          'Invalid params: expected [owner, canonicalNativeRequest, expectedParentHash | null]',
        );
      }
      const [ownerRaw, requestRaw, expectedParentRaw] = params;
      const owner = requireOwner(ownerRaw);
      const expectedParentHash =
        expectedParentRaw === null ? null : requireDigest64(expectedParentRaw, 'expected_parent_hash');
      if (expectedParentHash !== null && expectedParentHash !== STUB_BEST_HASH) {
        throw new RpcStubError(-32041, 'native planning State changed; prepare the operation again', {
          height: STUB_HEIGHT,
          block_hash: STUB_BEST_HASH,
        });
      }

      const validated = validateNativeWalletRequest(requestRaw, sentinelPrefix);
      const canonicalJson = stringifyWithLosslessU64(validated.canonical, sentinelPrefix);
      const planId = sha256Hex(`plan:${STUB_BEST_HASH}:${owner}:${canonicalJson}`);
      const intentId = sha256Hex(`intent:${planId}`);
      const magic = validated.intentKind === 'trade' ? TRADE_MAGIC_HEX : OPERATION_MAGIC_HEX;
      const unsignedIntentHex = `${magic}${intentId}`;

      return {
        schema_version: 1,
        plan_id: planId,
        intent_id: intentId,
        owner,
        candidate_height: STUB_HEIGHT + 1,
        parent_header_hex: STUB_PARENT_HEADER_HEX,
        chain_id: STUB_CHAIN_ID,
        epoch_anchor: STUB_EPOCH_ANCHOR,
        owner_authorization_version: 4,
        intent_kind: validated.intentKind,
        unsigned_intent_hex: unsignedIntentHex,
        review: {
          parent_hash: STUB_BEST_HASH,
          state_root: STUB_STATE_ROOT,
          request: validated.canonical,
          fee_micronoid: '1000',
          fee_limit_micronoid: null,
          noid_debit_micronoid: '1000',
          noid_credit_micronoid: '0',
          reserve_deposit_micronoid: null,
          initial_buy_cost_micronoid: null,
          redemption_micronoid: null,
          quoted_output: null,
          minimum_output: validated.minimumOutput,
          valid_until: validated.validUntil,
          asset_id: validated.assetId,
          collection_id: validated.collectionId,
          serial: validated.serial,
          last_serial: null,
          input_count: 1,
          output_count: 2,
          pending_quote: null,
        },
      };
    }

    case 'paranoid_submitTxIntent': {
      if (params.length !== 1) {
        throw new RpcStubError(-32602, 'Invalid params: expected [hex_str]');
      }
      const rawHex = params[0];
      if (typeof rawHex !== 'string') {
        throw new RpcStubError(-32602, 'Invalid params: hex_str must be a string');
      }
      const stripped = rawHex.startsWith('0x') || rawHex.startsWith('0X') ? rawHex.slice(2) : rawHex;
      if (stripped.length === 0 || !EVEN_HEX_RE.test(stripped)) {
        throw new RpcStubError(-32000, 'Invalid tx intent hex encoding');
      }
      const decodedBytes = Buffer.from(stripped, 'hex');
      if (decodedBytes.length > MAX_TX_INTENT_BYTES_GLOBAL) {
        throw new RpcStubError(
          -32000,
          `tx intent exceeds maximum size of ${MAX_TX_INTENT_BYTES_GLOBAL} bytes`,
        );
      }
      // Real v2.1.0 returns the bare 64-character lowercase hex logical txid string.
      return sha256Hex(decodedBytes);
    }

    default:
      throw new RpcStubError(-32601, 'Method not found');
  }
}

function makeErrorResponse(id: unknown, code: number, message: string, data?: unknown) {
  const safeId =
    typeof id === 'string' || typeof id === 'number' || id === null ? id : null;
  return {
    jsonrpc: '2.0',
    id: safeId,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function processSingleRequest(
  item: unknown,
  rawBody: string,
  sentinelPrefix: string,
  requests: RecordedStubRequest[],
) {
  if (!isPlainObject(item)) {
    return makeErrorResponse(null, -32600, 'Invalid Request');
  }
  const id = 'id' in item ? item.id : null;
  if (
    item.jsonrpc !== '2.0' ||
    typeof item.method !== 'string' ||
    item.method.length === 0 ||
    (id !== null && typeof id !== 'string' && typeof id !== 'number')
  ) {
    return makeErrorResponse(id, -32600, 'Invalid Request');
  }
  requests.push({ rawBody, method: item.method });

  try {
    const result = handleRpcMethod(item.method, item.params, sentinelPrefix);
    return {
      jsonrpc: '2.0',
      id,
      result,
    };
  } catch (err) {
    if (err instanceof RpcStubError) {
      return makeErrorResponse(id, err.code, err.message, err.data);
    }
    return makeErrorResponse(id, -32603, 'Internal error');
  }
}

async function readBoundedBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_RPC_BODY_BYTES) {
      return null;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, statusCode: number, body: string): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(body);
}

/**
 * Starts the ephemeral `parano1d v2.1.0` JSON-RPC stub on `127.0.0.1:0`.
 */
export async function startV210RpcStub(): Promise<V210RpcStub> {
  const requests: RecordedStubRequest[] = [];

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, JSON.stringify(makeErrorResponse(null, -32600, 'Only POST is supported')));
      return;
    }

    const rawBody = await readBoundedBody(req);
    if (rawBody === null) {
      sendJson(
        res,
        413,
        JSON.stringify(makeErrorResponse(null, -32600, `Request exceeds ${MAX_RPC_BODY_BYTES} bytes`)),
      );
      return;
    }

    const sentinelPrefix = `__PYLON_U64_${randomBytes(6).toString('hex')}__:`;
    let parsed: unknown;
    try {
      parsed = parseJsonWithLosslessU64(rawBody, sentinelPrefix);
    } catch {
      sendJson(res, 200, JSON.stringify(makeErrorResponse(null, -32700, 'Parse error')));
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        sendJson(res, 200, JSON.stringify(makeErrorResponse(null, -32600, 'Invalid Request')));
        return;
      }
      const batchResult = parsed.map((entry) =>
        processSingleRequest(entry, rawBody, sentinelPrefix, requests),
      );
      sendJson(res, 200, stringifyWithLosslessU64(batchResult, sentinelPrefix));
      return;
    }

    const singleResult = processSingleRequest(parsed, rawBody, sentinelPrefix, requests);
    sendJson(res, 200, stringifyWithLosslessU64(singleResult, sentinelPrefix));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const url = `http://127.0.0.1:${port}/`;

  return {
    url,
    port,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      }),
  };
}

