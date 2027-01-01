import { existsSync } from 'node:fs';
import { Server as HttpServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createFullApp } from './app.js';
import { loadConfig, type AppConfig } from './config.js';
import {
  LocalAuthStore,
  createSqliteNodesRepository,
  createSqliteSharedApiKeysRepository,
  createSupabaseNodesRepository,
  createSupabaseSharedApiKeysRepository,
  type NodesStore,
  type SharedApiKeysStore,
} from './db/index.js';
import {
  createLocalTokenVerifier,
  createSupabaseTokenVerifier,
  createUserAuthMiddleware,
} from './middleware/index.js';
import {
  DEFAULT_LIFECYCLE_INTERVAL_MS,
  createDockerClient,
  createLifecycleWorker,
  createNodeProvisionerService,
  type LifecycleWorker,
} from './provisioner/index.js';
import { checkHardware, createCipher, type HardwareCheckResult } from './security/index.js';
import { createSharedPoolManager, type SharedPoolManager } from './shared-pool/index.js';
import {
  createSqliteWebhookStore,
  createSupabaseWebhookStore,
  createWebhookWorker,
  type WebhookStore,
  type WebhookWorker,
} from './webhooks/index.js';

export const HTTP_SERVER_TIMEOUT_MS = 0;
export const HTTP_SERVER_REQUEST_TIMEOUT_MS = 300_000;
export const HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS = 65_000;
export const HTTP_SERVER_HEADERS_TIMEOUT_MS = 66_000;

export interface StartedServer {
  config: AppConfig;
  repo: NodesStore;
  sharedKeysRepo: SharedApiKeysStore;
  webhookStore: WebhookStore;
  sharedPool: SharedPoolManager;
  lifecycleWorker: LifecycleWorker;
  webhookWorker: WebhookWorker | null;
  hardwareCheck: HardwareCheckResult;
  close: () => Promise<void>;
}

/**
 * Loads config, runs the hardware compatibility check, initializes the configured store
 * (Supabase Postgres or local-test SQLite) and auth verifier, starts the 3-stage billing
 * lifecycle worker, and binds the Hono HTTP server.
 */
