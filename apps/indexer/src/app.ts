import { createHash } from 'node:crypto';
import { MAX_RPC_BODY_BYTES } from '@noid-cloud/shared';
import { Hono, type Context } from 'hono';
import type { IndexerConfig } from './config.js';
import { extractObjectFieldsRaw, normalizeHexHash, parseRawSafeInt, parseRawString } from './raw-json.js';
import { RpcError, type Parano1dRpcClient } from './rpc-client.js';
import type { BlockRow, IndexerStore, TxRow } from './store.js';

const UINT_PARAM_RE = /^(?:0|[1-9][0-9]*)$/;
const HEX_EVEN_RE = /^(?:[0-9a-fA-F]{2})+$/;

export interface IndexerAppOptions {
  store: IndexerStore;
  rpc: Parano1dRpcClient;
  config: IndexerConfig;
  now?: () => Date;
}

function escapeJsonString(value: string): string {
  return JSON.stringify(value);
}

function formatNullableString(value: string | null | undefined): string {
  return value === null || value === undefined ? 'null' : escapeJsonString(value);
}

function formatNullableNumber(value: number | null | undefined): string {
  return value === null || value === undefined ? 'null' : String(value);
}

/**
 * Formats a canonical header proof metadata object as raw JSON text.
 */
function headerProofJson(block: BlockRow): string {
  return `{` +
    `"height":${block.height},` +
    `"hash":${escapeJsonString(block.hash)},` +
    `"parent_hash":${escapeJsonString(block.parent_hash)},` +
    `"timestamp_unix":${formatNullableNumber(block.timestamp_unix)},` +
    `"state_root":${formatNullableString(block.state_root)},` +
    `"history_terminal":${formatNullableString(block.history_terminal)},` +
    `"canonical":${block.canonical === 1},` +
    `"finalized":${block.finalized === 1}` +
    `}`;
}

function computePrunedEstimate(
  height: number,
  nodeHighestTip: number | null,
  retentionWindow: number,
): boolean {
  if (nodeHighestTip === null) return false;
  return nodeHighestTip - height >= retentionWindow;
}

function jsonRaw(c: Context, body: string, status: number = 200): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function safeRawJsonValue(raw: string | null | undefined): string {
  if (!raw) return 'null';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 'null';
  return trimmed;
}

function parseLimit(raw: string | undefined, defaultLimit: number = 25): number {
  if (!raw) return defaultLimit;
  if (!UINT_PARAM_RE.test(raw.trim())) return defaultLimit;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) return 1;
  return Math.min(n, 100);
}

function formatTxJson(tx: TxRow): string {
  return `{` +
    `"txid":${escapeJsonString(tx.txid)},` +
    `"block_hash":${escapeJsonString(tx.block_hash)},` +
    `"block_height":${tx.block_height},` +
    `"tx_index":${tx.tx_index},` +
    `"contract_kind":${formatNullableString(tx.contract_kind)},` +
    `"fee_micronoid":${formatNullableString(tx.fee_micronoid)},` +
    `"canonical":${tx.canonical === 1},` +
    `"finalized":${tx.finalized === 1},` +
    `"raw_json":${safeRawJsonValue(tx.raw_json)},` +
    `"indexed_at":${escapeJsonString(tx.indexed_at)}` +
    `}`;
}

function formatBlockSummaryJson(block: BlockRow, nodeHighestTip: number | null, retentionWindow: number): string {
  const pruned = computePrunedEstimate(block.height, nodeHighestTip, retentionWindow);
  return `{` +
    `"height":${block.height},` +
    `"hash":${escapeJsonString(block.hash)},` +
    `"parent_hash":${escapeJsonString(block.parent_hash)},` +
    `"timestamp_unix":${formatNullableNumber(block.timestamp_unix)},` +
    `"state_root":${formatNullableString(block.state_root)},` +
    `"history_terminal":${formatNullableString(block.history_terminal)},` +
    `"tx_count":${block.tx_count},` +
    `"body_available":${block.body_available === 1},` +
    `"canonical":${block.canonical === 1},` +
    `"finalized":${block.finalized === 1},` +
    `"pruned_on_node_estimate":${pruned},` +
    `"indexed_at":${escapeJsonString(block.indexed_at)}` +
    `}`;
}

