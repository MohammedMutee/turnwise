/**
 * The conversation state machine. Pure: transition(state, ctx, event) -> { state, ctx, effects }.
 * No timers, audio or network here: those are effects the Orchestrator executes.
 *
 *   IDLE -> USER_SPEAKING -> PAUSE_DETECTED -> THINKING -> ASSISTANT_SPEAKING -> IDLE
 *                 ^               |               |               |
 *                 +--- resumes ---+---------------+          voice onset
 *                                                                 v
 *                         RECOVERING <-- interruption ends -- INTERRUPTED -- echo/backchannel --> ASSISTANT_SPEAKING
 */
import type { Mode } from "@wf/shared";
import { decideBarge, isEcho, BARGE, type BargeDecision } from "./bargeIn";
import { wordCount } from "@wf/shared";
import { EOT, LONG, evaluateTurn, isLongTurn, type TurnEvaluation } from "./turnDetector";
import type { BargeTrigger, ConvEvent, ConvState, Ctx, Effect, Transition } from "./types";

export function initialCtx(mode: Mode = "aware", bargeTrigger: BargeTrigger = "vad"): Ctx {
  return {
    mode,
    bargeTrigger,
    seq: 0,
    voiceActive: false,
    turn: { id: 0, final: "", interim: "", startedAt: 0, lastVoiceEnd: null },
    pause: null,
    reply: null,
    barge: null,
    recovering: null,
    recentSpeech: "",
    cue: null,
    lastAssistantText: null,
    lastPlaybackEnd: -Infinity,
  };
}

export const joinText = (final: string, interim: string) => `${final} ${interim}`.replace(/\s+/g, " ").trim();
export const turnText = (ctx: Ctx) => joinText(ctx.turn.final, ctx.turn.interim);
export const bargeText = (ctx: Ctx) => (ctx.barge ? joinText(ctx.barge.final, ctx.barge.interim) : "");

function appendStt(buf: { final: string; interim: string }, text: string, final: boolean) {
  if (final) {
    buf.final = joinText(buf.final, text);
    buf.interim = "";
  } else {
    buf.interim = text;
  }
}

class Builder {
  effects: Effect[] = [];
  note?: string;
  constructor(public state: ConvState, public ctx: Ctx) {}
  fx(...e: Effect[]) {
    this.effects.push(...e);
    return this;
  }
  go(state: ConvState, note?: string) {
    this.state = state;
    if (note) this.note = note;
    return this;
  }
  done(): Transition {
    return { state: this.state, ctx: this.ctx, effects: this.effects, note: this.note };
  }
  nextId(prefix: string) {
    this.ctx.seq += 1;
    return `${prefix}${this.ctx.seq}`;
  }
  newTurn(t: number) {
    this.ctx.seq += 1;
    this.ctx.turn = { id: this.ctx.seq, final: "", interim: "", startedAt: t, lastVoiceEnd: null };
    this.ctx.pause = null;
  }
}

// ------------------------------------------------------------------ pause / end-of-turn

function startPause(b: Builder, t: number) {
  const c = b.ctx;
  const text = turnText(c);
  if (!text) {
    // Voice without words yet (STT lags). Wait with a medium timeout; STT will re-evaluate.
    c.seq += 1;
    c.pause = { id: c.seq, startedAt: t, score: 0.5, waitMs: EOT.mediumWaitMs };
    b.fx({ type: "startTimer", name: "eot", at: t + EOT.mediumWaitMs });
    return b.go("PAUSE_DETECTED");
  }
  const ev = evaluateTurn(text, { mode: c.mode, sttFinal: !c.turn.interim, lastAssistantText: c.lastAssistantText });
  c.seq += 1;
  const dur = t - c.turn.startedAt;
  const words = wordCount(text);
  if (c.mode === "aware" && (isLongTurn(dur, words) || ev.features.announcesMore)) return startLongPause(b, t, text, ev);
  c.pause = { id: c.seq, startedAt: t, score: ev.score, waitMs: ev.waitMs, narrative: c.mode === "aware" && ev.features.narrative };
  b.fx({ type: "startTimer", name: "eot", at: t + ev.waitMs });
  if (c.mode === "aware") {
    if (ev.ambiguous) b.fx(classifyFx(c, text, ev.score, t));
    if (ev.score >= EOT.speculateScore && !ev.features.narrative) speculate(b, text);
  }
  return b.go("PAUSE_DETECTED");
}

