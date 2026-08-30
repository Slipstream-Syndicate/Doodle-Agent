import type { AppConfig } from "../src/config/loadConfig";
import { clientConfigSchema, type ClientConfig } from "../src/config/schema";
import type { LlmAdapter } from "../src/generation/types";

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
    callbackSecret: null,
    smtp: {
      host: "localhost",
      port: 1025,
      user: "user",
      pass: "pass",
      from: "Review Agent <no-reply@acme.example.com>",
    },
  };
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

