import { applySlotUpdates, emptySlots, mockClassify, mockExtract, mockMerge, mockReply } from "@wf/shared";
import { config } from "../config.js";
import type { LlmClient } from "./types.js";

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error("aborted"));
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error("aborted"));
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createMockClient(latency = config.mockLatency): LlmClient {
  return {
    mode: "mock",
    async *streamReply(ctx, signal) {
      // A real model reads the user's words directly; the mock gets there by extracting first.
      let task = ctx.task;
      let slots = ctx.slots;
      if (!ctx.merge) {
        const ext = mockExtract(ctx.userText, task, slots);
        if (ext.task_cleared) task = null;
        else if (ext.task && ext.task !== task) {
          task = ext.task;
          slots = ctx.parkedTask?.task === task ? ctx.parkedTask.slots : emptySlots(task);
        }
        slots = applySlotUpdates(task, slots, ext.slot_updates).slots;
      }
      const text = mockReply({
        userText: ctx.userText,
        task,
        slots,
        parkedTask: ctx.parkedTask,
        merge: ctx.merge && { result: ctx.merge.result, unspoken: ctx.merge.unspoken, prefaceSpoken: ctx.merge.prefaceSpoken },
      });
      await sleep(latency.firstToken, signal);
      // Stream word by word, like a real model.
      const parts = text.match(/\S+\s*/g) ?? [];
      for (const p of parts) {
        if (signal.aborted) return;
        yield p;
        if (latency.perToken) await sleep(latency.perToken, signal);
      }
    },
    async extract(args, signal) {
      await sleep(Math.min(latency.merge, 100), signal);
      return mockExtract(args.userText, args.task, args.slots);
    },
    async classifyTurn(args, signal) {
      await sleep(latency.classify, signal);
      return mockClassify(args.transcript);
    },
    async merge(ctx, signal) {
      await sleep(latency.merge, signal);
      return mockMerge(
        { previous_user_turn: ctx.previousUserTurn, interruption_text: ctx.interruptionText, unspoken: ctx.unspoken },
        ctx.task,
        ctx.slots,
      );
    },
  };
}
