import type { InterruptionType, MergeResult, Mode, Slots, TaskName } from "@wf/shared";
import { bargeText, initialCtx, transition, turnText } from "../core/stateMachine";
import type { BargeTrigger, ConvEvent, ConvState, Ctx, Effect, TimerName } from "../core/types";
import type { ConversationApi } from "../io/api";
import type { InputSink } from "../io/input";
import type { Scheduler } from "../io/scheduler";
import type { TtsProvider } from "../io/tts";
import { ReplyPlayer } from "./ReplyPlayer";

// ------------------------------------------------------------------ UI model

export type TranscriptItem = {
  key: string;
  role: "user" | "assistant";
  text: string;
  status: "listening" | "final" | "preparing" | "generating" | "speaking" | "done" | "interrupted" | "ignored" | "cue";
  /** For assistant items: what was heard / not heard. */
  spoken?: string;
  unspoken?: string;
  approx?: boolean;
  /** For user items that interrupted the assistant. */
  interruption?: InterruptionType | "pending";
  note?: string;
  responseId?: string;
};

export type SlotChange = { slot: string; from: string | null; to: string | null; at: number };

export type Metrics = {
  stopLatencies: number[];
  eotLatencies: number[];
  bargeStarts: number;
  bargeConfirmed: number;
  falseBarges: { reason: string }[];
  eotReverted: number;
  merges: Partial<Record<InterruptionType, number>>;
  turns: number;
  classifierDecisions: number;
};

export type LogEntry = { t: number; kind: "transition" | "effect" | "event" | "error" | "info"; text: string };
export type StateSpan = { state: ConvState; from: number; to: number | null };
export type VoiceSpan = { who: "user" | "assistant"; from: number; to: number | null };

export type HoldInfo = { since: number; long: boolean; hold: boolean; checkIns: number; midThought: boolean; turnStartedAt: number };

export type Snapshot = {
  state: ConvState;
  /** Set while in PAUSE_DETECTED: how we are treating this silence. */
  pause: HoldInfo | null;
  mode: Mode;
  bargeTrigger: BargeTrigger;
  sessionId: string | null;
  transcript: TranscriptItem[];
  task: TaskName | null;
  slots: Slots;
  parkedTask: { task: TaskName; slots: Slots } | null;
  slotChanges: SlotChange[];
  lastMerge: MergeResult | null;
  metrics: Metrics;
  log: LogEntry[];
  states: StateSpan[];
  voice: VoiceSpan[];
  now: number;
  error: string | null;
};

const emptyMetrics = (): Metrics => ({
  stopLatencies: [],
  eotLatencies: [],
  bargeStarts: 0,
  bargeConfirmed: 0,
  falseBarges: [],
  eotReverted: 0,
  merges: {},
  turns: 0,
  classifierDecisions: 0,
});

const CLASSIFY_CLIENT_TIMEOUT_MS = 700;

// ------------------------------------------------------------------ orchestrator

export class Orchestrator implements InputSink {
  private state: ConvState = "IDLE";
  private ctx: Ctx;
  private timers = new Map<TimerName, number>();
  private replyCtrls = new Map<string, AbortController>();
  private classifyCtrl: AbortController | null = null;
  private mergeCtrl: AbortController | null = null;
  private player: ReplyPlayer;
  private queue: ConvEvent[] = [];
  private dispatching = false;
  private listeners = new Set<() => void>();
  private serverChain: Promise<unknown> = Promise.resolve();
  private lastCut: { responseId: string; spoken: string; unspoken: string; approx: boolean; userText: string } | null = null;
  private sessionId: string | null = null;
  private snap: Snapshot;
  private notifyScheduled = false;
  private replyUserText = new Map<string, string>();

  // UI model
  private transcript: TranscriptItem[] = [];
  private task: TaskName | null = null;
  private slots: Slots = {};
  private parkedTask: Snapshot["parkedTask"] = null;
  private slotChanges: SlotChange[] = [];
  private lastMerge: MergeResult | null = null;
  private metrics = emptyMetrics();
  private log: LogEntry[] = [];
  private states: StateSpan[] = [];
  private voice: VoiceSpan[] = [];
  private error: string | null = null;
  private currentUserKey: string | null = null;
  private currentBargeKey: string | null = null;

