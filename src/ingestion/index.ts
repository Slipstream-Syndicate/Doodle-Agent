import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { resolveAgentIdentity } from "../agent/identity";
import type { AppConfig } from "../config/loadConfig";
import { enqueueIntake, getQueuedIntakeByExternalId, getReviewByExternalId } from "../db";
import { processQueuedIntake } from "../intake/worker";
import { processReview } from "../pipeline";
import type { ReviewRecord, ReviewSource } from "../types";

/**
 * Intake for reviews the company has already collected.
 *
 * Two kinds of caller:
 * - The company's own system, authenticated with an INTAKE_API_KEYS key. Its quota is
 *   per key, so a whole backend behind one IP is not throttled like a single browser.
 * - Anonymous browsers using the embeddable review form, only when
 *   intake.allowPublicSubmissions is on. Those are rate limited per IP, may not claim an
 *   externalId (which would let a stranger squat on the company's ids), and are never
 *   auto-published to the public showcase.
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

const WINDOW_MS = 15 * 60 * 1000;

interface Principal {
  source: ReviewSource;
  /** Stable, non-secret identifier for the API key (rate-limit bucket). */
  keyId?: string;
}

function keyFingerprint(key: string): string {
  return crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
}

function extractIntakeKey(req: Request): string | null {
  const header = req.get("authorization");
  if (header?.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    if (token) return token;
  }
  const apiKey = req.get("x-api-key")?.trim();
  return apiKey ? apiKey : null;
}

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

  // Pre-hash the keys so each request does one constant-time comparison per key.
  const keyDigests = config.intakeApiKeys.map((key) => ({
    id: keyFingerprint(key),
    digest: crypto.createHash("sha256").update(key, "utf8").digest(),
  }));

  function authenticate(req: Request, res: Response, next: NextFunction): void {
    const provided = extractIntakeKey(req);
    if (provided !== null) {
      const digest = crypto.createHash("sha256").update(provided, "utf8").digest();
      // Compare against every key without short-circuiting.
      let match: string | undefined;
      for (const key of keyDigests) {
        if (crypto.timingSafeEqual(digest, key.digest)) match = key.id;
      }
      if (!match) {
        res.status(401).json({ error: "Invalid API key" });
        return;
      }
      res.locals.principal = { source: "api", keyId: match } satisfies Principal;
      next();
      return;
    }

    if (!config.client.intake.allowPublicSubmissions) {
      res.setHeader("WWW-Authenticate", 'Bearer realm="review-intake"');
      res.status(401).json({ error: "An API key is required to submit reviews." });
      return;
    }
    res.locals.principal = { source: "public" } satisfies Principal;
    next();
  }

  /**
   * Every accepted submission spends money at an LLM provider, so intake is rate limited.
   * Anonymous traffic is keyed by IP -- which is only trustworthy when TRUST_PROXY_HOPS
   * matches the real proxy chain -- and authenticated traffic by API key.
   */
  const publicLimiter = rateLimit({
    windowMs: WINDOW_MS,
    limit: config.rateLimits.publicPer15Min,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many reviews submitted from this address. Please try again later." },
  });
  const trustedLimiter = rateLimit({
    windowMs: WINDOW_MS,
    limit: config.rateLimits.trustedPer15Min,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (_req, res) => `key:${(res.locals.principal as Principal).keyId}`,
    message: { error: "Intake rate limit for this API key exceeded. Please slow down." },
  });

  function limit(req: Request, res: Response, next: NextFunction): void {
    const principal = res.locals.principal as Principal;
    (principal.source === "api" ? trustedLimiter : publicLimiter)(req, res, next);
  }

  /** externalIds whose reply is being generated right now, so a concurrent retry cannot double-bill. */
  const inProgress = new Set<string>();

  router.post("/reviews", authenticate, limit, async (req, res) => {
    const principal = res.locals.principal as Principal;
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

    if (review.externalId && principal.source === "public") {
      res.status(400).json({
        error: "Invalid review payload",
        details: [{ field: "externalId", message: "externalId is only accepted on authenticated requests" }],
      });
      return;
    }

    // Idempotency: a webhook retry from the company's system must not produce a second
    // review, a second LLM bill, and a second public reply. Every check below and the
    // claim on `inProgress` run synchronously, so no other request can interleave.
    const externalId = review.externalId;
    if (externalId) {
      const existing = getReviewByExternalId(externalId);
      if (existing) {
        res.status(200).json({ ...publicView(existing, config), duplicate: true });
        return;
      }
      const queued = getQueuedIntakeByExternalId(externalId);
      if (queued) {
        res.status(202).json({ queueId: queued.id, status: "accepted", externalId, duplicate: true });
        return;
      }
      if (inProgress.has(externalId)) {
        res.setHeader("Retry-After", "5");
        res.status(409).json({ error: "This review is already being processed. Retry shortly for the result." });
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
      const queueId = enqueueIntake(review, principal.source);

      res.status(202).json({
        queueId,
        status: "accepted",
        externalId: externalId ?? null,
        message: config.client.integration.callbackUrl
          ? "Review accepted. The reply will be delivered to the configured callback URL."
          : "Review accepted. No callback URL is configured, so the reply will only be available via the admin API.",
      });

      // Not awaited: the response is already sent. A failure leaves the item queued for
      // the background worker to retry.
      processQueuedIntake(queueId, config).catch((error: unknown) => {
        console.error(`Queued review ${queueId} could not be processed:`, error);
      });
      return;
    }

    if (externalId) inProgress.add(externalId);
    try {
      // Routing (email/callback) continues in the background; the caller only waits for the reply.
      const { record, duplicate } = await processReview(review, config, { source: principal.source });
      res.status(duplicate ? 200 : 201).json({ ...publicView(record, config), ...(duplicate ? { duplicate } : {}) });
    } catch (error) {
      console.error("Failed to process incoming review:", error);
      res.status(502).json({ error: "Could not generate a reply for this review right now." });
    } finally {
      if (externalId) inProgress.delete(externalId);
    }
  });

  return router;
}
