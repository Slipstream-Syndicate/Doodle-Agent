import Anthropic from "@anthropic-ai/sdk";
import { clientCache, type LlmAdapter } from "../types";

const getClient = clientCache(
  ({ apiKey, baseUrl, timeoutMs, maxRetries }) =>
    new Anthropic({ apiKey, timeout: timeoutMs, maxRetries, ...(baseUrl ? { baseURL: baseUrl } : {}) })
);

export const anthropicAdapter: LlmAdapter = {
  async generate({ systemPrompt, userMessage, model, apiKey, baseUrl, maxTokens, temperature, effort, timeoutMs, maxRetries }) {
    const client = getClient({ apiKey, baseUrl, timeoutMs, maxRetries });

    // Sampling parameters are not sent by default: current Claude models reject them.
    // A deployment on a model that still accepts one opts in via llm.temperature.
    const params: Anthropic.MessageCreateParamsNonStreaming & { temperature?: number } = {
      model,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: "user", content: userMessage }],
      ...(effort ? { output_config: { effort } } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
    };

    const response = await client.messages.create(params);

    if (response.stop_reason === "refusal") {
      throw new Error("Anthropic declined to generate a reply (stop_reason: refusal)");
    }
    if (response.stop_reason === "max_tokens") {
      throw new Error(`Anthropic reply was cut off at max_tokens (${maxTokens}); raise llm.maxTokens`);
    }

    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();

    if (!text) {
      throw new Error("Anthropic response contained no text content");
    }
    return text;
  },
};
