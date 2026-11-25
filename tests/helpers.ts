import type { AppConfig } from "../src/config/loadConfig";
import { clientConfigSchema, type ClientConfig } from "../src/config/schema";
import type { LlmAdapter } from "../src/generation/types";

/** The intake API key every test config accepts. */
export const TEST_INTAKE_KEY = "test-intake-key-0123456789abcdef";

export function makeClientConfig(overrides: Record<string, unknown> = {}): ClientConfig {
  return clientConfigSchema.parse({
    productName: "Acme Widgets",
    tone: "professional and warm",
    publicContactChannel: "support@acme.example.com",
    feedbackPortal: { email: "internal-feedback@acme.example.com" },
    competitors: ["WidgetCo"],
    llm: { provider: "anthropic", model: "test-model", maxAttempts: 3 },
    ...overrides,
  });
}

export function makeAppConfig(clientOverrides: Record<string, unknown> = {}): AppConfig {
  return {
    client: makeClientConfig(clientOverrides),
    port: 0,
    llmApiKey: "test-key",
    adminToken: "test-admin-token-0123456789abcdef",
    intakeApiKeys: [TEST_INTAKE_KEY],
    callbackSecret: null,
    trustProxyHops: 0,
    rateLimits: {
      publicPer15Min: Number(process.env.INGEST_RATE_LIMIT ?? 1000),
      trustedPer15Min: Number(process.env.INGEST_TRUSTED_RATE_LIMIT ?? 10_000),
    },
    // Retries are due immediately so tests can drive them with processDue*() calls.
    worker: { pollIntervalMs: 60_000, retryBaseMs: 0 },
    smtp: {
      host: "localhost",
      port: 1025,
      user: "user",
      pass: "pass",
      from: "Review Agent <no-reply@acme.example.com>",
    },
  };
}

/** Headers for an authenticated server-to-server intake request. */
export function intakeHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "content-type": "application/json", authorization: `Bearer ${TEST_INTAKE_KEY}`, ...extra };
}

/** Deterministic stand-in for a real provider: returns queued replies in order. */
export function fakeAdapter(replies: string[]): LlmAdapter & { calls: string[] } {
  const calls: string[] = [];
  let index = 0;
  return {
    calls,
    async generate({ userMessage }) {
      calls.push(userMessage);
      const reply = replies[Math.min(index, replies.length - 1)];
      index += 1;
      return reply;
    },
  };
}

/** Poll until `condition` holds, for out-of-band work like background deliveries. */
export async function waitFor(condition: () => boolean, timeoutMs = 3000, message = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * A complete reply. Nothing is appended: the shipped default is that the agent avatar
 * and display name identify the responder, so replies carry no trailing sign-off.
 */
export function fullReply(body: string): string {
  return body;
}

/** For the tests that specifically exercise an explicitly configured sign-off. */
export function withSignature(body: string, signature: string): string {
  return `${body}\n\n${signature}`;
}