function classifyFx(c: Ctx, text: string, score: number, t: number): Effect {
  return {
    type: "classify",
    turnId: c.pause?.id ?? c.seq,
    text,
    heuristicScore: score,
    silenceMs: c.pause ? t - c.pause.startedAt : 0,
    turnDurationMs: t - c.turn.startedAt,
    wordCount: wordCount(text),
  };
}

// ------------------------------------------------------------------ long turns: hold the floor

/**
 * The user has been talking for a while (explaining something). A silence here is usually thinking.
 * Never answer on a plain timeout: answer on a hand-over cue (the classifier can veto it), on a confident
 * classifier, or at the hold cap. Meanwhile speak short check-ins that do NOT end the user's turn.
 */
function startLongPause(b: Builder, t: number, text: string, ev: TurnEvaluation) {
  const c = b.ctx;
  const midThought = ev.features.trailingIncomplete || ev.features.selfRepair || ev.features.announcesMore;
  c.pause = { id: c.seq, startedAt: t, score: ev.score, waitMs: 0, long: true, hold: true, checkIns: 0, midThought };
  if (ev.features.handoffCue && !midThought) {
    enterHandoff(b, t, text);
    b.note = "long turn ended with a hand-over cue";
  } else {
    enterHold(b, t);
    b.note = `long turn (${Math.round((t - c.turn.startedAt) / 1000)} s, ${wordCount(text)} words): holding the floor${midThought ? ", trailed off mid-sentence" : ""}`;
  }
  return b.go("PAUSE_DETECTED");
}

function enterHandoff(b: Builder, t: number, text: string) {
  const p = b.ctx.pause!;
  p.hold = false;
  p.waitMs = LONG.handoffWaitMs;
  b.fx({ type: "clearTimer", name: "checkIn" }, { type: "clearTimer", name: "classifyDelay" });
  b.fx({ type: "startTimer", name: "eot", at: Math.max(t, p.startedAt + LONG.handoffWaitMs) });
  b.fx(classifyFx(b.ctx, text, p.score, t));
  speculate(b, text);
}

function enterHold(b: Builder, t: number) {
  const c = b.ctx;
  const p = c.pause!;
  p.hold = true;
  p.waitMs = LONG.holdCapMs;
  b.fx({ type: "metric", name: "long_turn_hold" });
  b.fx({ type: "startTimer", name: "eot", at: p.startedAt + LONG.holdCapMs });
  if (!p.midThought) b.fx({ type: "startTimer", name: "classifyDelay", at: Math.max(t, p.startedAt + LONG.classifyDelayMs) });
  if (c.reply?.held) {
    b.fx({ type: "abortReply", responseId: c.reply.id });
    c.reply = null;
  }
  scheduleCheckIn(b);
}

function scheduleCheckIn(b: Builder) {
  const p = b.ctx.pause;
  if (!p?.long || !p.hold) return;
  const list = p.midThought ? LONG.checkInsMidThought : LONG.checkInsComplete;
  const next = list[p.checkIns ?? 0];
  if (next) b.fx({ type: "startTimer", name: "checkIn", at: p.startedAt + next[0] });
}

function stopCue(b: Builder) {
  if (!b.ctx.cue) return;
  b.ctx.cue = null;
  b.fx({ type: "stopCue" });
}

function clearHoldTimers(b: Builder) {
  b.fx({ type: "clearTimer", name: "checkIn" }, { type: "clearTimer", name: "classifyDelay" });
  stopCue(b);
}

function speculate(b: Builder, text: string) {
  const c = b.ctx;
  if (c.reply && c.reply.userText === text) return;
  if (c.reply) b.fx({ type: "abortReply", responseId: c.reply.id });
  const id = b.nextId("r");
  c.reply = { id, userText: text, commitUserText: text, held: true, audioStarted: false };
  b.fx({ type: "startReply", responseId: id, userText: text, hold: true });
}

