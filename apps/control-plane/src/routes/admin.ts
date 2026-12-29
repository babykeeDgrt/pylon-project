import { Hono } from 'hono';
import { isPlainObject } from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import { createAdminAuthMiddleware } from '../middleware/auth.js';
import { MAX_CONTROL_PLANE_BODY_BYTES, readBoundedBodyText } from '../middleware/body.js';
import { createCorsMiddleware } from '../middleware/cors.js';
import {
  InvalidNodeInputError,
  NodeNotFoundError,
  type NodeProvisionerService,
} from '../provisioner/service.js';
import { isUuid } from '../security/ids.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_EXTEND_DAYS = 3_650;
const MAX_EXTEND_HOURS = MAX_EXTEND_DAYS * 24;

export interface AdminRouteDeps {
  config: Pick<AppConfig, 'allowedOrigins' | 'adminApiKey' | 'paidPeriodDays'>;
  provisioner: Pick<NodeProvisionerService, 'suspendNode' | 'extendAndReactivateNode'>;
}

/**
 * Mounts fail-closed operator lifecycle endpoints under `/api/admin/*`.
 * Protected by `ADMIN_API_KEY` (`503` when unset, `401` when missing or invalid).
 */
export function createAdminRoute(deps: AdminRouteDeps): Hono {
  const router = new Hono();

  const corsMiddleware = createCorsMiddleware({
    allowedOrigins: deps.config.allowedOrigins,
    allowMethods: ['POST', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type'],
  });

  const adminAuth = createAdminAuthMiddleware(deps.config.adminApiKey);

  router.use('/api/admin/*', corsMiddleware, adminAuth);

  router.post('/api/admin/nodes/:id/extend', async (c) => {
    const nodeId = c.req.param('id');
    if (!isUuid(nodeId)) {
      return c.json({ error: 'Node not found' }, 404);
    }

    const bodyRead = await readBoundedBodyText(c, MAX_CONTROL_PLANE_BODY_BYTES);
    if (!bodyRead.ok) {
      if (bodyRead.reason === 'too_large') {
        return c.json(
          { error: `Request body exceeds ${MAX_CONTROL_PLANE_BODY_BYTES} bytes` },
          413,
        );
      }
      return c.json({ error: 'Failed to read request body' }, 400);
    }
    const rawBody = bodyRead.text;

    let extendMs = deps.config.paidPeriodDays * DAY_MS;

    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return c.json({ error: 'Invalid JSON request body' }, 400);
      }
      if (!isPlainObject(parsed)) {
        return c.json({ error: 'Request body must be a JSON object' }, 400);
      }

      const hasDays = parsed.days !== undefined;
      const hasHours = parsed.hours !== undefined;

      if (hasDays || hasHours) {
        let totalHours = 0;

        if (hasDays) {
          if (
            typeof parsed.days !== 'number' ||
            !Number.isFinite(parsed.days) ||
            parsed.days <= 0 ||
            parsed.days > MAX_EXTEND_DAYS
          ) {
            return c.json(
              { error: `days must be a positive finite number <= ${MAX_EXTEND_DAYS}` },
              400,
            );
          }
          totalHours += parsed.days * 24;
        }

        if (hasHours) {
          if (
            typeof parsed.hours !== 'number' ||
            !Number.isFinite(parsed.hours) ||
            parsed.hours <= 0 ||
            parsed.hours > MAX_EXTEND_HOURS
          ) {
            return c.json(
              { error: `hours must be a positive finite number <= ${MAX_EXTEND_HOURS}` },
              400,
            );
          }
          totalHours += parsed.hours;
        }

        if (!Number.isFinite(totalHours) || totalHours > MAX_EXTEND_HOURS) {
          return c.json(
            { error: `combined extension must be <= ${MAX_EXTEND_HOURS} hours` },
            400,
          );
        }

        extendMs = totalHours * HOUR_MS;
      }
    }

    try {
      const result = await deps.provisioner.extendAndReactivateNode(nodeId, extendMs);
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof NodeNotFoundError) {
        return c.json({ error: 'Node not found' }, 404);
      }
      if (err instanceof InvalidNodeInputError) {
        return c.json({ error: err.message }, 400);
      }
      return c.json({ error: 'Failed to extend node' }, 500);
    }
  });

  router.post('/api/admin/nodes/:id/suspend', async (c) => {
    const nodeId = c.req.param('id');
    if (!isUuid(nodeId)) {
      return c.json({ error: 'Node not found' }, 404);
    }

    try {
      const result = await deps.provisioner.suspendNode(nodeId, {
        reason: 'admin_suspend',
        forceNow: true,
      });
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof NodeNotFoundError) {
        return c.json({ error: 'Node not found' }, 404);
      }
      return c.json({ error: 'Failed to suspend node' }, 500);
    }
  });

  return router;
}
