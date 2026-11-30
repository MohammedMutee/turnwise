import { describe, expect, it } from "vitest";
import { SCENARIOS } from "../scenarios/scenarios";
import { playVirtual as play } from "../scenarios/benchmark";

describe("demo scenarios (aware mode, virtual time, mock brain)", () => {
  for (const sc of SCENARIOS) {
    it(`${sc.title}: ${sc.what}`, async () => {
      const r = await play(sc, "aware");
      expect(r.failures, `${sc.id}: last reply "${r.lastReply}"`).toEqual([]);
    });
  }
});

describe("naive baseline fails where it should", () => {
  it.each([
    ["hesitation", /cut in/],
    ["backchannel", /ignored backchannels|completed|no merge/],
    ["correction", /interruption|airport/],
  ])("%s", async (id, failure) => {
    const r = await play(SCENARIOS.find((s) => s.id === id)!, "naive");
    expect(r.passed).toBe(false);
    expect(r.failures.join(" | ")).toMatch(failure);
  });
});
