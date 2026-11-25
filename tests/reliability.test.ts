process.env.DB_PATH = ":memory:";

import assert from "node:assert/strict";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import {
  enqueueIntake,
  getDb,
  getQueuedIntake,
  listFailedOutbox,
  listQueuedIntake,
  MAX_INTAKE_ATTEMPTS,
} from "../src/db";
import { processDueIntake, processQueuedIntake } from "../src/intake/worker";
import { processReview } from "../src/pipeline";
import { setTransport, type MailTransport } from "../src/routing/feedback-portal/email";
import { backoffMs, EMAIL_MAX_ATTEMPTS, processDueOutbox } from "../src/routing/outbox";
import { createServer } from "../src/server";
import type { IncomingReview } from "../src/types";
import { fakeAdapter, intakeHeaders, makeAppConfig, waitFor } from "./helpers";

const fuse: IncomingReview = {
  reviewerName: "Alex",
  rating: 2,
  text: "The fuse burnt out after two days and the charger stopped working.",
};
const goodLow =
  "We're sorry the fuse burnt out and the charger stopped working, Alex. " +
  "Please reach us at support@acme.example.com so we can look into what happened.";
const praise = "Thanks Jamie! Glad the fast-charge dock and battery are working out.";

let sent: unknown[] = [];
let smtpDown = false;

beforeEach(() => {
  getDb().exec("DELETE FROM reviews");
  getDb().exec("DELETE FROM intake_queue");
  sent = [];
  smtpDown = false;
  setTransport({
    async sendMail(message: unknown) {
      if (smtpDown) throw new Error("SMTP down");
      sent.push(message);
      return { messageId: "stub" };
    },
  } as unknown as MailTransport);
});

describe("async queue retries without a restart", () => {
  it("retries a failed item on the worker's next pass once its backoff elapses", async () => {
    const config = makeAppConfig();
    config.worker.retryBaseMs = 60_000;
    const id = enqueueIntake({ ...fuse, externalId: "ext-1" });

    const down = { async generate(): Promise<string> { throw new Error("provider 503"); } };
    assert.equal(await processQueuedIntake(id, config, { adapter: down, onError: () => {} }), "failed");

    // Not due yet: the worker leaves it alone.
    const early = await processDueIntake(config, Date.now(), { adapter: fakeAdapter([goodLow]) });
    assert.deepEqual(early, { processed: 0, failed: 0 });
    assert.ok(getQueuedIntake(id));

    // After the backoff the same running process completes it.
    const later = await processDueIntake(config, Date.now() + 61_000, { adapter: fakeAdapter([goodLow]) });
    assert.deepEqual(later, { processed: 1, failed: 0 });
    assert.equal(listQueuedIntake().length, 0);
  });

  it("parks an item after the attempt limit so a poison payload cannot loop", async () => {
    const config = makeAppConfig();
    const id = enqueueIntake(fuse);
    const down = { async generate(): Promise<string> { throw new Error("boom"); } };
    for (let i = 0; i < MAX_INTAKE_ATTEMPTS; i++) {
      await processQueuedIntake(id, config, { adapter: down, onError: () => {} });
    }
    assert.equal(await processQueuedIntake(id, config, { adapter: fakeAdapter([goodLow]) }), "parked");
  });

  it("backs off exponentially", () => {
    assert.deepEqual([1, 2, 3, 4].map((n) => backoffMs(1000, n)), [1000, 2000, 4000, 8000]);
    assert.equal(backoffMs(1000, 50), 6 * 60 * 60 * 1000, "capped");
  });
});

describe("crash consistency", () => {
  it("stores the review and retires its queue entry in one step, even without an externalId", async () => {
    const config = makeAppConfig();
    const id = enqueueIntake(fuse);
    await processQueuedIntake(id, config, { adapter: fakeAdapter([goodLow]) });

    assert.equal(getQueuedIntake(id), null);
    const rows = getDb().prepare("SELECT COUNT(*) AS c FROM reviews").get() as { c: number };
    assert.equal(rows.c, 1);
    // Resuming again finds nothing to do rather than replying twice.
    assert.equal(await processQueuedIntake(id, config, { adapter: fakeAdapter(["NEVER"]) }), "missing");
  });
});

