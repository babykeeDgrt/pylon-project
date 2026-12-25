import type { NodesStore } from '../db/types.js';

export const DEFAULT_LIFECYCLE_INTERVAL_MS = 60_000;
const DAY_MS = 86_400_000;

export interface LifecycleWorkerLogger {
  info?: (message: string, meta?: Record<string, unknown>) => void;
  error?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface LifecycleWorkerOptions {
  store: Pick<NodesStore, 'listDueForSuspension' | 'listDueForDeletion'>;
  suspendNode: (nodeId: string, options?: { reason?: string }) => Promise<unknown>;
  deleteNode: (nodeId: string) => Promise<boolean | void>;
  suspendedGraceDays: number;
  intervalMs?: number;
  now?: () => Date;
  logger?: LifecycleWorkerLogger;
}

export interface LifecycleWorkerResult {
  suspendScanned: number;
  suspended: number;
  suspendFailed: number;
  deleteScanned: number;
  deleted: number;
  deleteFailed: number;
  errors: Array<{ stage: 'suspend' | 'delete'; nodeId: string; error: string }>;
}

export interface LifecycleWorker {
  runOnce(): Promise<LifecycleWorkerResult>;
  start(): void;
  stop(): void;
  readonly isRunning: boolean;
}

/**
 * Billing-driven 3-stage node lifecycle worker:
 * - Stage 1: Suspends `active` nodes past `paidUntil` (stopping containers and sealing keys).
 * - Stage 2: Permanently deletes `suspended` nodes past the `suspendedGraceDays` retention window.
 *
 * Isolates per-node errors so one failing container never stalls the rest of the sweep.
 * Calls `unref()` on the interval timer so it never blocks graceful shutdown.
 */
export function createLifecycleWorker(options: LifecycleWorkerOptions): LifecycleWorker {
  const intervalMs = options.intervalMs ?? DEFAULT_LIFECYCLE_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError(`Lifecycle worker intervalMs must be positive (got ${intervalMs})`);
  }
  if (!Number.isFinite(options.suspendedGraceDays) || options.suspendedGraceDays < 0) {
    throw new RangeError(
      `Lifecycle worker suspendedGraceDays must be non-negative (got ${options.suspendedGraceDays})`,
    );
  }
  const now = options.now ?? (() => new Date());
  const logger = options.logger;

  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<LifecycleWorkerResult> | null = null;

  const sweep = async (): Promise<LifecycleWorkerResult> => {
    const nowDate = now();
    const nowIso = nowDate.toISOString();
    const graceCutoffIso = new Date(nowDate.getTime() - options.suspendedGraceDays * DAY_MS).toISOString();

    const result: LifecycleWorkerResult = {
      suspendScanned: 0,
      suspended: 0,
      suspendFailed: 0,
      deleteScanned: 0,
      deleted: 0,
      deleteFailed: 0,
      errors: [],
    };

    const dueSuspend = await options.store.listDueForSuspension(nowIso);
    result.suspendScanned = dueSuspend.length;

    for (const node of dueSuspend) {
      try {
        await options.suspendNode(node.id, { reason: 'paid_period_expired' });
        result.suspended += 1;
        logger?.info?.('Suspended expired node', { nodeId: node.id, paidUntil: node.paidUntil });
      } catch (err) {
        result.suspendFailed += 1;
        const message = err instanceof Error ? err.message : String(err);
        result.errors.push({ stage: 'suspend', nodeId: node.id, error: message });
        logger?.error?.('Failed to suspend expired node', { nodeId: node.id, error: message });
      }
    }

    const dueDelete = await options.store.listDueForDeletion(graceCutoffIso);
    result.deleteScanned = dueDelete.length;

    for (const node of dueDelete) {
      try {
        const removed = await options.deleteNode(node.id);
        if (removed !== false) {
          result.deleted += 1;
          logger?.info?.('Deleted node past suspension grace window', {
            nodeId: node.id,
            suspendedAt: node.suspendedAt,
          });
        }
      } catch (err) {
        result.deleteFailed += 1;
        const message = err instanceof Error ? err.message : String(err);
        result.errors.push({ stage: 'delete', nodeId: node.id, error: message });
        logger?.error?.('Failed to delete node past grace window', {
          nodeId: node.id,
          error: message,
        });
      }
    }

    return result;
  };

  const runOnce = (): Promise<LifecycleWorkerResult> => {
    if (inFlight !== null) {
      return inFlight;
    }
    inFlight = sweep().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  const start = (): void => {
    if (timer !== null) {
      return;
    }
    timer = setInterval(() => {
      void runOnce().catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        logger?.error?.('Lifecycle worker sweep failed unexpectedly', { error: message });
      });
    }, intervalMs);
    timer.unref();
  };

  const stop = (): void => {
    if (timer === null) {
      return;
    }
    clearInterval(timer);
    timer = null;
  };

  return {
    runOnce,
    start,
    stop,
    get isRunning(): boolean {
      return timer !== null;
    },
  };
}
