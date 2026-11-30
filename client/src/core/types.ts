import type { InterruptionType, MergeResult, Mode } from "@wf/shared";

export const STATES = [
  "IDLE",
  "USER_SPEAKING",
  "PAUSE_DETECTED",
  "THINKING",
  "ASSISTANT_SPEAKING",
  "INTERRUPTED",
  "RECOVERING",
] as const;
export type ConvState = (typeof STATES)[number];

/** How a barge-in is detected while the assistant speaks. */
export type BargeTrigger =
  /** Voice activity (fast, < 300 ms). Needs headphones or good echo cancellation. */
  | "vad"
  /** Recognised words that are not an echo of our own speech (slower, robust on laptop speakers). */
  | "stt";

export type TimerName =
  | "eot"
  | "bargeConfirm"
  | "bargeMax"
  /** Long turns: ask the classifier only after the silence has lasted a moment. */
  | "classifyDelay"
  /** Long turns: a short spoken check-in while holding the floor. */
  | "checkIn";

export type ConvEvent =
  | { type: "VOICE_START"; t: number }
  | { type: "VOICE_END"; t: number }
  /** A speech-recognition segment. `final` segments are appended; an interim replaces the previous interim. */
  | { type: "STT"; t: number; text: string; final: boolean }
  | { type: "TIMER"; t: number; name: TimerName }
  | { type: "CLASSIFY_RESULT"; t: number; turnId: number; p: number; complete: boolean }
  | { type: "REPLY_AUDIO_START"; t: number; responseId: string }
  | { type: "TTS_CHUNK_START"; t: number; responseId: string; text: string }
  | { type: "PLAYBACK_DONE"; t: number; responseId: string }
  | { type: "REPLY_ERROR"; t: number; responseId: string; message: string }
  | { type: "MERGE_RESULT"; t: number; mergeId: string; result: MergeResult }
  | { type: "MERGE_ERROR"; t: number; mergeId: string; message: string }
  | { type: "CUE_DONE"; t: number; cueId: string }
  | { type: "SET_MODE"; t: number; mode: Mode; bargeTrigger: BargeTrigger }
  | { type: "RESET"; t: number };

export type Effect =
  | { type: "startTimer"; name: TimerName; at: number }
  | { type: "clearTimer"; name: TimerName }
  | { type: "classify"; turnId: number; text: string; heuristicScore: number; silenceMs: number; turnDurationMs: number; wordCount: number }
  /** A short holding utterance ("Take your time.") that does NOT end the user's turn. */
  | { type: "speakCue"; cueId: string; text: string }
  | { type: "stopCue" }
  | {
      type: "startReply";
      responseId: string;
      userText: string;
      /** Generate, but don't play until `releaseReply` (speculative reply during a pause). */
      hold: boolean;
      merge?: { result: MergeResult; interruptionText: string };
    }
  | { type: "releaseReply"; responseId: string }
  | { type: "abortReply"; responseId: string }
  /** `since` = when the user's voice started, for stop-latency measurement. */
  | { type: "pauseSpeech"; since: number }
  | { type: "resumeSpeech" }
  | { type: "cancelSpeech"; since: number | null }
  | { type: "requestMerge"; mergeId: string; responseId: string; previousUserTurn: string; interruptionText: string }
  | {
      type: "commit";
      responseId: string;
      userText: string | null;
      /** "full" = record the whole generated reply as heard (what a naive assistant does). */
      record: "spoken" | "full";
      interrupted: boolean;
    }
  | { type: "metric"; name: MetricName; value?: number; detail?: string };

export type MetricName =
  | "eot_latency"
  | "eot_reverted"
  | "barge_start"
  | "barge_confirmed"
  | "false_barge"
  | "merge_type"
  | "turn_committed"
  | "classifier_decided"
  | "long_turn_hold"
  | "check_in";

export type TurnBuffer = {
  id: number;
  final: string;
  interim: string;
  startedAt: number;
  lastVoiceEnd: number | null;
  /** Check-ins already spoken during this turn (we ask each question once, at most 3 cues per turn). */
  cuesUsed?: string[];
};

export type ReplyInfo = {
  id: string;
  userText: string;
  /** null = continuation of the previous assistant turn (after a backchannel). */
  commitUserText: string | null;
  held: boolean;
  audioStarted: boolean;
  /** Mode used when this reply is committed after an interruption. */
};

export type BargeInfo = {
  startedAt: number;
  confirmed: boolean;
  final: string;
  interim: string;
  lastVoiceEnd: number | null;
};

export type Ctx = {
  mode: Mode;
  bargeTrigger: BargeTrigger;
  seq: number;
  voiceActive: boolean;
  turn: TurnBuffer;
  pause: {
    id: number;
    startedAt: number;
    score: number;
    waitMs: number;
    /** Long turn: the user has been explaining something; we hold the floor instead of answering on a timeout. */
    long?: boolean;
    /** Holding: no automatic answer; only a hand-over, a confident classifier or the hold cap ends the turn. */
    hold?: boolean;
    checkIns?: number;
    /** Trailed off mid-sentence (vs. paused after a complete-sounding sentence). */
    midThought?: boolean;
    /** Plain statement: on timeout, hold the floor instead of answering (unless the classifier said complete). */
    narrative?: boolean;
  } | null;
  /** A holding cue currently being spoken. */
  cue: { id: string; text: string } | null;
  reply: ReplyInfo | null;
  barge: BargeInfo | null;
  recovering: { mergeId: string; interruptionText: string } | null;
  /** Last ~2 chunks of assistant speech, for echo detection. */
  recentSpeech: string;
  lastAssistantText: string | null;
  lastPlaybackEnd: number;
};

export type Transition = { state: ConvState; ctx: Ctx; effects: Effect[]; note?: string };

export type InterruptionTag = InterruptionType;
