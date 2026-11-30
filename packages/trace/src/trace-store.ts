import { ParadoxError, type TraceEventInput, type TraceRecorder } from "@paradox/core";
import type { TraceEvent, TraceFilter, TraceOverflowPolicy, TraceStoreSnapshot } from "./types.js";

export interface TraceStoreOptions {
  readonly maxTraceEvents?: number;
  readonly overflowPolicy?: TraceOverflowPolicy;
}

/**
 * Bounded causal trace ledger with O(1)-amortized ring-buffer eviction and ancestor/descendant indexing.
 */
export class TraceStore implements TraceRecorder {
  public readonly maxTraceEvents: number;
  public readonly overflowPolicy: TraceOverflowPolicy;

  private buffer: TraceEvent[] = [];
  private head = 0;
  private nextTraceSeq = 1;
  private traceTruncated = false;
  private truncatedCount = 0;

  private readonly byTraceId = new Map<string, TraceEvent>();
  private readonly bySimEventId = new Map<string, TraceEvent[]>();
  private readonly childrenByParentSimEventId = new Map<string, TraceEvent[]>();
  private readonly byRequestId = new Map<string, TraceEvent[]>();

  public constructor(options: TraceStoreOptions = {}) {
    const max = options.maxTraceEvents ?? 50_000;
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `Invalid maxTraceEvents: ${String(max)}`);
    }
    this.maxTraceEvents = max;
    this.overflowPolicy = options.overflowPolicy ?? "RING_BUFFER";
  }

  public get size(): number {
    return this.buffer.length - this.head;
  }

  public get isTruncated(): boolean {
    return this.traceTruncated;
  }

  public get evictedCount(): number {
    return this.truncatedCount;
  }

  public record(entry: TraceEventInput): TraceEvent {
    if (this.size >= this.maxTraceEvents) {
      if (this.overflowPolicy === "HALT_ON_LIMIT") {
        throw new ParadoxError(
          "RESOURCE_LIMIT_EXCEEDED",
          `Trace buffer reached hard limit (${String(this.maxTraceEvents)})`,
          { maxTraceEvents: this.maxTraceEvents }
        );
      }
      this.evictOldest();
    }

    const traceSeq = this.nextTraceSeq++;
    const traceId = `tr-${String(traceSeq)}`;
    const record: TraceEvent = {
      ...entry,
      traceId,
      traceSeq
    };

    this.buffer.push(record);
    this.indexRecord(record);
    return record;
  }

  public getAll(): readonly TraceEvent[] {
    if (this.head === 0) {
      return [...this.buffer];
    }
    return this.buffer.slice(this.head);
  }

  public getById(traceId: string): TraceEvent | undefined {
    return this.byTraceId.get(traceId);
  }

  public getBySimEventId(eventId: string): readonly TraceEvent[] {
    return this.bySimEventId.get(eventId) ?? [];
  }

  public getRequestTrace(requestId: string): readonly TraceEvent[] {
    return this.byRequestId.get(requestId) ?? [];
  }

  /**
   * Walks causalParentEventId links backward to root cause, ordered root-first.
   */
  public getCausalAncestors(traceId: string): readonly TraceEvent[] {
    const start = this.byTraceId.get(traceId);
    if (!start) {
      return [];
    }
    const visitedEvents = new Set<string>();
    const chain: TraceEvent[] = [];
    let parentEventId = start.causalParentEventId;

    while (parentEventId !== null && !visitedEvents.has(parentEventId)) {
      visitedEvents.add(parentEventId);
      const matches = this.bySimEventId.get(parentEventId);
      if (!matches || matches.length === 0) {
        break;
      }
      for (let i = matches.length - 1; i >= 0; i--) {
        chain.push(matches[i]!);
      }
      parentEventId = matches[0]!.causalParentEventId;
    }

    chain.reverse();
    return chain;
  }

  /**
   * Walks downstream child events via causalParentEventId links in chronological traceSeq order.
   */
  public getCausalDescendants(traceId: string): readonly TraceEvent[] {
    const start = this.byTraceId.get(traceId);
    if (!start) {
      return [];
    }
    const visitedTraceIds = new Set<string>([start.traceId]);
    const visitedSimEvents = new Set<string>();
    const queue: string[] = [start.eventId];
    const result: TraceEvent[] = [];

    while (queue.length > 0) {
      const simEventId = queue.shift()!;
      if (visitedSimEvents.has(simEventId)) {
        continue;
      }
      visitedSimEvents.add(simEventId);
      const children = this.childrenByParentSimEventId.get(simEventId);
      if (!children) {
        continue;
      }
      for (const child of children) {
        if (!visitedTraceIds.has(child.traceId)) {
          visitedTraceIds.add(child.traceId);
          result.push(child);
          queue.push(child.eventId);
        }
      }
    }

    return result.sort((a, b) => a.traceSeq - b.traceSeq);
  }

  public query(filter: TraceFilter): readonly TraceEvent[] {
    const searchLower = filter.searchText?.trim().toLowerCase();
    const typeSet = filter.types && filter.types.length > 0 ? new Set(filter.types) : undefined;
    const out: TraceEvent[] = [];

    for (let i = this.head; i < this.buffer.length; i++) {
      const item = this.buffer[i]!;
      if (typeSet && !typeSet.has(item.type)) continue;
      if (filter.componentId && item.componentId !== filter.componentId && item.targetId !== filter.componentId) {
        continue;
      }
      if (filter.requestId && item.requestId !== filter.requestId) continue;
      if (filter.failuresOnly && item.failureReason === undefined) continue;
      if (filter.minTimeUs !== undefined && item.virtualTimeUs < filter.minTimeUs) continue;
      if (filter.maxTimeUs !== undefined && item.virtualTimeUs > filter.maxTimeUs) continue;
      if (searchLower && searchLower.length > 0) {
        const haystack = [
          item.traceId,
          item.eventId,
          item.type,
          item.componentId,
          item.targetId ?? "",
          item.requestId ?? "",
          item.messageId ?? "",
          item.failureReason ?? ""
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(searchLower)) continue;
      }
      out.push(item);
    }

    return out;
  }

  public snapshot(): TraceStoreSnapshot {
    return {
      maxTraceEvents: this.maxTraceEvents,
      overflowPolicy: this.overflowPolicy,
      nextTraceSeq: this.nextTraceSeq,
      traceTruncated: this.traceTruncated,
      truncatedCount: this.truncatedCount,
      events: this.getAll()
    };
  }

  public restore(state: unknown): void {
    if (!state || typeof state !== "object" || !Array.isArray((state as Partial<TraceStoreSnapshot>).events)) {
      throw new ParadoxError("INVALID_STATE", "Invalid TraceStore snapshot");
    }
    const snap = state as TraceStoreSnapshot;
    const events: readonly TraceEvent[] = snap.events;
    this.clear();
    this.nextTraceSeq = snap.nextTraceSeq;
    this.traceTruncated = snap.traceTruncated;
    this.truncatedCount = snap.truncatedCount;
    for (const ev of events) {
      this.buffer.push(ev);
      this.indexRecord(ev);
    }
  }

  public clear(): void {
    this.buffer = [];
    this.head = 0;
    this.nextTraceSeq = 1;
    this.traceTruncated = false;
    this.truncatedCount = 0;
    this.byTraceId.clear();
    this.bySimEventId.clear();
    this.childrenByParentSimEventId.clear();
    this.byRequestId.clear();
  }

  private indexRecord(record: TraceEvent): void {
    this.byTraceId.set(record.traceId, record);

    const simList = this.bySimEventId.get(record.eventId);
    if (simList) simList.push(record);
    else this.bySimEventId.set(record.eventId, [record]);

    if (record.causalParentEventId !== null) {
      const childList = this.childrenByParentSimEventId.get(record.causalParentEventId);
      if (childList) childList.push(record);
      else this.childrenByParentSimEventId.set(record.causalParentEventId, [record]);
    }

    if (record.requestId !== undefined) {
      const reqList = this.byRequestId.get(record.requestId);
      if (reqList) reqList.push(record);
      else this.byRequestId.set(record.requestId, [record]);
    }
  }

  private evictOldest(): void {
    const oldest = this.buffer[this.head];
    if (!oldest) {
      return;
    }
    this.head += 1;
    this.traceTruncated = true;
    this.truncatedCount += 1;

    this.byTraceId.delete(oldest.traceId);
    this.removeFromListMap(this.bySimEventId, oldest.eventId, oldest.traceId);
    if (oldest.causalParentEventId !== null) {
      this.removeFromListMap(this.childrenByParentSimEventId, oldest.causalParentEventId, oldest.traceId);
    }
    if (oldest.requestId !== undefined) {
      this.removeFromListMap(this.byRequestId, oldest.requestId, oldest.traceId);
    }

    if (this.head >= this.maxTraceEvents) {
      this.buffer = this.buffer.slice(this.head);
      this.head = 0;
    }
  }

  private removeFromListMap(map: Map<string, TraceEvent[]>, key: string, traceId: string): void {
    const list = map.get(key);
    if (!list) return;
    if (list.length === 1 && list[0]?.traceId === traceId) {
      map.delete(key);
      return;
    }
    const idx = list.findIndex((item) => item.traceId === traceId);
    if (idx !== -1) {
      list.splice(idx, 1);
      if (list.length === 0) map.delete(key);
    }
  }
}
