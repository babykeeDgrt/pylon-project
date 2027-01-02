import { Hono, type Context, type MiddlewareHandler } from 'hono';
import {
  stripTrailingSlashes,
  type AccountResponse,
  type NodeRecord,
  type PublicNodeSummary,
} from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import type { NodesStore } from '../db/types.js';
import type { AuthVariables } from '../middleware/auth.js';
import { createCorsMiddleware } from '../middleware/cors.js';
import { createRateLimitMiddleware, type RateLimiter } from '../middleware/rate-limit.js';

export type AccountRouteConfig = Pick<AppConfig, 'allowedOrigins' | 'publicBaseUrl' | 'port'>;

export interface AccountRouteDeps {
  config: AccountRouteConfig;
  store: Pick<NodesStore, 'findLiveByUserId' | 'listBillingEvents'>;
  userAuth: MiddlewareHandler<{ Variables: AuthVariables }>;
  rateLimiter?: RateLimiter;
  getClientIp?: (c: Context) => string;
  trustProxy?: boolean;
}

function buildPublicRpcUrl(nodeId: string, config: Pick<AppConfig, 'publicBaseUrl' | 'port'>): string {
  if (config.publicBaseUrl) {
    return `${stripTrailingSlashes(config.publicBaseUrl)}/rpc/${nodeId}`;
  }
  return `http://127.0.0.1:${config.port}/rpc/${nodeId}`;
}

function toPublicNodeSummary(
  node: NodeRecord,
  config: Pick<AppConfig, 'publicBaseUrl' | 'port'>,
): PublicNodeSummary {
  return {
    nodeId: node.id,
    rpcUrl: buildPublicRpcUrl(node.id, config),
    status: node.status,
    plan: node.plan,
    allowedOrigins: node.allowedOrigins,
    paidUntil: node.paidUntil,
    suspendedAt: node.suspendedAt,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

/**
 * Mounts `GET /api/account` returning the authenticated user's profile, safe public
 * summary of their live node (if any), and recent billing events.
 */
export function createAccountRoute(deps: AccountRouteDeps): Hono {
  const router = new Hono();
  const corsMiddleware = createCorsMiddleware({
    allowedOrigins: deps.config.allowedOrigins,
    allowMethods: ['GET', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type'],
  });

  const middlewares: MiddlewareHandler[] = [corsMiddleware];
  if (deps.rateLimiter) {
    middlewares.push(
      createRateLimitMiddleware({
        limiter: deps.rateLimiter,
        keyPrefix: 'api-account',
        getClientIp: deps.getClientIp,
        trustProxy: deps.trustProxy,
      }),
    );
  }

  router.use('/api/account', ...middlewares);

  router.get('/api/account', deps.userAuth, async (c) => {
    const user = c.get('user');
    try {
      const [liveNode, billingEvents] = await Promise.all([
        deps.store.findLiveByUserId(user.id),
        deps.store.listBillingEvents(user.id),
      ]);

      const payload: AccountResponse = {
        user,
        node: liveNode ? toPublicNodeSummary(liveNode, deps.config) : null,
        billingEvents,
      };
      c.header('Cache-Control', 'no-store');
      return c.json(payload, 200);
    } catch {
      return c.json({ error: 'Failed to load account' }, 500);
    }
  });

  return router;
}
