import type { Extraction, MergeResult, Slots, TaskName } from "./contracts.js";
import { normalize } from "./lexicon.js";
import { applySlotUpdates, emptySlots } from "./slots.js";

/** The part of a session that holds task state. Mutated in place. */
export type TaskState = {
  task: TaskName | null;
  slots: Slots;
  parkedTask: { task: TaskName; slots: Slots } | null;
};

const AFFIRMATIVE = /^(yes|yeah|yep|sure|ok|okay|haan|haan ji|please do|go ahead|do it)\b/;

export function setTask(s: TaskState, task: TaskName | null) {
  if (task === s.task) return;
  s.task = task;
  s.slots = emptySlots(task);
}

/** Apply a normal-turn extraction (called when the turn is committed or interrupted). */
export function applyExtraction(s: TaskState, ext: Extraction, userText: string) {
  if (ext.task_cleared) {
    setTask(s, null);
    return;
  }
  let task = ext.task;
  // "Should I still book that cab?" -> "yes": resume the parked task.
  if (!task && s.parkedTask && !s.task && AFFIRMATIVE.test(normalize(userText))) task = s.parkedTask.task;
  if (task && task !== "chat" && task !== s.task) {
    if (s.parkedTask?.task === task) {
      s.task = s.parkedTask.task;
      s.slots = { ...s.parkedTask.slots };
      s.parkedTask = null;
    } else {
      setTask(s, task);
    }
  }
  if (ext.slot_updates.length && s.task) {
    s.slots = applySlotUpdates(s.task, s.slots, ext.slot_updates).slots;
  }
}

/** Apply an interruption merge result. */
export function applyMerge(s: TaskState, r: MergeResult) {
  switch (r.interruption_type) {
    case "cancellation":
      setTask(s, null);
      return;
    case "topic_change":
      if (r.task_change?.keep_previous && s.task && s.task !== "chat") {
        s.parkedTask = { task: s.task, slots: { ...s.slots } };
        s.task = null;
        s.slots = {};
      } else if (r.task_change && r.task_change.to !== "chat") {
        setTask(s, r.task_change.to);
      }
      break;
    default:
      if (r.task_change && r.task_change.to !== "chat" && r.task_change.to !== s.task) setTask(s, r.task_change.to);
  }
  if (r.slot_updates.length && s.task) {
    s.slots = applySlotUpdates(s.task, s.slots, r.slot_updates).slots;
  }
}
