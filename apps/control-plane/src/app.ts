import { existsSync } from 'node:fs';
import { Hono, type MiddlewareHandler } from 'hono';
import type { AppConfig } from './config.js';
import type { LocalAuthStore } from './db/local-auth.js';
import type { NodesStore, SharedApiKeysStore } from './db/types.js';
import type { AuthVariables } from './middleware/auth.js';
import { createCorsPolicy } from './middleware/cors.js';
import { createAccountRoute } from './routes/account.js';
import { createAdminRoute, type AdminRouteDeps } from './routes/admin.js';
import { createAuthRoute } from './routes/auth.js';
import { createConfigRoute } from './routes/config.js';
import { createHealthRoute } from './routes/health.js';
import { createIndexerRoute } from './routes/indexer.js';
import { createNodesRoute, type NodesRouteDeps } from './routes/nodes.js';
import { createRpcRoute, type RpcRouteDeps } from './routes/rpc.js';
import { createSharedPoolRoute } from './routes/shared-pool.js';
import { createSharedRpcRoute } from './routes/shared-rpc.js';
import { createStreamRoute } from './routes/stream.js';
import { createWebhooksRoute } from './routes/webhooks.js';
import {
  sanitizeHardwareCheckMessage,
  type HardwareCheckResult,
} from './security/hardware.js';
import type { SharedPoolRouter, SlidingWindowKeyRateLimiter } from './shared-pool/index.js';
import { createStaticRoute } from './static.js';
import type { WebhookStore } from './webhooks/index.js';

export interface AppContext {
  config: AppConfig;
  repo: NodesStore;
  getHardwareCheck: () => HardwareCheckResult | null;
}

export interface AppDependencies {
  config: AppConfig;
  repo: NodesStore;
  getHardwareCheck?: () => HardwareCheckResult | null;
  hardwareCheck?: HardwareCheckResult | null;
  /** Extension hook for registering middleware and routes. */
  mountRoutes?: (app: Hono, ctx: AppContext) => void;
}

export interface FullAppDependencies {
  config: AppConfig;
  repo: NodesStore;
  provisioner: NodesRouteDeps['provisioner'] & AdminRouteDeps['provisioner'];
  userAuth: MiddlewareHandler<{ Variables: AuthVariables }>;
  localAuth?: LocalAuthStore;
  sharedKeysRepo?: SharedApiKeysStore;
  sharedPool?: SharedPoolRouter;
  sharedKeyLimiter?: SlidingWindowKeyRateLimiter;
  webhookStore?: WebhookStore;
  allowInsecureWebhookLocalhost?: boolean;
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
  trustedProxyHops?: number;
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

  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
    const forwardedProto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    if (forwardedProto === 'https' || c.req.url.startsWith('https://')) {
      c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    await next();
  });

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
 * - `GET /api/config`
 * - `/api/auth/*` (active only in `local-test` mode)
 * - `GET /api/account`
 * - `/api/nodes*` user-scoped lifecycle routes (with hardware-check gate on `POST /api/nodes`)
 * - `/api/shared-pool/status` and `/api/shared-keys*` (when `sharedKeysRepo` and `sharedPool` are provided)
 * - `/api/admin/*` operator lifecycle routes (protected by `ADMIN_API_KEY`)
 * - `/rpc/:nodeId` authenticated CORS JSON-RPC gateway (returns `402` when suspended)
 * - `/v1/rpc` authenticated allowlisted shared-pool JSON-RPC gateway (when `sharedKeysRepo` and `sharedPool` are provided)
 * - Static SPA asset serving when `staticDir` is configured and exists
 * - JSON `404` fallback for unknown API/RPC routes (and any unmatched request)
 */
