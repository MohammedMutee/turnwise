import { TASKS, type SlotUpdate, type Slots, type TaskName } from "./contracts.js";

export function emptySlots(task: TaskName | null): Slots {
  if (!task || task === "chat") return {};
  const def = TASKS[task];
  const slots: Slots = {};
  for (const s of def.slots) slots[s] = def.defaults[s] ?? null;
  return slots;
}

/** Pure: apply LLM-proposed slot updates. Unknown slots for the task are ignored. */
export function applySlotUpdates(
  task: TaskName | null,
  slots: Slots,
  updates: SlotUpdate[],
): { slots: Slots; applied: SlotUpdate[]; mismatches: SlotUpdate[] } {
  const next: Slots = { ...slots };
  const applied: SlotUpdate[] = [];
  const mismatches: SlotUpdate[] = [];
  const allowed = task && task !== "chat" ? new Set<string>(TASKS[task].slots) : null;
  for (const u of updates) {
    if (allowed && !allowed.has(u.slot)) continue;
    const current = next[u.slot] ?? null;
    if (u.op !== "add" && u.old !== null && current !== null && !sameValue(current, u.old)) {
      mismatches.push(u);
    }
    next[u.slot] = u.op === "remove" ? null : u.new;
    applied.push({ ...u, old: current });
  }
  return { slots: next, applied, mismatches };
}

export function missingSlots(task: TaskName | null, slots: Slots): string[] {
  if (!task || task === "chat") return [];
  return TASKS[task].required.filter((s) => !slots[s]);
}

export function slotsToText(task: TaskName | null, slots: Slots): string {
  if (!task || task === "chat") return "No active task.";
  const parts = Object.entries(slots).map(([k, v]) => `${k}=${v ?? "(unknown)"}`);
  const missing = missingSlots(task, slots);
  return `Active task: ${task}. Slots: ${parts.join(", ")}.${
    missing.length ? ` Missing required: ${missing.join(", ")}.` : " All required slots filled."
  }`;
}

function sameValue(a: string, b: string) {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}
