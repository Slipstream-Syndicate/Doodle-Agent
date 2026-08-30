import { classifyReview } from "./classification";
import type { AppConfig } from "./config/loadConfig";
import { insertReview } from "./db";
import { generateReply } from "./generation";
import type { LlmAdapter } from "./generation/types";
import { deliverCallback } from "./routing/callback";
import { sendToFeedbackPortal } from "./routing/feedback-portal/email";
import type {
  ClassificationResult,
  GenerationOutcome,
  IncomingReview,
  ReplyStatus,
  ReviewRecord,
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
 * A review is only ever published once its reply is actually posted -- the showcase
 * renders the review together with the reply, so an unanswered review must not appear.
 */
export function decideShowcaseStatus(
  review: IncomingReview,
  replyStatus: ReplyStatus,
  config: AppConfig
): ShowcaseStatus {
  if (review.rating < config.client.showcase.autoPublishMinRating) {
    return "not_eligible";
  }
  if (replyStatus !== "posted") {
    return "pending_approval";
  }
  return config.client.showcase.requireApproval ? "pending_approval" : "published";
}

export interface ProcessResult {
  record: ReviewRecord;
  outcome: GenerationOutcome;
}

/**
 * Full intake path for one review: classify, draft a compliant reply, persist it with the
 * right status, and route it onward.
 *
 * Feedback-portal delivery is intentionally awaited but non-fatal -- an SMTP outage must
 * not lose a review that has already been stored and answered.
 */
export async function processReview(
  review: IncomingReview,
  config: AppConfig,
  options: { adapter?: LlmAdapter; onRouteError?: (error: unknown) => void } = {}
): Promise<ProcessResult> {
  const classification = classifyReview(review);
  const outcome = await generateReply(review, classification, config, options.adapter);

  const replyStatus = decideReplyStatus(outcome, classification, config);
  const showcaseStatus = decideShowcaseStatus(review, replyStatus, config);

  const record = insertReview({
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
    callbackStatus: config.client.integration.callbackUrl ? "pending" : "not_configured",
  });

  // Low-rated reviews feed the company's shortcoming tracking; escalations and
  // guardrail failures need a human regardless of rating.
  const needsRouting =
    classification.tier === "low" || record.escalationFlagged || replyStatus === "needs_review";

  if (needsRouting) {
    try {
      await sendToFeedbackPortal(record, config);
    } catch (error) {
      if (options.onRouteError) {
        options.onRouteError(error);
      } else {
        console.error(`Failed to deliver review ${record.id} to the feedback portal:`, error);
      }
    }
  }

  // Push the finished reply back to the company's own system. The company owns the
  // review surface, so this is how the reply actually reaches customers.
  if (config.client.integration.callbackUrl) {
    try {
      await deliverCallback(record, config);
    } catch (error) {
      if (options.onRouteError) {
        options.onRouteError(error);
      } else {
        console.error(`Callback delivery threw for review ${record.id}:`, error);
      }
    }
  }

  return { record, outcome };
}
