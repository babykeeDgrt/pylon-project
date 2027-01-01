import type { IndexerConfig } from './config.js';
import {
  parseBlockDetails,
  parseBlockHashResult,
  parseChainInfo,
  parseMempoolEntry,
  parseMempoolInfo,
  toBlockInput,
} from './parsers.js';
import type { Parano1dRpcClient } from './rpc-client.js';
import type { IndexerStore } from './store.js';

const MAX_SEEN_MEMPOOL = 50_000;
const SEEN_MEMPOOL_TTL_MS = 2 * 60 * 60 * 1_000; // 2 hours
const MAX_TOCTOU_RETRIES = 3;

export interface IndexerEngineOptions {
  store: IndexerStore;
  rpc: Parano1dRpcClient;
  config: IndexerConfig;
  now?: () => Date;
  logger?: (msg: string) => void;
}

/**
 * Coordinates the three independent non-overlapping polling loops:
 * - Loop A: Mempool capture (1.5s) preserving 699-byte `contract_opening_hex`
 * - Loop B: Tip, block body & reorg engine (2.5s) with TOCTOU guard, atomic rollback & 18-block finality
 * - Loop C: Low-priority permanent header backfill from genesis up to first_body_height - 1
 */
export class IndexerEngine {
  private readonly store: IndexerStore;
  private readonly rpc: Parano1dRpcClient;
  private readonly config: IndexerConfig;
  private readonly now: () => Date;
  private readonly log: (msg: string) => void;

  private readonly seenMempool = new Map<string, number>();
  private mempoolInFlight = false;
  private blockInFlight = false;
  private backfillInFlight = false;
  private pruneInFlight = false;
  private running = false;
  private abortController = new AbortController();

  private mempoolTimer: ReturnType<typeof setInterval> | null = null;
  private blockTimer: ReturnType<typeof setInterval> | null = null;
  private backfillTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private activePromises = new Set<Promise<unknown>>();

  constructor(options: IndexerEngineOptions) {
    this.store = options.store;
    this.rpc = options.rpc;
    this.config = options.config;
    this.now = options.now ?? (() => new Date());
    this.log = options.logger ?? ((msg) => console.log(`[indexer] ${msg}`));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();

    this.scheduleMempoolPoll();
    this.scheduleBlockPoll();
    this.mempoolTimer = setInterval(() => this.scheduleMempoolPoll(), this.config.mempoolPollMs);
    this.blockTimer = setInterval(() => this.scheduleBlockPoll(), this.config.blockPollMs);
    this.backfillTimer = setInterval(
      () => this.scheduleBackfillPoll(),
      this.config.backfillIntervalMs,
    );
    this.pruneTimer = setInterval(
      () => this.scheduleEventPrune(),
      this.config.eventPruneIntervalMs,
    );
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.mempoolTimer) clearInterval(this.mempoolTimer);
    if (this.blockTimer) clearInterval(this.blockTimer);
    if (this.backfillTimer) clearInterval(this.backfillTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.mempoolTimer = null;
    this.blockTimer = null;
    this.backfillTimer = null;
    this.pruneTimer = null;

    this.abortController.abort();
    await Promise.allSettled([...this.activePromises]);
    this.store.checkpointPassive();
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.activePromises.add(promise);
    return promise.finally(() => {
      this.activePromises.delete(promise);
    });
  }