function formatOpeningJson(opening: {
  txid: string;
  opening_hash: string;
  contract_opening_hex: string;
  captured_from: string;
  first_seen_at: string;
}): string {
  return `{` +
    `"txid":${escapeJsonString(opening.txid)},` +
    `"opening_hash":${escapeJsonString(opening.opening_hash)},` +
    `"contract_opening_hex":${escapeJsonString(opening.contract_opening_hex)},` +
    `"captured_from":${escapeJsonString(opening.captured_from)},` +
    `"first_seen_at":${escapeJsonString(opening.first_seen_at)}` +
    `}`;
}

function formatReceiptJson(r: {
  receipt_hash: string;
  txid: string | null;
  block_hash: string | null;
  receipt_kind: string;
  valid: 0 | 1;
  verification_json: string;
  verified_at: string;
}): string {
  return `{` +
    `"receipt_hash":${escapeJsonString(r.receipt_hash)},` +
    `"txid":${formatNullableString(r.txid)},` +
    `"block_hash":${formatNullableString(r.block_hash)},` +
    `"receipt_kind":${escapeJsonString(r.receipt_kind)},` +
    `"valid":${r.valid === 1},` +
    `"verification":${safeRawJsonValue(r.verification_json)},` +
    `"verified_at":${escapeJsonString(r.verified_at)}` +
    `}`;
}

