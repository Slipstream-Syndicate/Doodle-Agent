process.env.DB_PATH = ":memory:";

import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import type { Transporter } from "nodemailer";
import { getDb } from "../src/db";
import { generateReply } from "../src/generation";
import { processReview } from "../src/pipeline";
import { setTransport } from "../src/routing/feedback-portal/email";
import { getShowcaseFeed } from "../src/routing/showcase";
import type { IncomingReview } from "../src/types";
import { fakeAdapter, makeAppConfig, fullReply } from "./helpers";

const fuseReview: IncomingReview = {
  reviewerName: "Alex",
  rating: 2,
  text: "The fuse burnt out after two days and the charger stopped working.",
};

const praiseReview: IncomingReview = {
  reviewerName: "Jamie",
  rating: 5,
  text: "The fast-charge dock is brilliant and the battery lasts all weekend.",
};

const goodLowReply = fullReply(
  "We're sorry the fuse burnt out and the charger stopped working, Alex. " +
    "Please reach us at support@acme.example.com so we can look into what happened."
);
const goodHighReply = fullReply("Thanks Jamie! Glad the fast-charge dock and battery are working out.");

/** Captures outbound mail instead of opening an SMTP connection. */
function stubMail() {
  const sent: Array<Record<string, unknown>> = [];
  setTransport({
    async sendMail(message: Record<string, unknown>) {
      sent.push(message);
      return { messageId: "stub" };
    },
  } as unknown as Transporter);
  return sent;
}

beforeEach(() => {
  getDb().exec("DELETE FROM reviews");
  setTransport(null);
});

describe("generateReply — validate-and-regenerate loop", () => {
  it("returns the first draft when it already passes", async () => {
    const adapter = fakeAdapter([goodLowReply]);
    const outcome = await generateReply(
      fuseReview,
      { tier: "low", escalation: { flagged: false, reasons: [] } },
      makeAppConfig(),
      adapter
    );
    assert.equal(outcome.attempts, 1);
    assert.equal(outcome.failedValidation, undefined);
  });

  it("regenerates after a failure and feeds the problems back to the model", async () => {
    const adapter = fakeAdapter([fullReply("Sorry for your experience."), goodLowReply]);
    const outcome = await generateReply(
      fuseReview,
      { tier: "low", escalation: { flagged: false, reasons: [] } },
      makeAppConfig(),
      adapter
    );

    assert.equal(outcome.attempts, 2);
    assert.equal(outcome.failedValidation, undefined);
    assert.equal(outcome.replyText, goodLowReply);
    assert.ok(adapter.calls[1].includes("too_generic"), "retry prompt should name the failed check");
  });

  it("gives up after maxAttempts and reports why", async () => {
    const adapter = fakeAdapter([fullReply("Sorry for your experience.")]);
    const outcome = await generateReply(
      fuseReview,
      { tier: "low", escalation: { flagged: false, reasons: [] } },
      makeAppConfig({ llm: { provider: "anthropic", model: "m", maxAttempts: 2 } }),
      adapter
    );

    assert.equal(outcome.attempts, 2);
    assert.equal(adapter.calls.length, 2);
    assert.ok(outcome.failedValidation);
    assert.ok(outcome.failedValidation.some((issue) => issue.code === "too_generic"));
  });
});

