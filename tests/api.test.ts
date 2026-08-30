process.env.DB_PATH = ":memory:";
process.env.INGEST_RATE_LIMIT = "1000";

import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Transporter } from "nodemailer";
import type { AppConfig } from "../src/config/loadConfig";
import { getDb, insertReview } from "../src/db";
import { setTransport } from "../src/routing/feedback-portal/email";
import { createServer } from "../src/server";
import { makeAppConfig } from "./helpers";

const config: AppConfig = makeAppConfig({ allowedOrigins: ["https://acme.example.com"] });

let server: Server;
let baseUrl: string;

function auth(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${config.adminToken}`, ...extra };
}

/** Seed a record directly so API tests do not depend on the LLM path. */
function seed(overrides: Partial<Parameters<typeof insertReview>[0]> = {}) {
  return insertReview({
    rating: 5,
    text: "The fast-charge dock is brilliant.",
    tier: "high",
    escalationFlagged: false,
    escalationReasons: [],
    replyText: "Thanks! — The Acme Widgets Team",
    replyStatus: "posted",
    showcaseStatus: "published",
    validationIssues: [],
    generationAttempts: 1,
    ...overrides,
  });
}

before(async () => {
  setTransport({ async sendMail() { return { messageId: "stub" }; } } as unknown as Transporter);
  server = createServer(config).listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  getDb().exec("DELETE FROM reviews");
});

describe("POST /reviews — input validation", () => {
  const bad: Array<{ name: string; body: unknown }> = [
    { name: "a rating above the scale", body: { rating: 6, text: "hi" } },
    { name: "a zero rating", body: { rating: 0, text: "hi" } },
    { name: "a non-integer rating", body: { rating: 4.5, text: "hi" } },
    { name: "a missing rating", body: { text: "hi" } },
    { name: "empty text", body: { rating: 5, text: "   " } },
    { name: "text past the length cap", body: { rating: 5, text: "a".repeat(5001) } },
    { name: "an unknown extra field", body: { rating: 5, text: "hi", replyStatus: "posted" } },
  ];

  for (const { name, body } of bad) {
    it(`rejects ${name}`, async () => {
      const res = await fetch(`${baseUrl}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400);
    });
  }

  it("rejects a payload that tries to set its own status — mass assignment guard", async () => {
    const res = await fetch(`${baseUrl}/reviews`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rating: 1, text: "bad", replyStatus: "posted", id: 99 }),
    });
    assert.equal(res.status, 400);
  });
});

describe("GET /showcase", () => {
  it("returns only published entries", async () => {
    seed();
    seed({ showcaseStatus: "pending_approval" });
    seed({ rating: 2, tier: "low", showcaseStatus: "not_eligible" });

    const entries = (await (await fetch(`${baseUrl}/showcase`)).json()) as unknown[];
    assert.equal(entries.length, 1);
  });

  it("never exposes internal fields to the public feed", async () => {
    seed({ escalationFlagged: true, escalationReasons: ["Billing dispute"] });

    const [entry] = (await (await fetch(`${baseUrl}/showcase`)).json()) as Array<Record<string, unknown>>;
    for (const leaked of [
      "escalationFlagged",
      "escalationReasons",
      "validationIssues",
      "replyStatus",
      "showcaseStatus",
    ]) {
      assert.equal(entry[leaked], undefined, `public feed leaked ${leaked}`);
    }
  });

  it("caps an oversized limit instead of trusting it", async () => {
    for (let i = 0; i < 5; i++) seed();
    const res = await fetch(`${baseUrl}/showcase?limit=99999`);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as unknown[]).length, 5);
  });
});

describe("CORS", () => {
  it("allows a configured origin", async () => {
    const res = await fetch(`${baseUrl}/showcase`, { headers: { origin: "https://acme.example.com" } });
    assert.equal(res.headers.get("access-control-allow-origin"), "https://acme.example.com");
  });

  it("does not grant access to an unlisted origin", async () => {
    const res = await fetch(`${baseUrl}/showcase`, { headers: { origin: "https://evil.example.com" } });
    assert.equal(res.headers.get("access-control-allow-origin"), null);
  });
});

