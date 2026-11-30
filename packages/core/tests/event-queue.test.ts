import { describe, expect, it } from "vitest";
import { EventPriority, IndexedEventMinHeap, ParadoxError, asSimTimeUs, type SimulationEvent } from "../src/index.js";

function makeEvent(seq: number, timestampUs: number, priority: EventPriority): SimulationEvent {
  return {
    eventId: `ev-${String(seq)}`,
    seq,
    timestampUs: asSimTimeUs(timestampUs),
    priority,
    kind: "TEST",
    targetComponentId: "node-1",
    causalParentEventId: null,
    payload: null
  };
}

describe("IndexedEventMinHeap", () => {
  it("orders events strictly by (timestampUs, priority, seq)", () => {
    const heap = new IndexedEventMinHeap(100);
    heap.push(makeEvent(1, 2000, EventPriority.WORKLOAD_ARRIVAL));
    heap.push(makeEvent(2, 1000, EventPriority.COMPONENT_WORK));
    heap.push(makeEvent(3, 1000, EventPriority.SYSTEM_FAULT));
    heap.push(makeEvent(4, 1000, EventPriority.COMPONENT_WORK));
    heap.push(makeEvent(5, 500, EventPriority.METRICS_SAMPLE));

    const popped: number[] = [];
    while (heap.size > 0) {
      popped.push(heap.popMin()!.seq);
    }
    expect(popped).toEqual([5, 3, 2, 4, 1]);
  });

  it("cancels arbitrary items in O(log N) without leaking capacity", () => {
    const heap = new IndexedEventMinHeap(5);
    for (let i = 1; i <= 100; i++) {
      heap.push(makeEvent(i, i * 10, EventPriority.COMPONENT_WORK));
      if (i > 3) {
        expect(heap.cancel(`ev-${String(i - 2)}`)).toBe(true);
      }
      expect(heap.size).toBeLessThanOrEqual(5);
    }
    expect(heap.cancel("non-existent")).toBe(false);

    const remaining: number[] = [];
    while (heap.size > 0) {
      remaining.push(heap.popMin()!.seq);
    }
    expect(remaining).toEqual([1, 99, 100]);
  });

  it("enforces maxPendingEvents ceiling and preserves canonical snapshot order", () => {
    const heap = new IndexedEventMinHeap(2);
    heap.push(makeEvent(1, 300, EventPriority.COMPONENT_WORK));
    heap.push(makeEvent(2, 100, EventPriority.SYSTEM_FAULT));
    expect(() => heap.push(makeEvent(3, 200, EventPriority.NETWORK_DELIVERY))).toThrowError(ParadoxError);

    const snap = heap.snapshot();
    expect(snap.map((e) => e.seq)).toEqual([2, 1]);

    const restored = new IndexedEventMinHeap(10);
    restored.restore(snap);
    expect(restored.popMin()?.seq).toBe(2);
    expect(restored.popMin()?.seq).toBe(1);
  });
});
