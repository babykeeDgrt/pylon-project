#!/usr/bin/env node
/**
 * Lightweight mock Parano1d node for CI and local testing (zero external deps).
 * Mirrors parano1d v2.1.0 RPC parity including:
 *   - JSON-RPC batch array handling (so proxy/gateway batch rejection is exercised)
 *   - All 10 allowlisted Clause contract RPC methods (lossless u64 via JSON.rawJSON)
 *   - Upstream status RPCs (getChainInfo, getPeerCount, getNodeStatus)
 *   - Wallet & native-intent RPCs (walletStatus, walletActiveAddress, walletGetBalance,
 *     prepareNativeIntent, submitTxIntent)
 *   - Blocked/denylisted stubs (paranoid_stop, paranoid_getBlockTemplate,
 *     paranoid_submitBlock, paranoid_getBalance) so gateway tests prove the gateway
 *     (not upstream) blocks them with 403.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const MOCK_ENABLED = process.env.PARANO1D_MOCK ?? '1';
if (MOCK_ENABLED === '0' || MOCK_ENABLED.toLowerCase() === 'false') {
  console.error('ERROR: mock-node.mjs requires PARANO1D_MOCK=1 (or unset).');
  process.exit(1);
}

const DATA_DIR = process.env.PARANO1D_DATA_DIR || '/data';
const RPC_LISTEN = process.env.PARANO1D_RPC_LISTEN || '0.0.0.0:9602';

function parseListen(value) {
  let host;
  let portStr;
  if (value.startsWith('[')) {
    const closeIdx = value.indexOf(']:');
    if (closeIdx === -1) {
      throw new Error(`Invalid PARANO1D_RPC_LISTEN: ${value}`);
    }
    host = value.slice(1, closeIdx);
    portStr = value.slice(closeIdx + 2);
  } else {
    const colonIdx = value.lastIndexOf(':');
    if (colonIdx === -1) {
      throw new Error(`Invalid PARANO1D_RPC_LISTEN: ${value}`);
    }
    host = value.slice(0, colonIdx);
    portStr = value.slice(colonIdx + 1);
  }
  const port = Number.parseInt(portStr, 10);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PARANO1D_RPC_LISTEN: ${value}`);
  }
  return { host, port };
}

function seedDataDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const mediaDir = path.join(dir, 'native-media');
  fs.mkdirSync(mediaDir, { recursive: true });

  const seedFiles = [
    {
      relPath: 'wallet.receipts',
      content: JSON.stringify({ format: 'mock-receipts', version: 1, entries: [] }) + '\n',
      mode: 0o600,
    },
    {
      relPath: 'wallet.labels',
      content: JSON.stringify({ labels: { dev: 'mock-contract-dev' } }) + '\n',
      mode: 0o600,
    },
    {
      relPath: 'wallet.history',
      content: JSON.stringify({ events: [] }) + '\n',
      mode: 0o600,
    },
    {
      relPath: 'wallet.native-pending',
      content: JSON.stringify({ pending: [] }) + '\n',
      mode: 0o600,
    },
    {
      relPath: 'peers.json',
      content: JSON.stringify({ peers: ['mock-peer-1', 'mock-peer-2', 'mock-peer-3', 'mock-peer-4'] }) + '\n',
      mode: 0o644,
    },
    {
      relPath: path.join('native-media', 'sample.txt'),
      content: 'parano1d mock native media sample\n',
      mode: 0o644,
    },
    {
      relPath: 'wallet.key',
      content: 'MOCK_SENSITIVE_WALLET_KEY_DO_NOT_EXPORT_BY_DEFAULT\n',
      mode: 0o600,
    },
    {
      relPath: 'p2p_identity.key',
      content: 'MOCK_SENSITIVE_P2P_IDENTITY_KEY_DO_NOT_EXPORT_BY_DEFAULT\n',
      mode: 0o600,
    },
  ];

  for (const file of seedFiles) {
    const target = path.join(dir, file.relPath);
    if (!fs.existsSync(target) && !fs.existsSync(`${target}.enc`)) {
      fs.writeFileSync(target, file.content, { encoding: 'utf8', mode: file.mode });
    }
  }
}

const U64_MAX = 18_446_744_073_709_551_615n;
const U64_DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;
const HEX_RE = /^(?:[0-9a-fA-F]{2})+$/;
const NOIDOBJ3_HEX = Buffer.from('NOIDOBJ3', 'ascii').toString('hex'); // 4e4f49444f424a33
const MOCK_TIP_HEIGHT = 12345;
const MOCK_BEST_HASH = '860e70453390bf8157fd61d0e140ba67b8c69c5a60d5bad19c6d2269adc6973f';
const MOCK_DIFFICULTY = '0000ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
const MOCK_PEER_COUNT = 4;
const MOCK_WALLET_ADDRESS = 'o1mock00000000000000000000000000000000000000000000000000000000';
const MOCK_BALANCE_MICRONOID = '250000000';

/**
 * Parses JSON while preserving any integer literal outside Number.MAX_SAFE_INTEGER
 * as a JSON.rawJSON token so u64 values round-trip losslessly over the wire.
 */