function reevaluatePause(b: Builder, t: number) {
  const c = b.ctx;
  if (!c.pause) return;
  const text = turnText(c);
  const ev = evaluateTurn(text, { mode: c.mode, sttFinal: !c.turn.interim, lastAssistantText: c.lastAssistantText });
  c.pause.score = ev.score;
  if (c.pause.long) {
    // Late STT text can add or remove a hand-over cue; switch policy accordingly.
    const midThought = ev.features.trailingIncomplete || ev.features.selfRepair || ev.features.announcesMore;
    if (ev.features.handoffCue && !midThought && c.pause.hold) enterHandoff(b, t, text);
    else if ((!ev.features.handoffCue || midThought) && !c.pause.hold) {
      c.pause.midThought = midThought;
      enterHold(b, t);
    }
    return;
  }
  c.pause.narrative = c.mode === "aware" && ev.features.narrative;
  if (ev.waitMs !== c.pause.waitMs) {
    c.pause.waitMs = ev.waitMs;
    b.fx({ type: "startTimer", name: "eot", at: Math.max(t, c.pause.startedAt + ev.waitMs) });
  }
  if (c.mode === "aware") {
    if (c.reply && c.reply.userText !== text) {
      b.fx({ type: "abortReply", responseId: c.reply.id });
      c.reply = null;
    }
    if (ev.score >= EOT.speculateScore && !ev.features.narrative) speculate(b, text);
  }
}

function takeTurn(b: Builder, t: number) {
  const c = b.ctx;
  const text = turnText(c);
  b.fx({ type: "clearTimer", name: "eot" });
  clearHoldTimers(b);
  c.pause = null;
  if (!text) {
    if (c.reply) b.fx({ type: "abortReply", responseId: c.reply.id });
    c.reply = null;
    return b.go("IDLE", "silence without words");
  }
  if (c.reply && c.reply.userText === text) {
    c.reply.held = false;
    b.fx({ type: "releaseReply", responseId: c.reply.id });
  } else {
    if (c.reply) b.fx({ type: "abortReply", responseId: c.reply.id });
    const id = b.nextId("r");
    c.reply = { id, userText: text, commitUserText: text, held: false, audioStarted: false };
    b.fx({ type: "startReply", responseId: id, userText: text, hold: false });
  }
  return b.go("THINKING");
}

// ------------------------------------------------------------------ barge-in

function beginBarge(b: Builder, t: number, confirmed: boolean) {
  const c = b.ctx;
  c.barge = { startedAt: t, confirmed, final: "", interim: "", lastVoiceEnd: null };
  b.fx({ type: "metric", name: "barge_start" });
  if (confirmed) {
    b.fx({ type: "cancelSpeech", since: t });
    if (c.reply) b.fx({ type: "abortReply", responseId: c.reply.id });
  } else {
    b.fx(
      { type: "pauseSpeech", since: t },
      { type: "startTimer", name: "bargeConfirm", at: t + BARGE.confirmWindowMs },
      { type: "startTimer", name: "bargeMax", at: t + BARGE.maxWindowMs },
    );
  }
  return b.go("INTERRUPTED");
}

function applyBargeDecision(b: Builder, t: number, d: BargeDecision) {
  const c = b.ctx;
  if (!c.barge || c.barge.confirmed || d.action === "wait") return b;
  b.fx({ type: "clearTimer", name: "bargeConfirm" }, { type: "clearTimer", name: "bargeMax" });
  if (d.action === "resume") {
    c.barge = null;
    b.fx({ type: "resumeSpeech" }, { type: "metric", name: "false_barge", detail: d.reason });
    return b.go("ASSISTANT_SPEAKING", `resumed: ${d.reason}`);
  }
  c.barge.confirmed = true;
  b.fx({ type: "cancelSpeech", since: null }, { type: "metric", name: "barge_confirmed", value: t - c.barge.startedAt, detail: d.reason });
  if (c.reply) b.fx({ type: "abortReply", responseId: c.reply.id });
  b.note = `interruption confirmed: ${d.reason}`;
  if (!c.voiceActive) scheduleInterruptionEnd(b, t);
  return b;
}

