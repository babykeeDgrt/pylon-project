import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
-- 1. Blocks: hash is PRIMARY KEY so orphaned and winning blocks can coexist at the same height.
CREATE TABLE IF NOT EXISTS indexer_blocks (
  hash             TEXT PRIMARY KEY,               -- 64-char lowercase hex
  height           INTEGER NOT NULL,
  parent_hash      TEXT NOT NULL,
  timestamp_unix   INTEGER,
  state_root       TEXT,
  history_terminal TEXT,
  tx_count         INTEGER NOT NULL DEFAULT 0,
  body_available   INTEGER NOT NULL DEFAULT 0 CHECK (body_available IN (0, 1)),
  canonical        INTEGER NOT NULL DEFAULT 1 CHECK (canonical IN (0, 1)),
  finalized        INTEGER NOT NULL DEFAULT 0 CHECK (finalized IN (0, 1)),
  raw_header_json  TEXT NOT NULL,
  raw_block_json   TEXT,
  raw_details_json TEXT,
  indexed_at       TEXT NOT NULL
);

-- Enforce strictly ONE canonical block per height while keeping orphaned forks for audit.
CREATE UNIQUE INDEX IF NOT EXISTS indexer_blocks_canonical_height_uidx
  ON indexer_blocks (height)
  WHERE canonical = 1;

CREATE INDEX IF NOT EXISTS indexer_blocks_height_idx
  ON indexer_blocks (height DESC);

-- 2. Confirmed (and orphaned) transactions — FK targets indexer_blocks(hash), NOT height.
CREATE TABLE IF NOT EXISTS indexer_txs (
  txid          TEXT NOT NULL,
  block_hash    TEXT NOT NULL REFERENCES indexer_blocks (hash),
  block_height  INTEGER NOT NULL,
  tx_index      INTEGER NOT NULL,
  contract_kind TEXT CHECK (contract_kind IN ('call', 'close')),
  fee_micronoid TEXT,
  canonical     INTEGER NOT NULL DEFAULT 1 CHECK (canonical IN (0, 1)),
  finalized     INTEGER NOT NULL DEFAULT 0 CHECK (finalized IN (0, 1)),
  raw_json      TEXT NOT NULL,
  indexed_at    TEXT NOT NULL,
  PRIMARY KEY (block_hash, txid)
);

CREATE INDEX IF NOT EXISTS indexer_txs_txid_idx
  ON indexer_txs (txid);

CREATE INDEX IF NOT EXISTS indexer_txs_height_idx
  ON indexer_txs (block_height DESC, tx_index ASC);

CREATE INDEX IF NOT EXISTS indexer_txs_contract_kind_idx
  ON indexer_txs (contract_kind, block_height DESC)
  WHERE canonical = 1 AND contract_kind IS NOT NULL;

-- 3. Mempool observations (captures txs before mining; relinked on reorg)
CREATE TABLE IF NOT EXISTS indexer_mempool_txs (
  txid                 TEXT PRIMARY KEY,
  status               TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'mined', 'evicted')),
  mined_block_hash     TEXT,
  contract_opening_hex TEXT,
  raw_entry_json       TEXT NOT NULL,
  first_seen_at        TEXT NOT NULL,
  last_seen_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS indexer_mempool_status_idx
  ON indexer_mempool_txs (status, first_seen_at DESC);

CREATE INDEX IF NOT EXISTS indexer_mempool_mined_hash_idx
  ON indexer_mempool_txs (mined_block_hash)
  WHERE mined_block_hash IS NOT NULL;

-- 4. Immutable archive of 699-byte contract openings (lookup by txid OR opening_hash)
CREATE TABLE IF NOT EXISTS indexer_contract_openings (
  txid                 TEXT PRIMARY KEY,
  opening_hash         TEXT NOT NULL,
  contract_opening_hex TEXT NOT NULL,
  captured_from        TEXT NOT NULL CHECK (captured_from IN ('mempool', 'submit_hook', 'import')),
  first_seen_at        TEXT NOT NULL
);

-- Non-unique: multiple txs could theoretically reference the same opening bytes.
CREATE INDEX IF NOT EXISTS indexer_contract_openings_hash_idx
  ON indexer_contract_openings (opening_hash);

