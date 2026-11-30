/** Chrome ends recognition sessions on its own (silence, ~60 s). Words still "interim" at that moment must not be lost. */
import { afterEach, expect, it } from "vitest";
import { WebSpeechStt } from "../io/webSpeechStt";

type Res = { isFinal: boolean; 0: { transcript: string } };
class FakeSR {
  static last: FakeSR;
  lang = ""; continuous = false; interimResults = false; maxAlternatives = 1;
  onresult: ((e: { resultIndex: number; results: Res[] }) => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  onstart: (() => void) | null = null;
  starts = 0;
  constructor() { FakeSR.last = this; }
  start() { this.starts++; }
  stop() {}
  abort() {}
  emit(results: [string, boolean][], resultIndex = 0) {
    this.onresult?.({ resultIndex, results: results.map(([t, f]) => ({ isFinal: f, 0: { transcript: t } })) });
  }
}

const g = globalThis as unknown as { window?: unknown };
afterEach(() => { delete g.window; });

it("promotes pending interim text to final when Chrome ends the session, then restarts", async () => {
  g.window = { webkitSpeechRecognition: FakeSR, setTimeout: (f: () => void, ms: number) => setTimeout(f, ms) };
  const got: [string, boolean][] = [];
  const stt = new WebSpeechStt({ onText: (t, f) => got.push([t, f]) });
  stt.start();
  const sr = FakeSR.last;
  sr.emit([["the payment gateway times out", true]]);
  sr.emit([["the payment gateway times out", true], ["and our app retries the", false]], 1);
  // User stops to think for 20 s; Chrome ends the session with the interim never finalised.
  sr.onend?.();
  expect(got).toEqual([
    ["the payment gateway times out", true],
    ["and our app retries the", false],
    ["and our app retries the", true],
  ]);
  await new Promise((r) => setTimeout(r, 80));
  expect(sr.starts).toBe(2); // restarted
  sr.onend?.(); // nothing pending: no duplicate
  expect(got.filter(([, f]) => f)).toHaveLength(2);
  stt.stop();
});
