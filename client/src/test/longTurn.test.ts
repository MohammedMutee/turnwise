/**
 * Long turns: someone explaining something complex for 5 to 15 minutes, stopping for 10 to 30 s
 * to think, sometimes mid-sentence, sometimes after a complete sentence.
 *
 * Requirements under test:
 *  1. The assistant never takes the turn during a thinking gap (no premature reply).
 *  2. It never loses context: every fragment the user spoke reaches the LLM in the final request.
 *  3. It still answers promptly once the user actually hands the turn over.
 *  4. It never hangs forever, and an unfinished turn that times out keeps its context.
 */
import { describe, expect, it } from "vitest";
import type { Mode, RespondRequest } from "@wf/shared";
import { initialCtx, transition } from "../core/stateMachine";
import { LONG } from "../core/turnDetector";
import type { ConvEvent, ConvState, Ctx, Effect } from "../core/types";
import { FakeApi } from "../io/fakeApi";
import { SimulatedUser } from "../io/input";
import { VirtualScheduler } from "../io/scheduler";
import { SimulatedTts } from "../io/tts";
import { Orchestrator } from "../orchestrator/Orchestrator";
import { buildMonologue, norm, type Monologue, type MonologueOptions } from "../scenarios/monologue";

const MS_PER_WORD = 280;

type Run = {
  orch: Orchestrator;
  api: FakeApi;
  sched: VirtualScheduler;
  /** Times the assistant started a real reply (not a check-in) while the user was still mid-monologue. */
  premature: number;
  replies: RespondRequest[];
  checkIns: string[];
  classifierCalls: number;
};

async function speak(m: Pick<Monologue, "script" | "totalMs">, mode: Mode = "aware", opts: { afterMs?: number; then?: string; thenAfterMs?: number } = {}): Promise<Run> {
  const sched = new VirtualScheduler();
  const api = new FakeApi(sched);
  const orch = new Orchestrator({ sched, api, tts: new SimulatedTts(sched) }, { mode });
  await orch.init();
  const user = new SimulatedUser(sched, orch, MS_PER_WORD);
  let saying = true;
  let premature = 0;
  let last: ConvState = "IDLE";
  orch.subscribe(() => {
    const st = orch.getSnapshot().state;
    if (st === "ASSISTANT_SPEAKING" && last !== "ASSISTANT_SPEAKING" && saying) premature++;
    last = st;
  });
  let done = false;
  void (async () => {
    await user.say(m.script);
    saying = false;
    await new Promise<void>((r) => sched.setTimeout(r, opts.afterMs ?? 20_000));
    if (opts.then) {
      saying = true;
      await user.say(opts.then);
      saying = false;
      await new Promise<void>((r) => sched.setTimeout(r, opts.thenAfterMs ?? 20_000));
    }
    done = true;
  })();
  // 15 minutes of virtual time runs in well under a second of real time.
  for (let i = 0; i < 20_000 && !done; i++) await sched.advance(250);
  // Let any reply finish playing (and be committed) before judging.
  for (let i = 0; i < 600 && orch.getSnapshot().state !== "IDLE"; i++) await sched.advance(250);
  const snap = orch.getSnapshot();
  return {
    orch,
    api,
    sched,
    premature,
    replies: api.calls.filter((c) => c.kind === "respond").map((c) => c.body as RespondRequest),
    checkIns: snap.transcript.filter((t) => t.status === "cue").map((t) => t.text),
    classifierCalls: api.calls.filter((c) => c.kind === "classify").length,
  };
}

/** Everything the LLM has seen for this session: committed history + the last request. */
function llmContext(run: Run) {
  const s = [...run.api.sessions.values()][0];
  const history = s.history.filter((h) => h.role === "user").map((h) => h.content);
  const last = run.replies.at(-1);
  return norm([...history, last?.userText ?? "", last?.merge?.previousUserTurn ?? ""].join(" "));
}

function missingFragments(run: Run, fragments: string[]) {
  const ctx = llmContext(run);
  return fragments.filter((f) => !ctx.includes(norm(f)));
}