function parseJsonLossless(rawText) {
  return JSON.parse(rawText, (_key, value, context) => {
    if (
      typeof value === 'number' &&
      context &&
      typeof context.source === 'string' &&
      U64_DECIMAL_RE.test(context.source) &&
      !Number.isSafeInteger(value)
    ) {
      return JSON.rawJSON(context.source);
    }
    return value;
  });
}

function isRawJson(value) {
  return typeof JSON.isRawJSON === 'function' && JSON.isRawJSON(value);
}

function asRawU64(value, fieldName) {
  if (isRawJson(value)) {
    const raw = value.rawJSON;
    if (U64_DECIMAL_RE.test(raw) && BigInt(raw) <= U64_MAX) {
      return JSON.rawJSON(raw);
    }
    throw rpcInvalidParams(`Invalid u64 for ${fieldName}`);
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 0 && Number.isSafeInteger(value)) {
      return JSON.rawJSON(String(value));
    }
    throw rpcInvalidParams(`Invalid u64 for ${fieldName}`);
  }
  if (typeof value === 'string' && U64_DECIMAL_RE.test(value) && BigInt(value) <= U64_MAX) {
    return JSON.rawJSON(value);
  }
  throw rpcInvalidParams(`Invalid u64 for ${fieldName}`);
}

function rawU64ToBigInt(rawToken) {
  return BigInt(isRawJson(rawToken) ? rawToken.rawJSON : String(rawToken));
}

function rpcError(code, message) {
  const err = new Error(message);
  err.rpcCode = code;
  return err;
}

