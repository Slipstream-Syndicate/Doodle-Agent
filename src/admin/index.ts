import { Router, type Request, type Response } from "express";
import { resolveAgentIdentity } from "../agent/identity";
import { validateReply } from "../generation/validation";
import type { AppConfig } from "../config/loadConfig";
import {
  getReviewById,
  getStats,
  listAllReviews,
  listFlaggedReviews,
  listPendingReviews,
  updateReviewStatus,
} from "../db";
import type { ReplyStatus, ShowcaseStatus } from "../types";
import { requireAdmin } from "./auth";
import { renderDashboard } from "./dashboard";

function parseLimit(raw: unknown, fallback: number, max = 200): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function createAdminRouter(config: AppConfig): Router {
  const router = Router();
  router.use(requireAdmin(config));

  router.get("/", (_req, res) => {
    res
      .type("html")
      .send(
        renderDashboard(listPendingReviews(50), listAllReviews(25), getStats(), config.client.productName, resolveAgentIdentity(config.client))
      );
  });

  router.get("/stats", (_req, res) => {
    res.json(getStats());
  });

  router.get("/reviews", (req, res) => {
    const limit = parseLimit(req.query.limit, 100);
    const status = typeof req.query.status === "string" ? req.query.status : undefined;

    if (status === "pending") {
      res.json(listPendingReviews(limit));
      return;
    }
    if (status === "escalated") {
      res.json(listFlaggedReviews(limit));
      return;
    }
    res.json(listAllReviews(limit));
  });

  router.get("/reviews/:id", (req, res) => {
    const id = parseId(req.params.id);
    const record = id === null ? null : getReviewById(id);
    if (!record) {
      res.status(404).json({ error: "Review not found" });
      return;
    }
    res.json(record);
  });

  /**
   * Approving publishes the reply. A high-rated review also becomes eligible for the
   * public website feed at this point, honouring the showcase approval setting.
   */
  router.post("/reviews/:id/approve", (req, res) => {
    const id = parseId(req.params.id);
    const record = id === null ? null : getReviewById(id);
    if (!record) {
      res.status(404).json({ error: "Review not found" });
      return;
    }

    const showcaseStatus: ShowcaseStatus =
      record.rating >= config.client.showcase.autoPublishMinRating ? "published" : "not_eligible";

    const updated = updateReviewStatus(record.id, { replyStatus: "posted", showcaseStatus });
    respond(req, res, updated, "posted");
  });


  /**
   * Edit a drafted reply and post it.
   *
   * The edited text is re-validated exactly like a model draft: an operator fixing a
   * held reply must not be able to hand-type a refund promise into production either.
   * A failing edit is SAVED but not posted -- the review stays held with the new issues
   * attached, so the operator sees precisely what still blocks it.
   *
   * `override` posts a failing edit anyway. That is a deliberate human decision, distinct
   * from a model being talked into it, so it is allowed but recorded.
   */
  router.post("/reviews/:id/reply", (req, res) => {
    const id = parseId(req.params.id);
    const record = id === null ? null : getReviewById(id);
    if (!record) {
      res.status(404).json({ error: "Review not found" });
      return;
    }

    const body = req.body as { replyText?: unknown; override?: unknown };
    const replyText = typeof body.replyText === "string" ? body.replyText.trim() : "";
    if (!replyText) {
      res.status(400).json({ error: "replyText is required" });
      return;
    }
    if (replyText.length > 5000) {
      res.status(400).json({ error: "replyText is too long" });
      return;
    }

    const override = body.override === true || body.override === "true" || body.override === "on";

    const validation = validateReply(
      replyText,
      { reviewerName: record.reviewerName ?? undefined, rating: record.rating, text: record.text },
      config.client
    );

    if (!validation.ok && !override) {
      // Preserve the operator's wording so the edit is not lost, but keep it unpublished.
      const held = updateReviewStatus(record.id, {
        replyText,
        replyStatus: "needs_review",
        showcaseStatus: record.rating >= config.client.showcase.autoPublishMinRating
          ? "pending_approval"
          : "not_eligible",
        validationIssues: validation.issues,
      });

      if (req.accepts(["json", "html"]) === "html") {
        res.redirect(303, "/admin");
        return;
      }
      res.status(422).json({
        ok: false,
        error: "Edited reply failed the compliance checks and was not posted.",
        issues: validation.issues,
        review: held,
      });
      return;
    }

    const updated = updateReviewStatus(record.id, {
      replyText,
      replyStatus: "posted",
      showcaseStatus:
        record.rating >= config.client.showcase.autoPublishMinRating ? "published" : "not_eligible",
      validationIssues: validation.ok ? [] : validation.issues,
    });

    if (req.accepts(["json", "html"]) === "html") {
      res.redirect(303, "/admin");
      return;
    }
    res.json({ ok: true, status: "posted", overridden: !validation.ok, review: updated });
  });

  /** Rejecting keeps the draft on record but guarantees it is never publicly visible. */
  router.post("/reviews/:id/reject", (req, res) => {
    const id = parseId(req.params.id);
    const record = id === null ? null : getReviewById(id);
    if (!record) {
      res.status(404).json({ error: "Review not found" });
      return;
    }

    const updated = updateReviewStatus(record.id, {
      replyStatus: "rejected",
      showcaseStatus: "excluded",
    });
    respond(req, res, updated, "rejected");
  });

  return router;
}

/** Browser form posts get a redirect back to the dashboard; API clients get JSON. */
function respond(
  req: Request,
  res: Response,
  updated: ReturnType<typeof updateReviewStatus>,
  status: ReplyStatus
): void {
  if (req.accepts(["json", "html"]) === "html") {
    res.redirect(303, "/admin");
    return;
  }
  res.json({ ok: true, status, review: updated });
}