function nonSpeculativeReplies(run: Run) {
  // Replies that were actually played (committed), not speculative ones aborted during a pause.
  const s = [...run.api.sessions.values()][0];
  return s.history.filter((h) => h.role === "assistant").length;
}

const base: MonologueOptions = {
  seed: 1,
  targetMs: 5 * 60_000,
  msPerWord: MS_PER_WORD,
  thinkingGaps: [10_000, 15_000, 30_000, 12_000, 25_000, 20_000],
  breath: [250, 900],
  ending: "question",
  announce: false,
};

describe("long monologues with thinking gaps (aware)", () => {
  it("5 minutes, six 10–30 s gaps (mid-sentence and after full sentences), ends with a question", async () => {
    const m = buildMonologue(base);
    expect(m.totalMs).toBeGreaterThan(5 * 60_000);
    expect(m.gaps.filter((g) => g.kind === "after-sentence").length).toBeGreaterThan(0);
    expect(m.gaps.filter((g) => g.kind === "mid-sentence").length).toBeGreaterThan(0);
    const run = await speak(m);
    expect(run.premature, "assistant replied during a thinking gap").toBe(0);
    expect(nonSpeculativeReplies(run)).toBe(1);
    expect(missingFragments(run, m.fragments)).toEqual([]);
    expect(run.checkIns.length).toBeGreaterThan(0);
    // Not naggy: at most 3 spoken check-ins for the whole turn, each question asked once.
    expect(run.checkIns.length).toBeLessThanOrEqual(LONG.maxCuesPerTurn);
    const asked = run.checkIns.filter((c) => c !== LONG.repeatCue);
    expect(new Set(asked).size).toBe(asked.length);
    // The classifier is not called at every breath.
    expect(run.classifierCalls).toBeLessThanOrEqual(m.gaps.length + 3);
  });

  it("answers within ~1.5 s once the user hands the turn over", async () => {
    const m = buildMonologue({ ...base, targetMs: 2 * 60_000 });
    const run = await speak(m);
    const s = run.orch.getSnapshot();
    expect(s.metrics.eotLatencies.at(-1)).toBeLessThan(1600);
    expect(run.premature).toBe(0);
  });

  it("15 minutes with 30 s gaps keeps every fragment", async () => {
    const m = buildMonologue({ ...base, seed: 7, targetMs: 15 * 60_000, thinkingGaps: [30_000, 30_000, 20_000, 30_000, 15_000, 30_000, 10_000, 30_000] });
    expect(m.totalMs).toBeGreaterThan(15 * 60_000);
    const run = await speak(m);
    expect(run.premature).toBe(0);
    expect(nonSpeculativeReplies(run)).toBe(1);
    expect(missingFragments(run, m.fragments)).toEqual([]);
  });

  it("ends on a plain statement: checks in instead of answering, then answers on 'yes go ahead'", async () => {
    const m = buildMonologue({ ...base, seed: 3, targetMs: 3 * 60_000, ending: "statement" });
    const run = await speak(m, "aware", { afterMs: 9000, then: "yes go ahead" });
    expect(run.premature).toBe(0);
    expect(run.checkIns).toContain("Should I go ahead, or is there more?");
    expect(nonSpeculativeReplies(run)).toBe(1);
    expect(missingFragments(run, m.fragments)).toEqual([]);
  });

  it("starts with 'let me explain…' and pauses early: holds from the very first pause", async () => {
    const m = buildMonologue({ ...base, seed: 11, targetMs: 90_000, announce: true, thinkingGaps: [12_000] });
    // Force a long gap right after the announcement sentence.
    const script = m.script.replace(/complicated\.\s*\[pause \d+\]/, "complicated. [pause 8000]");
    const run = await speak({ script, totalMs: m.totalMs + 8000 });
    expect(run.premature).toBe(0);
    expect(missingFragments(run, m.fragments)).toEqual([]);
  });

  it("trails off and never comes back: answers at the hold cap, with full context (never hangs)", async () => {
    const m = buildMonologue({ ...base, seed: 5, targetMs: 2 * 60_000, ending: "trailing", thinkingGaps: [15_000] });
    const run = await speak(m, "aware", { afterMs: LONG.holdCapMs + 15_000 });
    expect(nonSpeculativeReplies(run)).toBe(1);
    expect(missingFragments(run, m.fragments)).toEqual([]);
    expect(run.checkIns).toContain("Mm-hmm, take your time.");
  });

  it("user resumes after the assistant already answered: the next request still has the whole first explanation", async () => {
    const m = buildMonologue({ ...base, seed: 9, targetMs: 2 * 60_000 });
    const more = "And one more thing [pause 15000] the refunds are also delayed on weekends so what should we do about that?";
    const run = await speak(m, "aware", { afterMs: 30_000, then: more });
    expect(nonSpeculativeReplies(run)).toBe(2);
    expect(missingFragments(run, [...m.fragments, "And one more thing", "the refunds are also delayed on weekends"])).toEqual([]);
  });

  it("seeded fuzz: 25 random 2–6 minute monologues, gaps 8–30 s: zero premature replies, zero lost fragments", async () => {
    const failures: string[] = [];
    for (let seed = 100; seed < 125; seed++) {
      const r = (n: number) => ((seed * 9301 + n * 49297) % 233280) / 233280;
      const gaps = Array.from({ length: 3 + Math.floor(r(1) * 5) }, (_, k) => 8000 + Math.round(r(k + 2) * 22_000));
      const m = buildMonologue({
        ...base,
        seed,
        targetMs: (2 + r(9) * 4) * 60_000,
        thinkingGaps: gaps,
        breath: [200, 600 + Math.round(r(11) * 900)],
        ending: r(13) < 0.7 ? "question" : "statement",
        announce: r(15) < 0.3,
      });
      const run = await speak(m, "aware", { afterMs: 12_000, then: m.script.endsWith("moment.") ? "go ahead" : undefined });
      const lost = missingFragments(run, m.fragments);
      if (run.premature || lost.length || nonSpeculativeReplies(run) !== 1)
        failures.push(`seed ${seed}: premature=${run.premature} replies=${nonSpeculativeReplies(run)} lost=${lost.length}`);
    }
    expect(failures).toEqual([]);
  }, 60_000);
});

