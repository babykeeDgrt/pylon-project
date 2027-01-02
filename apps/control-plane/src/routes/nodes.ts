import { Hono, type Context, type MiddlewareHandler } from 'hono';
import {
  isNodePlan,
  isPlainObject,
  stripTrailingSlashes,
  validateRpcAllowedOrigins,
  type NodePlan,
  type NodeRecord,
  type PublicNodeSummary,
} from '@noid-cloud/shared';
import type { AppConfig } from '../config.js';
import { DuplicateUserNodeError, type NodesStore } from '../db/types.js';
import type { AuthVariables } from '../middleware/auth.js';
import { MAX_CONTROL_PLANE_BODY_BYTES, readBoundedBodyText } from '../middleware/body.js';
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
  NodeSuspendedError,
  type NodeProvisionerService,
} from '../provisioner/service.js';
import { isUuid } from '../security/ids.js';
import { redactSecrets, stripAnsi } from '../security/redact.js';
import { extractBearerToken } from '../security/tokens.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_NODE_LABEL_LENGTH = 80;
const SAFE_FILENAME_SEGMENT_RE = /[^a-zA-Z0-9._-]/g;
const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

export interface NodesRouteDeps {
  config: Pick<
    AppConfig,
    | 'allowedOrigins'
    | 'maxConcurrentNodes'
    | 'apiNodesRateLimitPerMin'
    | 'apiCreateNodeRateLimitPerHour'
    | 'publicBaseUrl'
    | 'port'
  > &
    Partial<
      Pick<
        AppConfig,
        'adminApiKey' | 'encryptionMasterKey' | 'supabaseServiceRoleKey' | 'supabaseAnonKey'
      >
    >;
  repo: Pick<NodesStore, 'findById' | 'findLiveByUserId' | 'countActive' | 'updateAllowedOrigins'>;
  provisioner: Pick<
    NodeProvisionerService,
    'createNode' | 'getStatus' | 'openBackupStream' | 'deleteNode'
  > &
    Partial<Pick<NodeProvisionerService, 'hasBackupState' | 'rotateToken' | 'getLogs'>>;
  userAuth: MiddlewareHandler<{ Variables: AuthVariables }>;
  now?: () => number;
  nodesRateLimiter?: RateLimiter;
  createNodeRateLimiter?: RateLimiter;
  getClientIp?: (c: Context) => string;
  trustProxy?: boolean;
  trustedProxyHops?: number;
}

function isPaidPeriodExpired(paidUntil: string, nowMs: number): boolean {
  const paidUntilMs = Date.parse(paidUntil);
  return Number.isNaN(paidUntilMs) || paidUntilMs <= nowMs;
}

function collectServerKnownSecrets(
  config: NodesRouteDeps['config'],
): string[] {
  const secrets: string[] = [];
  if (config.adminApiKey) {
    secrets.push(config.adminApiKey);
  }
  if (config.supabaseServiceRoleKey) {
    secrets.push(config.supabaseServiceRoleKey);
  }
  if (config.supabaseAnonKey) {
    secrets.push(config.supabaseAnonKey);
  }
  if (config.encryptionMasterKey) {
    secrets.push(config.encryptionMasterKey.toString('hex'));
    secrets.push(config.encryptionMasterKey.toString('base64'));
    secrets.push(config.encryptionMasterKey.toString('base64url'));
  }
  return secrets;
}

function sanitizeFilenameSegment(value: string): string {
  const cleaned = value.replace(SAFE_FILENAME_SEGMENT_RE, '');
  return cleaned.length > 0 ? cleaned.slice(0, 80) : 'node';
}

