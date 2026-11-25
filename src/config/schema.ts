import { z } from "zod";

export const llmProviderSchema = z.enum(["anthropic", "openai"]);
export type LlmProvider = z.infer<typeof llmProviderSchema>;

/** Only http(s) URLs: a `javascript:` or `file:` URL has no business in this config. */
const httpUrl = () => z.url({ protocol: /^https?$/ });

/**
 * Per-tier approval gate. Off by default: the product's stated default is full
 * auto-post at every tier. A deployment that wants a human in the loop flips these.
 */
const approvalGateSchema = z
  .object({
    high: z.boolean().default(false),
    low: z.boolean().default(false),
  })
  .default({ high: false, low: false });

/**
 * How the agent presents itself on a posted reply -- the Play Store / App Store
 * convention: a small avatar, the responder's name, and a badge making it clear the
 * reply is automated. Identity lives here rather than being baked into the reply text.
 */
const agentSchema = z
  .object({
    /** Shown above the reply, e.g. "Doodle - Response Agent". */
    displayName: z.string().min(1).max(60).optional(),
    /** Optional image for the avatar. Falls back to initials when absent. */
    avatarUrl: httpUrl().optional(),
    /** 1-2 characters drawn in the avatar circle when there is no avatarUrl. */
    avatarInitials: z.string().min(1).max(2).optional(),
    /** Avatar background, any CSS color. */
    avatarColor: z.string().min(3).max(32).default("#1a73e8"),
    /** Show the automated-reply badge next to the name. */
    showBotBadge: z.boolean().default(true),
    /** Text inside that badge. Rendered uppercase. */
    botBadgeText: z.string().min(1).max(24).default("Automated"),
    /**
     * Optional sign-off every reply must end with, e.g. "— The Acme Team". Unset (the
     * default) means no sign-off: the avatar and agent name rendered above the reply
     * already identify the responder, as on Play Store developer replies.
     */
    signature: z.string().max(120).optional(),
  })
  .default({ avatarColor: "#1a73e8", showBotBadge: true, botBadgeText: "Automated" });

/**
 * How this deployment exchanges reviews with the company's own systems.
 *
 * The company owns review collection; this agent only classifies and replies. Reviews
 * arrive by API and the finished reply is pushed back to callbackUrl.
 */
const integrationSchema = z
  .object({
    /**
     * Where the finished reply is POSTed back. Deliberately config-only and never taken
     * from a request body: a caller-supplied URL would turn this into an SSRF primitive.
     */
    callbackUrl: httpUrl().optional(),
    /**
     * sync  - hold the HTTP request open and return the reply (simple, but the caller
     *         waits through the whole generate/validate loop).
     * async - acknowledge with 202 immediately and deliver via callbackUrl.
     */
    mode: z.enum(["sync", "async"]).default("sync"),
    /** Delivery retries for the callback (after the first attempt) before it is marked failed. */
    callbackRetries: z.number().int().min(0).max(10).default(4),
  })
  .default({ mode: "sync", callbackRetries: 4 });

/**
 * Who may submit reviews.
 *
 * Server-to-server intake authenticates with an API key (INTAKE_API_KEYS). Anonymous
 * browser submissions -- the embeddable review form -- are a separate, opt-in surface:
 * they cannot be authenticated, so they are tightly rate limited, may not claim an
 * externalId, and are never auto-published to the public showcase.
 */
const intakeSchema = z
  .object({
    allowPublicSubmissions: z.boolean().default(false),
  })
  .default({ allowPublicSubmissions: false });

export const clientConfigSchema = z.object({
  productName: z.string().min(1).max(120),
  tone: z.string().min(1).max(500),

  /**
   * Where the PUBLIC reply tells an unhappy reviewer to continue the conversation.
   * Deliberately separate from feedbackPortal.email, which is an internal tracking
   * inbox and must never be published in a reply.
   */
  publicContactChannel: z.string().min(1).max(200),

  feedbackPortal: z.object({
    email: z.email(),
  }),

  /**
   * Competitor names the reply must never mention. Enforced after generation by the
   * constraint validator, since a model can leak a name the prompt told it to avoid.
   */
  competitors: z.array(z.string().min(1)).default([]),

  llm: z.object({
    provider: llmProviderSchema,
    model: z.string().min(1),
    /**
     * Override the provider API endpoint. Enables OpenAI-compatible gateways
     * (LiteLLM, Azure, a local model server) without a new adapter.
     */
    baseUrl: httpUrl().optional(),
    /** Generation attempts (first draft + regenerations) before holding for review. */
    maxAttempts: z.number().int().min(1).max(5).default(3),
    /** Output token cap per draft. Leaves room for models that think before answering. */
    maxTokens: z.number().int().min(64).max(32000).default(2048),
    /**
     * Sampling temperature. Omitted by default: current Claude models reject sampling
     * parameters outright, so it is only sent when a deployment explicitly sets it.
     */
    temperature: z.number().min(0).max(2).optional(),
    /** Anthropic only: reasoning effort. "low" suits short replies and keeps cost down. */
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
    /** Per-request timeout for the provider call. */
    timeoutMs: z.number().int().min(1000).max(600_000).default(60_000),
    /** SDK-level retries on transient provider errors (429/5xx/network). */
    maxRetries: z.number().int().min(0).max(5).default(1),
  }),

  automation: z
    .object({
      requireApproval: approvalGateSchema,
    })
    .default({ requireApproval: { high: false, low: false } }),

  showcase: z
    .object({
      /** When true, every eligible review waits for explicit approval before going public. */
      requireApproval: z.boolean().default(false),
      autoPublishMinRating: z.number().int().min(1).max(5).default(4),
    })
    .default({ requireApproval: false, autoPublishMinRating: 4 }),

  agent: agentSchema,

  integration: integrationSchema,

  intake: intakeSchema,

  /** Origins allowed to call the ingestion/showcase endpoints from a browser widget. */
  allowedOrigins: z.array(z.string().min(1)).default([]),
});

export type ClientConfig = z.infer<typeof clientConfigSchema>;
