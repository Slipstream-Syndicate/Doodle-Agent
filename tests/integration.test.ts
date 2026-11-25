process.env.DB_PATH = ":memory:";
process.env.INGEST_RATE_LIMIT = "1000";

import assert from "node:assert/strict";
import crypto from "node:crypto";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Transporter } from "nodemailer";
import { getDb, getReviewByExternalId } from "../src/db";
import { buildCallbackPayload, signPayload } from "../src/routing/callback";
import { setTransport } from "../src/routing/feedback-portal/email";
import { processDueOutbox } from "../src/routing/outbox";
import { createServer } from "../src/server";
import { intakeHeaders, makeAppConfig, waitFor } from "./helpers";

/**
 * The company owns review collection; this agent only replies. These tests cover the
 * seam that makes that work: reviews arrive by API carrying the company's own id, and
 * the finished reply is pushed back to their system.
 */

let llm: Server;
let llmUrl: string;

/** Captures what the company's system would receive. */
let received: Array<{ body: string; signature: string | undefined }> = [];
let callbackServer: Server;
let callbackUrl: string;
let callbackShouldFail = false;

const SCRIPTED_REPLY =
  "Thanks Jamie! Glad the fast-charge dock is pulling its weight and the battery is lasting.";

function startMockLlm(): Promise<Server> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ index: 0, message: { role: "assistant", content: SCRIPTED_REPLY }, finish_reason: "stop" }],
        })
      );
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}

function startCallbackReceiver(): Promise<Server> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ body, signature: req.headers["x-review-agent-signature"] as string | undefined });
      res.writeHead(callbackShouldFail ? 500 : 200).end();
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}

async function serverFor(clientOverrides: Record<string, unknown>) {
  const config = makeAppConfig({
    llm: { provider: "openai", model: "mock", maxAttempts: 1, baseUrl: llmUrl },
    ...clientOverrides,
  });
  const app = createServer(config).listen(0);
  await new Promise<void>((resolve) => app.once("listening", resolve));
  return { app, config, base: `http://127.0.0.1:${(app.address() as AddressInfo).port}` };
}

