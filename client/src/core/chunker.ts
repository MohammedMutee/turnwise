/**
 * Turns streamed LLM text into speakable sentence chunks.
 * Short first chunk (fast first audio), no splits inside abbreviations or decimals,
 * and a size cap (Chrome's SpeechSynthesis can silently stop on long utterances).
 */
const ABBREV = /\b(dr|mr|mrs|ms|st|rs|no|vs|etc|e\.g|i\.e|approx|jr|sr|prof|inc|ltd|mt)\.$/i;

export const CHUNK = {
  firstChunkSoftLimit: 80,
  maxChunk: 200,
} as const;

export class SentenceChunker {
  private buf = "";
  private emitted = 0;

  /** Text received but not yet emitted as a chunk. */
  get pendingText() {
    return this.buf;
  }

  /** Add streamed text; returns any chunks that are now complete. */
  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut();
      if (cut < 0) break;
      const chunk = this.buf.slice(0, cut).trim();
      this.buf = this.buf.slice(cut);
      if (chunk) {
        out.push(chunk);
        this.emitted++;
      }
    }
    return out;
  }

  /** Stream ended: return whatever is left. */
  flush(): string[] {
    const rest = this.buf.trim();
    this.buf = "";
    if (!rest) return [];
    this.emitted++;
    return [rest];
  }

  private findCut(): number {
    const b = this.buf;
    for (let i = 0; i < b.length; i++) {
      const ch = b[i];
      if (".!?;\n".includes(ch)) {
        const next = b[i + 1];
        if (next === undefined) return -1; // need to see what follows
        if (ch === "." && /\d/.test(b[i - 1] ?? "") && /\d/.test(next)) continue; // 2.5
        if (!/\s/.test(next) && !`"')`.includes(next)) continue;
        if (ch === "." && ABBREV.test(b.slice(Math.max(0, i - 6), i + 1))) continue;
        if (ch === "." && /(^|\s)[A-Z]\.$/.test(b.slice(Math.max(0, i - 2), i + 1))) continue; // initials
        return i + 1;
      }
      const limit = this.emitted === 0 ? CHUNK.firstChunkSoftLimit : CHUNK.maxChunk;
      if (i >= limit && (ch === "," || (i >= CHUNK.maxChunk && ch === " "))) return i + 1;
    }
    return -1;
  }
}
