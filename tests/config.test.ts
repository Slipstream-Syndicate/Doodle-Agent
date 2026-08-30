import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { readClientConfig } from "../src/config/loadConfig";
import { clientConfigSchema } from "../src/config/schema";
import { tokensMatch } from "../src/admin/auth";

function writeTempConfig(contents: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-agent-"));
  const file = path.join(dir, "client.config.json");
  fs.writeFileSync(file, contents);
  return file;
}

const minimal = {
  productName: "Acme",
  tone: "warm",
  publicContactChannel: "support@acme.example.com",
  feedbackPortal: { email: "internal@acme.example.com" },
  llm: { provider: "anthropic", model: "test-model" },
};

describe("client config schema", () => {
  it("applies safe defaults for everything optional", () => {
    const parsed = clientConfigSchema.parse(minimal);

    assert.equal(parsed.automation.requireApproval.high, false);
    assert.equal(parsed.automation.requireApproval.low, false);
    assert.equal(parsed.showcase.requireApproval, false);
    assert.equal(parsed.showcase.autoPublishMinRating, 4);
    assert.equal(parsed.llm.maxAttempts, 3);
    assert.deepEqual(parsed.competitors, []);
    // No origins by default: a deployment must opt in before a browser can call it.
    assert.deepEqual(parsed.allowedOrigins, []);
  });

  it("rejects an unknown LLM provider", () => {
    assert.throws(() => clientConfigSchema.parse({ ...minimal, llm: { provider: "hal9000", model: "m" } }));
  });

  it("rejects a malformed feedback-portal address", () => {
    assert.throws(() => clientConfigSchema.parse({ ...minimal, feedbackPortal: { email: "not-an-email" } }));
  });

  it("rejects a missing product name", () => {
    const { productName, ...rest } = minimal;
    void productName;
    assert.throws(() => clientConfigSchema.parse(rest));
  });
});

describe("readClientConfig", () => {
  it("explains itself when the file is missing", () => {
    assert.throws(
      () => readClientConfig(path.join(os.tmpdir(), "definitely-missing-config.json")),
      /Copy client.config.example.json/
    );
  });

  it("explains itself when the JSON is malformed", () => {
    assert.throws(() => readClientConfig(writeTempConfig("{ not json")), /not valid JSON/);
  });

  it("names the offending field when validation fails", () => {
    const file = writeTempConfig(JSON.stringify({ ...minimal, feedbackPortal: { email: "nope" } }));
    assert.throws(() => readClientConfig(file), /feedbackPortal\.email/);
  });

  it("loads the shipped example config", () => {
    // Resolved from the project root: tests run from a separate build directory.
    const example = path.resolve(process.cwd(), "client.config.example.json");
    const parsed = readClientConfig(example);
    assert.equal(parsed.productName, "Acme Widgets");
    // The example must not tell a deployment to publish its internal inbox.
    assert.notEqual(parsed.publicContactChannel, parsed.feedbackPortal.email);
  });
});

describe("tokensMatch", () => {
  it("accepts an exact match", () => {
    assert.equal(tokensMatch("s3cret-token-value", "s3cret-token-value"), true);
  });

  it("rejects near-misses, prefixes, and length differences", () => {
    assert.equal(tokensMatch("s3cret-token-valuf", "s3cret-token-value"), false);
    assert.equal(tokensMatch("s3cret", "s3cret-token-value"), false);
    assert.equal(tokensMatch("", "s3cret-token-value"), false);
  });
});