describe("Admin authentication", () => {
  const protectedPaths = ["/admin", "/admin/stats", "/admin/reviews"];

  for (const path of protectedPaths) {
    it(`rejects an unauthenticated request to ${path}`, async () => {
      const res = await fetch(`${baseUrl}${path}`, { headers: { accept: "application/json" } });
      assert.equal(res.status, 401);
    });
  }

  it("rejects a wrong token", async () => {
    const res = await fetch(`${baseUrl}/admin/stats`, {
      headers: { authorization: "Bearer not-the-token", accept: "application/json" },
    });
    assert.equal(res.status, 401);
  });

  it("rejects a token that is a prefix of the real one", async () => {
    const res = await fetch(`${baseUrl}/admin/stats`, {
      headers: { authorization: `Bearer ${config.adminToken.slice(0, -1)}`, accept: "application/json" },
    });
    assert.equal(res.status, 401);
  });

  it("accepts the correct bearer token", async () => {
    const res = await fetch(`${baseUrl}/admin/stats`, { headers: auth({ accept: "application/json" }) });
    assert.equal(res.status, 200);
  });

  it("exchanges a query token for a cookie and redirects it out of the URL", async () => {
    const res = await fetch(`${baseUrl}/admin?token=${encodeURIComponent(config.adminToken)}`, {
      redirect: "manual",
      headers: { accept: "text/html" },
    });
    assert.equal(res.status, 302);
    assert.ok(!String(res.headers.get("location")).includes("token="));

    const cookie = String(res.headers.get("set-cookie"));
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
  });
});

describe("Admin API", () => {
  it("reports stats", async () => {
    seed();
    seed({ rating: 1, tier: "low", replyStatus: "needs_review", showcaseStatus: "not_eligible" });

    const stats = (await (
      await fetch(`${baseUrl}/admin/stats`, { headers: auth({ accept: "application/json" }) })
    ).json()) as Record<string, number>;

    assert.equal(stats.total, 2);
    assert.equal(stats.needsReview, 1);
    assert.equal(stats.published, 1);
  });

  it("filters to items awaiting a human", async () => {
    seed();
    seed({ replyStatus: "pending_approval", showcaseStatus: "pending_approval" });

    const pending = (await (
      await fetch(`${baseUrl}/admin/reviews?status=pending`, { headers: auth({ accept: "application/json" }) })
    ).json()) as unknown[];
    assert.equal(pending.length, 1);
  });

  it("approving a held reply posts it and publishes the review", async () => {
    const record = seed({ replyStatus: "needs_review", showcaseStatus: "pending_approval" });

    const res = await fetch(`${baseUrl}/admin/reviews/${record.id}/approve`, {
      method: "POST",
      headers: auth({ accept: "application/json" }),
    });
    assert.equal(res.status, 200);

    const showcase = (await (await fetch(`${baseUrl}/showcase`)).json()) as unknown[];
    assert.equal(showcase.length, 1);
  });

  it("rejecting keeps the reply off the public feed for good", async () => {
    const record = seed({ replyStatus: "pending_approval", showcaseStatus: "pending_approval" });

    await fetch(`${baseUrl}/admin/reviews/${record.id}/reject`, {
      method: "POST",
      headers: auth({ accept: "application/json" }),
    });

    const showcase = (await (await fetch(`${baseUrl}/showcase`)).json()) as unknown[];
    assert.equal(showcase.length, 0);
  });

  it("404s on an unknown review rather than erroring", async () => {
    const res = await fetch(`${baseUrl}/admin/reviews/999999`, {
      headers: auth({ accept: "application/json" }),
    });
    assert.equal(res.status, 404);
  });

  it("handles a non-numeric id safely", async () => {
    const res = await fetch(`${baseUrl}/admin/reviews/not-an-id`, {
      headers: auth({ accept: "application/json" }),
    });
    assert.equal(res.status, 404);
  });
});

describe("Admin dashboard — output escaping", () => {
  it("escapes attacker-controlled review text instead of rendering it as HTML", async () => {
    seed({
      reviewerName: '<img src=x onerror="alert(1)">',
      text: '<script>alert("xss")</script>',
      replyStatus: "needs_review",
      showcaseStatus: "pending_approval",
    });

    const html = await (
      await fetch(`${baseUrl}/admin`, { headers: auth({ accept: "text/html" }) })
    ).text();

    // What matters is that no live tag delimiters survive: an escaped `onerror=` is inert
    // text, but a raw `<img`/`<script` would execute.
    assert.ok(!html.includes("<script>alert"), "raw script tag reached the dashboard");
    assert.ok(!html.includes("<img src=x"), "raw img tag reached the dashboard");
    assert.ok(html.includes("&lt;script&gt;"), "expected the payload to be escaped and shown");
    assert.ok(html.includes("&lt;img src=x"), "expected the name payload to be escaped and shown");
  });
});

