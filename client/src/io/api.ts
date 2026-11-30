import type {
  ClassifyRequest,
  ClassifyResult,
  CommitRequest,
  HealthResponse,
  InterruptResponse,
  MergeInput,
  Mode,
  RespondRequest,
  SessionDTO,
  SseEvent,
} from "@wf/shared";

export interface ConversationApi {
  health(): Promise<HealthResponse>;
  createSession(mode: Mode): Promise<{ sessionId: string; session: SessionDTO }>;
  classify(req: ClassifyRequest, signal: AbortSignal): Promise<ClassifyResult>;
  /** Streams events to `onEvent`; resolves when the stream ends. Rejects with AbortError on abort. */
  respond(req: RespondRequest, signal: AbortSignal, onEvent: (e: SseEvent) => void): Promise<void>;
  interrupt(input: MergeInput, signal: AbortSignal): Promise<InterruptResponse>;
  commit(req: CommitRequest): Promise<{ session: SessionDTO }>;
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg;
    } catch {
      /* not json */
    }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

const post = (path: string, body: unknown, signal?: AbortSignal) =>
  fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });

export class HttpApi implements ConversationApi {
  constructor(private base = "") {}

  health() {
    return fetch(`${this.base}/api/health`).then((r) => json<HealthResponse>(r));
  }

  createSession(mode: Mode) {
    return post(`${this.base}/api/session`, { mode }).then((r) => json<{ sessionId: string; session: SessionDTO }>(r));
  }

  classify(req: ClassifyRequest, signal: AbortSignal) {
    return post(`${this.base}/api/turn/classify`, req, signal).then((r) => json<ClassifyResult>(r));
  }

  async respond(req: RespondRequest, signal: AbortSignal, onEvent: (e: SseEvent) => void) {
    const res = await post(`${this.base}/api/respond`, req, signal);
    if (!res.ok || !res.body) throw new Error(`respond failed: ${res.status}`);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const line = block.split("\n").find((l) => l.startsWith("data: "));
        if (line) onEvent(JSON.parse(line.slice(6)) as SseEvent);
      }
    }
  }

  interrupt(input: MergeInput, signal: AbortSignal) {
    return post(`${this.base}/api/interrupt`, input, signal).then((r) => json<InterruptResponse>(r));
  }

  commit(req: CommitRequest) {
    return post(`${this.base}/api/commit`, req).then((r) => json<{ session: SessionDTO }>(r));
  }
}