describe("outbox delivery", () => {
  it("does not make the caller wait for the mail server", async () => {
    let release!: () => void;
    setTransport({
      sendMail: () => new Promise((resolve) => (release = () => resolve({ messageId: "late" }))),
    } as unknown as MailTransport);

    const { record, routing } = await processReview(fuse, makeAppConfig(), { adapter: fakeAdapter([goodLow]) });
    assert.equal(record.replyStatus, "posted", "the review is stored before the email goes out");
    release();
    await routing;
  });

  it("retries a failed email, then gives up visibly after the attempt limit", async () => {
    const config = makeAppConfig();
    smtpDown = true;
    const { record, routing } = await processReview(fuse, config, { adapter: fakeAdapter([goodLow]), onRouteError: () => {} });
    await routing;

    for (let i = 1; i < EMAIL_MAX_ATTEMPTS; i++) await processDueOutbox(config, Date.now(), () => {});
    const failed = listFailedOutbox();
    assert.equal(failed.length, 1);
    assert.equal(failed[0].reviewId, record.id);
    assert.equal(failed[0].attempts, EMAIL_MAX_ATTEMPTS);
    assert.match(String(failed[0].lastError), /SMTP down/);
  });

  it("recovers on a later pass once the mail server is back", async () => {
    const config = makeAppConfig();
    smtpDown = true;
    const { routing } = await processReview(fuse, config, { adapter: fakeAdapter([goodLow]), onRouteError: () => {} });
    await routing;
    assert.equal(sent.length, 0);

    smtpDown = false;
    await processDueOutbox(config);
    assert.equal(sent.length, 1);
  });
});

describe("public review form submissions", () => {
  it("are answered but never auto-published to the company's website", async () => {
    const { record } = await processReview(
      { reviewerName: "Jamie", rating: 5, text: "The fast-charge dock is brilliant and the battery lasts all weekend." },
      makeAppConfig(),
      { adapter: fakeAdapter([praise]), source: "public" }
    );
    assert.equal(record.replyStatus, "posted");
    assert.equal(record.showcaseStatus, "pending_approval");
    assert.equal(record.source, "public");
  });
});

describe("concurrent duplicate submissions", () => {
  let llm: Server;
  let app: Server;
  let base: string;
  let llmCalls = 0;

  before(async () => {
    llm = http.createServer((req, res) => {
      llmCalls++;
      req.resume();
      req.on("end", () => {
        // Slow enough that the duplicate arrives mid-generation.
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: praise }, finish_reason: "stop" }] }));
        }, 200);
      });
    });
    await new Promise<void>((resolve) => llm.listen(0, resolve));
    const config = makeAppConfig({
      llm: { provider: "openai", model: "mock", maxAttempts: 1, baseUrl: `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1` },
    });
    app = createServer(config).listen(0);
    await new Promise<void>((resolve) => app.once("listening", resolve));
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => app.close(() => resolve()));
    await new Promise<void>((resolve) => llm.close(() => resolve()));
  });

  it("generate once: the retry that arrives mid-generation gets 409, not a second bill", async () => {
    llmCalls = 0;
    const body = JSON.stringify({
      externalId: "race-1",
      reviewerName: "Jamie",
      rating: 5,
      text: "The fast-charge dock is brilliant and the battery lasts all weekend.",
    });
    const send = () => fetch(`${base}/reviews`, { method: "POST", headers: intakeHeaders(), body });

    const [a, b] = await Promise.all([send(), send()]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    assert.equal(llmCalls, 1);

    // Once finished, a further retry gets the stored answer.
    await waitFor(() => true);
    const c = await send();
    assert.equal(c.status, 200);
    assert.equal(((await c.json()) as { duplicate: boolean }).duplicate, true);
  });
});
