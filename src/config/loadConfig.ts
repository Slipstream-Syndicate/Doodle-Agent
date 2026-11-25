import fs from "node:fs";
import path from "node:path";
import { appRoot } from "../paths";
import { clientConfigSchema, type ClientConfig } from "./schema";

export interface AppConfig {
  client: ClientConfig;
  port: number;
  llmApiKey: string;
  /** Bearer token protecting the admin API and dashboard. */
  adminToken: string;
  /** Keys that authenticate server-to-server review intake. Empty = anonymous intake only. */
  intakeApiKeys: string[];
  /** Optional HMAC secret for signing outbound callbacks. */
  callbackSecret: string | null;
  /**
   * Reverse-proxy hops to trust for X-Forwarded-For. 0 (the default) means the socket
   * address is the client: trusting a header nobody strips lets any client forge its IP.
   */
  trustProxyHops: number;
  rateLimits: {
    /** Anonymous (widget) submissions per IP per 15 minutes. */
    publicPer15Min: number;
    /** Authenticated submissions per API key per 15 minutes. */
    trustedPer15Min: number;
  };
  worker: {
    /** How often the background worker looks for due queue items and deliveries. */
    pollIntervalMs: number;
    /** First retry delay; doubles per attempt. */
    retryBaseMs: number;
  };
  smtp: {
    /** Null = no SMTP server configured; feedback emails are logged instead of sent. */
    host: string | null;
    port: number;
    user: string | null;
    pass: string | null;
    from: string;
  };
}

const MIN_SECRET_LENGTH = 24;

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
    throw new Error(`Client config at ${configPath} is not valid JSON: ${(error as Error).message}`, {
      cause: error,
    });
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

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? undefined : value.trim();
}

function requireEnv(name: string, hint?: string): string {
  const value = env(name);
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}${hint ? ` (${hint})` : ""}`);
  }
  return value;
}

/** Parse an integer env var within bounds, failing loudly instead of silently becoming NaN. */
export function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

export function parseIntakeKeys(raw: string | undefined): string[] {
  if (!raw) return [];
  const keys = raw
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);
  for (const key of keys) {
    if (key.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `Every INTAKE_API_KEYS entry must be at least ${MIN_SECRET_LENGTH} characters. Generate one with: openssl rand -hex 32`
      );
    }
  }
  return keys;
}

export function loadConfig(): AppConfig {
  const configPath = env("CLIENT_CONFIG_PATH") ?? path.join(appRoot(), "client.config.json");
  const client = readClientConfig(configPath);

  const adminToken = requireEnv("ADMIN_TOKEN", "used to authenticate the admin API and dashboard");
  if (adminToken.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `ADMIN_TOKEN must be at least ${MIN_SECRET_LENGTH} characters. Generate one with: openssl rand -hex 32`
    );
  }

  const intakeApiKeys = parseIntakeKeys(env("INTAKE_API_KEYS"));
  if (intakeApiKeys.length === 0 && !client.intake.allowPublicSubmissions) {
    throw new Error(
      "No way to submit reviews is enabled. Set INTAKE_API_KEYS for server-to-server intake, " +
        "and/or set intake.allowPublicSubmissions to true in client.config.json for the browser widget."
    );
  }

  /**
   * A hosted provider always needs a key. A deployment pointing `llm.baseUrl` at its own
   * gateway -- a local model server, LiteLLM, an internal proxy -- often has no key at all,
   * so one is not demanded there. The SDKs still want a non-empty string, hence the
   * placeholder rather than an empty value.
   */
  const llmApiKey = client.llm.baseUrl
    ? (env("LLM_API_KEY") ?? "not-required-for-self-hosted-endpoint")
    : requireEnv("LLM_API_KEY", `key for the "${client.llm.provider}" provider`);

  const smtpHost = env("SMTP_HOST") ?? null;
  const smtpUser = env("SMTP_USER") ?? null;
  const smtpPass = env("SMTP_PASS") ?? null;
  if ((smtpUser === null) !== (smtpPass === null)) {
    throw new Error("Set both SMTP_USER and SMTP_PASS, or neither (for an unauthenticated relay).");
  }

  return {
    client,
    port: intEnv("PORT", 3000, 1, 65535),
    llmApiKey,
    adminToken,
    intakeApiKeys,
    callbackSecret: env("CALLBACK_SECRET") ?? null,
    trustProxyHops: intEnv("TRUST_PROXY_HOPS", 0, 0, 10),
    rateLimits: {
      publicPer15Min: intEnv("INGEST_RATE_LIMIT", 20, 1, 100_000),
      trustedPer15Min: intEnv("INGEST_TRUSTED_RATE_LIMIT", 600, 1, 1_000_000),
    },
    worker: {
      pollIntervalMs: intEnv("WORKER_POLL_MS", 15_000, 100, 3_600_000),
      retryBaseMs: intEnv("RETRY_BASE_MS", 30_000, 0, 3_600_000),
    },
    smtp: {
      host: smtpHost,
      port: intEnv("SMTP_PORT", 587, 1, 65535),
      user: smtpUser,
      pass: smtpPass,
      from: env("SMTP_FROM") ?? "Review Agent <no-reply@example.com>",
    },
  };
}
