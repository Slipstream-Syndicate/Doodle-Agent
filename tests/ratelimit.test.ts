process.env.DB_PATH = ":memory:";
// Deliberately tiny so the limiter trips within the test.
process.env.INGEST_RATE_LIMIT = "2";

import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { createServer } from "../src/server";
import { makeAppConfig } from "./helpers";

let server: Server;
let baseUrl: string;

before(async () => {
  server = createServer(makeAppConfig()).listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("ingestion rate limiting", () => {
  /**
   * Every accepted submission costs an LLM call, so an unthrottled public endpoint is a
   * direct route to an unbounded bill. Invalid payloads are used here so no generation is
   * attempted -- the limiter runs before validation either way.
   */
  it("blocks submissions past the configured limit", async () => {
    const post = () =>
      fetch(`${baseUrl}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rating: 99, text: "" }),
      });

    const statuses = [await post(), await post(), await post(), await post()].map((res) => res.status);

    assert.deepEqual(statuses.slice(0, 2), [400, 400], "first two should reach validation");
    assert.equal(statuses[2], 429, "third should be rate limited");
    assert.equal(statuses[3], 429);
  });

  it("advertises the limit with standard headers", async () => {
    const res = await fetch(`${baseUrl}/reviews`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rating: 5, text: "hello" }),
    });
    assert.ok(res.headers.get("ratelimit") ?? res.headers.get("ratelimit-limit"));
  });
});
