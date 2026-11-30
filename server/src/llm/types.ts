import type { ClassifyResult, Extraction, HistoryMessage, MergeResult, Slots, TaskName } from "@wf/shared";

export type ReplyContext = {
  history: HistoryMessage[];
  userText: string;
  task: TaskName | null;
  slots: Slots;
  parkedTask: { task: TaskName; slots: Slots } | null;
  merge?: {
    result: MergeResult;
    spoken: string;
    unspoken: string;
    previousUserTurn: string;
    prefaceSpoken: string;
  };
};

export type MergeContext = {
  previousUserTurn: string;
  spoken: string;
  unspoken: string;
  spokenIsApprox: boolean;
  interruptionText: string;
  task: TaskName | null;
  slots: Slots;
  recentHistory: HistoryMessage[];
};

export interface LlmClient {
  readonly mode: "live" | "mock";
  /** Streams the spoken reply as text deltas. Must stop promptly when `signal` aborts. */
  streamReply(ctx: ReplyContext, signal: AbortSignal): AsyncIterable<string>;
  extract(args: { userText: string; task: TaskName | null; slots: Slots; history: HistoryMessage[] }, signal: AbortSignal): Promise<Extraction>;
  classifyTurn(args: { transcript: string; lastAssistantText: string | null; turnDurationMs?: number; wordCount?: number }, signal: AbortSignal): Promise<ClassifyResult>;
  merge(ctx: MergeContext, signal: AbortSignal): Promise<MergeResult>;
}
