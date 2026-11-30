import type { TtsEvent, TtsProvider } from "./tts";

/**
 * Browser SpeechSynthesis, one utterance per sentence chunk.
 *
 * Quirks handled:
 * - pause()/resume() is unreliable on some voices (notably network "Google" voices and Linux).
 *   If resume does not take effect within 250 ms, we cancel and re-speak the rest of the
 *   interrupted chunk from the last known word boundary, followed by the remaining queue.
 * - onboundary does not fire for many network voices: the tracker falls back to timing.
 * - voices load asynchronously.
 */
export class SpeechSynthTts implements TtsProvider {
  readonly name = "speechSynthesis";
  private cb: (e: TtsEvent) => void = () => {};
  private queue: { id: string; text: string; offset: number }[] = [];
  private current: { id: string; text: string; offset: number; boundary: number; utter: SpeechSynthesisUtterance; startedAt: number | null; pausedAt: number | null; pausedMs: number } | null = null;
  private paused = false;
  private voice: SpeechSynthesisVoice | null = null;
  private generation = 0;
  rate = 1.05;

  constructor() {
    const pick = () => {
      this.voice = pickVoice(speechSynthesis.getVoices());
    };
    pick();
    speechSynthesis.addEventListener?.("voiceschanged", pick);
    speechSynthesis.cancel();
  }

  get voiceName() {
    return this.voice ? `${this.voice.name} (${this.voice.lang}${this.voice.localService ? ", local" : ", network"})` : "default";
  }

  onEvent(cb: (e: TtsEvent) => void) {
    this.cb = cb;
  }

  speak(id: string, text: string) {
    this.queue.push({ id, text, offset: 0 });
    if (!this.current && !this.paused) this.next();
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    if (this.current) this.current.pausedAt = performance.now();
    speechSynthesis.pause();
    this.cb({ type: "paused", t: performance.now() });
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    const cur = this.current;
    if (!cur) {
      this.cb({ type: "resumed", t: performance.now() });
      this.next();
      return;
    }
    if (cur.pausedAt !== null) {
      cur.pausedMs += performance.now() - cur.pausedAt;
      cur.pausedAt = null;
    }
    let resumed = false;
    const onResume = () => (resumed = true);
    cur.utter.addEventListener("resume", onResume, { once: true });
    speechSynthesis.resume();
    this.cb({ type: "resumed", t: performance.now() });
    window.setTimeout(() => {
      if (resumed || this.current !== cur || this.paused) return;
      if (!speechSynthesis.paused && speechSynthesis.speaking) return; // resumed without firing the event
      // Fallback: restart the remainder of this chunk.
      // Word boundary if the voice reports them, otherwise estimate from speaking time.
      const est = cur.startedAt === null ? 0 : ((performance.now() - cur.startedAt - cur.pausedMs - 250) / 1000) * 14 * this.rate;
      const raw = cur.boundary > 0 ? cur.boundary : Math.max(0, Math.min(cur.text.length, Math.round(est)));
      const sp = cur.text.lastIndexOf(" ", raw);
      const restFrom = cur.boundary > 0 ? cur.boundary : sp < 0 ? 0 : sp + 1;
      const rest = cur.text.slice(restFrom);
      this.generation++;
      speechSynthesis.cancel();
      this.current = null;
      if (rest.trim()) this.queue.unshift({ id: cur.id, text: rest, offset: cur.offset + restFrom });
      this.next(true);
    }, 250);
  }

  cancel() {
    this.generation++;
    this.queue = [];
    this.current = null;
    this.paused = false;
    speechSynthesis.cancel();
  }

  private next(continuing = false) {
    const n = this.queue.shift();
    if (!n) {
      this.current = null;
      return;
    }
    const gen = this.generation;
    const u = new SpeechSynthesisUtterance(n.text);
    if (this.voice) u.voice = this.voice;
    u.lang = this.voice?.lang ?? "en-IN";
    u.rate = this.rate;
    const cur = { ...n, boundary: 0, utter: u, startedAt: null as number | null, pausedAt: null as number | null, pausedMs: 0 };
    this.current = cur;
    u.onstart = () => {
      if (gen !== this.generation) return;
      cur.startedAt = performance.now();
      if (!(continuing && n.offset > 0)) this.cb({ type: "start", id: n.id, t: performance.now() });
    };
    u.onboundary = (e) => {
      if (gen !== this.generation || e.name === "sentence") return;
      cur.boundary = e.charIndex;
      this.cb({ type: "boundary", id: n.id, charIndex: n.offset + e.charIndex, t: performance.now() });
    };
    u.onend = () => {
      if (gen !== this.generation || this.current !== cur) return;
      this.cb({ type: "end", id: n.id, t: performance.now() });
      this.current = null;
      if (!this.paused) this.next();
    };
    u.onerror = (e) => {
      if (gen !== this.generation || e.error === "interrupted" || e.error === "canceled") return;
      this.cb({ type: "error", id: n.id, t: performance.now(), message: e.error });
      this.current = null;
      this.next();
    };
    speechSynthesis.speak(u);
  }
}

/** Prefer a local Indian-English voice, then any local English voice. Local voices pause/resume reliably. */
export function pickVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  const en = voices.filter((v) => v.lang.toLowerCase().startsWith("en"));
  const score = (v: SpeechSynthesisVoice) =>
    (v.localService ? 4 : 0) + (v.lang === "en-IN" ? 3 : 0) + (/en-(GB|US)/.test(v.lang) ? 1 : 0) + (/natural|neural|premium/i.test(v.name) ? 1 : 0);
  return en.sort((a, b) => score(b) - score(a))[0] ?? voices[0] ?? null;
}

export function speechSynthesisSupported() {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}
