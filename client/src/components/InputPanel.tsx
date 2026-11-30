import { useState } from "react";
import type { Conversation } from "../hooks/useConversation";
import { realScheduler } from "../io/scheduler";
import { speechRecognitionSupported } from "../io/webSpeechStt";
import { runScenario, type ScenarioResult } from "../scenarios/runner";
import { SCENARIOS } from "../scenarios/scenarios";

const QUICK = [
  "Book me a cab to the airport",
  "Wait, make that the railway station",
  "Remind me to um [pause 1500] call the electrician tomorrow at 10 am",
  "Oh, and make it an SUV",
  "What's Prime Sedan?",
  "mm-hmm",
  "Actually, never mind",
  "Hold on, what's the weather like in Mumbai today?",
  "Okay so let me explain the whole situation. [pause 9000] Our payment gateway times out after thirty seconds and the app retries the request [pause 14000] because the bank sometimes processes both. [pause 12000] So customers get charged twice and support refunds them by hand. [pause 8000] So what do you think we should fix first?",
];

export function InputPanel({ c, source }: { c: Conversation; source: "sim" | "mic" }) {
  const [text, setText] = useState("");
  const [running, setRunning] = useState<string | null>(null);
  const [result, setResult] = useState<ScenarioResult | null>(null);

  const say = (s: string) => {
    if (!s.trim()) return;
    void c.simUser.say(s);
  };

  const play = async (id: string) => {
    const sc = SCENARIOS.find((s) => s.id === id)!;
    setRunning(id);
    setResult(null);
    await c.orch.reset();
    const r = await runScenario(sc, c.orch, c.simUser, realScheduler);
    setResult(r);
    setRunning(null);
  };

  if (source === "mic") return <MicPanel c={c} />;

  return (
    <div className="space-y-3">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          say(text);
          setText("");
        }}
        className="flex gap-2"
      >
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder='Type what you "say". Use [pause 1500] for a thinking pause. Send while it talks to interrupt.'
          className="flex-1 rounded-lg bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder-zinc-600 ring-1 ring-zinc-800 outline-none focus:ring-sky-500/60"
        />
        <button className="rounded-lg bg-sky-600 px-4 text-sm font-semibold text-white hover:bg-sky-500">Say</button>
      </form>
      <div className="flex flex-wrap gap-1.5">
        {QUICK.map((q) => (
          <button key={q} onClick={() => say(q)} className="rounded-full bg-zinc-800/80 px-2.5 py-1 text-xs text-zinc-300 ring-1 ring-zinc-700/60 hover:bg-zinc-700">
            {q.length > 90 ? "Long explanation with 8–14 s thinking gaps" : q.replace(/\[pause \d+\]/, "…")}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 border-t border-zinc-800 pt-3">
        <span className="mr-1 text-xs text-zinc-500">Play a scenario:</span>
        {SCENARIOS.map((s) => (
          <button
            key={s.id}
            disabled={!!running}
            onClick={() => play(s.id)}
            title={s.what}
            className={`rounded-md px-2.5 py-1 text-xs font-medium ring-1 disabled:opacity-40 ${running === s.id ? "bg-amber-500/20 text-amber-200 ring-amber-500/40" : "bg-zinc-900 text-zinc-300 ring-zinc-700 hover:bg-zinc-800"}`}
          >
            {s.title}
          </button>
        ))}
      </div>
      {result && (
        <div className={`rounded-lg px-3 py-2 text-xs ${result.passed ? "bg-emerald-500/10 text-emerald-200" : "bg-rose-500/10 text-rose-200"}`}>
          <span className="font-semibold">{result.passed ? "✓ passed" : "✗ failed"}</span> · {SCENARIOS.find((s) => s.id === result.id)?.title} ({result.mode} mode)
          {result.failures.map((f) => (
            <div key={f}>· {f}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function MicPanel({ c }: { c: Conversation }) {
  const supported = speechRecognitionSupported();
  const m = c.mic;
  return (
    <div className="space-y-3">
      {!supported && (
        <div className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          Speech recognition isn't available in this browser. Use Chrome or Edge, or switch to Text simulation.
        </div>
      )}
      <div className="flex items-center gap-4">
        <button
          disabled={!supported}
          onClick={() => (m.on ? c.micInput.stop() : void c.micInput.start())}
          className={`flex h-14 w-14 items-center justify-center rounded-full text-2xl ring-4 transition disabled:opacity-40 ${m.on ? "bg-rose-500 text-white ring-rose-500/30" : "bg-zinc-100 text-zinc-900 ring-zinc-100/10 hover:bg-white"}`}
          aria-label={m.on ? "Stop microphone" : "Start microphone"}
        >
          {m.on ? "■" : "🎙"}
        </button>
        <div className="flex-1 space-y-1.5">
          <div className="h-2 overflow-hidden rounded bg-zinc-800">
            <div className="h-full bg-sky-500 transition-[width] duration-75" style={{ width: `${Math.round(m.level * 100)}%` }} />
          </div>
          <div className="text-xs text-zinc-500">
            {m.on ? (
              <>
                VAD: <span className="text-zinc-300">{m.vad === "silero" ? "Silero (neural)" : "energy fallback"}</span> · speech recognition: <span className="text-zinc-300">{m.stt}</span> (en-IN)
              </>
            ) : (
              "Microphone off. Start it, then just talk, pause, and interrupt naturally."
            )}
          </div>
          {m.error && <div className="text-xs text-rose-300">{m.error}</div>}
        </div>
      </div>
      <p className="text-[11px] text-zinc-500">
        Tip: with laptop speakers the assistant can hear itself. Choose “Speakers” below to barge in on recognised words instead of raw voice activity, or wear headphones for the fastest stop.
      </p>
    </div>
  );
}
