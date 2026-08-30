import type { AppConfig } from "../config/loadConfig";
import {
  dequeueIntake,
  getQueuedIntake,
  getReviewByExternalId,
  listQueuedIntake,
  MAX_INTAKE_ATTEMPTS,
  recordIntakeAttempt,
} from "../db";
import { processReview } from "../pipeline";
import type { LlmAdapter } from "../generation/types";

/**
 * Drains the durable intake queue used by async mode.
 *
 * Async intake acknowledges a review with 202 before the reply exists. That promise is
 * only honest if the work survives a restart, so the review is written to `intake_queue`
 * first and removed only once a reply has been generated and stored. Anything still in
 * the queue at boot is unfinished business and gets resumed.
 */

export interface WorkerOptions {
  adapter?: LlmAdapter;
  onError?: (error: unknown, queueId: number) => void;
}

/**
 * Process one queued item. Safe to call twice on the same item: if a review with this
 * externalId already exists the work is treated as done, which is what makes a resumed
 * item after a mid-flight crash idempotent rather than a duplicate reply.
 */
export async function processQueuedIntake(
  queueId: number,
  config: AppConfig,
  options: WorkerOptions = {}
): Promise<"processed" | "skipped" | "failed" | "missing"> {
  const item = getQueuedIntake(queueId);
  if (!item) return "missing";

  if (item.externalId && getReviewByExternalId(item.externalId)) {
    // A previous attempt already stored the review; just clear the queue entry.
    dequeueIntake(item.id);
    return "skipped";
  }

  try {
    await processReview(item.payload, config, { adapter: options.adapter });
    dequeueIntake(item.id);
    return "processed";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordIntakeAttempt(item.id, message);

    if (options.onError) {
      options.onError(error, item.id);
    } else {
      const attempts = item.attempts + 1;
      const parked = attempts >= MAX_INTAKE_ATTEMPTS ? " — parked, needs attention" : "";
      console.error(
        `Queued review ${item.id} failed (attempt ${attempts}/${MAX_INTAKE_ATTEMPTS})${parked}: ${message}`
      );
    }
    return "failed";
  }
}

/**
 * Resume everything left in the queue. Called at startup so a crash or deploy mid-flight
 * does not silently swallow reviews the caller was already told had been accepted.
 */
export async function resumePendingIntake(
  config: AppConfig,
  options: WorkerOptions = {}
): Promise<{ resumed: number; failed: number }> {
  const pending = listQueuedIntake();
  if (pending.length === 0) return { resumed: 0, failed: 0 };

  console.log(`Resuming ${pending.length} unfinished review(s) from the intake queue...`);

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

  console.log(`Intake queue drained: ${resumed} completed, ${failed} still pending.`);
  return { resumed, failed };
}
