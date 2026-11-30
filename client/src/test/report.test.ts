import { it } from "vitest";
import type { Mode } from "@wf/shared";
import { FakeApi } from "../io/fakeApi";
import { SimulatedUser } from "../io/input";
import { VirtualScheduler } from "../io/scheduler";
import { SimulatedTts } from "../io/tts";
import { Orchestrator } from "../orchestrator/Orchestrator";
import { runScenario } from "../scenarios/runner";
import { SCENARIOS } from "../scenarios/scenarios";

it.skipIf(!(globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.REPORT)("scenario report (REPORT=1)", async () => {
  for (const mode of ["aware", "naive"] as Mode[]) for (const sc of SCENARIOS) {
    const sched = new VirtualScheduler();
    const orch = new Orchestrator({ sched, api: new FakeApi(sched), tts: new SimulatedTts(sched) }, { mode });
    await orch.init();
    const user = new SimulatedUser(sched, orch);
    let done = false;
    const p = runScenario(sc, orch, user, sched).then((r) => { done = true; return r; });
    for (let i = 0; i < 3000 && !done; i++) await sched.advance(20);
    const r = await p;
    const s = orch.getSnapshot();
    console.log(`\n=== ${sc.id} [${mode}] ${r.passed ? "PASS" : "FAIL " + r.failures.join("; ")}  stop=${r.stopLatencies} eot=${r.eotLatencies} premature=${r.prematureCutoffs}`);
    for (const t of s.transcript) console.log(`  ${t.role === "user" ? "U" : "A"} [${t.status}${t.interruption ? "/" + t.interruption : ""}] ${t.role === "assistant" && t.status === "interrupted" ? `"${t.spoken}" ✂ "${t.unspoken}"` : t.text}`);
    console.log("  slots:", s.task, JSON.stringify(s.slots), s.parkedTask ? "parked:" + JSON.stringify(s.parkedTask) : "");
  }
});
