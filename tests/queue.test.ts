process.env.DB_PATH = ":memory:";

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { Transporter } from "nodemailer";
import {
  dequeueIntake,
  enqueueIntake,
  getDb,
  getQueuedIntake,
  getReviewByExternalId,
  listParkedIntake,
  listQueuedIntake,
  MAX_INTAKE_ATTEMPTS,
  recordIntakeAttempt,
} from "../src/db";
import { processQueuedIntake, resumePendingIntake } from "../src/intake/worker";
import { setTransport } from "../src/routing/feedback-portal/email";
import type { IncomingReview } from "../src/types";
import { fakeAdapter, makeAppConfig } from "./helpers";

/**
 * Async intake answers 202 before the reply exists. These tests hold it to that promise:
 * the work must be durable, resumable, and must not double-reply on resume.
 */

const review: IncomingReview = {
  externalId: "ext-queue-1",
  reviewerName: "Alex",
  rating: 2,
  text: "The fuse burnt out after two days and the charger stopped working.",
};

const goodReply =
  "We're sorry the fuse burnt out and the charger stopped working, Alex. " +
  "Please reach us at support@acme.example.com so we can look into what happened.";

function stubMail() {
  setTransport({ async sendMail() { return { messageId: "stub" }; } } as unknown as Transporter);
}

beforeEach(() => {
  getDb().exec("DELETE FROM reviews");
  getDb().exec("DELETE FROM intake_queue");
  stubMail();
});

describe("intake queue — durability", () => {
  it("persists an accepted review before any reply exists", () => {
    const id = enqueueIntake(review);
    const item = getQueuedIntake(id);

    assert.ok(item);
    assert.equal(item.externalId, "ext-queue-1");
    assert.equal(item.payload.text, review.text);
    assert.equal(item.attempts, 0);
  });

  it("removes the item only once the reply is stored", async () => {
    const id = enqueueIntake(review);
    assert.equal(listQueuedIntake().length, 1);

    const outcome = await processQueuedIntake(id, makeAppConfig(), {
      adapter: fakeAdapter([goodReply]),
    });

    assert.equal(outcome, "processed");
    assert.equal(listQueuedIntake().length, 0, "queue should be drained");
    assert.equal(getReviewByExternalId("ext-queue-1")?.replyStatus, "posted");
  });

  it("leaves the item queued when generation fails, so it can be retried", async () => {
    const id = enqueueIntake(review);

    const failing = {
      async generate(): Promise<string> {
        throw new Error("provider unreachable");
      },
    };

    const outcome = await processQueuedIntake(id, makeAppConfig(), { adapter: failing, onError: () => {} });

    assert.equal(outcome, "failed");
    const item = getQueuedIntake(id);
    assert.ok(item, "item must survive a failed attempt");
    assert.equal(item.attempts, 1);
    assert.match(String(item.lastError), /provider unreachable/);
  });
});

describe("intake queue — resume after a restart", () => {
  it("finishes work that was accepted but never completed", async () => {
    // Simulates the state left behind by a crash mid-generation.
    enqueueIntake(review);
    assert.equal(getReviewByExternalId("ext-queue-1"), null);

    const result = await resumePendingIntake(makeAppConfig(), {
      adapter: fakeAdapter([goodReply]),
    });

    assert.equal(result.resumed, 1);
    assert.equal(result.failed, 0);
    assert.equal(getReviewByExternalId("ext-queue-1")?.replyStatus, "posted");
    assert.equal(listQueuedIntake().length, 0);
  });

  it("does not reply twice if the review was already stored before the crash", async () => {
    const config = makeAppConfig();

    // First pass completes the review but leaves the queue entry behind, which is exactly
    // what a crash between "review stored" and "queue row deleted" looks like.
    const id = enqueueIntake(review);
    await processQueuedIntake(id, config, { adapter: fakeAdapter([goodReply]) });
    const orphan = enqueueIntake(review);

    const outcome = await processQueuedIntake(orphan, config, {
      adapter: fakeAdapter(["THIS SHOULD NEVER BE USED"]),
    });

    assert.equal(outcome, "skipped", "an already-answered review must not be regenerated");
    assert.equal(listQueuedIntake().length, 0);

    const rows = getDb().prepare("SELECT COUNT(*) AS c FROM reviews").get() as { c: number };
    assert.equal(rows.c, 1, "must not create a second review");
  });

  it("does nothing when the queue is empty", async () => {
    const result = await resumePendingIntake(makeAppConfig());
    assert.deepEqual(result, { resumed: 0, failed: 0 });
  });
});

describe("intake queue — poison payload", () => {
  it("parks an item after repeated failures instead of looping forever", () => {
    const id = enqueueIntake(review);

    for (let i = 0; i < MAX_INTAKE_ATTEMPTS; i++) {
      recordIntakeAttempt(id, "boom", 0);
    }

    assert.equal(listQueuedIntake().length, 0, "parked items stop being retried");
    const parked = listParkedIntake();
    assert.equal(parked.length, 1);
    assert.equal(parked[0].attempts, MAX_INTAKE_ATTEMPTS);
  });

  it("reports a missing item rather than throwing", async () => {
    const id = enqueueIntake(review);
    dequeueIntake(id);
    assert.equal(await processQueuedIntake(id, makeAppConfig()), "missing");
  });
});