export function createIndexerApp(options: IndexerAppOptions): Hono {
  const { store, rpc, config } = options;
  const now = options.now ?? (() => new Date());
  const app = new Hono();

  function buildStatusObject() {
    const state = store.getSyncState();
    const counts = store.getCounts();
    const lag =
      state.node_highest_tip !== null && state.tip_height >= 0
        ? Math.max(0, state.node_highest_tip - state.tip_height)
        : null;
    const headroom =
      lag !== null ? Math.max(0, config.retentionWindowBlocks - lag) : null;

    const lastBlockPollMs = state.last_block_poll ? Date.parse(state.last_block_poll) : null;
    const stalePoll =
      lastBlockPollMs !== null &&
      Number.isFinite(lastBlockPollMs) &&
      now().getTime() - lastBlockPollMs > config.stalePollThresholdMs;

    const unhealthyReason =
      state.halted_reason !== null
        ? state.halted_reason
        : stalePoll
          ? `stale_block_poll`
          : lag !== null && lag > config.healthMaxLagBlocks
            ? `lag_exceeds_${config.healthMaxLagBlocks}_blocks`
            : null;

    return {
      ok: unhealthyReason === null,
      unhealthy_reason: unhealthyReason,
      tip_height: state.tip_height,
      tip_hash: state.tip_hash,
      node_highest_tip: state.node_highest_tip,
      finalized_height: state.finalized_height,
      backfill_height: state.backfill_height,
      lag_blocks: lag,
      pruning_cliff_headroom: headroom,
      retention_window_blocks: config.retentionWindowBlocks,
      finality_depth_blocks: config.finalityDepthBlocks,
      halted_reason: state.halted_reason,
      last_mempool_poll: state.last_mempool_poll,
      last_block_poll: state.last_block_poll,
      updated_at: state.updated_at,
      active_rpc_url: rpc.getActiveUrl(),
      counts,
    };
  }

  app.get('/health', (c) => {
    const status = buildStatusObject();
    return c.json(status, status.ok ? 200 : 503);
  });

  app.get('/status', (c) => {
    return c.json(buildStatusObject(), 200);
  });

  app.get('/blocks', (c) => {
    const state = store.getSyncState();
    const limit = parseLimit(c.req.query('limit'), 25);
    const cursorRaw = c.req.query('cursor');
    const cursorHeight =
      cursorRaw && UINT_PARAM_RE.test(cursorRaw.trim()) ? Number(cursorRaw.trim()) : null;

    const rows = store.listCanonicalBlocks(cursorHeight, limit);
    const nextCursor = rows.length === limit ? rows[rows.length - 1]!.height : null;

    const items = rows.map((row) =>
      formatBlockSummaryJson(row, state.node_highest_tip, config.retentionWindowBlocks),
    );
    return jsonRaw(
      c,
      `{"blocks":[${items.join(',')}],"next_cursor":${formatNullableNumber(nextCursor)}}`,
    );
  });

  app.get('/blocks/:heightOrHash', (c) => {
    const param = c.req.param('heightOrHash').trim();
    const state = store.getSyncState();

    let block: BlockRow | undefined;
    if (UINT_PARAM_RE.test(param)) {
      block = store.getCanonicalBlockByHeight(Number(param));
    } else {
      const hash = normalizeHexHash(param);
      if (hash) {
        block = store.getBlockByHash(hash);
      }
    }

    if (!block) {
      return c.json({ error: 'block_not_found' }, 404);
    }

    const txs = store.db
      .prepare('SELECT * FROM indexer_txs WHERE block_hash = ? ORDER BY tx_index ASC')
      .all(block.hash) as unknown as TxRow[];
    const pruned = computePrunedEstimate(
      block.height,
      state.node_highest_tip,
      config.retentionWindowBlocks,
    );

    const body =
      `{` +
      `"header":${headerProofJson(block)},` +
      `"tx_count":${block.tx_count},` +
      `"body_available":${block.body_available === 1},` +
      `"pruned_on_node_estimate":${pruned},` +
      `"transactions":[${txs.map(formatTxJson).join(',')}],` +
      `"indexed_at":${escapeJsonString(block.indexed_at)}` +
      `}`;
    return jsonRaw(c, body);
  });

  app.get('/tx/:txid', (c) => {
    const txid = normalizeHexHash(c.req.param('txid'));
    if (!txid) {
      return c.json({ error: 'invalid_txid' }, 400);
    }
    const tx = store.getCanonicalTxByTxid(txid) ?? store.getAnyTxByTxid(txid);
    if (!tx) {
      return c.json({ error: 'tx_not_found' }, 404);
    }

    const block = store.getBlockByHash(tx.block_hash);
    const opening = store.getOpeningByTxid(tx.txid);
    const receipts = store.getReceiptsByTxid(tx.txid);
    const state = store.getSyncState();
    const pruned = computePrunedEstimate(
      tx.block_height,
      state.node_highest_tip,
      config.retentionWindowBlocks,
    );

    const body =
      `{` +
      `"tx":${formatTxJson(tx)},` +
      `"header":${block ? headerProofJson(block) : 'null'},` +
      `"opening":${opening ? formatOpeningJson(opening) : 'null'},` +
      `"receipts":[${receipts.map(formatReceiptJson).join(',')}],` +
      `"pruned_on_node_estimate":${pruned}` +
      `}`;
    return jsonRaw(c, body);
  });

  app.get('/txs', (c) => {
    const kindParam = c.req.query('kind')?.trim().toLowerCase();
    const kind =
      kindParam === 'call' || kindParam === 'close' || kindParam === 'payment'
        ? kindParam
        : null;
    const limit = parseLimit(c.req.query('limit'), 25);
    const cursorRaw = c.req.query('cursor')?.trim();

    let cursorHeight: number | null = null;
    let cursorTxIndex: number | null = null;
    if (cursorRaw) {
      const parts = cursorRaw.split(':');
      if (parts[0] && UINT_PARAM_RE.test(parts[0])) {
        cursorHeight = Number(parts[0]);
        if (parts[1] && UINT_PARAM_RE.test(parts[1])) {
          cursorTxIndex = Number(parts[1]);
        }
      }
    }

    const rows = store.listCanonicalTxs({ kind, cursorHeight, cursorTxIndex, limit });
    const nextCursor =
      rows.length === limit
        ? `${rows[rows.length - 1]!.block_height}:${rows[rows.length - 1]!.tx_index}`
        : null;

    return jsonRaw(
      c,
      `{"txs":[${rows.map(formatTxJson).join(',')}],"next_cursor":${formatNullableString(nextCursor)}}`,
    );
  });

  app.get('/contracts/openings/:txidOrOpeningHash', (c) => {
    const query = normalizeHexHash(c.req.param('txidOrOpeningHash'));
    if (!query) {
      return c.json({ error: 'invalid_identifier' }, 400);
    }

    const byTxid = store.getOpeningByTxid(query);
    const matches = byTxid ? [byTxid] : store.getOpeningsByHash(query);
    if (matches.length === 0) {
      return c.json({ error: 'opening_not_found', reason: 'not_captured_in_mempool' }, 404);
    }

    const primary = matches[0]!;
    const tx = store.getCanonicalTxByTxid(primary.txid) ?? store.getAnyTxByTxid(primary.txid);
    const block = tx ? store.getBlockByHash(tx.block_hash) : undefined;
    const state = store.getSyncState();
    const pruned = block
      ? computePrunedEstimate(block.height, state.node_highest_tip, config.retentionWindowBlocks)
      : false;

    const body =
      `{` +
      `"opening":${formatOpeningJson(primary)},` +
      `"matches":[${matches.map(formatOpeningJson).join(',')}],` +
      `"header":${block ? headerProofJson(block) : 'null'},` +
      `"pruned_on_node_estimate":${pruned}` +
      `}`;
    return jsonRaw(c, body);
  });

  app.get('/mempool', (c) => {
    const limit = parseLimit(c.req.query('limit'), 50);
    const rows = store.getMempoolPending(limit);
    const items = rows.map(
      (row) =>
        `{` +
        `"txid":${escapeJsonString(row.txid)},` +
        `"status":${escapeJsonString(row.status)},` +
        `"mined_block_hash":${formatNullableString(row.mined_block_hash)},` +
        `"has_contract_opening":${row.contract_opening_hex !== null},` +
        `"contract_opening_hex":${formatNullableString(row.contract_opening_hex)},` +
        `"first_seen_at":${escapeJsonString(row.first_seen_at)},` +
        `"last_seen_at":${escapeJsonString(row.last_seen_at)},` +
        `"raw_entry":${safeRawJsonValue(row.raw_entry_json)}` +
        `}`,
    );
    return jsonRaw(c, `{"count":${rows.length},"txs":[${items.join(',')}]}`);
  });

  /**
   * Unified proof lookup for the public console widget:
   * accepts block height, block hash, txid, or opening_hash.
   */
  app.get('/proof/:query', (c) => {
    const query = c.req.param('query').trim();
    const state = store.getSyncState();

    // 1. Numeric block height
    if (UINT_PARAM_RE.test(query)) {
      const block = store.getCanonicalBlockByHeight(Number(query));
      if (!block) return c.json({ error: 'proof_not_found' }, 404);
      const txs = store.db
        .prepare('SELECT * FROM indexer_txs WHERE block_hash = ? ORDER BY tx_index ASC')
        .all(block.hash) as unknown as TxRow[];
      const pruned = computePrunedEstimate(
        block.height,
        state.node_highest_tip,
        config.retentionWindowBlocks,
      );
      return jsonRaw(
        c,
        `{` +
          `"kind":"block",` +
          `"query":${escapeJsonString(query)},` +
          `"pruned_on_node_estimate":${pruned},` +
          `"body_available":${block.body_available === 1},` +
          `"header":${headerProofJson(block)},` +
          `"tx_count":${block.tx_count},` +
          `"transactions":[${txs.map(formatTxJson).join(',')}],` +
          `"opening":null,` +
          `"receipts":[]` +
          `}`,
      );
    }

    const hex = normalizeHexHash(query);
    if (!hex) {
      return c.json({ error: 'invalid_query' }, 400);
    }

    // 2. Block hash
    const blockByHash = store.getBlockByHash(hex);
    if (blockByHash) {
      const txs = store.db
        .prepare('SELECT * FROM indexer_txs WHERE block_hash = ? ORDER BY tx_index ASC')
        .all(blockByHash.hash) as unknown as TxRow[];
      const pruned = computePrunedEstimate(
        blockByHash.height,
        state.node_highest_tip,
        config.retentionWindowBlocks,
      );
      return jsonRaw(
        c,
        `{` +
          `"kind":"block",` +
          `"query":${escapeJsonString(hex)},` +
          `"pruned_on_node_estimate":${pruned},` +
          `"body_available":${blockByHash.body_available === 1},` +
          `"header":${headerProofJson(blockByHash)},` +
          `"tx_count":${blockByHash.tx_count},` +
          `"transactions":[${txs.map(formatTxJson).join(',')}],` +
          `"opening":null,` +
          `"receipts":[]` +
          `}`,
      );
    }

    // 3. Txid
    const tx = store.getCanonicalTxByTxid(hex) ?? store.getAnyTxByTxid(hex);
    if (tx) {
      const block = store.getBlockByHash(tx.block_hash);
      const opening = store.getOpeningByTxid(tx.txid);
      const receipts = store.getReceiptsByTxid(tx.txid);
      const pruned = computePrunedEstimate(
        tx.block_height,
        state.node_highest_tip,
        config.retentionWindowBlocks,
      );
      return jsonRaw(
        c,
        `{` +
          `"kind":"tx",` +
          `"query":${escapeJsonString(hex)},` +
          `"pruned_on_node_estimate":${pruned},` +
          `"body_available":true,` +
          `"header":${block ? headerProofJson(block) : 'null'},` +
          `"tx":${formatTxJson(tx)},` +
          `"opening":${opening ? formatOpeningJson(opening) : 'null'},` +
          `"receipts":[${receipts.map(formatReceiptJson).join(',')}]` +
          `}`,
      );
    }

    // 4. Opening hash
    const openings = store.getOpeningsByHash(hex);
    if (openings.length > 0) {
      const primary = openings[0]!;
      const linkedTx = store.getCanonicalTxByTxid(primary.txid) ?? store.getAnyTxByTxid(primary.txid);
      const block = linkedTx ? store.getBlockByHash(linkedTx.block_hash) : undefined;
      const receipts = store.getReceiptsByTxid(primary.txid);
      const pruned = block
        ? computePrunedEstimate(block.height, state.node_highest_tip, config.retentionWindowBlocks)
        : false;
      return jsonRaw(
        c,
        `{` +
          `"kind":"opening",` +
          `"query":${escapeJsonString(hex)},` +
          `"pruned_on_node_estimate":${pruned},` +
          `"body_available":${linkedTx !== undefined},` +
          `"header":${block ? headerProofJson(block) : 'null'},` +
          `"tx":${linkedTx ? formatTxJson(linkedTx) : 'null'},` +
          `"opening":${formatOpeningJson(primary)},` +
          `"receipts":[${receipts.map(formatReceiptJson).join(',')}]` +
          `}`,
      );
    }

    return c.json({ error: 'proof_not_found' }, 404);
  });

  app.post('/receipts/verify', async (c) => {
    const contentLength = c.req.header('content-length');
    if (contentLength && Number(contentLength) > MAX_RPC_BODY_BYTES) {
      return c.json({ error: 'payload_too_large' }, 413);
    }

    let body: { receipt_hex?: unknown; kind?: unknown };
    try {
      body = (await c.req.json()) as { receipt_hex?: unknown; kind?: unknown };
    } catch {
      return c.json({ error: 'invalid_json' }, 400);
    }

    const receiptHex =
      typeof body.receipt_hex === 'string' ? body.receipt_hex.trim().toLowerCase() : '';
    const kind = body.kind === 'object' ? 'object' : 'payment';
    if (!receiptHex || !HEX_EVEN_RE.test(receiptHex)) {
      return c.json({ error: 'invalid_receipt_hex' }, 400);
    }

    const receiptHash = createHash('sha256')
      .update(Buffer.from(receiptHex, 'hex'))
      .digest('hex');
    const method =
      kind === 'object' ? 'paranoid_verifyObjectReceipt' : 'paranoid_verifyReceipt';

    try {
      const rpcRes = await rpc.callRaw(method, [receiptHex]);
      const fields = extractObjectFieldsRaw(rpcRes.resultRaw);
      const txid = normalizeHexHash(
        parseRawString(fields?.get('txid') ?? fields?.get('tx_hash')),
      );
      const blockHash = normalizeHexHash(parseRawString(fields?.get('block_hash')));
      const height = parseRawSafeInt(fields?.get('height') ?? fields?.get('block_height'));
      const validRaw = fields?.get('valid')?.trim();
      const valid = validRaw !== 'false';

      store.saveReceipt({
        receiptHash,
        txid,
        blockHash,
        receiptKind: kind,
        receiptHex,
        valid,
        verificationJson: rpcRes.resultRaw,
      });

      const block =
        (blockHash ? store.getBlockByHash(blockHash) : undefined) ??
        (height !== null ? store.getCanonicalBlockByHeight(height) : undefined);

      return jsonRaw(
        c,
        `{` +
          `"receipt_hash":${escapeJsonString(receiptHash)},` +
          `"receipt_kind":${escapeJsonString(kind)},` +
          `"valid":${valid},` +
          `"verification":${safeRawJsonValue(rpcRes.resultRaw)},` +
          `"header":${block ? headerProofJson(block) : 'null'}` +
          `}`,
      );
    } catch (err) {
      if (err instanceof RpcError) {
        return jsonRaw(
          c,
          `{` +
            `"receipt_hash":${escapeJsonString(receiptHash)},` +
            `"receipt_kind":${escapeJsonString(kind)},` +
            `"valid":false,` +
            `"error":${escapeJsonString(err.message)},` +
            `"rpc_code":${formatNullableNumber(err.code)}` +
            `}`,
          400,
        );
      }
      return c.json(
        { error: 'upstream_unavailable', message: err instanceof Error ? err.message : String(err) },
        503,
      );
    }
  });

  return app;
}
