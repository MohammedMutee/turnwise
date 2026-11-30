/**
 * Deterministic, rule-based stand-in for the LLM.
 * Used by the server when LLM_MODE=mock and by client scenario tests.
 * It is intentionally narrow: it covers the demo scenarios, not general language.
 */
import type {
  ClassifyResult,
  Extraction,
  MergeResult,
  SlotUpdate,
  Slots,
  TaskName,
} from "./contracts.js";
import { FILLERS, TRAILING_INCOMPLETE, announcesMore, hasHandoffCue, isBackchannelOnly, isRequestLike, normalize, tokens } from "./lexicon.js";
import { applySlotUpdates, emptySlots } from "./slots.js";

const CAB_TYPES = ["prime sedan", "suv", "sedan", "mini", "auto", "xl"];
const ARTICLE_PLACES = new Set(["airport", "railway station", "bus stand", "mall", "office", "hospital", "station"]);

function clean(v: string): string {
  return v
    .split(" ")
    .filter((t) => !FILLERS.has(t) && t !== "please")
    .join(" ")
    .replace(/^(the|a|an)\s+/, "")
    .trim();
}

function canonPlace(v: string): string {
  const c = clean(v);
  if (c === "station" || c === "train station" || c === "railway") return "railway station";
  return c;
}

export function placePhrase(v: string | null | undefined): string {
  if (!v) return "your destination";
  if (v === "current location") return "your current location";
  return ARTICLE_PLACES.has(v) ? `the ${v}` : v;
}

