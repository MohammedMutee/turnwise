import type { Mode } from "@wf/shared";
import { FakeApi } from "../io/fakeApi";
import { SimulatedUser } from "../io/input";
import { VirtualScheduler } from "../io/scheduler";
import { SimulatedTts } from "../io/tts";
import { Orchestrator } from "../orchestrator/Orchestrator";
import { runScenario, type ScenarioResult } from "./runner";
import { SCENARIOS, type Scenario } from "./scenarios";

/** Play one scenario on virtual time with the deterministic mock brain. Takes milliseconds. */
export async function playVirtual(sc: Scenario, mode: Mode): Promise<ScenarioResult> {
  const sched = new VirtualScheduler();
  const orch = new Orchestrator({ sched, api: new FakeApi(sched), tts: new SimulatedTts(sched) }, { mode });
  await orch.init();
  const user = new SimulatedUser(sched, orch);
  let result: ScenarioResult | null = null;
  const p = runScenario(sc, orch, user, sched).then((r) => (result = r));
  for (let i = 0; i < 4000 && !result; i++) await sched.advance(20);
  return p;
}

export type BenchmarkRow = { scenario: Scenario; aware: ScenarioResult; naive: ScenarioResult };

export async function runBenchmark(scenarios = SCENARIOS): Promise<BenchmarkRow[]> {
  const rows: BenchmarkRow[] = [];
  for (const scenario of scenarios) {
    rows.push({ scenario, aware: await playVirtual(scenario, "aware"), naive: await playVirtual(scenario, "naive") });
  }
  return rows;
}

export function summarize(results: ScenarioResult[]) {
  const all = <T,>(f: (r: ScenarioResult) => T[]) => results.flatMap(f);
  const p = (xs: number[], q: number) => {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
  };
  return {
    passed: results.filter((r) => r.passed).length,
    total: results.length,
    prematureCutoffs: results.reduce((a, r) => a + r.prematureCutoffs, 0),
    falseBargesAbsorbed: results.reduce((a, r) => a + r.falseBarges, 0),
    userTurns: results.reduce((a, r) => a + r.userTurns, 0),
    stopP95: p(all((r) => r.stopLatencies), 0.95),
    eotMedian: p(all((r) => r.eotLatencies), 0.5),
  };
}
