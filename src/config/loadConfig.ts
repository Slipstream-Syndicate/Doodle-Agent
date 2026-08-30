import fs from "node:fs";
import path from "node:path";
import { clientConfigSchema, type ClientConfig } from "./schema";

export interface AppConfig {
  client: ClientConfig;
  port: number;
  llmApiKey: string;
  /** Bearer token protecting the admin API and dashboard. */
  adminToken: string;
  /** Optional HMAC secret for signing outbound callbacks. */
  callbackSecret: string | null;
  smtp: {
    host: string;
    port: number;
    user: string;
    pass: string;
    from: string;
  };
}

export function readClientConfig(configPath: string): ClientConfig {
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `Client config not found at ${configPath}. Copy client.config.example.json to client.config.json and fill it in.`
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  } catch (error) {
    throw new Error(`Client config at ${configPath} is not valid JSON: ${(error as Error).message}`);
  }

  const parsed = clientConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Client config at ${configPath} is invalid:\n${details}`);
  }
  return parsed.data;
}

function requireEnv(name: string, hint?: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}${hint ? ` (${hint})` : ""}`);
  }
  return value;
}

function requirePort(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535, got "${raw}"`);
  }
  return value;
}

export function loadConfig(): AppConfig {
  const configPath =
    process.env.CLIENT_CONFIG_PATH ?? path.resolve(process.cwd(), "client.config.json");
  const client = readClientConfig(configPath);

  const adminToken = requireEnv("ADMIN_TOKEN", "used to authenticate the admin API and dashboard");
  if (adminToken.length < 24) {
    throw new Error(
      "ADMIN_TOKEN must be at least 24 characters. Generate one with: openssl rand -hex 32"
    );
  }

  /**
   * A hosted provider always needs a key. A deployment pointing `llm.baseUrl` at its own
   * gateway -- a local model server, LiteLLM, an internal proxy -- often has no key at all,
   * so one is not demanded there. The SDKs still want a non-empty string, hence the
   * placeholder rather than an empty value.
   */
  const llmApiKey = client.llm.baseUrl
    ? (process.env.LLM_API_KEY ?? "not-required-for-self-hosted-endpoint")
    : requireEnv("LLM_API_KEY", `key for the "${client.llm.provider}" provider`);

  return {
    client,
    port: requirePort("PORT", 3000),
    llmApiKey,
    adminToken,
    callbackSecret: process.env.CALLBACK_SECRET ?? null,
    smtp: {
      host: requireEnv("SMTP_HOST"),
      port: requirePort("SMTP_PORT", 587),
      user: requireEnv("SMTP_USER"),
      pass: requireEnv("SMTP_PASS"),
      from: process.env.SMTP_FROM ?? "Review Agent <no-reply@example.com>",
    },
  };
}
