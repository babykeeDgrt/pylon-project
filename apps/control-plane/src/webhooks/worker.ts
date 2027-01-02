import { stripTrailingSlashes } from '@noid-cloud/shared';
import { parseJsonLosslessU64 } from '../provisioner/docker.js';
import { assertWebhookUrlResolvesPublic, buildWebhookHeaders } from './signing.js';
import type { WebhookStore } from './store.js';

export const DEFAULT_WEBHOOK_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_WEBHOOK_DELIVERY_TIMEOUT_MS = 10_000;
export const DEFAULT_WEBHOOK_FETCH_LIMIT = 100;
export const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 6;
export const DEFAULT_WEBHOOK_CIRCUIT_BREAKER_THRESHOLD = 10;

/**
 * Exponential backoff schedule between failed attempts:
 * 1st failure -> 10s, 2nd -> 1m, 3rd -> 5m, 4th -> 30m, 5th -> 2h, 6th -> dead.
 */
export const WEBHOOK_BACKOFF_MS: readonly number[] = [
  10_000,
  60_000,
  300_000,
  1_800_000,
  7_200_000,
];

export interface IndexerEvent {
  seq: number;
  event_id: string;
  type: string;
  block_height?: number | string | null;
  block_hash?: string | null;
  txid?: string | null;
  payload?: unknown;
  created_at?: string;
}

export interface WebhookWorkerLogger {
  info?: (message: string, meta?: Record<string, unknown>) => void;
  warn?: (message: string, meta?: Record<string, unknown>) => void;
  error?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface WebhookWorkerOptions {
  indexerUrl: string;
  store: WebhookStore;
  fetchImpl?: typeof fetch;
  intervalMs?: number;
  deliveryTimeoutMs?: number;
  fetchLimit?: number;
  maxAttempts?: number;
  circuitBreakerThreshold?: number;
  allowInsecureLocalhost?: boolean;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
  now?: () => Date;
  logger?: WebhookWorkerLogger;
}

export interface WebhookWorkerResult {
  polledEvents: number;
  enqueuedDeliveries: number;
  attemptedDeliveries: number;
  delivered: number;
  retried: number;
  deadLettered: number;
  pausedSubscriptions: number;
  pollError: string | null;
}

export interface WebhookWorker {
  runOnce(): Promise<WebhookWorkerResult>;
  start(): void;
  stop(): void;
  readonly isRunning: boolean;
}

export function matchesEventTypes(subscribedTypes: readonly string[], eventType: string): boolean {
  return subscribedTypes.includes('*') || subscribedTypes.includes(eventType);
}

export function computeRetryDelayMs(attemptNumber: number): number {
  const idx = Math.max(0, Math.min(WEBHOOK_BACKOFF_MS.length - 1, attemptNumber - 1));
  return WEBHOOK_BACKOFF_MS[idx] ?? 7_200_000;
}

/**
 * Non-overlapping webhook fan-out and delivery worker:
 * 1. Polls `${indexerUrl}/events?since_seq=<cursor>&limit=<batch>` and fans out matching
 *    events into durable `webhook_deliveries` rows (idempotent per `(subscription_id, event_id)`).
 * 2. Dispatches due pending deliveries with HMAC-SHA256 signatures, `redirect: 'manual'`,
 *    per-request timeout, exponential backoff, dead-lettering, and circuit-breaker auto-pause.
 */
export function createWebhookWorker(options: WebhookWorkerOptions): WebhookWorker {
  const baseUrl = stripTrailingSlashes(options.indexerUrl);
  const fetchFn = options.fetchImpl ?? fetch;
  const intervalMs = options.intervalMs ?? DEFAULT_WEBHOOK_POLL_INTERVAL_MS;
  const deliveryTimeoutMs = options.deliveryTimeoutMs ?? DEFAULT_WEBHOOK_DELIVERY_TIMEOUT_MS;
  const fetchLimit = options.fetchLimit ?? DEFAULT_WEBHOOK_FETCH_LIMIT;
  const maxAttempts = options.maxAttempts ?? DEFAULT_WEBHOOK_MAX_ATTEMPTS;
  const circuitBreakerThreshold =
    options.circuitBreakerThreshold ?? DEFAULT_WEBHOOK_CIRCUIT_BREAKER_THRESHOLD;
  const now = options.now ?? (() => new Date());
  const logger = options.logger;

  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError(`Webhook worker intervalMs must be positive (got ${intervalMs})`);
  }

  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<WebhookWorkerResult> | null = null;

