import type { InterruptionType, Slots, TaskName } from "@wf/shared";
import type { ConvState } from "../core/types";

export type ScenarioStep = {
  /** What the user says. `[pause N]` inserts N ms of silence mid-utterance. */
  say: string;
  /** Start this step `delayMs` after the conversation enters `state` (used to interrupt mid-reply). */
  after?: { state: ConvState; delayMs: number };
  /** Otherwise: wait this long after the previous step (default: until the assistant is idle). */
  gapMs?: number;
};

export type ScenarioExpect = {
  interruption?: InterruptionType;
  /** No interruption merge should happen at all (e.g. backchannels). */
  noMerge?: boolean;
  finalTask?: TaskName | null;
  finalSlots?: Slots;
  parkedTask?: TaskName;
  /** The assistant must not start talking while the user is mid-utterance. */
  noPrematureCutoff?: boolean;
  minFalseBarges?: number;
  /** The last assistant reply must finish without being cut. */
  lastReplyCompleted?: boolean;
  lastReplyIncludes?: string[];
  lastReplyExcludes?: string[];
  maxStopLatencyMs?: number;
};

export type Scenario = {
  id: string;
  title: string;
  what: string;
  steps: ScenarioStep[];
  expect: ScenarioExpect;
  bonus?: boolean;
};

export const SCENARIOS: Scenario[] = [
  {
    id: "correction",
    title: "Correction",
    what: "User changes the destination while the assistant is confirming.",
    steps: [
      { say: "Book me a cab to the airport" },
      { after: { state: "ASSISTANT_SPEAKING", delayMs: 1200 }, say: "Wait, make that the railway station" },
    ],
    expect: {
      interruption: "correction",
      finalTask: "cab",
      finalSlots: { destination: "railway station", pickup: "current location" },
      lastReplyIncludes: ["railway station"],
      lastReplyExcludes: ["airport"],
      maxStopLatencyMs: 300,
    },
  },
  {
    id: "hesitation",
    title: "Hesitation",
    what: "User pauses mid-sentence to think. The assistant must not jump in.",
    steps: [{ say: "Remind me to um [pause 1500] call the electrician tomorrow at 10 am" }],
    expect: {
      noPrematureCutoff: true,
      finalTask: "reminder",
      finalSlots: { text: "call the electrician", datetime: "tomorrow 10 am" },
      lastReplyCompleted: true,
    },
  },
  {
    id: "addition",
    title: "Addition",
    what: "User adds a detail mid-reply. The destination must survive.",
    steps: [
      { say: "Book a cab to the airport" },
      { after: { state: "ASSISTANT_SPEAKING", delayMs: 1500 }, say: "Oh, and make it an SUV" },
    ],
    expect: { interruption: "addition", finalTask: "cab", finalSlots: { destination: "airport", cab_type: "SUV" }, lastReplyIncludes: ["SUV"] },
  },
  {
    id: "cancellation",
    title: "Cancellation",
    what: "User cancels while the reminder is being confirmed.",
    steps: [
      { say: "Set a reminder for 6 pm to call mom" },
      { after: { state: "ASSISTANT_SPEAKING", delayMs: 1000 }, say: "Actually, never mind" },
    ],
    expect: { interruption: "cancellation", finalTask: null, lastReplyIncludes: ["cancelled"] },
  },
  {
    id: "clarification",
    title: "Clarification",
    what: "User asks about something just said. Answer it, then finish what they did not hear.",
    steps: [
      { say: "Book me a cab to the airport" },
      { after: { state: "ASSISTANT_SPEAKING", delayMs: 2600 }, say: "What's Prime Sedan?" },
    ],
    expect: { interruption: "clarification", finalTask: "cab", finalSlots: { destination: "airport" }, lastReplyIncludes: ["larger", "confirm"] },
  },
  {
    id: "backchannel",
    title: "Backchannel",
    what: "User says \"mm-hmm\" and \"okay\" while listening. The assistant keeps going.",
    steps: [
      { say: "Tell me about the Taj Mahal" },
      { after: { state: "ASSISTANT_SPEAKING", delayMs: 2000 }, say: "mm-hmm" },
      { gapMs: 2500, say: "okay" },
    ],
    expect: { noMerge: true, minFalseBarges: 2, lastReplyCompleted: true, lastReplyIncludes: ["sunrise"] },
  },
  {
    id: "topic-change",
    title: "Topic change",
    what: "User asks something unrelated mid-booking. Answer it, keep the booking parked.",
    steps: [
      { say: "Book me a cab to the airport" },
      { after: { state: "ASSISTANT_SPEAKING", delayMs: 1200 }, say: "Hold on, what's the weather like in Mumbai today?" },
    ],
    expect: { interruption: "topic_change", parkedTask: "cab", lastReplyIncludes: ["degrees", "cab to the airport"] },
  },
  {
    id: "hinglish",
    title: "Hinglish correction",
    what: "Code-switched correction: \"nahi nahi, station jaana hai\".",
    bonus: true,
    steps: [
      { say: "Airport ke liye cab book karo" },
      { after: { state: "ASSISTANT_SPEAKING", delayMs: 1200 }, say: "nahi nahi, station jaana hai" },
    ],
    expect: { interruption: "correction", finalSlots: { destination: "railway station" } },
  },
  {
    id: "continuation",
    title: "Late continuation",
    what: "The assistant answered a short request; the user was still finishing it. Merge, don't restart.",
    bonus: true,
    steps: [{ say: "Book me a cab [pause 1100] to the airport" }],
    expect: { finalTask: "cab", finalSlots: { destination: "airport" }, lastReplyIncludes: ["airport"] },
  },
];
