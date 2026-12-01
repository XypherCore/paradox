import { deepCloneJson } from "./canonical.js";
import { ParadoxError } from "./errors.js";
import type { SimulationEvent } from "./types.js";

/**
 * Compares two simulation events strictly by total order (timestampUs, priority, seq).
 */
export function compareSimulationEvents(a: SimulationEvent, b: SimulationEvent): number {
  if (a.timestampUs !== b.timestampUs) {
    return a.timestampUs - b.timestampUs;
  }
  if (a.priority !== b.priority) {
    return a.priority - b.priority;
  }
  return a.seq - b.seq;
}

/**
 * Indexed binary min-heap providing O(log N) push, popMin, and tombstone-free O(log N) cancel.
 */
export class IndexedEventMinHeap {
  private readonly heap: SimulationEvent[] = [];
  private readonly indexById = new Map<string, number>();
  private readonly maxCapacity: number;

  public constructor(maxCapacity: number) {
    if (!Number.isSafeInteger(maxCapacity) || maxCapacity < 1) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `Invalid maxPendingEvents capacity: ${String(maxCapacity)}`);
    }
    this.maxCapacity = maxCapacity;
  }

  public get size(): number {
    return this.heap.length;
  }

  public peekMin(): SimulationEvent | undefined {
    return this.heap[0];
  }

  public has(eventId: string): boolean {
    return this.indexById.has(eventId);
  }

  public some(predicate: (event: SimulationEvent) => boolean): boolean {
    return this.heap.some(predicate);
  }

  public push(event: SimulationEvent): void {
    if (this.heap.length >= this.maxCapacity) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Pending event queue exceeded limit (${String(this.maxCapacity)})`,
        { maxPendingEvents: this.maxCapacity, eventKind: event.kind }
      );
    }
    if (this.indexById.has(event.eventId)) {
      throw new ParadoxError("INVALID_STATE", `Duplicate eventId scheduled: ${event.eventId}`);
    }
    const idx = this.heap.length;
    this.heap.push(event);
    this.indexById.set(event.eventId, idx);
    this.siftUp(idx);
  }

  public popMin(): SimulationEvent | undefined {
    const count = this.heap.length;
    if (count === 0) {
      return undefined;
    }
    const min = this.heap[0]!;
    this.indexById.delete(min.eventId);

    if (count === 1) {
      this.heap.pop();
      return min;
    }

    const tail = this.heap.pop()!;
    this.heap[0] = tail;
    this.indexById.set(tail.eventId, 0);
    this.siftDown(0);
    return min;
  }

  public cancel(eventId: string): boolean {
    const idx = this.indexById.get(eventId);
    if (idx === undefined) {
      return false;
    }
    this.indexById.delete(eventId);
    const lastIndex = this.heap.length - 1;
    if (idx === lastIndex) {
      this.heap.pop();
      return true;
    }
    const moved = this.heap.pop()!;
    this.heap[idx] = moved;
    this.indexById.set(moved.eventId, idx);
    this.siftUp(idx);
    this.siftDown(this.indexById.get(moved.eventId)!);
    return true;
  }

  public clear(): void {
    this.heap.length = 0;
    this.indexById.clear();
  }

  public toArray(): readonly SimulationEvent[] {
    return [...this.heap];
  }

  public cancelWhere(predicate: (event: SimulationEvent) => boolean): SimulationEvent[] {
    const matched = this.heap.filter(predicate).sort(compareSimulationEvents);
    for (const ev of matched) {
      this.cancel(ev.eventId);
    }
    return matched.map((ev) => deepCloneJson(ev));
  }

  /**
   * Exports pending events in canonical sorted order so snapshots are independent of heap memory layout.
   */
  public snapshot(): SimulationEvent[] {
    return [...this.heap].sort(compareSimulationEvents).map((ev) => deepCloneJson(ev));
  }

  public restore(events: readonly SimulationEvent[]): void {
    this.clear();
    if (!Array.isArray(events)) {
      throw new ParadoxError("INVALID_STATE", "Snapshot pendingEvents must be an array");
    }
    if (events.length > this.maxCapacity) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Snapshot pending events (${String(events.length)}) exceed capacity (${String(this.maxCapacity)})`
      );
    }
    for (const rawEv of events as readonly unknown[]) {
      if (!rawEv || typeof rawEv !== "object" || Array.isArray(rawEv)) {
        throw new ParadoxError("INVALID_STATE", "Invalid pending event entry in snapshot");
      }
      const ev = deepCloneJson(rawEv as SimulationEvent);
      if (
        typeof ev.eventId !== "string" ||
        ev.eventId.length === 0 ||
        typeof ev.kind !== "string" ||
        typeof ev.targetComponentId !== "string" ||
        !Number.isSafeInteger(ev.seq) ||
        ev.seq < 1 ||
        !Number.isSafeInteger(ev.timestampUs) ||
        ev.timestampUs < 0 ||
        !Number.isSafeInteger(ev.priority)
      ) {
        throw new ParadoxError("INVALID_STATE", `Malformed pending event in snapshot: ${String(ev.eventId)}`);
      }
      if (this.indexById.has(ev.eventId)) {
        throw new ParadoxError("INVALID_STATE", `Duplicate eventId in snapshot: ${ev.eventId}`);
      }
      const idx = this.heap.length;
      this.heap.push(ev);
      this.indexById.set(ev.eventId, idx);
    }
    for (let i = Math.floor(this.heap.length / 2) - 1; i >= 0; i--) {
      this.siftDown(i);
    }
  }

  private siftUp(startIdx: number): void {
    let idx = startIdx;
    while (idx > 0) {
      const parentIdx = (idx - 1) >> 1;
      const cur = this.heap[idx]!;
      const parent = this.heap[parentIdx]!;
      if (compareSimulationEvents(cur, parent) >= 0) {
        break;
      }
      this.swap(idx, parentIdx);
      idx = parentIdx;
    }
  }

  private siftDown(startIdx: number): void {
    let idx = startIdx;
    const len = this.heap.length;
    while (true) {
      const left = idx * 2 + 1;
      const right = left + 1;
      let smallest = idx;
      if (left < len && compareSimulationEvents(this.heap[left]!, this.heap[smallest]!) < 0) {
        smallest = left;
      }
      if (right < len && compareSimulationEvents(this.heap[right]!, this.heap[smallest]!) < 0) {
        smallest = right;
      }
      if (smallest === idx) {
        break;
      }
      this.swap(idx, smallest);
      idx = smallest;
    }
  }

  private swap(i: number, j: number): void {
    const a = this.heap[i]!;
    const b = this.heap[j]!;
    this.heap[i] = b;
    this.heap[j] = a;
    this.indexById.set(b.eventId, i);
    this.indexById.set(a.eventId, j);
  }
}