  constructor(
    private deps: { sched: Scheduler; api: ConversationApi; tts: TtsProvider },
    opts: { mode?: Mode; bargeTrigger?: BargeTrigger } = {},
  ) {
    this.ctx = initialCtx(opts.mode ?? "aware", opts.bargeTrigger ?? "vad");
    this.states.push({ state: "IDLE", from: deps.sched.now(), to: null });
    this.player = new ReplyPlayer(deps.tts, deps.sched, {
      onFirstAudio: (id, t) => {
        this.openVoice("assistant", t);
        this.dispatch({ type: "REPLY_AUDIO_START", t, responseId: id });
      },
      onChunkStart: (id, text, t) => this.dispatch({ type: "TTS_CHUNK_START", t, responseId: id, text }),
      onDone: (id, t) => {
        this.closeVoice("assistant", t);
        this.dispatch({ type: "PLAYBACK_DONE", t, responseId: id });
      },
      onProgress: (id) => this.refreshAssistantItem(id),
      onError: (_id, msg) => this.pushLog("error", `TTS error: ${msg}`),
      onOtherTts: (e) => {
        if (e.type !== "end" && e.type !== "error") return;
        if (!e.id.startsWith("cue")) return;
        this.closeVoice("assistant", e.t);
        this.updateItem(`c:${e.id}`, { note: undefined });
        this.dispatch({ type: "CUE_DONE", t: e.t, cueId: e.id });
      },
    });
    this.snap = this.buildSnapshot();
  }

  get now() {
    return this.deps.sched.now();
  }

  // ---------------------------------------------------------------- lifecycle

  async init() {
    const { sessionId } = await this.deps.api.createSession(this.ctx.mode);
    this.sessionId = sessionId;
    this.pushLog("info", `session ${sessionId} (${this.ctx.mode} mode)`);
    this.notify();
    return sessionId;
  }

  async reset() {
    this.dispatch({ type: "RESET", t: this.now });
    for (const c of this.replyCtrls.values()) c.abort();
    this.replyCtrls.clear();
    this.mergeCtrl?.abort();
    this.classifyCtrl?.abort();
    this.transcript = [];
    this.task = null;
    this.slots = {};
    this.parkedTask = null;
    this.slotChanges = [];
    this.lastMerge = null;
    this.metrics = emptyMetrics();
    this.log = [];
    this.voice = [];
    this.states = [{ state: "IDLE", from: this.now, to: null }];
    this.error = null;
    this.currentUserKey = null;
    this.currentBargeKey = null;
    this.lastCut = null;
    this.serverChain = Promise.resolve();
    await this.init();
  }

  setMode(mode: Mode, bargeTrigger: BargeTrigger = this.ctx.bargeTrigger) {
    this.dispatch({ type: "SET_MODE", t: this.now, mode, bargeTrigger });
    this.pushLog("info", `mode: ${mode}, barge-in trigger: ${bargeTrigger}`);
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = () => this.snap;

  // ---------------------------------------------------------------- input sink

  voiceStart(t: number) {
    this.openVoice("user", t);
    this.dispatch({ type: "VOICE_START", t });
  }

  voiceEnd(t: number) {
    this.closeVoice("user", t);
    this.dispatch({ type: "VOICE_END", t });
  }

  stt(text: string, final: boolean, t: number) {
    this.dispatch({ type: "STT", t, text, final });
  }

  // ---------------------------------------------------------------- dispatch

  dispatch(ev: ConvEvent) {
    this.queue.push(ev);
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      while (this.queue.length) this.step(this.queue.shift()!);
    } finally {
      this.dispatching = false;
    }
    this.notify();
  }

  private step(ev: ConvEvent) {
    const from = this.state;
    const tr = transition(from, this.ctx, ev);
    this.state = tr.state;
    this.ctx = tr.ctx;
    if (from !== tr.state) {
      const last = this.states.at(-1);
      if (last) last.to = ev.t;
      this.states.push({ state: tr.state, from: ev.t, to: null });
      if (this.states.length > 300) this.states.shift();
      this.pushLog("transition", `${from} → ${tr.state}  (${ev.type}${ev.type === "TIMER" ? `:${ev.name}` : ""})${tr.note ? `  ${tr.note}` : ""}`, ev.t);
    } else if (tr.note) {
      this.pushLog("info", tr.note, ev.t);
    }
    for (const e of tr.effects) this.run(e);
    this.syncUserItems(from);
  }

  // ---------------------------------------------------------------- effects

