/**
 * Barge-in decision (pure): after TTS was paused on voice onset, is this a real interruption,
 * our own echo, a backchannel ("uh-huh"), or noise?
 */
import { BACKCHANNELS, FILLERS, TRAILING_INCOMPLETE, hasBargeCue, isBackchannelOnly, tokens } from "@wf/shared";

export const BARGE = {
  confirmWindowMs: 350,
  /** Upper bound on how long audio stays paused while undecided. Web Speech text lags voice. */
  maxWindowMs: 1000,
  echoOverlap: 0.6,
} as const;

export type BargeDecision = { action: "confirm" | "resume" | "wait"; reason: string };

const isFunctionWord = (t: string) => TRAILING_INCOMPLETE.has(t) || FILLERS.has(t);
const contentTokens = (text: string) => tokens(text).filter((t) => !isFunctionWord(t));

/** Fraction of the heard content words that also appear in what we were just saying. */
export function echoOverlap(heard: string, ourSpeech: string): number {
  const h = contentTokens(heard);
  if (!h.length || !ourSpeech) return 0;
  const ours = new Set(tokens(ourSpeech));
  return h.filter((t) => ours.has(t)).length / h.length;
}

/** Needs at least two content words: "to" or "the" alone is no evidence of echo. */
export function isEcho(heard: string, ourSpeech: string): boolean {
  return contentTokens(heard).length >= 2 && echoOverlap(heard, ourSpeech) >= BARGE.echoOverlap;
}

/**
 * @param phase "early" = new evidence arrived inside the window; "window" = confirm window elapsed;
 *              "max" = we must decide now.
 */
export function decideBarge(args: {
  text: string;
  voiceActive: boolean;
  recentSpeech: string;
  phase: "early" | "window" | "max";
}): BargeDecision {
  const { text, voiceActive, recentSpeech, phase } = args;
  const toks = tokens(text);
  const echo = isEcho(text, recentSpeech);

  if (toks.length && hasBargeCue(text) && !echo) return { action: "confirm", reason: "interruption cue" };
  if (toks.length && echo) {
    return !voiceActive || phase !== "early" ? { action: "resume", reason: "echo of our own speech" } : { action: "wait", reason: "possible echo" };
  }
  if (toks.length && isBackchannelOnly(text)) {
    if (!voiceActive) return { action: "resume", reason: "backchannel" };
    if (phase === "max") return toks.length >= 3 ? { action: "confirm", reason: "kept talking" } : { action: "resume", reason: "backchannel" };
    return { action: "wait", reason: "backchannel so far" };
  }
  const content = toks.filter((t) => !BACKCHANNELS.has(t));
  if (content.length >= 2) return { action: "confirm", reason: "speech content" };
  if (content.length === 1) {
    if (phase === "early" && voiceActive) return { action: "wait", reason: "one word so far" };
    return { action: "confirm", reason: "speech content" };
  }
  // No words recognised yet.
  if (phase === "max") return voiceActive ? { action: "confirm", reason: "sustained voice" } : { action: "resume", reason: "noise" };
  return { action: "wait", reason: "waiting for words" };
}
