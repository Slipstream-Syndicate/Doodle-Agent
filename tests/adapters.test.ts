import assert from "node:assert/strict";
import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { anthropicAdapter } from "../src/generation/adapters/anthropic";
import { openaiAdapter } from "../src/generation/adapters/openai";
import type { LlmRequest } from "../src/generation/types";

/**
 * The real SDKs against local mocks of each provider's wire protocol: what matters here
 * is exactly what goes over the wire and how unusable responses are handled.
 */

let server: Server;
let baseUrl: string;
let lastBody: Record<string, unknown> = {};
let lastPath = "";
let nextResponse: Record<string, unknown> = {};

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      lastPath = req.url ?? "";
      lastBody = JSON.parse(body || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(nextResponse));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  lastBody = {};
  lastPath = "";
});

function request(overrides: Partial<LlmRequest> = {}): LlmRequest {
  return {
    systemPrompt: "system",
    userMessage: "user",
    model: "claude-sonnet-5",
    apiKey: "test-key",
    baseUrl,
    maxTokens: 2048,
    timeoutMs: 5000,
    maxRetries: 0,
    ...overrides,
  };
}

function anthropicMessage(text: string, stopReason = "end_turn") {
  return {
    id: "msg_mock",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5",
    content: text ? [{ type: "text", text }] : [],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

describe("anthropic adapter", () => {
  it("never sends sampling parameters unless configured — current Claude models reject them", async () => {
    nextResponse = anthropicMessage("Thanks for the review!");
    const text = await anthropicAdapter.generate(request());

    assert.equal(text, "Thanks for the review!");
    assert.equal(lastPath, "/v1/messages");
    assert.equal(lastBody.temperature, undefined);
    assert.equal(lastBody.max_tokens, 2048);
    assert.equal(lastBody.system, "system");
  });

  it("sends temperature and effort only when a deployment opts in", async () => {
    nextResponse = anthropicMessage("ok");
    await anthropicAdapter.generate(request({ temperature: 0.3, effort: "low" }));
    assert.equal(lastBody.temperature, 0.3);
    assert.deepEqual(lastBody.output_config, { effort: "low" });
  });

  it("refuses to return a draft cut off by the token limit", async () => {
    nextResponse = anthropicMessage("We're sorry the fuse", "max_tokens");
    await assert.rejects(anthropicAdapter.generate(request()), /cut off at max_tokens/);
  });

  it("treats a refusal as a failed generation, not as a reply", async () => {
    nextResponse = anthropicMessage("", "refusal");
    await assert.rejects(anthropicAdapter.generate(request()), /declined/);
  });

  it("rejects an empty response", async () => {
    nextResponse = anthropicMessage("");
    await assert.rejects(anthropicAdapter.generate(request()), /no text content/);
  });
});

function openaiCompletion(content: string | null, finishReason = "stop") {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: 0,
    model: "mock",
    choices: [{ index: 0, message: { role: "assistant", content, refusal: null }, finish_reason: finishReason }],
  };
}

describe("openai adapter", () => {
  it("omits temperature by default and returns the reply text", async () => {
    nextResponse = openaiCompletion("  Thanks!  ");
    const text = await openaiAdapter.generate(request({ baseUrl: `${baseUrl}/v1`, model: "mock" }));
    assert.equal(text, "Thanks!");
    assert.equal(lastBody.temperature, undefined);
    assert.equal(lastBody.max_tokens, 2048);
  });

  it("refuses to return a draft cut off by the token limit", async () => {
    nextResponse = openaiCompletion("We're sorry the", "length");
    await assert.rejects(openaiAdapter.generate(request({ baseUrl: `${baseUrl}/v1` })), /cut off/);
  });

  it("treats a content-filter stop as a failed generation", async () => {
    nextResponse = openaiCompletion(null, "content_filter");
    await assert.rejects(openaiAdapter.generate(request({ baseUrl: `${baseUrl}/v1` })), /declined/);
  });
});
