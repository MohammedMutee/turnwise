/**
 * Word lists used by the turn detector, barge-in filter and the mock brain.
 * English + light Hinglish. All lowercase, matched on normalised tokens.
 */

export const FILLERS = new Set([
  "uh", "um", "umm", "uhh", "hmm", "er", "erm", "ah", "like",
  "matlab", "woh", "wo", "yaani", "toh", "basically",
]);

/** A turn ending on one of these is very likely unfinished. */
export const TRAILING_INCOMPLETE = new Set([
  // conjunctions
  "and", "but", "so", "or", "because", "then", "aur", "lekin", "par",
  // prepositions / articles / determiners
  "to", "the", "a", "an", "for", "at", "from", "in", "on", "of", "with", "by", "into",
  "my", "your", "this", "that", "some", "ko", "ka", "ki", "ke", "se", "mein",
  // auxiliaries that need a complement
  "is", "are", "was", "will", "would", "should", "can", "could", "me", "i", "i'm", "it's",
  "want", "need", "please",
]);

export const SELF_REPAIR = ["i mean", "actually", "no wait", "or rather", "matlab"];

export const BACKCHANNELS = new Set([
  "uh-huh", "uh huh", "mhm", "mm", "mmm", "mm-hmm", "mm hmm", "hmm", "okay", "ok", "right",
  "yeah", "yes", "yep", "sure", "got it", "i see", "cool", "alright", "haan", "ha", "accha",
  "achha", "theek", "theek hai", "ji", "haan ji",
]);

/** Cues that make an interruption unambiguous: confirm barge-in immediately. */
export const BARGE_CUES = new Set([
  "wait", "stop", "no", "nope", "actually", "hold", "sorry", "cancel", "change", "instead",
  "ruko", "nahi", "nahin", "arre", "excuse",
]);

/** Complete even though they are very short. */
export const SHORT_COMPLETE = new Set([
  "yes", "no", "yeah", "nope", "cancel", "stop", "thanks", "thank you", "haan", "nahi",
  "okay", "ok", "sure", "done", "bye", "hello", "hi",
]);

export const WH_WORDS = new Set([
  "what", "what's", "whats", "where", "when", "who", "why", "how", "which", "is", "are", "can",
  "could", "will", "do", "does", "kya", "kab", "kahan", "kaise",
]);

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[“”"]/g, "")
    .replace(/[.,!?;:…]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function tokens(text: string): string[] {
  const n = normalize(text);
  return n ? n.split(" ") : [];
}

/** True if the whole utterance consists only of backchannel words. */
export function isBackchannelOnly(text: string): boolean {
  const n = normalize(text);
  if (!n) return false;
  if (BACKCHANNELS.has(n)) return true;
  const toks = n.split(" ");
  return toks.length <= 4 && toks.every((t) => BACKCHANNELS.has(t) || t === "huh" || t === "hmm");
}

export function hasBargeCue(text: string): boolean {
  return tokens(text).some((t) => BARGE_CUES.has(t));
}

/**
 * Explicit turn hand-over: the speaker is asking us to respond now.
 * Checked on the tail of the turn, because speech recognition rarely adds punctuation.
 */
const HANDOFF_PATTERNS = [
  /\bwhat do you (think|suggest|recommend)\b/,
  /\bwhat (should|would|can|could) (i|we) do\b/,
  /\bwhat would you (do|suggest|recommend)\b/,
  /\bany (ideas|suggestions|thoughts|advice)\b/,
  /\b(can|could|would|will) you\b/,
  /\bplease (help|tell|explain|suggest|book|set|remind|summari[sz]e|advise)\b/,
  /\b(help me|tell me|explain (it|this|that)|summari[sz]e (it|this|that)|give me)\b/,
  /\b(that's|that is) (it|all|everything|about it)\b/,
  /\b(so yeah|over to you|your (thoughts|take|turn)|go ahead|you can (go|answer|respond))\b/,
  /\b(aap batao|batao|kya karu|kya karun|kya karna chahiye|bas itna|itna hi)\b/,
];
const HANDOFF_EXACT = new Set(["yes", "yeah", "yep", "go ahead", "yes go ahead", "yeah go ahead", "that's it", "thats it", "haan", "haan ji", "done", "ok go ahead", "okay go ahead"]);

const DANGLING = new Set(["and", "but", "so", "or", "because", "then", "the", "a", "an", "to", "of", "for", "with", "aur", "lekin", "toh"]);

export function hasHandoffCue(text: string): boolean {
  const toks = tokens(text);
  if (DANGLING.has(toks.at(-1) ?? "")) return false; // "...could you check the logs and" is not a hand-over
  const tail = toks.slice(-8).join(" ");
  const last3 = toks.slice(-3).join(" ");
  const last2 = toks.slice(-2).join(" ");
  const last1 = toks.slice(-1).join(" ");
  if (HANDOFF_EXACT.has(last3) || HANDOFF_EXACT.has(last2) || (HANDOFF_EXACT.has(last1) && toks.length <= 3)) return true;
  const m = HANDOFF_PATTERNS.map((re) => tail.match(re)).find(Boolean);
  if (!m) return false;
  // Reported speech is not a hand-over: "...and I asked him can you check the logs".
  const before = tail.slice(0, m.index ?? 0);
  if (/\b(asked|asks|said|says|told|tells|telling|asking|saying|like)\b( (him|her|them|me|us|the \w+))?\s*$/.test(before)) return false;
  return true;
}

/** The speaker announces a longer explanation is coming: hold the floor from the first pause. */
const ANNOUNCE = /\b(let me (explain|tell you|walk you through|describe|give you)|i (want|need|have|would like) to (explain|tell you|describe|walk you)|there (are|were) (two|three|four|five|several|a few|many|multiple) (things|problems|issues|reasons|parts|points|steps|questions)|to begin with|bear with me|long story|it's (a bit |kind of |quite )?(complicated|complex|long)|the (whole )?(situation|story|background|context) is|so basically|basically what happened|(one|a|just one) (more|last|other) thing|another thing|one other thing|on top of that|also one thing|ek aur baat|aur ek baat)\b/;

export function announcesMore(text: string): boolean {
  return ANNOUNCE.test(tokens(text).slice(-14).join(" "));
}

export function wordCount(text: string): number {
  return tokens(text).length;
}

/**
 * Does the turn ask for something (question, command, request, need)?
 * A plain statement ("our payment system keeps failing") is NOT a request: the speaker may be
 * setting up a longer explanation, so silence alone should not end their turn.
 */
const REQUEST_START = /^(please |hey |ok |okay |so |and |also |um |uh )*(book|remind|set|cancel|call|order|schedule|tell|show|explain|help|find|play|send|get|give|check|make|change|add|remove|what|what's|whats|how|why|when|where|who|which|is|are|can|could|would|will|should|do|does|did|may|shall|any|kya|kab|kahan|kaise)\b/;
const REQUEST_ANYWHERE = /\b((can|could|would|will) you|please|remind me|(i|we) (need|want|would like|'d like|wanna)|i'd like|karo|kar do|chahiye|batao|bataiye)\b/;

export function isRequestLike(text: string): boolean {
  const n = tokens(text).join(" ");
  return REQUEST_START.test(n) || REQUEST_ANYWHERE.test(n) || hasHandoffCue(text);
}
