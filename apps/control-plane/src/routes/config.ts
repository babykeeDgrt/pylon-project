import { Hono } from 'hono';
import { DEFAULT_PLAN_SPEC, type PublicConfigResponse } from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import { createCorsMiddleware } from '../middleware/cors.js';

export type PublicConfigRouteConfig = Pick<
  AppConfig,
  | 'authMode'
  | 'supabaseUrl'
  | 'supabaseAnonKey'
  | 'suspendedGraceDays'
  | 'nodeMemoryLimit'
  | 'nodeCpuLimit'
  | 'parano1dMock'
  | 'allowedOrigins'
>;

export interface ConfigRouteDeps {
  config: PublicConfigRouteConfig;
}

/**
 * Mounts `GET /api/config` exposing only public runtime configuration needed by the web SPA.
 * Never returns `supabaseServiceRoleKey`, `adminApiKey`, or `encryptionMasterKey`.
 */
export function createConfigRoute(deps: ConfigRouteDeps): Hono {
  const router = new Hono();
  const corsMiddleware = createCorsMiddleware({
    allowedOrigins: deps.config.allowedOrigins,
    allowMethods: ['GET', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type'],
  });

  router.use('/api/config', corsMiddleware);

  router.get('/api/config', (c) => {
    const isSupabase = deps.config.authMode === 'supabase';
    const payload: PublicConfigResponse = {
      authMode: deps.config.authMode,
      supabaseUrl: isSupabase ? (deps.config.supabaseUrl ?? null) : null,
      supabaseAnonKey: isSupabase ? (deps.config.supabaseAnonKey ?? null) : null,
      suspendedGraceDays: deps.config.suspendedGraceDays,
      planSpec: {
        ...DEFAULT_PLAN_SPEC,
        memoryLimit: deps.config.nodeMemoryLimit,
        cpuLimit: deps.config.nodeCpuLimit,
      },
      mockMode: deps.config.parano1dMock,
    };
    return c.json(payload, 200);
  });

  return router;
}
