import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createFullApp } from './app.js';
import { loadConfig, type AppConfig } from './config.js';
import { createNodesRepository, type NodesRepository } from './db/index.js';
import {
  DEFAULT_REAPER_INTERVAL_MS,
  createDockerClient,
  createNodeProvisionerService,
  createTtlReaper,
  type TtlReaper,
} from './provisioner/index.js';
import { checkHardware, type HardwareCheckResult } from './security/index.js';

export interface StartedServer {
  config: AppConfig;
  repo: NodesRepository;
  reaper: TtlReaper;
  hardwareCheck: HardwareCheckResult;
  close: () => Promise<void>;
}

/**
 * Loads config, runs the hardware compatibility check, opens SQLite, starts the TTL reaper,
 * and binds the Hono HTTP server.
 */
export async function startServer(options: { env?: NodeJS.ProcessEnv } = {}): Promise<StartedServer> {
  const config = loadConfig(options.env);

  const hardwareCheck = await checkHardware({
    image: config.parano1dImage,
    mock: config.parano1dMock,
  });

  if (hardwareCheck.status === 'skipped_mock') {
    console.warn(`[noid-cloud] ${hardwareCheck.message}`);
  } else if (hardwareCheck.supported) {
    console.info(`[noid-cloud] ${hardwareCheck.message}`);
  } else {
    console.error(`[noid-cloud] FATAL: ${hardwareCheck.message}`);
    if (hardwareCheck.stderr) {
      console.error(`[noid-cloud] stderr: ${hardwareCheck.stderr.trim()}`);
    }
    throw new Error(`Unsupported hardware: ${hardwareCheck.message}`);
  }

  const repo = createNodesRepository(config.databasePath);
  let reaper: TtlReaper | null = null;

  try {
    const docker = createDockerClient();
    const provisioner = createNodeProvisionerService({ config, repo, docker });
    reaper = createTtlReaper({
      repo,
      destroyNode: (nodeId) => provisioner.destroyNode(nodeId),
      intervalMs: DEFAULT_REAPER_INTERVAL_MS,
    });
    reaper.start();

    const staticDir = config.staticDir ? resolve(config.staticDir) : undefined;
    if (staticDir && !existsSync(staticDir)) {
      console.warn(`[noid-cloud] STATIC_DIR does not exist, static serving disabled: ${staticDir}`);
    }

    const app = createFullApp({
      config,
      repo,
      provisioner,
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
      srv.once('error', onError);
    });

    console.info(
      `[noid-cloud] Control plane listening on http://${config.host}:${config.port} ` +
        `(db=${config.databasePath}, mock=${config.parano1dMock}, maxNodes=${config.maxConcurrentNodes}, ` +
        `trustProxy=${config.trustProxy}, staticDir=${staticDir && existsSync(staticDir) ? staticDir : 'disabled'})`,
    );

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      reaper?.stop();
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) {
            rejectClose(err);
          } else {
            resolveClose();
          }
        });
      });
      repo.close();
    };

    return { config, repo, reaper, hardwareCheck, close };
  } catch (err) {
    reaper?.stop();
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
    console.info(`[noid-cloud] Received ${signal}, shutting down...`);
    if (!activeServer) {
      process.exit(0);
      return;
    }
    void activeServer
      .close()
      .then(() => {
        console.info('[noid-cloud] Shutdown complete');
        process.exit(0);
      })
      .catch((err) => {
        console.error('[noid-cloud] Error during shutdown:', err);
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
      console.error('[noid-cloud] Failed to start control plane:', err);
      process.exit(1);
    });
}