describe("naive baseline on the same 5-minute monologue (shows the problem)", () => {
  it("cuts in during the thinking gaps and splits the explanation into fragments", async () => {
    const m = buildMonologue(base);
    const run = await speak(m, "naive");
    expect(run.premature).toBeGreaterThanOrEqual(m.gaps.length);
    // Each fragment became its own "request": no single request had the whole explanation.
    const longest = Math.max(...run.replies.map((r) => r.userText.length));
    expect(longest).toBeLessThan(m.fragments.join(" ").length / 2);
  });
});

// ------------------------------------------------------------------ state-machine level

function run(events: ConvEvent[], start: ConvState, ctx: Ctx) {
  let state = start;
  let c = ctx;
  const effects: Effect[] = [];
  for (const e of events) {
    const tr = transition(state, c, e);
    state = tr.state;
    c = tr.ctx;
    effects.push(...tr.effects);
  }
  return { state, ctx: c, effects };
}

function longTurnPaused(lastWords: string) {
  const words = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
  return run(
    [
      { type: "VOICE_START", t: 0 },
      { type: "STT", t: 30_000, text: `${words} ${lastWords}`, final: true },
      { type: "VOICE_END", t: 30_000 },
    ],
    "IDLE",
    initialCtx("aware"),
  );
}