function scheduleInterruptionEnd(b: Builder, t: number) {
  const c = b.ctx;
  const text = bargeText(c);
  if (c.mode === "aware" && c.barge?.confirmed && c.reply && text) {
    const dur = t - c.barge.startedAt;
    if (isLongTurn(dur, wordCount(text)) || evaluateTurn(text, { mode: c.mode, sttFinal: true, lastAssistantText: null }).features.announcesMore) {
      return continueTurnFromInterruption(b, t);
    }
  }
  const wait = text
    ? evaluateTurn(text, { mode: c.mode, sttFinal: !c.barge?.interim, lastAssistantText: null }).waitMs
    : EOT.mediumWaitMs;
  const from = c.barge?.lastVoiceEnd ?? t;
  b.fx({ type: "startTimer", name: "eot", at: Math.max(t, from + wait) });
}

/**
 * The "interruption" turned into a long explanation: it is really the user continuing their turn.
 * Fold it into the original turn (full text kept) and let the long-turn floor-holding decide when it ends.
 */
function continueTurnFromInterruption(b: Builder, t: number) {
  const c = b.ctx;
  const text = bargeText(c);
  const original = c.reply?.userText ?? turnText(c);
  c.turn.final = joinText(original, text);
  c.turn.interim = "";
  c.turn.lastVoiceEnd = c.barge?.lastVoiceEnd ?? t;
  c.barge = null;
  c.reply = null;
  b.fx({ type: "clearTimer", name: "eot" });
  b.note = "long interruption: continuing your original turn instead of merging";
  if (c.voiceActive) return b.go("USER_SPEAKING");
  return startPause(b, t);
}

function finishInterruption(b: Builder, t: number) {
  const c = b.ctx;
  const text = bargeText(c);
  const reply = c.reply;
  if (!reply) {
    c.barge = null;
    return b.go("IDLE");
  }
  if (!text) {
    b.fx({ type: "commit", responseId: reply.id, userText: reply.commitUserText, record: "spoken", interrupted: true });
    c.barge = null;
    c.reply = null;
    return b.go("IDLE", "interruption without words");
  }
  if (c.mode === "aware") {
    const mergeId = b.nextId("m");
    c.recovering = { mergeId, interruptionText: text };
    b.fx({ type: "requestMerge", mergeId, responseId: reply.id, previousUserTurn: reply.userText, interruptionText: text });
    return b.go("RECOVERING");
  }
  // Naive: assume the whole reply was heard, treat the interruption as a brand-new request.
  b.fx({ type: "commit", responseId: reply.id, userText: reply.commitUserText, record: "full", interrupted: false });
  const lastVoiceEnd = c.barge?.lastVoiceEnd ?? t;
  c.barge = null;
  b.newTurn(t);
  c.turn.final = text;
  c.turn.lastVoiceEnd = lastVoiceEnd;
  const id = b.nextId("r");
  c.reply = { id, userText: text, commitUserText: text, held: false, audioStarted: false };
  b.fx({ type: "startReply", responseId: id, userText: text, hold: false });
  return b.go("THINKING");
}

// ------------------------------------------------------------------ main transition