function rpcInvalidParams(message) {
  return rpcError(-32602, message);
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function deriveOpeningHex(seedInput) {
  const targetLen = 699 * 2; // 699 bytes = 1398 hex chars
  let hex = NOIDOBJ3_HEX;
  let counter = 0;
  while (hex.length < targetLen) {
    hex += sha256Hex(`${seedInput}:${counter}`);
    counter += 1;
  }
  return hex.slice(0, targetLen);
}

function deriveMockReceiptHex(tag, seedInput) {
  return sha256Hex(`${tag}:${seedInput}:0`) + sha256Hex(`${tag}:${seedInput}:1`);
}

function assertHex(value, fieldName) {
  if (typeof value !== 'string' || !HEX_RE.test(value)) {
    throw rpcInvalidParams(`${fieldName} must be a non-empty even-length hex string`);
  }
  return value.toLowerCase();
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isRawJson(value);
}

// In-memory mock contract object registry.
const objects = new Map();
let nextCreationId = 1n;

function getOrCreateObject(openingHex) {
  let entry = objects.get(openingHex);
  if (!entry) {
    entry = {
      opening_hex: openingHex,
      object_id: sha256Hex(openingHex),
      kind: 'custom_program',
      watched: false,
      definition: null,
      state: ['0', '0'],
      balance_micronoid: 0n,
      instances: [],
    };
    objects.set(openingHex, entry);
  }
  return entry;
}

const U64_POLICY_FIELDS = [
  'deadline_height',
  'max_fee_micronoid',
  'max_payout_micronoid',
  'min_retained_micronoid',
];

function sanitizeDefinition(def) {
  if (!isPlainObject(def)) {
    return def;
  }
  const copy = { ...def };
  for (const field of U64_POLICY_FIELDS) {
    if (copy[field] !== undefined) {
      copy[field] = asRawU64(copy[field], `definition.${field}`);
    }
  }
  return copy;
}

function handleRpcMethod(method, params) {
  switch (method) {
    case 'paranoid_getContractProtocol':
      return {
        tip_height: MOCK_TIP_HEIGHT,
        activation_height: 1000,
        active_at_next_block: true,
        runtime_available: true,
        next_block_time_seconds: Math.floor(Date.now() / 1000) + 60,
        abi_version: 3,
        instructions: 16,
        persistent_registers: 8,
        classes: [
          {
            name: 'custom_program',
            max_state_words: 2,
            max_program_len: 256,
            max_opening_bytes: 699,
            max_receipt_bytes: 1_110_624,
          },
        ],
      };

    case 'paranoid_createObject': {
      const spec = Array.isArray(params) ? params[0] : undefined;
      if (!isPlainObject(spec)) {
        throw rpcInvalidParams('paranoid_createObject expects [objectSpec]');
      }
      const kind = typeof spec.kind === 'string' ? spec.kind : 'custom_program';
      const definition = sanitizeDefinition(spec.definition ?? null);
      const openingHex = deriveOpeningHex(JSON.stringify(spec));
      const objectId = sha256Hex(openingHex);
      const entry = {
        opening_hex: openingHex,
        object_id: objectId,
        kind,
        watched: false,
        definition,
        state: Array.isArray(definition?.state) ? definition.state.map(String) : ['0', '0'],
        balance_micronoid: 0n,
        instances: [],
      };
      objects.set(openingHex, entry);
      return {
        opening_hex: openingHex,
        object_id: objectId,
        kind,
        abi_version: 3,
        definition,
      };
    }

    case 'paranoid_getObjectStatus': {
      const openingHex = assertHex(Array.isArray(params) ? params[0] : undefined, 'opening_hex');
      const entry = getOrCreateObject(openingHex);
      return {
        opening_hex: entry.opening_hex,
        object_id: entry.object_id,
        kind: entry.kind,
        watched: entry.watched,
        state: entry.state,
        balance_micronoid: JSON.rawJSON(entry.balance_micronoid.toString(10)),
        slot_count: entry.instances.length,
        active_instances: entry.instances.filter((i) => !i.terminal).length,
        tip_height: MOCK_TIP_HEIGHT,
        policy: entry.definition,
      };
    }

    case 'paranoid_getObjectInstances': {
      if (!Array.isArray(params)) {
        throw rpcInvalidParams('paranoid_getObjectInstances expects [opening_hex, from_slot?, limit?]');
      }
      const openingHex = assertHex(params[0], 'opening_hex');
      const fromSlot = params[1] === undefined ? 0 : Number(rawU64ToBigInt(asRawU64(params[1], 'from_slot')));
      const limit = params[2] === undefined ? 64 : Number(rawU64ToBigInt(asRawU64(params[2], 'limit')));
      if (!Number.isInteger(limit) || limit < 1 || limit > 256) {
        throw rpcInvalidParams('limit must be between 1 and 256');
      }
      const entry = getOrCreateObject(openingHex);
      const slice = entry.instances.slice(fromSlot, fromSlot + limit);
      return {
        opening_hex: entry.opening_hex,
        from_slot: fromSlot,
        limit,
        total_instances: entry.instances.length,
        instances: slice,
      };
    }

    case 'paranoid_verifyReceipt': {
      const receiptHex = assertHex(Array.isArray(params) ? params[0] : undefined, 'receipt_hex');
      return {
        valid: true,
        kind: 'payment',
        receipt_hex: receiptHex,
        receipt_sha256: sha256Hex(receiptHex),
        amount_micronoid: 1000,
        verified_at_height: MOCK_TIP_HEIGHT,
      };
    }

    case 'paranoid_verifyObjectReceipt': {
      const receiptHex = assertHex(Array.isArray(params) ? params[0] : undefined, 'receipt_hex');
      return {
        valid: true,
        kind: 'object',
        receipt_hex: receiptHex,
        receipt_sha256: sha256Hex(receiptHex),
        opening_hex: deriveOpeningHex(receiptHex),
        slot_index: 0,
        creation_id: 1,
        verified_at_height: MOCK_TIP_HEIGHT,
      };
    }

    case 'paranoid_walletWatchObject': {
      const openingHex = assertHex(Array.isArray(params) ? params[0] : undefined, 'opening_hex');
      const entry = getOrCreateObject(openingHex);
      entry.watched = true;
      return {
        opening_hex: entry.opening_hex,
        watched: true,
        slot_count: entry.instances.length,
      };
    }

    case 'paranoid_walletFundObject': {
      if (!Array.isArray(params) || params.length < 3) {
        throw rpcInvalidParams('paranoid_walletFundObject expects [opening_hex, deposit_u64, fee_u64, expected_sender?]');
      }
      const openingHex = assertHex(params[0], 'opening_hex');
      const depositRaw = asRawU64(params[1], 'deposit_u64');
      const feeRaw = asRawU64(params[2], 'fee_u64');
      const expectedSender = params[3] === undefined ? null : String(params[3]);
      const entry = getOrCreateObject(openingHex);

      const creationId = nextCreationId;
      nextCreationId += 1n;
      const slotIndex = entry.instances.length;
      const depositBig = rawU64ToBigInt(depositRaw);
      const txid = sha256Hex(`fund:${openingHex}:${creationId.toString(10)}:${depositRaw.rawJSON}`);
      const receiptHex = deriveMockReceiptHex('fund', txid);

      entry.balance_micronoid += depositBig;
      entry.instances.push({
        slot_index: slotIndex,
        creation_id: JSON.rawJSON(creationId.toString(10)),
        deposit_micronoid: depositRaw,
        fee_micronoid: feeRaw,
        expected_sender: expectedSender,
        txid,
        receipt_hex: receiptHex,
        terminal: false,
        height: MOCK_TIP_HEIGHT,
      });

      return {
        opening_hex: openingHex,
        txid,
        deposit_micronoid: depositRaw,
        fee_micronoid: feeRaw,
        expected_sender: expectedSender,
        slot_index: slotIndex,
        creation_id: JSON.rawJSON(creationId.toString(10)),
        receipt_hex: receiptHex,
        height: MOCK_TIP_HEIGHT,
      };
    }

    case 'paranoid_previewObjectCall': {
      const req = Array.isArray(params) ? params[0] : undefined;
      if (!isPlainObject(req)) {
        throw rpcInvalidParams('paranoid_previewObjectCall expects [callRequest]');
      }
      const openingHex = assertHex(req.opening_hex, 'opening_hex');
      const slotIndex = asRawU64(req.slot_index ?? 0, 'slot_index');
      const creationId = asRawU64(req.creation_id ?? 1, 'creation_id');
      const feeRaw = asRawU64(req.fee_micronoid ?? 0, 'fee_micronoid');
      const terminal = Boolean(req.terminal);

      let payout = null;
      if (req.payout !== null && req.payout !== undefined) {
        if (!isPlainObject(req.payout)) {
          throw rpcInvalidParams('payout must be null or an object');
        }
        payout = {
          address: String(req.payout.address ?? ''),
          amount_micronoid: asRawU64(req.payout.amount_micronoid ?? 0, 'payout.amount_micronoid'),
        };
      }

      const entry = getOrCreateObject(openingHex);
      const expectedTxid = sha256Hex(`preview:${openingHex}:${slotIndex.rawJSON}:${creationId.rawJSON}:${feeRaw.rawJSON}`);
      return {
        ok: true,
        opening_hex: openingHex,
        slot_index: slotIndex,
        creation_id: creationId,
        terminal,
        payout,
        fee_micronoid: feeRaw,
        expected_txid: expectedTxid,
        expected_call_height: MOCK_TIP_HEIGHT + 1,
        expected_authority: 'mock_authority',
        expected_recovery: false,
        next_state: entry.state,
      };
    }

    case 'paranoid_walletCallObject': {
      const req = Array.isArray(params) ? params[0] : undefined;
      if (!isPlainObject(req)) {
        throw rpcInvalidParams('paranoid_walletCallObject expects [callRequest]');
      }
      const openingHex = assertHex(req.opening_hex, 'opening_hex');
      const slotIndex = asRawU64(req.slot_index ?? 0, 'slot_index');
      const creationId = asRawU64(req.creation_id ?? 1, 'creation_id');
      const feeRaw = asRawU64(req.fee_micronoid ?? 0, 'fee_micronoid');
      const expectedCallHeight = asRawU64(req.expected_call_height ?? MOCK_TIP_HEIGHT + 1, 'expected_call_height');
      const terminal = Boolean(req.terminal);
      const expectedTxid = typeof req.expected_txid === 'string'
        ? req.expected_txid
        : sha256Hex(`call:${openingHex}:${slotIndex.rawJSON}:${creationId.rawJSON}:${feeRaw.rawJSON}`);

      let payout = null;
      if (req.payout !== null && req.payout !== undefined) {
        if (!isPlainObject(req.payout)) {
          throw rpcInvalidParams('payout must be null or an object');
        }
        payout = {
          address: String(req.payout.address ?? ''),
          amount_micronoid: asRawU64(req.payout.amount_micronoid ?? 0, 'payout.amount_micronoid'),
        };
      }

      const entry = getOrCreateObject(openingHex);
      const idx = Number(rawU64ToBigInt(slotIndex));
      if (entry.instances[idx]) {
        entry.instances[idx].terminal = terminal;
      }
      const receiptHex = deriveMockReceiptHex('call', expectedTxid);

      return {
        txid: expectedTxid,
        opening_hex: openingHex,
        slot_index: slotIndex,
        creation_id: creationId,
        terminal,
        payout,
        fee_micronoid: feeRaw,
        call_height: expectedCallHeight,
        expected_authority: typeof req.expected_authority === 'string' ? req.expected_authority : 'mock_authority',
        expected_recovery: Boolean(req.expected_recovery),
        receipt_hex: receiptHex,
        next_state: entry.state,
      };
    }

    // Upstream status RPCs (NOT in public gateway allowlist).
    case 'paranoid_getChainInfo':
      return {
        height: MOCK_TIP_HEIGHT,
        best_hash: MOCK_BEST_HASH,
        difficulty_target: MOCK_DIFFICULTY,
        active_slot_count: 1024,
        log_slots: 10,
        circulating_supply_micronoid: '2100000000000000',
      };

    case 'paranoid_getPeerCount':
      return MOCK_PEER_COUNT;

    case 'paranoid_getNodeStatus':
      return {
        synced: true,
        sync_stage: 'tip',
        mining: false,
        mining_ready: false,
        mining_confirmed_peers: MOCK_PEER_COUNT,
        mining_required_peers: 1,
        isolated_mining: false,
        backend: 'mock',
        available_threads: 1,
        worker_threads: 1,
      };

    // Wallet & native-intent RPCs matching parano1d v2.1.0 shapes.
    case 'paranoid_walletStatus':
      return {
        exists: true,
        address: MOCK_WALLET_ADDRESS,
        active_index: 0,
        balance_micronoid: JSON.rawJSON(MOCK_BALANCE_MICRONOID),
        balance_noid: 250.0,
        utxo_count: 1,
        address_count: 1,
      };

    case 'paranoid_walletActiveAddress':
      return {
        address: MOCK_WALLET_ADDRESS,
        key_index: 0,
        is_active: true,
      };

    case 'paranoid_walletGetBalance':
      return {
        balance_micronoid: JSON.rawJSON(MOCK_BALANCE_MICRONOID),
        balance_noid: 250.0,
        utxo_count: 1,
        pending_outbound_micronoid: 0,
        pending_incoming_micronoid: 0,
        spendable_micronoid: JSON.rawJSON(MOCK_BALANCE_MICRONOID),
        spendable_noid: 250.0,
      };

    case 'paranoid_prepareNativeIntent': {
      const intentInput = Array.isArray(params) ? params[0] : undefined;
      if (typeof intentInput !== 'string') {
        throw rpcInvalidParams('paranoid_prepareNativeIntent expects param 0 to be a string');
      }
      return {
        mock: true,
        intent_hex: sha256Hex(`intent:${intentInput}`),
        kind: 'native_intent',
        tx_hex: sha256Hex(`intent-tx:${intentInput}`),
      };
    }

    case 'paranoid_submitTxIntent': {
      const intentHex = Array.isArray(params) ? params[0] : undefined;
      if (typeof intentHex !== 'string') {
        throw rpcInvalidParams('paranoid_submitTxIntent expects param 0 to be a string');
      }
      return {
        txid: sha256Hex(`submit-intent:${intentHex}`),
        accepted: true,
        mock: true,
      };
    }

    // Intentionally present so gateway tests verify blocked/non-allowlisted methods are blocked with 403.
    case 'paranoid_stop':
      return { stopped: false, mock: true };

    case 'paranoid_getBlockTemplate':
      return {
        template_id: sha256Hex(`template:${MOCK_TIP_HEIGHT}`),
        height: MOCK_TIP_HEIGHT + 1,
        previous_hash: MOCK_BEST_HASH,
        difficulty_target: MOCK_DIFFICULTY,
        mock: true,
      };

    case 'paranoid_submitBlock':
      return { accepted: true, mock: true };

    case 'paranoid_getBalance':
      return {
        balance_micronoid: 100_000_000,
        confirmed_micronoid: 100_000_000,
        pending_micronoid: 0,
      };

    default:
      throw rpcError(-32601, `Method not found: ${method}`);
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  // Deliberately emit NO Access-Control-* headers to mirror real parano1d.
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function readRequestBody(req, maxBytes = 2_237_632) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function handleSingleRequest(body) {
  if (!isPlainObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return {
      jsonrpc: '2.0',
      error: { code: -32600, message: 'Invalid Request' },
      id: isPlainObject(body) && body.id !== undefined ? body.id : null,
    };
  }
  const id = body.id === undefined ? null : body.id;
  try {
    const result = handleRpcMethod(body.method, body.params);
    return {
      jsonrpc: '2.0',
      result,
      id,
    };
  } catch (err) {
    const code = typeof err?.rpcCode === 'number' ? err.rpcCode : -32603;
    const message = err instanceof Error ? err.message : 'Internal error';
    return {
      jsonrpc: '2.0',
      error: { code, message },
      id,
    };
  }
}

seedDataDir(DATA_DIR);
const { host, port } = parseListen(RPC_LISTEN);

const server = http.createServer(async (req, res) => {
  // Mirror real parano1d: reject CORS preflight OPTIONS with 403 and no CORS headers.
  if (req.method === 'OPTIONS') {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  const reqPath = (req.url || '/').split('?')[0];
  if (reqPath !== '/') {
    sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32600, message: 'Not Found' }, id: null });
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Method Not Allowed');
    return;
  }

  let rawBody;
  try {
    rawBody = await readRequestBody(req);
  } catch (err) {
    const status = err?.statusCode === 413 ? 413 : 400;
    sendJson(res, status, {
      jsonrpc: '2.0',
      error: { code: -32700, message: err instanceof Error ? err.message : 'Read error' },
      id: null,
    });
    return;
  }

  let parsed;
  try {
    parsed = parseJsonLossless(rawBody);
  } catch {
    sendJson(res, 400, {
      jsonrpc: '2.0',
      error: { code: -32700, message: 'Parse error' },
      id: null,
    });
    return;
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Invalid Request' },
        id: null,
      });
      return;
    }
    const responses = parsed.map((item) => handleSingleRequest(item));
    sendJson(res, 200, responses);
    return;
  }

  const response = handleSingleRequest(parsed);
  sendJson(res, 200, response);
});

server.listen(port, host, () => {
  console.log(`[mock-node] parano1d mock listening on http://${host}:${port} (data: ${DATA_DIR})`);
});

function shutdown(signal) {
  console.log(`[mock-node] Caught ${signal}; shutting down...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
