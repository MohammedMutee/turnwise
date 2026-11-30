import { nanoid } from "nanoid";
import {
  type Extraction,
  type HistoryMessage,
  type Mode,
  type SessionDTO,
  type Slots,
  type TaskName,
} from "@wf/shared";

export type PendingResponse = {
  userText: string;
  fullText: string;
  extraction: Extraction | null;
  createdAt: number;
};

export type Session = {
  id: string;
  mode: Mode;
  task: TaskName | null;
  slots: Slots;
  parkedTask: { task: TaskName; slots: Slots } | null;
  history: HistoryMessage[];
  pending: Map<string, PendingResponse>;
  /** Response ids whose interrupted turn is already in history (a re-merge must not add it twice). */
  committed: Set<string>;
  log: { t: number; kind: string; data: unknown }[];
  touchedAt: number;
};

const sessions = new Map<string, Session>();
const TTL_MS = 2 * 60 * 60 * 1000;

export function createSession(mode: Mode): Session {
  const s: Session = {
    id: `s_${nanoid(8)}`,
    mode,
    task: null,
    slots: {},
    parkedTask: null,
    history: [],
    pending: new Map(),
    committed: new Set(),
    log: [],
    touchedAt: Date.now(),
  };
  sessions.set(s.id, s);
  return s;
}

export function getSession(id: string): Session | undefined {
  const s = sessions.get(id);
  if (s) s.touchedAt = Date.now();
  return s;
}

export function logEvent(s: Session, kind: string, data: unknown) {
  s.log.push({ t: Date.now(), kind, data });
  if (s.log.length > 500) s.log.splice(0, s.log.length - 500);
}

export function toDTO(s: Session): SessionDTO {
  return {
    id: s.id,
    mode: s.mode,
    task: s.task,
    slots: s.slots,
    parkedTask: s.parkedTask,
    history: s.history,
  };
}

export function resetStore() {
  sessions.clear();
}

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.touchedAt > TTL_MS) sessions.delete(id);
}, 10 * 60 * 1000).unref();