describe("processReview — auto-post defaults", () => {
  it("posts a high-rated reply and publishes it to the showcase", async () => {
    stubMail();
    const { record } = await processReview(praiseReview, makeAppConfig(), {
      adapter: fakeAdapter([goodHighReply]),
    });

    assert.equal(record.replyStatus, "posted");
    assert.equal(record.showcaseStatus, "published");
    assert.equal(getShowcaseFeed().length, 1);
  });

  it("posts a low-rated reply but keeps it off the public showcase", async () => {
    stubMail();
    const { record } = await processReview(fuseReview, makeAppConfig(), {
      adapter: fakeAdapter([goodLowReply]),
    });

    assert.equal(record.replyStatus, "posted");
    assert.equal(record.showcaseStatus, "not_eligible");
    assert.equal(getShowcaseFeed().length, 0);
  });

  it("routes low-rated reviews to the feedback portal", async () => {
    const sent = stubMail();
    const { routing } = await processReview(fuseReview, makeAppConfig(), { adapter: fakeAdapter([goodLowReply]) });
    await routing;

    assert.equal(sent.length, 1);
    assert.match(String(sent[0].subject), /2-star/);
    assert.match(String(sent[0].text), /fuse burnt out/);
  });

  it("does not email the portal about an ordinary high-rated review", async () => {
    const sent = stubMail();
    const { routing } = await processReview(praiseReview, makeAppConfig(), { adapter: fakeAdapter([goodHighReply]) });
    await routing;
    assert.equal(sent.length, 0);
  });

  it("alerts on an escalation even when the rating is high", async () => {
    const sent = stubMail();
    const review: IncomingReview = {
      reviewerName: "Sam",
      rating: 5,
      text: "The fast-charge dock is great, but you overcharged me and my lawyer will call.",
    };
    const reply = fullReply("Thanks Sam — glad the fast-charge dock works well for you.");

    const { record, routing } = await processReview(review, makeAppConfig(), { adapter: fakeAdapter([reply]) });
    await routing;

    assert.equal(record.tier, "high");
    assert.equal(record.escalationFlagged, true);
    assert.equal(sent.length, 1);
    assert.match(String(sent[0].subject), /PRIORITY/);
  });

  it("survives an SMTP outage without losing the stored review", async () => {
    setTransport({
      async sendMail() {
        throw new Error("SMTP down");
      },
    } as unknown as Transporter);

    const onRouteError = mock.fn();
    const { record, routing } = await processReview(fuseReview, makeAppConfig(), {
      adapter: fakeAdapter([goodLowReply]),
      onRouteError,
    });
    await routing;

    assert.equal(onRouteError.mock.callCount(), 1);
    assert.equal(record.replyStatus, "posted");
  });
});

describe("processReview — guardrail hold", () => {
  it("never posts a reply that failed validation", async () => {
    const sent = stubMail();
    const { record, routing } = await processReview(fuseReview, makeAppConfig(), {
      adapter: fakeAdapter([fullReply("We will refund you in full.")]),
    });
    await routing;

    assert.equal(record.replyStatus, "needs_review");
    assert.ok(record.validationIssues.some((issue) => issue.code === "compensation_promise"));
    assert.equal(getShowcaseFeed().length, 0);
    assert.match(String(sent[0].text), /NOT posted/);
  });

  it("holds a high-rated review out of the showcase when its reply is held", async () => {
    stubMail();
    const { record } = await processReview(praiseReview, makeAppConfig(), {
      adapter: fakeAdapter([fullReply("Thanks! Here is a discount code.")]),
    });

    assert.equal(record.replyStatus, "needs_review");
    assert.equal(record.showcaseStatus, "pending_approval");
    assert.equal(getShowcaseFeed().length, 0);
  });
});

describe("processReview — optional approval gate", () => {
  it("holds every tier when the gate is switched on", async () => {
    stubMail();
    const config = makeAppConfig({ automation: { requireApproval: { high: true, low: true } } });

    const high = await processReview(praiseReview, config, { adapter: fakeAdapter([goodHighReply]) });
    const low = await processReview(fuseReview, config, { adapter: fakeAdapter([goodLowReply]) });

    assert.equal(high.record.replyStatus, "pending_approval");
    assert.equal(low.record.replyStatus, "pending_approval");
    assert.equal(getShowcaseFeed().length, 0);
  });

  it("can gate the showcase alone while replies still auto-post", async () => {
    stubMail();
    const config = makeAppConfig({ showcase: { requireApproval: true, autoPublishMinRating: 4 } });
    const { record } = await processReview(praiseReview, config, {
      adapter: fakeAdapter([goodHighReply]),
    });

    assert.equal(record.replyStatus, "posted");
    assert.equal(record.showcaseStatus, "pending_approval");
    assert.equal(getShowcaseFeed().length, 0);
  });
});
