import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { ClassifyResultSchema, ExtractionSchema, MergeResultSchema } from "@wf/shared";
import type { z } from "zod/v4";
import { config } from "../config.js";
import {
  buildClassifyPrompt,
  buildExtractPrompt,
  buildMergePrompt,
  buildReplySystem,
  historyToMessages,
} from "./prompts.js";
import type { LlmClient } from "./types.js";

/**
 * Live client.
 * - Spoken replies: REPLY_MODEL (default Claude Opus 5.5), streamed, low effort for latency,
 *   with server-side refusal fallbacks enabled.
 * - Classifier / extraction / merge: FAST_MODEL (Claude Haiku 5.5) with structured outputs,
 *   thinking disabled + low effort, because these sit on the latency-critical path.
 */
export function createAnthropicClient(): LlmClient {
  const client = new Anthropic({ maxRetries: 1 });

  async function fastJson<T extends z.ZodTypeAny>(
    schema: T,
    prompt: string,
    maxTokens: number,
    signal: AbortSignal,
  ): Promise<z.infer<T>> {
    const response = await client.messages.parse(
      {
        model: config.fastModel,
        max_tokens: maxTokens,
        thinking: { type: "disabled" },
        output_config: { effort: "low", format: zodOutputFormat(schema) },
        messages: [{ role: "user", content: prompt }],
      },
      { signal },
    );
    if (response.stop_reason === "refusal") throw new Error("fast model refused");
    if (!response.parsed_output) throw new Error(`fast model returned unparseable output (stop: ${response.stop_reason})`);
    return schema.parse(response.parsed_output);
  }

  return {
    mode: "live",

    async *streamReply(ctx, signal) {
      const stream = client.beta.messages.stream(
        {
          model: config.replyModel,
          max_tokens: 4000,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          output_config: { effort: config.replyEffort },
          system: buildReplySystem(ctx),
          messages: historyToMessages(ctx.history, ctx.userText),
        } as Anthropic.Beta.Messages.MessageCreateParamsStreaming,
        { signal },
      );
      let produced = false;
      for await (const event of stream) {
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          produced = true;
          yield event.delta.text;
        }
      }
      const final = await stream.finalMessage();
      if (final.stop_reason === "refusal" && !produced) {
        yield "Sorry, I can't help with that one. Is there something else I can do?";
      }
    },

    extract(args, signal) {
      return fastJson(ExtractionSchema, buildExtractPrompt(args), 600, signal);
    },

    classifyTurn(args, signal) {
      return fastJson(ClassifyResultSchema, buildClassifyPrompt(args), 200, signal);
    },

    async merge(ctx, signal) {
      const prompt = buildMergePrompt(ctx);
      try {
        return await fastJson(MergeResultSchema, prompt, 1000, signal);
      } catch (err) {
        if (signal.aborted) throw err;
        // One retry with a nudge. Structured outputs make this rare.
        return fastJson(MergeResultSchema, `${prompt}\n\nYour previous answer was invalid. Return only valid JSON for the schema.`, 1000, signal);
      }
    },
  };
}
