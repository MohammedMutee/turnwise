import type { Scheduler } from "./scheduler";

/** What any input source (simulated user, microphone) feeds the orchestrator. */
export interface InputSink {
  voiceStart(t: number): void;
  voiceEnd(t: number): void;
  stt(text: string, final: boolean, t: number): void;
}

/**
 * Simulated speaker for Text Simulation Mode and tests.
 * `say("Book me a cab to the [pause 1200] airport")` emits voice start/end and STT
 * interim/final segments with realistic timing. `[pause N]` inserts N ms of silence.
 */
export class SimulatedUser {
  private timers: number[] = [];
  speaking = false;

  constructor(
    private sched: Scheduler,
    private sink: InputSink,
    public msPerWord = 280,
    /** STT finalises a segment this long after the voice stops. */
    public sttFinalLagMs = 120,
  ) {}

  /** Resolves when the whole script has been spoken. */
  say(script: string): Promise<void> {
    const segments = parseScript(script);
    return new Promise((resolve) => {
      let at = 0;
      for (const seg of segments) {
        if (seg.kind === "pause") {
          at += seg.ms;
          continue;
        }
        const words = seg.text.split(/\s+/).filter(Boolean);
        const start = at;
        this.at(start, () => {
          this.speaking = true;
          this.sink.voiceStart(this.sched.now());
        });
        words.forEach((_, i) => {
          this.at(start + (i + 1) * this.msPerWord - 40, () => this.sink.stt(words.slice(0, i + 1).join(" "), false, this.sched.now()));
        });
        const end = start + words.length * this.msPerWord;
        this.at(end, () => {
          this.speaking = false;
          this.sink.voiceEnd(this.sched.now());
        });
        this.at(end + this.sttFinalLagMs, () => this.sink.stt(seg.text, true, this.sched.now()));
        at = end;
      }
      this.at(at + this.sttFinalLagMs + 1, resolve);
    });
  }

  /** Total duration of a script in ms (for planning). */
  duration(script: string) {
    return parseScript(script).reduce((a, s) => a + (s.kind === "pause" ? s.ms : s.text.split(/\s+/).filter(Boolean).length * this.msPerWord), 0);
  }

  stop() {
    for (const id of this.timers) this.sched.clearTimeout(id);
    this.timers = [];
    if (this.speaking) {
      this.speaking = false;
      this.sink.voiceEnd(this.sched.now());
    }
  }

  private at(ms: number, fn: () => void) {
    this.timers.push(this.sched.setTimeout(fn, ms));
  }
}

export type ScriptSegment = { kind: "words"; text: string } | { kind: "pause"; ms: number };

export function parseScript(script: string): ScriptSegment[] {
  const out: ScriptSegment[] = [];
  const re = /\[pause\s+(\d+)\]/gi;
  let last = 0;
  for (const m of script.matchAll(re)) {
    const text = script.slice(last, m.index).trim();
    if (text) out.push({ kind: "words", text });
    out.push({ kind: "pause", ms: Number(m[1]) });
    last = (m.index ?? 0) + m[0].length;
  }
  const rest = script.slice(last).trim();
  if (rest) out.push({ kind: "words", text: rest });
  return out;
}
