/**
 * Adaptive end-of-turn detection (pure).
 * Scores how likely the current transcript is a finished turn, and maps that to how long
 * a silence we wait before taking the turn. Ambiguous cases also go to the LLM classifier.
 */
import type { Mode } from "@wf/shared";
import { FILLERS, SELF_REPAIR, SHORT_COMPLETE, TRAILING_INCOMPLETE, WH_WORDS, announcesMore, hasHandoffCue, isRequestLike, normalize, tokens } from "@wf/shared";

export const EOT = {
  naiveWaitMs: 700,
  shortWaitMs: 450,
  mediumWaitMs: 900,
  longWaitMs: 2000,
  /** Plain statement, no request: wait this long, then only a confident classifier ends the turn. */
  narrativeWaitMs: 1500,
  hardCapMs: 3000,
  highScore: 0.8,
  lowScore: 0.35,
  /** Start generating (silently) during the pause above this score. */
  speculateScore: 0.6,
  /** Classifier thresholds. */
  classifierCommit: 0.75,
  classifierExtend: 0.3,
} as const;

/**
 * Long turns (someone explaining something complex). People stop for 10 to 30 s to think,
 * often right after a complete-sounding sentence. Cutting in there is the worst failure,
 * so we hold the floor: no answer on a timeout, short check-ins instead.
 */
export const LONG = {
  /** A turn becomes "long" after this much floor time or this many words. */
  turnMs: 20_000,
  words: 50,
  /** Silence before asking the classifier (avoids a call at every breath). */
  classifyDelayMs: 1500,
  /** Classifier must be this sure before we answer a long turn with no hand-over cue... */
  classifierTake: 0.85,
  /** ...and even then we wait at least this long from the start of the silence. */
  confidentTakeMs: 2500,
  /** Clear hand-over ("what do you think?") wait. The classifier can still veto. */
  handoffWaitMs: 1200,
  /** Check-ins while holding: [after ms, text]. Ended sentence vs trailing off mid-sentence. */
  checkInsComplete: [
    [6000, "Should I go ahead, or is there more?"],
    [25_000, "I'm still listening. Say \"go ahead\" whenever you'd like me to respond."],
  ] as [number, string][],
  checkInsMidThought: [
    [6000, "Mm-hmm, take your time."],
    [30_000, "I'm still here. Carry on whenever you're ready."],
  ] as [number, string][],
  /** At most this many spoken check-ins per turn; after that we hold silently (the UI still shows it). */
  maxCuesPerTurn: 3,
  /** Used instead of repeating a check-in already asked in this turn. */
  repeatCue: "Mm-hmm.",
  /** After this much silence we take the turn anyway (the reply prompt handles unfinished turns). */
  holdCapMs: 60_000,
} as const;

export function isLongTurn(turnDurationMs: number, words: number) {
  return turnDurationMs >= LONG.turnMs || words >= LONG.words;
}

export const WEIGHTS = {
  bias: 0.6,
  trailingIncomplete: -3.0,
  selfRepair: -1.5,
  tooShort: -1.2,
  intentWithoutObject: -1.0,
  questionForm: 0.8,
  longEnough: 0.8,
  sttFinal: 0.4,
  answersQuestion: 1.0,
  handoffCue: 1.2,
  announcesMore: -2.0,
  narrative: -0.9,
};

export type TurnFeatures = {
  trailingIncomplete: boolean;
  selfRepair: boolean;
  tooShort: boolean;
  intentWithoutObject: boolean;
  questionForm: boolean;
  longEnough: boolean;
  sttFinal: boolean;
  answersQuestion: boolean;
  handoffCue: boolean;
  announcesMore: boolean;
  /** A statement with no question/request: silence alone must not end the turn. */
  narrative: boolean;
};

export type TurnEvaluation = {
  score: number;
  waitMs: number;
  ambiguous: boolean;
  features: TurnFeatures;
};

const INTENT = /\b(cab|taxi|ride|remind|reminder|book|set)\b/;
const HAS_OBJECT = /\b(to|for|at|from)\s+\S+\s*\S*$|\b(at|by)\s+\d|\b(tomorrow|today|tonight|now)\b|\bke liye\b/;

export function extractFeatures(text: string, opts: { sttFinal: boolean; lastAssistantText: string | null }): TurnFeatures {
  const toks = tokens(text);
  const norm = normalize(text);
  const last = toks.at(-1) ?? "";
  const handoffCue = hasHandoffCue(text);
  // "...what should we do about that" is a hand-over, not a trailing "that". (Real dangles like "and"/"the" never count as hand-overs.)
  const trailingIncomplete = !!last && (TRAILING_INCOMPLETE.has(last) || FILLERS.has(last)) && !handoffCue;
  const tail = toks.slice(-3).join(" ");
  const selfRepair = SELF_REPAIR.some((p) => tail.endsWith(p) || tail.includes(`${p} `));
  const askedQuestion = !!opts.lastAssistantText && /\?\s*$/.test(opts.lastAssistantText.trim());
  const tooShort = toks.length > 0 && toks.length <= 2 && !SHORT_COMPLETE.has(norm) && !askedQuestion;
  const intentWithoutObject = INTENT.test(norm) && !HAS_OBJECT.test(norm) && toks.length < 8;
  return {
    trailingIncomplete,
    selfRepair,
    tooShort,
    intentWithoutObject,
    questionForm: toks.length >= 3 && WH_WORDS.has(toks[0]) && !trailingIncomplete,
    longEnough: toks.length >= 4 && !trailingIncomplete,
    sttFinal: opts.sttFinal,
    answersQuestion: askedQuestion && toks.length >= 1 && !trailingIncomplete,
    handoffCue,
    announcesMore: announcesMore(text),
    narrative: toks.length >= 4 && !trailingIncomplete && !askedQuestion && !isRequestLike(text),
  };
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

export function scoreFeatures(f: TurnFeatures): number {
  let x = WEIGHTS.bias;
  for (const k of Object.keys(f) as (keyof TurnFeatures)[]) if (f[k]) x += WEIGHTS[k];
  return sigmoid(x);
}

export function evaluateTurn(
  text: string,
  opts: { mode: Mode; sttFinal: boolean; lastAssistantText: string | null },
): TurnEvaluation {
  const features = extractFeatures(text, opts);
  const score = scoreFeatures(features);
  if (opts.mode === "naive") return { score, waitMs: EOT.naiveWaitMs, ambiguous: false, features };
  if (features.narrative) return { score, waitMs: EOT.narrativeWaitMs, ambiguous: true, features };
  const waitMs = score >= EOT.highScore ? EOT.shortWaitMs : score <= EOT.lowScore ? EOT.longWaitMs : EOT.mediumWaitMs;
  return { score, waitMs: Math.min(waitMs, EOT.hardCapMs), ambiguous: score > EOT.lowScore && score < EOT.highScore, features };
}
