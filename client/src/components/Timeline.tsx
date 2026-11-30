import { useEffect, useState } from "react";
import type { Snapshot } from "../orchestrator/Orchestrator";
import { STATE_STYLE } from "./theme";

const WINDOW_MS = 20_000;

/** Live swimlane: who is talking, and which state the machine is in, over the last 20 s. */
export function Timeline({ snap, clock }: { snap: Snapshot; clock: () => number }) {
  const [now, setNow] = useState(clock());
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      setNow(clock());
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [clock]);

  const start = now - WINDOW_MS;
  const pos = (t: number) => `${Math.max(0, ((t - start) / WINDOW_MS) * 100)}%`;
  const width = (a: number, b: number | null) => `${Math.max(0.3, ((Math.min(b ?? now, now) - Math.max(a, start)) / WINDOW_MS) * 100)}%`;
  const visible = <T extends { from: number; to: number | null }>(xs: T[]) => xs.filter((x) => (x.to ?? now) >= start);

  return (
    <div className="space-y-1.5 text-[11px] text-zinc-500">
      {(["user", "assistant"] as const).map((who) => (
        <div key={who} className="flex items-center gap-2">
          <span className="w-16 shrink-0 text-right">{who === "user" ? "You" : "Turnwise"}</span>
          <div className="relative h-4 flex-1 overflow-hidden rounded bg-zinc-900 ring-1 ring-zinc-800">
            {visible(snap.voice.filter((v) => v.who === who)).map((v, i) => (
              <div key={i} className={`absolute inset-y-0.5 rounded-sm ${who === "user" ? "bg-sky-500/80" : "bg-emerald-500/80"}`} style={{ left: pos(v.from), width: width(v.from, v.to) }} />
            ))}
          </div>
        </div>
      ))}
      <div className="flex items-center gap-2">
        <span className="w-16 shrink-0 text-right">State</span>
        <div className="relative h-4 flex-1 overflow-hidden rounded bg-zinc-900 ring-1 ring-zinc-800">
          {visible(snap.states).map((s, i) => (
            <div key={i} className={`absolute inset-y-0 ${STATE_STYLE[s.state].bar} opacity-80`} style={{ left: pos(s.from), width: width(s.from, s.to) }} title={s.state} />
          ))}
        </div>
      </div>
      <div className="flex justify-between pl-[4.5rem]">
        <span>−20 s</span>
        <span>now</span>
      </div>
    </div>
  );
}
