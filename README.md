# Turnwise: an interruption-aware voice assistant

A real-time voice assistant that knows **when to listen, when to speak, when to stop, and how to handle interruptions without losing context**.

> **You:** "Book me a cab to the airport"
> **Turnwise:** "Sure, booking a Prime Sedan to the air—"
> **You:** "Wait, make that the railway station."
> **Turnwise** *(audio paused within ~1 ms of voice onset)*: "Got it, the railway station instead. Your cab to the railway station is confirmed…"

## Quick start (Docker, one command)

```bash
docker compose up --build
```

Open **http://localhost:3000** (Chrome or Edge for voice mode). **No API key or `.env` is needed**: without a key the app runs on its built-in deterministic demo model, and the header shows "Demo model · API key not set". To use Claude, put `ANTHROPIC_API_KEY=...` in a `.env` file next to `docker-compose.yml` (see `.env.example`) and run the same command.

## Local development

```bash
npm install
npm run dev          # API on :3001, client on http://localhost:5173 (hot reload)
```

By default the server runs a **deterministic mock brain**, so everything works with no API key. To use Claude:

```bash
cp .env.example .env     # set ANTHROPIC_API_KEY=...  (or run `ant auth login` and set LLM_MODE=live)
npm run dev
```

| Env | Default | Purpose |
|---|---|---|
| `LLM_MODE` | `live` if a key is set, else `mock` | `live` or `mock` |
| `REPLY_MODEL` | `claude-opus-5-5` | Spoken replies (streamed). `claude-sonnet-5-5` is a lower-latency option for voice. |
| `REPLY_EFFORT` | `low` | Effort for replies (latency matters more than depth here) |
| `FAST_MODEL` | `claude-haiku-5-5` | End-of-turn classifier, slot extraction, interruption merge |

Replies use server-side refusal fallbacks (`fallbacks: "default"`).

## Using it

- **Text simulation** (any browser): type what you "say". `[pause 1500]` inserts a thinking pause. Send a message while Turnwise is talking to interrupt it. Tick **Speak replies** to hear real audio.
- **Voice** (Chrome/Edge): press the mic and talk normally. Choose **Headphones** for the fastest barge-in (voice activity), or **Speakers** to barge in on recognised words only, so Turnwise doesn't interrupt itself.
- **Aware / Naive baseline**: the same app with fixed 700 ms end-of-turn, instant cancel and no context merge. Use it to show the difference.
- **Play a scenario**: scripted demos (correction, hesitation, addition, cancellation, clarification, backchannel, topic change, plus Hinglish and late continuation).
- **Benchmark**: runs every scenario in both modes on simulated time with the mock brain (about 1 s) and shows a comparison table.

## Architecture

```
Browser (React)                                              Node / Express
┌───────────────────────────────────────────────────┐       ┌──────────────────────────────┐
│ Mic ─► Silero VAD (when) ─┐                       │       │ /api/turn/classify  (Haiku)  │
│ Mic ─► Web Speech (what) ─┼─► Orchestrator ◄─────►│ HTTP  │ /api/respond   SSE (Opus)    │
│ Text simulator ───────────┘    │  ▲  executes     │ + SSE │ /api/interrupt merge (Haiku) │
│                                ▼  │  effects      │       │ /api/commit                  │
│              pure State Machine (core/)           │       │ in-memory sessions           │
│              ReplyPlayer ─► SpeechSynthesis       │       │ mock brain (LLM_MODE=mock)   │
└───────────────────────────────────────────────────┘       └──────────────────────────────┘
```

- **`client/src/core/`**: pure TypeScript with no browser APIs. `stateMachine.ts` (7 states: `transition(state, ctx, event) → {state, ctx, effects}`), `turnDetector.ts` (adaptive end-of-turn), `bargeIn.ts` (echo / backchannel / real interruption), `chunker.ts`, `spokenTracker.ts`.
- **`client/src/io/`**: every browser API sits behind an interface with a simulated twin (STT, VAD, TTS, scheduler, API). That is what makes Text Simulation Mode and the virtual-time tests possible.
- **`client/src/orchestrator/`**: runs the machine, executes effects, owns timers, streaming and the UI model.
- **`shared/`**: zod contracts (the merge contract lives here), slot logic, lexicons and the mock brain, used by both sides.
- **`server/`**: Express proxy. It never trusts LLM JSON (zod-validated, with a retry and a fallback) and aborts upstream generation when the client disconnects.

