/**
 * Web Speech API speech recognition (Chrome / Edge).
 * Emits final segments once and the current non-final text as an interim.
 * Auto-restarts: Chrome ends sessions on its own after silence or ~60 s.
 */
type SR = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: SREvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
};
type SREvent = { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> };

function ctor(): (new () => SR) | null {
  const w = window as unknown as { SpeechRecognition?: new () => SR; webkitSpeechRecognition?: new () => SR };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function speechRecognitionSupported() {
  return typeof window !== "undefined" && ctor() !== null;
}

export class WebSpeechStt {
  private rec: SR | null = null;
  private running = false;
  private restarts = 0;
  /** Interim text not yet finalised. Chrome drops it if the session ends, so we promote it ourselves. */
  private pendingInterim = "";

  constructor(
    private handlers: {
      onText: (text: string, final: boolean) => void;
      onStatus?: (status: string) => void;
      onError?: (error: string) => void;
    },
    public lang = "en-IN",
  ) {}

  start() {
    const C = ctor();
    if (!C) throw new Error("SpeechRecognition is not supported in this browser (use Chrome or Edge).");
    this.running = true;
    const rec = new C();
    rec.lang = this.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const text = r[0].transcript.trim();
        if (!text) continue;
        if (r.isFinal) {
          this.pendingInterim = "";
          this.handlers.onText(text, true);
        }
        else interim += ` ${text}`;
      }
      this.pendingInterim = interim.trim();
      if (this.pendingInterim) this.handlers.onText(this.pendingInterim, false);
    };
    rec.onerror = (e) => {
      if (e.error === "no-speech" || e.error === "aborted") return;
      this.handlers.onError?.(e.error);
      if (e.error === "not-allowed" || e.error === "service-not-allowed") this.running = false;
    };
    rec.onstart = () => this.handlers.onStatus?.("listening");
    rec.onend = () => {
      // Sessions end on their own (silence, ~60 s limits). Keep words that never got finalised.
      if (this.pendingInterim) {
        this.handlers.onText(this.pendingInterim, true);
        this.pendingInterim = "";
      }
      if (!this.running) return this.handlers.onStatus?.("stopped");
      this.restarts++;
      this.handlers.onStatus?.("reconnecting");
      // Restart on the next tick; Chrome rejects an immediate start() inside onend sometimes.
      window.setTimeout(() => {
        if (this.running) {
          try {
            rec.start();
          } catch {
            /* already started */
          }
        }
      }, 50);
    };
    this.rec = rec;
    rec.start();
  }

  stop() {
    this.running = false;
    this.rec?.abort();
    this.rec = null;
  }
}
