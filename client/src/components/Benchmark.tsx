import { useState } from "react";
import { runBenchmark, summarize, type BenchmarkRow } from "../scenarios/benchmark";
import { Card } from "./Panels";

/** Runs every scenario in Naive and Aware mode on virtual time (mock brain) and compares them. */
export function Benchmark() {
  const [rows, setRows] = useState<BenchmarkRow[] | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      setRows(await runBenchmark());
    } finally {
      setBusy(false);
    }
  };

  const a = rows && summarize(rows.map((r) => r.aware));
  const n = rows && summarize(rows.map((r) => r.naive));

  return (
    <Card
      title="Benchmark: Naive vs Aware"
      right={
        <button onClick={run} disabled={busy} className="rounded-md bg-zinc-100 px-3 py-1 text-xs font-semibold text-zinc-900 hover:bg-white disabled:opacity-50">
          {busy ? "Running…" : rows ? "Run again" : "Run all scenarios"}
        </button>
      }
    >
      {!rows ? (
        <p className="text-sm text-zinc-500">
          Plays every demo scenario through the real state machine and orchestrator, in both modes, on simulated time with the deterministic mock brain. Takes about a second.
        </p>
      ) : (
        <div className="space-y-4">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-zinc-500">
              <tr>
                <th className="pb-2 font-medium">Metric</th>
                <th className="pb-2 text-right font-medium">Naive</th>
                <th className="pb-2 text-right font-medium">Aware</th>
              </tr>
            </thead>
            <tbody className="tabular-nums">
              <Row k="Scenarios passed" n={`${n!.passed}/${n!.total}`} a={`${a!.passed}/${a!.total}`} />
              <Row k="Premature cut-offs" n={n!.prematureCutoffs} a={a!.prematureCutoffs} />
              <Row k="Backchannels / noise absorbed" n={n!.falseBargesAbsorbed} a={a!.falseBargesAbsorbed} />
              <Row k="User turns needed" n={n!.userTurns} a={a!.userTurns} />
              <Row k="Stop latency p95 (sim)" n={`${n!.stopP95 ?? "-"} ms`} a={`${a!.stopP95 ?? "-"} ms`} />
              <Row k="EOT → audio median (sim)" n={`${n!.eotMedian ?? "-"} ms`} a={`${a!.eotMedian ?? "-"} ms`} />
            </tbody>
          </table>
          <div className="space-y-1">
            {rows.map((r) => (
              <div key={r.scenario.id} className="grid grid-cols-[1fr_auto_auto] items-start gap-3 text-xs">
                <span className="text-zinc-300">
                  {r.scenario.title}
                  {r.scenario.bonus && <span className="ml-1 text-zinc-600">(bonus)</span>}
                </span>
                <Badge ok={r.naive.passed} title={r.naive.failures.join("\n")} />
                <Badge ok={r.aware.passed} title={r.aware.failures.join("\n")} />
              </div>
            ))}
          </div>
          <p className="text-[11px] text-zinc-600">Hover a badge to see why it failed. Live accuracy depends on the LLM and STT; run scenarios live from the input panel.</p>
        </div>
      )}
    </Card>
  );
}

function Row({ k, n, a }: { k: string; n: string | number; a: string | number }) {
  return (
    <tr className="border-t border-zinc-800">
      <td className="py-1.5 text-zinc-400">{k}</td>
      <td className="py-1.5 text-right text-zinc-400">{n}</td>
      <td className="py-1.5 text-right font-semibold text-emerald-300">{a}</td>
    </tr>
  );
}

function Badge({ ok, title }: { ok: boolean; title: string }) {
  return (
    <span title={title || "passed"} className={`w-14 rounded px-1.5 py-0.5 text-center font-semibold ${ok ? "bg-emerald-500/15 text-emerald-300" : "bg-rose-500/15 text-rose-300"}`}>
      {ok ? "pass" : "fail"}
    </span>
  );
}
