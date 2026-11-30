import type { InterruptionType } from "@wf/shared";
import type { ConvState } from "../core/types";
import type { SimulatedUser } from "../io/input";
import type { Scheduler } from "../io/scheduler";
import type { Orchestrator, Snapshot } from "../orchestrator/Orchestrator";
import type { Scenario } from "./scenarios";

export type ScenarioResult = {
  id: string;
  mode: Snapshot["mode"];
  passed: boolean;
  failures: string[];
  prematureCutoffs: number;
  interruptionTypes: InterruptionType[];
  stopLatencies: number[];
  eotLatencies: number[];
  falseBarges: number;
  userTurns: number;
  finalSlots: Snapshot["slots"];
  finalTask: Snapshot["task"];
  lastReply: string;
  durationMs: number;
};

const sleep = (sched: Scheduler, ms: number) => new Promise<void>((r) => sched.setTimeout(r, ms));

function waitFor(orch: Orchestrator, sched: Scheduler, pred: (s: Snapshot) => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (pred(orch.getSnapshot())) return resolve(true);
    let done = false;
    const unsub = orch.subscribe(() => {
      if (!done && pred(orch.getSnapshot())) finish(true);
    });
    const timer = sched.setTimeout(() => finish(false), timeoutMs);
    function finish(v: boolean) {
      done = true;
      unsub();
      sched.clearTimeout(timer);
      resolve(v);
    }
  });
}

/** Wait until the assistant has been idle for `quietMs`. */
async function waitIdle(orch: Orchestrator, sched: Scheduler, quietMs = 600, timeoutMs = 30_000) {
  const end = sched.now() + timeoutMs;
  while (sched.now() < end) {
    const ok = await waitFor(orch, sched, (s) => s.state === "IDLE", end - sched.now());
    if (!ok) return false;
    await sleep(sched, quietMs);
    if (orch.getSnapshot().state === "IDLE") return true;
  }
  return false;
}

/**
 * Plays a scenario through the real orchestrator with a simulated user.
 * Works on real time (in the UI) or virtual time (in tests).
 */
export async function runScenario(sc: Scenario, orch: Orchestrator, user: SimulatedUser, sched: Scheduler): Promise<ScenarioResult> {
  const started = sched.now();
  let prematureCutoffs = 0;

  for (let i = 0; i < sc.steps.length; i++) {
    const step = sc.steps[i];
    if (step.after) {
      const ok = await waitFor(orch, sched, (s) => s.state === step.after!.state, 20_000);
      if (!ok) break;
      await sleep(sched, step.after.delayMs);
    } else if (i > 0) {
      if (step.gapMs !== undefined) await sleep(sched, step.gapMs);
      else await waitIdle(orch, sched);
    }
    const intentionalInterrupt = !!step.after || step.gapMs !== undefined;
    let saying = true;
    // Watch for the assistant starting to talk while this (non-interrupting) utterance is still going.
    let speaking = false;
    const unsub = intentionalInterrupt
      ? () => {}
      : orch.subscribe(() => {
          const st: ConvState = orch.getSnapshot().state;
          if (st === "ASSISTANT_SPEAKING" && !speaking) {
            speaking = true;
            if (user.speaking || saying) prematureCutoffs++;
          }
        });
    await user.say(step.say);
    saying = false;
    unsub();
  }
  await waitIdle(orch, sched, 800);

  const s = orch.getSnapshot();
  const lastAssistant = [...s.transcript].reverse().find((t) => t.role === "assistant" && t.status !== "cue");
  const interruptionTypes = s.transcript
    .filter((t) => t.role === "user" && t.interruption && t.interruption !== "pending" && t.status !== "ignored")
    .map((t) => t.interruption as InterruptionType);
  const lastReply = lastAssistant?.text ?? "";

  const failures: string[] = [];
  const e = sc.expect;
  const lower = lastReply.toLowerCase();
  if (e.interruption && !interruptionTypes.includes(e.interruption)) failures.push(`expected a ${e.interruption} interruption, got [${interruptionTypes.join(", ") || "none"}]`);
  if (e.noMerge && Object.keys(s.metrics.merges).length) failures.push(`expected no merge, got ${JSON.stringify(s.metrics.merges)}`);
  if (e.finalTask !== undefined && s.task !== e.finalTask) failures.push(`task: expected ${e.finalTask}, got ${s.task}`);
  if (e.finalSlots) {
    for (const [k, v] of Object.entries(e.finalSlots)) {
      if ((s.slots[k] ?? null) !== v) failures.push(`slot ${k}: expected "${v}", got "${s.slots[k] ?? null}"`);
    }
  }
  if (e.parkedTask && s.parkedTask?.task !== e.parkedTask) failures.push(`expected parked ${e.parkedTask} task`);
  if (e.noPrematureCutoff && prematureCutoffs > 0) failures.push(`assistant cut in ${prematureCutoffs}× while the user was still talking`);
  if (e.minFalseBarges !== undefined && s.metrics.falseBarges.length < e.minFalseBarges) failures.push(`expected ≥${e.minFalseBarges} ignored backchannels, got ${s.metrics.falseBarges.length}`);
  if (e.lastReplyCompleted && lastAssistant?.status !== "done") failures.push(`last reply was ${lastAssistant?.status ?? "missing"}, expected completed`);
  for (const w of e.lastReplyIncludes ?? []) if (!lower.includes(w.toLowerCase())) failures.push(`last reply missing "${w}"`);
  for (const w of e.lastReplyExcludes ?? []) if (lower.includes(w.toLowerCase())) failures.push(`last reply should not mention "${w}"`);
  if (e.maxStopLatencyMs !== undefined && s.metrics.stopLatencies.some((l) => l > e.maxStopLatencyMs!)) failures.push(`stop latency over ${e.maxStopLatencyMs} ms: ${s.metrics.stopLatencies.join(", ")}`);

  return {
    id: sc.id,
    mode: s.mode,
    passed: failures.length === 0,
    failures,
    prematureCutoffs,
    interruptionTypes,
    stopLatencies: s.metrics.stopLatencies,
    eotLatencies: s.metrics.eotLatencies,
    falseBarges: s.metrics.falseBarges.length,
    userTurns: s.transcript.filter((t) => t.role === "user" && t.status !== "ignored").length,
    finalSlots: s.slots,
    finalTask: s.task,
    lastReply,
    durationMs: Math.round(sched.now() - started),
  };
}
