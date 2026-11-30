import { existsSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import { createApp } from "./app.js";
import { config } from "./config.js";
import { createAnthropicClient } from "./llm/anthropicClient.js";
import { createMockClient } from "./llm/mockClient.js";

const llm = config.llmMode === "live" ? createAnthropicClient() : createMockClient();
const app = createApp(llm);

// Production / Docker: serve the built React app from the same port as the API.
const clientDist = resolve(process.env.CLIENT_DIST ?? "client/dist");
if (existsSync(resolve(clientDist, "index.html"))) {
  app.use(express.static(clientDist, { index: false, maxAge: "1h" }));
  app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(resolve(clientDist, "index.html")));
  console.log(`[server] serving the app from ${clientDist}`);
}

app.listen(config.port, "0.0.0.0", () => {
  console.log(`[server] listening on http://localhost:${config.port}`);
  console.log(
    `[server] LLM mode: ${llm.mode}${llm.mode === "live" ? ` (reply: ${config.replyModel}, fast: ${config.fastModel})` : " (no API key set: using the built-in demo model. Set ANTHROPIC_API_KEY to use Claude)"}`,
  );
});
