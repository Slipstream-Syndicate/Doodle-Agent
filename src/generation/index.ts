import type { AppConfig } from "../config/loadConfig";
import type { ClassificationResult, GenerationOutcome, IncomingReview, ValidationIssue } from "../types";
import { anthropicAdapter } from "./adapters/anthropic";
import { openaiAdapter } from "./adapters/openai";
import { buildRetryMessage, buildSystemPrompt, buildUserMessage } from "./promptTemplate";
import type { LlmAdapter } from "./types";
import { validateReply } from "./validation";

const ADAPTERS: Record<string, LlmAdapter> = {
  anthropic: anthropicAdapter,
  openai: openaiAdapter,
};

export function getAdapter(provider: string): LlmAdapter {
  const adapter = ADAPTERS[provider];
  if (!adapter) {
    throw new Error(`No LLM adapter registered for provider "${provider}"`);
  }
  return adapter;
}

/**
 * Draft a reply and hold it to the product's guardrails.
 *
 * Generation is a loop rather than a single call: each draft is checked against the hard
 * constraints and the personalization requirement, and a failing draft is sent back to the
 * model with the specific problems listed. If no attempt passes, the caller receives the
 * last draft together with `failedValidation` and is responsible for NOT posting it.
 */
export async function generateReply(
  review: IncomingReview,
  classification: ClassificationResult,
  config: AppConfig,
  adapter: LlmAdapter = getAdapter(config.client.llm.provider)
): Promise<GenerationOutcome> {
  const systemPrompt = buildSystemPrompt(config.client);
  const baseMessage = buildUserMessage(review, classification);
  const maxAttempts = config.client.llm.maxAttempts;

  let lastReply = "";
  let lastIssues: ValidationIssue[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const userMessage =
      attempt === 1 ? baseMessage : `${baseMessage}\n\n${buildRetryMessage(lastReply, lastIssues)}`;

    const { llm } = config.client;
    const draft = await adapter.generate({
      systemPrompt,
      userMessage,
      model: llm.model,
      apiKey: config.llmApiKey,
      baseUrl: llm.baseUrl,
      maxTokens: llm.maxTokens,
      temperature: llm.temperature,
      effort: llm.effort,
      timeoutMs: llm.timeoutMs,
      maxRetries: llm.maxRetries,
    });

    lastReply = draft.trim();
    const validation = validateReply(lastReply, review, config.client);
    if (validation.ok) {
      return { replyText: lastReply, attempts: attempt };
    }
    lastIssues = validation.issues;
  }

  return { replyText: lastReply, attempts: maxAttempts, failedValidation: lastIssues };
}
