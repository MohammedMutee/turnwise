import { describe, expect, it } from "vitest";
import { decideBarge, isEcho } from "../core/bargeIn";
import { SentenceChunker } from "../core/chunker";
import { SpokenTracker } from "../core/spokenTracker";
import { initialCtx, transition } from "../core/stateMachine";
import { EOT, evaluateTurn } from "../core/turnDetector";
import type { ConvEvent, ConvState, Ctx, Effect } from "../core/types";

// ------------------------------------------------------------------ turn detector

describe("turn detector", () => {
  const ev = (text: string, lastAssistantText: string | null = null) =>
    evaluateTurn(text, { mode: "aware", sttFinal: true, lastAssistantText });

  it.each([
    "book me a cab to the",
    "remind me to um",
    "so basically what I want is",
    "book me a cab and",
    "I want to go from the",
    "mujhe airport ke",
  ])("waits long on an unfinished turn: %s", (text) => {
    expect(ev(text).waitMs).toBe(EOT.longWaitMs);
  });

  it.each([
    "book me a cab to the airport",
    "remind me to call the electrician tomorrow at 10",
    "what's the weather in Mumbai",
    "set a reminder for 6 pm to call mom",
  ])("commits quickly on a complete turn: %s", (text) => {
    expect(ev(text).waitMs).toBe(EOT.shortWaitMs);
  });

  it("treats a bare intent with no destination as ambiguous (asks the classifier)", () => {
    const r = ev("book me a cab");
    expect(r.ambiguous).toBe(true);
    expect(r.waitMs).toBe(EOT.mediumWaitMs);
  });

  it("short answers to a question are complete", () => {
    expect(ev("5 pm", "What time should I remind you?").waitMs).toBe(EOT.shortWaitMs);
    expect(ev("5 pm").waitMs).not.toBe(EOT.shortWaitMs);
  });

  it("naive mode always waits a fixed 700 ms", () => {
    expect(evaluateTurn("book me a cab to the", { mode: "naive", sttFinal: true, lastAssistantText: null }).waitMs).toBe(700);
  });
});

// ------------------------------------------------------------------ barge-in decisions

describe("barge-in decision", () => {
  const speech = "Sure, booking a Prime Sedan to the airport from your current location.";
  const d = (text: string, voiceActive: boolean, phase: "early" | "window" | "max" = "early") =>
    decideBarge({ text, voiceActive, recentSpeech: speech, phase }).action;

  it("confirms immediately on an interruption cue", () => expect(d("wait", true)).toBe("confirm"));
  it("confirms on two content words", () => expect(d("make that", true)).toBe("confirm"));
  it("resumes on a finished backchannel", () => expect(d("uh-huh", false)).toBe("resume"));
  it("resumes on echo of our own speech", () => {
    expect(isEcho("booking a prime sedan", speech)).toBe(true);
    expect(d("booking a prime sedan to the airport", false)).toBe("resume");
  });
  it("waits while there are no words yet, resumes at max if the voice stopped", () => {
    expect(d("", true, "window")).toBe("wait");
    expect(d("", false, "max")).toBe("resume");
    expect(d("", true, "max")).toBe("confirm");
  });
  it("Hinglish cue", () => expect(d("nahi", true)).toBe("confirm"));
});

// ------------------------------------------------------------------ chunker

describe("sentence chunker", () => {
  it("splits on sentence ends but not inside abbreviations or decimals", () => {
    const c = new SentenceChunker();
    const out = [...c.push("Dr. Rao charges Rs. 2.5 lakh. That's a lot! Should "), ...c.push("I book it?"), ...c.flush()];
    expect(out).toEqual(["Dr. Rao charges Rs. 2.5 lakh.", "That's a lot!", "Should I book it?"]);
  });
  it("emits an early first chunk at a comma when the first sentence is long", () => {
    const c = new SentenceChunker();
    const long = "Sure, I can book that for you right away from your current location to the airport terminal two, and it will arrive soon.";
    const out = c.push(long);
    expect(out[0].length).toBeLessThan(long.length);
    expect(out[0].endsWith(",")).toBe(true);
  });
});

// ------------------------------------------------------------------ spoken tracker

describe("spoken tracker", () => {
  it("uses word boundaries when available", () => {
    const t = new SpokenTracker();
    t.add("a", "Sure, booking a cab to the airport.");
    t.add("b", "It arrives in six minutes.");
    t.onStart("a", 0);
    t.onBoundary("a", 22); // "to"
    t.cut(1000);
    const s = t.snapshot(1000);
    expect(s.spoken).toBe("Sure, booking a cab to");
    expect(s.unspoken).toBe("the airport. It arrives in six minutes.");
    expect(s.approx).toBe(false);
  });

  it("estimates from time without boundaries and excludes paused time", () => {
    const t = new SpokenTracker(10); // 10 chars/s
    t.add("a", "abcde fghij klmno pqrst");
    t.onStart("a", 0);
    t.onPause(1000); // ~10 chars heard
    t.cut(5000); // paused time must not count
    const s = t.snapshot(5000);
    expect(s.spoken).toBe("abcde");
    expect(s.approx).toBe(true);
  });
});

