import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig, readClientConfig } from "../src/config/loadConfig";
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

describe("loadConfig — refuses unsafe or broken settings", () => {
  const ENV_KEYS = [
    "CLIENT_CONFIG_PATH", "ADMIN_TOKEN", "LLM_API_KEY", "INTAKE_API_KEYS", "TRUST_PROXY_HOPS",
    "SMTP_HOST", "SMTP_USER", "SMTP_PASS", "INGEST_RATE_LIMIT",
  ];

  function withEnv(env: Record<string, string>, clientOverrides: Record<string, unknown> = {}) {
    const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, {
      CLIENT_CONFIG_PATH: writeTempConfig(JSON.stringify({ ...minimal, ...clientOverrides })),
      ADMIN_TOKEN: "a".repeat(32),
      LLM_API_KEY: "sk-test",
      ...env,
    });
    try {
      return loadConfig();
    } finally {
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  }

  const KEY = "k".repeat(32);

  it("loads with an intake key, no SMTP, and safe defaults", () => {
    const config = withEnv({ INTAKE_API_KEYS: `${KEY}, ${"j".repeat(32)}` });
    assert.deepEqual(config.intakeApiKeys, [KEY, "j".repeat(32)]);
    assert.equal(config.trustProxyHops, 0, "no proxy is trusted unless declared");
    assert.equal(config.smtp.host, null);
  });

  it("refuses to start with no way to submit reviews", () => {
    assert.throws(() => withEnv({}), /No way to submit reviews/);
    assert.doesNotThrow(() => withEnv({}, { intake: { allowPublicSubmissions: true } }));
  });

  it("refuses a short intake key", () => {
    assert.throws(() => withEnv({ INTAKE_API_KEYS: "short" }), /at least 24 characters/);
  });

  it("refuses non-numeric tuning values instead of silently using NaN", () => {
    assert.throws(() => withEnv({ INTAKE_API_KEYS: KEY, TRUST_PROXY_HOPS: "yes" }), /TRUST_PROXY_HOPS/);
    assert.throws(() => withEnv({ INTAKE_API_KEYS: KEY, INGEST_RATE_LIMIT: "lots" }), /INGEST_RATE_LIMIT/);
  });

  it("refuses half-configured SMTP credentials", () => {
    assert.throws(() => withEnv({ INTAKE_API_KEYS: KEY, SMTP_HOST: "smtp", SMTP_USER: "u" }), /SMTP_USER and SMTP_PASS/);
  });

  it("rejects a non-http callback URL", () => {
    const result = clientConfigSchema.safeParse({ ...minimal, integration: { callbackUrl: "file:///etc/passwd" } });
    assert.equal(result.success, false);
  });
});