-- 5. Portable receipts (verified Merkle proofs against permanent headers)
CREATE TABLE IF NOT EXISTS indexer_receipts (
  receipt_hash      TEXT PRIMARY KEY,
  txid              TEXT,
  block_hash        TEXT,
  receipt_kind      TEXT NOT NULL CHECK (receipt_kind IN ('payment', 'object')),
  receipt_hex       TEXT NOT NULL,
  valid             INTEGER NOT NULL CHECK (valid IN (0, 1)),
  verification_json TEXT NOT NULL,
  verified_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS indexer_receipts_txid_idx
  ON indexer_receipts (txid)
  WHERE txid IS NOT NULL;

-- 6. Operational state, gaps, and reorg audit log
CREATE TABLE IF NOT EXISTS indexer_sync_state (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  tip_height        INTEGER NOT NULL DEFAULT -1,
  tip_hash          TEXT,
  finalized_height  INTEGER NOT NULL DEFAULT -1,
  backfill_height   INTEGER NOT NULL DEFAULT 0,
  node_highest_tip  INTEGER,
  halted_reason     TEXT,
  last_mempool_poll TEXT,
  last_block_poll   TEXT,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS indexer_sync_gaps (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  start_height INTEGER NOT NULL,
  end_height   INTEGER NOT NULL,
  reason       TEXT NOT NULL,
  detected_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS indexer_reorg_events (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  old_tip_height         INTEGER NOT NULL,
  old_tip_hash           TEXT NOT NULL,
  new_tip_hash           TEXT NOT NULL,
  common_ancestor_height INTEGER NOT NULL,
  depth                  INTEGER NOT NULL,
  detected_at            TEXT NOT NULL
);

-- 7. Durable transactional outbox for SSE / webhook consumers
CREATE TABLE IF NOT EXISTS indexer_events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id     TEXT NOT NULL UNIQUE,
  type         TEXT NOT NULL,
  block_height INTEGER,
  block_hash   TEXT,
  txid         TEXT,
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS indexer_events_type_seq_idx
  ON indexer_events (type, seq);

CREATE INDEX IF NOT EXISTS indexer_events_seq_idx
  ON indexer_events (seq);
`;

function isInMemoryPath(databasePath: string): boolean {
  return databasePath === ':memory:' || databasePath.startsWith('file::memory:');
}

export function computeSha256Hex(hexPayload: string): string {
  const bytes = Buffer.from(hexPayload.trim(), 'hex');
  return createHash('sha256').update(bytes).digest('hex');
}

export interface BlockRow {
  hash: string;
  height: number;
  parent_hash: string;
  timestamp_unix: number | null;
  state_root: string | null;
  history_terminal: string | null;
  tx_count: number;
  body_available: 0 | 1;
  canonical: 0 | 1;
  finalized: 0 | 1;
  raw_header_json: string;
  raw_block_json: string | null;
  raw_details_json: string | null;
  indexed_at: string;
}

export interface TxRow {
  txid: string;
  block_hash: string;
  block_height: number;
  tx_index: number;
  contract_kind: 'call' | 'close' | null;
  fee_micronoid: string | null;
  canonical: 0 | 1;
  finalized: 0 | 1;
  raw_json: string;
  indexed_at: string;
}

export interface MempoolTxRow {
  txid: string;
  status: 'pending' | 'mined' | 'evicted';
  mined_block_hash: string | null;
  contract_opening_hex: string | null;
  raw_entry_json: string;
  first_seen_at: string;
  last_seen_at: string;
}

export interface ContractOpeningRow {
  txid: string;
  opening_hash: string;
  contract_opening_hex: string;
  captured_from: 'mempool' | 'submit_hook' | 'import';
  first_seen_at: string;
}

export interface ReceiptRow {
  receipt_hash: string;
  txid: string | null;
  block_hash: string | null;
  receipt_kind: 'payment' | 'object';
  receipt_hex: string;
  valid: 0 | 1;
  verification_json: string;
  verified_at: string;
}

export interface SyncStateRow {
  id: number;
  tip_height: number;
  tip_hash: string | null;
  finalized_height: number;
  backfill_height: number;
  node_highest_tip: number | null;
  halted_reason: string | null;
  last_mempool_poll: string | null;
  last_block_poll: string | null;
  updated_at: string;
}

export interface BlockInput {
  hash: string;
  height: number;
  parentHash: string;
  timestampUnix: number | null;
  stateRoot: string | null;
  historyTerminal: string | null;
  txCount: number;
  bodyAvailable: boolean;
  canonical: boolean;
  finalized: boolean;
  rawHeaderJson: string;
  rawBlockJson: string | null;
  rawDetailsJson: string | null;
}

export interface TxInput {
  txid: string;
  blockHash: string;
  blockHeight: number;
  txIndex: number;
  contractKind: 'call' | 'close' | null;
  feeMicronoid: string | null;
  canonical: boolean;
  finalized: boolean;
  rawJson: string;
}

export interface IndexerEventRow {
  seq: number;
  event_id: string;
  type: IndexerEventType;
  block_height: number | null;
  block_hash: string | null;
  txid: string | null;
  payload_json: string;
  created_at: string;
}

export type IndexerEventType =
  | 'mempool.tx'
  | 'mempool.opening'
  | 'mempool.evicted'
  | 'block.canonical'
  | 'tx.mined'
  | 'contract.call'
  | 'contract.close'
  | 'block.finalized'
  | 'reorg.detected'
  | 'indexer.gap';

export interface IndexerCounts {
  blocks: number;
  blocks_with_body: number;
  txs: number;
  openings: number;
  receipts: number;
  reorgs: number;
  gaps: number;
  mempool_pending: number;
}

/**
 * SQLite WAL store for the Pylon Parano1d historical indexer.
 * Uses `node:sqlite` (`DatabaseSync`), matching `apps/control-plane/src/db/database.ts`.
 */
export class IndexerStore {
  readonly db: DatabaseSync;
  readonly events = new EventEmitter();
  private inTransaction = false;
  private pendingEvents: IndexerEventRow[] = [];

  constructor(databasePath: string) {
    this.events.setMaxListeners(0);
    if (!isInMemoryPath(databasePath)) {
      mkdirSync(dirname(databasePath), { recursive: true });
    }
    this.db = new DatabaseSync(databasePath);
    if (!isInMemoryPath(databasePath)) {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(SCHEMA_SQL);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO indexer_sync_state (id, tip_height, finalized_height, backfill_height, updated_at)
         VALUES (1, -1, -1, 0, ?)`,
      )
      .run(now);
  }

  runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    this.pendingEvents = [];
    try {
      const result = fn();
      this.db.exec('COMMIT');
      const committed = this.pendingEvents;
      this.pendingEvents = [];
      this.inTransaction = false;
      for (const evt of committed) {
        this.events.emit('event', evt);
      }
      return result;
    } catch (err) {
      this.pendingEvents = [];
      this.inTransaction = false;
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback error if transaction already closed.
      }
      throw err;
    }
  }

  private emitEventTx(event: {
    eventId: string;
    type: IndexerEventType;
    blockHeight: number | null;
    blockHash: string | null;
    txid: string | null;
    payloadJson: string;
    createdAt: string;
  }): void {
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO indexer_events (
          event_id, type, block_height, block_hash, txid, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.eventId,
        event.type,
        event.blockHeight,
        event.blockHash,
        event.txid,
        event.payloadJson,
        event.createdAt,
      );
    if (Number(info.changes) > 0) {
      const row: IndexerEventRow = {
        seq: Number(info.lastInsertRowid),
        event_id: event.eventId,
        type: event.type,
        block_height: event.blockHeight,
        block_hash: event.blockHash,
        txid: event.txid,
        payload_json: event.payloadJson,
        created_at: event.createdAt,
      };
      if (this.inTransaction) {
        this.pendingEvents.push(row);
      } else {
        this.events.emit('event', row);
      }
    }
  }

  listEvents(params: {
    sinceSeq?: number;
    types?: readonly string[] | null;
    limit?: number;
  }): { events: IndexerEventRow[]; latestSeq: number } {
    const sinceSeq = params.sinceSeq ?? 0;
    const limit = Math.max(1, Math.min(params.limit ?? 100, 500));
    const conditions: string[] = ['seq > ?'];
    const args: Array<string | number> = [sinceSeq];

    if (params.types && params.types.length > 0) {
      const placeholders = params.types.map(() => '?').join(', ');
      conditions.push(`type IN (${placeholders})`);
      args.push(...params.types);
    }

    args.push(limit);
    const events = this.db
      .prepare(
        `SELECT seq, event_id, type, block_height, block_hash, txid, payload_json, created_at
         FROM indexer_events
         WHERE ${conditions.join(' AND ')}
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(...args) as unknown as IndexerEventRow[];

    const latestRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM indexer_events')
      .get() as unknown as { latest_seq: number };

    return { events, latestSeq: latestRow.latest_seq };
  }

  getLatestEventSeq(): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM indexer_events')
      .get() as unknown as { latest_seq: number };
    return row.latest_seq;
  }

  pruneOldEvents(maxRows: number = 500_000): number {
    if (maxRows <= 0) {
      const info = this.db.prepare('DELETE FROM indexer_events').run();
      return Number(info.changes);
    }
    const countRow = this.db
      .prepare('SELECT COUNT(*) AS c FROM indexer_events')
      .get() as unknown as { c: number };
    const excess = countRow.c - maxRows;
    if (excess <= 0) return 0;
    const info = this.db
      .prepare(
        `DELETE FROM indexer_events
         WHERE seq IN (
           SELECT seq FROM indexer_events ORDER BY seq ASC LIMIT ?
         )`,
      )
      .run(excess);
    return Number(info.changes);
  }

  getSyncState(): SyncStateRow {
    return this.db
      .prepare('SELECT * FROM indexer_sync_state WHERE id = 1')
      .get() as unknown as SyncStateRow;
  }

  updateSyncState(patch: {
    tipHeight?: number;
    tipHash?: string | null;
    finalizedHeight?: number;
    backfillHeight?: number;
    nodeHighestTip?: number | null;
    haltedReason?: string | null;
    lastMempoolPoll?: string | null;
    lastBlockPoll?: string | null;
  }): void {
    const current = this.getSyncState();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE indexer_sync_state
         SET tip_height = ?,
             tip_hash = ?,
             finalized_height = ?,
             backfill_height = ?,
             node_highest_tip = ?,
             halted_reason = ?,
             last_mempool_poll = ?,
             last_block_poll = ?,
             updated_at = ?
         WHERE id = 1`,
      )
      .run(
        patch.tipHeight ?? current.tip_height,
        patch.tipHash !== undefined ? patch.tipHash : current.tip_hash,
        patch.finalizedHeight ?? current.finalized_height,
        patch.backfillHeight ?? current.backfill_height,
        patch.nodeHighestTip !== undefined ? patch.nodeHighestTip : current.node_highest_tip,
        patch.haltedReason !== undefined ? patch.haltedReason : current.halted_reason,
        patch.lastMempoolPoll !== undefined ? patch.lastMempoolPoll : current.last_mempool_poll,
        patch.lastBlockPoll !== undefined ? patch.lastBlockPoll : current.last_block_poll,
        now,
      );
  }

  getCanonicalBlockByHeight(height: number): BlockRow | undefined {
    return this.db
      .prepare('SELECT * FROM indexer_blocks WHERE height = ? AND canonical = 1')
      .get(height) as unknown as BlockRow | undefined;
  }

  getBlockByHash(hash: string): BlockRow | undefined {
    return this.db
      .prepare('SELECT * FROM indexer_blocks WHERE hash = ?')
      .get(hash.toLowerCase()) as unknown as BlockRow | undefined;
  }

  getLowestBodyHeight(): number | null {
    const row = this.db
      .prepare(
        'SELECT MIN(height) AS min_height FROM indexer_blocks WHERE canonical = 1 AND body_available = 1',
      )
      .get() as unknown as { min_height: number | null };
    return row.min_height;
  }

  listCanonicalBlocks(cursorHeight: number | null, limit: number): BlockRow[] {
    if (cursorHeight !== null) {
      return this.db
        .prepare(
          `SELECT * FROM indexer_blocks
           WHERE canonical = 1 AND height < ?
           ORDER BY height DESC
           LIMIT ?`,
        )
        .all(cursorHeight, limit) as unknown as BlockRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM indexer_blocks
         WHERE canonical = 1
         ORDER BY height DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as BlockRow[];
  }

  /**
   * Atomically commits a validated canonical block, its transactions,
   * mempool mining links, sync state, and finality watermark.
   */
  commitCanonicalBlock(
    block: BlockInput,
    txs: readonly TxInput[],
    targetTip: number,
    finalityDepth: number,
  ): void {
    const now = new Date().toISOString();
    const finalizedThreshold = Math.max(-1, targetTip - finalityDepth);
    const blockHash = block.hash.toLowerCase();
    const parentHash = block.parentHash.toLowerCase();
    const blockFinalized = block.finalized || block.height <= finalizedThreshold;

    this.runInTransaction(() => {
      const existingBlock = this.db
        .prepare('SELECT finalized FROM indexer_blocks WHERE hash = ?')
        .get(blockHash) as unknown as { finalized: 0 | 1 } | undefined;

      this.db
        .prepare(
          `INSERT INTO indexer_blocks (
            hash, height, parent_hash, timestamp_unix, state_root, history_terminal,
            tx_count, body_available, canonical, finalized,
            raw_header_json, raw_block_json, raw_details_json, indexed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
          ON CONFLICT(hash) DO UPDATE SET
            height = excluded.height,
            parent_hash = excluded.parent_hash,
            timestamp_unix = excluded.timestamp_unix,
            state_root = excluded.state_root,
            history_terminal = excluded.history_terminal,
            tx_count = excluded.tx_count,
            body_available = excluded.body_available,
            canonical = 1,
            finalized = MAX(indexer_blocks.finalized, excluded.finalized),
            raw_header_json = excluded.raw_header_json,
            raw_block_json = COALESCE(excluded.raw_block_json, indexer_blocks.raw_block_json),
            raw_details_json = COALESCE(excluded.raw_details_json, indexer_blocks.raw_details_json),
            indexed_at = excluded.indexed_at`,
        )
        .run(
          blockHash,
          block.height,
          parentHash,
          block.timestampUnix,
          block.stateRoot,
          block.historyTerminal,
          block.txCount,
          block.bodyAvailable ? 1 : 0,
          blockFinalized ? 1 : 0,
          block.rawHeaderJson,
          block.rawBlockJson,
          block.rawDetailsJson,
          now,
        );

      this.emitEventTx({
        eventId: `block.canonical:${blockHash}`,
        type: 'block.canonical',
        blockHeight: block.height,
        blockHash,
        txid: null,
        payloadJson:
          `{` +
          `"height":${block.height},` +
          `"hash":${JSON.stringify(blockHash)},` +
          `"parent_hash":${JSON.stringify(parentHash)},` +
          `"timestamp_unix":${block.timestampUnix === null ? 'null' : block.timestampUnix},` +
          `"state_root":${block.stateRoot === null ? 'null' : JSON.stringify(block.stateRoot)},` +
          `"history_terminal":${block.historyTerminal === null ? 'null' : JSON.stringify(block.historyTerminal)},` +
          `"tx_count":${block.txCount},` +
          `"body_available":${block.bodyAvailable},` +
          `"finalized":${blockFinalized},` +
          `"header":${block.rawHeaderJson.trim() || 'null'}` +
          `}`,
        createdAt: now,
      });

      if (blockFinalized && (!existingBlock || existingBlock.finalized === 0)) {
        this.emitEventTx({
          eventId: `block.finalized:${blockHash}`,
          type: 'block.finalized',
          blockHeight: block.height,
          blockHash,
          txid: null,
          payloadJson:
            `{` +
            `"height":${block.height},` +
            `"hash":${JSON.stringify(blockHash)},` +
            `"parent_hash":${JSON.stringify(parentHash)},` +
            `"timestamp_unix":${block.timestampUnix === null ? 'null' : block.timestampUnix},` +
            `"state_root":${block.stateRoot === null ? 'null' : JSON.stringify(block.stateRoot)},` +
            `"history_terminal":${block.historyTerminal === null ? 'null' : JSON.stringify(block.historyTerminal)},` +
            `"tx_count":${block.txCount},` +
            `"finalized_threshold":${finalizedThreshold}` +
            `}`,
          createdAt: now,
        });
      }

      const insertTx = this.db.prepare(
        `INSERT INTO indexer_txs (
          txid, block_hash, block_height, tx_index, contract_kind, fee_micronoid,
          canonical, finalized, raw_json, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
        ON CONFLICT(block_hash, txid) DO UPDATE SET
          tx_index = excluded.tx_index,
          contract_kind = excluded.contract_kind,
          fee_micronoid = excluded.fee_micronoid,
          canonical = 1,
          finalized = MAX(indexer_txs.finalized, excluded.finalized),
          raw_json = excluded.raw_json,
          indexed_at = excluded.indexed_at`,
      );

      const markMined = this.db.prepare(
        `UPDATE indexer_mempool_txs
         SET status = 'mined', mined_block_hash = ?, last_seen_at = ?
         WHERE txid = ?`,
      );

      for (const tx of txs) {
        const txFinalized = tx.finalized || block.height <= finalizedThreshold;
        insertTx.run(
          tx.txid,
          blockHash,
          block.height,
          tx.txIndex,
          tx.contractKind,
          tx.feeMicronoid,
          txFinalized ? 1 : 0,
          tx.rawJson,
          now,
        );
        markMined.run(blockHash, now, tx.txid);

        const txPayload =
          `{` +
          `"txid":${JSON.stringify(tx.txid)},` +
          `"block_hash":${JSON.stringify(blockHash)},` +
          `"block_height":${block.height},` +
          `"tx_index":${tx.txIndex},` +
          `"contract_kind":${tx.contractKind === null ? 'null' : JSON.stringify(tx.contractKind)},` +
          `"fee_micronoid":${tx.feeMicronoid === null ? 'null' : JSON.stringify(tx.feeMicronoid)},` +
          `"finalized":${txFinalized},` +
          `"raw_json":${tx.rawJson.trim() || 'null'}` +
          `}`;

        this.emitEventTx({
          eventId: `tx.mined:${blockHash}:${tx.txid}`,
          type: 'tx.mined',
          blockHeight: block.height,
          blockHash,
          txid: tx.txid,
          payloadJson: txPayload,
          createdAt: now,
        });

        if (tx.contractKind === 'call' || tx.contractKind === 'close') {
          this.emitEventTx({
            eventId: `contract.${tx.contractKind}:${blockHash}:${tx.txid}`,
            type: tx.contractKind === 'call' ? 'contract.call' : 'contract.close',
            blockHeight: block.height,
            blockHash,
            txid: tx.txid,
            payloadJson: txPayload,
            createdAt: now,
          });
        }
      }

      if (finalizedThreshold >= 0) {
        this.finalizeCanonicalRowsInTx(finalizedThreshold, now);
      }

      const currentState = this.getSyncState();
      const newTipHeight = block.height > currentState.tip_height ? block.height : currentState.tip_height;
      const newTipHash =
        block.height >= currentState.tip_height ? block.hash.toLowerCase() : currentState.tip_hash;
      const newFinalizedHeight = Math.max(currentState.finalized_height, Math.min(finalizedThreshold, newTipHeight));

      this.db
        .prepare(
          `UPDATE indexer_sync_state
           SET tip_height = ?,
               tip_hash = ?,
               finalized_height = ?,
               node_highest_tip = ?,
               last_block_poll = ?,
               updated_at = ?
           WHERE id = 1`,
        )
        .run(
          newTipHeight,
          newTipHash,
          newFinalizedHeight,
          Math.max(currentState.node_highest_tip ?? -1, targetTip),
          now,
          now,
        );
    });
  }

  private finalizeCanonicalRowsInTx(finalizedThreshold: number, now: string): number {
    const newlyFinalized = this.db
      .prepare(
        `SELECT hash, height, parent_hash, timestamp_unix, state_root, history_terminal, tx_count
         FROM indexer_blocks
         WHERE canonical = 1 AND height <= ? AND finalized = 0
         ORDER BY height ASC`,
      )
      .all(finalizedThreshold) as unknown as Array<{
      hash: string;
      height: number;
      parent_hash: string;
      timestamp_unix: number | null;
      state_root: string | null;
      history_terminal: string | null;
      tx_count: number;
    }>;

    if (newlyFinalized.length > 0) {
      this.db
        .prepare(
          `UPDATE indexer_blocks
           SET finalized = 1
           WHERE canonical = 1 AND height <= ? AND finalized = 0`,
        )
        .run(finalizedThreshold);
    }

    this.db
      .prepare(
        `UPDATE indexer_txs
         SET finalized = 1
         WHERE canonical = 1 AND block_height <= ? AND finalized = 0`,
      )
      .run(finalizedThreshold);

    for (const row of newlyFinalized) {
      this.emitEventTx({
        eventId: `block.finalized:${row.hash}`,
        type: 'block.finalized',
        blockHeight: row.height,
        blockHash: row.hash,
        txid: null,
        payloadJson:
          `{` +
          `"height":${row.height},` +
          `"hash":${JSON.stringify(row.hash)},` +
          `"parent_hash":${JSON.stringify(row.parent_hash)},` +
          `"timestamp_unix":${row.timestamp_unix === null ? 'null' : row.timestamp_unix},` +
          `"state_root":${row.state_root === null ? 'null' : JSON.stringify(row.state_root)},` +
          `"history_terminal":${row.history_terminal === null ? 'null' : JSON.stringify(row.history_terminal)},` +
          `"tx_count":${row.tx_count},` +
          `"finalized_threshold":${finalizedThreshold}` +
          `}`,
        createdAt: now,
      });
    }

    return newlyFinalized.length;
  }

  /**
   * Advances canonical finality watermark atomically, emitting `block.finalized`
   * events for every block transitioning from finalized=0 to finalized=1.
   */
  finalizeCanonicalUpTo(finalizedThreshold: number): number {
    if (finalizedThreshold < 0) return 0;
    const now = new Date().toISOString();
    return this.runInTransaction(() => {
      const count = this.finalizeCanonicalRowsInTx(finalizedThreshold, now);
      const current = this.getSyncState();
      if (finalizedThreshold > current.finalized_height) {
        this.db
          .prepare(
            `UPDATE indexer_sync_state SET finalized_height = ?, updated_at = ? WHERE id = 1`,
          )
          .run(finalizedThreshold, now);
      }
      return count;
    });
  }

  /**
   * Atomically rolls back orphaned canonical blocks above `commonAncestorHeight`:
   * 1. Flips orphaned blocks to canonical = 0
   * 2. Flips orphaned txs to canonical = 0
   * 3. Resets affected mempool_txs back to 'pending' with mined_block_hash = NULL
   * 4. Logs indexer_reorg_events
   * 5. Rewinds sync_state to the common ancestor
   *
   * Must run BEFORE inserting winning fork blocks so the partial unique index
   * `indexer_blocks_canonical_height_uidx` never fires spuriously.
   */
  rollbackToAncestor(params: {
    commonAncestorHeight: number;
    commonAncestorHash: string | null;
    newTipHash: string;
  }): { orphanedHashes: string[]; oldTipHeight: number; oldTipHash: string; depth: number } {
    const now = new Date().toISOString();

    return this.runInTransaction(() => {
      const orphanedRows = this.db
        .prepare(
          `SELECT hash, height FROM indexer_blocks
           WHERE canonical = 1 AND height > ?
           ORDER BY height ASC`,
        )
        .all(params.commonAncestorHeight) as unknown as Array<{ hash: string; height: number }>;

      const state = this.getSyncState();
      const oldTipHeight =
        orphanedRows.length > 0
          ? orphanedRows[orphanedRows.length - 1]!.height
          : state.tip_height;
      const oldTipHash =
        orphanedRows.length > 0
          ? orphanedRows[orphanedRows.length - 1]!.hash
          : (state.tip_hash ?? '');
      const orphanedHashes = orphanedRows.map((row) => row.hash);
      const depth = orphanedHashes.length;

      if (orphanedHashes.length > 0) {
        const placeholders = orphanedHashes.map(() => '?').join(', ');

        // 1. Flip orphaned blocks canonical = 0
        this.db
          .prepare(
            `UPDATE indexer_blocks SET canonical = 0, finalized = 0 WHERE hash IN (${placeholders})`,
          )
          .run(...orphanedHashes);

        // 2. Flip orphaned txs canonical = 0
        this.db
          .prepare(
            `UPDATE indexer_txs SET canonical = 0, finalized = 0 WHERE block_hash IN (${placeholders})`,
          )
          .run(...orphanedHashes);

        // 3. Reset affected mempool_txs back to 'pending' and clear mined_block_hash
        this.db
          .prepare(
            `UPDATE indexer_mempool_txs
             SET status = 'pending', mined_block_hash = NULL, last_seen_at = ?
             WHERE mined_block_hash IN (${placeholders})`,
          )
          .run(now, ...orphanedHashes);

        // 4. Log reorg event
        this.db
          .prepare(
            `INSERT INTO indexer_reorg_events (
              old_tip_height, old_tip_hash, new_tip_hash,
              common_ancestor_height, depth, detected_at
            ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            oldTipHeight,
            oldTipHash,
            params.newTipHash.toLowerCase(),
            params.commonAncestorHeight,
            depth,
            now,
          );

        const newTipHash = params.newTipHash.toLowerCase();
        this.emitEventTx({
          eventId: `reorg.detected:${oldTipHash}:${newTipHash}:${params.commonAncestorHeight}`,
          type: 'reorg.detected',
          blockHeight: oldTipHeight,
          blockHash: oldTipHash,
          txid: null,
          payloadJson: JSON.stringify({
            ancestor_height: params.commonAncestorHeight,
            ancestor_hash: params.commonAncestorHash
              ? params.commonAncestorHash.toLowerCase()
              : null,
            old_tip_height: oldTipHeight,
            old_tip_hash: oldTipHash,
            new_tip_hash: newTipHash,
            orphaned_hashes: orphanedHashes,
            depth,
          }),
          createdAt: now,
        });
      }

      // 5. Rewind sync_state to ancestor
      this.db
        .prepare(
          `UPDATE indexer_sync_state
           SET tip_height = ?,
               tip_hash = ?,
               updated_at = ?
           WHERE id = 1`,
        )
        .run(
          params.commonAncestorHeight,
          params.commonAncestorHash ? params.commonAncestorHash.toLowerCase() : null,
          now,
        );

      return { orphanedHashes, oldTipHeight, oldTipHash, depth };
    });
  }

  recordSyncGap(startHeight: number, endHeight: number, reason: string): void {
    const now = new Date().toISOString();
    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO indexer_sync_gaps (start_height, end_height, reason, detected_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(startHeight, endHeight, reason, now);

      this.emitEventTx({
        eventId: `indexer.gap:${startHeight}:${endHeight}:${reason}`,
        type: 'indexer.gap',
        blockHeight: startHeight,
        blockHash: null,
        txid: null,
        payloadJson: JSON.stringify({
          start_height: startHeight,
          end_height: endHeight,
          reason,
        }),
        createdAt: now,
      });
    });
  }

  insertHeaderOnlyBlock(block: BlockInput): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO indexer_blocks (
          hash, height, parent_hash, timestamp_unix, state_root, history_terminal,
          tx_count, body_available, canonical, finalized,
          raw_header_json, raw_block_json, raw_details_json, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, 1, ?, NULL, NULL, ?)`,
      )
      .run(
        block.hash.toLowerCase(),
        block.height,
        block.parentHash.toLowerCase(),
        block.timestampUnix,
        block.stateRoot,
        block.historyTerminal,
        block.txCount,
        block.rawHeaderJson,
        now,
      );
  }

  upsertMempoolObservation(params: {
    txid: string;
    rawEntryJson: string;
    contractOpeningHex: string | null;
    openingHash?: string | null;
    capturedFrom?: 'mempool' | 'submit_hook' | 'import';
  }): void {
    const now = new Date().toISOString();
    this.runInTransaction(() => {
      const existingMempool = this.db
        .prepare('SELECT txid FROM indexer_mempool_txs WHERE txid = ?')
        .get(params.txid) as unknown as { txid: string } | undefined;

      this.db
        .prepare(
          `INSERT INTO indexer_mempool_txs (
            txid, status, mined_block_hash, contract_opening_hex,
            raw_entry_json, first_seen_at, last_seen_at
          ) VALUES (?, 'pending', NULL, ?, ?, ?, ?)
          ON CONFLICT(txid) DO UPDATE SET
            contract_opening_hex = COALESCE(excluded.contract_opening_hex, indexer_mempool_txs.contract_opening_hex),
            raw_entry_json = excluded.raw_entry_json,
            last_seen_at = excluded.last_seen_at`,
        )
        .run(
          params.txid,
          params.contractOpeningHex,
          params.rawEntryJson,
          now,
          now,
        );

      if (!existingMempool) {
        this.emitEventTx({
          eventId: `mempool.tx:${params.txid}`,
          type: 'mempool.tx',
          blockHeight: null,
          blockHash: null,
          txid: params.txid,
          payloadJson:
            `{` +
            `"txid":${JSON.stringify(params.txid)},` +
            `"has_contract_opening":${params.contractOpeningHex !== null && params.contractOpeningHex.length > 0},` +
            `"captured_from":${JSON.stringify(params.capturedFrom ?? 'mempool')},` +
            `"raw_entry":${params.rawEntryJson.trim() || 'null'}` +
            `}`,
          createdAt: now,
        });
      }

      if (params.contractOpeningHex && params.contractOpeningHex.length > 0) {
        const openingHash =
          params.openingHash?.toLowerCase() ?? computeSha256Hex(params.contractOpeningHex);
        const openingInfo = this.db
          .prepare(
            `INSERT OR IGNORE INTO indexer_contract_openings (
              txid, opening_hash, contract_opening_hex, captured_from, first_seen_at
            ) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(
            params.txid,
            openingHash,
            params.contractOpeningHex,
            params.capturedFrom ?? 'mempool',
            now,
          );

        if (Number(openingInfo.changes) > 0) {
          this.emitEventTx({
            eventId: `mempool.opening:${params.txid}`,
            type: 'mempool.opening',
            blockHeight: null,
            blockHash: null,
            txid: params.txid,
            payloadJson:
              `{` +
              `"txid":${JSON.stringify(params.txid)},` +
              `"opening_hash":${JSON.stringify(openingHash)},` +
              `"contract_opening_hex":${JSON.stringify(params.contractOpeningHex)},` +
              `"captured_from":${JSON.stringify(params.capturedFrom ?? 'mempool')},` +
              `"raw_entry":${params.rawEntryJson.trim() || 'null'}` +
              `}`,
            createdAt: now,
          });
        }
      }
    });
  }

  touchMempoolLastSeen(txid: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE indexer_mempool_txs SET last_seen_at = ? WHERE txid = ?')
      .run(now, txid);
  }

  evictStaleMempoolTxs(pendingTxidsOnNode: ReadonlySet<string>, cutoffIso: string): number {
    const rows = this.db
      .prepare(`SELECT txid, last_seen_at FROM indexer_mempool_txs WHERE status = 'pending'`)
      .all() as unknown as Array<{ txid: string; last_seen_at: string }>;

    const markEvicted = this.db.prepare(
      `UPDATE indexer_mempool_txs SET status = 'evicted' WHERE txid = ?`,
    );

    let evicted = 0;
    const now = new Date().toISOString();
    this.runInTransaction(() => {
      for (const row of rows) {
        if (!pendingTxidsOnNode.has(row.txid) && row.last_seen_at <= cutoffIso) {
          markEvicted.run(row.txid);
          this.emitEventTx({
            eventId: `mempool.evicted:${row.txid}`,
            type: 'mempool.evicted',
            blockHeight: null,
            blockHash: null,
            txid: row.txid,
            payloadJson: JSON.stringify({
              txid: row.txid,
              last_seen_at: row.last_seen_at,
              cutoff_at: cutoffIso,
            }),
            createdAt: now,
          });
          evicted += 1;
        }
      }
    });
    return evicted;
  }

  getMempoolPending(limit: number = 100): MempoolTxRow[] {
    return this.db
      .prepare(
        `SELECT * FROM indexer_mempool_txs
         WHERE status = 'pending'
         ORDER BY first_seen_at DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as MempoolTxRow[];
  }

  getCanonicalTxByTxid(txid: string): TxRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM indexer_txs
         WHERE txid = ? AND canonical = 1
         ORDER BY block_height DESC
         LIMIT 1`,
      )
      .get(txid) as unknown as TxRow | undefined;
  }

  getAnyTxByTxid(txid: string): TxRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM indexer_txs
         WHERE txid = ?
         ORDER BY canonical DESC, block_height DESC
         LIMIT 1`,
      )
      .get(txid) as unknown as TxRow | undefined;
  }

  listCanonicalTxs(params: {
    kind?: 'call' | 'close' | 'payment' | null;
    cursorHeight?: number | null;
    cursorTxIndex?: number | null;
    limit: number;
  }): TxRow[] {
    const conditions: string[] = ['canonical = 1'];
    const args: Array<string | number> = [];

    if (params.kind === 'call' || params.kind === 'close') {
      conditions.push('contract_kind = ?');
      args.push(params.kind);
    } else if (params.kind === 'payment') {
      conditions.push('contract_kind IS NULL');
    }

    if (params.cursorHeight !== undefined && params.cursorHeight !== null) {
      if (params.cursorTxIndex !== undefined && params.cursorTxIndex !== null) {
        conditions.push('(block_height < ? OR (block_height = ? AND tx_index > ?))');
        args.push(params.cursorHeight, params.cursorHeight, params.cursorTxIndex);
      } else {
        conditions.push('block_height < ?');
        args.push(params.cursorHeight);
      }
    }

    args.push(params.limit);
    return this.db
      .prepare(
        `SELECT * FROM indexer_txs
         WHERE ${conditions.join(' AND ')}
         ORDER BY block_height DESC, tx_index ASC
         LIMIT ?`,
      )
      .all(...args) as unknown as TxRow[];
  }

  getOpeningByTxid(txid: string): ContractOpeningRow | undefined {
    return this.db
      .prepare('SELECT * FROM indexer_contract_openings WHERE txid = ?')
      .get(txid) as unknown as ContractOpeningRow | undefined;
  }

  getOpeningsByHash(openingHash: string): ContractOpeningRow[] {
    return this.db
      .prepare(
        'SELECT * FROM indexer_contract_openings WHERE opening_hash = ? ORDER BY first_seen_at ASC',
      )
      .all(openingHash.toLowerCase()) as unknown as ContractOpeningRow[];
  }

  getReceiptsByTxid(txid: string): ReceiptRow[] {
    return this.db
      .prepare('SELECT * FROM indexer_receipts WHERE txid = ? ORDER BY verified_at DESC')
      .all(txid) as unknown as ReceiptRow[];
  }

  getReceiptByHash(receiptHash: string): ReceiptRow | undefined {
    return this.db
      .prepare('SELECT * FROM indexer_receipts WHERE receipt_hash = ?')
      .get(receiptHash.toLowerCase()) as unknown as ReceiptRow;
  }

  saveReceipt(receipt: {
    receiptHash: string;
    txid: string | null;
    blockHash: string | null;
    receiptKind: 'payment' | 'object';
    receiptHex: string;
    valid: boolean;
    verificationJson: string;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO indexer_receipts (
          receipt_hash, txid, block_hash, receipt_kind, receipt_hex,
          valid, verification_json, verified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(receipt_hash) DO UPDATE SET
          txid = COALESCE(excluded.txid, indexer_receipts.txid),
          block_hash = COALESCE(excluded.block_hash, indexer_receipts.block_hash),
          valid = excluded.valid,
          verification_json = excluded.verification_json,
          verified_at = excluded.verified_at`,
      )
      .run(
        receipt.receiptHash.toLowerCase(),
        receipt.txid,
        receipt.blockHash ? receipt.blockHash.toLowerCase() : null,
        receipt.receiptKind,
        receipt.receiptHex,
        receipt.valid ? 1 : 0,
        receipt.verificationJson,
        now,
      );
  }

  getCounts(): IndexerCounts {
    const blocks = (this.db.prepare('SELECT COUNT(*) AS c FROM indexer_blocks WHERE canonical = 1').get() as { c: number }).c;
    const blocksWithBody = (this.db.prepare('SELECT COUNT(*) AS c FROM indexer_blocks WHERE canonical = 1 AND body_available = 1').get() as { c: number }).c;
    const txs = (this.db.prepare('SELECT COUNT(*) AS c FROM indexer_txs WHERE canonical = 1').get() as { c: number }).c;
    const openings = (this.db.prepare('SELECT COUNT(*) AS c FROM indexer_contract_openings').get() as { c: number }).c;
    const receipts = (this.db.prepare('SELECT COUNT(*) AS c FROM indexer_receipts').get() as { c: number }).c;
    const reorgs = (this.db.prepare('SELECT COUNT(*) AS c FROM indexer_reorg_events').get() as { c: number }).c;
    const gaps = (this.db.prepare('SELECT COUNT(*) AS c FROM indexer_sync_gaps').get() as { c: number }).c;
    const mempoolPending = (this.db.prepare(`SELECT COUNT(*) AS c FROM indexer_mempool_txs WHERE status = 'pending'`).get() as { c: number }).c;
    return {
      blocks,
      blocks_with_body: blocksWithBody,
      txs,
      openings,
      receipts,
      reorgs,
      gaps,
      mempool_pending: mempoolPending,
    };
  }

  checkpointPassive(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      // Best-effort checkpoint on shutdown (no-op for :memory:).
    }
  }

  close(): void {
    this.checkpointPassive();
    this.db.close();
  }
}