function close(server: Server) {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

before(async () => {
  setTransport({ async sendMail() { return { messageId: "stub" }; } } as unknown as Transporter);
  llm = await startMockLlm();
  llmUrl = `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1`;
  callbackServer = await startCallbackReceiver();
  callbackUrl = `http://127.0.0.1:${(callbackServer.address() as AddressInfo).port}/hook`;
});

after(async () => {
  await close(llm);
  await close(callbackServer);
});

beforeEach(() => {
  getDb().exec("DELETE FROM reviews");
  received = [];
  callbackShouldFail = false;
});

const review = {
  externalId: "shopify-review-9931",
  reviewerName: "Jamie",
  rating: 5 as const,
  text: "The fast-charge dock is brilliant and the battery lasts all weekend.",
};

describe("externalId — correlating the reply to the company's own record", () => {
  it("stores and echoes back the company's review id", async () => {
    const { app, base } = await serverFor({});
    try {
      const res = await fetch(`${base}/reviews`, {
        method: "POST",
        headers: intakeHeaders(),
        body: JSON.stringify(review),
      });
      const json = (await res.json()) as Record<string, unknown>;

      assert.equal(res.status, 201);
      assert.equal(json.externalId, "shopify-review-9931");
      assert.equal(getReviewByExternalId("shopify-review-9931")?.rating, 5);
    } finally {
      await close(app);
    }
  });

  it("is idempotent — a webhook retry does not create a second review or a second reply", async () => {
    const { app, base } = await serverFor({});
    try {
      const send = () =>
        fetch(`${base}/reviews`, {
          method: "POST",
          headers: intakeHeaders(),
          body: JSON.stringify(review),
        });

      const first = await send();
      const second = await send();
      const secondJson = (await second.json()) as Record<string, unknown>;

      assert.equal(first.status, 201);
      assert.equal(second.status, 200);
      assert.equal(secondJson.duplicate, true);

      const rows = getDb().prepare("SELECT COUNT(*) AS c FROM reviews").get() as { c: number };
      assert.equal(rows.c, 1, "retry must not insert a duplicate review");
    } finally {
      await close(app);
    }
  });

  it("still accepts reviews with no externalId", async () => {
    const { app, base } = await serverFor({});
    try {
      const res = await fetch(`${base}/reviews`, {
        method: "POST",
        headers: intakeHeaders(),
        body: JSON.stringify({ rating: 5, text: review.text }),
      });
      assert.equal(res.status, 201);
      assert.equal(((await res.json()) as Record<string, unknown>).externalId, null);
    } finally {
      await close(app);
    }
  });
});

describe("async intake", () => {
  it("acknowledges with 202 instead of holding the request open", async () => {
    const { app, base } = await serverFor({ integration: { mode: "async", callbackUrl } });
    try {
      const res = await fetch(`${base}/reviews`, {
        method: "POST",
        headers: intakeHeaders(),
        body: JSON.stringify(review),
      });
      const json = (await res.json()) as Record<string, unknown>;

      assert.equal(res.status, 202);
      assert.equal(json.status, "accepted");
      // No reply yet: generation happens after the response is sent.
      assert.equal(json.reply, undefined);
    } finally {
      await close(app);
    }
  });

  it("delivers the reply to the callback once generation finishes", async () => {
    const { app, base } = await serverFor({ integration: { mode: "async", callbackUrl } });
    try {
      await fetch(`${base}/reviews`, {
        method: "POST",
        headers: intakeHeaders(),
        body: JSON.stringify(review),
      });

      await waitFor(() => received.length === 1, 3000, "callback delivery");
      const payload = JSON.parse(received[0].body);
      assert.equal(payload.event, "reply.posted");
      assert.equal(payload.review.externalId, "shopify-review-9931");
      assert.match(payload.reply.text, /fast-charge dock/);
      assert.equal(payload.reply.agent.displayName, "Acme Widgets — Response Agent");
    } finally {
      await close(app);
    }
  });
});

describe("callback delivery", () => {
  it("posts the reply back in sync mode too", async () => {
    const { app, base } = await serverFor({ integration: { mode: "sync", callbackUrl } });
    try {
      await fetch(`${base}/reviews`, {
        method: "POST",
        headers: intakeHeaders(),
        body: JSON.stringify(review),
      });
      await waitFor(() => received.length === 1, 3000, "callback delivery");
      await waitFor(
        () => getReviewByExternalId("shopify-review-9931")?.callbackStatus === "delivered",
        3000,
        "delivered status"
      );
    } finally {
      await close(app);
    }
  });

  it("retries a failed delivery in the background and records the final failure", async () => {
    callbackShouldFail = true;
    const { app, base, config } = await serverFor({
      integration: { mode: "sync", callbackUrl, callbackRetries: 1 },
    });
    try {
      const res = await fetch(`${base}/reviews`, {
        method: "POST",
        headers: intakeHeaders(),
        body: JSON.stringify(review),
      });
      // The review itself still succeeds -- a broken callback must not lose the reply,
      // and the response does not wait for the callback at all.
      assert.equal(res.status, 201);
      await waitFor(() => received.length === 1, 3000, "first callback attempt");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(getReviewByExternalId("shopify-review-9931")?.callbackStatus, "pending", "retry scheduled");

      // The background worker's next pass makes the retry; with callbackRetries: 1 it is the last.
      await processDueOutbox(config, Date.now(), () => {});
      assert.equal(received.length, 2, "should retry once");
      assert.equal(getReviewByExternalId("shopify-review-9931")?.callbackStatus, "failed");
    } finally {
      await close(app);
    }
  });

  it("does not call out at all when no callback is configured", async () => {
    const { app, base } = await serverFor({});
    try {
      await fetch(`${base}/reviews`, {
        method: "POST",
        headers: intakeHeaders(),
        body: JSON.stringify(review),
      });
      assert.equal(received.length, 0);
      assert.equal(getReviewByExternalId("shopify-review-9931")?.callbackStatus, "not_configured");
    } finally {
      await close(app);
    }
  });

  it("withholds a held reply from the callback payload", () => {
    const config = makeAppConfig();
    const payload = buildCallbackPayload(
      {
        id: 1,
        externalId: "x-1",
        reviewerName: "Alex",
        rating: 1,
        text: "The fuse burnt out.",
        tier: "low",
        escalationFlagged: false,
        escalationReasons: [],
        replyText: "We will refund you in full.",
        replyStatus: "needs_review",
        showcaseStatus: "not_eligible",
        validationIssues: [{ code: "compensation_promise", detail: "offers a refund" }],
        generationAttempts: 3,
        callbackStatus: "pending",
        source: "api",
        createdAt: "2026-01-01 00:00:00",
        updatedAt: "2026-01-01 00:00:00",
      },
      config
    );

    assert.equal(payload.event, "reply.held");
    assert.equal(payload.reply.text, null, "a non-compliant draft must not be shipped out");
    assert.equal(payload.reply.agent, null);
  });
});

describe("callback signature", () => {
  it("signs the payload so the receiver can verify it", async () => {
    const config = makeAppConfig({
      integration: { mode: "sync", callbackUrl },
      llm: { provider: "openai", model: "mock", maxAttempts: 1, baseUrl: llmUrl },
    });
    config.callbackSecret = "shared-secret-value";

    const app = createServer(config).listen(0);
    await new Promise<void>((resolve) => app.once("listening", resolve));
    const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

    try {
      await fetch(`${base}/reviews`, {
        method: "POST",
        headers: intakeHeaders(),
        body: JSON.stringify(review),
      });

      await waitFor(() => received.length === 1, 3000, "callback delivery");
      const { body, signature } = received[0];
      assert.ok(signature, "signature header should be present");

      const expected =
        "sha256=" + crypto.createHmac("sha256", "shared-secret-value").update(body, "utf8").digest("hex");
      assert.equal(signature, expected);
    } finally {
      await close(app);
    }
  });

  it("produces a stable, verifiable HMAC", () => {
    const sig = signPayload('{"a":1}', "secret");
    assert.match(sig, /^sha256=[0-9a-f]{64}$/);
    assert.equal(sig, signPayload('{"a":1}', "secret"));
    assert.notEqual(sig, signPayload('{"a":2}', "secret"));
  });
});
