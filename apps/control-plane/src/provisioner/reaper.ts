import type { NodesRepository } from '../db/nodes-repository.js';

export const DEFAULT_REAPER_INTERVAL_MS = 5 * 60 * 1000;

export interface TtlReaperLogger {
  info?: (message: string, meta?: Record<string, unknown>) => void;
  error?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface TtlReaperOptions {
  repo: Pick<NodesRepository, 'listExpired'>;
  destroyNode: (nodeId: string) => Promise<boolean | void>;
  intervalMs?: number;
  now?: () => Date;
  logger?: TtlReaperLogger;
}

export interface TtlReaperResult {
  scanned: number;
  reaped: number;
  failed: number;
  errors: Array<{ nodeId: string; error: string }>;
}

export interface TtlReaper {
  runOnce(): Promise<TtlReaperResult>;
  start(): void;
  stop(): void;
  readonly isRunning: boolean;
}

/**
 * Periodically scans for expired non-destroyed nodes and destroys them sequentially,
 * isolating per-node errors so one failing container never stalls the reaper.
 * The underlying interval timer calls `unref()` so it never blocks graceful shutdown.
 */
export function createTtlReaper(options: TtlReaperOptions): TtlReaper {
  const intervalMs = options.intervalMs ?? DEFAULT_REAPER_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError(`TTL reaper intervalMs must be positive (got ${intervalMs})`);
  }
  const now = options.now ?? (() => new Date());
  const logger = options.logger;

  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<TtlReaperResult> | null = null;

  const sweep = async (): Promise<TtlReaperResult> => {
    const expired = options.repo.listExpired(now().toISOString());
    const result: TtlReaperResult = {
      scanned: expired.length,
      reaped: 0,
      failed: 0,
      errors: [],
    };

    for (const node of expired) {
      try {
        const removed = await options.destroyNode(node.id);
        if (removed !== false) {
          result.reaped += 1;
          logger?.info?.('Reaped expired node', { nodeId: node.id, expiresAt: node.expiresAt });
        }
      } catch (err) {
        result.failed += 1;
        const message = err instanceof Error ? err.message : String(err);
        result.errors.push({ nodeId: node.id, error: message });
        logger?.error?.('Failed to reap expired node', { nodeId: node.id, error: message });
      }
    }

    return result;
  };

  const runOnce = (): Promise<TtlReaperResult> => {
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
        logger?.error?.('TTL reaper sweep failed unexpectedly', { error: message });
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
