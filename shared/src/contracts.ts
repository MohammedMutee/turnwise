/**
 * Shared contracts between client and server.
 * zod schemas are the single source of truth; TS types are inferred from them.
 * The client only imports types (erased at build), the server validates at runtime.
 */
import { z } from "zod/v4";

// ---------------------------------------------------------------- domain

export const TASKS = {
  cab: {
    label: "Cab booking",
    slots: ["pickup", "destination", "time", "cab_type"] as const,
    required: ["destination"] as const,
    defaults: { pickup: "current location", time: "now" } as Record<string, string>,
  },
  reminder: {
    label: "Reminder",
    slots: ["text", "datetime"] as const,
    required: ["text", "datetime"] as const,
    defaults: {} as Record<string, string>,
  },
} as const;

export const TaskNameSchema = z.enum(["cab", "reminder", "chat"]);
export type TaskName = z.infer<typeof TaskNameSchema>;

export type Slots = Record<string, string | null>;

export const ModeSchema = z.enum(["aware", "naive"]);
export type Mode = z.infer<typeof ModeSchema>;

// ---------------------------------------------------------------- slot updates

export const SlotUpdateSchema = z.object({
  slot: z.string(),
  op: z.enum(["replace", "add", "remove"]),
  old: z.string().nullable(),
  new: z.string().nullable(),
});
export type SlotUpdate = z.infer<typeof SlotUpdateSchema>;

/** Result of extracting task + slots from a normal (non-interrupted) user turn. */
export const ExtractionSchema = z.object({
  task: TaskNameSchema.nullable(),
  task_cleared: z.boolean(),
  slot_updates: z.array(SlotUpdateSchema),
});
export type Extraction = z.infer<typeof ExtractionSchema>;

// ---------------------------------------------------------------- end-of-turn classifier

export const TurnFeaturesSchema = z.object({
  heuristicScore: z.number(),
  silenceMs: z.number(),
  lastAssistantText: z.string().nullable(),
  /** How long the user has held the floor in this turn, and how much they said. */
  turnDurationMs: z.number().optional(),
  wordCount: z.number().optional(),
});

export const ClassifyRequestSchema = z.object({
  sessionId: z.string(),
  transcript: z.string(),
  features: TurnFeaturesSchema.optional(),
});
export type ClassifyRequest = z.infer<typeof ClassifyRequestSchema>;

export const ClassifyResultSchema = z.object({
  complete: z.boolean(),
  p: z.number(),
  reason: z.string(),
});
export type ClassifyResult = z.infer<typeof ClassifyResultSchema>;

// ---------------------------------------------------------------- interruption merge contract

export const InterruptionTypeSchema = z.enum([
  "correction",
  "addition",
  "cancellation",
  "clarification",
  "backchannel",
  "topic_change",
  "continuation",
  "noise",
]);
export type InterruptionType = z.infer<typeof InterruptionTypeSchema>;

export const MergeInputSchema = z.object({
  sessionId: z.string(),
  response_id: z.string(),
  previous_user_turn: z.string(),
  assistant_reply: z.object({
    spoken: z.string(),
    unspoken: z.string(),
    spoken_is_approx: z.boolean(),
  }),
  interruption_text: z.string(),
  lang_hint: z.string().default("en-IN"),
});
export type MergeInput = z.input<typeof MergeInputSchema>;

/** What the LLM must return. Kept flat + simple so it works with structured outputs. */
export const MergeResultSchema = z.object({
  interruption_type: InterruptionTypeSchema,
  confidence: z.number(),
  slot_updates: z.array(SlotUpdateSchema),
  carry_over: z.array(z.string()),
  task_change: z
    .object({
      from: TaskNameSchema.nullable(),
      to: TaskNameSchema,
      keep_previous: z.boolean(),
    })
    .nullable(),
  unspoken_handling: z.enum(["drop", "continue", "rephrase"]),
  needs_clarification: z.string().nullable(),
  acknowledgement: z.string(),
  needs_reply: z.boolean(),
  reply_directive: z.string(),
});
export type MergeResult = z.infer<typeof MergeResultSchema>;

export type InterruptResponse = {
  result: MergeResult;
  task: TaskName | null;
  slots: Slots;
  parkedTask: { task: TaskName; slots: Slots } | null;
};

// ---------------------------------------------------------------- respond (SSE)

export const RespondRequestSchema = z.object({
  sessionId: z.string(),
  responseId: z.string(),
  userText: z.string(),
  /** Set when this reply follows an interruption merge. */
  merge: z
    .object({
      result: MergeResultSchema,
      spoken: z.string(),
      unspoken: z.string(),
      previousUserTurn: z.string(),
      prefaceSpoken: z.string(),
    })
    .optional(),
});
export type RespondRequest = z.infer<typeof RespondRequestSchema>;

export type SseEvent =
  | { type: "delta"; text: string }
  | { type: "slots"; task: TaskName | null; slots: Slots; updates: SlotUpdate[] }
  | { type: "done"; fullText: string }
  | { type: "error"; message: string };

// ---------------------------------------------------------------- commit

export const CommitRequestSchema = z.object({
  sessionId: z.string(),
  responseId: z.string(),
  /** null when the assistant is just continuing (e.g. after a backchannel). */
  userText: z.string().nullable(),
  spokenText: z.string(),
  interrupted: z.boolean(),
});
export type CommitRequest = z.infer<typeof CommitRequestSchema>;

// ---------------------------------------------------------------- session

export type HistoryMessage = {
  role: "user" | "assistant";
  content: string;
  interrupted?: boolean;
};

export type SessionDTO = {
  id: string;
  mode: Mode;
  task: TaskName | null;
  slots: Slots;
  parkedTask: { task: TaskName; slots: Slots } | null;
  history: HistoryMessage[];
};

export type HealthResponse = { ok: true; llmMode: "live" | "mock"; replyModel: string; fastModel: string };
