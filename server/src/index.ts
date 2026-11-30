import { createApp } from "./app.js";
import { config } from "./config.js";
import { createAnthropicClient } from "./llm/anthropicClient.js";
import { createMockClient } from "./llm/mockClient.js";

const llm = config.llmMode === "live" ? createAnthropicClient() : createMockClient();
const app = createApp(llm);

app.listen(config.port, () => {
  console.log(`[server] listening on http://localhost:${config.port}`);
  console.log(
    `[server] LLM mode: ${llm.mode}${llm.mode === "live" ? ` (reply: ${config.replyModel}, fast: ${config.fastModel})` : " (set LLM_MODE=live and a credential to use Claude)"}`,
  );
});
