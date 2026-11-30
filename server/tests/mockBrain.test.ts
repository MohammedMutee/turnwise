import { describe, expect, it } from "vitest";
import { applySlotUpdates, emptySlots, mockClassify, mockExtract, mockMerge } from "@wf/shared";

const cab = { ...emptySlots("cab"), destination: "airport" };
const merge = (text: string, slots = cab, task: "cab" | "reminder" = "cab") =>
  mockMerge({ previous_user_turn: "Book me a cab to the airport", interruption_text: text, unspoken: "rest" }, task, slots);

describe("slots", () => {
  it("applies replace/add/remove and ignores unknown slots", () => {
    const r = applySlotUpdates("cab", cab, [
      { slot: "destination", op: "replace", old: "airport", new: "railway station" },
      { slot: "cab_type", op: "add", old: null, new: "SUV" },
      { slot: "nonsense", op: "add", old: null, new: "x" },
    ]);
    expect(r.slots).toMatchObject({ destination: "railway station", cab_type: "SUV", pickup: "current location" });
    expect(r.slots).not.toHaveProperty("nonsense");
  });
  it("flags old-value mismatches but still applies", () => {
    const r = applySlotUpdates("cab", cab, [{ slot: "destination", op: "replace", old: "mall", new: "office" }]);
    expect(r.mismatches).toHaveLength(1);
    expect(r.slots.destination).toBe("office");
  });
});

describe("mock extraction", () => {
  it.each([
    ["Book me a cab to the airport", "cab", { destination: "airport" }],
    ["book a cab to the airport at 5 pm", "cab", { destination: "airport", time: "5 pm" }],
    ["Airport ke liye cab book karo", "cab", { destination: "airport" }],
    ["Remind me to um call the electrician tomorrow at 10 am", "reminder", { text: "call the electrician", datetime: "tomorrow 10 am" }],
    ["Set a reminder for 6 pm to call mom", "reminder", { text: "call mom", datetime: "6 pm" }],
  ])("%s", (text, task, expected) => {
    const ext = mockExtract(text, null, {});
    expect(ext.task).toBe(task);
    const slots = applySlotUpdates(ext.task, emptySlots(ext.task), ext.slot_updates).slots;
    expect(slots).toMatchObject(expected);
  });
});

describe("mock merge", () => {
  it.each([
    ["Wait, make that the railway station", "correction", { destination: "railway station" }],
    ["nahi nahi, station jaana hai", "correction", { destination: "railway station" }],
    ["Oh, and make it an SUV", "addition", { cab_type: "SUV" }],
    ["Actually, never mind", "cancellation", {}],
    ["What's Prime Sedan?", "clarification", {}],
    ["mm-hmm", "backchannel", {}],
    ["Hold on, what's the weather like in Mumbai today?", "topic_change", {}],
  ])("%s -> %s", (text, type, slots) => {
    const r = merge(text);
    expect(r.interruption_type).toBe(type);
    if (Object.keys(slots).length) expect(applySlotUpdates("cab", cab, r.slot_updates).slots).toMatchObject(slots);
  });
});

describe("mock classify", () => {
  it("treats trailing prepositions and fillers as incomplete", () => {
    expect(mockClassify("book me a cab to the").complete).toBe(false);
    expect(mockClassify("remind me to um").complete).toBe(false);
    expect(mockClassify("book me a cab to the airport").complete).toBe(true);
  });
});
