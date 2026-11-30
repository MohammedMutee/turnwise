function pickMode(): "live" | "mock" {
  const explicit = process.env.LLM_MODE?.trim().toLowerCase();
  if (explicit === "live" || explicit === "mock") return explicit;
  // Default to live only when a credential is visibly configured. `ant auth login` profiles
  // also work with the SDK; set LLM_MODE=live explicitly in that case.
  return process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? "live" : "mock";
}

export const config = {
  port: Number(process.env.PORT ?? 3001),
  llmMode: pickMode(),
  replyModel: process.env.REPLY_MODEL?.trim() || "claude-opus-5-5",
  replyEffort: (process.env.REPLY_EFFORT?.trim() || "low") as "low" | "medium" | "high",
  fastModel: process.env.FAST_MODEL?.trim() || "claude-haiku-5-5",
  /** Server-side guard; the client has its own (shorter) budget too. */
  classifyTimeoutMs: 1500,
  mergeTimeoutMs: 6000,
  /** Simulated latency for mock mode so the UI behaves realistically. */
  mockLatency: { classify: 120, merge: 250, firstToken: 450, perToken: 18 },
};
