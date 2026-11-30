import { useState } from "react";
import { Benchmark } from "./components/Benchmark";
import { InputPanel } from "./components/InputPanel";
import { Card, EventLog, MergeInspector, MetricsPanel, SlotCard, StateHero, StateStrip } from "./components/Panels";
import { Timeline } from "./components/Timeline";
import { Transcript } from "./components/Transcript";
import { useConversation } from "./hooks/useConversation";

const clock = () => performance.now();

export default function App() {
  const c = useConversation();
  const { snap } = c;
  const [source, setSource] = useState<"sim" | "mic">("sim");

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 antialiased">
      <header className="sticky top-0 z-10 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-6 gap-y-3 px-4 py-3">
          <div>
            <h1 className="text-base font-semibold tracking-tight">
              Turnwise <span className="font-normal text-zinc-500">· interruption-aware voice assistant</span>
            </h1>
            <p className="text-[11px] text-zinc-500">Knows when to listen, when to speak, when to stop, and what you meant.</p>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-2 text-xs">
            <Segmented
              value={snap.mode}
              onChange={(v) => c.orch.setMode(v as "aware" | "naive")}
              options={[
                ["aware", "Aware"],
                ["naive", "Naive baseline"],
              ]}
            />
            <Segmented
              value={source}
              onChange={(v) => {
                if (v === "sim") c.micInput.stop();
                setSource(v as "sim" | "mic");
              }}
              options={[
                ["sim", "Text simulation"],
                ["mic", "Voice"],
              ]}
            />
            <Segmented
              value={snap.bargeTrigger}
              onChange={(v) => c.orch.setMode(snap.mode, v as "vad" | "stt")}
              options={[
                ["vad", "Headphones"],
                ["stt", "Speakers"],
              ]}
              title="Headphones: barge in on voice activity (< 300 ms). Speakers: barge in on recognised words, ignoring our own echo."
            />
            <label className={`flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 ring-1 ring-zinc-800 ${c.realTts ? "" : "opacity-40"}`} title={c.voiceName ?? "No speech synthesis"}>
              <input type="checkbox" checked={c.speakAloud} disabled={!c.realTts} onChange={(e) => c.setSpeakAloud(e.target.checked)} className="accent-emerald-500" />
              Speak replies
            </label>
            <button onClick={() => void c.orch.reset()} className="rounded-md px-2.5 py-1 text-zinc-300 ring-1 ring-zinc-800 hover:bg-zinc-900">
              Reset
            </button>
            <LlmBadge c={c} />
          </div>
        </div>
      </header>

      {c.serverError && (
        <div className="mx-auto mt-4 max-w-7xl px-4">
          <div className="rounded-lg bg-rose-500/10 px-4 py-3 text-sm text-rose-200 ring-1 ring-rose-500/30">
            Can't reach the server ({c.serverError}). Start it with <code className="rounded bg-zinc-900 px-1">npm run dev</code> from the repo root.
          </div>
        </div>
      )}

      <main className="mx-auto grid max-w-7xl gap-4 px-4 py-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="flex min-w-0 flex-col gap-4">
          <section className="space-y-3 rounded-xl bg-zinc-900/70 p-4 ring-1 ring-zinc-800">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <StateHero state={snap.state} pause={snap.pause} />
              <StateStrip state={snap.state} />
            </div>
            <Timeline snap={snap} clock={clock} />
          </section>

          <section className="flex h-[46vh] min-h-[320px] flex-col overflow-hidden rounded-xl bg-zinc-900/40 ring-1 ring-zinc-800">
            <div className="flex-1 overflow-y-auto">
              <Transcript items={snap.transcript} />
            </div>
          </section>

          <Card title={source === "sim" ? "Text simulation input" : "Voice input"}>
            <InputPanel c={c} source={source} />
          </Card>

          <Benchmark />
        </div>

        <aside className="flex min-w-0 flex-col gap-4">
          <SlotCard snap={snap} />
          <MergeInspector merge={snap.lastMerge} />
          <MetricsPanel m={snap.metrics} />
          <EventLog log={snap.log} />
        </aside>
      </main>
    </div>
  );
}

function Segmented({ value, onChange, options, title }: { value: string; onChange: (v: string) => void; options: [string, string][]; title?: string }) {
  return (
    <div className="flex rounded-md bg-zinc-900 p-0.5 ring-1 ring-zinc-800" title={title}>
      {options.map(([v, l]) => (
        <button
          key={v}
          onClick={() => onChange(v)}
          className={`rounded px-2.5 py-1 font-medium transition ${value === v ? "bg-zinc-100 text-zinc-900" : "text-zinc-400 hover:text-zinc-200"}`}
        >
          {l}
        </button>
      ))}
    </div>
  );
}

function LlmBadge({ c }: { c: ReturnType<typeof useConversation> }) {
  const h = c.health;
  if (!h) return <span className="rounded-md px-2 py-1 text-zinc-600 ring-1 ring-zinc-800">server…</span>;
  return (
    <span
      className={`rounded-md px-2 py-1 font-medium ring-1 ${h.llmMode === "live" ? "bg-emerald-500/10 text-emerald-300 ring-emerald-500/30" : "bg-amber-500/10 text-amber-300 ring-amber-500/30"}`}
      title={h.llmMode === "live" ? `replies: ${h.replyModel} · fast: ${h.fastModel}` : "Deterministic mock brain. Set LLM_MODE=live with an API key to use Claude."}
    >
      {h.llmMode === "live" ? "Claude: live" : "Demo model · API key not set"}
    </span>
  );
}
