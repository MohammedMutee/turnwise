/**
 * End-to-end over real HTTP/SSE against a running server (npm run dev), in real time.
 * Opt-in:  E2E=1 npx vitest run src/test/e2e.test.ts
 */
import { describe, expect, it } from "vitest";
import { HttpApi } from "../io/api";
import { SimulatedUser } from "../io/input";
import type { Scheduler } from "../io/scheduler";
import { SimulatedTts } from "../io/tts";
import { Orchestrator } from "../orchestrator/Orchestrator";
import { runScenario } from "../scenarios/runner";
import { SCENARIOS } from "../scenarios/scenarios";

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const nodeScheduler: Scheduler = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, Math.max(0, ms)) as unknown as number,
  clearTimeout: (id) => clearTimeout(id as unknown as NodeJS.Timeout),
};

describe.skipIf(!env.E2E)("e2e against the live server", () => {
  for (const sc of SCENARIOS) {
    it(sc.title, async () => {
      const api = new HttpApi(env.API_BASE ?? "http://localhost:3001");
      const orch = new Orchestrator({ sched: nodeScheduler, api, tts: new SimulatedTts(nodeScheduler, 30) });
      await orch.init();
      const user = new SimulatedUser(nodeScheduler, orch, 200);
      const r = await runScenario(sc, orch, user, nodeScheduler);
      if (!r.passed) console.log(sc.id, r.failures, r.lastReply);
      expect(r.failures).toEqual([]);
    }, 60_000);
  }
});
