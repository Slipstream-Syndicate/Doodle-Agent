import OpenAI from "openai";
import type { LlmAdapter } from "../types";

export const openaiAdapter: LlmAdapter = {
  async generate({ systemPrompt, userMessage, model, apiKey, baseUrl }) {
    const client = new OpenAI({ apiKey, ...(baseUrl ? { baseURL: baseUrl } : {}) });

    const response = await client.chat.completions.create({
      model,
      max_tokens: 600,
      temperature: 0.4,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage },
      ],
    });

    const text = response.choices[0]?.message?.content?.trim();
    if (!text) {
      throw new Error("OpenAI response contained no content");
    }
    return text;
  },
};