export function transition(state: ConvState, prev: Ctx, ev: ConvEvent): Transition {
  const ctx: Ctx = structuredClone(prev);
  const b = new Builder(state, ctx);
  const t = ev.t;

  // Global events.
  if (ev.type === "VOICE_START") ctx.voiceActive = true;
  if (ev.type === "VOICE_END") ctx.voiceActive = false;
  if (ev.type === "SET_MODE") {
    ctx.mode = ev.mode;
    ctx.bargeTrigger = ev.bargeTrigger;
    return b.done();
  }
  if (ev.type === "RESET") {
    if (ctx.reply) b.fx({ type: "abortReply", responseId: ctx.reply.id });
    b.fx(
      { type: "cancelSpeech", since: null },
      { type: "clearTimer", name: "eot" },
      { type: "clearTimer", name: "bargeConfirm" },
      { type: "clearTimer", name: "bargeMax" },
      { type: "clearTimer", name: "checkIn" },
      { type: "clearTimer", name: "classifyDelay" },
      { type: "stopCue" },
    );
    const fresh = initialCtx(ctx.mode, ctx.bargeTrigger);
    fresh.seq = ctx.seq;
    return { state: "IDLE", ctx: fresh, effects: b.effects, note: "reset" };
  }
  if (ev.type === "CUE_DONE") {
    if (ctx.cue?.id === ev.cueId) ctx.cue = null;
    return b.done();
  }
  if (ev.type === "TTS_CHUNK_START" && ctx.reply?.id === ev.responseId) {
    ctx.recentSpeech = `${ctx.recentSpeech.split(" ").slice(-25).join(" ")} ${ev.text}`.trim();
  }

  switch (state) {
    case "IDLE": {
      if (ev.type === "VOICE_START") {
        b.newTurn(t);
        return b.go("USER_SPEAKING").done();
      }
      if (ev.type === "STT" && ev.text.trim()) {
        if (t - ctx.lastPlaybackEnd < 2500 && isEcho(ev.text, ctx.recentSpeech)) return b.done(); // late echo of our reply
        b.newTurn(t);
        appendStt(ctx.turn, ev.text, ev.final);
        b.go("USER_SPEAKING");
        if (!ctx.voiceActive && ev.final) {
          ctx.turn.lastVoiceEnd = t;
          startPause(b, t);
        }
        return b.done();
      }
      return b.done();
    }

    case "USER_SPEAKING": {
      if (ev.type === "STT") {
        appendStt(ctx.turn, ev.text, ev.final);
        if (!ctx.voiceActive && ev.final) {
          ctx.turn.lastVoiceEnd = t;
          startPause(b, t);
        }
        return b.done();
      }
      if (ev.type === "VOICE_END") {
        ctx.turn.lastVoiceEnd = t;
        return startPause(b, t).done();
      }
      return b.done();
    }

    case "PAUSE_DETECTED": {
      // On speakers our own check-in can trip the VAD: rely on recognised words instead.
      if (ev.type === "VOICE_START" && ctx.cue && ctx.bargeTrigger === "stt") return b.done();
      if (ev.type === "STT" && ctx.cue && ev.text.trim()) {
        if (isEcho(ev.text, ctx.cue.text) || isBackchannelOnlyEcho(ev.text, ctx.cue.text)) return b.done();
        if (ctx.bargeTrigger === "stt") {
          // User started talking over the check-in: same turn continues.
          b.fx({ type: "clearTimer", name: "eot" });
          clearHoldTimers(b);
          if (ctx.reply) b.fx({ type: "abortReply", responseId: ctx.reply.id });
          ctx.reply = null;
          ctx.pause = null;
          appendStt(ctx.turn, ev.text, ev.final);
          return b.go("USER_SPEAKING", "user resumed (over the check-in)").done();
        }
      }
      if (ev.type === "TIMER" && ev.name === "checkIn" && ctx.pause?.long && ctx.pause.hold) {
        const p = ctx.pause;
        const list = p.midThought ? LONG.checkInsMidThought : LONG.checkInsComplete;
        const item = list[p.checkIns ?? 0];
        if (!item) return b.done();
        p.checkIns = (p.checkIns ?? 0) + 1;
        scheduleCheckIn(b);
        // Don't nag: each question once per turn, then a plain "Mm-hmm.", then silent holding.
        const used = ctx.turn.cuesUsed ?? [];
        if (used.length >= LONG.maxCuesPerTurn) return b.done();
        const text = used.includes(item[1]) ? LONG.repeatCue : item[1];
        ctx.turn.cuesUsed = [...used, text];
        const cueId = b.nextId("cue");
        ctx.cue = { id: cueId, text };
        b.fx({ type: "speakCue", cueId, text }, { type: "metric", name: "check_in", detail: text });
        return b.done();
      }
      if (ev.type === "TIMER" && ev.name === "classifyDelay" && ctx.pause?.long && ctx.pause.hold) {
        b.fx(classifyFx(ctx, turnText(ctx), ctx.pause.score, t));
        return b.done();
      }
      if (ev.type === "VOICE_START") {
        clearHoldTimers(b);
        b.fx({ type: "clearTimer", name: "eot" });
        if (ctx.reply) b.fx({ type: "abortReply", responseId: ctx.reply.id });
        ctx.reply = null;
        ctx.pause = null;
        return b.go("USER_SPEAKING", "user resumed").done();
      }
      if (ev.type === "STT") {
        appendStt(ctx.turn, ev.text, ev.final);
        reevaluatePause(b, t);
        return b.done();
      }
      if (ev.type === "TIMER" && ev.name === "eot" && ctx.mode === "aware" && ctx.pause && !ctx.pause.long && (ctx.pause.narrative || isMidThought(ctx))) {
        // A statement without a request, or a sentence left hanging ("...because the"), and the classifier
        // did not say "finished": the user is thinking or explaining. Never answer on a timeout here: hold.
        const mid = isMidThought(ctx);
        ctx.pause.long = true;
        ctx.pause.midThought = mid;
        ctx.pause.checkIns = 0;
        enterHold(b, t);
        b.note = mid ? "sentence left hanging: holding the floor" : "statement without a request: holding the floor instead of answering";
        return b.done();
      }
      if (ev.type === "TIMER" && ev.name === "eot") return takeTurn(b, t).done();
      if (ev.type === "CLASSIFY_RESULT" && ctx.pause && ev.turnId === ctx.pause.id && ctx.pause.long) {
        const p = ctx.pause;
        b.fx({ type: "metric", name: "classifier_decided", value: ev.p, detail: p.hold ? "long-hold" : "long-handoff" });
        if (!p.hold && ev.p < 0.5) {
          // Reported speech like "...and I asked him, can you check the logs" is not a hand-over.
          enterHold(b, t);
          b.note = `classifier vetoed the hand-over (${ev.p.toFixed(2)}): holding`;
        } else if (p.hold && ev.p >= LONG.classifierTake) {
          p.hold = false;
          b.fx({ type: "clearTimer", name: "checkIn" }, { type: "startTimer", name: "eot", at: Math.max(t, p.startedAt + LONG.confidentTakeMs) });
          speculate(b, turnText(ctx));
          b.note = `classifier: explanation finished (${ev.p.toFixed(2)})`;
        } else if (p.hold) {
          b.note = `classifier: may continue (${ev.p.toFixed(2)}): still holding`;
        }
        return b.done();
      }
      if (ev.type === "CLASSIFY_RESULT" && ctx.pause && ev.turnId === ctx.pause.id) {
        if (ev.p >= EOT.classifierCommit) {
          b.fx({ type: "metric", name: "classifier_decided", value: ev.p, detail: "commit" });
          takeTurn(b, t);
          b.note = `classifier: complete (${ev.p.toFixed(2)})`;
          return b.done();
        }
        if (ev.p <= EOT.classifierExtend) {
          b.fx({ type: "metric", name: "classifier_decided", value: ev.p, detail: "extend" });
          ctx.pause.waitMs = EOT.longWaitMs;
          b.fx({ type: "startTimer", name: "eot", at: Math.max(t, ctx.pause.startedAt + EOT.longWaitMs) });
          if (ctx.reply?.held) {
            b.fx({ type: "abortReply", responseId: ctx.reply.id });
            ctx.reply = null;
          }
          b.note = `classifier: still talking (${ev.p.toFixed(2)})`;
        }
        return b.done();
      }
      if (ev.type === "REPLY_ERROR" && ctx.reply?.id === ev.responseId) ctx.reply = null;
      return b.done();
    }

    case "THINKING": {
      const r = ctx.reply;
      if (ev.type === "REPLY_AUDIO_START" && r?.id === ev.responseId) {
        r.audioStarted = true;
        const from = ctx.turn.lastVoiceEnd;
        if (from !== null) b.fx({ type: "metric", name: "eot_latency", value: t - from });
        if (ctx.barge) {
          // Naive mode: the user was already talking when we started. Cut ourselves off.
          b.go("INTERRUPTED");
          b.fx({ type: "cancelSpeech", since: ctx.barge.startedAt }, { type: "abortReply", responseId: r.id });
          if (!ctx.voiceActive) scheduleInterruptionEnd(b, t);
          return b.done();
        }
        return b.go("ASSISTANT_SPEAKING").done();
      }
      if (ev.type === "VOICE_START" || (ev.type === "STT" && ev.text.trim() && !ctx.voiceActive)) {
        if (ctx.mode === "naive") {
          // A naive assistant has already committed to answering.
          if (!ctx.barge) ctx.barge = { startedAt: t, confirmed: true, final: "", interim: "", lastVoiceEnd: null };
          if (ev.type === "STT") appendStt(ctx.barge, ev.text, ev.final);
          return b.done();
        }
        if (r) b.fx({ type: "abortReply", responseId: r.id });
        ctx.reply = null;
        b.fx({ type: "metric", name: "eot_reverted" });
        if (ev.type === "STT") appendStt(ctx.turn, ev.text, ev.final);
        return b.go("USER_SPEAKING", "user kept talking: reply cancelled before it was heard").done();
      }
      if (ev.type === "STT" && ctx.mode === "naive" && ctx.barge) {
        appendStt(ctx.barge, ev.text, ev.final);
        return b.done();
      }
      if (ev.type === "VOICE_END" && ctx.barge) {
        ctx.barge.lastVoiceEnd = t;
        return b.done();
      }
      if (ev.type === "STT" && ctx.voiceActive && ctx.mode === "aware") {
        // Words from the speech we just reverted on.
        appendStt(ctx.turn, ev.text, ev.final);
        return b.done();
      }
      if (ev.type === "PLAYBACK_DONE" && r?.id === ev.responseId) {
        b.fx({ type: "commit", responseId: r.id, userText: r.commitUserText, record: "spoken", interrupted: false });
        ctx.reply = null;
        ctx.lastPlaybackEnd = t;
        return b.go("IDLE").done();
      }
      if (ev.type === "REPLY_ERROR" && r?.id === ev.responseId) {
        ctx.reply = null;
        return b.go("IDLE", `reply failed: ${ev.message}`).done();
      }
      return b.done();
    }

    case "ASSISTANT_SPEAKING": {
      const r = ctx.reply;
      if (ev.type === "PLAYBACK_DONE" && r?.id === ev.responseId) {
        b.fx({ type: "commit", responseId: r.id, userText: r.commitUserText, record: "spoken", interrupted: false });
        ctx.lastAssistantText = ctx.recentSpeech;
        ctx.lastPlaybackEnd = t;
        ctx.reply = null;
        b.fx({ type: "metric", name: "turn_committed" });
        return b.go("IDLE").done();
      }
      if (ev.type === "REPLY_ERROR" && r?.id === ev.responseId) {
        // Keep speaking whatever was already queued; PLAYBACK_DONE will follow.
        return b.done();
      }
      if (ev.type === "VOICE_START" && ctx.bargeTrigger === "vad") {
        return beginBarge(b, t, ctx.mode === "naive").done();
      }
      if (ev.type === "STT" && ev.text.trim()) {
        if (isEcho(ev.text, ctx.recentSpeech)) return b.done();
        if (ctx.bargeTrigger === "stt" || !ctx.voiceActive) {
          beginBarge(b, t, ctx.mode === "naive");
          appendStt(ctx.barge!, ev.text, ev.final);
          if (ctx.mode === "aware") applyBargeDecision(b, t, decideBarge({ text: bargeText(ctx), voiceActive: ctx.voiceActive, recentSpeech: ctx.recentSpeech, phase: "early" }));
          return b.done();
        }
      }
      return b.done();
    }

    case "INTERRUPTED": {
      const g = ctx.barge;
      if (!g) return b.go("IDLE").done();
      if (ev.type === "STT") {
        appendStt(g, ev.text, ev.final);
        if (!g.confirmed) {
          applyBargeDecision(b, t, decideBarge({ text: bargeText(ctx), voiceActive: ctx.voiceActive, recentSpeech: ctx.recentSpeech, phase: "early" }));
        } else if (!ctx.voiceActive) {
          scheduleInterruptionEnd(b, t);
        }
        return b.done();
      }
      if (ev.type === "VOICE_START") {
        if (g.confirmed) b.fx({ type: "clearTimer", name: "eot" });
        return b.done();
      }
      if (ev.type === "VOICE_END") {
        g.lastVoiceEnd = t;
        if (g.confirmed) scheduleInterruptionEnd(b, t);
        else applyBargeDecision(b, t, decideBarge({ text: bargeText(ctx), voiceActive: false, recentSpeech: ctx.recentSpeech, phase: "early" }));
        return b.done();
      }
      if (ev.type === "TIMER" && (ev.name === "bargeConfirm" || ev.name === "bargeMax")) {
        const phase = ev.name === "bargeConfirm" ? "window" : "max";
        return applyBargeDecision(b, t, decideBarge({ text: bargeText(ctx), voiceActive: ctx.voiceActive, recentSpeech: ctx.recentSpeech, phase })).done();
      }
      if (ev.type === "TIMER" && ev.name === "eot" && g.confirmed && !ctx.voiceActive) {
        return finishInterruption(b, t).done();
      }
      return b.done();
    }

    case "RECOVERING": {
      const rec = ctx.recovering;
      if (ev.type === "MERGE_RESULT" && rec?.mergeId === ev.mergeId) {
        const result = ev.result;
        const continuation = result.interruption_type === "backchannel" || result.interruption_type === "noise";
        const id = b.nextId("r");
        // A continuation keeps the original floor start, so a long explanation stays "long".
        const floorStart = result.interruption_type === "continuation" ? Math.min(ctx.turn.startedAt, ctx.barge?.startedAt ?? t) : (ctx.barge?.startedAt ?? t);
        ctx.turn = { id: ctx.seq, final: rec.interruptionText, interim: "", startedAt: floorStart, lastVoiceEnd: ctx.barge?.lastVoiceEnd ?? t };
        ctx.reply = { id, userText: rec.interruptionText, commitUserText: continuation ? null : rec.interruptionText, held: false, audioStarted: false };
        b.fx(
          { type: "metric", name: "merge_type", detail: result.interruption_type },
          { type: "startReply", responseId: id, userText: rec.interruptionText, hold: false, merge: { result, interruptionText: rec.interruptionText } },
        );
        ctx.barge = null;
        ctx.recovering = null;
        return b.go("THINKING", `merged as ${result.interruption_type}`).done();
      }
      if (ev.type === "MERGE_ERROR" && rec?.mergeId === ev.mergeId) {
        const id = b.nextId("r");
        ctx.turn = { id: ctx.seq, final: rec.interruptionText, interim: "", startedAt: t, lastVoiceEnd: ctx.barge?.lastVoiceEnd ?? t };
        ctx.reply = { id, userText: rec.interruptionText, commitUserText: rec.interruptionText, held: false, audioStarted: false };
        b.fx({ type: "startReply", responseId: id, userText: rec.interruptionText, hold: false });
        ctx.barge = null;
        ctx.recovering = null;
        return b.go("THINKING", `merge failed (${ev.message}); answering directly`).done();
      }
      if (ev.type === "VOICE_START" || (ev.type === "STT" && ev.text.trim())) {
        // The user is still going: drop this merge, keep collecting the interruption.
        ctx.recovering = null;
        if (ctx.barge && ev.type === "STT") appendStt(ctx.barge, ev.text, ev.final);
        if (ctx.barge && !ctx.voiceActive) scheduleInterruptionEnd(b, t);
        return b.go("INTERRUPTED", "user still talking").done();
      }
      return b.done();
    }
  }
}

/** "Mm-hmm, take your time" recognised from our own speakers. */
function isBackchannelOnlyEcho(heard: string, cue: string) {
  const h = heard.toLowerCase().replace(/[^a-z\s-]/g, "").trim();
  return h.length > 0 && cue.toLowerCase().includes(h);
}

function isMidThought(ctx: Ctx) {
  const f = evaluateTurn(turnText(ctx), { mode: ctx.mode, sttFinal: true, lastAssistantText: ctx.lastAssistantText }).features;
  return f.trailingIncomplete || f.selfRepair || f.announcesMore;
}