export function createFullApp(deps: FullAppDependencies): Hono {
  const trustProxy = deps.trustProxy ?? deps.config.trustProxy;
  const trustedProxyHops = deps.trustedProxyHops ?? deps.config.trustedProxyHops;
  const staticDir = deps.staticDir ?? deps.config.staticDir;

  return createApp({
    config: deps.config,
    repo: deps.repo,
    getHardwareCheck: deps.getHardwareCheck,
    hardwareCheck: deps.hardwareCheck,
    mountRoutes(app, ctx) {
      app.route('/', createConfigRoute({ config: ctx.config }));

      app.route(
        '/',
        createAuthRoute({
          authMode: ctx.config.authMode,
          localAuth: deps.localAuth,
          allowedOrigins: ctx.config.allowedOrigins,
          getClientIp: deps.getClientIp,
          trustProxy,
          trustedProxyHops,
        }),
      );

      app.route(
        '/',
        createAccountRoute({
          config: ctx.config,
          store: ctx.repo,
          userAuth: deps.userAuth,
        }),
      );

      const nodesCorsPolicy = createCorsPolicy({
        allowedOrigins: ctx.config.allowedOrigins,
        allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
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
                hardwareCheckMessage: sanitizeHardwareCheckMessage(hw.message),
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
          userAuth: deps.userAuth,
          now: deps.now,
          nodesRateLimiter: deps.nodesRateLimiter,
          createNodeRateLimiter: deps.createNodeRateLimiter,
          getClientIp: deps.getClientIp,
          trustProxy,
          trustedProxyHops,
        }),
      );

      app.route(
        '/',
        createAdminRoute({
          config: ctx.config,
          provisioner: deps.provisioner,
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
          trustedProxyHops,
        }),
      );

      if (deps.sharedKeysRepo && deps.sharedPool) {
        app.route(
          '/',
          createSharedPoolRoute({
            config: ctx.config,
            sharedKeysRepo: deps.sharedKeysRepo,
            sharedPool: deps.sharedPool,
            userAuth: deps.userAuth,
            now: deps.now,
            nodesRateLimiter: deps.nodesRateLimiter,
            getClientIp: deps.getClientIp,
            trustProxy,
            trustedProxyHops,
          }),
        );

        app.route(
          '/',
          createSharedRpcRoute({
            config: ctx.config,
            sharedKeysRepo: deps.sharedKeysRepo,
            sharedPool: deps.sharedPool,
            keyLimiter: deps.sharedKeyLimiter,
            fetchImpl: deps.fetchImpl,
            now: deps.now,
          }),
        );
      }

      if (ctx.config.indexerUrl) {
        app.route(
          '/',
          createIndexerRoute({
            indexerUrl: ctx.config.indexerUrl,
            config: ctx.config,
            sharedKeysRepo: deps.sharedKeysRepo,
            keyLimiter: deps.sharedKeyLimiter,
            fetchImpl: deps.fetchImpl,
            now: deps.now,
            getClientIp: deps.getClientIp,
            trustProxy,
            trustedProxyHops,
          }),
        );

        app.route(
          '/',
          createStreamRoute({
            indexerUrl: ctx.config.indexerUrl,
            sharedKeysRepo: deps.sharedKeysRepo,
            keyLimiter: deps.sharedKeyLimiter,
            fetchImpl: deps.fetchImpl,
            now: deps.now,
          }),
        );
      }

      if (deps.webhookStore) {
        app.route(
          '/',
          createWebhooksRoute({
            config: ctx.config,
            webhookStore: deps.webhookStore,
            userAuth: deps.userAuth,
            allowInsecureLocalhost:
              deps.allowInsecureWebhookLocalhost ?? ctx.config.authMode === 'local-test',
            now: deps.now,
            getClientIp: deps.getClientIp,
            trustProxy,
            trustedProxyHops,
          }),
        );
      }

      app.notFound((c) => c.json({ error: 'Not Found' }, 404));

      if (staticDir && existsSync(staticDir)) {
        app.route('/', createStaticRoute({ staticDir }));
      }
    },
  });
}
