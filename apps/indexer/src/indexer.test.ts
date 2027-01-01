import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createIndexerApp } from './app.js';
import type { IndexerConfig } from './config.js';
import { IndexerEngine } from './engine.js';
import { parseBlockDetails } from './parsers.js';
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

      // Tx at height 5 is pruned on node (50 - 5 >= 42) but STILL served by indexer with lossless u64
      const txRes = await app.request(`/tx/${contractTxid}`);
      expect(txRes.status).toBe(200);
      const txRaw = await txRes.text();
      expect(txRaw).toContain('"creation_id":9223372036855223358');
      expect(txRaw).toContain('"fee_micronoid":"18446744073709551615"');
      const txJson = JSON.parse(txRaw);
      expect(txJson.pruned_on_node_estimate).toBe(true);
      expect(txJson.opening.opening_hash).toBe(openingHash);
      expect(txJson.opening.contract_opening_hex).toBe(openingHex);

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
      const badJson = (await badRes.json()) as { valid: boolean };
      expect(badJson.valid).toBe(false);
    } finally {
      store.close();
    }
  });
});
