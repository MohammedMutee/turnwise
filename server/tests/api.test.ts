import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { InterruptResponse, SseEvent } from "@wf/shared";
import { createApp } from "../src/app.js";
import { createMockClient } from "../src/llm/mockClient.js";
import type { LlmClient } from "../src/llm/types.js";

const fast = { classify: 0, merge: 0, firstToken: 0, perToken: 0 };
const app = createApp(createMockClient(fast));

async function newSession() {
  const res = await request(app).post("/api/session").send({ mode: "aware" });
  return res.body.sessionId as string;
}

function parseSse(text: string): SseEvent[] {
  return text
    .split("\n\n")
    .filter((b) => b.startsWith("data: "))
    .map((b) => JSON.parse(b.slice(6)));
}

async function respond(sessionId: string, responseId: string, userText: string, extra: object = {}) {
  const res = await request(app).post("/api/respond").send({ sessionId, responseId, userText, ...extra }).buffer(true).parse((r, cb) => {
    let data = "";
    r.on("data", (c: Buffer) => (data += c.toString()));
    r.on("end", () => cb(null, data));
  });
  return parseSse(res.body as string);
}

describe("api", () => {
  it("health reports mock mode", async () => {
    const res = await request(app).get("/api/health");
    expect(res.body).toMatchObject({ ok: true, llmMode: "mock" });
  });

  it("streams a reply over SSE with slots preview and done", async () => {
    const sid = await newSession();
    const events = await respond(sid, "r1", "Book me a cab to the airport");
    const types = events.map((e) => e.type);
    expect(types).toContain("delta");
    expect(types.at(-1)).toBe("done");
    const slots = events.find((e) => e.type === "slots");
    expect(slots).toMatchObject({ type: "slots", task: "cab", slots: { destination: "airport", pickup: "current location" } });
    const done = events.at(-1) as Extract<SseEvent, { type: "done" }>;
    expect(done.fullText).toMatch(/airport/);
  });

  it("does not change session state until commit (speculative replies are free to abort)", async () => {
    const sid = await newSession();
    await respond(sid, "r1", "Book me a cab to the airport");
    let s = (await request(app).get(`/api/session/${sid}`)).body;
    expect(s.task).toBeNull();
    expect(s.history).toHaveLength(0);

    await request(app).post("/api/commit").send({ sessionId: sid, responseId: "r1", userText: "Book me a cab to the airport", spokenText: "Sure, booking.", interrupted: false });
    s = (await request(app).get(`/api/session/${sid}`)).body;
    expect(s.task).toBe("cab");
    expect(s.slots.destination).toBe("airport");
    expect(s.history).toEqual([
      { role: "user", content: "Book me a cab to the airport" },
      { role: "assistant", content: "Sure, booking." },
    ]);
  });

  it("interrupt: correction updates destination, keeps pickup, records only spoken text", async () => {
    const sid = await newSession();
    await respond(sid, "r1", "Book me a cab to the airport");
    const res = await request(app).post("/api/interrupt").send({
      sessionId: sid,
      response_id: "r1",
      previous_user_turn: "Book me a cab to the airport",
      assistant_reply: { spoken: "Sure, booking a cab to the air", unspoken: "port from your current location.", spoken_is_approx: true },
      interruption_text: "Wait, make that the railway station",
    });
    const body = res.body as InterruptResponse;
    expect(body.result.interruption_type).toBe("correction");
    expect(body.result.slot_updates).toEqual([{ slot: "destination", op: "replace", old: "airport", new: "railway station" }]);
    expect(body.slots).toMatchObject({ destination: "railway station", pickup: "current location" });
    const s = (await request(app).get(`/api/session/${sid}`)).body;
    expect(s.history.at(-1)).toEqual({ role: "assistant", content: "Sure, booking a cab to the air", interrupted: true });
  });

  it("interrupt: cancellation clears the task and needs no reply", async () => {
    const sid = await newSession();
    await respond(sid, "r1", "Set a reminder for 6 pm to call mom");
    const res = await request(app).post("/api/interrupt").send({
      sessionId: sid,
      response_id: "r1",
      previous_user_turn: "Set a reminder for 6 pm to call mom",
      assistant_reply: { spoken: "Done, I'll remind you", unspoken: "to call mom 6 pm.", spoken_is_approx: false },
      interruption_text: "Actually, never mind",
    });
    expect(res.body.result.interruption_type).toBe("cancellation");
    expect(res.body.result.needs_reply).toBe(false);
    expect(res.body.task).toBeNull();
  });

  it("interrupt: topic change parks the cab task, 'yes' resumes it", async () => {
    const sid = await newSession();
    await respond(sid, "r1", "Book me a cab to the airport");
    const res = await request(app).post("/api/interrupt").send({
      sessionId: sid,
      response_id: "r1",
      previous_user_turn: "Book me a cab to the airport",
      assistant_reply: { spoken: "Sure, booking", unspoken: "a cab.", spoken_is_approx: false },
      interruption_text: "Hold on, what's the weather like in Mumbai today?",
    });
    expect(res.body.result.interruption_type).toBe("topic_change");
    expect(res.body.parkedTask).toMatchObject({ task: "cab", slots: { destination: "airport" } });
    await respond(sid, "r2", "Yes please");
    await request(app).post("/api/commit").send({ sessionId: sid, responseId: "r2", userText: "Yes please", spokenText: "Booked.", interrupted: false });
    const s = (await request(app).get(`/api/session/${sid}`)).body;
    expect(s.task).toBe("cab");
    expect(s.slots.destination).toBe("airport");
    expect(s.parkedTask).toBeNull();
  });

  it("rejects malformed input with 400", async () => {
    const res = await request(app).post("/api/interrupt").send({ sessionId: "x" });
    expect(res.status).toBe(400);
  });
});

describe("abort on client disconnect", () => {
  let server: http.Server;
  let aborted = false;
  const slow: LlmClient = {
    ...createMockClient(fast),
    async *streamReply(_ctx, signal) {
      for (let i = 0; i < 100; i++) {
        if (signal.aborted) {
          aborted = true;
          return;
        }
        yield `w${i} `;
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
  beforeAll(async () => {
    server = http.createServer(createApp(slow));
    await new Promise<void>((r) => server.listen(0, r));
  });
  afterAll(() => server.close());

  it("aborts the upstream stream when the client goes away", async () => {
    const port = (server.address() as AddressInfo).port;
    const base = `http://localhost:${port}`;
    const { sessionId } = (await (await fetch(`${base}/api/session`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as { sessionId: string };
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/respond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId, responseId: "r1", userText: "tell me a long story" }),
      signal: ctrl.signal,
    });
    const reader = res.body!.getReader();
    await reader.read();
    ctrl.abort();
    await new Promise((r) => setTimeout(r, 150));
    expect(aborted).toBe(true);
  });
});