describe("Security headers and error handling", () => {
  it("sets protective headers and hides the framework banner", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.headers.get("x-powered-by"), null);
    assert.ok(res.headers.get("content-security-policy"));
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  });

  it("returns JSON 404 for an unknown route", async () => {
    const res = await fetch(`${baseUrl}/nope`);
    assert.equal(res.status, 404);
  });

  it("rejects an oversized body rather than buffering it", async () => {
    const res = await fetch(`${baseUrl}/reviews`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rating: 5, text: "a".repeat(200_000) }),
    });
    assert.ok(res.status === 413 || res.status === 400, `got ${res.status}`);
  });
});

describe("Admin — edit a held reply before posting", () => {
  const held = () =>
    seed({
      reviewerName: "Alex",
      rating: 2,
      text: "The fuse burnt out after two days and the charger stopped working.",
      tier: "low",
      replyText: "We will refund you in full.",
      replyStatus: "needs_review",
      showcaseStatus: "not_eligible",
      validationIssues: [{ code: "compensation_promise", detail: "offers a refund" }],
    });

  const goodEdit =
    "We're sorry the fuse burnt out and the charger stopped working, Alex. " +
    "Please reach us at support@acme.example.com so we can look into what happened.";

  it("posts a compliant edit and clears the recorded issues", async () => {
    const record = held();

    const res = await fetch(`${baseUrl}/admin/reviews/${record.id}/reply`, {
      method: "POST",
      headers: auth({ "content-type": "application/json", accept: "application/json" }),
      body: JSON.stringify({ replyText: goodEdit }),
    });
    assert.equal(res.status, 200);

    const detail = (await (
      await fetch(`${baseUrl}/admin/reviews/${record.id}`, { headers: auth({ accept: "application/json" }) })
    ).json()) as Record<string, unknown>;

    assert.equal(detail.replyStatus, "posted");
    assert.equal(detail.replyText, goodEdit);
    assert.deepEqual(detail.validationIssues, []);
  });

  it("re-validates the human's edit and refuses to post a non-compliant one", async () => {
    const record = held();

    const res = await fetch(`${baseUrl}/admin/reviews/${record.id}/reply`, {
      method: "POST",
      headers: auth({ "content-type": "application/json", accept: "application/json" }),
      // An operator hand-typing the very thing the guardrails exist to stop.
      body: JSON.stringify({
        replyText:
          "Sorry the fuse burnt out, Alex. We will send you a full refund. support@acme.example.com",
      }),
    });
    assert.equal(res.status, 422);

    const payload = (await res.json()) as { issues: Array<{ code: string }> };
    assert.ok(payload.issues.some((issue) => issue.code === "compensation_promise"));

    const detail = (await (
      await fetch(`${baseUrl}/admin/reviews/${record.id}`, { headers: auth({ accept: "application/json" }) })
    ).json()) as Record<string, unknown>;

    // Saved so the operator does not lose their wording, but still not published.
    assert.equal(detail.replyStatus, "needs_review");
    assert.match(String(detail.replyText), /full refund/);
  });

  it("allows a deliberate override to post a failing edit", async () => {
    const record = held();

    const res = await fetch(`${baseUrl}/admin/reviews/${record.id}/reply`, {
      method: "POST",
      headers: auth({ "content-type": "application/json", accept: "application/json" }),
      body: JSON.stringify({
        replyText: "Sorry the fuse burnt out, Alex. A refund is coming. support@acme.example.com",
        override: true,
      }),
    });
    assert.equal(res.status, 200);

    const payload = (await res.json()) as { overridden: boolean };
    assert.equal(payload.overridden, true);
  });

  it("rejects an empty edit", async () => {
    const record = held();
    const res = await fetch(`${baseUrl}/admin/reviews/${record.id}/reply`, {
      method: "POST",
      headers: auth({ "content-type": "application/json", accept: "application/json" }),
      body: JSON.stringify({ replyText: "   " }),
    });
    assert.equal(res.status, 400);
  });

  it("requires authentication", async () => {
    const record = held();
    const res = await fetch(`${baseUrl}/admin/reviews/${record.id}/reply`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ replyText: goodEdit }),
    });
    assert.equal(res.status, 401);
  });

  it("offers an edit box on held replies in the dashboard", async () => {
    held();
    const html = await (
      await fetch(`${baseUrl}/admin`, { headers: auth({ accept: "text/html" }) })
    ).text();

    assert.match(html, /Edit this reply before posting/);
    assert.match(html, /name="replyText"/);
  });
});
