import { classifyReview } from "./classification";
import type { AppConfig } from "./config/loadConfig";
import { dequeueIntake, getReviewByExternalId, getReviewById, insertReview, transaction } from "./db";
import { generateReply } from "./generation";
import type { LlmAdapter } from "./generation/types";
import { deliverOutbox, enqueueCallback, enqueueEmail, type RouteErrorHandler } from "./routing/outbox";
import type {
  ClassificationResult,
  GenerationOutcome,
  IncomingReview,
  ReplyStatus,
  ReviewRecord,
  ReviewSource,
  ShowcaseStatus,
} from "./types";

/**
 * Whether the drafted reply may be published, given the guardrail result and the
 * deployment's approval gate.
 *
 * A reply that failed validation is never auto-posted, no matter how the gate is
 * configured: the compliance check is the last line of defence before a legally risky
 * or obviously generic reply goes public.
 */
export function decideReplyStatus(
  outcome: GenerationOutcome,
  classification: ClassificationResult,
  config: AppConfig
): ReplyStatus {
  if (outcome.failedValidation && outcome.failedValidation.length > 0) {
    return "needs_review";
  }
  return config.client.automation.requireApproval[classification.tier] ? "pending_approval" : "posted";
}

/**
 * Whether the review belongs on the client's public website feed.
 *
 * A review is only ever published once its reply is actually posted -- the showcase
 * renders the review together with the reply, so an unanswered review must not appear.
 * Anonymous submissions from the public review form are unverified, so they always wait
 * for a human before appearing on the company's own website.
 */
export function decideShowcaseStatus(
  review: IncomingReview,
  replyStatus: ReplyStatus,
  config: AppConfig,
  source: ReviewSource = "api"
): ShowcaseStatus {
  if (review.rating < config.client.showcase.autoPublishMinRating) {
    return "not_eligible";
  }
  if (replyStatus !== "posted" || source === "public") {
    return "pending_approval";
  }
  return config.client.showcase.requireApproval ? "pending_approval" : "published";
}

export interface ProcessResult {
  record: ReviewRecord;
  outcome: GenerationOutcome;
  /** True when another request stored this externalId while this one was generating. */
  duplicate: boolean;
  /**
   * Settles once the first delivery attempt of every email/callback has been made.
   * Never rejects; failures are retried by the background worker. Callers on the HTTP
   * path do not await it, so a slow mail server never delays a response.
   */
  routing: Promise<void>;
}

export interface ProcessOptions {
  adapter?: LlmAdapter;
  onRouteError?: RouteErrorHandler;
  /** Intake-queue item this run completes; removed in the same transaction as the insert. */
  queueId?: number;
  source?: ReviewSource;
}

/**
 * Full intake path for one review: classify, draft a compliant reply, persist it with the
 * right status, and route it onward.
 */
export async function processReview(
  review: IncomingReview,
  config: AppConfig,
  options: ProcessOptions = {}
): Promise<ProcessResult> {
  const source = options.source ?? "api";
  const classification = classifyReview(review);
  const outcome = await generateReply(review, classification, config, options.adapter);

  const replyStatus = decideReplyStatus(outcome, classification, config);
  const showcaseStatus = decideShowcaseStatus(review, replyStatus, config, source);

  // Store the review, owe its notifications, and retire its queue entry atomically: a
  // crash can no longer leave a stored reply without its email, or a queue entry that
  // would generate the same reply twice on restart.
  const stored = transaction(() => {
    if (review.externalId) {
      const existing = getReviewByExternalId(review.externalId);
      if (existing) {
        if (options.queueId !== undefined) dequeueIntake(options.queueId);
        return { record: existing, outboxIds: [] as number[], duplicate: true };
      }
    }

    const inserted = insertReview({
      reviewerName: review.reviewerName,
      rating: review.rating,
      text: review.text,
      tier: classification.tier,
      escalationFlagged: classification.escalation.flagged,
      externalId: review.externalId,
      escalationReasons: classification.escalation.reasons,
      replyText: outcome.replyText,
      replyStatus,
      showcaseStatus,
      validationIssues: outcome.failedValidation ?? [],
      generationAttempts: outcome.attempts,
      source,
    });

    const outboxIds: number[] = [];
    // Low-rated reviews feed the company's shortcoming tracking; escalations and
    // guardrail failures need a human regardless of rating.
    if (classification.tier === "low" || inserted.escalationFlagged || replyStatus === "needs_review") {
      outboxIds.push(enqueueEmail(inserted, config));
    }
    // Push the reply back to the company's own system -- the company owns the review
    // surface, so this is how the reply actually reaches customers.
    const callbackId = enqueueCallback(inserted, config);
    if (callbackId !== null) outboxIds.push(callbackId);

    if (options.queueId !== undefined) dequeueIntake(options.queueId);
    // Re-read: enqueueing a callback moved callback_status to "pending".
    return { record: getReviewById(inserted.id) ?? inserted, outboxIds, duplicate: false };
  });

  const routing = deliverOutbox(stored.outboxIds, config, options.onRouteError);
  return { record: stored.record, outcome, duplicate: stored.duplicate, routing };
}