  private run(e: Effect) {
    const { sched, api } = this.deps;
    switch (e.type) {
      case "startTimer": {
        this.clearTimer(e.name);
        const id = sched.setTimeout(() => {
          this.timers.delete(e.name);
          this.dispatch({ type: "TIMER", t: sched.now(), name: e.name });
        }, e.at - sched.now());
        this.timers.set(e.name, id);
        return;
      }
      case "clearTimer":
        return this.clearTimer(e.name);

      case "classify": {
        if (!this.sessionId) return;
        this.classifyCtrl?.abort();
        const ctrl = new AbortController();
        this.classifyCtrl = ctrl;
        const timeout = sched.setTimeout(() => ctrl.abort(), CLASSIFY_CLIENT_TIMEOUT_MS);
        this.pushLog("effect", `classifier: "${e.text.length > 80 ? `…${e.text.slice(-80)}` : e.text}" (heuristic ${e.heuristicScore.toFixed(2)}, ${e.wordCount} words)`);
        api
          .classify(
            {
              sessionId: this.sessionId,
              transcript: e.text,
              features: { heuristicScore: e.heuristicScore, silenceMs: e.silenceMs, lastAssistantText: this.ctx.lastAssistantText, turnDurationMs: e.turnDurationMs, wordCount: e.wordCount },
            },
            ctrl.signal,
          )
          .then((r) => {
            sched.clearTimeout(timeout);
            if (ctrl.signal.aborted) return;
            this.pushLog("info", `classifier says ${r.complete ? "complete" : "incomplete"} (p=${r.p.toFixed(2)}, ${r.reason})`);
            this.dispatch({ type: "CLASSIFY_RESULT", t: sched.now(), turnId: e.turnId, p: r.p, complete: r.complete });
          })
          .catch(() => sched.clearTimeout(timeout));
        return;
      }

      case "startReply":
        return this.startReply(e);

      case "releaseReply":
        this.player.release(e.responseId);
        this.updateItem(`a:${e.responseId}`, { status: "generating" });
        return;

      case "abortReply": {
        this.replyCtrls.get(e.responseId)?.abort();
        this.replyCtrls.delete(e.responseId);
        if (this.player.activeId === e.responseId) {
          const snap = this.player.snapshot(e.responseId);
          if (!snap || !snap.spoken) {
            this.player.discard(e.responseId);
            this.transcript = this.transcript.filter((i) => i.key !== `a:${e.responseId}`);
          } else {
            this.player.abortStream(e.responseId);
          }
        }
        return;
      }

      case "pauseSpeech":
        this.player.pause();
        this.metrics.stopLatencies.push(Math.round(sched.now() - e.since));
        this.pushLog("effect", `TTS paused ${Math.round(sched.now() - e.since)} ms after voice onset`);
        return;

      case "resumeSpeech":
        this.player.resume();
        return;

      case "cancelSpeech": {
        const id = this.player.activeId;
        const replyUser = id ? (this.replyUserText.get(id) ?? "") : "";
        const cut = this.player.cut();
        if (e.since !== null && cut) {
          this.metrics.stopLatencies.push(Math.round(sched.now() - e.since));
          this.pushLog("effect", `TTS stopped ${Math.round(sched.now() - e.since)} ms after voice onset`);
        }
        if (cut) {
          this.closeVoice("assistant", sched.now());
          this.lastCut = { responseId: cut.responseId, spoken: cut.spoken, unspoken: cut.unspoken, approx: cut.approx, userText: replyUser };
          this.updateItem(`a:${cut.responseId}`, { status: "interrupted", spoken: cut.spoken, unspoken: cut.unspoken, approx: cut.approx, text: cut.fullText });
          this.pushLog("info", `heard: "${cut.spoken}" | not heard: "${cut.unspoken.slice(0, 80)}${cut.unspoken.length > 80 ? "…" : ""}"`);
        }
        return;
      }

      case "speakCue":
        this.deps.tts.speak(e.cueId, e.text);
        this.openVoice("assistant", sched.now());
        this.transcript.push({ key: `c:${e.cueId}`, role: "assistant", text: e.text, status: "cue", note: "holding the floor: your turn is still open" });
        this.pushLog("effect", `check-in: "${e.text}" (your turn stays open)`);
        return;

      case "stopCue":
        this.deps.tts.cancel();
        this.closeVoice("assistant", sched.now());
        return;

      case "requestMerge":
        return this.requestMerge(e);

      case "commit":
        return this.commit(e);

      case "metric":
        return this.recordMetric(e);
    }
  }

