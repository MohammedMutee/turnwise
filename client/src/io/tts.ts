import type { Scheduler } from "./scheduler";

export type TtsEvent =
  | { type: "start"; id: string; t: number }
  | { type: "end"; id: string; t: number }
  | { type: "boundary"; id: string; charIndex: number; t: number }
  | { type: "paused"; t: number }
  | { type: "resumed"; t: number }
  | { type: "error"; id: string; t: number; message: string };

export interface TtsProvider {
  readonly name: string;
  /** Enqueue a chunk. Chunks play in order. */
  speak(id: string, text: string): void;
  pause(): void;
  resume(): void;
  /** Stop now and drop the queue. No `end` events for dropped chunks. */
  cancel(): void;
  onEvent(cb: (e: TtsEvent) => void): void;
}

/**
 * Simulated TTS: "speaks" at a fixed rate and reports exact word boundaries.
 * Used by Text Simulation Mode and by the scenario tests.
 */
export class SimulatedTts implements TtsProvider {
  readonly name = "simulated";
  private queue: { id: string; text: string }[] = [];
  private current: { id: string; text: string; pos: number } | null = null;
  private timer: number | null = null;
  private paused = false;
  private cb: (e: TtsEvent) => void = () => {};

  constructor(private sched: Scheduler, private charsPerSec = 15) {}

  onEvent(cb: (e: TtsEvent) => void) {
    this.cb = cb;
  }

  speak(id: string, text: string) {
    this.queue.push({ id, text });
    if (!this.current && !this.paused) this.next();
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    if (this.timer !== null) this.sched.clearTimeout(this.timer);
    this.timer = null;
    this.cb({ type: "paused", t: this.sched.now() });
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.cb({ type: "resumed", t: this.sched.now() });
    if (this.current) this.step();
    else this.next();
  }

  cancel() {
    if (this.timer !== null) this.sched.clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
    this.current = null;
    this.paused = false;
  }

  private next() {
    const n = this.queue.shift();
    if (!n) {
      this.current = null;
      return;
    }
    this.current = { ...n, pos: 0 };
    this.cb({ type: "start", id: n.id, t: this.sched.now() });
    this.cb({ type: "boundary", id: n.id, charIndex: 0, t: this.sched.now() });
    this.step();
  }

  /** Advance one word. */
  private step() {
    const c = this.current;
    if (!c) return;
    const nextSpace = c.text.indexOf(" ", c.pos + 1);
    const end = nextSpace < 0 ? c.text.length : nextSpace;
    const ms = ((end - c.pos) / this.charsPerSec) * 1000;
    this.timer = this.sched.setTimeout(() => {
      this.timer = null;
      if (this.current !== c || this.paused) return;
      c.pos = end;
      if (c.pos >= c.text.length) {
        this.cb({ type: "end", id: c.id, t: this.sched.now() });
        this.current = null;
        this.next();
      } else {
        this.cb({ type: "boundary", id: c.id, charIndex: c.pos + 1, t: this.sched.now() });
        this.step();
      }
    }, ms);
  }
}