  const pollAndFanOut = async (result: WebhookWorkerResult): Promise<void> => {
    const cursor = await options.store.getCursor();
    const url = `${baseUrl}/events?since_seq=${encodeURIComponent(String(cursor))}&limit=${encodeURIComponent(String(fetchLimit))}`;

    let response: Response;
    try {
      response = await fetchFn(url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(deliveryTimeoutMs),
      });
    } catch (err) {
      result.pollError = err instanceof Error ? err.message : String(err);
      logger?.warn?.('Webhook worker failed to poll indexer events', { error: result.pollError });
      return;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      result.pollError = `Indexer /events returned HTTP ${response.status}`;
      logger?.warn?.('Webhook worker received non-2xx from indexer', { status: response.status });
      return;
    }

    let parsed: { events?: unknown; latest_seq?: unknown };
    try {
      const rawText = await response.text();
      parsed = parseJsonLosslessU64(rawText) as { events?: unknown; latest_seq?: unknown };
    } catch (err) {
      result.pollError = `Invalid JSON from indexer /events: ${err instanceof Error ? err.message : String(err)}`;
      return;
    }

    const events = Array.isArray(parsed.events) ? (parsed.events as IndexerEvent[]) : [];
    if (events.length === 0) {
      return;
    }

    result.polledEvents = events.length;
    const activeSubs = await options.store.listActiveSubscriptions();
    const nowIso = now().toISOString();

    let maxSeq = cursor;
    for (const event of events) {
      if (
        !event ||
        typeof event.seq !== 'number' ||
        !Number.isSafeInteger(event.seq) ||
        event.seq < 0 ||
        typeof event.event_id !== 'string' ||
        typeof event.type !== 'string'
      ) {
        continue;
      }

      const payloadJson = JSON.stringify(event);
      for (const sub of activeSubs) {
        if (!matchesEventTypes(sub.eventTypes, event.type)) {
          continue;
        }
        const created = await options.store.enqueueDelivery({
          subscriptionId: sub.id,
          eventSeq: event.seq,
          eventId: event.event_id,
          eventType: event.type,
          payloadJson,
          nextRetryAt: nowIso,
          createdAt: nowIso,
        });
        if (created) {
          result.enqueuedDeliveries += 1;
        }
      }

      if (event.seq > maxSeq) {
        maxSeq = event.seq;
      }
    }