describe("long-turn policy (state machine)", () => {
  it("complete-looking sentence, no hand-over: holds, no reply, cap at 60 s, check-in at 6 s", () => {
    const a = longTurnPaused("and that is how the queue works.");
    expect(a.state).toBe("PAUSE_DETECTED");
    expect(a.ctx.pause?.hold).toBe(true);
    expect(a.effects.some((e) => e.type === "startReply")).toBe(false);
    expect(a.effects).toContainEqual({ type: "startTimer", name: "eot", at: 30_000 + LONG.holdCapMs });
    expect(a.effects).toContainEqual({ type: "startTimer", name: "checkIn", at: 36_000 });
    expect(a.effects).toContainEqual({ type: "startTimer", name: "classifyDelay", at: 31_500 });
  });

  it("hand-over cue: answers after 1.2 s and speculates", () => {
    const a = longTurnPaused("so what do you think we should do");
    expect(a.ctx.pause?.hold).toBe(false);
    expect(a.effects).toContainEqual({ type: "startTimer", name: "eot", at: 31_200 });
    expect(a.effects.some((e) => e.type === "startReply" && e.hold)).toBe(true);
  });

  it("classifier can veto a hand-over (reported speech the heuristics missed)", () => {
    const a = longTurnPaused("so what do you think we should do");
    const b = run([{ type: "CLASSIFY_RESULT", t: 30_300, turnId: a.ctx.pause!.id, p: 0.2, complete: false }], a.state, a.ctx);
    expect(b.ctx.pause?.hold).toBe(true);
    expect(b.effects).toContainEqual(expect.objectContaining({ type: "abortReply" }));
    expect(b.effects).toContainEqual({ type: "startTimer", name: "eot", at: 30_000 + LONG.holdCapMs });
  });

  it("reported speech is not a hand-over", () => {
    const a = longTurnPaused("and then I asked him can you check the logs");
    expect(a.ctx.pause?.hold).toBe(true);
  });

  it("check-in speaks a cue but keeps the turn open; user resuming stops the cue and continues the same turn", () => {
    const a = longTurnPaused("and that is how the queue works.");
    const b = run([{ type: "TIMER", t: 36_000, name: "checkIn" }], a.state, a.ctx);
    expect(b.state).toBe("PAUSE_DETECTED");
    expect(b.effects).toContainEqual(expect.objectContaining({ type: "speakCue", text: "Should I go ahead, or is there more?" }));
    const c = run([{ type: "VOICE_START", t: 37_000 }, { type: "STT", t: 37_500, text: "the next problem", final: true }], b.state, b.ctx);
    expect(c.state).toBe("USER_SPEAKING");
    expect(c.effects).toContainEqual({ type: "stopCue" });
    expect(c.ctx.turn.final).toMatch(/word0 .* queue works\. the next problem$/);
  });

  it("speakers mode: our own check-in heard by the mic does not end the hold", () => {
    const a = longTurnPaused("and that is how the queue works.");
    a.ctx.bargeTrigger = "stt";
    const b = run(
      [
        { type: "TIMER", t: 36_000, name: "checkIn" },
        { type: "VOICE_START", t: 36_100 },
        { type: "STT", t: 36_600, text: "should I go ahead or is there more", final: false },
      ],
      a.state,
      a.ctx,
    );
    expect(b.state).toBe("PAUSE_DETECTED");
    expect(b.ctx.turn.final).not.toMatch(/should i go ahead/i);
  });

  it("a long interruption becomes a continuation of the original turn (not a short merge)", () => {
    let s = run(
      [
        { type: "VOICE_START", t: 0 },
        { type: "STT", t: 1000, text: "book me a cab", final: true },
        { type: "VOICE_END", t: 1000 },
        { type: "TIMER", t: 1900, name: "eot" },
      ],
      "IDLE",
      initialCtx("aware"),
    );
    const id = s.ctx.reply!.id;
    s = run([{ type: "REPLY_AUDIO_START", t: 2500, responseId: id }, { type: "VOICE_START", t: 3000 }, { type: "STT", t: 3200, text: "wait let me explain", final: false }], s.state, s.ctx);
    expect(s.ctx.barge?.confirmed).toBe(true);
    const words = Array.from({ length: 60 }, (_, i) => `w${i}`).join(" ");
    s = run([{ type: "STT", t: 30_000, text: `wait let me explain ${words}`, final: true }, { type: "VOICE_END", t: 30_000 }], s.state, s.ctx);
    expect(s.state).toBe("PAUSE_DETECTED");
    expect(s.ctx.pause?.long).toBe(true);
    expect(s.ctx.turn.final).toMatch(/^book me a cab wait let me explain w0/);
    expect(s.effects.some((e) => e.type === "requestMerge")).toBe(false);
  });
});
