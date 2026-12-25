import { existsSync } from 'node:fs';
import { Hono } from 'hono';
import type { AppConfig } from './config.js';
import type { NodesRepository } from './db/nodes-repository.js';
import { createCorsPolicy } from './middleware/cors.js';
import { createHealthRoute } from './routes/health.js';
import { createNodesRoute, type NodesRouteDeps } from './routes/nodes.js';
import { createRpcRoute, type RpcRouteDeps } from './routes/rpc.js';
import type { HardwareCheckResult } from './security/hardware.js';
import { createStaticRoute } from './static.js';

export interface AppContext {
  config: AppConfig;
  repo: NodesRepository;
  getHardwareCheck: () => HardwareCheckResult | null;
}

export interface AppDependencies {
  config: AppConfig;
  repo: NodesRepository;
  getHardwareCheck?: () => HardwareCheckResult | null;
  hardwareCheck?: HardwareCheckResult | null;
  /** Extension hook for registering middleware and routes. */
  mountRoutes?: (app: Hono, ctx: AppContext) => void;
}

export interface FullAppDependencies {
  config: AppConfig;
  repo: NodesRepository;
  provisioner: NodesRouteDeps['provisioner'];
  getHardwareCheck?: () => HardwareCheckResult | null;
  hardwareCheck?: HardwareCheckResult | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  staticDir?: string;
  nodesRateLimiter?: NodesRouteDeps['nodesRateLimiter'];
  createNodeRateLimiter?: NodesRouteDeps['createNodeRateLimiter'];
  rpcIpLimiter?: RpcRouteDeps['ipLimiter'];
  rpcNodeLimiter?: RpcRouteDeps['nodeLimiter'];
  getClientIp?: NodesRouteDeps['getClientIp'];
  trustProxy?: boolean;
}

/**
 * Creates a composable Hono control-plane application with `/health` mounted.
 * Downstream callers attach routes via `mountRoutes` or directly onto the returned `Hono` instance.
 */
export function createApp(deps: AppDependencies): Hono {
  const app = new Hono();
  const getHardwareCheck =
    deps.getHardwareCheck ?? (() => (deps.hardwareCheck !== undefined ? deps.hardwareCheck : null));

  const ctx: AppContext = {
    config: deps.config,
    repo: deps.repo,
    getHardwareCheck,
  };

  app.onError((_err, c) => {
    return c.json({ error: 'Internal Server Error' }, 500);
  });

  app.route(
    '/health',
    createHealthRoute({
      repo: deps.repo,
      maxNodes: deps.config.maxConcurrentNodes,
      getHardwareCheck,
    }),
  );

  deps.mountRoutes?.(app, ctx);

  return app;
}

/**
 * Creates the fully wired control-plane Hono application mounting:
 * - `GET /health`
 * - `/api/nodes*` lifecycle routes (with hardware-check gate on `POST /api/nodes`)
 * - `/rpc/:nodeId` authenticated CORS JSON-RPC gateway
 * - Static SPA asset serving when `staticDir` is configured and exists
 * - JSON `404` fallback for unknown API/RPC routes (and any unmatched request)
 */
export function createFullApp(deps: FullAppDependencies): Hono {
  const trustProxy = deps.trustProxy ?? deps.config.trustProxy;
  const staticDir = deps.staticDir ?? deps.config.staticDir;

  return createApp({
    config: deps.config,
    repo: deps.repo,
    getHardwareCheck: deps.getHardwareCheck,
    hardwareCheck: deps.hardwareCheck,
    mountRoutes(app, ctx) {
      const nodesCorsPolicy = createCorsPolicy({
        allowedOrigins: ctx.config.allowedOrigins,
        allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
        allowHeaders: ['Authorization', 'Content-Type'],
      });

      // Refuse node provisioning if the hardware compatibility check explicitly failed.
      app.use('/api/nodes', async (c, next) => {
        if (c.req.method === 'POST') {
          const hw = ctx.getHardwareCheck();
          if (hw !== null && !hw.supported) {
            const headers = new Headers({ 'Content-Type': 'application/json' });
            const decision = nodesCorsPolicy.evaluate(c.req.header('origin'));
            nodesCorsPolicy.applyHeaders(headers, decision, false);
            return new Response(
              JSON.stringify({
                error: 'Hardware compatibility check failed; node provisioning is disabled',
                hardwareCheckMessage: hw.message,
              }),
              { status: 503, headers },
            );
          }
        }
        await next();
      });

      app.route(
        '/',
        createNodesRoute({
          config: ctx.config,
          repo: ctx.repo,
          provisioner: deps.provisioner,
          now: deps.now,
          nodesRateLimiter: deps.nodesRateLimiter,
          createNodeRateLimiter: deps.createNodeRateLimiter,
          getClientIp: deps.getClientIp,
          trustProxy,
        }),
      );

      app.route(
        '/',
        createRpcRoute({
          config: ctx.config,
          repo: ctx.repo,
          fetchImpl: deps.fetchImpl,
          now: deps.now,
          ipLimiter: deps.rpcIpLimiter,
          nodeLimiter: deps.rpcNodeLimiter,
          getClientIp: deps.getClientIp,
          trustProxy,
        }),
      );

      app.notFound((c) => c.json({ error: 'Not Found' }, 404));

      if (staticDir && existsSync(staticDir)) {
        app.route('/', createStaticRoute({ staticDir }));
      }
    },
  });
}
