import { SentenceChunker } from "../core/chunker";
import { SpokenTracker, type SpokenSnapshot } from "../core/spokenTracker";
import type { Scheduler } from "../io/scheduler";
import type { TtsEvent, TtsProvider } from "../io/tts";

type Active = {
  id: string;
  tracker: SpokenTracker;
  chunker: SentenceChunker;
  held: boolean;
  streamDone: boolean;
  seq: number;
  sentToTts: Set<string>;
  firstAudio: boolean;
  finished: boolean;
};

export type PlayerCallbacks = {
  onFirstAudio(responseId: string, t: number): void;
  onChunkStart(responseId: string, text: string, t: number): void;
  onDone(responseId: string, t: number): void;
  onProgress(responseId: string): void;
  onPaused?(t: number): void;
  onError?(responseId: string, message: string): void;
  /** TTS events for utterances that are not part of the active reply (e.g. holding cues). */
  onOtherTts?(e: TtsEvent): void;
};

/**
 * Plays one streamed reply at a time: chunks text into sentences, feeds the TTS,
 * supports hold/release (speculative replies) and pause/resume/cut, and keeps a
 * SpokenTracker so we always know what the user actually heard.
 */
export class ReplyPlayer {
  private active: Active | null = null;
  private finishedReplies = new Map<string, { tracker: SpokenTracker; cutSnapshot: SpokenSnapshot | null }>();
  private cpsMemory: number | undefined;

  constructor(private tts: TtsProvider, private sched: Scheduler, private cb: PlayerCallbacks) {
    tts.onEvent((e) => this.onTts(e));
  }

  get activeId() {
    return this.active?.id ?? null;
  }

  start(id: string, opts: { hold: boolean; preface?: string }) {
    if (this.active && !this.active.finished) this.cut();
    this.active = {
      id,
      tracker: new SpokenTracker(this.cpsMemory),
      chunker: new SentenceChunker(),
      held: opts.hold,
      streamDone: false,
      seq: 0,
      sentToTts: new Set(),
      firstAudio: false,
      finished: false,
    };
    this.finishedReplies.set(id, { tracker: this.active.tracker, cutSnapshot: null });
    if (opts.preface?.trim()) this.addChunk(this.active, opts.preface.trim());
  }

  push(id: string, delta: string) {
    const a = this.match(id);
    if (!a || a.streamDone) return;
    for (const c of a.chunker.push(delta)) this.addChunk(a, c);
    a.tracker.tail = a.chunker.pendingText;
    this.cb.onProgress(id);
  }

  endStream(id: string) {
    const a = this.match(id);
    if (!a || a.streamDone) return;
    for (const c of a.chunker.flush()) this.addChunk(a, c);
    a.tracker.tail = "";
    a.streamDone = true;
    this.checkDone(a);
    this.cb.onProgress(id);
  }

  /** Stream was aborted mid-way: no more text will come. Keep what we have. */
  abortStream(id: string) {
    const a = this.match(id);
    if (!a || a.streamDone) return;
    a.streamDone = true;
    this.checkDone(a);
  }

  release(id: string) {
    const a = this.match(id);
    if (!a || !a.held) return;
    a.held = false;
    for (const c of a.tracker.chunks) this.send(a, c.id, c.text);
    this.checkDone(a);
  }

  /** Drop a reply that never played (e.g. aborted speculation). */
  discard(id: string) {
    const a = this.match(id);
    if (!a) return;
    if (a.firstAudio) return this.cut();
    a.finished = true;
    this.active = null;
    this.finishedReplies.delete(id);
  }

  pause() {
    this.tts.pause();
  }

  resume() {
    this.tts.resume();
    const a = this.active;
    // If the stream finished while we were paused and nothing is left to say.
    if (a) this.checkDone(a);
  }

  /** Stop audio now; freeze what was heard. */
  cut(): (SpokenSnapshot & { responseId: string; fullText: string }) | null {
    const a = this.active;
    this.tts.cancel();
    if (!a) return null;
    const t = this.sched.now();
    a.tracker.cut(t);
    a.finished = true;
    a.streamDone = true;
    const snap = a.tracker.snapshot(t);
    const rec = this.finishedReplies.get(a.id);
    if (rec) rec.cutSnapshot = snap;
    this.active = null;
    this.cb.onProgress(a.id);
    return { ...snap, responseId: a.id, fullText: a.tracker.fullText() };
  }

  snapshot(id: string): (SpokenSnapshot & { fullText: string; progressChars: number }) | null {
    const rec = this.finishedReplies.get(id);
    if (!rec) return null;
    const t = this.sched.now();
    const snap = rec.cutSnapshot ?? rec.tracker.snapshot(t);
    return { ...snap, fullText: rec.tracker.fullText(), progressChars: snap.spoken.length };
  }

  forget(id: string) {
    if (this.active?.id !== id) this.finishedReplies.delete(id);
  }

  private match(id: string) {
    return this.active && this.active.id === id && !this.active.finished ? this.active : null;
  }

  private addChunk(a: Active, text: string) {
    const cid = `${a.id}:${a.seq++}`;
    a.tracker.add(cid, text);
    if (!a.held) this.send(a, cid, text);
  }

  private send(a: Active, cid: string, text: string) {
    if (a.sentToTts.has(cid)) return;
    a.sentToTts.add(cid);
    this.tts.speak(cid, text);
  }

  private checkDone(a: Active) {
    if (a.finished || a.held || !a.streamDone) return;
    const pending = a.tracker.chunks.some((c) => c.state === "queued" || c.state === "speaking");
    if (pending) return;
    a.finished = true;
    const id = a.id;
    this.cpsMemory = a.tracker.cps;
    if (this.active === a) this.active = null;
    // Async, so it never re-enters the caller (keeps event order sane).
    this.sched.setTimeout(() => this.cb.onDone(id, this.sched.now()), 0);
  }

  private onTts(e: TtsEvent) {
    const a = this.active;
    if (e.type === "paused") {
      a?.tracker.onPause(e.t);
      this.cb.onPaused?.(e.t);
      return;
    }
    if (e.type === "resumed") {
      a?.tracker.onResume(e.t);
      return;
    }
    if (!a || !e.id.startsWith(`${a.id}:`)) {
      this.cb.onOtherTts?.(e);
      return;
    }
    switch (e.type) {
      case "start": {
        a.tracker.onStart(e.id, e.t);
        const c = a.tracker.get(e.id);
        if (!a.firstAudio) {
          a.firstAudio = true;
          this.cb.onFirstAudio(a.id, e.t);
        }
        if (c) this.cb.onChunkStart(a.id, c.text, e.t);
        break;
      }
      case "boundary":
        a.tracker.onBoundary(e.id, e.charIndex);
        break;
      case "end":
        a.tracker.onEnd(e.id, e.t);
        this.checkDone(a);
        break;
      case "error":
        a.tracker.onEnd(e.id, e.t);
        this.cb.onError?.(a.id, e.message);
        this.checkDone(a);
        break;
    }
    this.cb.onProgress(a.id);
  }
}
