export interface LlmRequest {
  systemPrompt: string;
  userMessage: string;
  model: string;
  apiKey: string;
  baseUrl?: string;
  maxTokens: number;
  /** Only sent when explicitly configured; current Claude models reject sampling params. */
  temperature?: number;
  /** Anthropic only. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  timeoutMs: number;
  maxRetries: number;
}

export interface LlmAdapter {
  /**
   * Return the model's complete reply text. Must throw when the output is unusable --
   * empty, cut off by the token limit, or refused -- rather than return a partial draft
   * that might pass validation and be published half-finished.
   */
  generate(input: LlmRequest): Promise<string>;
}

/** Cache SDK clients by connection settings so each draft does not open a new connection pool. */
export function clientCache<T>(create: (key: { apiKey: string; baseUrl?: string; timeoutMs: number; maxRetries: number }) => T) {
  const clients = new Map<string, T>();
  return (settings: { apiKey: string; baseUrl?: string; timeoutMs: number; maxRetries: number }): T => {
    const key = JSON.stringify([settings.apiKey, settings.baseUrl ?? "", settings.timeoutMs, settings.maxRetries]);
    let client = clients.get(key);
    if (!client) {
      client = create(settings);
      clients.set(key, client);
    }
    return client;
  };
}
