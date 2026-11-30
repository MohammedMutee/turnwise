import type { InterruptionType } from "@wf/shared";
import type { ConvState } from "../core/types";

export const STATE_STYLE: Record<ConvState, { label: string; dot: string; text: string; bg: string; bar: string; hint: string }> = {
  IDLE: { label: "Idle", dot: "bg-zinc-500", text: "text-zinc-300", bg: "bg-zinc-800/60", bar: "bg-zinc-700", hint: "Listening for you" },
  USER_SPEAKING: { label: "User speaking", dot: "bg-sky-400", text: "text-sky-200", bg: "bg-sky-500/15", bar: "bg-sky-500", hint: "Capturing your words" },
  PAUSE_DETECTED: { label: "Pause detected", dot: "bg-amber-400", text: "text-amber-200", bg: "bg-amber-500/15", bar: "bg-amber-500", hint: "Finished, or just thinking?" },
  THINKING: { label: "Thinking", dot: "bg-violet-400", text: "text-violet-200", bg: "bg-violet-500/15", bar: "bg-violet-500", hint: "Preparing a reply" },
  ASSISTANT_SPEAKING: { label: "Assistant speaking", dot: "bg-emerald-400", text: "text-emerald-200", bg: "bg-emerald-500/15", bar: "bg-emerald-500", hint: "Talk any time to interrupt" },
  INTERRUPTED: { label: "Interrupted", dot: "bg-rose-400", text: "text-rose-200", bg: "bg-rose-500/15", bar: "bg-rose-500", hint: "Stopped. Listening to you" },
  RECOVERING: { label: "Recovering", dot: "bg-orange-400", text: "text-orange-200", bg: "bg-orange-500/15", bar: "bg-orange-500", hint: "Merging your change into the context" },
};

export const INTERRUPTION_STYLE: Record<InterruptionType, string> = {
  correction: "bg-rose-500/20 text-rose-200 ring-rose-500/40",
  addition: "bg-sky-500/20 text-sky-200 ring-sky-500/40",
  cancellation: "bg-zinc-500/20 text-zinc-200 ring-zinc-500/40",
  clarification: "bg-violet-500/20 text-violet-200 ring-violet-500/40",
  backchannel: "bg-zinc-700/40 text-zinc-400 ring-zinc-600/40",
  topic_change: "bg-amber-500/20 text-amber-200 ring-amber-500/40",
  continuation: "bg-teal-500/20 text-teal-200 ring-teal-500/40",
  noise: "bg-zinc-700/40 text-zinc-400 ring-zinc-600/40",
};

export const label = (s: string) => s.replace(/_/g, " ");
