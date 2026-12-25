import { Hono, type Context } from 'hono';
import { isPlainObject, validateTtlHours, type NodeRecord } from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import type { NodesRepository } from '../db/nodes-repository.js';
import { createCorsMiddleware } from '../middleware/cors.js';
import {
  createRateLimiter,
  createRateLimitMiddleware,
  type RateLimiter,
} from '../middleware/rate-limit.js';
import {
  InvalidNodeInputError,
  NodeCapacityError,
  NodeNotFoundError,
  NodeNotReadyError,
  type NodeProvisionerService,
} from '../provisioner/service.js';
import { extractBearerToken, hashToken, verifyToken } from '../security/tokens.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const SAFE_FILENAME_SEGMENT_RE = /[^a-zA-Z0-9._-]/g;

export interface NodesRouteDeps {
  config: Pick<
    AppConfig,
    | 'allowedOrigins'
    | 'adminApiKey'
    | 'defaultNodeTtlHours'
    | 'maxConcurrentNodes'
    | 'apiNodesRateLimitPerMin'
    | 'apiCreateNodeRateLimitPerHour'
  >;
  repo: Pick<NodesRepository, 'findById' | 'countActive'>;
  provisioner: Pick<
    NodeProvisionerService,
    'createNode' | 'getStatus' | 'openBackupStream' | 'destroyNode'
  > &
    Partial<Pick<NodeProvisionerService, 'hasBackupState' | 'rotateToken' | 'getLogs'>>;
  now?: () => number;
  nodesRateLimiter?: RateLimiter;
  createNodeRateLimiter?: RateLimiter;
  getClientIp?: (c: Context) => string;
  trustProxy?: boolean;
}

function isExpired(expiresAt: string, nowMs: number): boolean {
  const expiresAtMs = Date.parse(expiresAt);
  return Number.isNaN(expiresAtMs) || expiresAtMs <= nowMs;
}

function sanitizeFilenameSegment(value: string): string {
  const cleaned = value.replace(SAFE_FILENAME_SEGMENT_RE, '');
  return cleaned.length > 0 ? cleaned.slice(0, 80) : 'node';
}

type NodeAuthResult =
  | { ok: true; node: NodeRecord; token: string }
  | { ok: false; status: 401 | 404; error: string };

/**
 * Mounts `/api/nodes` lifecycle routes at `/` (`app.route('/', createNodesRoute(...))`).
 * Includes fail-closed CORS middleware, per-IP `30/min` limit on all `/api/nodes*` routes,
 * and per-IP `5/hr` limit on `POST /api/nodes`.
 */