### Key ideas

1. **Pause first, decide second.** On voice onset during assistant speech, TTS is *paused* immediately. A 350 ms to 1 s window then decides whether this is a real interruption (cancel), or echo, a backchannel or noise (resume).
2. **Adaptive end-of-turn.** Heuristics score the transcript (trailing "to/the/and/um", self-repair, bare intents, answers to questions) and pick a 450 / 900 / 2000 ms wait. Ambiguous cases go to an LLM classifier in parallel. A **speculative reply** is generated during the pause and only played once the turn is confirmed.
3. **History records what was heard.** On interruption, only the *spoken* part of the reply is committed. The unspoken remainder goes to the merge step as "not delivered".
4. **Merge contract.** One structured call classifies the interruption, returns slot updates and carry-over, and says how to treat the unspoken text (see `shared/src/contracts.ts → MergeResultSchema`).

## Long turns (explaining something for minutes, with long thinking gaps)

People explaining something complex stop for 10–30 s to think, often right after a complete-sounding sentence. Turnwise handles this as follows:

- **A statement isn't a request.** A turn with no question or request ("our payment system keeps failing…") is never ended by silence alone. After 1.5 s the classifier must judge it finished; otherwise Turnwise **holds the floor**.
- **Long turns** (≥ 20 s or ≥ 50 words, or announced: "let me explain…", "one more thing…") hold the floor at every pause. Turnwise answers only on a **hand-over** ("what do you think?", "can you…", "that's it", "go ahead"; reported speech like "I asked him, can you…" doesn't count), a **confident classifier** (p ≥ 0.85, after ≥ 2.5 s), or the **60 s hold cap**.
- While holding, it speaks short **check-ins** that keep your turn open ("Mm-hmm, take your time." / "Should I go ahead, or is there more?"): each one at most once, max 3 per turn. Talking again just continues the same turn.
- A long "interruption" becomes a continuation of your original turn, not a short merge.
- When Chrome ends recognition during a silence, unfinalised words are promoted to final instead of being dropped.

Tested by `client/src/test/longTurn.test.ts`: 5- and 15-minute monologues with 10–30 s gaps (mid-sentence and after full sentences), plus a seeded fuzz of 25 random 2–6 minute monologues. Each must have **zero replies during thinking gaps** and **every spoken fragment in the final LLM request**.

## Tests

```bash
npm test                                              # server (23) + client (62), no network
REPORT=1 npx -w client vitest run src/test/report.test.ts   # print every scenario transcript, both modes
E2E=1 npx -w client vitest run src/test/e2e.test.ts         # all scenarios over real HTTP/SSE (needs npm run dev)
```

The scenario suite drives the **real orchestrator** on virtual time with a simulated user, simulated TTS and an in-memory API. It checks final slots, interruption types, premature cut-offs, ignored backchannels and reply content.

## Known limitations

- Web Speech recognition is Chrome/Edge only, needs a network connection, and its Hinglish accuracy is limited (`en-IN`).
- Many Chrome voices (the network "Google" ones) don't emit word boundaries, so the spoken/unspoken cut point is estimated from timing (flagged `approx`). Their `pause()`/`resume()` can be flaky; a resume fallback re-speaks from the estimated position.
- On laptop speakers the mic hears the assistant. Use **Speakers** mode (word-based barge-in plus an echo filter) or headphones.
- Not full-duplex speech-to-speech: we stop, listen and resume. Turn detection uses text and timing, not prosody.
- The mock brain is rule-based and only covers the demo phrasing. The Naive vs Aware gap it shows demonstrates the mechanics; re-run scenarios live with Claude for real numbers.