export async function startServer(options: { env?: NodeJS.ProcessEnv } = {}): Promise<StartedServer> {
  const config = loadConfig(options.env);

  const hardwareCheck = await checkHardware({
    image: config.parano1dImage,
  });

  if (hardwareCheck.supported) {
    console.info(`[pylon] ${hardwareCheck.message}`);
  } else {
    console.error(`[pylon] FATAL: ${hardwareCheck.message}`);
    if (hardwareCheck.stderr) {
      console.error(`[pylon] stderr: ${hardwareCheck.stderr.trim()}`);
    }
    throw new Error(`Unsupported hardware: ${hardwareCheck.message}`);
  }

  const cipher = createCipher(config.encryptionMasterKey);

  let repo: NodesStore;
  let sharedKeysRepo: SharedApiKeysStore;
  let webhookStore: WebhookStore;
  let localAuth: LocalAuthStore | undefined;
  let userAuth: ReturnType<typeof createUserAuthMiddleware>;

  if (config.authMode === 'supabase') {
    if (!config.supabaseUrl || !config.supabaseAnonKey || !config.supabaseServiceRoleKey) {
      throw new Error('Supabase configuration is required when AUTH_MODE=supabase');
    }
    repo = createSupabaseNodesRepository({
      supabaseUrl: config.supabaseUrl,
      serviceRoleKey: config.supabaseServiceRoleKey,
      cipher,
    });
    sharedKeysRepo = createSupabaseSharedApiKeysRepository({
      supabaseUrl: config.supabaseUrl,
      serviceRoleKey: config.supabaseServiceRoleKey,
    });
    webhookStore = createSupabaseWebhookStore({
      supabaseUrl: config.supabaseUrl,
      serviceRoleKey: config.supabaseServiceRoleKey,
      cipher,
    });
    userAuth = createUserAuthMiddleware(
      createSupabaseTokenVerifier({
        supabaseUrl: config.supabaseUrl,
        supabaseAnonKey: config.supabaseAnonKey,
      }),
    );
  } else {
    const sqlite = createSqliteNodesRepository(config.databasePath, cipher);
    repo = sqlite.repo;
    sharedKeysRepo = createSqliteSharedApiKeysRepository(sqlite.db);
    webhookStore = createSqliteWebhookStore(sqlite.db, cipher);
    localAuth = new LocalAuthStore(sqlite.db);
    userAuth = createUserAuthMiddleware(createLocalTokenVerifier(localAuth));
  }

  let lifecycleWorker: LifecycleWorker | null = null;
  let webhookWorker: WebhookWorker | null = null;
  let sharedPool: SharedPoolManager | null = null;

  try {
    const docker = createDockerClient();
    const provisioner = createNodeProvisionerService({ config, repo, docker, cipher });
    sharedPool = createSharedPoolManager({
      sharedPoolUrls: config.sharedPoolUrls,
      sharedPoolSize: config.sharedPoolSize,
      pollIntervalMs: config.sharedPoolPollIntervalMs,
      dockerNetwork: config.dockerNetwork,
      parano1dImage: config.parano1dImage,
      parano1dNetwork: config.parano1dNetwork,
      nodeMemoryLimit: config.nodeMemoryLimit,
      nodeCpuLimit: config.nodeCpuLimit,
      rpcGatewayPort: config.rpcGatewayPort,
      docker,
    });
    if (config.sharedPoolUrls.length === 0 && config.sharedPoolSize > 0) {
      try {
        await sharedPool.ensurePoolContainers();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          `[pylon] Shared pool container initialization failed (continuing startup): ${message}`,
        );
      }
    }
    sharedPool.start();

    lifecycleWorker = createLifecycleWorker({
      store: repo,
      suspendNode: (nodeId, opts) => provisioner.suspendNode(nodeId, opts),
      deleteNode: (nodeId) => provisioner.deleteNode(nodeId),
      suspendedGraceDays: config.suspendedGraceDays,
      intervalMs: DEFAULT_LIFECYCLE_INTERVAL_MS,
    });
    lifecycleWorker.start();

    if (config.indexerUrl) {
      webhookWorker = createWebhookWorker({
        indexerUrl: config.indexerUrl,
        store: webhookStore,
        allowInsecureLocalhost: config.authMode === 'local-test',
        logger: {
          info: (msg, meta) => console.info(`[pylon] ${msg}`, meta ?? ''),
          warn: (msg, meta) => console.warn(`[pylon] ${msg}`, meta ?? ''),
          error: (msg, meta) => console.error(`[pylon] ${msg}`, meta ?? ''),
        },
      });
      webhookWorker.start();
    }

    const staticDir = config.staticDir ? resolve(config.staticDir) : undefined;
    if (staticDir && !existsSync(staticDir)) {
      console.warn(`[pylon] STATIC_DIR does not exist, static serving disabled: ${staticDir}`);
    }

    const app = createFullApp({
      config,
      repo,
      provisioner,
      userAuth,
      localAuth,
      sharedKeysRepo,
      sharedPool,
      webhookStore,
      allowInsecureWebhookLocalhost: config.authMode === 'local-test',
      hardwareCheck,
      staticDir,
      trustProxy: config.trustProxy,
    });

    const server = await new Promise<ReturnType<typeof serve>>((resolveServer, rejectServer) => {
      const srv = serve(
        {
          fetch: app.fetch,
          hostname: config.host,
          port: config.port,
        },
        () => {
          srv.off('error', onError);
          resolveServer(srv);
        },
      );
      const onError = (err: Error) => {
        rejectServer(err);
      };
      if (srv instanceof HttpServer) {
        srv.timeout = HTTP_SERVER_TIMEOUT_MS;
        srv.requestTimeout = HTTP_SERVER_REQUEST_TIMEOUT_MS;
        srv.keepAliveTimeout = HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS;
        srv.headersTimeout = HTTP_SERVER_HEADERS_TIMEOUT_MS;
      }
      srv.once('error', onError);
    });

    console.info(
      `[pylon] Control plane listening on http://${config.host}:${config.port} ` +
        `(authMode=${config.authMode}, maxNodes=${config.maxConcurrentNodes}, ` +
        `graceDays=${config.suspendedGraceDays}, trustProxy=${config.trustProxy}, ` +
        `staticDir=${staticDir && existsSync(staticDir) ? staticDir : 'disabled'})`,
    );

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      lifecycleWorker?.stop();
      webhookWorker?.stop();
      sharedPool?.stop();
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) {
            rejectClose(err);
          } else {
            resolveClose();
          }
        });
      });
      webhookStore.close();
      sharedKeysRepo.close();
      repo.close();
    };

    return {
      config,
      repo,
      sharedKeysRepo,
      webhookStore,
      sharedPool,
      lifecycleWorker,
      webhookWorker,
      hardwareCheck,
      close,
    };
  } catch (err) {
    lifecycleWorker?.stop();
    webhookWorker?.stop();
    sharedPool?.stop();
    webhookStore.close();
    sharedKeysRepo.close();
    repo.close();
    throw err;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  let shuttingDown = false;
  let activeServer: StartedServer | null = null;

  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.info(`[pylon] Received ${signal}, shutting down...`);
    if (!activeServer) {
      process.exit(0);
      return;
    }
    void activeServer
      .close()
      .then(() => {
        console.info('[pylon] Shutdown complete');
        process.exit(0);
      })
      .catch((err) => {
        console.error('[pylon] Error during shutdown:', err);
        process.exit(1);
      });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  void startServer()
    .then((started) => {
      activeServer = started;
    })
    .catch((err) => {
      console.error('[pylon] Failed to start control plane:', err);
      process.exit(1);
    });
}