export function createNodesRoute(deps: NodesRouteDeps): Hono {
  const router = new Hono();
  const now = deps.now ?? Date.now;
  const adminKeyHash = deps.config.adminApiKey ? hashToken(deps.config.adminApiKey) : null;

  const corsMiddleware = createCorsMiddleware({
    allowedOrigins: deps.config.allowedOrigins,
    allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type'],
    exposeHeaders: [
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
      'Content-Disposition',
      'X-Noid-Backup-Includes-Wallet',
      'X-Noid-Backup-Empty',
    ],
  });

  const nodesLimiter =
    deps.nodesRateLimiter ??
    createRateLimiter({
      limit: deps.config.apiNodesRateLimitPerMin,
      windowMs: MINUTE_MS,
      now,
    });

  const createLimiter =
    deps.createNodeRateLimiter ??
    createRateLimiter({
      limit: deps.config.apiCreateNodeRateLimitPerHour,
      windowMs: HOUR_MS,
      now,
    });

  const nodesRateLimit = createRateLimitMiddleware({
    limiter: nodesLimiter,
    keyPrefix: 'api-nodes',
    getClientIp: deps.getClientIp,
    trustProxy: deps.trustProxy,
  });

  const createRateLimit = createRateLimitMiddleware({
    limiter: createLimiter,
    keyPrefix: 'api-nodes-create',
    getClientIp: deps.getClientIp,
    trustProxy: deps.trustProxy,
  });

  const authenticateNode = (
    c: Context,
    nodeId: string,
    options: { allowExpired?: boolean } = {},
  ): NodeAuthResult => {
    const token = extractBearerToken(c.req.header('authorization'));
    if (!token) {
      return { ok: false, status: 401, error: 'Missing or malformed Bearer token' };
    }
    const node = deps.repo.findById(nodeId);
    if (!node || node.status === 'destroyed') {
      return { ok: false, status: 404, error: 'Node not found' };
    }
    if (!options.allowExpired && isExpired(node.expiresAt, now())) {
      return { ok: false, status: 404, error: 'Node not found' };
    }
    if (!verifyToken(token, node.tokenHash)) {
      return { ok: false, status: 401, error: 'Invalid Bearer token' };
    }
    return { ok: true, node, token };
  };

  // In Hono, `/api/nodes/*` matches both `/api/nodes` and `/api/nodes/...`, so registering
  // once prevents double-counting requests against the per-IP rate limiter.
  router.use('/api/nodes/*', corsMiddleware, nodesRateLimit);

  router.post('/api/nodes', createRateLimit, async (c) => {
    if (adminKeyHash !== null) {
      const token = extractBearerToken(c.req.header('authorization'));
      if (!token || !verifyToken(token, adminKeyHash)) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
    }

    let rawBody = '';
    try {
      rawBody = await c.req.text();
    } catch {
      return c.json({ error: 'Failed to read request body' }, 400);
    }

    let requestedTtl: number | undefined;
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
      if (parsed.ttlHours !== undefined) {
        const validation = validateTtlHours(parsed.ttlHours);
        if (!validation.ok) {
          return c.json({ error: validation.error }, 400);
        }
        requestedTtl = validation.ttlHours;
      }
    }

    if (deps.repo.countActive() >= deps.config.maxConcurrentNodes) {
      return c.json(
        {
          error: 'Node capacity reached',
          maxNodes: deps.config.maxConcurrentNodes,
        },
        503,
      );
    }

    try {
      const created = await deps.provisioner.createNode(
        requestedTtl ?? deps.config.defaultNodeTtlHours,
      );
      return c.json(created, 201);
    } catch (err) {
      if (err instanceof NodeCapacityError) {
        return c.json(
          { error: 'Node capacity reached', maxNodes: deps.config.maxConcurrentNodes },
          503,
        );
      }
      if (err instanceof InvalidNodeInputError) {
        return c.json({ error: err.message }, 400);
      }
      return c.json({ error: 'Failed to provision node' }, 500);
    }
  });

  router.get('/api/nodes/:id/status', async (c) => {
    const auth = authenticateNode(c, c.req.param('id'));
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }

    try {
      const status = await deps.provisioner.getStatus(auth.node.id);
      return c.json(status, 200);
    } catch (err) {
      if (err instanceof NodeNotFoundError) {
        return c.json({ error: 'Node not found' }, 404);
      }
      return c.json({ error: 'Failed to fetch node status' }, 500);
    }
  });

  router.post('/api/nodes/:id/rotate-token', async (c) => {
    const auth = authenticateNode(c, c.req.param('id'));
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }
    if (!deps.provisioner.rotateToken) {
      return c.json({ error: 'Token rotation is unavailable' }, 500);
    }

    try {
      const rotated = await deps.provisioner.rotateToken(auth.node.id);
      c.header('Cache-Control', 'no-store');
      return c.json(rotated, 200);
    } catch (err) {
      if (err instanceof NodeNotFoundError) {
        return c.json({ error: 'Node not found' }, 404);
      }
      return c.json({ error: 'Failed to rotate node token' }, 500);
    }
  });

  router.get('/api/nodes/:id/logs', async (c) => {
    const auth = authenticateNode(c, c.req.param('id'));
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }

    const rawTail = c.req.query('tail');
    let tail = 100;
    if (rawTail !== undefined) {
      if (!/^\d+$/.test(rawTail)) {
        return c.json({ error: 'tail must be a positive integer' }, 400);
      }
      const parsedTail = Number(rawTail);
      if (!Number.isSafeInteger(parsedTail) || parsedTail < 1) {
        return c.json({ error: 'tail must be a positive integer' }, 400);
      }
      tail = Math.min(parsedTail, 200);
    }

    if (!deps.provisioner.getLogs) {
      return c.json({ error: 'Node logs are unavailable' }, 500);
    }

    try {
      const result = await deps.provisioner.getLogs(auth.node.id, tail, [auth.token]);
      const accept = (c.req.header('accept') ?? '').toLowerCase();
      if (accept.includes('text/plain') && !accept.includes('application/json')) {
        return new Response(result.lines.join('\n'), {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          },
        });
      }
      c.header('Cache-Control', 'no-store');
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof NodeNotFoundError) {
        return c.json({ error: 'Node not found' }, 404);
      }
      if (err instanceof NodeNotReadyError) {
        return c.json({ error: 'Node is not ready for logs' }, 503);
      }
      return c.json({ error: 'Failed to fetch node logs' }, 500);
    }
  });

  router.get('/api/nodes/:id/backup', async (c) => {
    const auth = authenticateNode(c, c.req.param('id'));
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }

    const includeWallet = c.req.query('include_wallet') === '1';

    try {
      let isEmpty = false;
      if (!includeWallet && deps.provisioner.hasBackupState) {
        isEmpty = !(await deps.provisioner.hasBackupState(auth.node.id));
      }

      const backup = deps.provisioner.openBackupStream(auth.node.id, includeWallet);
      // Log any tar exit errors (e.g. live file changed during full backup) without
      // triggering an unhandled rejection if the client disconnects mid-stream.
      void backup.done.catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          `[backup] node=${auth.node.id} includeWallet=${includeWallet} stream exited with error: ${message}`,
        );
      });

      const safeId = sanitizeFilenameSegment(auth.node.id);
      const filename = includeWallet
        ? `noid-node-${safeId}-full-backup.tar.gz`
        : `noid-node-${safeId}-backup.tar.gz`;

      return new Response(backup.stream, {
        status: 200,
        headers: {
          'Content-Type': 'application/gzip',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'X-Noid-Backup-Includes-Wallet': includeWallet ? 'true' : 'false',
          'X-Noid-Backup-Empty': isEmpty ? 'true' : 'false',
          'Cache-Control': 'no-store',
        },
      });
    } catch (err) {
      if (err instanceof NodeNotFoundError) {
        return c.json({ error: 'Node not found' }, 404);
      }
      if (err instanceof NodeNotReadyError) {
        return c.json({ error: 'Node is not ready for backup' }, 503);
      }
      return c.json({ error: 'Failed to create backup stream' }, 500);
    }
  });

  router.delete('/api/nodes/:id', async (c) => {
    const auth = authenticateNode(c, c.req.param('id'), { allowExpired: true });
    if (!auth.ok) {
      return c.json({ error: auth.error }, auth.status);
    }

    try {
      const destroyed = await deps.provisioner.destroyNode(auth.node.id);
      if (!destroyed) {
        return c.json({ error: 'Node not found' }, 404);
      }
      return c.json({ nodeId: auth.node.id, status: 'destroyed' as const }, 200);
    } catch {
      return c.json({ error: 'Failed to destroy node' }, 500);
    }
  });

  return router;
}
