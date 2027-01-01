import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createIndexerApp } from './app.js';
import type { IndexerConfig } from './config.js';
import { IndexerEngine } from './engine.js';
import { parseBlockDetails } from './parsers.js';
import {
  extractJsonRpcEnvelopeRaw,
  extractObjectFieldsRaw,
  parseRawSignedSafeInt,
  parseRawU64String,
  quoteUnsafeJsonIntegers,
} from './raw-json.js';
import { Parano1dRpcClient, RpcError } from './rpc-client.js';
import { IndexerStore, computeSha256Hex } from './store.js';

function h(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function makeConfig(overrides: Partial<IndexerConfig> = {}): IndexerConfig {
  return {
    host: '127.0.0.1',
    port: 8090,
    dbPath: ':memory:',
    rpcUrls: ['http://node-1:9602', 'http://node-2:9602'],
    rpcTimeoutMs: 5_000,
    mempoolPollMs: 1_500,
    blockPollMs: 2_500,
    backfillIntervalMs: 1_000,
    backfillBatchSize: 5,
    mempoolConcurrency: 4,
    evictionGraceMs: 600_000,
    retentionWindowBlocks: 42,
    finalityDepthBlocks: 18,
    stalePollThresholdMs: 60_000,
    healthMaxLagBlocks: 20,
    eventMaxRows: 500_000,
    eventPruneIntervalMs: 3_600_000,
    ...overrides,
  };
}

interface MockBlock {
  height: number;
  hash: string;
  prev_hash: string;
  timestamp: number;
  state_root: string;
  txs: Array<{
    txid: string;
    position: number;
    fee_micronoid: string; // raw JSON numeric token (supports u64 > MAX_SAFE_INTEGER)
    creation_id?: string;
    contract: 'call' | 'close' | null;
  }>;
}

function renderBlockDetailsRaw(block: MockBlock, retained: boolean): string {
  const header =
    `{"height":${block.height},"hash":"${block.hash}","prev_hash":"${block.prev_hash}",` +
    `"state_root":"${block.state_root}","timestamp":${block.timestamp}}`;
  if (!retained) {
    return `{"header":${header},"retained":null}`;
  }
  const txs = block.txs
    .map(
      (tx) =>
        `{"position":${tx.position},"txid":"${tx.txid}","fee_micronoid":${tx.fee_micronoid},` +
        `"contract":${tx.contract === null ? 'null' : `"${tx.contract}"`},` +
        `"outputs":[{"creation_id":${tx.creation_id ?? '9223372036855223358'},"amount_micronoid":500000}]}`,
    )
    .join(',');
  return `{"header":${header},"retained":{"transactions":[${txs}]}}`;
}

function makeChain(startHeight: number, endHeight: number, tag: string, prevHash?: string): Map<number, MockBlock> {
  const chain = new Map<number, MockBlock>();
  let parent = prevHash ?? '0'.repeat(64);
  for (let height = startHeight; height <= endHeight; height += 1) {
    const hash = h(`${tag}:block:${height}`);
    chain.set(height, {
      height,
      hash,
      prev_hash: parent,
      timestamp: 1_700_000_000 + height * 30,
      state_root: h(`${tag}:state:${height}`),
      txs: [
        {
          txid: h(`${tag}:tx:${height}:0`),
          position: 0,
          fee_micronoid: '5000',
          contract: null,
        },
      ],
    });
    parent = hash;
  }
  return chain;
}

function createMockFetch(state: {
  chain: Map<number, MockBlock>;
  mempool: Map<string, { contract_opening_hex: string | null }>;
  retentionWindow?: number;
  toctouOverride?: (method: string, params: unknown[]) => string | null;
  verifyReceiptHandler?: (method: string, hex: string) => Response;
}): typeof fetch {
  const retention = state.retentionWindow ?? 42;
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      id: number;
      method: string;
      params: unknown[];
    };

    if (state.toctouOverride) {
      const overridden = state.toctouOverride(body.method, body.params ?? []);
      if (overridden !== null) {
        return new Response(`{"jsonrpc":"2.0","id":${body.id},"result":${overridden}}`, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    const heights = [...state.chain.keys()].sort((a, b) => a - b);
    const tipHeight = heights[heights.length - 1] ?? 0;
    const tipBlock = state.chain.get(tipHeight)!;

    switch (body.method) {
      case 'paranoid_getChainInfo':
        return new Response(
          `{"jsonrpc":"2.0","id":${body.id},"result":{"height":${tipHeight},"best_hash":"${tipBlock.hash}"}}`,
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      case 'paranoid_getBlockHash': {
        const height = Number(body.params[0]);
        const block = state.chain.get(height);
        return new Response(
          `{"jsonrpc":"2.0","id":${body.id},"result":${block ? `"${block.hash}"` : 'null'}}`,
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      case 'paranoid_getBlockDetails': {
        const height = Number(body.params[0]);
        const block = state.chain.get(height);
        if (!block) {
          return new Response(`{"jsonrpc":"2.0","id":${body.id},"result":null}`, { status: 200 });
        }
        const retained = tipHeight - height < retention;
        return new Response(
          `{"jsonrpc":"2.0","id":${body.id},"result":${renderBlockDetailsRaw(block, retained)}}`,
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      case 'paranoid_getMempoolInfo': {
        const txs = [...state.mempool.keys()].map((txid) => `{"tx_hash":"${txid}"}`).join(',');
        return new Response(
          `{"jsonrpc":"2.0","id":${body.id},"result":{"size":${state.mempool.size},"txs":[${txs}]}}`,
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      case 'paranoid_getMempoolEntry': {
        const txid = String(body.params[0]);
        const entry = state.mempool.get(txid);
        if (!entry) {
          return new Response(`{"jsonrpc":"2.0","id":${body.id},"result":null}`, { status: 200 });
        }
        const opening =
          entry.contract_opening_hex === null ? 'null' : `"${entry.contract_opening_hex}"`;
        return new Response(
          `{"jsonrpc":"2.0","id":${body.id},"result":{"tx_hash":"${txid}","fee_micronoid":5800,"contract_opening_hex":${opening}}}`,
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      case 'paranoid_verifyReceipt':
      case 'paranoid_verifyObjectReceipt': {
        const hex = String(body.params[0] ?? '');
        if (state.verifyReceiptHandler) {
          return state.verifyReceiptHandler(body.method, hex);
        }
        return new Response(
          `{"jsonrpc":"2.0","id":${body.id},"error":{"code":-32000,"message":"invalid receipt"}}`,
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      default:
        return new Response(
          `{"jsonrpc":"2.0","id":${body.id},"error":{"code":-32601,"message":"method not found"}}`,
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
    }
  }) as typeof fetch;
}

describe('lossless u64 & schema invariants', () => {
  it('preserves unquoted u64 integers exceeding Number.MAX_SAFE_INTEGER verbatim', () => {
    const raw =
      `{"header":{"height":447550,"hash":"${h('b1')}","prev_hash":"${h('b0')}","timestamp":1700000000,"state_root":"${h('s1')}"},` +
      `"retained":{"transactions":[{"position":0,"txid":"${h('t1')}","fee_micronoid":18446744073709551615,"contract":"call",` +
      `"outputs":[{"creation_id":9223372036855223358,"amount_micronoid":500000}]}]}}`;

    const parsed = parseBlockDetails(raw);
    expect(parsed).not.toBeNull();
    expect(parsed!.txs[0]!.feeMicronoid).toBe('18446744073709551615');
    expect(parsed!.txs[0]!.contractKind).toBe('call');
    expect(parsed!.txs[0]!.rawJson).toContain('"creation_id":9223372036855223358');
  });

  it('enforces foreign keys, hash PK, partial unique canonical height, and non-unique opening_hash', () => {
    const store = new IndexerStore(':memory:');
    try {
      const fk = store.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      expect(fk.foreign_keys).toBe(1);

      // Orphan block insert fails if tx references nonexistent block_hash
      expect(() => {
        store.db
          .prepare(
            `INSERT INTO indexer_txs (txid, block_hash, block_height, tx_index, canonical, finalized, raw_json, indexed_at)
             VALUES (?, ?, 1, 0, 1, 0, '{}', '2027-01-01T00:00:00Z')`,
          )
          .run(h('t1'), h('missing'));
      }).toThrow();

      // Two canonical blocks at same height MUST fail partial unique index
      store.commitCanonicalBlock(
        {
          hash: h('a1'),
          height: 10,
          parentHash: h('a0'),
          timestampUnix: 100,
          stateRoot: null,
          historyTerminal: null,
          txCount: 0,
          bodyAvailable: true,
          canonical: true,
          finalized: false,
          rawHeaderJson: '{}',
          rawBlockJson: null,
          rawDetailsJson: '{}',
        },
        [],
        10,
        18,
      );

      expect(() => {
        store.db
          .prepare(
            `INSERT INTO indexer_blocks (hash, height, parent_hash, tx_count, body_available, canonical, finalized, raw_header_json, indexed_at)
             VALUES (?, 10, ?, 0, 1, 1, 0, '{}', '2027-01-01T00:00:00Z')`,
          )
          .run(h('b1'), h('a0'));
      }).toThrow();

      // Non-unique opening_hash allows two txs referencing identical opening bytes
      const openingHex = 'aa'.repeat(699);
      const openingHash = computeSha256Hex(openingHex);
      store.upsertMempoolObservation({
        txid: h('otx1'),
        rawEntryJson: '{}',
        contractOpeningHex: openingHex,
      });
      store.upsertMempoolObservation({
        txid: h('otx2'),
        rawEntryJson: '{}',
        contractOpeningHex: openingHex,
      });
      expect(store.getOpeningsByHash(openingHash)).toHaveLength(2);
    } finally {
      store.close();
    }
  });
});

describe('Parano1dRpcClient', () => {
  it('fails over on HTTP 500 and switches sticky primary, but never retries JSON-RPC errors', async () => {
    const calls: string[] = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      expect(init?.redirect).toBe('manual');
      if (url === 'http://node-1:9602') {
        return new Response('boom', { status: 500 });
      }
      return new Response('{"jsonrpc":"2.0","id":1,"result":{"height":42}}', { status: 200 });
    }) as typeof fetch;

    const client = new Parano1dRpcClient({
      urls: ['http://node-1:9602', 'http://node-2:9602'],
      fetchImpl: fetchMock,
    });

    const res = await client.callRaw('paranoid_getChainInfo', []);
    expect(res.failedOver).toBe(true);
    expect(res.nodeUrl).toBe('http://node-2:9602');
    expect(client.getActiveUrl()).toBe('http://node-2:9602');
    expect(calls).toEqual(['http://node-1:9602', 'http://node-2:9602']);

    // HTTP 200 JSON-RPC error must NOT trigger failover
    const rpcErrCalls: string[] = [];
    const errClient = new Parano1dRpcClient({
      urls: ['http://node-1:9602', 'http://node-2:9602'],
      fetchImpl: (async (input: string | URL | Request) => {
        rpcErrCalls.push(String(input));
        return new Response(
          '{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"bad params"}}',
          { status: 200 },
        );
      }) as typeof fetch,
    });

    await expect(errClient.callRaw('paranoid_getBlockDetails', ['bad'])).rejects.toThrow(RpcError);
    expect(rpcErrCalls).toEqual(['http://node-1:9602']);
  });

  it('rejects responses exceeding MAX_RPC_BODY_BYTES', async () => {
    const client = new Parano1dRpcClient({
      urls: ['http://node-1:9602'],
      maxBodyBytes: 32,
      fetchImpl: (async () =>
        new Response('{"jsonrpc":"2.0","id":1,"result":"' + 'x'.repeat(64) + '"}', {
          status: 200,
        })) as typeof fetch,
    });

    await expect(client.callRaw('paranoid_getBlock', [1])).rejects.toThrow(/MAX_RPC_BODY_BYTES/);
  });
});

describe('IndexerEngine & Hono API integration', () => {
  it('captures mempool openings, survives pruning past 42 blocks, and serves lossless proof API', async () => {
    const chain = makeChain(0, 5, 'main');
    const contractTxid = h('contract-tx-5');
    const openingHex = 'ab'.repeat(699);
    const openingHash = computeSha256Hex(openingHex);
    const mempool = new Map<string, { contract_opening_hex: string | null }>([
      [contractTxid, { contract_opening_hex: openingHex }],
    ]);

    const store = new IndexerStore(':memory:');
    const config = makeConfig();
    const rpc = new Parano1dRpcClient({
      urls: ['http://mock:9602'],
      fetchImpl: createMockFetch({ chain, mempool }),
    });
    const engine = new IndexerEngine({ store, rpc, config, logger: () => {} });
    const app = createIndexerApp({ store, rpc, config });

    try {
      // Loop A captures pending opening
      const mp = await engine.pollMempoolOnce();
      expect(mp.captured).toBe(1);

      // Mine contract tx into block 5
      chain.get(5)!.txs.push({
        txid: contractTxid,
        position: 1,
        fee_micronoid: '18446744073709551615',
        creation_id: '9223372036855223358',
        contract: 'call',
      });
      mempool.clear();

      await engine.pollBlocksOnce();

      // Advance chain past 42-block pruning cliff (to height 50)
      const ext = makeChain(6, 50, 'main-ext', chain.get(5)!.hash);
      for (const [k, v] of ext) chain.set(k, v);
      await engine.pollBlocksOnce();

      // Tx at height 5 is pruned on node (50 - 5 >= 42) and STILL served by indexer with lossless u64
      const txRes = await app.request(`/tx/${contractTxid}`);
      expect(txRes.status).toBe(200);
      expect(txRes.headers.get('X-Indexer-Lossless-Ints')).toBe('quoted');
      const txRaw = await txRes.text();
      expect(txRaw).toContain('"creation_id":"9223372036855223358"');
      expect(txRaw).toContain('"fee_micronoid":"18446744073709551615"');
      const txJson = JSON.parse(txRaw);
      expect(txJson.tx.raw_json.outputs[0].creation_id).toBe('9223372036855223358');
      expect(txJson.pruned_on_node_estimate).toBe(true);
      expect(txJson.opening.opening_hash).toBe(openingHash);
      expect(txJson.opening.contract_opening_hex).toBe(openingHex);

      // Verbatim unquoted u64 remains available via ?raw_ints=1
      const txRawRes = await app.request(`/tx/${contractTxid}?raw_ints=1`);
      expect(txRawRes.status).toBe(200);
      expect(txRawRes.headers.get('X-Indexer-Lossless-Ints')).toBe('raw');
      expect(await txRawRes.text()).toContain('"creation_id":9223372036855223358');

      // Lookup by opening_hash AND by txid
      const byHash = await app.request(`/contracts/openings/${openingHash}`);
      expect(byHash.status).toBe(200);
      const byHashJson = (await byHash.json()) as { opening: { txid: string } };
      expect(byHashJson.opening.txid).toBe(contractTxid);

      const missing = await app.request(`/contracts/openings/${h('never-seen')}`);
      expect(missing.status).toBe(404);
      const missingJson = (await missing.json()) as { reason: string };
      expect(missingJson.reason).toBe('not_captured_in_mempool');

      // Unified /proof/:query for opening_hash
      const proofRes = await app.request(`/proof/${openingHash}`);
      expect(proofRes.status).toBe(200);
      const proof = (await proofRes.json()) as {
        kind: string;
        pruned_on_node_estimate: boolean;
        header: { height: number };
      };
      expect(proof.kind).toBe('opening');
      expect(proof.pruned_on_node_estimate).toBe(true);
      expect(proof.header.height).toBe(5);
    } finally {
      store.close();
    }
  });

  it('handles 3-block reorg cleanly with no PK violation and relinks mempool txs', async () => {
    const chain = makeChain(0, 10, 'fork-a');
    const reMinedTxid = h('re-mined-tx');
    const droppedTxid = h('dropped-tx');
    const mempool = new Map<string, { contract_opening_hex: string | null }>([
      [reMinedTxid, { contract_opening_hex: 'cd'.repeat(699) }],
      [droppedTxid, { contract_opening_hex: null }],
    ]);

    const store = new IndexerStore(':memory:');
    const config = makeConfig();
    const rpc = new Parano1dRpcClient({
      urls: ['http://mock:9602'],
      fetchImpl: createMockFetch({ chain, mempool }),
    });
    const engine = new IndexerEngine({ store, rpc, config, logger: () => {} });

    try {
      await engine.pollMempoolOnce();

      // Mine both txs on fork A (heights 8 and 9)
      chain.get(8)!.txs.push({ txid: reMinedTxid, position: 1, fee_micronoid: '5000', contract: 'call' });
      chain.get(9)!.txs.push({ txid: droppedTxid, position: 1, fee_micronoid: '5000', contract: null });
      const oldHash8 = chain.get(8)!.hash;
      await engine.pollBlocksOnce();

      expect(store.db.prepare(`SELECT status, mined_block_hash FROM indexer_mempool_txs WHERE txid = ?`).get(reMinedTxid))
        .toEqual({ status: 'mined', mined_block_hash: oldHash8 });

      // Trigger 3-block reorg at ancestor height 7 (replacing 8, 9, 10)
      const forkB = makeChain(8, 10, 'fork-b', chain.get(7)!.hash);
      forkB.get(9)!.txs.push({ txid: reMinedTxid, position: 1, fee_micronoid: '6000', contract: 'call' });
      const newHash9 = forkB.get(9)!.hash;
      for (const [k, v] of forkB) chain.set(k, v);

      const res = await engine.pollBlocksOnce();
      expect(res.reorgDepth).toBe(3);
      expect(res.halted).toBe(false);

      // Orphaned block 8 is canonical = 0; winning block 8 is canonical = 1
      expect(store.getBlockByHash(oldHash8)!.canonical).toBe(0);
      expect(store.getCanonicalBlockByHeight(8)!.hash).toBe(forkB.get(8)!.hash);

      // Re-mined tx is relinked to winning block 9; dropped tx is reset to pending
      expect(store.db.prepare(`SELECT status, mined_block_hash FROM indexer_mempool_txs WHERE txid = ?`).get(reMinedTxid))
        .toEqual({ status: 'mined', mined_block_hash: newHash9 });
      expect(store.db.prepare(`SELECT status, mined_block_hash FROM indexer_mempool_txs WHERE txid = ?`).get(droppedTxid))
        .toEqual({ status: 'pending', mined_block_hash: null });

      // Opening archive is preserved across reorg
      expect(store.getOpeningByTxid(reMinedTxid)).toBeDefined();

      // Reorg event logged
      expect(store.getCounts().reorgs).toBe(1);
    } finally {
      store.close();
    }
  });

  it('aborts commit on mid-poll TOCTOU mismatch without stitching mismatched header/body', async () => {
    const chain = makeChain(0, 5, 'toctou');
    let injectMismatch = true;

    const store = new IndexerStore(':memory:');
    const config = makeConfig();
    const rpc = new Parano1dRpcClient({
      urls: ['http://mock:9602'],
      fetchImpl: createMockFetch({
        chain,
        mempool: new Map(),
        toctouOverride: (method, params) => {
          if (injectMismatch && method === 'paranoid_getBlockHash' && Number(params[0]) === 5) {
            return `"${h('stale-hash-5')}"`;
          }
          return null;
        },
      }),
    });
    const engine = new IndexerEngine({ store, rpc, config, logger: () => {} });

    try {
      await engine.pollBlocksOnce();
      // Should have stopped before height 5 without committing mismatched block
      expect(store.getCanonicalBlockByHeight(4)).toBeDefined();
      expect(store.getCanonicalBlockByHeight(5)).toBeUndefined();

      // Once mismatch clears, next tick commits height 5 cleanly
      injectMismatch = false;
      await engine.pollBlocksOnce();
      expect(store.getCanonicalBlockByHeight(5)?.hash).toBe(chain.get(5)!.hash);
    } finally {
      store.close();
    }
  });

  it('records sync gap when jumping past 42-block pruning window and backfills headers via Loop C', async () => {
    const chain = makeChain(0, 60, 'gap');
    const store = new IndexerStore(':memory:');
    const config = makeConfig({ backfillBatchSize: 10 });
    const rpc = new Parano1dRpcClient({
      urls: ['http://mock:9602'],
      fetchImpl: createMockFetch({ chain, mempool: new Map() }),
    });
    const engine = new IndexerEngine({ store, rpc, config, logger: () => {} });

    try {
      const res = await engine.pollBlocksOnce();
      expect(res.gapRecorded).toBe(true);
      expect(res.ingested).toBe(42);
      expect(store.getLowestBodyHeight()).toBe(19);
      expect(store.getCounts().gaps).toBe(1);

      const backfilled = await engine.backfillHeadersOnce();
      expect(backfilled).toBe(10);
      const header0 = store.getCanonicalBlockByHeight(0);
      expect(header0).toBeDefined();
      expect(header0!.body_available).toBe(0);
      expect(header0!.finalized).toBe(1);
    } finally {
      store.close();
    }
  });

  it('halts Loop B and returns 503 /health when reorg exceeds 18-block finality boundary', async () => {
    const chain = makeChain(0, 25, 'deep-a');
    const store = new IndexerStore(':memory:');
    const config = makeConfig();
    const rpc = new Parano1dRpcClient({
      urls: ['http://mock:9602'],
      fetchImpl: createMockFetch({ chain, mempool: new Map() }),
    });
    const engine = new IndexerEngine({ store, rpc, config, logger: () => {} });
    const app = createIndexerApp({ store, rpc, config });

    try {
      await engine.pollBlocksOnce();
      expect((await app.request('/health')).status).toBe(200);

      // Replace entire history from height 0 (depth > 18)
      const deepFork = makeChain(0, 25, 'deep-b');
      for (const [k, v] of deepFork) chain.set(k, v);

      const res = await engine.pollBlocksOnce();
      expect(res.halted).toBe(true);
      expect(store.getSyncState().halted_reason).toMatch(/finality boundary/);

      const health = await app.request('/health');
      expect(health.status).toBe(503);
    } finally {
      store.close();
    }
  });

  it('verifies and caches portable receipts via POST /receipts/verify', async () => {
    const chain = makeChain(0, 3, 'rcpt');
    const txid = chain.get(2)!.txs[0]!.txid;
    const blockHash = chain.get(2)!.hash;

    const store = new IndexerStore(':memory:');
    const config = makeConfig();
    const rpc = new Parano1dRpcClient({
      urls: ['http://mock:9602'],
      fetchImpl: createMockFetch({
        chain,
        mempool: new Map(),
        verifyReceiptHandler: (_method, hex) => {
          if (hex === 'deadbeef') {
            return new Response(
              `{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"decode receipt: UnexpectedEof"}}`,
              { status: 200 },
            );
          }
          return new Response(
            `{"jsonrpc":"2.0","id":1,"result":{"valid":true,"txid":"${txid}","block_hash":"${blockHash}","height":2}}`,
            { status: 200 },
          );
        },
      }),
    });
    const engine = new IndexerEngine({ store, rpc, config, logger: () => {} });
    const app = createIndexerApp({ store, rpc, config });

    try {
      await engine.pollBlocksOnce();

      const okRes = await app.request('/receipts/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ receipt_hex: 'aabbccdd', kind: 'payment' }),
      });
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as { valid: boolean; header: { height: number } };
      expect(okJson.valid).toBe(true);
      expect(okJson.header.height).toBe(2);
      expect(store.getCounts().receipts).toBe(1);

      const badRes = await app.request('/receipts/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ receipt_hex: 'deadbeef', kind: 'object' }),
      });
      expect(badRes.status).toBe(400);
      const badJson = (await badRes.json()) as { valid: boolean; rpc_code: number | null };
      expect(badJson.valid).toBe(false);
      expect(badJson.rpc_code).toBe(-32000);
    } finally {
      store.close();
    }
  });

  it('handles raw-json scanner edge cases, negative JSON-RPC codes, and u64 bounds', () => {
    // Escaped quotes, backslashes, nested structures
    const raw = `{"msg":"hi \\"world\\" \\\\ ok","nested":{"arr":[1,{"k":"v]{"}]},"big":18446744073709551615,"tooBig":18446744073709551616}`;
    const fields = extractObjectFieldsRaw(raw);
    expect(fields).not.toBeNull();
    expect(fields!.get('msg')).toBe('"hi \\"world\\" \\\\ ok"');
    expect(fields!.get('nested')).toBe('{"arr":[1,{"k":"v]{"}]}');
    expect(parseRawU64String(fields!.get('big'))).toBe('18446744073709551615');
    expect(parseRawU64String(fields!.get('tooBig'))).toBeNull();

    // Truncated / malformed JSON returns null
    expect(extractObjectFieldsRaw('{"unterminated":"abc')).toBeNull();
    expect(extractObjectFieldsRaw('{"bad":[1,2}')).toBeNull();
    expect(extractObjectFieldsRaw('[1,2,3]')).toBeNull();

    // Negative JSON-RPC error codes survive verbatim
    const rpcErr = extractJsonRpcEnvelopeRaw(
      '{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"Invalid params"}}',
    );
    expect(rpcErr.ok).toBe(false);
    if (!rpcErr.ok && rpcErr.kind === 'rpc_error') {
      expect(rpcErr.code).toBe(-32602);
      expect(rpcErr.message).toBe('Invalid params');
    }
    expect(parseRawSignedSafeInt('-32000')).toBe(-32000);
    expect(parseRawSignedSafeInt('18446744073709551615')).toBeNull();
  });

  it('aborts commit when prev_hash disagrees with stored canonical parent mid-poll', async () => {
    const chain = makeChain(0, 4, 'parent-race');
    const badParent = h('wrong-parent');
    let corruptParent = true;

    const store = new IndexerStore(':memory:');
    const config = makeConfig();
    const rpc = new Parano1dRpcClient({
      urls: ['http://mock:9602'],
      fetchImpl: createMockFetch({
        chain,
        mempool: new Map(),
        toctouOverride: (method, params) => {
          if (corruptParent && method === 'paranoid_getBlockDetails' && Number(params[0]) === 4) {
            const b = chain.get(4)!;
            return renderBlockDetailsRaw({ ...b, prev_hash: badParent }, true);
          }
          return null;
        },
      }),
    });
    const engine = new IndexerEngine({ store, rpc, config, logger: () => {} });

    try {
      await engine.pollBlocksOnce();
      expect(store.getCanonicalBlockByHeight(3)).toBeDefined();
      expect(store.getCanonicalBlockByHeight(4)).toBeUndefined();

      corruptParent = false;
      await engine.pollBlocksOnce();
      expect(store.getCanonicalBlockByHeight(4)?.hash).toBe(chain.get(4)!.hash);
    } finally {
      store.close();
    }
  });

  it('handles longer winning fork reorg (2 blocks replaced by 4 blocks)', async () => {
    const chain = makeChain(0, 7, 'short-fork');
    const store = new IndexerStore(':memory:');
    const config = makeConfig();
    const rpc = new Parano1dRpcClient({
      urls: ['http://mock:9602'],
      fetchImpl: createMockFetch({ chain, mempool: new Map() }),
    });
    const engine = new IndexerEngine({ store, rpc, config, logger: () => {} });

    try {
      await engine.pollBlocksOnce();
      const orphaned6 = chain.get(6)!.hash;
      const orphaned7 = chain.get(7)!.hash;

      // Replace heights 6..7 with a longer branch 6..9 anchored at height 5
      const longFork = makeChain(6, 9, 'long-fork', chain.get(5)!.hash);
      for (const [k, v] of longFork) chain.set(k, v);

      const res = await engine.pollBlocksOnce();
      expect(res.reorgDepth).toBe(2);
      expect(res.halted).toBe(false);
      expect(store.getBlockByHash(orphaned6)!.canonical).toBe(0);
      expect(store.getBlockByHash(orphaned7)!.canonical).toBe(0);
      expect(store.getCanonicalBlockByHeight(6)!.hash).toBe(longFork.get(6)!.hash);
      expect(store.getCanonicalBlockByHeight(9)!.hash).toBe(longFork.get(9)!.hash);
      expect(store.getSyncState().tip_height).toBe(9);
    } finally {
      store.close();
    }
  });

  it('quotes only unsafe bare JSON integers so standard JSON.parse() preserves u64 precision', () => {
    const input =
      `{"creation_id":9223372036855223350,"u64_max":18446744073709551615,` +
      `"neg_unsafe":-9007199254740992,"pos_safe":9007199254740991,"neg_safe":-9007199254740991,` +
      `"height":447542,"float":1.234567890123456789,"exp":1e20,` +
      `"str_num":"9223372036855223350","escaped":"quote \\" 18446744073709551615 end"}`;
    const output = quoteUnsafeJsonIntegers(input);
    const parsed = JSON.parse(output) as Record<string, unknown>;

    expect(parsed.creation_id).toBe('9223372036855223350');
    expect(parsed.u64_max).toBe('18446744073709551615');
    expect(parsed.neg_unsafe).toBe('-9007199254740992');
    expect(parsed.pos_safe).toBe(9007199254740991);
    expect(parsed.neg_safe).toBe(-9007199254740991);
    expect(parsed.height).toBe(447542);
    expect(parsed.str_num).toBe('9223372036855223350');
    expect(parsed.escaped).toBe('quote " 18446744073709551615 end');

    // Additional delimiter positions: array element, immediately before `}` with no whitespace,
    // and fake JSON key/value pair inside a string literal.
    expect(quoteUnsafeJsonIntegers('[9223372036855223350, 1]')).toBe('["9223372036855223350", 1]');
    expect(quoteUnsafeJsonIntegers('{"creation_id":9223372036855223350}')).toBe(
      '{"creation_id":"9223372036855223350"}',
    );
    const fakeKeyJson = '{"note":"\\"creation_id\\":9223372036855223350"}';
    expect(quoteUnsafeJsonIntegers(fakeKeyJson)).toBe(fakeKeyJson);
    expect(JSON.parse(quoteUnsafeJsonIntegers(fakeKeyJson))).toEqual({
      note: '"creation_id":9223372036855223350',
    });
  });

  it('serves unsafe u64s as quoted strings by default on HTTP endpoints while supporting ?raw_ints=1', async () => {
    const store = new IndexerStore(':memory:');
    const config = makeConfig();
    const rpc = new Parano1dRpcClient({ urls: ['http://mock:9602'] });
    const app = createIndexerApp({ store, rpc, config });

    try {
      const bHash = h('u64-block');
      const pHash = h('u64-parent');
      const txid = h('u64-tx');
      const rawTxJson =
        `{"txid":"${txid}","fee_micronoid":500,"outputs":[{"creation_id":9223372036855223350,"amount":1000}]}`;

      store.commitCanonicalBlock(
        {
          height: 447542,
          hash: bHash,
          parentHash: pHash,
          timestampUnix: 1700000000,
          stateRoot: h('state'),
          historyTerminal: null,
          txCount: 1,
          bodyAvailable: true,
          canonical: true,
          finalized: false,
          rawHeaderJson: `{"height":447542,"hash":"${bHash}","prev_hash":"${pHash}"}`,
          rawBlockJson: null,
          rawDetailsJson: null,
        },
        [
          {
            txid,
            blockHash: bHash,
            blockHeight: 447542,
            txIndex: 0,
            contractKind: null,
            feeMicronoid: '500',
            canonical: true,
            finalized: false,
            rawJson: rawTxJson,
          },
        ],
        447542,
        18,
      );

      // Default response quotes unsafe integers so standard res.json() is lossless.
      const defaultRes = await app.request('/proof/447542');
      expect(defaultRes.status).toBe(200);
      expect(defaultRes.headers.get('X-Indexer-Lossless-Ints')).toBe('quoted');
      const defaultBody = (await defaultRes.json()) as {
        transactions: Array<{ block_height: number; raw_json: { outputs: Array<{ creation_id: unknown; amount: number }> } }>;
      };
      expect(defaultBody.transactions[0]!.block_height).toBe(447542);
      expect(defaultBody.transactions[0]!.raw_json.outputs[0]!.creation_id).toBe('9223372036855223350');
      expect(defaultBody.transactions[0]!.raw_json.outputs[0]!.amount).toBe(1000);

      // Opt-in ?raw_ints=1 preserves verbatim node JSON from SQLite.
      const rawRes = await app.request('/proof/447542?raw_ints=1');
      expect(rawRes.status).toBe(200);
      expect(rawRes.headers.get('X-Indexer-Lossless-Ints')).toBe('raw');
      const rawText = await rawRes.text();
      expect(rawText).toContain('"creation_id":9223372036855223350');

      // Stored SQLite row remains verbatim unquoted.
      const storedTx = store.getCanonicalTxByTxid(txid);
      expect(storedTx?.raw_json).toContain('"creation_id":9223372036855223350');
    } finally {
      store.close();
    }
  });
});

describe('indexer_events outbox, GET /events, and GET /stream', () => {
  it('emits all 10 event types transactionally with deterministic dedupe and supports pruneOldEvents', () => {
    const store = new IndexerStore(':memory:');
    const liveEvents: string[] = [];
    store.events.on('event', (evt: { type: string }) => {
      liveEvents.push(evt.type);
    });

    try {
      const openingHex = 'ab'.repeat(699);
      const mempoolTxid = h('evt-mempool-tx');
      const evictedTxid = h('evt-evicted-tx');
      const block0Hash = h('evt-b0');
      const block1Hash = h('evt-b1');
      const block1AltHash = h('evt-b1-alt');
      const callTxid = h('evt-call-tx');
      const closeTxid = h('evt-close-tx');

      // 1. mempool.tx + mempool.opening (and idempotent duplicate call)
      store.upsertMempoolObservation({
        txid: mempoolTxid,
        rawEntryJson: `{"txid":"${mempoolTxid}","creation_id":9223372036855223350}`,
        contractOpeningHex: openingHex,
        capturedFrom: 'mempool',
      });
      store.upsertMempoolObservation({
        txid: mempoolTxid,
        rawEntryJson: `{"txid":"${mempoolTxid}","creation_id":9223372036855223350}`,
        contractOpeningHex: openingHex,
        capturedFrom: 'mempool',
      });

      // 2. mempool.evicted
      store.upsertMempoolObservation({
        txid: evictedTxid,
        rawEntryJson: `{"txid":"${evictedTxid}"}`,
        contractOpeningHex: null,
        capturedFrom: 'mempool',
      });
      const evictedCount = store.evictStaleMempoolTxs(new Set(), '2999-01-01T00:00:00.000Z');
      expect(evictedCount).toBe(2);

      // 3. block.canonical + tx.mined + contract.call + contract.close
      store.commitCanonicalBlock(
        {
          height: 0,
          hash: block0Hash,
          parentHash: '0'.repeat(64),
          timestampUnix: 1700000000,
          stateRoot: h('evt-s0'),
          historyTerminal: null,
          txCount: 1,
          bodyAvailable: true,
          canonical: true,
          finalized: false,
          rawHeaderJson: `{"height":0,"hash":"${block0Hash}"}`,
          rawBlockJson: null,
          rawDetailsJson: null,
        },
        [
          {
            txid: callTxid,
            blockHash: block0Hash,
            blockHeight: 0,
            txIndex: 0,
            contractKind: 'call',
            feeMicronoid: '100',
            canonical: true,
            finalized: false,
            rawJson: `{"txid":"${callTxid}","creation_id":9223372036855223358}`,
          },
        ],
        0,
        18,
      );

      store.commitCanonicalBlock(
        {
          height: 1,
          hash: block1Hash,
          parentHash: block0Hash,
          timestampUnix: 1700000030,
          stateRoot: h('evt-s1'),
          historyTerminal: null,
          txCount: 1,
          bodyAvailable: true,
          canonical: true,
          finalized: false,
          rawHeaderJson: `{"height":1,"hash":"${block1Hash}"}`,
          rawBlockJson: null,
          rawDetailsJson: null,
        },
        [
          {
            txid: closeTxid,
            blockHash: block1Hash,
            blockHeight: 1,
            txIndex: 0,
            contractKind: 'close',
            feeMicronoid: '200',
            canonical: true,
            finalized: false,
            rawJson: `{"txid":"${closeTxid}"}`,
          },
        ],
        1,
        18,
      );

      // 4. block.finalized
      const finalizedCount = store.finalizeCanonicalUpTo(0);
      expect(finalizedCount).toBe(1);

      // 5. reorg.detected
      const rollback = store.rollbackToAncestor({
        commonAncestorHeight: 0,
        commonAncestorHash: block0Hash,
        newTipHash: block1AltHash,
      });
      expect(rollback.depth).toBe(1);
      expect(rollback.orphanedHashes).toEqual([block1Hash]);

      // 6. indexer.gap
      store.recordSyncGap(10, 25, 'pruned_before_capture');

      // 7. Rolled-back transaction must NOT emit to EventEmitter
      const countBeforeFail = liveEvents.length;
      expect(() =>
        store.runInTransaction(() => {
          store.db
            .prepare(
              `INSERT INTO indexer_events (event_id, type, block_height, block_hash, txid, payload_json, created_at)
               VALUES ('should-rollback', 'indexer.gap', 99, NULL, NULL, '{}', '2027-01-01T00:00:00.000Z')`,
            )
            .run();
          throw new Error('boom');
        }),
      ).toThrow('boom');
      expect(liveEvents.length).toBe(countBeforeFail);

      const { events } = store.listEvents({ sinceSeq: 0, limit: 100 });
      const types = new Set(events.map((e) => e.type));
      expect(types).toEqual(
        new Set([
          'mempool.tx',
          'mempool.opening',
          'mempool.evicted',
          'block.canonical',
          'tx.mined',
          'contract.call',
          'contract.close',
          'block.finalized',
          'reorg.detected',
          'indexer.gap',
        ]),
      );

      // Verify reorg payload shape
      const reorgEvt = events.find((e) => e.type === 'reorg.detected');
      expect(reorgEvt).toBeDefined();
      expect(JSON.parse(reorgEvt!.payload_json)).toMatchObject({
        ancestor_height: 0,
        orphaned_hashes: [block1Hash],
        depth: 1,
      });

      // Verify pruneOldEvents keeps only the latest N rows
      const totalBeforePrune = events.length;
      const pruned = store.pruneOldEvents(5);
      expect(pruned).toBe(totalBeforePrune - 5);
      const afterPrune = store.listEvents({ sinceSeq: 0, limit: 100 });
      expect(afterPrune.events.length).toBe(5);
      expect(afterPrune.latestSeq).toBe(events[events.length - 1]!.seq);
    } finally {
      store.close();
    }
  });

  it('serves GET /events with since_seq, types, limit clamping, and lossless u64 quoting', async () => {
    const store = new IndexerStore(':memory:');
    const config = makeConfig();
    const rpc = new Parano1dRpcClient({ urls: ['http://mock:9602'] });
    const app = createIndexerApp({ store, rpc, config });

    try {
      const bHash = h('ev-http-b0');
      const txid = h('ev-http-tx0');
      store.commitCanonicalBlock(
        {
          height: 5,
          hash: bHash,
          parentHash: h('ev-http-p'),
          timestampUnix: 1700000100,
          stateRoot: h('ev-http-s'),
          historyTerminal: null,
          txCount: 1,
          bodyAvailable: true,
          canonical: true,
          finalized: false,
          rawHeaderJson: `{"height":5,"hash":"${bHash}"}`,
          rawBlockJson: null,
          rawDetailsJson: null,
        },
        [
          {
            txid,
            blockHash: bHash,
            blockHeight: 5,
            txIndex: 0,
            contractKind: 'call',
            feeMicronoid: '999',
            canonical: true,
            finalized: false,
            rawJson: `{"txid":"${txid}","creation_id":9223372036855223350}`,
          },
        ],
        5,
        18,
      );

      // Default quoted u64 response
      const res = await app.request('/events?since_seq=0&limit=999');
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Indexer-Lossless-Ints')).toBe('quoted');
      const body = (await res.json()) as {
        events: Array<{
          seq: number;
          event_id: string;
          type: string;
          block_height: number | null;
          block_hash: string | null;
          txid: string | null;
          payload: { raw_json?: { creation_id?: unknown } };
          created_at: string;
        }>;
        latest_seq: number;
      };
      expect(body.events.map((e) => e.type)).toEqual(['block.canonical', 'tx.mined', 'contract.call']);
      expect(body.latest_seq).toBe(3);
      expect(body.events[1]!.payload.raw_json?.creation_id).toBe('9223372036855223350');

      // Raw mode preserves bare integer
      const rawRes = await app.request('/events?since_seq=1&types=tx.mined&raw_ints=1');
      expect(rawRes.status).toBe(200);
      expect(rawRes.headers.get('X-Indexer-Lossless-Ints')).toBe('raw');
      const rawText = await rawRes.text();
      expect(rawText).toContain('"creation_id":9223372036855223350');
      expect(rawText).toContain('"latest_seq":3');

      // Cursor filtering and limit clamping
      const filteredRes = await app.request('/events?since_seq=1&types=tx.mined,contract.call&limit=1');
      const filteredBody = (await filteredRes.json()) as {
        events: Array<{ seq: number; type: string }>;
        latest_seq: number;
      };
      expect(filteredBody.events).toHaveLength(1);
      expect(filteredBody.events[0]!.type).toBe('tx.mined');
      expect(filteredBody.latest_seq).toBe(3);
    } finally {
      store.close();
    }
  });

  it('streams SSE replay via Last-Event-ID, live tailing, keepalives, and cleans up on abort', async () => {
    const store = new IndexerStore(':memory:');
    const config = makeConfig();
    const rpc = new Parano1dRpcClient({ urls: ['http://mock:9602'] });
    const app = createIndexerApp({ store, rpc, config, streamKeepaliveMs: 25 });

    try {
      const tx1 = h('sse-tx-1');
      const tx2 = h('sse-tx-2');
      const tx3 = h('sse-tx-3');

      store.upsertMempoolObservation({
        txid: tx1,
        rawEntryJson: `{"txid":"${tx1}"}`,
        contractOpeningHex: null,
      });
      store.upsertMempoolObservation({
        txid: tx2,
        rawEntryJson: `{\n  "txid": "${tx2}",\n  "creation_id": 9223372036855223350\n}`,
        contractOpeningHex: null,
      });

      const ac = new AbortController();
      const res = await app.request(
        new Request('http://localhost/stream', {
          headers: { 'Last-Event-ID': '1' },
          signal: ac.signal,
        }),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('text/event-stream; charset=utf-8');
      expect(res.headers.get('Cache-Control')).toBe('no-cache, no-transform');
      expect(res.headers.get('Connection')).toBe('keep-alive');
      expect(res.headers.get('X-Accel-Buffering')).toBe('no');
      expect(res.headers.get('X-Indexer-Lossless-Ints')).toBe('quoted');

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const readUntil = async (predicate: (text: string) => boolean): Promise<string> => {
        while (!predicate(buffer)) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
        }
        return buffer;
      };

      // Should replay seq=2 (single-line JSON, quoted u64) and skip seq=1
      await readUntil((t) => t.includes('id: 2\n'));
      expect(buffer).not.toContain('id: 1\n');
      expect(buffer).toContain('event: mempool.tx\n');
      expect(buffer).toContain('"creation_id": "9223372036855223350"');

      // Live push while connected
      store.upsertMempoolObservation({
        txid: tx3,
        rawEntryJson: `{"txid":"${tx3}"}`,
        contractOpeningHex: null,
      });
      await readUntil((t) => t.includes('id: 3\n'));

      // Keepalive comment frame
      await readUntil((t) => t.includes(': keepalive\n\n'));

      expect(store.events.listenerCount('event')).toBe(1);

      // Abort must remove listeners and stop timers cleanly
      ac.abort();
      await reader.cancel().catch(() => {});
      expect(store.events.listenerCount('event')).toBe(0);
    } finally {
      store.close();
    }
  });

  it('registers listener before backfill, buffers/dedups mid-backfill events, and falls back on empty since_seq', async () => {
    const store = new IndexerStore(':memory:');
    const config = makeConfig();
    const rpc = new Parano1dRpcClient({ urls: ['http://mock:9602'] });
    const app = createIndexerApp({ store, rpc, config, streamKeepaliveMs: 60_000 });

    try {
      const tx1 = h('race-tx-1');
      const tx2 = h('race-tx-2');
      const tx3 = h('race-tx-3');

      store.upsertMempoolObservation({
        txid: tx1,
        rawEntryJson: `{"txid":"${tx1}"}`,
        contractOpeningHex: null,
      });
      store.upsertMempoolObservation({
        txid: tx2,
        rawEntryJson: `{"txid":"${tx2}"}`,
        contractOpeningHex: null,
      });

      const originalListEvents = store.listEvents.bind(store);
      let listenerCountDuringBackfill = 0;
      let injected = false;
      store.listEvents = (params) => {
        listenerCountDuringBackfill = store.events.listenerCount('event');
        const result = originalListEvents(params);
        if (!injected) {
          injected = true;
          // Emit a duplicate of seq=2 and a brand-new seq=3 while backfill is in flight.
          store.events.emit('event', result.events[result.events.length - 1]!);
          store.upsertMempoolObservation({
            txid: tx3,
            rawEntryJson: `{"txid":"${tx3}"}`,
            contractOpeningHex: null,
          });
        }
        return result;
      };

      const ac = new AbortController();
      const res = await app.request(
        new Request('http://localhost/stream?since_seq=', {
          headers: { 'Last-Event-ID': '1' },
          signal: ac.signal,
        }),
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-cache, no-transform');
      expect(listenerCountDuringBackfill).toBe(1);

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!buffer.includes('id: 3\n')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }

      const ids = Array.from(buffer.matchAll(/^id: (\d+)$/gm), (m) => Number(m[1]));
      // Empty ?since_seq= must fall back to Last-Event-ID=1 (skip seq=1).
      // Mid-backfill duplicate seq=2 must be dropped; seq=3 must arrive once and in order.
      expect(ids).toEqual([2, 3]);

      ac.abort();
      await reader.cancel().catch(() => {});
      expect(store.events.listenerCount('event')).toBe(0);
    } finally {
      store.close();
    }
  });

  it('periodically prunes indexer_events beyond eventMaxRows and clears timer on stop()', async () => {
    const store = new IndexerStore(':memory:');
    const logs: string[] = [];
    const rpc = new Parano1dRpcClient({
      urls: ['http://mock:9602'],
      fetchImpl: createMockFetch({
        chain: makeChain(0, 0, 'prune-chain'),
        mempool: new Map(),
      }),
    });
    const engine = new IndexerEngine({
      store,
      rpc,
      config: makeConfig({
        eventMaxRows: 3,
        eventPruneIntervalMs: 25,
        mempoolPollMs: 60_000,
        blockPollMs: 60_000,
        backfillIntervalMs: 60_000,
      }),
      logger: (msg) => logs.push(msg),
    });

    try {
      for (let i = 0; i < 6; i += 1) {
        const txid = h(`periodic-prune-tx-${i}`);
        store.upsertMempoolObservation({
          txid,
          rawEntryJson: `{"txid":"${txid}"}`,
          contractOpeningHex: null,
        });
      }
      expect(store.listEvents({ sinceSeq: 0, limit: 100 }).events).toHaveLength(6);

      engine.start();
      await new Promise((resolve) => setTimeout(resolve, 60));

      const afterFirstTick = store.listEvents({ sinceSeq: 0, limit: 100 });
      expect(afterFirstTick.events).toHaveLength(3);
      expect(logs.some((m) => /pruned \d+ old indexer_events rows/.test(m))).toBe(true);

      await engine.stop();

      // After stop(), timer must be cleared so new rows beyond maxRows are NOT pruned.
      for (let i = 6; i < 8; i += 1) {
        const txid = h(`periodic-prune-tx-${i}`);
        store.upsertMempoolObservation({
          txid,
          rawEntryJson: `{"txid":"${txid}"}`,
          contractOpeningHex: null,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(store.listEvents({ sinceSeq: 0, limit: 100 }).events).toHaveLength(5);
    } finally {
      await engine.stop();
      store.close();
    }
  });
});