  private scheduleMempoolPoll(): void {
    if (!this.running || this.mempoolInFlight) return;
    void this.track(
      this.pollMempoolOnce().catch((err) => {
        if (!this.abortController.signal.aborted) {
          this.log(`mempool poll error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );
  }

  private scheduleBlockPoll(): void {
    if (!this.running || this.blockInFlight) return;
    void this.track(
      this.pollBlocksOnce().catch((err) => {
        if (!this.abortController.signal.aborted) {
          this.log(`block poll error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );
  }

  private scheduleBackfillPoll(): void {
    if (!this.running || this.backfillInFlight || this.blockInFlight || this.mempoolInFlight) {
      return;
    }
    void this.track(
      this.backfillHeadersOnce().catch((err) => {
        if (!this.abortController.signal.aborted) {
          this.log(`header backfill error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );
  }

  private scheduleEventPrune(): void {
    if (!this.running || this.pruneInFlight || this.blockInFlight || this.abortController.signal.aborted) {
      return;
    }
    void this.track(
      Promise.resolve()
        .then(() => this.pruneEventsOnce())
        .catch((err) => {
          if (!this.abortController.signal.aborted) {
            this.log(`event prune error: ${err instanceof Error ? err.message : String(err)}`);
          }
        }),
    );
  }

  pruneEventsOnce(): number {
    if (this.pruneInFlight || this.blockInFlight || this.abortController.signal.aborted) {
      return 0;
    }
    this.pruneInFlight = true;
    try {
      const pruned = this.store.pruneOldEvents(this.config.eventMaxRows);
      if (pruned > 0) {
        this.log(`pruned ${pruned} old indexer_events rows (max=${this.config.eventMaxRows})`);
      }
      return pruned;
    } finally {
      this.pruneInFlight = false;
    }
  }

  private pruneSeenMempool(nowMs: number): void {
    for (const [txid, seenAt] of this.seenMempool) {
      if (nowMs - seenAt > SEEN_MEMPOOL_TTL_MS) {
        this.seenMempool.delete(txid);
      }
    }
    while (this.seenMempool.size > MAX_SEEN_MEMPOOL) {
      const oldestKey = this.seenMempool.keys().next().value;
      if (oldestKey === undefined) break;
      this.seenMempool.delete(oldestKey);
    }
  }

  /**
   * Loop A: Poll mempool, capture new tx entries (bounded concurrency),
   * and archive non-null `contract_opening_hex` immutably.
   */
  async pollMempoolOnce(): Promise<{ seen: number; captured: number; evicted: number }> {
    if (this.mempoolInFlight) return { seen: 0, captured: 0, evicted: 0 };
    this.mempoolInFlight = true;
    const signal = this.abortController.signal;

    try {
      const infoRes = await this.rpc.callRaw('paranoid_getMempoolInfo', [], signal);
      const info = parseMempoolInfo(infoRes.resultRaw);
      const nowDate = this.now();
      const nowMs = nowDate.getTime();
      this.pruneSeenMempool(nowMs);

      const pendingSet = new Set(info.txHashes);
      const newTxids: string[] = [];

      for (const txid of info.txHashes) {
        if (this.seenMempool.has(txid)) {
          this.store.touchMempoolLastSeen(txid);
        } else {
          newTxids.push(txid);
        }
      }

      let captured = 0;
      const concurrency = Math.max(1, this.config.mempoolConcurrency);
      for (let i = 0; i < newTxids.length; i += concurrency) {
        if (signal.aborted) break;
        const batch = newTxids.slice(i, i + concurrency);
        await Promise.all(
          batch.map(async (txid) => {
            const entryRes = await this.rpc.callRaw('paranoid_getMempoolEntry', [txid], signal);
            const entry = parseMempoolEntry(txid, entryRes.resultRaw);
            if (!entry) return;
            this.store.upsertMempoolObservation({
              txid: entry.txHash,
              rawEntryJson: entry.rawEntryJson,
              contractOpeningHex: entry.contractOpeningHex,
              capturedFrom: 'mempool',
            });
            this.seenMempool.set(entry.txHash, nowMs);
            captured += 1;
          }),
        );
      }

      const cutoffIso = new Date(nowMs - this.config.evictionGraceMs).toISOString();
      const evicted = this.store.evictStaleMempoolTxs(pendingSet, cutoffIso);
      this.store.updateSyncState({ lastMempoolPoll: nowDate.toISOString() });

      return { seen: info.txHashes.length, captured, evicted };
    } finally {
      this.mempoolInFlight = false;
    }
  }

  /**
   * Loop B: Advance canonical tip, detect and atomically roll back reorgs (depth <= 17),
   * enforce TOCTOU hash/height/parent_hash verification, track finality (18 blocks),
   * and record pruning gaps when lagging > 42 blocks.
   */
  async pollBlocksOnce(): Promise<{
    ingested: number;
    reorgDepth: number;
    gapRecorded: boolean;
    halted: boolean;
  }> {
    if (this.blockInFlight) {
      return { ingested: 0, reorgDepth: 0, gapRecorded: false, halted: false };
    }
    this.blockInFlight = true;
    const signal = this.abortController.signal;

    let ingested = 0;
    let reorgDepth = 0;
    let gapRecorded = false;

    try {
      const state = this.store.getSyncState();
      if (state.halted_reason) {
        return { ingested: 0, reorgDepth: 0, gapRecorded: false, halted: true };
      }

      for (let retry = 0; retry <= MAX_TOCTOU_RETRIES; retry += 1) {
        const chainRes = await this.rpc.callRaw('paranoid_getChainInfo', [], signal);
        const chainInfo = parseChainInfo(chainRes.resultRaw);
        const targetTip = chainInfo.height;
        const pollTs = this.now().toISOString();

        this.store.updateSyncState({
          nodeHighestTip: targetTip,
          lastBlockPoll: pollTs,
        });

        let localState = this.store.getSyncState();
        let skipParentCheckForHeight: number | null = null;

        // Check for reorg at local canonical tip if we have already synced at least one block.
        if (localState.tip_height >= 0 && localState.tip_hash !== null) {
          const checkHeight = Math.min(localState.tip_height, targetTip);
          const localAtCheck = this.store.getCanonicalBlockByHeight(checkHeight);
          const nodeHashRes = await this.rpc.callRaw(
            'paranoid_getBlockHash',
            [checkHeight],
            signal,
          );
          const nodeHash = parseBlockHashResult(nodeHashRes.resultRaw);

          if (localAtCheck && nodeHash !== null && localAtCheck.hash !== nodeHash) {
            const ancestor = await this.findCommonAncestor(checkHeight, signal);
            if (ancestor === null) {
              const reason = `Reorg mismatch deeper than finality boundary (${this.config.finalityDepthBlocks} blocks) at tip ${localState.tip_height}`;
              this.log(`HALTING Loop B: ${reason}`);
              this.store.updateSyncState({ haltedReason: reason, lastBlockPoll: pollTs });
              return { ingested, reorgDepth, gapRecorded, halted: true };
            }

            const rollback = this.store.rollbackToAncestor({
              commonAncestorHeight: ancestor.height,
              commonAncestorHash: ancestor.hash,
              newTipHash: chainInfo.bestHash,
            });
            reorgDepth += rollback.depth;
            localState = this.store.getSyncState();
            this.log(
              `reorg rollback depth=${rollback.depth} old_tip=${rollback.oldTipHeight} ancestor=${ancestor.height}`,
            );
          }
        }

        let nextHeight = localState.tip_height + 1;
        if (nextHeight > targetTip) {
          // Up to date — still ensure finality watermark advances if needed.
          const finalizedThreshold = targetTip - this.config.finalityDepthBlocks;
          if (finalizedThreshold >= 0 && finalizedThreshold > localState.finalized_height) {
            this.store.finalizeCanonicalUpTo(finalizedThreshold);
          }
          return { ingested, reorgDepth, gapRecorded, halted: false };
        }

        // Gap > retention window (42 blocks): record gap and jump to targetTip - 41.
        const gap = targetTip - nextHeight + 1;
        if (gap > this.config.retentionWindowBlocks) {
          const jumpTo = Math.max(0, targetTip - (this.config.retentionWindowBlocks - 1));
          if (jumpTo > nextHeight) {
            this.store.recordSyncGap(nextHeight, jumpTo - 1, 'pruned_before_capture');
            gapRecorded = true;
            skipParentCheckForHeight = jumpTo;
            nextHeight = jumpTo;
            this.log(`gap > ${this.config.retentionWindowBlocks} blocks; jumping body sync to ${jumpTo}`);
          }
        }

        let toctouMismatch = false;
        for (let h = nextHeight; h <= targetTip; h += 1) {
          if (signal.aborted) {
            return { ingested, reorgDepth, gapRecorded, halted: false };
          }

          // Two separate HTTP calls for TOCTOU guard: getBlockHash(h) + getBlockDetails(h).
          const [hashRes, detailsRes] = await Promise.all([
            this.rpc.callRaw('paranoid_getBlockHash', [h], signal),
            this.rpc.callRaw('paranoid_getBlockDetails', [h], signal),
          ]);

          const expectedHash = parseBlockHashResult(hashRes.resultRaw);
          const details = parseBlockDetails(detailsRes.resultRaw);

          if (
            expectedHash === null ||
            details === null ||
            details.header.hash !== expectedHash ||
            details.header.height !== h
          ) {
            this.log(
              `TOCTOU mismatch at height ${h} (hash=${expectedHash} vs details=${details?.header.hash}/${details?.header.height}); aborting commit (retry ${retry + 1}/${MAX_TOCTOU_RETRIES})`,
            );
            toctouMismatch = true;
            break;
          }

          const shouldCheckParent = h > 0 && h !== skipParentCheckForHeight;
          if (shouldCheckParent) {
            const prevCanonical = this.store.getCanonicalBlockByHeight(h - 1);
            if (!prevCanonical || prevCanonical.hash !== details.header.parentHash) {
              this.log(
                `TOCTOU parent_hash mismatch at height ${h} (expected prev=${prevCanonical?.hash ?? 'missing'}, got=${details.header.parentHash}); aborting commit (retry ${retry + 1}/${MAX_TOCTOU_RETRIES})`,
              );
              toctouMismatch = true;
              break;
            }
          }

          this.store.commitCanonicalBlock(
            toBlockInput(details),
            details.txs,
            targetTip,
            this.config.finalityDepthBlocks,
          );
          ingested += 1;
        }

        if (!toctouMismatch) {
          return { ingested, reorgDepth, gapRecorded, halted: false };
        }
      }

      return { ingested, reorgDepth, gapRecorded, halted: false };
    } finally {
      this.blockInFlight = false;
    }
  }

  private async findCommonAncestor(
    startHeight: number,
    signal: AbortSignal,
  ): Promise<{ height: number; hash: string } | null> {
    const maxDepth = this.config.finalityDepthBlocks;
    const minHeight = Math.max(0, startHeight - maxDepth);

    for (let h = startHeight - 1; h >= minHeight; h -= 1) {
      const localBlock = this.store.getCanonicalBlockByHeight(h);
      if (!localBlock) {
        continue;
      }
      const nodeHashRes = await this.rpc.callRaw('paranoid_getBlockHash', [h], signal);
      const nodeHash = parseBlockHashResult(nodeHashRes.resultRaw);
      if (nodeHash !== null && nodeHash === localBlock.hash) {
        return { height: h, hash: localBlock.hash };
      }
    }

    return null;
  }

  /**
   * Loop C: Low-priority permanent header backfill from height 0 up to first_body_height - 1.
   */
  async backfillHeadersOnce(): Promise<number> {
    if (this.backfillInFlight) return 0;
    const lowestBodyHeight = this.store.getLowestBodyHeight();
    if (lowestBodyHeight === null || lowestBodyHeight <= 0) {
      return 0;
    }

    const state = this.store.getSyncState();
    let cursor = state.backfill_height;
    if (cursor >= lowestBodyHeight) {
      return 0;
    }

    this.backfillInFlight = true;
    const signal = this.abortController.signal;
    let backfilled = 0;

    try {
      const end = Math.min(lowestBodyHeight, cursor + this.config.backfillBatchSize);
      for (let h = cursor; h < end; h += 1) {
        if (signal.aborted) break;
        const existing = this.store.getCanonicalBlockByHeight(h);
        if (!existing) {
          const detailsRes = await this.rpc.callRaw('paranoid_getBlockDetails', [h], signal);
          const details = parseBlockDetails(detailsRes.resultRaw);
          if (details) {
            this.store.insertHeaderOnlyBlock(toBlockInput({ ...details, bodyAvailable: false, txs: [] }, true));
            backfilled += 1;
          }
        }
        cursor = h + 1;
      }

      this.store.updateSyncState({ backfillHeight: cursor });
      return backfilled;
    } finally {
      this.backfillInFlight = false;
    }
  }
}
