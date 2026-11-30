import { useEffect, useRef } from "react";
import type { TranscriptItem } from "../orchestrator/Orchestrator";
import { INTERRUPTION_STYLE, label } from "./theme";

export function Transcript({ items }: { items: TranscriptItem[] }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => end.current?.scrollIntoView({ behavior: "smooth", block: "end" }), [items.length, items.at(-1)?.text]);

  if (!items.length) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center text-sm text-zinc-500">
        <p className="text-zinc-300">Say or type something like “Book me a cab to the airport”.</p>
        <p>Then interrupt while it answers: “Wait, make that the railway station.”</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3 p-4">
      {items.map((i) => (i.role === "user" ? <UserBubble key={i.key} item={i} /> : <AssistantBubble key={i.key} item={i} />))}
      <div ref={end} />
    </div>
  );
}

function UserBubble({ item }: { item: TranscriptItem }) {
  if (item.status === "ignored") {
    return (
      <div className="flex justify-end">
        <span className="rounded-full bg-zinc-800/60 px-3 py-1 text-xs text-zinc-500 ring-1 ring-zinc-700/60">
          “{item.text}” · {item.note ?? "ignored"}
        </span>
      </div>
    );
  }
  const tag = item.interruption;
  return (
    <div className="flex flex-col items-end gap-1">
      {tag && (
        <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ring-1 ${tag === "pending" ? "bg-rose-500/10 text-rose-300 ring-rose-500/30" : INTERRUPTION_STYLE[tag]}`}>
          {tag === "pending" ? "interrupting…" : `interruption · ${label(tag)}`}
        </span>
      )}
      <div className={`max-w-[80%] rounded-2xl rounded-br-sm px-4 py-2 text-[15px] leading-relaxed ${item.status === "listening" ? "bg-sky-500/10 text-sky-100 ring-1 ring-sky-500/30" : "bg-sky-600/90 text-white"}`}>
        {item.text}
        {item.status === "listening" && <span className="ml-1 inline-block h-3 w-1 animate-pulse rounded bg-sky-300 align-middle" />}
      </div>
    </div>
  );
}

function CueBubble({ item }: { item: TranscriptItem }) {
  return (
    <div className="flex items-center gap-2 pl-1 text-xs text-zinc-400">
      <span className="rounded-full bg-amber-500/10 px-2.5 py-1 italic text-amber-200/90 ring-1 ring-amber-500/30">“{item.text}”</span>
      <span className="text-zinc-600">check-in · your turn is still open</span>
    </div>
  );
}

function AssistantBubble({ item }: { item: TranscriptItem }) {
  if (item.status === "cue") return <CueBubble item={item} />;
  const full = item.text || "";
  const spoken = item.spoken ?? "";
  const unspoken = item.unspoken ?? "";
  const preparing = item.status === "preparing" || (item.status === "generating" && !full);

  return (
    <div className="flex flex-col items-start gap-1">
      <div className={`max-w-[85%] rounded-2xl rounded-bl-sm px-4 py-2 text-[15px] leading-relaxed ring-1 ${item.status === "interrupted" ? "bg-zinc-900 ring-rose-500/40" : "bg-zinc-800/80 ring-zinc-700/60"}`}>
        {preparing ? (
          <span className="flex items-center gap-2 text-zinc-400">
            <Dots /> {item.status === "preparing" ? "preparing a reply during your pause…" : "thinking…"}
          </span>
        ) : item.status === "interrupted" ? (
          <>
            <span className="text-zinc-100">{spoken}</span>
            <span className="mx-1 rounded bg-rose-500/20 px-1 text-xs font-semibold text-rose-300" title="The user interrupted here">
              ✂
            </span>
            <span className="text-zinc-500 line-through decoration-zinc-600">{unspoken}</span>
          </>
        ) : item.status === "speaking" ? (
          <>
            <span className="text-zinc-50">{spoken}</span> <span className="text-zinc-500">{unspoken}</span>
          </>
        ) : (
          <span className="text-zinc-100">{full}</span>
        )}
      </div>
      {item.status === "interrupted" && (
        <span className="pl-1 text-[11px] text-zinc-500">
          heard by user: solid · never said: struck through{item.approx ? " · cut point estimated from timing" : ""}
        </span>
      )}
      {item.note && item.status === "preparing" && <span className="pl-1 text-[11px] text-zinc-500">{item.note}</span>}
    </div>
  );
}

function Dots() {
  return (
    <span className="inline-flex gap-1">
      {[0, 1, 2].map((i) => (
        <span key={i} className="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400" style={{ animationDelay: `${i * 120}ms` }} />
      ))}
    </span>
  );
}
