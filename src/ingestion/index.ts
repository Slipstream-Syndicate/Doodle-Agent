import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { resolveAgentIdentity } from "../agent/identity";
import type { AppConfig } from "../config/loadConfig";
import { enqueueIntake, getReviewByExternalId } from "../db";
import { processQueuedIntake } from "../intake/worker";
import { processReview } from "../pipeline";
import type { ReviewRecord } from "../types";

/**
 * Intake for reviews the company has already collected.
 *
 * This agent does not gather reviews -- the company owns that surface. Reviews are handed
 * to this endpoint by their system, and the agent classifies, replies, and routes.
 */
const incomingReviewSchema = z
  .object({
    /** The company's own id for this review, echoed back so they can correlate the reply. */
    externalId: z.string().trim().min(1).max(128).optional(),
    reviewerName: z.string().trim().min(1).max(80).optional(),
    rating: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
    text: z.string().trim().min(1).max(5000),
  })
  .strict();

function publicView(record: ReviewRecord, config: AppConfig) {
  const posted = record.replyStatus === "posted";
  return {
    id: record.id,
    externalId: record.externalId,
    status: record.replyStatus,
    // Only a genuinely posted reply is handed back. A held or failed draft must not reach
    // the caller before a human has cleared it.
    reply: posted ? record.replyText : null,
    agent: posted ? resolveAgentIdentity(config.client) : null,
  };
}

export function createIngestionRouter(config: AppConfig): Router {
  const router = Router();

  /**
   * Every accepted submission spends money at an LLM provider, so intake is rate limited
   * per IP. Without this, one script can run up an unbounded bill.
   */
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.INGEST_RATE_LIMIT ?? 20),
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many reviews submitted from this address. Please try again later." },
  });

  router.post("/reviews", limiter, async (req, res) => {
    const parsed = incomingReviewSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid review payload",
        details: parsed.error.issues.map((issue) => ({
          field: issue.path.join(".") || "(root)",
          message: issue.message,
        })),
      });
      return;
    }

    const review = parsed.data;

    // Idempotency: a webhook retry from the company's system must not produce a second
    // review, a second LLM bill, and a second public reply.
    if (review.externalId) {
      const existing = getReviewByExternalId(review.externalId);
      if (existing) {
        res.status(200).json({ ...publicView(existing, config), duplicate: true });
        return;
      }
    }

    /**
     * Async mode acknowledges immediately and delivers the reply via the configured
     * callback. Generation takes several seconds and may retry, which is far too long to
     * hold open a request made from a customer-facing form.
     */
    if (config.client.integration.mode === "async") {
      // Persist BEFORE acknowledging: a 202 is a promise that the reply will arrive, and
      // that promise has to survive a restart.
      const queueId = enqueueIntake(review);

      res.status(202).json({
        queueId,
        status: "accepted",
        externalId: review.externalId ?? null,
        message: config.client.integration.callbackUrl
          ? "Review accepted. The reply will be delivered to the configured callback URL."
          : "Review accepted. No callback URL is configured, so the reply will only be available via the admin API.",
      });

      // Not awaited: the response is already sent. A failure here leaves the item in the
      // queue, where startup recovery will pick it up.
      void processQueuedIntake(queueId, config);
      return;
    }

    try {
      const { record } = await processReview(review, config);
      res.status(201).json(publicView(record, config));
    } catch (error) {
      console.error("Failed to process incoming review:", error);
      res.status(502).json({ error: "Could not generate a reply for this review right now." });
    }
  });

  return router;
}
