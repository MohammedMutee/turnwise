import { useEffect, useState } from "react";
import { TASKS, type MergeResult } from "@wf/shared";
import { STATES } from "../core/types";
import type { LogEntry, Metrics, Snapshot } from "../orchestrator/Orchestrator";
import { STATE_STYLE, label } from "./theme";

export function Card({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="rounded-xl bg-zinc-900/70 ring-1 ring-zinc-800">
      <header className="flex items-center justify-between border-b border-zinc-800 px-4 py-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">{title}</h2>
        {right}
      </header>
      <div className="p-4">{children}</div>
    </section>
  );
}

// ------------------------------------------------------------------ state

export function StateStrip({ state }: { state: Snapshot["state"] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {STATES.map((s) => {
        const st = STATE_STYLE[s];
        const on = s === state;
        return (
          <span
            key={s}
            className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium transition-all ${on ? `${st.bg} ${st.text} ring-1 ring-current` : "text-zinc-600"}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${on ? `${st.dot} animate-pulse` : "bg-zinc-700"}`} />
            {s}
          </span>
        );
      })}
    </div>
  );
}

export function StateHero({ state, pause }: { state: Snapshot["state"]; pause?: Snapshot["pause"] }) {
  const st = STATE_STYLE[state];
  const [, tick] = useState(0);
  useEffect(() => {
    if (!pause?.hold) return;
    const id = window.setInterval(() => tick((n) => n + 1), 250);
    return () => window.clearInterval(id);
  }, [pause?.hold]);
  const holding = state === "PAUSE_DETECTED" && pause?.hold;
  const silence = pause ? Math.max(0, (performance.now() - pause.since) / 1000) : 0;
  const floor = pause ? Math.max(0, (performance.now() - pause.turnStartedAt) / 1000) : 0;
  return (
    <div className={`flex items-center gap-3 rounded-xl px-4 py-3 ${st.bg}`}>
      <span className="relative flex h-3 w-3">
        <span className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${st.dot}`} />
        <span className={`relative inline-flex h-3 w-3 rounded-full ${st.dot}`} />
      </span>
      <div>
        <div className={`text-lg font-semibold leading-tight ${st.text}`}>{holding ? "Holding the floor" : st.label}</div>
        <div className="text-xs text-zinc-400">
          {holding
            ? `${pause!.midThought ? "You trailed off mid-thought" : "No request yet"} · silent ${silence.toFixed(0)} s · you've spoken for ${floor >= 60 ? `${Math.floor(floor / 60)} min ${Math.round(floor % 60)} s` : `${Math.round(floor)} s`}. Take your time`
            : st.hint}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ slots

export function SlotCard({ snap }: { snap: Snapshot }) {
  const [, force] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => force((n) => n + 1), 500);
    return () => window.clearInterval(id);
  }, []);
  const now = performance.now();
  const recent = new Map(snap.slotChanges.filter((c) => now - c.at < 5000).map((c) => [c.slot, c]));
  const task = snap.task && snap.task !== "chat" ? snap.task : null;

  return (
    <Card title="Conversation state" right={task ? <span className="text-xs text-emerald-300">{TASKS[task].label}</span> : <span className="text-xs text-zinc-600">no active task</span>}>
      {task ? (
        <dl className="space-y-1.5">
          {Object.entries(snap.slots).map(([k, v]) => {
            const ch = recent.get(k);
            return (
              <div key={k} className={`flex items-baseline justify-between gap-3 rounded-md px-2 py-1 transition-colors ${ch ? "bg-amber-500/15 ring-1 ring-amber-500/40" : ""}`}>
                <dt className="text-xs text-zinc-500">{label(k)}</dt>
                <dd className="text-right text-sm">
                  {ch && ch.from && <span className="mr-2 text-zinc-500 line-through">{ch.from}</span>}
                  <span className={v ? "text-zinc-100" : "text-zinc-600"}>{v ?? "-"}</span>
                </dd>
              </div>
            );
          })}
        </dl>
      ) : (
        <p className="text-sm text-zinc-500">Start a cab booking or a reminder to see its details here.</p>
      )}
      {snap.parkedTask && (
        <div className="mt-3 rounded-md border border-dashed border-zinc-700 p-2 text-xs text-zinc-400">
          <span className="font-semibold text-zinc-300">Parked:</span> {TASKS[snap.parkedTask.task as "cab" | "reminder"]?.label ?? snap.parkedTask.task} ·{" "}
          {Object.entries(snap.parkedTask.slots)
            .filter(([, v]) => v)
            .map(([k, v]) => `${label(k)}: ${v}`)
            .join(", ")}
        </div>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ metrics

const pct = (xs: number[], q: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

export function MetricsPanel({ m }: { m: Metrics }) {
  const stopP95 = pct(m.stopLatencies, 0.95);
  const rows: [string, string, string?][] = [
    ["Stop latency p50 / p95", m.stopLatencies.length ? `${pct(m.stopLatencies, 0.5)} / ${stopP95} ms` : "-", stopP95 !== null ? (stopP95 < 300 ? "good" : "bad") : undefined],
    ["End-of-turn → first audio (median)", m.eotLatencies.length ? `${pct(m.eotLatencies, 0.5)} ms` : "-"],
    ["Barge-ins (confirmed / total)", `${m.bargeConfirmed} / ${m.bargeStarts}`],
    ["Echo, backchannel or noise absorbed", `${m.falseBarges.length}`],
    ["Early takes undone before audio", `${m.eotReverted}`],
    ["Turns completed", `${m.turns}`],
  ];
  return (
    <Card title="Metrics (this session)">
      <dl className="space-y-1.5 text-sm">
        {rows.map(([k, v, tone]) => (
          <div key={k} className="flex justify-between gap-3">
            <dt className="text-zinc-500">{k}</dt>
            <dd className={`tabular-nums ${tone === "good" ? "text-emerald-300" : tone === "bad" ? "text-rose-300" : "text-zinc-200"}`}>{v}</dd>
          </div>
        ))}
      </dl>
      {Object.keys(m.merges).length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {Object.entries(m.merges).map(([k, n]) => (
            <span key={k} className="rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300">
              {label(k)} × {n}
            </span>
          ))}
        </div>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ merge inspector

export function MergeInspector({ merge }: { merge: MergeResult | null }) {
  return (
    <Card title="Last interruption merge">
      {merge ? (
        <div className="space-y-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded bg-zinc-800 px-2 py-0.5 font-mono text-xs text-amber-200">{merge.interruption_type}</span>
            <span className="text-xs text-zinc-500">confidence {merge.confidence.toFixed(2)}</span>
            <span className="text-xs text-zinc-500">unspoken: {merge.unspoken_handling}</span>
          </div>
          {merge.slot_updates.map((u, i) => (
            <div key={i} className="font-mono text-xs text-zinc-300">
              {u.op} {u.slot}: <span className="text-zinc-500 line-through">{u.old ?? "∅"}</span> → <span className="text-emerald-300">{u.new ?? "∅"}</span>
            </div>
          ))}
          {merge.carry_over.length > 0 && <div className="text-xs text-zinc-500">kept: {merge.carry_over.join(", ")}</div>}
          {merge.acknowledgement && <div className="text-xs text-zinc-400">ack: “{merge.acknowledgement}”</div>}
          <details className="text-xs">
            <summary className="cursor-pointer text-zinc-500 hover:text-zinc-300">raw JSON</summary>
            <pre className="mt-2 max-h-56 overflow-auto rounded bg-zinc-950 p-2 text-[11px] text-zinc-400">{JSON.stringify(merge, null, 2)}</pre>
          </details>
        </div>
      ) : (
        <p className="text-sm text-zinc-500">Interrupt the assistant to see how your change is merged into the context.</p>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ log

const KIND_COLOR: Record<LogEntry["kind"], string> = {
  transition: "text-zinc-200",
  effect: "text-sky-300",
  event: "text-zinc-400",
  error: "text-rose-300",
  info: "text-zinc-500",
};

export function EventLog({ log }: { log: LogEntry[] }) {
  const t0 = log[0]?.t ?? 0;
  return (
    <Card title="Event log">
      <div className="max-h-64 space-y-0.5 overflow-auto font-mono text-[11px] leading-relaxed">
        {log.length === 0 && <p className="text-zinc-600">Nothing yet.</p>}
        {[...log].reverse().slice(0, 120).map((e, i) => (
          <div key={i} className="flex gap-2">
            <span className="w-12 shrink-0 text-right tabular-nums text-zinc-600">{((e.t - t0) / 1000).toFixed(2)}</span>
            <span className={KIND_COLOR[e.kind]}>{e.text}</span>
          </div>
        ))}
      </div>
    </Card>
  );
}
