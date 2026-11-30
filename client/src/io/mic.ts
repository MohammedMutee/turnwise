import type { InputSink } from "./input";
import { startVad, type VadHandle } from "./vad";
import { WebSpeechStt } from "./webSpeechStt";

export type MicStatus = {
  on: boolean;
  vad: "silero" | "energy" | null;
  stt: string;
  level: number;
  error: string | null;
};

/** Microphone input: VAD for timing + Web Speech for words, both feeding the same sink as the simulator. */
export class MicInput {
  private stream: MediaStream | null = null;
  private vad: VadHandle | null = null;
  private stt: WebSpeechStt | null = null;
  status: MicStatus = { on: false, vad: null, stt: "off", level: 0, error: null };

  constructor(private sink: InputSink, private onStatus: (s: MicStatus) => void) {}

  private set(p: Partial<MicStatus>) {
    this.status = { ...this.status, ...p };
    this.onStatus(this.status);
  }

  async start(lang = "en-IN") {
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      let lastLevel = 0;
      this.vad = await startVad(this.stream, {
        onSpeechStart: (t) => this.sink.voiceStart(t),
        onSpeechEnd: (t) => this.sink.voiceEnd(t),
        onLevel: (l) => {
          if (Math.abs(l - lastLevel) > 0.05) {
            lastLevel = l;
            this.set({ level: l });
          }
        },
      });
      this.stt = new WebSpeechStt(
        {
          onText: (text, final) => this.sink.stt(text, final, performance.now()),
          onStatus: (s) => this.set({ stt: s }),
          onError: (e) => this.set({ error: `speech recognition: ${e}` }),
        },
        lang,
      );
      this.stt.start();
      this.set({ on: true, vad: this.vad.kind, error: null });
    } catch (err) {
      this.stop();
      this.set({ error: err instanceof Error ? err.message : String(err) });
    }
  }

  stop() {
    this.stt?.stop();
    this.vad?.stop();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stt = null;
    this.vad = null;
    this.stream = null;
    this.set({ on: false, vad: null, stt: "off", level: 0 });
  }
}