  private clearTimer(name: TimerName) {
    const id = this.timers.get(name);
    if (id !== undefined) this.deps.sched.clearTimeout(id);
    this.timers.delete(name);
  }

  private startReply(e: Extract<Effect, { type: "startReply" }>) {
    const { api } = this.deps;
    const ack = e.merge?.result.acknowledgement?.trim() ?? "";
    this.replyUserText.set(e.responseId, e.userText);
    this.player.start(e.responseId, { hold: e.hold, preface: ack || undefined });
    this.transcript.push({ key: `a:${e.responseId}`, role: "assistant", text: ack, status: e.hold ? "preparing" : "generating", responseId: e.responseId, note: e.hold ? "speculative: generating during your pause" : undefined });
    this.pushLog("effect", `${e.hold ? "speculative " : ""}reply ${e.responseId} for "${e.userText}"${e.merge ? ` (after ${e.merge.result.interruption_type})` : ""}`);

    if (e.merge && !e.merge.result.needs_reply) {
      this.player.endStream(e.responseId);
      return;
    }
    const ctrl = new AbortController();
    this.replyCtrls.set(e.responseId, ctrl);
    const cut = this.lastCut;
    const send = async () => {
      if (!this.sessionId) throw new Error("no session");
      await this.serverChain.catch(() => {});
      if (ctrl.signal.aborted) return;
      await api.respond(
        {
          sessionId: this.sessionId,
          responseId: e.responseId,
          userText: e.userText,
          merge: e.merge && {
            result: e.merge.result,
            spoken: cut?.spoken ?? "",
            unspoken: cut?.unspoken ?? "",
            previousUserTurn: cut?.userText ?? "",
            prefaceSpoken: ack,
          },
        },
        ctrl.signal,
        (ev) => {
          if (ctrl.signal.aborted) return;
          if (ev.type === "delta") this.player.push(e.responseId, ev.text);
          else if (ev.type === "slots" && !e.hold) this.previewSlots(ev.task, ev.slots);
          else if (ev.type === "slots" && e.hold) this.pendingSlotPreview.set(e.responseId, { task: ev.task, slots: ev.slots });
          else if (ev.type === "done") this.player.endStream(e.responseId);
          else if (ev.type === "error") throw new Error(ev.message);
        },
      );
      this.player.endStream(e.responseId);
    };
    send()
      .catch((err: unknown) => {
        if (ctrl.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.error = msg;
        this.pushLog("error", `reply failed: ${msg}`);
        this.player.endStream(e.responseId);
        this.dispatch({ type: "REPLY_ERROR", t: this.now, responseId: e.responseId, message: msg });
      })
      .finally(() => this.replyCtrls.delete(e.responseId));
  }

  private pendingSlotPreview = new Map<string, { task: TaskName | null; slots: Slots }>();

  private requestMerge(e: Extract<Effect, { type: "requestMerge" }>) {
    const { api, sched } = this.deps;
    if (!this.sessionId) return;
    this.mergeCtrl?.abort();
    const ctrl = new AbortController();
    this.mergeCtrl = ctrl;
    const cut = this.lastCut?.responseId === e.responseId ? this.lastCut : null;
    this.pushLog("effect", `merge: "${e.interruptionText}"`);
    const sessionId = this.sessionId;
    (async () => {
      await this.serverChain.catch(() => {});
      return api.interrupt(
        {
          sessionId,
          response_id: e.responseId,
          previous_user_turn: e.previousUserTurn,
          assistant_reply: { spoken: cut?.spoken ?? "", unspoken: cut?.unspoken ?? "", spoken_is_approx: cut?.approx ?? false },
          interruption_text: e.interruptionText,
          lang_hint: "en-IN",
        },
        ctrl.signal,
      );
    })()
      .then((res) => {
        if (ctrl.signal.aborted) return;
        this.lastMerge = res.result;
        this.applyServerSlots(res.task, res.slots, res.parkedTask);
        if (this.currentBargeKey) this.updateItem(this.currentBargeKey, { interruption: res.result.interruption_type, status: "final" });
        this.pushLog("info", `merge → ${res.result.interruption_type} ${res.result.slot_updates.map((u) => `${u.slot}: ${u.old ?? "∅"} → ${u.new ?? "∅"}`).join(", ")}`);
        this.dispatch({ type: "MERGE_RESULT", t: sched.now(), mergeId: e.mergeId, result: res.result });
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.pushLog("error", `merge failed: ${msg}`);
        this.dispatch({ type: "MERGE_ERROR", t: sched.now(), mergeId: e.mergeId, message: msg });
      });
  }

  private commit(e: Extract<Effect, { type: "commit" }>) {
    const { api } = this.deps;
    const snap = this.player.snapshot(e.responseId);
    const spokenText = e.record === "full" ? (snap?.fullText ?? "") : (snap?.spoken ?? "");
    if (snap) this.updateItem(`a:${e.responseId}`, e.interrupted ? { status: "interrupted" } : { status: "done", spoken: snap.spoken, unspoken: snap.unspoken });
    const held = this.pendingSlotPreview.get(e.responseId);
    if (held) this.previewSlots(held.task, held.slots);
    this.pendingSlotPreview.delete(e.responseId);
    if (!this.sessionId) return;
    const sessionId = this.sessionId;
    const p = this.serverChain
      .catch(() => {})
      .then(() => api.commit({ sessionId, responseId: e.responseId, userText: e.userText, spokenText, interrupted: e.interrupted }))
      .then(({ session }) => this.applyServerSlots(session.task, session.slots, session.parkedTask))
      .catch((err: unknown) => this.pushLog("error", `commit failed: ${err instanceof Error ? err.message : String(err)}`));
    this.serverChain = p;
    this.player.forget(e.responseId);
  }

  private recordMetric(e: Extract<Effect, { type: "metric" }>) {
    const m = this.metrics;
    switch (e.name) {
      case "eot_latency":
        if (e.value !== undefined) m.eotLatencies.push(Math.round(e.value));
        break;
      case "eot_reverted":
        m.eotReverted++;
        break;
      case "barge_start":
        m.bargeStarts++;
        break;
      case "barge_confirmed":
        m.bargeConfirmed++;
        break;
      case "false_barge":
        m.falseBarges.push({ reason: e.detail ?? "" });
        break;
      case "merge_type":
        if (e.detail) m.merges[e.detail as InterruptionType] = (m.merges[e.detail as InterruptionType] ?? 0) + 1;
        break;
      case "turn_committed":
        m.turns++;
        break;
      case "classifier_decided":
        m.classifierDecisions++;
        break;
    }
    // Naive mode confirms barge-ins without the window.
    if (e.name === "barge_start" && this.ctx.barge?.confirmed) m.bargeConfirmed++;
  }

  // ---------------------------------------------------------------- UI model upkeep

  private previewSlots(task: TaskName | null, slots: Slots) {
    this.applyServerSlots(task, slots, this.parkedTask);
  }

  private applyServerSlots(task: TaskName | null, slots: Slots, parked: Snapshot["parkedTask"]) {
    const t = this.now;
    const before = this.task === task ? this.slots : {};
    for (const k of new Set([...Object.keys(before), ...Object.keys(slots)])) {
      const a = before[k] ?? null;
      const b = slots[k] ?? null;
      if (a !== b && this.task === task) this.slotChanges.push({ slot: k, from: a, to: b, at: t });
    }
    if (this.slotChanges.length > 30) this.slotChanges.splice(0, this.slotChanges.length - 30);
    this.task = task;
    this.slots = { ...slots };
    this.parkedTask = parked;
    this.notify();
  }

  private syncUserItems(prevState: ConvState) {
    const s = this.state;
    const c = this.ctx;
    // An interruption that became the next request is already in the transcript as the barge item.
    if (s === "THINKING" && (prevState === "RECOVERING" || prevState === "INTERRUPTED")) {
      this.currentUserKey = `u:${c.turn.id}`;
      if (this.currentBargeKey) this.updateItem(this.currentBargeKey, { status: "final", interruption: this.findItem(this.currentBargeKey)?.interruption === "pending" ? undefined : this.findItem(this.currentBargeKey)?.interruption });
    }
    // Normal user turn.
    if (s === "USER_SPEAKING" || s === "PAUSE_DETECTED" || (s === "THINKING" && !c.barge)) {
      const key = `u:${c.turn.id}`;
      const text = turnText(c);
      if (text || s !== "THINKING") {
        if (this.currentUserKey !== key && text) {
          this.currentUserKey = key;
          this.transcript.push({ key, role: "user", text, status: "listening" });
        } else if (this.currentUserKey === key) {
          this.updateItem(key, { text: text || this.findItem(key)?.text || "", status: s === "THINKING" ? "final" : "listening" });
        }
      }
    }
    // Interruption utterance.
    if ((s === "INTERRUPTED" || s === "RECOVERING" || (s === "THINKING" && c.barge)) && c.barge) {
      const key = `b:${c.barge.startedAt}`;
      const text = bargeText(c);
      if (text) {
        if (this.currentBargeKey !== key) {
          this.currentBargeKey = key;
          this.transcript.push({ key, role: "user", text, status: "listening", interruption: "pending" });
        } else this.updateItem(key, { text, status: s === "RECOVERING" ? "final" : "listening" });
      }
    }
    // Barge rejected (echo / backchannel): mark the fragment as ignored.
    if (prevState === "INTERRUPTED" && s === "ASSISTANT_SPEAKING" && this.currentBargeKey) {
      const item = this.findItem(this.currentBargeKey);
      if (item && item.interruption === "pending") this.updateItem(this.currentBargeKey, { status: "ignored", interruption: "backchannel", note: "ignored, kept talking" });
      this.currentBargeKey = null;
    }
    if (s === "THINKING" && prevState === "RECOVERING") this.currentBargeKey = null;
    if (s === "IDLE") this.currentBargeKey = null;
  }

  private refreshAssistantItem(id: string) {
    const snap = this.player.snapshot(id);
    if (!snap) return;
    const key = `a:${id}`;
    const item = this.findItem(key);
    if (!item || item.status === "interrupted") return;
    const playing = this.player.activeId === id && snap.spoken.length > 0;
    this.updateItem(key, {
      text: snap.fullText,
      spoken: snap.spoken,
      unspoken: snap.unspoken,
      status: item.status === "done" ? "done" : playing ? "speaking" : item.status,
    });
    this.scheduleNotify();
  }

  private findItem(key: string) {
    return this.transcript.find((i) => i.key === key);
  }

  private updateItem(key: string, patch: Partial<TranscriptItem>) {
    const i = this.transcript.findIndex((x) => x.key === key);
    if (i >= 0) this.transcript[i] = { ...this.transcript[i], ...patch };
  }

  private openVoice(who: "user" | "assistant", t: number) {
    const open = this.voice.findLast((v) => v.who === who && v.to === null);
    if (!open) this.voice.push({ who, from: t, to: null });
    if (this.voice.length > 300) this.voice.shift();
  }

  private closeVoice(who: "user" | "assistant", t: number) {
    const open = this.voice.findLast((v) => v.who === who && v.to === null);
    if (open) open.to = t;
  }

  private pushLog(kind: LogEntry["kind"], text: string, t = this.now) {
    this.log.push({ t, kind, text });
    if (this.log.length > 400) this.log.splice(0, this.log.length - 400);
  }

  private scheduleNotify() {
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    queueMicrotask(() => {
      this.notifyScheduled = false;
      this.notify();
    });
  }

  private notify() {
    this.snap = this.buildSnapshot();
    for (const l of this.listeners) l();
  }

  private buildSnapshot(): Snapshot {
    const p = this.ctx.pause;
    return {
      state: this.state,
      pause:
        p && this.state === "PAUSE_DETECTED"
          ? { since: p.startedAt, long: !!p.long, hold: !!p.hold, checkIns: p.checkIns ?? 0, midThought: !!p.midThought, turnStartedAt: this.ctx.turn.startedAt }
          : null,
      mode: this.ctx.mode,
      bargeTrigger: this.ctx.bargeTrigger,
      sessionId: this.sessionId,
      transcript: this.transcript.map((i) => ({ ...i })),
      task: this.task,
      slots: { ...this.slots },
      parkedTask: this.parkedTask,
      slotChanges: [...this.slotChanges],
      lastMerge: this.lastMerge,
      metrics: structuredClone(this.metrics),
      log: [...this.log],
      states: this.states.map((s) => ({ ...s })),
      voice: this.voice.map((v) => ({ ...v })),
      now: this.now,
      error: this.error,
    };
  }

  /** For tests and the scenario runner. */
  debugCtx() {
    return { state: this.state, ctx: this.ctx };
  }
}
