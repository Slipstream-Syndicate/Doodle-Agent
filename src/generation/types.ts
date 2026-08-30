export interface LlmAdapter {
  generate(input: {
    systemPrompt: string;
    userMessage: string;
    model: string;
    apiKey: string;
    baseUrl?: string;
  }): Promise<string>;
}
