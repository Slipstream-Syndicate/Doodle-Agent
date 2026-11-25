import type { AppConfig } from "../config/loadConfig";
import {
  dequeueIntake,
  getQueuedIntake,
  getReviewByExternalId,
  listDueIntake,
  listQueuedIntake,
  MAX_INTAKE_ATTEMPTS,
  recordIntakeAttempt,
} from "../db";
import type { LlmAdapter } from "../generation/types";
import { processReview } from "../pipeline";
import { backoffMs } from "../routing/outbox";

/**
 * Drains the durable intake queue used by async mode.
 *
 * Async intake acknowledges a review with 202 before the reply exists. That promise is
 * only honest if the work survives failures, so the review is written to `intake_queue`
 * first and removed in the same transaction that stores its reply. A failed attempt is
 * rescheduled with exponential backoff and retried by the background worker -- no
 * restart needed -- until MAX_INTAKE_ATTEMPTS, after which it is parked for a human.
 */

export interface WorkerOptions {
  adapter?: LlmAdapter;
  onError?: (error: unknown, queueId: number) => void;
}

export type IntakeOutcome = "processed" | "skipped" | "failed" | "missing" | "parked";

const inFlight = new Set<number>();

/**
 * Process one queued item. Safe to call twice on the same item: a concurrent call sees it
 * in flight and skips, and an item whose review already exists is just cleared.
 */
export async function processQueuedIntake(
  queueId: number,
  config: AppConfig,
  options: WorkerOptions = {}
): Promise<IntakeOutcome> {
  if (inFlight.has(queueId)) return "skipped";
  const item = getQueuedIntake(queueId);
  if (!item) return "missing";
  if (item.attempts >= MAX_INTAKE_ATTEMPTS) return "parked";

  if (item.externalId && getReviewByExternalId(item.externalId)) {
    // A previous attempt already stored the review; just clear the queue entry.
    dequeueIntake(item.id);
    return "skipped";
  }

  inFlight.add(queueId);
  try {
    const { routing } = await processReview(item.payload, config, {
      adapter: options.adapter,
      queueId: item.id,
      source: item.source,
    });
    await routing;
    return "processed";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const attempts = item.attempts + 1;
    recordIntakeAttempt(item.id, message, Date.now() + backoffMs(config.worker.retryBaseMs, attempts));

    if (options.onError) {
      options.onError(error, item.id);
    } else {
      const parked = attempts >= MAX_INTAKE_ATTEMPTS ? " -- parked, retry it from the dashboard" : " -- will retry";
      console.error(`Queued review ${item.id} failed (attempt ${attempts}/${MAX_INTAKE_ATTEMPTS})${parked}: ${message}`);
    }
    return "failed";
  } finally {
    inFlight.delete(queueId);
  }
}

/** Worker entry point: attempt every queued item whose retry time has come. */
export async function processDueIntake(
  config: AppConfig,
  now = Date.now(),
  options: WorkerOptions = {}
): Promise<{ processed: number; failed: number }> {
  let processed = 0;
  let failed = 0;
  for (const item of listDueIntake(now)) {
    const outcome = await processQueuedIntake(item.id, config, options);
    if (outcome === "processed" || outcome === "skipped") processed++;
    else if (outcome === "failed") failed++;
  }
  return { processed, failed };
}

/**
 * Resume everything left in the queue regardless of schedule. Kept for operators and
 * tests; at runtime the background worker's first tick does the same for due items.
 */
export async function resumePendingIntake(
  config: AppConfig,
  options: WorkerOptions = {}
): Promise<{ resumed: number; failed: number }> {
  const pending = listQueuedIntake();
  if (pending.length === 0) return { resumed: 0, failed: 0 };

  let resumed = 0;
  let failed = 0;
  for (const item of pending) {
    const outcome = await processQueuedIntake(item.id, config, options);
    if (outcome === "processed" || outcome === "skipped") {
      resumed++;
    } else {
      failed++;
    }
  }
  return { resumed, failed };
}