    if (maxSeq > cursor) {
      await options.store.setCursor(maxSeq, 'default', nowIso);
    }
  };

  const dispatchDueDeliveries = async (result: WebhookWorkerResult): Promise<void> => {
    const nowDate = now();
    const nowIso = nowDate.toISOString();
    const due = await options.store.listDueDeliveries(nowIso, fetchLimit);

    for (const delivery of due) {
      result.attemptedDeliveries += 1;
      const sub = await options.store.findSubscriptionById(delivery.subscriptionId);

      if (!sub || (!sub.active && delivery.eventType !== 'webhook.test')) {
        await options.store.markDeliveryFailed(delivery.id, {
          attempts: delivery.attempts + 1,
          status: 'dead',
          nextRetryAt: nowIso,
          statusCode: null,
          error: sub ? 'Subscription is paused' : 'Subscription deleted',
          updatedAt: nowIso,
        });
        result.deadLettered += 1;
        continue;
      }

      const urlCheck = await assertWebhookUrlResolvesPublic(sub.url, {
        allowInsecureLocalhost: options.allowInsecureLocalhost,
        lookupFn: options.lookupFn,
      });

      const handleFailure = async (statusCode: number | null, errorMessage: string): Promise<void> => {
        const nextAttempts = delivery.attempts + 1;
        const isDead = nextAttempts >= maxAttempts;
        const nextRetryAt = isDead
          ? nowIso
          : new Date(nowDate.getTime() + computeRetryDelayMs(nextAttempts)).toISOString();

        await options.store.markDeliveryFailed(delivery.id, {
          attempts: nextAttempts,
          status: isDead ? 'dead' : 'pending',
          nextRetryAt,
          statusCode,
          error: errorMessage,
          updatedAt: nowIso,
        });

        if (isDead) {
          result.deadLettered += 1;
        } else {
          result.retried += 1;
        }

        const nextFailures = sub.consecutiveFailures + 1;
        const shouldPause = sub.active && nextFailures >= circuitBreakerThreshold;
        await options.store.recordSubscriptionFailure(sub.id, {
          consecutiveFailures: nextFailures,
          active: shouldPause ? false : sub.active,
          pausedReason: shouldPause
            ? `Auto-paused after ${nextFailures} consecutive delivery failures`
            : sub.pausedReason,
          updatedAt: nowIso,
        });
        if (shouldPause) {
          result.pausedSubscriptions += 1;
          logger?.warn?.('Auto-paused webhook subscription after repeated failures', {
            subscriptionId: sub.id,
            consecutiveFailures: nextFailures,
          });
        }
      };

      if (!urlCheck.ok) {
        await handleFailure(null, `Blocked destination URL: ${urlCheck.error}`);
        continue;
      }

      let secret: string;
      try {
        secret = options.store.decryptSecret(sub);
      } catch (err) {
        await handleFailure(
          null,
          `Failed to decrypt signing secret: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }

      const headers = buildWebhookHeaders({
        secret,
        payload: delivery.payloadJson,
        eventId: delivery.eventId,
        eventType: delivery.eventType,
        timestampSec: Math.floor(nowDate.getTime() / 1000),
      });

      let response: Response;
      try {
        response = await fetchFn(sub.url, {
          method: 'POST',
          headers,
          body: delivery.payloadJson,
          redirect: 'manual',
          signal: AbortSignal.timeout(deliveryTimeoutMs),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await handleFailure(null, message);
        continue;
      }

      // Discard response body to release sockets promptly.
      await response.body?.cancel().catch(() => {});

      if (response.status >= 300 && response.status < 400) {
        await handleFailure(response.status, 'Redirect responses are not followed');
        continue;
      }

      if (response.status >= 200 && response.status < 300) {
        await options.store.markDeliveryDelivered(delivery.id, response.status, nowIso);
        if (sub.consecutiveFailures > 0 || sub.pausedReason !== null) {
          await options.store.resetSubscriptionFailures(sub.id, nowIso);
        }
        result.delivered += 1;
        continue;
      }

      await handleFailure(response.status, `Receiver responded with HTTP ${response.status}`);
    }
  };

  const sweep = async (): Promise<WebhookWorkerResult> => {
    const result: WebhookWorkerResult = {
      polledEvents: 0,
      enqueuedDeliveries: 0,
      attemptedDeliveries: 0,
      delivered: 0,
      retried: 0,
      deadLettered: 0,
      pausedSubscriptions: 0,
      pollError: null,
    };

    await pollAndFanOut(result);
    await dispatchDueDeliveries(result);
    return result;
  };

  const runOnce = (): Promise<WebhookWorkerResult> => {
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
        logger?.error?.('Webhook worker sweep failed unexpectedly', {
          error: err instanceof Error ? err.message : String(err),
        });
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
