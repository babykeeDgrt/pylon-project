export interface IndexerConfig {
  host: string;
  port: number;
  dbPath: string;
  rpcUrls: string[];
  rpcTimeoutMs: number;
  mempoolPollMs: number;
  blockPollMs: number;
  backfillIntervalMs: number;
  backfillBatchSize: number;
  mempoolConcurrency: number;
  evictionGraceMs: number;
  retentionWindowBlocks: number;
  finalityDepthBlocks: number;
  stalePollThresholdMs: number;
  healthMaxLagBlocks: number;
  eventMaxRows: number;
  eventPruneIntervalMs: number;
}

function parseIntEnv(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name}: expected integer in [${min}, ${max}], got "${raw}"`);
  }
  return parsed;
}

function parseRpcUrls(raw: string | undefined): string[] {
  const value = (raw ?? 'http://parano1d-shared-pool-1:9602,http://parano1d-shared-pool-2:9602')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  if (value.length === 0) {
    throw new Error('INDEXER_RPC_URLS must contain at least one HTTP(S) URL');
  }

  for (const url of value) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Invalid RPC URL protocol in "${url}": only http/https are supported`);
    }
  }
  return value;
}

export function loadConfig(): IndexerConfig {
  return {
    host: process.env.HOST?.trim() || '0.0.0.0',
    port: parseIntEnv('PORT', 8090, 1, 65535),
    dbPath: process.env.INDEXER_DB_PATH?.trim() || '/data/indexer.db',
    rpcUrls: parseRpcUrls(process.env.INDEXER_RPC_URLS),
    rpcTimeoutMs: parseIntEnv('INDEXER_RPC_TIMEOUT_MS', 10_000, 500, 120_000),
    mempoolPollMs: parseIntEnv('INDEXER_MEMPOOL_POLL_MS', 1_500, 200, 60_000),
    blockPollMs: parseIntEnv('INDEXER_BLOCK_POLL_MS', 2_500, 200, 60_000),
    backfillIntervalMs: parseIntEnv('INDEXER_BACKFILL_INTERVAL_MS', 1_000, 100, 60_000),
    backfillBatchSize: parseIntEnv('INDEXER_BACKFILL_BATCH_SIZE', 5, 1, 50),
    mempoolConcurrency: parseIntEnv('INDEXER_MEMPOOL_CONCURRENCY', 4, 1, 16),
    evictionGraceMs: parseIntEnv('INDEXER_EVICTION_GRACE_MS', 10 * 60 * 1_000, 1_000, 24 * 60 * 60 * 1_000),
    retentionWindowBlocks: 42,
    finalityDepthBlocks: 18,
    stalePollThresholdMs: parseIntEnv('INDEXER_STALE_POLL_MS', 60_000, 5_000, 600_000),
    healthMaxLagBlocks: parseIntEnv('INDEXER_HEALTH_MAX_LAG_BLOCKS', 20, 1, 41),
    eventMaxRows: parseIntEnv('INDEXER_EVENT_MAX_ROWS', 500_000, 1_000, 10_000_000),
    eventPruneIntervalMs: parseIntEnv('INDEXER_EVENT_PRUNE_INTERVAL_MS', 3_600_000, 60_000, 86_400_000),
  };
}
