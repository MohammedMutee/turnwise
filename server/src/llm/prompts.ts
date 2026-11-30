import { slotsToText, type HistoryMessage, type Slots, type TaskName } from "@wf/shared";
import type { MergeContext, ReplyContext } from "./types.js";

// ---------------------------------------------------------------- reply

const PERSONA = `You are Turnwise, a real-time voice concierge. Everything you write is read aloud by a speech synthesizer.

How you speak:
- Use plain spoken English, 1 to 3 short sentences, and put the most important information first.
- Do not use markdown, lists, emoji, URLs or symbols that cannot be spoken. Write "rupees", not "₹".
- Ask for at most one missing detail at a time.
- Users may speak Indian English or Hinglish, and speech recognition may misspell place names, so infer the intended meaning from context.

What you can do (this is a demo environment, so all actions are simulated):
- Cab booking: book immediately once the destination is known. Pickup defaults to the user's current location and time to now. Make up a plausible ETA in minutes and a fare in rupees.
- Reminders: needs what to remind about and when. Confirm it is set.
- Quick questions (weather, facts, small talk): answer briefly. For weather or other live data, give a plausible demo answer and use "around" for numbers.

Assistant turns marked [interrupted] were cut off: the user heard only the text shown and nothing after it.`;

export function buildReplySystem(ctx: ReplyContext): string {
  const parts = [PERSONA, `\nCurrent state: ${slotsToText(ctx.task, ctx.slots)}`];
  if (ctx.parkedTask) {
    parts.push(`Parked task (the user switched topics; offer to resume it): ${slotsToText(ctx.parkedTask.task, ctx.parkedTask.slots)}`);
  }
  if (ctx.merge) {
    const m = ctx.merge;
    const r = m.result;
    const updates = r.slot_updates.map((u) => `${u.slot}: ${u.old ?? "(none)"} -> ${u.new ?? "(removed)"}`).join("; ");
    parts.push(
      [
        `\nINTERRUPTION. The user interrupted your previous reply.`,
        `They heard: "${m.spoken}"`,
        m.unspoken ? `They did NOT hear: "${m.unspoken}". Do not assume they know any of it.` : "",
        `Interruption type: ${r.interruption_type}.`,
        updates ? `Updated details: ${updates}.` : "",
        r.carry_over.length ? `Unchanged details that still apply: ${r.carry_over.join(", ")}.` : "",
        r.needs_clarification ? `Ask exactly this clarifying question: "${r.needs_clarification}"` : "",
        m.prefaceSpoken ? `You have ALREADY said "${m.prefaceSpoken}" out loud. Do not repeat it; continue straight after it.` : "",
        `Instruction: ${r.reply_directive}`,
        `Do not repeat anything the user already heard unless it changed. Keep it to 2 sentences at most.`,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return parts.join("\n");
}

export function historyToMessages(history: HistoryMessage[], userText: string) {
  const msgs: { role: "user" | "assistant"; content: string }[] = [];
  for (const h of history.slice(-16)) {
    const content = h.role === "assistant" && h.interrupted ? `${h.content} [interrupted]` : h.content;
    if (!content.trim()) continue;
    const last = msgs.at(-1);
    // The API needs alternating roles. Merge consecutive same-role turns.
    if (last && last.role === h.role) last.content += `\n${content}`;
    else msgs.push({ role: h.role, content });
  }
  if (msgs.length && msgs[0].role === "assistant") msgs.shift();
  const last = msgs.at(-1);
  if (last && last.role === "user") last.content += `\n${userText}`;
  else msgs.push({ role: "user", content: userText });
  return msgs;
}

// ---------------------------------------------------------------- extraction

export function buildExtractPrompt(args: { userText: string; task: TaskName | null; slots: Slots; history: HistoryMessage[] }) {
  const recent = args.history.slice(-4).map((h) => `${h.role}: ${h.content}`).join("\n");
  return `You track structured state for a voice concierge.
Tasks and their slots:
- cab: pickup, destination, time, cab_type (pickup defaults to "current location", time to "now")
- reminder: text, datetime
- chat: no slots (general questions)

${slotsToText(args.task, args.slots)}
Recent conversation:
${recent || "(none)"}

New user utterance (from speech recognition, may contain fillers and Hinglish): "${args.userText}"

Return:
- task: the task this utterance starts or continues. Use null if it does not change the active task (for example a side question).
- task_cleared: true only if the user cancels the active task.
- slot_updates: only slots this utterance explicitly sets or changes. Use short canonical values (for example "airport", "railway station", "SUV", "6 pm", "tomorrow 10 am", "call the electrician"). op is "add" if the slot was empty, "replace" if it had a value. old is the previous value or null.`;
}

// ---------------------------------------------------------------- end-of-turn classifier

export function buildClassifyPrompt(args: { transcript: string; lastAssistantText: string | null; turnDurationMs?: number; wordCount?: number }) {
  // Long monologues: the ending is what matters, and a short prompt keeps this call fast.
  const words = args.transcript.split(/\s+/).filter(Boolean);
  const tail = words.length > 160 ? `… ${words.slice(-160).join(" ")}` : args.transcript;
  const long = (args.turnDurationMs ?? 0) > 20_000 || words.length > 50;
  return `You decide whether a speaker in a voice conversation has finished their turn and wants a response now, or has only paused (to breathe, think, or find words) and will continue.
The text comes from live speech recognition, so punctuation is unreliable or missing.

Examples:
"book me a cab to the" -> incomplete
"book me a cab to the airport" -> complete
"remind me to call mom and" -> incomplete
"so basically what I want is" -> incomplete
"mujhe ek cab chahiye airport ke liye" -> complete
"uh" -> incomplete
(assistant asked "What time?") "5 pm" -> complete
${long ? `
This is a LONG turn: the speaker has been explaining something for ${Math.round((args.turnDurationMs ?? 0) / 1000)} seconds (${words.length} words).
People explaining something complex often stop for 10 to 30 seconds to think, even right after a finished sentence.
Interrupting them is far worse than waiting. Mark it complete only if the ending clearly hands the turn over:
a question to the assistant, a request ("can you…", "what should I do", "tell me…"), or a wrap-up ("that's it", "so yeah, that's the situation").
A plain statement in the middle of an explanation, an enumeration that is not finished ("first… second…"), or a trailing "and", "so" or "the" is incomplete.
` : ""}
${args.lastAssistantText ? `The assistant last said: "${args.lastAssistantText}"\n` : ""}User so far: "${tail}"

Return complete (boolean), p = probability the turn is complete (0 to 1), and a reason of at most 8 words.`;
}

// ---------------------------------------------------------------- interruption merge

export function buildMergePrompt(ctx: MergeContext) {
  const recent = ctx.recentHistory.slice(-4).map((h) => `${h.role}: ${h.content}`).join("\n");
  return `You are the interruption handler of a real-time voice assistant. The user interrupted the assistant mid-reply.
Work out what the interruption means and how the conversation state must change.

${slotsToText(ctx.task, ctx.slots)}
Earlier conversation:
${recent || "(none)"}

Previous user turn: "${ctx.previousUserTurn}"
Assistant reply, part the user HEARD: "${ctx.spoken}"${ctx.spokenIsApprox ? " (cut point is approximate, within a word or two)" : ""}
Assistant reply, part the user did NOT hear: "${ctx.unspoken}"
Interruption (speech recognition, may be Hinglish): "${ctx.interruptionText}"

interruption_type, one of:
- correction: changes a detail already given ("make that the railway station", "nahi, station")
- addition: adds a new detail ("and make it an SUV")
- cancellation: drops the task ("never mind", "chhodo")
- clarification: asks about something the assistant said ("what's Prime Sedan?")
- backchannel: only acknowledgement ("uh-huh", "okay", "haan")
- topic_change: an unrelated new request or question
- continuation: the user was still finishing the previous request
- noise: no meaningful content

Rules:
- slot_updates: only slots that change. op is replace, add or remove. old is the current value or null. Use short canonical values.
- carry_over: names of slots that keep their values.
- task_change: set it only for topic_change or when the task switches; keep_previous=true if the old task should be resumed later.
- unspoken_handling: drop if the unheard part is now obsolete, continue if it is still valid as is, rephrase if it is valid but needs the updated details.
- needs_clarification: a short question if the interruption is ambiguous, otherwise null.
- acknowledgement: at most 6 words, spoken immediately (for example "Got it, the railway station instead."). Use an empty string for backchannel and noise.
- needs_reply: false only when the acknowledgement alone fully handles the turn (usually cancellation).
- reply_directive: one sentence telling the reply writer what to say next.
- confidence: from 0 to 1.`;
}
