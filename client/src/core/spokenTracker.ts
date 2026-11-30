/**
 * Tracks which parts of a reply the user actually heard.
 * Exact when the TTS engine reports word boundaries; otherwise estimated from elapsed
 * speaking time and a per-voice calibrated speaking rate, snapped back to a word boundary.
 */
export type ChunkRecord = {
  id: string;
  text: string;
  state: "queued" | "speaking" | "done" | "cut";
  startedAt: number | null;
  endedAt: number | null;
  /** Total time spent paused while this chunk was speaking. */
  pausedMs: number;
  pausedAt: number | null;
  /** Last reported char index (exact), if the engine supports boundary events. */
  boundary: number | null;
  /** Characters heard when the chunk was cut. */
  cutAt: number | null;
  approx: boolean;
};

export type SpokenSnapshot = { spoken: string; unspoken: string; approx: boolean };

export const DEFAULT_CPS = 14;

export class SpokenTracker {
  chunks: ChunkRecord[] = [];
  /** Streamed text not yet chunked (or never spoken because the stream was aborted). */
  tail = "";
  private cpsSamples: number[] = [];

  constructor(private calibratedCps: number = DEFAULT_CPS) {}

  get cps() {
    if (!this.cpsSamples.length) return this.calibratedCps;
    const avg = this.cpsSamples.reduce((a, b) => a + b, 0) / this.cpsSamples.length;
    return avg;
  }

  add(id: string, text: string) {
    this.chunks.push({ id, text, state: "queued", startedAt: null, endedAt: null, pausedMs: 0, pausedAt: null, boundary: null, cutAt: null, approx: false });
  }

  get(id: string) {
    return this.chunks.find((c) => c.id === id);
  }

  onStart(id: string, t: number) {
    const c = this.get(id);
    if (c && c.state === "queued") {
      c.state = "speaking";
      c.startedAt = t;
    }
  }

  onBoundary(id: string, charIndex: number) {
    const c = this.get(id);
    if (c) c.boundary = Math.max(c.boundary ?? 0, charIndex);
  }

  onEnd(id: string, t: number) {
    const c = this.get(id);
    if (!c || c.state !== "speaking") return;
    c.state = "done";
    c.endedAt = t;
    const dur = (t - (c.startedAt ?? t) - c.pausedMs) / 1000;
    if (dur > 0.4 && c.text.length > 10) {
      this.cpsSamples.push(c.text.length / dur);
      if (this.cpsSamples.length > 8) this.cpsSamples.shift();
    }
  }

  onPause(t: number) {
    const c = this.speaking();
    if (c && c.pausedAt === null) c.pausedAt = t;
  }

  onResume(t: number) {
    const c = this.speaking();
    if (c && c.pausedAt !== null) {
      c.pausedMs += t - c.pausedAt;
      c.pausedAt = null;
    }
  }

  speaking() {
    return this.chunks.find((c) => c.state === "speaking");
  }

  /** Characters of chunk `c` heard by time `t`. */
  heardChars(c: ChunkRecord, t: number): { chars: number; approx: boolean } {
    if (c.state === "done") return { chars: c.text.length, approx: false };
    if (c.state === "queued") return { chars: 0, approx: false };
    if (c.state === "cut") return { chars: c.cutAt ?? 0, approx: c.approx };
    if (c.boundary !== null) return { chars: snapToWordEnd(c.text, c.boundary), approx: false };
    const pausedNow = c.pausedAt !== null ? t - c.pausedAt : 0;
    const elapsed = Math.max(0, t - (c.startedAt ?? t) - c.pausedMs - pausedNow) / 1000;
    const est = Math.min(c.text.length, Math.round(elapsed * this.cps));
    return { chars: snapBackToWord(c.text, est), approx: true };
  }

  /** Freeze the speaking chunk at time t and mark everything queued as unspoken. */
  cut(t: number) {
    const c = this.speaking();
    if (c) {
      const { chars, approx } = this.heardChars(c, c.pausedAt ?? t);
      c.state = "cut";
      c.cutAt = chars;
      c.approx = approx;
      c.endedAt = t;
    }
  }

  snapshot(t: number): SpokenSnapshot {
    const spoken: string[] = [];
    const unspoken: string[] = [];
    let approx = false;
    for (const c of this.chunks) {
      const h = this.heardChars(c, t);
      approx ||= h.approx && h.chars > 0 && h.chars < c.text.length;
      const a = c.text.slice(0, h.chars).trim();
      const b = c.text.slice(h.chars).trim();
      if (a) spoken.push(a);
      if (b) unspoken.push(b);
    }
    if (this.tail.trim()) unspoken.push(this.tail.trim());
    return { spoken: spoken.join(" "), unspoken: unspoken.join(" "), approx };
  }

  fullText() {
    return [...this.chunks.map((c) => c.text), this.tail.trim()].filter(Boolean).join(" ");
  }
}

function snapBackToWord(text: string, i: number) {
  if (i >= text.length) return text.length;
  if (i <= 0) return 0;
  const sp = text.lastIndexOf(" ", i);
  return sp < 0 ? 0 : sp;
}

/** A boundary index points at the start of the word being spoken; count it as heard up to its end. */
function snapToWordEnd(text: string, i: number) {
  if (i >= text.length) return text.length;
  const sp = text.indexOf(" ", i);
  return sp < 0 ? text.length : sp;
}
