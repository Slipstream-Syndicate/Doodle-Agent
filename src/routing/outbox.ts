import type { AppConfig } from "../config/loadConfig";
import {
  enqueueOutbox,
  getOutboxItem,
  listDueOutbox,
  markOutboxAttemptFailed,
  markOutboxDelivered,
  setCallbackStatus,
  type OutboxStatus,
} from "../db";
import type { ReviewRecord } from "../types";
import { buildCallbackPayload, sendCallback } from "./callback";
import { buildFeedbackEmail, sendEmail, type FeedbackEmail } from "./feedback-portal/email";

/**
 * Durable delivery of everything that leaves the process: feedback emails and callbacks.
 *
 * Items are written to the outbox in the same transaction as the review change they
 * describe, attempted once straight away, and retried by the background worker with
 * exponential backoff. So a slow or dead SMTP server / callback endpoint never holds an
 * HTTP request open, never loses a notification across a restart, and leaves a visible
 * "failed" row an operator can retry from the dashboard.
 */

export const EMAIL_MAX_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;

export type RouteErrorHandler = (error: unknown) => void;

/** Delay before attempt `attempt + 1`, doubling from the configured base. */
export function backoffMs(baseMs: number, attempt: number): number {
  return Math.min(baseMs * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
}

/** Owe a feedback email for this review. Call inside the transaction that wrote it. */
export function enqueueEmail(record: ReviewRecord, config: AppConfig): number {
  return enqueueOutbox(record.id, "email", JSON.stringify(buildFeedbackEmail(record, config)), EMAIL_MAX_ATTEMPTS);
}

/**
 * Owe a callback describing the review's current state, if a callback URL is configured.
 * Call inside the transaction that changed the review.
 */
export function enqueueCallback(record: ReviewRecord, config: AppConfig): number | null {
  if (!config.client.integration.callbackUrl) return null;
  const id = enqueueOutbox(
    record.id,
    "callback",
    JSON.stringify(buildCallbackPayload(record, config)),
    config.client.integration.callbackRetries + 1
  );
  setCallbackStatus(record.id, "pending");
  return id;
}

const inFlight = new Set<number>();

/**
 * Attempt one outbox item. Safe to call concurrently for the same id: the second caller
 * sees it in flight and skips, so the immediate attempt and a worker tick never double-send.
 */
export async function deliverOutboxItem(
  id: number,
  config: AppConfig,
  onError?: RouteErrorHandler
): Promise<OutboxStatus | "skipped"> {
  if (inFlight.has(id)) return "skipped";
  const item = getOutboxItem(id);
  if (!item || item.status !== "pending") return "skipped";

  inFlight.add(id);
  try {
    if (item.kind === "email") {
      await sendEmail(JSON.parse(item.payload) as FeedbackEmail, config);
    } else {
      const url = config.client.integration.callbackUrl;
      if (!url) throw new Error("No callback URL is configured any more");
      await sendCallback(url, item.payload, config);
    }
    markOutboxDelivered(id);
    if (item.kind === "callback") setCallbackStatus(item.reviewId, "delivered");
    return "delivered";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = markOutboxAttemptFailed(
      id,
      message,
      Date.now() + backoffMs(config.worker.retryBaseMs, item.attempts + 1)
    );
    if (item.kind === "callback" && status === "failed") setCallbackStatus(item.reviewId, "failed");

    if (onError) {
      onError(error);
    } else {
      const final = status === "failed" ? " -- giving up, retry it from the dashboard" : " -- will retry";
      console.error(`${item.kind} delivery for review ${item.reviewId} failed (attempt ${item.attempts + 1}/${item.maxAttempts})${final}: ${message}`);
    }
    return status;
  } finally {
    inFlight.delete(id);
  }
}

/** Attempt the given items in order. Never rejects: failures are recorded for retry. */
export async function deliverOutbox(ids: number[], config: AppConfig, onError?: RouteErrorHandler): Promise<void> {
  for (const id of ids) {
    try {
      await deliverOutboxItem(id, config, onError);
    } catch (error) {
      // Only reachable on a database failure; the worker will pick the item up again.
      console.error(`Outbox item ${id} could not be processed:`, error);
    }
  }
}

/** Worker entry point: attempt every pending item whose retry time has come. */
export async function processDueOutbox(config: AppConfig, now = Date.now(), onError?: RouteErrorHandler): Promise<number> {
  const due = listDueOutbox(now);
  await deliverOutbox(
    due.map((item) => item.id),
    config,
    onError
  );
  return due.length;
}
