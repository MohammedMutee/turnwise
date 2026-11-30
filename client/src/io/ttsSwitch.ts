import type { TtsEvent, TtsProvider } from "./tts";

/** Lets the UI swap between simulated and real TTS without rebuilding the orchestrator. */
export class TtsSwitch implements TtsProvider {
  private cb: (e: TtsEvent) => void = () => {};
  constructor(private target: TtsProvider) {
    target.onEvent((e) => this.cb(e));
  }
  get name() {
    return this.target.name;
  }
  get current() {
    return this.target;
  }
  setTarget(t: TtsProvider) {
    if (t === this.target) return;
    this.target.cancel();
    this.target = t;
    t.onEvent((e) => this.cb(e));
  }
  speak(id: string, text: string) {
    this.target.speak(id, text);
  }
  pause() {
    this.target.pause();
  }
  resume() {
    this.target.resume();
  }
  cancel() {
    this.target.cancel();
  }
  onEvent(cb: (e: TtsEvent) => void) {
    this.cb = cb;
  }
}
