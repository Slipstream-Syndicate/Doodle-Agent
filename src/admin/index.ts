import { Router, type Request, type Response } from "express";
import { resolveAgentIdentity } from "../agent/identity";
import type { AppConfig } from "../config/loadConfig";
import {
  getOutboxItem,
  getQueuedIntake,
  getReviewById,
  getStats,
  listAdminActions,
  listAllReviews,
  listFailedOutbox,
  listFlaggedReviews,
  listOutboxForReview,
  listParkedIntake,
  listPendingReviews,
  listQueuedIntake,
  recordAdminAction,
  resetIntake,
  resetOutbox,
  transaction,
  updateReviewStatus,
} from "../db";
import { validateReply } from "../generation/validation";
import { processQueuedIntake } from "../intake/worker";
import { deliverOutbox, deliverOutboxItem, enqueueCallback } from "../routing/outbox";
import type { ReplyStatus, ReviewRecord, ShowcaseStatus, ValidationIssue } from "../types";
import { clearAdminCookie, requireAdmin } from "./auth";
import { NOTICES, renderDashboard, type NoticeCode } from "./dashboard";

function parseLimit(raw: unknown, fallback: number, max = 200): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}

function parseId(raw: string): number | null {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function truthy(value: unknown): boolean {
  return value === true || value === "true" || value === "on" || value === "1";
}

function wantsHtml(req: Request): boolean {
  return req.accepts(["json", "html"]) === "html";
}

/** Replies a human may still act on. Posted and rejected replies are final. */
const ACTIONABLE: ReadonlySet<ReplyStatus> = new Set(["pending_approval", "needs_review"]);

/**
 * Send a failure: JSON for API clients; for dashboard form posts, a redirect back with a
 * fixed notice code (never free text from the URL) so the operator sees what happened.
 */
function fail(req: Request, res: Response, status: number, notice: NoticeCode, extra: Record<string, unknown> = {}): void {
  if (wantsHtml(req)) {
    res.redirect(303, `/admin?notice=${notice}`);
    return;
  }
  res.status(status).json({ ok: false, error: NOTICES[notice], ...extra });
}

function done(req: Request, res: Response, body: Record<string, unknown>): void {
  if (wantsHtml(req)) {
    res.redirect(303, "/admin");
    return;
  }
  res.json({ ok: true, ...body });
}

export function createAdminRouter(config: AppConfig): Router {
  const router = Router();
  router.use(requireAdmin(config));

  const showcaseFor = (record: ReviewRecord): ShowcaseStatus =>
    record.rating >= config.client.showcase.autoPublishMinRating ? "published" : "not_eligible";

  /**
   * Apply a human decision atomically: the status change, its audit entry, and the
   * callback telling the company's system about it. Delivery then runs in the background.
   */
  function decide(
    record: ReviewRecord,
    action: string,
    updates: Parameters<typeof updateReviewStatus>[1],
    options: { overridden?: boolean; detail?: string; notify?: boolean } = {}
  ): ReviewRecord | null {
    const { updated, outboxIds } = transaction(() => {
      const next = updateReviewStatus(record.id, updates);
      recordAdminAction(record.id, action, options.overridden ?? false, options.detail);
      const ids: number[] = [];
      if (next && options.notify !== false) {
        const id = enqueueCallback(next, config);
        if (id !== null) ids.push(id);
      }
      return { updated: next && getReviewById(record.id), outboxIds: ids };
    });
    void deliverOutbox(outboxIds, config);
    return updated;
  }

  router.get("/", (req, res) => {
    const notice = typeof req.query.notice === "string" && req.query.notice in NOTICES ? (req.query.notice as NoticeCode) : null;
    res.type("html").send(
      renderDashboard({
        pending: listPendingReviews(50),
        recent: listAllReviews(25),
        stats: getStats(),
        parkedIntake: listParkedIntake(50),
        failedDeliveries: listFailedOutbox(50),
        productName: config.client.productName,
        agent: resolveAgentIdentity(config.client),
        notice,
      })
    );
  });

  router.post("/logout", (req, res) => {
    clearAdminCookie(req, res);
    if (wantsHtml(req)) {
      res.redirect(303, "/admin");
      return;
    }
    res.json({ ok: true });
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
    res.json({
      ...record,
      history: listAdminActions(record.id),
      deliveries: listOutboxForReview(record.id).map(({ payload: _payload, ...delivery }) => delivery),
    });
  });

  /** Load the review named in the URL, or answer 404. */
  function loadReview(req: Request, res: Response): ReviewRecord | null {
    const id = parseId(req.params.id as string);
    const record = id === null ? null : getReviewById(id);
    if (!record) {
      fail(req, res, 404, "not_found");
      return null;
    }
    return record;
  }

  /**
   * Approve a held reply as-is and publish it.
   *
   * A reply held by the approval gate already passed the guardrails. A reply held because
   * it FAILED them is re-validated: if it still fails, approving it needs an explicit
   * override, exactly like a failing edit -- one click must not publish a refund promise.
   */
  router.post("/reviews/:id/approve", (req, res) => {
    const record = loadReview(req, res);
    if (!record) return;
    if (!ACTIONABLE.has(record.replyStatus)) {
      fail(req, res, 409, "not_actionable", { status: record.replyStatus });
      return;
    }

    const override = truthy((req.body as { override?: unknown } | undefined)?.override);
    let issues: ValidationIssue[] = [];
    if (record.replyStatus === "needs_review") {
      issues = validateReply(
        record.replyText,
        { reviewerName: record.reviewerName ?? undefined, rating: record.rating, text: record.text },
        config.client
      ).issues;
      if (issues.length > 0 && !override) {
        fail(req, res, 422, "override_required", { issues });
        return;
      }
    }

    const updated = decide(
      record,
      "approve",
      { replyStatus: "posted", showcaseStatus: showcaseFor(record), validationIssues: issues },
      { overridden: issues.length > 0, detail: issues.map((issue) => issue.code).join(",") || undefined }
    );
    done(req, res, { status: "posted", overridden: issues.length > 0, review: updated });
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
    const record = loadReview(req, res);
    if (!record) return;
    if (!ACTIONABLE.has(record.replyStatus)) {
      fail(req, res, 409, "not_actionable", { status: record.replyStatus });
      return;
    }

    const body = (req.body ?? {}) as { replyText?: unknown; override?: unknown };
    const replyText = typeof body.replyText === "string" ? body.replyText.trim() : "";
    if (!replyText) {
      fail(req, res, 400, "reply_required");
      return;
    }
    if (replyText.length > 5000) {
      fail(req, res, 400, "reply_too_long");
      return;
    }

    const override = truthy(body.override);
    const validation = validateReply(
      replyText,
      { reviewerName: record.reviewerName ?? undefined, rating: record.rating, text: record.text },
      config.client
    );

    if (!validation.ok && !override) {
      // Preserve the operator's wording so the edit is not lost, but keep it unpublished.
      const held = decide(
        record,
        "edit_held",
        {
          replyText,
          replyStatus: "needs_review",
          showcaseStatus: record.rating >= config.client.showcase.autoPublishMinRating ? "pending_approval" : "not_eligible",
          validationIssues: validation.issues,
        },
        { detail: validation.issues.map((issue) => issue.code).join(","), notify: false }
      );

      if (wantsHtml(req)) {
        res.redirect(303, "/admin?notice=edit_held");
        return;
      }
      res.status(422).json({
        ok: false,
        error: NOTICES.edit_held,
        issues: validation.issues,
        review: held,
      });
      return;
    }

    const updated = decide(
      record,
      "edit_post",
      {
        replyText,
        replyStatus: "posted",
        showcaseStatus: showcaseFor(record),
        validationIssues: validation.ok ? [] : validation.issues,
      },
      { overridden: !validation.ok, detail: validation.issues.map((issue) => issue.code).join(",") || undefined }
    );
    done(req, res, { status: "posted", overridden: !validation.ok, review: updated });
  });

  /** Rejecting keeps the draft on record but guarantees it is never publicly visible. */
  router.post("/reviews/:id/reject", (req, res) => {
    const record = loadReview(req, res);
    if (!record) return;
    if (record.replyStatus === "rejected") {
      fail(req, res, 409, "not_actionable", { status: record.replyStatus });
      return;
    }

    const updated = decide(record, record.replyStatus === "posted" ? "retract" : "reject", {
      replyStatus: "rejected",
      showcaseStatus: "excluded",
    });
    done(req, res, { status: "rejected", review: updated });
  });

  /** Publish an answered review to the website showcase, or keep it off. */
  router.post("/reviews/:id/showcase", (req, res) => {
    const record = loadReview(req, res);
    if (!record) return;
    const action = (req.body as { action?: unknown } | undefined)?.action;

    if (action === "publish") {
      if (record.replyStatus !== "posted" || record.rating < config.client.showcase.autoPublishMinRating) {
        fail(req, res, 409, "not_publishable");
        return;
      }
      const updated = decide(record, "showcase_publish", { showcaseStatus: "published" }, { notify: false });
      done(req, res, { showcaseStatus: "published", review: updated });
      return;
    }
    if (action === "exclude") {
      const updated = decide(record, "showcase_exclude", { showcaseStatus: "excluded" }, { notify: false });
      done(req, res, { showcaseStatus: "excluded", review: updated });
      return;
    }
    fail(req, res, 400, "bad_action");
  });

  /** Re-send the review's current state to the company's callback endpoint. */
  router.post("/reviews/:id/callback", (req, res) => {
    const record = loadReview(req, res);
    if (!record) return;
    if (!config.client.integration.callbackUrl) {
      fail(req, res, 409, "no_callback");
      return;
    }
    const outboxId = transaction(() => {
      recordAdminAction(record.id, "callback_resend");
      return enqueueCallback(record, config);
    });
    if (outboxId !== null) void deliverOutbox([outboxId], config);
    done(req, res, { queued: true, deliveryId: outboxId });
  });

  router.get("/queue", (_req, res) => {
    res.json({
      queued: listQueuedIntake(200),
      parked: listParkedIntake(200),
      failedDeliveries: listFailedOutbox(200).map(({ payload: _payload, ...delivery }) => delivery),
    });
  });

  /** Give a parked async review a fresh set of attempts, starting now. */
  router.post("/queue/:id/retry", (req, res) => {
    const id = parseId(req.params.id);
    if (id === null || !getQueuedIntake(id) || !resetIntake(id)) {
      fail(req, res, 404, "not_found");
      return;
    }
    processQueuedIntake(id, config).catch((error: unknown) => console.error(`Retry of queued review ${id} failed:`, error));
    done(req, res, { retrying: id });
  });

  /** Give a failed email/callback a fresh set of attempts, starting now. */
  router.post("/deliveries/:id/retry", (req, res) => {
    const id = parseId(req.params.id);
    if (id === null || !getOutboxItem(id) || !resetOutbox(id)) {
      fail(req, res, 404, "not_found");
      return;
    }
    void deliverOutboxItem(id, config).catch((error: unknown) => console.error(`Retry of delivery ${id} failed:`, error));
    done(req, res, { retrying: id });
  });

  return router;
}
