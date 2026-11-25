process.env.DB_PATH = ":memory:";

import assert from "node:assert/strict";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { createSession, verifySession } from "../src/admin/auth";
import type { AppConfig } from "../src/config/loadConfig";
import { getDb, insertReview, listOutboxForReview } from "../src/db";
import { setTransport, type MailTransport } from "../src/routing/feedback-portal/email";
import { createServer } from "../src/server";
import { makeAppConfig, waitFor } from "./helpers";

/**
 * The human side of the workflow: what an operator may do to a reply, what it takes to
 * publish something the guardrails rejected, and that every decision reaches the
 * company's system and the audit trail.
 */

let callbacks: Array<Record<string, unknown>> = [];
let receiver: Server;
let app: Server;
let base: string;
let config: AppConfig;

function auth(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${config.adminToken}`, accept: "application/json", ...extra };
}

function post(path: string, body?: unknown, headers: Record<string, string> = auth()) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
}

const FUSE = "The fuse burnt out after two days and the charger stopped working.";
const GOOD_LOW =
  "We're sorry the fuse burnt out and the charger stopped working, Alex. " +
  "Please reach us at support@acme.example.com so we can look into what happened.";

function seed(overrides: Partial<Parameters<typeof insertReview>[0]> = {}) {
  return insertReview({
    reviewerName: "Alex",
    rating: 2,
    text: FUSE,
    tier: "low",
    escalationFlagged: false,
    escalationReasons: [],
    replyText: "We will refund you in full.",
    replyStatus: "needs_review",
    showcaseStatus: "not_eligible",
    validationIssues: [{ code: "compensation_promise", detail: "offers a refund" }],
    generationAttempts: 3,
    ...overrides,
  });
}

before(async () => {
  setTransport({ async sendMail() { return { messageId: "stub" }; } } as unknown as MailTransport);
  receiver = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      callbacks.push(JSON.parse(body));
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, resolve));
  const callbackUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;

  config = makeAppConfig({ integration: { mode: "sync", callbackUrl } });
  app = createServer(config).listen(0);
  await new Promise<void>((resolve) => app.once("listening", resolve));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => app.close(() => resolve()));
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
});

beforeEach(() => {
  getDb().exec("DELETE FROM reviews");
  callbacks = [];
});

describe("approving a reply that failed the guardrails", () => {
  it("is refused without an explicit override", async () => {
    const record = seed();
    const res = await post(`/admin/reviews/${record.id}/approve`);
    assert.equal(res.status, 422);
    const body = (await res.json()) as { issues: Array<{ code: string }> };
    assert.ok(body.issues.some((issue) => issue.code === "compensation_promise"));
  });

  it("is allowed with an override, recorded, and sent to the company's system", async () => {
    const record = seed();
    const res = await post(`/admin/reviews/${record.id}/approve`, { override: true });
    assert.equal(res.status, 200);

    await waitFor(() => callbacks.length === 1, 3000, "approval callback");
    assert.equal(callbacks[0].event, "reply.posted");
    assert.equal((callbacks[0].reply as { text: string }).text, "We will refund you in full.");

    const detail = (await (await fetch(`${base}/admin/reviews/${record.id}`, { headers: auth() })).json()) as {
      history: Array<{ action: string; overridden: boolean; detail: string }>;
      callbackStatus: string;
    };
    assert.equal(detail.history.length, 1);
    assert.equal(detail.history[0].action, "approve");
    assert.equal(detail.history[0].overridden, true);
    assert.match(detail.history[0].detail, /compensation_promise/);
  });

  it("goes through without an override once an edit has made the draft compliant", async () => {
    const record = seed({ replyText: GOOD_LOW });
    const res = await post(`/admin/reviews/${record.id}/approve`);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { overridden: boolean }).overridden, false);
  });
});

describe("reply state machine", () => {
  it("will not resurrect a rejected reply", async () => {
    const record = seed({ replyStatus: "rejected", showcaseStatus: "excluded" });
    assert.equal((await post(`/admin/reviews/${record.id}/approve`, { override: true })).status, 409);
    assert.equal((await post(`/admin/reviews/${record.id}/reply`, { replyText: GOOD_LOW })).status, 409);
  });

  it("will not approve an already-posted reply a second time", async () => {
    const record = seed({ replyText: GOOD_LOW, replyStatus: "posted", validationIssues: [] });
    assert.equal((await post(`/admin/reviews/${record.id}/approve`)).status, 409);
  });

  it("can retract a posted reply, which tells the company's system", async () => {
    const record = seed({ replyText: GOOD_LOW, replyStatus: "posted", validationIssues: [] });
    assert.equal((await post(`/admin/reviews/${record.id}/reject`)).status, 200);
    await waitFor(() => callbacks.length === 1, 3000, "retraction callback");
    assert.equal(callbacks[0].event, "reply.rejected");
    assert.equal((callbacks[0].reply as { text: unknown }).text, null);
  });

  it("does not send a callback for an edit that stays held", async () => {
    const record = seed();
    const res = await post(`/admin/reviews/${record.id}/reply`, { replyText: "We'll refund you, Alex. support@acme.example.com" });
    assert.equal(res.status, 422);
    assert.equal(listOutboxForReview(record.id).filter((item) => item.kind === "callback").length, 0);
  });
});

describe("showcase approval", () => {
  const answered = () =>
    seed({
      rating: 5,
      tier: "high",
      text: "The fast-charge dock is brilliant.",
      replyText: "Thanks! Glad the fast-charge dock is working well.",
      replyStatus: "posted",
      showcaseStatus: "pending_approval",
      validationIssues: [],
    });

  it("lists a posted reply awaiting website approval with publish buttons", async () => {
    answered();
    const html = await (await fetch(`${base}/admin`, { headers: auth({ accept: "text/html" }) })).text();
    assert.match(html, /Publish to website/);
    assert.match(html, /Keep off website/);
  });

  it("publishes and excludes", async () => {
    const record = answered();
    assert.equal((await post(`/admin/reviews/${record.id}/showcase`, { action: "publish" })).status, 200);
    assert.equal(((await (await fetch(`${base}/showcase`)).json()) as unknown[]).length, 1);

    assert.equal((await post(`/admin/reviews/${record.id}/showcase`, { action: "exclude" })).status, 200);
    assert.equal(((await (await fetch(`${base}/showcase`)).json()) as unknown[]).length, 0);
  });

  it("refuses to publish a review whose reply was never posted", async () => {
    const record = seed({ rating: 5, tier: "high", showcaseStatus: "pending_approval" });
    assert.equal((await post(`/admin/reviews/${record.id}/showcase`, { action: "publish" })).status, 409);
  });
});

describe("dashboard form posts", () => {
  it("redirect back with a fixed notice instead of raw JSON", async () => {
    const record = seed();
    const res = await fetch(`${base}/admin/reviews/${record.id}/approve`, {
      method: "POST",
      headers: auth({ accept: "text/html", "content-type": "application/x-www-form-urlencoded" }),
      body: "",
      redirect: "manual",
    });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("location"), "/admin?notice=override_required");
  });

  it("never renders free text from the notice parameter", async () => {
    const html = await (
      await fetch(`${base}/admin?notice=%3Cscript%3Ealert(1)%3C/script%3E`, { headers: auth({ accept: "text/html" }) })
    ).text();
    assert.ok(!html.includes("alert(1)"));
  });
});

describe("admin browser sessions", () => {
  it("never puts the admin token itself in the cookie", async () => {
    const res = await fetch(`${base}/admin?token=${encodeURIComponent(config.adminToken)}`, {
      redirect: "manual",
      headers: { accept: "text/html" },
    });
    const cookie = String(res.headers.get("set-cookie"));
    assert.ok(!cookie.includes(config.adminToken));
    assert.match(cookie, /review_agent_admin=v1\./);
  });

  it("accepts a valid session, and rejects tampered or expired ones", async () => {
    const session = createSession(config.adminToken);
    const ok = await fetch(`${base}/admin/stats`, {
      headers: { cookie: `review_agent_admin=${session}`, accept: "application/json" },
    });
    assert.equal(ok.status, 200);

    const tampered = session.replace(/\.(\d+)\./, (_m, n: string) => `.${Number(n) + 1000}.`);
    assert.equal(verifySession(tampered, config.adminToken), false);
    assert.equal(verifySession(createSession(config.adminToken, Date.now() - 13 * 3600_000), config.adminToken), false);
    assert.equal(verifySession(session, "a-rotated-admin-token-000000000"), false);
  });

  it("rejects a cookie-authenticated state change from another origin", async () => {
    const record = seed({ replyStatus: "pending_approval", replyText: GOOD_LOW, validationIssues: [] });
    const cookie = `review_agent_admin=${createSession(config.adminToken)}`;
    const res = await post(`/admin/reviews/${record.id}/approve`, undefined, {
      cookie,
      origin: "https://evil.example.com",
      accept: "application/json",
    });
    assert.equal(res.status, 403);

    const sameSite = await post(`/admin/reviews/${record.id}/approve`, undefined, {
      cookie,
      origin: base,
      accept: "application/json",
    });
    assert.equal(sameSite.status, 200);
  });

  it("signs out by clearing the cookie", async () => {
    const res = await post("/admin/logout");
    assert.match(String(res.headers.get("set-cookie")), /review_agent_admin=;/);
  });
});
