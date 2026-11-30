/**
 * In-memory API with the same behaviour as the server in LLM_MODE=mock, driven by a Scheduler.
 * Lets the scenario suite run the real orchestrator on virtual time, with no network.
 */
import {
  applyExtraction,
  applyMerge,
  mockClassify,
  mockExtract,
  mockMerge,
  mockReply,
  type ClassifyRequest,
  type CommitRequest,
  type Extraction,
  type HistoryMessage,
  type InterruptResponse,
  type MergeInput,
  type Mode,
  type RespondRequest,
  type SessionDTO,
  type SseEvent,
  type TaskState,
} from "@wf/shared";
import type { ConversationApi } from "./api";
import type { Scheduler } from "./scheduler";

type FakeSession = TaskState & { id: string; mode: Mode; history: HistoryMessage[]; pending: Map<string, Extraction | null>; committed: Set<string> };

export class FakeApi implements ConversationApi {
  sessions = new Map<string, FakeSession>();
  calls: { kind: string; body: unknown }[] = [];

  constructor(
    private sched: Scheduler,
    public latency = { classify: 120, merge: 250, firstToken: 400, perWord: 20 },
  ) {}

  private sleep(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
      const onAbort = () => {
        this.sched.clearTimeout(id);
        reject(new DOMException("aborted", "AbortError"));
      };
      const id = this.sched.setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private s(id: string) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`unknown session ${id}`);
    return s;
  }

  private dto(s: FakeSession): SessionDTO {
    return { id: s.id, mode: s.mode, task: s.task, slots: s.slots, parkedTask: s.parkedTask, history: s.history };
  }

  async health() {
    return { ok: true as const, llmMode: "mock" as const, replyModel: "fake", fastModel: "fake" };
  }

  async createSession(mode: Mode) {
    const s: FakeSession = { id: `fake_${this.sessions.size + 1}`, mode, task: null, slots: {}, parkedTask: null, history: [], pending: new Map(), committed: new Set() };
    this.sessions.set(s.id, s);
    return { sessionId: s.id, session: this.dto(s) };
  }

  async classify(req: ClassifyRequest, signal: AbortSignal) {
    this.calls.push({ kind: "classify", body: req });
    await this.sleep(this.latency.classify, signal);
    return mockClassify(req.transcript);
  }

  async respond(req: RespondRequest, signal: AbortSignal, onEvent: (e: SseEvent) => void) {
    this.calls.push({ kind: "respond", body: req });
    const s = this.s(req.sessionId);
    let task = s.task;
    let slots = s.slots;
    let ext: Extraction | null = null;
    if (!req.merge) {
      ext = mockExtract(req.userText, task, slots);
      const preview: TaskState = { task, slots: { ...slots }, parkedTask: s.parkedTask && { ...s.parkedTask } };
      applyExtraction(preview, ext, req.userText);
      task = preview.task;
      slots = preview.slots;
    }
    s.pending.set(req.responseId, ext);
    const text = mockReply({ userText: req.userText, task, slots, parkedTask: s.parkedTask, merge: req.merge });
    await this.sleep(this.latency.firstToken, signal);
    if (ext) onEvent({ type: "slots", task, slots, updates: ext.slot_updates });
    for (const w of text.match(/\S+\s*/g) ?? []) {
      onEvent({ type: "delta", text: w });
      await this.sleep(this.latency.perWord, signal);
    }
    onEvent({ type: "done", fullText: text });
  }

  async interrupt(input: MergeInput, signal: AbortSignal): Promise<InterruptResponse> {
    this.calls.push({ kind: "interrupt", body: input });
    const s = this.s(input.sessionId);
    if (!s.committed.has(input.response_id)) {
      const ext = s.pending.get(input.response_id);
      if (ext) applyExtraction(s, ext, input.previous_user_turn);
      s.committed.add(input.response_id);
      s.history.push({ role: "user", content: input.previous_user_turn });
      if (input.assistant_reply.spoken) s.history.push({ role: "assistant", content: input.assistant_reply.spoken, interrupted: true });
    }
    await this.sleep(this.latency.merge, signal);
    const result = mockMerge({ previous_user_turn: input.previous_user_turn, interruption_text: input.interruption_text, unspoken: input.assistant_reply.unspoken }, s.task, s.slots);
    applyMerge(s, result);
    return { result, task: s.task, slots: s.slots, parkedTask: s.parkedTask };
  }

  async commit(req: CommitRequest) {
    this.calls.push({ kind: "commit", body: req });
    const s = this.s(req.sessionId);
    const ext = s.pending.get(req.responseId);
    if (req.userText !== null) {
      if (ext) applyExtraction(s, ext, req.userText);
      s.history.push({ role: "user", content: req.userText });
      if (req.spokenText) s.history.push({ role: "assistant", content: req.spokenText, interrupted: req.interrupted || undefined });
    } else if (req.spokenText) {
      const last = s.history.at(-1);
      if (last?.role === "assistant") last.content = `${last.content} ${req.spokenText}`;
      else s.history.push({ role: "assistant", content: req.spokenText });
    }
    s.pending.delete(req.responseId);
    return { session: this.dto(s) };
  }
}