const TIME_RE = /\b(?:(today|tomorrow|tonight)\s*)?(?:at\s+)?(\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}(?::\d{2})?(?=\s*(?:o'clock|baje)))\b(?:\s*(today|tomorrow|tonight))?/;

function findTime(n: string): string | null {
  const m = n.match(TIME_RE);
  if (!m) {
    const d = n.match(/\b(tomorrow|tonight|today)\b/);
    return d ? d[1] : null;
  }
  const day = m[1] ?? m[3];
  return [day, m[2].replace(/\s+/g, " ")].filter(Boolean).join(" ");
}

function findCabType(n: string): string | null {
  for (const t of CAB_TYPES) if (new RegExp(`\\b${t}\\b`).test(n)) return t === "suv" || t === "xl" ? t.toUpperCase() : t.replace(/\b\w/g, (c) => c.toUpperCase());
  return null;
}

function findDestination(n: string): string | null {
  const hinglish = n.match(/([a-z ]+?)\s+(?:ke liye|jaana hai|jana hai|chalo)/);
  if (hinglish) {
    const toks = hinglish[1].split(" ").filter((t) => !["nahi", "nahin", "cab", "book", "karo", "mujhe", "ek"].includes(t));
    const v = toks.slice(-2).join(" ");
    if (v) return canonPlace(v);
  }
  const m = n.match(/\bto (?:the )?([a-z ]+?)(?=\s+(?:at|by|from|for|tomorrow|today|tonight|and|please)\b|$)/);
  if (m && !/^(call|book|buy|pick|remind)\b/.test(m[1])) return canonPlace(m[1]);
  return null;
}

/** Normal-turn extraction: which task and which slots does this user turn set? */
export function mockExtract(text: string, task: TaskName | null, slots: Slots): Extraction {
  const n = tokens(text).filter((t) => !FILLERS.has(t)).join(" ");
  const updates: SlotUpdate[] = [];
  if (/\b(never ?mind|cancel|forget it|chhodo|rehne do)\b/.test(n) && task && task !== "chat") {
    return { task: null, task_cleared: true, slot_updates: [] };
  }
  const reminder = n.match(/\bremind(?:er)?\b/);
  const cab = /\b(cab|taxi|ride|uber|ola|gaadi)\b/.test(n);
  let newTask: TaskName | null = null;
  if (reminder) newTask = "reminder";
  else if (cab) newTask = "cab";
  const effective = newTask ?? task;
  const base = newTask && newTask !== task ? emptySlots(newTask) : slots;
  const set = (slot: string, value: string | null) => {
    if (!value) return;
    updates.push({ slot, op: base[slot] ? "replace" : "add", old: base[slot] ?? null, new: value });
  };

  if (effective === "cab") {
    set("destination", findDestination(n));
    const from = n.match(/\bfrom (?:the )?([a-z ]+?)(?=\s+(?:to|at)\b|$)/);
    if (from) set("pickup", canonPlace(from[1]));
    set("cab_type", findCabType(n));
    const t = findTime(n);
    if (t) set("time", t);
  } else if (effective === "reminder") {
    const what = n.match(/\bto ((?:call|buy|pay|send|email|book|pick|take|check|meet|water)[a-z ]*?)(?=\s+(?:at|tomorrow|today|tonight|by)\b|$)/);
    if (what) set("text", clean(what[1]));
    const t = findTime(n);
    if (t) set("datetime", t);
  }
  return { task: newTask, task_cleared: false, slot_updates: updates };
}

export function mockClassify(text: string): ClassifyResult {
  const toks = tokens(text);
  const last = toks.at(-1) ?? "";
  if (!toks.length) return { complete: false, p: 0.1, reason: "empty" };
  if (hasHandoffCue(text)) return { complete: true, p: 0.92, reason: "hands the turn over" };
  if (FILLERS.has(last) || TRAILING_INCOMPLETE.has(last))
    return { complete: false, p: 0.15, reason: `ends with "${last}"` };
  if (announcesMore(text)) return { complete: false, p: 0.1, reason: "announced more to come" };
  // A long explanation that ends on a plain statement may well continue.
  if (toks.length > 50) return { complete: false, p: 0.55, reason: "long explanation, no hand-over yet" };
  // A detailed statement with no request reads like the set-up of an explanation; a short remark expects a reply.
  if (!isRequestLike(text) && toks.length >= 12) return { complete: false, p: 0.5, reason: "statement, may continue" };
  return { complete: true, p: 0.85, reason: "reads as a complete request" };
}

export function mockMerge(
  input: { previous_user_turn: string; interruption_text: string; unspoken: string },
  task: TaskName | null,
  slots: Slots,
): MergeResult {
  const n = normalize(input.interruption_text);
  const base: MergeResult = {
    interruption_type: "continuation",
    confidence: 0.9,
    slot_updates: [],
    carry_over: [],
    task_change: null,
    unspoken_handling: "drop",
    needs_clarification: null,
    acknowledgement: "",
    needs_reply: true,
    reply_directive: "",
  };
  const carry = (changed: string[]) =>
    Object.keys(slots).filter((k) => slots[k] && !changed.includes(k));

  if (!n) return { ...base, interruption_type: "noise", unspoken_handling: "continue", reply_directive: "Continue where you left off." };

  if (isBackchannelOnly(n)) {
    return {
      ...base,
      interruption_type: "backchannel",
      unspoken_handling: "continue",
      carry_over: carry([]),
      reply_directive: "The user was just acknowledging. Continue with the part they have not heard yet, without repeating.",
    };
  }

  if (/\b(never ?mind|cancel( it| that)?|forget it|chhodo|rehne do|don't bother)\b/.test(n)) {
    return {
      ...base,
      interruption_type: "cancellation",
      acknowledgement: "Okay, cancelled.",
      needs_reply: false,
      slot_updates: Object.keys(slots)
        .filter((k) => slots[k])
        .map((k) => ({ slot: k, op: "remove" as const, old: slots[k], new: null })),
      reply_directive: "Nothing further. The task is cancelled.",
    };
  }

  if (/\b(weather|by the way|news|score|time is it)\b/.test(n)) {
    return {
      ...base,
      interruption_type: "topic_change",
      task_change: task && task !== "chat" ? { from: task, to: "chat", keep_previous: true } : null,
      carry_over: carry([]),
      acknowledgement: "Sure.",
      reply_directive: `Answer the new question briefly, then ask whether to continue the ${task ?? "previous"} task.`,
    };
  }

  const isQuestion = /^(what|what's|whats|which|how|why|is|kya)\b/.test(n) || /\?\s*$/.test(input.interruption_text);
  const isCorrection = /\b(make (that|it)|instead|change (it|that)|not the|nahi|nahin|i meant|i mean|actually|wait)\b/.test(n);
  const isAddition = /^(oh,? )?(and|also|plus|aur)\b/.test(n) || /\b(and also|also add|as well)\b/.test(n);

  if (isQuestion && !isCorrection) {
    return {
      ...base,
      interruption_type: "clarification",
      unspoken_handling: "continue",
      carry_over: carry([]),
      reply_directive: "Answer the question in one sentence, then continue with what the user has not heard yet.",
    };
  }

  if (isCorrection || isAddition) {
    const updates = interpretSlotChange(n, task, slots);
    const changed = updates.map((u) => u.slot);
    const allAdds = updates.length > 0 && updates.every((u) => u.op === "add");
    const type = isAddition || (allAdds && !/\b(make that|instead|nahi|not the|i meant)\b/.test(n)) ? "addition" : "correction";
    const after = applySlotUpdates(task, slots, updates).slots;
    const first = updates[0];
    const ack =
      type === "correction" && first
        ? `Got it, ${first.slot === "destination" || first.slot === "pickup" ? placePhrase(first.new) : first.new} instead.`
        : first
          ? `Sure, ${first.slot === "cab_type" ? `${/^[aeiou]|^SUV|^XL/i.test(first.new ?? "") ? "an" : "a"} ${first.new}` : first.new}.`
          : "Got it.";
    return {
      ...base,
      interruption_type: updates.length ? type : "continuation",
      slot_updates: updates,
      carry_over: carry(changed),
      unspoken_handling: "rephrase",
      acknowledgement: updates.length ? ack : "",
      reply_directive: `Confirm the updated ${task ?? "request"} using these details: ${Object.entries(after)
        .map(([k, v]) => `${k}=${v ?? "unknown"}`)
        .join(", ")}.`,
    };
  }

  // Default: the user was still finishing their request.
  const combined = `${input.previous_user_turn} ${input.interruption_text}`;
  const ext = mockExtract(combined, task, slots);
  return {
    ...base,
    interruption_type: "continuation",
    slot_updates: ext.slot_updates,
    carry_over: carry(ext.slot_updates.map((u) => u.slot)),
    reply_directive: `Treat this as one request: "${combined}".`,
  };
}

function interpretSlotChange(n: string, task: TaskName | null, slots: Slots): SlotUpdate[] {
  const updates: SlotUpdate[] = [];
  const push = (slot: string, value: string) =>
    updates.push({ slot, op: slots[slot] ? "replace" : "add", old: slots[slot] ?? null, new: value });

  if (task === "cab") {
    const type = findCabType(n);
    if (type) push("cab_type", type);
    const t = findTime(n);
    if (t) push("time", t);
    const from = n.match(/\bfrom (?:the )?([a-z ]+?)(?=\s+(?:to|at)\b|$)/);
    if (from) push("pickup", canonPlace(from[1]));
    let dest = findDestination(n);
    if (!dest) {
      const m = n.match(/\b(?:make (?:that|it)|change (?:it|that) to|i meant|instead of [a-z ]+? to)\s+(?:the |an? )?([a-z ]+?)(?=\s+instead\b|$)/);
      if (m && !findCabType(m[1]) && !findTime(m[1])) dest = canonPlace(m[1]);
    }
    if (!dest) {
      const hin = n.match(/\b(?:nahi|nahin)\b(?:\s+(?:nahi|nahin))?\s+([a-z ]+)/);
      if (hin) dest = findDestination(hin[1]) ?? canonPlace(hin[1].replace(/\b(jaana|jana|hai|ke|liye|chalo)\b/g, "").trim());
    }
    if (dest && !updates.some((u) => u.slot === "destination")) push("destination", dest);
  } else if (task === "reminder") {
    const t = findTime(n);
    if (t) push("datetime", t);
    const what = n.match(/\b(?:call|buy|pay|send|email|meet)\s+[a-z ]+/);
    if (what && !/\bat \d/.test(what[0])) push("text", clean(what[0]));
  }
  return updates;
}

/** Template replies. Long enough to be interrupted mid-way. */
export function mockReply(args: {
  userText: string;
  task: TaskName | null;
  slots: Slots;
  parkedTask?: { task: TaskName; slots: Slots } | null;
  merge?: { result: MergeResult; unspoken: string; prefaceSpoken: string };
}): string {
  const { task, slots, merge } = args;
  const parked = args.parkedTask ?? null;
  const n = normalize(args.userText);

  if (merge) {
    const r = merge.result;
    if (!r.needs_reply) return "";
    if (r.interruption_type === "backchannel" || r.interruption_type === "noise") return merge.unspoken;
    if (r.interruption_type === "clarification") {
      const answer = /prime/.test(n)
        ? "Prime Sedan is a larger, more comfortable car with top-rated drivers."
        : "Good question. That's the standard option most people pick.";
      const rest = merge.unspoken.trim();
      return rest ? `${answer} Anyway, ${rest.charAt(0).toLowerCase()}${rest.slice(1)}` : answer;
    }
    if (r.interruption_type === "topic_change") {
      const answer = /weather/.test(n)
        ? "It's around 31 degrees and humid in Mumbai today, with a chance of light rain in the evening."
        : "Here's the short answer to that.";
      const cabSlots = task === "cab" ? slots : parked?.task === "cab" ? parked.slots : null;
      const back = cabSlots ? ` Should I still book that cab to ${placePhrase(cabSlots.destination)}?` : "";
      return `${answer}${back}`;
    }
    if (task === "cab") {
      return `Your ${slots.cab_type ? `${slots.cab_type} ` : ""}cab to ${placePhrase(slots.destination)} is confirmed. The driver will reach ${placePhrase(slots.pickup)} in about 6 minutes.`;
    }
    if (task === "reminder") {
      return `Done, I'll remind you to ${slots.text ?? "do that"} ${slots.datetime ?? "later"}.`;
    }
    return "Okay. What would you like to do next?";
  }

  if (/taj mahal/.test(n)) {
    return "The Taj Mahal is a white marble mausoleum in Agra, built by the Mughal emperor Shah Jahan in memory of his wife Mumtaz Mahal. Construction began around 1632 and took roughly twenty years. It's considered the finest example of Mughal architecture, and it's a UNESCO World Heritage Site. The best time to visit is early morning, when the marble glows pink at sunrise.";
  }
  if (/\b(charged twice|double charg|duplicate charg|payment gateway|retries)\b/.test(n)) {
    return "Fix the double charges first. Add an idempotency key to every payment so a retry can never charge twice, and switch from polling to the gateway's webhooks. That also removes most of your settlement mismatch. Want me to outline the steps?";
  }
  if (tokens(args.userText).length > 60) {
    return "Got it, I followed all of that. Let me summarise the key points first, then we can decide what to tackle first.";
  }
  if (/weather/.test(n)) {
    return "It's around 31 degrees and humid in Mumbai today, with a chance of light rain in the evening.";
  }
  if (task === "cab") {
    if (!slots.destination) return "Sure. Where would you like to go?";
    const type = slots.cab_type ? `${/^[aeiou]|^SUV|^XL/i.test(slots.cab_type) ? "an" : "a"} ${slots.cab_type}` : "a Prime Sedan";
    return `Sure, booking ${type} to ${placePhrase(slots.destination)} from ${placePhrase(slots.pickup)}. Your Prime Sedan will cost about 650 rupees, and it arrives in about 6 minutes. Should I confirm the booking?`;
  }
  if (task === "reminder") {
    if (!slots.text) return "Sure. What should I remind you about?";
    if (!slots.datetime) return `Okay, I'll remind you to ${slots.text}. What time should I remind you?`;
    return `Done. I'll remind you to ${slots.text} ${slots.datetime}. I'll send a notification five minutes before as well, so you won't miss it. Anything else?`;
  }
  return "I can book cabs, set reminders, or answer quick questions. What would you like to do?";
}
