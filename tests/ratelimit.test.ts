process.env.DB_PATH = ":memory:";

import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import type { AppConfig } from "../src/config/loadConfig";
import { createServer } from "../src/server";
import { intakeHeaders, makeAppConfig } from "./helpers";

/**
 * Every accepted submission costs an LLM call, so an unthrottled public endpoint is a
 * direct route to an unbounded bill. Invalid payloads are used here so no generation is
 * attempted -- the limiter runs before validation either way.
 */

async function start(config: AppConfig): Promise<{ server: Server; base: string }> {
  const server = createServer(config).listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function close(server: Server) {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

const invalid = JSON.stringify({ rating: 9, text: "" });

describe("ingestion rate limiting", () => {
  let server: Server;
  let base: string;

  before(async () => {
    const config = makeAppConfig({ intake: { allowPublicSubmissions: true } });
    config.rateLimits = { publicPer15Min: 2, trustedPer15Min: 3 };
    ({ server, base } = await start(config));
  });

  after(() => close(server));

  const anonymous = (headers: Record<string, string> = {}) =>
    fetch(`${base}/reviews`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: invalid });
  const trusted = () => fetch(`${base}/reviews`, { method: "POST", headers: intakeHeaders(), body: invalid });

  it("blocks anonymous submissions past the configured limit", async () => {
    const first = await anonymous();
    const second = await anonymous();
    const third = await anonymous();

    assert.deepEqual([first.status, second.status], [400, 400], "first two should reach validation");
    assert.equal(third.status, 429);
  });

  it("does not let a forged X-Forwarded-For escape the limit when no proxy is trusted", async () => {
    // With TRUST_PROXY_HOPS=0 the header is ignored: every spoofed "client" is the same socket.
    const spoofed = await anonymous({ "x-forwarded-for": "203.0.113.77" });
    assert.equal(spoofed.status, 429);
  });

  it("gives the company's authenticated integration its own quota", async () => {
    // Same IP as the throttled anonymous traffic above, but keyed by API key instead.
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await trusted()).status);
    assert.deepEqual(statuses, [400, 400, 400, 429]);
  });

  it("advertises the limit with standard headers", async () => {
    const res = await anonymous();
    assert.ok(res.headers.get("ratelimit-policy") ?? res.headers.get("ratelimit"));
  });
});

describe("intake authentication", () => {
  it("requires an API key when the public review form is disabled", async () => {
    const { server, base } = await start(makeAppConfig());
    try {
      const res = await fetch(`${base}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rating: 5, text: "Great dock." }),
      });
      assert.equal(res.status, 401);
    } finally {
      await close(server);
    }
  });

  it("rejects a wrong API key instead of falling back to anonymous access", async () => {
    const { server, base } = await start(makeAppConfig({ intake: { allowPublicSubmissions: true } }));
    try {
      const res = await fetch(`${base}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer not-a-real-key-0000000000" },
        body: JSON.stringify({ rating: 5, text: "Great dock." }),
      });
      assert.equal(res.status, 401);
    } finally {
      await close(server);
    }
  });

  it("does not let an anonymous caller claim the company's externalId", async () => {
    const { server, base } = await start(makeAppConfig({ intake: { allowPublicSubmissions: true } }));
    try {
      const res = await fetch(`${base}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ externalId: "shopify-review-1", rating: 5, text: "Great dock." }),
      });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { details: Array<{ field: string }> };
      assert.equal(body.details[0].field, "externalId");
    } finally {
      await close(server);
    }
  });

  it("hides the demo page unless the public review form is enabled", async () => {
    const closed = await start(makeAppConfig());
    const open = await start(makeAppConfig({ intake: { allowPublicSubmissions: true } }));
    try {
      assert.equal((await fetch(`${closed.base}/widget/demo.html`)).status, 404);
      assert.equal((await fetch(`${open.base}/widget/demo.html`)).status, 200);
      assert.equal((await fetch(`${closed.base}/widget/review-form.js`)).status, 200);
    } finally {
      await close(closed.server);
      await close(open.server);
    }
  });
});
