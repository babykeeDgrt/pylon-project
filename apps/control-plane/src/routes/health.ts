import { Hono } from 'hono';
import type { DatabaseHealthStatus, HealthCheckStatus, HealthResponse } from '@noid-cloud/shared';
import type { NodesStore } from '../db/types.js';
import {
  sanitizeHardwareCheckMessage,
  toHealthHardwareStatus,
  type HardwareCheckResult,
} from '../security/hardware.js';

export interface HealthRouteDeps {
  repo: Pick<NodesStore, 'ping' | 'countActive'>;
  maxNodes: number;
  getHardwareCheck: () => HardwareCheckResult | null;
}

/**
 * Creates the `/health` Hono sub-router.
 * Returns `200` when healthy or hardware check is still `unknown`; `503` when DB errors
 * or the hardware gate explicitly fails. Never exposes secrets or token hashes.
 */
export function createHealthRoute(deps: HealthRouteDeps): Hono {
  const router = new Hono();

  router.get('/', async (c) => {
    let db: DatabaseHealthStatus = 'error';
    let activeNodes = 0;

    try {
      if (await deps.repo.ping()) {
        activeNodes = await deps.repo.countActive();
        db = 'ok';
      }
    } catch {
      db = 'error';
      activeNodes = 0;
    }

    const hwResult = deps.getHardwareCheck();
    const hardwareCheck = toHealthHardwareStatus(hwResult);

    const isHealthy = db === 'ok' && hardwareCheck === 'pass';
    const status: HealthCheckStatus = isHealthy ? 'ok' : 'degraded';

    const payload: HealthResponse = {
      status,
      db,
      activeNodes,
      maxNodes: deps.maxNodes,
      hardwareCheck,
      ...(hwResult?.message
        ? { hardwareCheckMessage: sanitizeHardwareCheckMessage(hwResult.message) }
        : {}),
    };

    const httpStatus = db === 'error' || hardwareCheck === 'fail' ? 503 : 200;
    return c.json(payload, httpStatus);
  });

  return router;
}