// ------------------------------------------------------------------ state machine

function run(events: ConvEvent[], start: ConvState = "IDLE", ctx: Ctx = initialCtx("aware")) {
  let state = start;
  let c = ctx;
  const effects: Effect[] = [];
  const states: ConvState[] = [state];
  for (const e of events) {
    const tr = transition(state, c, e);
    state = tr.state;
    c = tr.ctx;
    effects.push(...tr.effects);
    if (states.at(-1) !== state) states.push(state);
  }
  return { state, ctx: c, effects, states };
}

describe("state machine", () => {
  const say = (t: number, text: string): ConvEvent[] => [
    { type: "VOICE_START", t },
    { type: "STT", t: t + 100, text, final: false },
    { type: "VOICE_END", t: t + 500 },
    { type: "STT", t: t + 600, text, final: true },
  ];

  it("normal turn: IDLE → USER_SPEAKING → PAUSE_DETECTED → THINKING → ASSISTANT_SPEAKING → IDLE", () => {
    const a = run([...say(0, "book me a cab to the airport"), { type: "TIMER", t: 1100, name: "eot" }]);
    expect(a.states).toEqual(["IDLE", "USER_SPEAKING", "PAUSE_DETECTED", "THINKING"]);
    const reply = a.ctx.reply!;
    expect(a.effects.some((e) => e.type === "startReply" && e.hold)).toBe(true); // speculative
    expect(a.effects.some((e) => e.type === "releaseReply" && e.responseId === reply.id)).toBe(true);
    const b = run(
      [
        { type: "REPLY_AUDIO_START", t: 1500, responseId: reply.id },
        { type: "PLAYBACK_DONE", t: 4000, responseId: reply.id },
      ],
      a.state,
      a.ctx,
    );
    expect(b.states).toEqual(["THINKING", "ASSISTANT_SPEAKING", "IDLE"]);
    expect(b.effects).toContainEqual(expect.objectContaining({ type: "commit", responseId: reply.id, record: "spoken", interrupted: false }));
    expect(b.effects).toContainEqual(expect.objectContaining({ type: "metric", name: "eot_latency", value: 1000 }));
  });

  it("pause then resume keeps it one turn and aborts the speculative reply", () => {
    const a = run([...say(0, "book me a cab to the airport")]);
    const spec = a.ctx.reply!.id;
    const b = run([{ type: "VOICE_START", t: 800 }], a.state, a.ctx);
    expect(b.state).toBe("USER_SPEAKING");
    expect(b.effects).toContainEqual({ type: "abortReply", responseId: spec });
    expect(b.effects).toContainEqual({ type: "clearTimer", name: "eot" });
  });

  it("voice during THINKING reverts to USER_SPEAKING (not an interruption)", () => {
    const a = run([...say(0, "book me a cab to the airport"), { type: "TIMER", t: 1100, name: "eot" }]);
    const b = run([{ type: "VOICE_START", t: 1200 }], a.state, a.ctx);
    expect(b.state).toBe("USER_SPEAKING");
    expect(b.effects).toContainEqual(expect.objectContaining({ type: "metric", name: "eot_reverted" }));
  });

  function speaking() {
    const a = run([...say(0, "book me a cab to the airport"), { type: "TIMER", t: 1100, name: "eot" }]);
    const id = a.ctx.reply!.id;
    return run(
      [
        { type: "REPLY_AUDIO_START", t: 1500, responseId: id },
        { type: "TTS_CHUNK_START", t: 1500, responseId: id, text: "Sure, booking a Prime Sedan to the airport." },
      ],
      a.state,
      a.ctx,
    );
  }

  it("barge-in pauses first (effect #1 is pauseSpeech), then confirms on words", () => {
    const s = speaking();
    const a = run([{ type: "VOICE_START", t: 2000 }], s.state, s.ctx);
    expect(a.state).toBe("INTERRUPTED");
    expect(a.effects.find((e) => e.type !== "metric")).toEqual({ type: "pauseSpeech", since: 2000 });
    const b = run([{ type: "STT", t: 2150, text: "wait", final: false }], a.state, a.ctx);
    expect(b.effects).toContainEqual({ type: "cancelSpeech", since: null });
    expect(b.ctx.barge?.confirmed).toBe(true);
    const c = run(
      [
        { type: "STT", t: 2600, text: "wait make that the railway station", final: false },
        { type: "VOICE_END", t: 3000 },
        { type: "TIMER", t: 3450, name: "eot" },
      ],
      b.state,
      b.ctx,
    );
    expect(c.state).toBe("RECOVERING");
    expect(c.effects).toContainEqual(
      expect.objectContaining({ type: "requestMerge", previousUserTurn: "book me a cab to the airport", interruptionText: "wait make that the railway station" }),
    );
  });

  it("backchannel resumes the reply", () => {
    const s = speaking();
    const a = run(
      [
        { type: "VOICE_START", t: 2000 },
        { type: "STT", t: 2200, text: "mm-hmm", final: false },
        { type: "VOICE_END", t: 2300 },
      ],
      s.state,
      s.ctx,
    );
    expect(a.state).toBe("ASSISTANT_SPEAKING");
    expect(a.effects).toContainEqual({ type: "resumeSpeech" });
    expect(a.effects).toContainEqual(expect.objectContaining({ type: "metric", name: "false_barge", detail: "backchannel" }));
  });

  it("noise with no words resumes at the max window", () => {
    const s = speaking();
    const a = run(
      [
        { type: "VOICE_START", t: 2000 },
        { type: "VOICE_END", t: 2100 },
        { type: "TIMER", t: 2350, name: "bargeConfirm" },
        { type: "TIMER", t: 3000, name: "bargeMax" },
      ],
      s.state,
      s.ctx,
    );
    expect(a.state).toBe("ASSISTANT_SPEAKING");
  });

  it("merge result starts the follow-up reply with the merge context", () => {
    const s = speaking();
    const merged = run(
      [
        { type: "VOICE_START", t: 2000 },
        { type: "STT", t: 2150, text: "wait make that the railway station", final: true },
        { type: "VOICE_END", t: 2500 },
        { type: "TIMER", t: 3000, name: "eot" },
      ],
      s.state,
      s.ctx,
    );
    const mergeId = merged.ctx.recovering!.mergeId;
    const result = {
      interruption_type: "correction" as const,
      confidence: 0.9,
      slot_updates: [],
      carry_over: [],
      task_change: null,
      unspoken_handling: "drop" as const,
      needs_clarification: null,
      acknowledgement: "Got it.",
      needs_reply: true,
      reply_directive: "",
    };
    const r = run([{ type: "MERGE_RESULT", t: 3300, mergeId, result }], merged.state, merged.ctx);
    expect(r.state).toBe("THINKING");
    expect(r.effects).toContainEqual(expect.objectContaining({ type: "startReply", userText: "wait make that the railway station", merge: { result, interruptionText: "wait make that the railway station" } }));
  });

  it("naive mode cancels instantly and treats the interruption as a new request", () => {
    const n = initialCtx("naive");
    const a = run([...say(0, "book me a cab to the airport"), { type: "TIMER", t: 1200, name: "eot" }], "IDLE", n);
    const id = a.ctx.reply!.id;
    const b = run(
      [
        { type: "REPLY_AUDIO_START", t: 1500, responseId: id },
        { type: "VOICE_START", t: 2000 },
        { type: "STT", t: 2100, text: "make that the railway station", final: true },
        { type: "VOICE_END", t: 2400 },
        { type: "TIMER", t: 3100, name: "eot" },
      ],
      a.state,
      a.ctx,
    );
    expect(b.effects).toContainEqual({ type: "cancelSpeech", since: 2000 });
    expect(b.effects).toContainEqual(expect.objectContaining({ type: "commit", responseId: id, record: "full" }));
    expect(b.effects).toContainEqual(expect.objectContaining({ type: "startReply", userText: "make that the railway station" }));
    expect(b.effects.some((e) => e.type === "requestMerge")).toBe(false);
  });

  it("speaker mode (stt trigger) ignores VAD and echo, barges on real words", () => {
    const s = speaking();
    s.ctx.bargeTrigger = "stt";
    const a = run(
      [
        { type: "VOICE_START", t: 2000 },
        { type: "STT", t: 2300, text: "booking a prime sedan", final: false },
      ],
      s.state,
      s.ctx,
    );
    expect(a.state).toBe("ASSISTANT_SPEAKING");
    const b = run([{ type: "STT", t: 2600, text: "stop stop", final: false }], a.state, a.ctx);
    expect(b.state).toBe("INTERRUPTED");
    expect(b.ctx.barge?.confirmed).toBe(true);
  });

  it("ignores events that do not apply to the current state", () => {
    const a = run([{ type: "PLAYBACK_DONE", t: 0, responseId: "x" }, { type: "TIMER", t: 0, name: "bargeMax" }]);
    expect(a.state).toBe("IDLE");
    expect(a.effects).toEqual([]);
  });
});