function toPublicNodeSummary(
  node: NodeRecord,
  config: Pick<AppConfig, 'publicBaseUrl' | 'port'>,
): PublicNodeSummary {
  const baseUrl = config.publicBaseUrl
    ? stripTrailingSlashes(config.publicBaseUrl)
    : `http://127.0.0.1:${config.port}`;
  return {
    nodeId: node.id,
    rpcUrl: `${baseUrl}/rpc/${node.id}`,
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
 * Mounts user-authenticated `/api/nodes` lifecycle routes at `/` (`app.route('/', createNodesRoute(...))`).
 * Strictly scopes all reads and mutations to `c.get('user').id`, returning `404` for nodes
 * owned by other tenants.
 */
export function createNodesRoute(deps: NodesRouteDeps): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>();
  const now = deps.now ?? Date.now;

  const corsMiddleware = createCorsMiddleware({
    allowedOrigins: deps.config.allowedOrigins,
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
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
    trustedProxyHops: deps.trustedProxyHops,
  });

  const createRateLimit = createRateLimitMiddleware({
    limiter: createLimiter,
    keyPrefix: 'api-nodes-create',
    getClientIp: deps.getClientIp,
    trustProxy: deps.trustProxy,
    trustedProxyHops: deps.trustedProxyHops,
  });

  const serverKnownSecrets = collectServerKnownSecrets(deps.config);

  const findOwnedNode = async (userId: string, nodeId: string): Promise<NodeRecord | null> => {
    if (!isUuid(nodeId)) {
      return null;
    }
    const node = await deps.repo.findById(nodeId);
    if (!node || node.status === 'deleted' || node.userId !== userId) {
      return null;
    }
    return node;
  };

  // In Hono, `/api/nodes/*` matches both `/api/nodes` and `/api/nodes/...`, so registering
  // once prevents double-counting requests against the per-IP rate limiter.
  // `corsMiddleware` handles OPTIONS preflight directly without calling rate limit or auth.
  router.use('/api/nodes/*', corsMiddleware, nodesRateLimit, deps.userAuth);

  router.get('/api/nodes/current', async (c) => {
    const user = c.get('user');
    const live = await deps.repo.findLiveByUserId(user.id);
    return c.json({ node: live ? toPublicNodeSummary(live, deps.config) : null }, 200);
  });

  router.post('/api/nodes', createRateLimit, async (c) => {
    const user = c.get('user');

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

    let plan: NodePlan = 'dedicated';
    let label: string | undefined;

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
      if (parsed.plan !== undefined) {
        if (!isNodePlan(parsed.plan)) {
          return c.json({ error: 'Invalid node plan' }, 400);
        }
        plan = parsed.plan;
      }
      if (parsed.label !== undefined) {
        if (typeof parsed.label !== 'string') {
          return c.json({ error: 'label must be a string' }, 400);
        }
        if (CONTROL_OR_BIDI_RE.test(parsed.label)) {
          return c.json(
            { error: 'label must not contain control or bidirectional characters' },
            400,
          );
        }
        const trimmedLabel = parsed.label.trim();
        if (trimmedLabel.length > MAX_NODE_LABEL_LENGTH) {
          return c.json(
            { error: `label must be at most ${MAX_NODE_LABEL_LENGTH} characters` },
            400,
          );
        }
        label = trimmedLabel.length > 0 ? trimmedLabel : undefined;
      }
    }

    const existing = await deps.repo.findLiveByUserId(user.id);
    if (existing) {
      return c.json({ error: 'Account already has a live node' }, 409);
    }

    if ((await deps.repo.countActive()) >= deps.config.maxConcurrentNodes) {
      return c.json(
        {
          error: 'Node capacity reached',
          maxNodes: deps.config.maxConcurrentNodes,
        },
        503,
      );
    }

    try {
      const created = await deps.provisioner.createNode(user.id, {
        plan,
        label,
        ownerEmail: user.email,
      });
      c.header('Cache-Control', 'no-store');
      return c.json(created, 201);
    } catch (err) {
      if (err instanceof DuplicateUserNodeError) {
        return c.json({ error: 'Account already has a live node' }, 409);
      }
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
    const user = c.get('user');
    const node = await findOwnedNode(user.id, c.req.param('id'));
    if (!node) {
      return c.json({ error: 'Node not found' }, 404);
    }

    try {
      const status = await deps.provisioner.getStatus(node.id);
      return c.json(status, 200);
    } catch (err) {
      if (err instanceof NodeNotFoundError) {
        return c.json({ error: 'Node not found' }, 404);
      }
      return c.json({ error: 'Failed to fetch node status' }, 500);
    }
  });

  router.post('/api/nodes/:id/rotate-token', async (c) => {
    const user = c.get('user');
    const node = await findOwnedNode(user.id, c.req.param('id'));
    if (!node) {
      return c.json({ error: 'Node not found' }, 404);
    }
    if (node.status === 'suspended' || isPaidPeriodExpired(node.paidUntil, now())) {
      return c.json({ error: 'Node suspended: payment required' }, 402);
    }
    if (!deps.provisioner.rotateToken) {
      return c.json({ error: 'Token rotation is unavailable' }, 500);
    }

    try {
      const rotated = await deps.provisioner.rotateToken(node.id);
      c.header('Cache-Control', 'no-store');
      return c.json(rotated, 200);
    } catch (err) {
      if (err instanceof NodeNotFoundError) {
        return c.json({ error: 'Node not found' }, 404);
      }
      if (err instanceof NodeSuspendedError) {
        return c.json({ error: 'Node suspended: payment required' }, 402);
      }
      return c.json({ error: 'Failed to rotate node token' }, 500);
    }
  });

  router.get('/api/nodes/:id/logs', async (c) => {
    const user = c.get('user');
    const node = await findOwnedNode(user.id, c.req.param('id'));
    if (!node) {
      return c.json({ error: 'Node not found' }, 404);
    }
    if (node.status === 'suspended') {
      return c.json({ error: 'Node is suspended; logs unavailable while stopped' }, 503);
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

    const userToken = extractBearerToken(c.req.header('authorization'));
    const combinedSecrets = userToken ? [userToken, ...serverKnownSecrets] : serverKnownSecrets;
    const knownSecrets = combinedSecrets.length > 0 ? combinedSecrets : undefined;

    try {
      const result = await deps.provisioner.getLogs(node.id, tail, knownSecrets);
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
      if (err instanceof NodeSuspendedError) {
        return c.json({ error: 'Node is suspended; logs unavailable while stopped' }, 503);
      }
      if (err instanceof NodeNotReadyError) {
        return c.json({ error: 'Node is not ready for logs' }, 503);
      }
      return c.json({ error: 'Failed to fetch node logs' }, 500);
    }
  });

  router.get('/api/nodes/:id/backup', async (c) => {
    const user = c.get('user');
    const node = await findOwnedNode(user.id, c.req.param('id'));
    if (!node) {
      return c.json({ error: 'Node not found' }, 404);
    }

    const rawIncludeWallet = c.req.query('include_wallet');
    let includeWallet = false;
    if (rawIncludeWallet !== undefined) {
      if (rawIncludeWallet === '1' || rawIncludeWallet === 'true') {
        includeWallet = true;
      } else if (rawIncludeWallet === '0' || rawIncludeWallet === 'false') {
        includeWallet = false;
      } else {
        return c.json({ error: 'include_wallet must be one of: 1, true, 0, false' }, 400);
      }
    }

    try {
      let isEmpty = false;
      if (!includeWallet && deps.provisioner.hasBackupState) {
        isEmpty = !(await deps.provisioner.hasBackupState(node.id));
      }

      const backup = await deps.provisioner.openBackupStream(node.id, includeWallet);
      const reqSignal = c.req.raw.signal;
      const onClientAbort = () => backup.kill();
      if (reqSignal.aborted) {
        backup.kill();
      } else {
        reqSignal.addEventListener('abort', onClientAbort, { once: true });
      }

      // Log any tar exit errors without triggering an unhandled rejection if the
      // client disconnects mid-stream, and detach the abort listener once settled.
      void backup.done
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(
            `[backup] node=${node.id} includeWallet=${includeWallet} stream exited with error: ${redactSecrets(stripAnsi(message), serverKnownSecrets)}`,
          );
        })
        .finally(() => {
          reqSignal.removeEventListener('abort', onClientAbort);
        });

      const safeId = sanitizeFilenameSegment(node.id);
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
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[backup] node=${node.id} includeWallet=${includeWallet} failed to open backup stream: ${redactSecrets(stripAnsi(message), serverKnownSecrets)}`,
      );
      return c.json({ error: 'Failed to create backup stream' }, 500);
    }
  });

  router.patch('/api/nodes/:id/origins', async (c) => {
    const user = c.get('user');
    const node = await findOwnedNode(user.id, c.req.param('id'));
    if (!node) {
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

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyRead.text);
    } catch {
      return c.json({ error: 'Invalid JSON request body' }, 400);
    }

    if (!isPlainObject(parsed)) {
      return c.json({ error: 'Request body must be a JSON object' }, 400);
    }

    if (parsed.allowedOrigins === undefined) {
      return c.json({ error: 'allowedOrigins must be an array of strings' }, 400);
    }

    const validatedOrigins = validateRpcAllowedOrigins(parsed.allowedOrigins);
    if (!validatedOrigins.ok) {
      return c.json({ error: validatedOrigins.error }, 400);
    }

    try {
      const updated = await deps.repo.updateAllowedOrigins(node.id, validatedOrigins.origins);
      if (!updated) {
        return c.json({ error: 'Node not found' }, 404);
      }
      c.header('Cache-Control', 'no-store');
      return c.json({ node: toPublicNodeSummary(updated, deps.config) }, 200);
    } catch {
      return c.json({ error: 'Failed to update node allowed origins' }, 500);
    }
  });

  router.delete('/api/nodes/:id', async (c) => {
    const user = c.get('user');
    const node = await findOwnedNode(user.id, c.req.param('id'));
    if (!node) {
      return c.json({ error: 'Node not found' }, 404);
    }

    try {
      const deleted = await deps.provisioner.deleteNode(node.id);
      if (!deleted) {
        return c.json({ error: 'Node not found' }, 404);
      }
      return c.json({ nodeId: node.id, status: 'deleted' as const }, 200);
    } catch {
      return c.json({ error: 'Failed to delete node' }, 500);
    }
  });

  return router;
}
