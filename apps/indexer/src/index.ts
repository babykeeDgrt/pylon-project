import { serve } from '@hono/node-server';
import { createIndexerApp } from './app.js';
import { loadConfig } from './config.js';
import { IndexerEngine } from './engine.js';
import { Parano1dRpcClient } from './rpc-client.js';
import { IndexerStore } from './store.js';

const config = loadConfig();
const store = new IndexerStore(config.dbPath);
const rpc = new Parano1dRpcClient({
  urls: config.rpcUrls,
  timeoutMs: config.rpcTimeoutMs,
});
const engine = new IndexerEngine({ store, rpc, config });
const app = createIndexerApp({ store, rpc, config });

const server = serve(
  {
    fetch: app.fetch,
    hostname: config.host,
    port: config.port,
  },
  (info) => {
    console.log(
      `[indexer] listening on http://${info.address}:${info.port} (db=${config.dbPath}, rpc=${config.rpcUrls.join(',')})`,
    );
  },
);

engine.start();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[indexer] received ${signal}, shutting down cleanly...`);
  try {
    await engine.stop();
  } finally {
    store.close();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5_000).unref();
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
