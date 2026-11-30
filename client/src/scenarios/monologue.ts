/**
 * Generates long, realistic "explaining something complex" monologues as SimulatedUser scripts,
 * with breathing pauses, thinking gaps after complete sentences, and trailing-off gaps mid-sentence.
 */

/** Sentences about a messy real-world problem. None contains a hand-over cue on its own. */
const SENTENCES = [
  "We run a food delivery app in three cities and the payment system has been failing in strange ways.",
  "Most of the failures happen between eight and ten at night when the order volume is highest.",
  "The payment gateway times out after thirty seconds and our app retries the request automatically.",
  "Sometimes the retry goes through while the first request also succeeds later on the bank side.",
  "That means some customers get charged twice for the same order and they are understandably angry.",
  "Our support team refunds them manually which takes almost two days per complaint.",
  "We added a queue in front of the payment service about a month ago to smooth out the spikes.",
  "The queue itself works fine but the workers read from it with a very small batch size.",
  "The second part of the problem is with the restaurant settlement report.",
  "Every morning the report shows totals that do not match what the bank actually deposited.",
  "Our finance person spends the first hour of every day reconciling it in a spreadsheet.",
  "We think the mismatch comes from the duplicate charges and the delayed refunds together.",
  "On top of that the mobile app caches the order status for five minutes.",
  "So a customer sees payment pending even after the money has already been taken.",
  "They then press the pay button again which creates yet another payment attempt.",
  "Our engineers suggested idempotency keys but nobody has had the time to build it properly.",
  "The gateway company also offers webhooks which we never configured.",
  "Right now we poll the gateway every minute to check the status of each payment.",
  "During peak hours that polling alone sends more than ten thousand requests.",
  "We are a small team of four developers and one of them is leaving next month.",
  "Management wants this fixed before the festival season when orders usually triple.",
  "I am worried that if we change too much at once we will break something else.",
  "We also have very little monitoring on the payment flow beyond basic error logs.",
  "The logs do not include the order identifier which makes tracing a single payment painful.",
];

/** Words where a speaker plausibly trails off mid-sentence. */
const TRAIL_WORDS = new Set(["the", "and", "because", "to", "with", "that", "of", "from", "for"]);

export type MonologueOptions = {
  seed: number;
  /** Approximate spoken length in ms (at the SimulatedUser's msPerWord). */
  targetMs: number;
  msPerWord: number;
  /** Long thinking gaps to insert (ms). Half after a full sentence, half trailing off mid-sentence. */
  thinkingGaps: number[];
  /** Short breathing pauses between sentences (ms range). */
  breath: [number, number];
  /** How the explanation ends. */
  ending: "question" | "statement" | "trailing";
  /** Start with "let me explain..." (announces a long turn). */
  announce: boolean;
};

export type Monologue = {
  script: string;
  /** Every spoken fragment, in order: all of them must reach the LLM. */
  fragments: string[];
  spokenMs: number;
  totalMs: number;
  gaps: { ms: number; kind: "after-sentence" | "mid-sentence" }[];
};

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 1_000_000) / 1_000_000;
  };
}

export function buildMonologue(o: MonologueOptions): Monologue {
  const r = rng(o.seed);
  const sentences: string[] = [];
  if (o.announce) sentences.push("Okay so let me explain the whole situation because it is a bit complicated.");
  let words = sentences.join(" ").split(" ").length;
  const targetWords = Math.ceil(o.targetMs / o.msPerWord);
  let i = Math.floor(r() * SENTENCES.length);
  while (words < targetWords) {
    const s = SENTENCES[i % SENTENCES.length];
    sentences.push(s);
    words += s.split(" ").length;
    i++;
  }
  if (o.ending === "question") sentences.push("So given all of that what do you think we should fix first?");
  if (o.ending === "statement") sentences.push("Anyway that is roughly where things stand at the moment.");

  // Decide where the long gaps go (never in the first or last sentence).
  const gapAt = new Map<number, { ms: number; kind: "after-sentence" | "mid-sentence" }>();
  o.thinkingGaps.forEach((ms, k) => {
    let idx = 1 + Math.floor(r() * Math.max(1, sentences.length - 2));
    while (gapAt.has(idx) && idx < sentences.length - 2) idx++;
    gapAt.set(idx, { ms, kind: k % 2 === 0 ? "after-sentence" : "mid-sentence" });
  });

  const parts: string[] = [];
  const fragments: string[] = [];
  const gaps: Monologue["gaps"] = [];
  let pauseMs = 0;
  sentences.forEach((sentence, idx) => {
    const gap = gapAt.get(idx);
    if (gap?.kind === "mid-sentence") {
      const w = sentence.split(" ");
      let cut = w.findIndex((x, j) => j > 2 && j < w.length - 2 && TRAIL_WORDS.has(x.toLowerCase()));
      if (cut < 0) cut = Math.floor(w.length / 2);
      const a = w.slice(0, cut + 1).join(" ");
      const b = w.slice(cut + 1).join(" ");
      parts.push(a, `[pause ${gap.ms}]`, b);
      fragments.push(a, b);
      gaps.push(gap);
      pauseMs += gap.ms;
    } else {
      parts.push(sentence);
      fragments.push(sentence);
    }
    if (idx < sentences.length - 1) {
      const ms = gap?.kind === "after-sentence" ? gap.ms : Math.round(o.breath[0] + r() * (o.breath[1] - o.breath[0]));
      if (gap?.kind === "after-sentence") gaps.push(gap);
      parts.push(`[pause ${ms}]`);
      pauseMs += ms;
    }
  });
  if (o.ending === "trailing") {
    parts.push("and the other thing that really worries me is the");
    fragments.push("and the other thing that really worries me is the");
  }
  const spokenMs = fragments.join(" ").split(/\s+/).length * o.msPerWord;
  return { script: parts.join(" "), fragments, spokenMs, totalMs: spokenMs + pauseMs, gaps };
}

/** Lowercase, strip punctuation, collapse spaces: for "does the LLM input contain this fragment" checks. */
export function norm(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}
