import express, { type NextFunction, type Request, type Response } from "express";
import {
  ClassifyRequestSchema,
  CommitRequestSchema,
  MergeInputSchema,
  ModeSchema,
  RespondRequestSchema,
  applyExtraction,
  applyMerge,
  type Extraction,
  type HealthResponse,
  type InterruptResponse,
  type MergeResult,
  type SseEvent,
} from "@wf/shared";
import { config } from "./config.js";
import type { LlmClient } from "./llm/types.js";
import { createSession, getSession, logEvent, toDTO, type Session } from "./state/sessionStore.js";

const FALLBACK_MERGE: MergeResult = {
  interruption_type: "clarification",
  confidence: 0,
  slot_updates: [],
  carry_over: [],
  task_change: null,
  unspoken_handling: "drop",
  needs_clarification: "Sorry, could you say that again?",
  acknowledgement: "",
  needs_reply: true,
  reply_directive: "Ask the user to repeat what they said.",
};

function withTimeout(ms: number, parent?: AbortSignal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`timeout after ${ms} ms`)), ms);
  parent?.addEventListener("abort", () => ctrl.abort(parent.reason), { once: true });
  return { signal: ctrl.signal, done: () => clearTimeout(timer) };
}

export function createApp(llm: LlmClient) {
  const app = express();
  app.use(express.json({ limit: "256kb" }));

  const requireSession = (id: string, res: Response): Session | null => {
    const s = getSession(id);
    if (!s) {
      res.status(404).json({ error: `unknown session ${id}` });
      return null;
    }
    return s;
  };

  app.get("/api/health", (_req, res) => {
    const body: HealthResponse = { ok: true, llmMode: llm.mode, replyModel: config.replyModel, fastModel: config.fastModel };
    res.json(body);
  });

  app.post("/api/session", (req, res) => {
    const mode = ModeSchema.catch("aware").parse(req.body?.mode);
    const s = createSession(mode);
    res.json({ sessionId: s.id, session: toDTO(s) });
  });

  app.get("/api/session/:id", (req, res) => {
    const s = requireSession(req.params.id, res);
    if (s) res.json({ ...toDTO(s), log: s.log });
  });

  // ------------------------------------------------------------ end-of-turn classifier
  app.post("/api/turn/classify", async (req, res, next) => {
    try {
      const body = ClassifyRequestSchema.parse(req.body);
      const s = requireSession(body.sessionId, res);
      if (!s) return;
      const lastAssistant = [...s.history].reverse().find((h) => h.role === "assistant")?.content ?? null;
      const t = withTimeout(config.classifyTimeoutMs);
      const started = Date.now();
      try {
        const result = await llm.classifyTurn(
          { transcript: body.transcript, lastAssistantText: lastAssistant, turnDurationMs: body.features?.turnDurationMs, wordCount: body.features?.wordCount },
          t.signal,
        );
        logEvent(s, "classify", { transcript: body.transcript.slice(-300), result, ms: Date.now() - started });
        res.json(result);
      } finally {
        t.done();
      }
    } catch (err) {
      next(err);
    }
  });

  // ------------------------------------------------------------ streamed spoken reply
  app.post("/api/respond", async (req, res, next) => {
    let body;
    try {
      body = RespondRequestSchema.parse(req.body);
    } catch (err) {
      return next(err);
    }
    const s = requireSession(body.sessionId, res);
    if (!s) return;

    const ctrl = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        ctrl.abort(new Error("client disconnected"));
        logEvent(s, "respond_aborted", { responseId: body.responseId });
      }
    });

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    const send = (e: SseEvent) => {
      if (!res.writableEnded && !ctrl.signal.aborted) res.write(`data: ${JSON.stringify(e)}\n\n`);
    };

    const pending = { userText: body.userText, fullText: "", extraction: null as Extraction | null, createdAt: Date.now() };
    s.pending.set(body.responseId, pending);

    // Slot extraction runs in parallel with the reply so it adds no latency.
    // Nothing touches session state until the turn is committed (speculative replies get aborted).
    const extraction = body.merge
      ? Promise.resolve(null)
      : llm
          .extract({ userText: body.userText, task: s.task, slots: s.slots, history: s.history }, ctrl.signal)
          .then((ext) => {
            pending.extraction = ext;
            const preview = previewExtraction(s, ext);
            send({ type: "slots", task: preview.task, slots: preview.slots, updates: ext.slot_updates });
            return ext;
          })
          .catch((err) => {
            if (!ctrl.signal.aborted) logEvent(s, "extract_error", String(err));
            return null;
          });

    try {
      for await (const delta of llm.streamReply(
        { history: s.history, userText: body.userText, task: s.task, slots: s.slots, parkedTask: s.parkedTask, merge: body.merge },
        ctrl.signal,
      )) {
        pending.fullText += delta;
        send({ type: "delta", text: delta });
      }
      await extraction;
      send({ type: "done", fullText: pending.fullText });
    } catch (err) {
      if (!ctrl.signal.aborted) {
        logEvent(s, "respond_error", String(err));
        send({ type: "error", message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  // ------------------------------------------------------------ interruption merge
  app.post("/api/interrupt", async (req, res, next) => {
    try {
      const body = MergeInputSchema.parse(req.body);
      const s = requireSession(body.sessionId, res);
      if (!s) return;

      // The interrupted turn really happened: commit its user text, its slots, and the part that was spoken.
      if (!s.committed.has(body.response_id)) {
        const pending = s.pending.get(body.response_id);
        if (pending?.extraction) applyExtraction(s, pending.extraction, body.previous_user_turn);
        s.pending.delete(body.response_id);
        s.committed.add(body.response_id);
        s.history.push({ role: "user", content: body.previous_user_turn });
        if (body.assistant_reply.spoken.trim()) {
          s.history.push({ role: "assistant", content: body.assistant_reply.spoken, interrupted: true });
        }
      }

      const t = withTimeout(config.mergeTimeoutMs);
      const started = Date.now();
      let result: MergeResult;
      try {
        result = await llm.merge(
          {
            previousUserTurn: body.previous_user_turn,
            spoken: body.assistant_reply.spoken,
            unspoken: body.assistant_reply.unspoken,
            spokenIsApprox: body.assistant_reply.spoken_is_approx,
            interruptionText: body.interruption_text,
            task: s.task,
            slots: s.slots,
            recentHistory: s.history.slice(-6, -2),
          },
          t.signal,
        );
        if (result.confidence < 0.4 && !result.needs_clarification && result.interruption_type !== "backchannel") {
          result = { ...result, needs_clarification: "Sorry, did you want to change something?" };
        }
      } catch (err) {
        logEvent(s, "merge_error", String(err));
        result = FALLBACK_MERGE;
      } finally {
        t.done();
      }
      applyMerge(s, result);
      logEvent(s, "merge", { input: body, result, ms: Date.now() - started });
      const out: InterruptResponse = { result, task: s.task, slots: s.slots, parkedTask: s.parkedTask };
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  // ------------------------------------------------------------ commit what was actually heard
  app.post("/api/commit", (req, res, next) => {
    try {
      const body = CommitRequestSchema.parse(req.body);
      const s = requireSession(body.sessionId, res);
      if (!s) return;
      const pending = s.pending.get(body.responseId);
      if (body.userText !== null) {
        if (pending?.extraction) applyExtraction(s, pending.extraction, body.userText);
        s.history.push({ role: "user", content: body.userText });
        if (body.spokenText.trim()) s.history.push({ role: "assistant", content: body.spokenText, interrupted: body.interrupted || undefined });
      } else if (body.spokenText.trim()) {
        // Continuation after a backchannel: extend the previous assistant turn.
        const last = s.history.at(-1);
        if (last?.role === "assistant") {
          last.content = `${last.content} ${body.spokenText}`.trim();
          last.interrupted = body.interrupted || undefined;
        } else s.history.push({ role: "assistant", content: body.spokenText });
      }
      s.pending.delete(body.responseId);
      logEvent(s, "commit", body);
      res.json({ ok: true, session: toDTO(s) });
    } catch (err) {
      next(err);
    }
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const isZod = typeof err === "object" && err !== null && (err as { name?: string }).name === "ZodError";
    const status = isZod ? 400 : 502;
    if (!isZod) console.error("[server]", err);
    if (!res.headersSent) res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  });

  return app;
}

/** What the slots would look like if this turn is committed (sent to the UI as a preview). */
function previewExtraction(s: Session, ext: Extraction) {
  const clone: Session = { ...s, slots: { ...s.slots }, parkedTask: s.parkedTask && { ...s.parkedTask } };
  applyExtraction(clone, ext, "");
  return { task: clone.task, slots: clone.slots };
}
