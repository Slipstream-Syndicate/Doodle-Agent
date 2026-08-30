import Anthropic from "@anthropic-ai/sdk";
import type { LlmAdapter } from "../types";

export const anthropicAdapter: LlmAdapter = {
  async generate({ systemPrompt, userMessage, model, apiKey, baseUrl }) {
    const client = new Anthropic({ apiKey, ...(baseUrl ? { baseURL: baseUrl } : {}) });

    const response = await client.messages.create({
      model,
      max_tokens: 600,
      temperature: 0.4,
      system: systemPrompt,
      messages: [{ role: "user", content: userMessage }],
    });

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
