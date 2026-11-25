import OpenAI from "openai";
import { clientCache, type LlmAdapter } from "../types";

const getClient = clientCache(
  ({ apiKey, baseUrl, timeoutMs, maxRetries }) =>
    new OpenAI({ apiKey, timeout: timeoutMs, maxRetries, ...(baseUrl ? { baseURL: baseUrl } : {}) })
);

export const openaiAdapter: LlmAdapter = {
  async generate({ systemPrompt, userMessage, model, apiKey, baseUrl, maxTokens, temperature, timeoutMs, maxRetries }) {
    const client = getClient({ apiKey, baseUrl, timeoutMs, maxRetries });

    const response = await client.chat.completions.create({
      model,
      // `max_tokens` rather than `max_completion_tokens`: it is what OpenAI-compatible
      // gateways and local model servers (the reason llm.baseUrl exists) understand.
      max_tokens: maxTokens,
      ...(temperature !== undefined ? { temperature } : {}),
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
    });

    const choice = response.choices[0];
    if (choice?.finish_reason === "length") {
      throw new Error(`OpenAI reply was cut off at max_tokens (${maxTokens}); raise llm.maxTokens`);
    }
    if (choice?.finish_reason === "content_filter" || choice?.message?.refusal) {
      throw new Error("OpenAI declined to generate a reply");
    }

    const text = choice?.message?.content?.trim();
    if (!text) {
      throw new Error("OpenAI response contained no content");
    }
    return text;
  },
};
