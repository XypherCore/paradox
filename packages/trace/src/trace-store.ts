import {
  ParadoxError,
  assertSafeJsonStructure,
  canonicalStringify,
  deepCloneJson,
  fnv1a32,
  sha256Hex,
  type TraceAnchor,
  type TraceEventInput,
  type TraceRecorder
} from "@paradox/core";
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
  private inheritedPrefixDigest = sha256Hex("");
  private hasRestoredAnchor = false;
  private hasMixedSinceRestore = false;
  private mixW0 = 0x811c9dc5;
  private mixW1 = 0x9e3779b9;
  private mixW2 = 0x85ebca6b;
  private mixW3 = 0xc2b2ae35;
  private revision = 0;
  private cachedDigestRevision = -1;
  private cachedDigestValue = "";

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
    this.mixRecordIntoAnchor(record);
    this.hasMixedSinceRestore = true;
    this.revision += 1;
    return record;
  }

  public getAll(): readonly TraceEvent[] {
    if (this.head === 0) {
      return this.buffer.map((ev) => deepCloneJson(ev));
    }
    return this.buffer.slice(this.head).map((ev) => deepCloneJson(ev));
  }

  public getById(traceId: string): TraceEvent | undefined {
    const found = this.byTraceId.get(traceId);
    return found ? deepCloneJson(found) : undefined;
  }

  public getBySimEventId(eventId: string): readonly TraceEvent[] {
    const list = this.bySimEventId.get(eventId);
    return list ? list.map((ev) => deepCloneJson(ev)) : [];
  }

  public getRequestTrace(requestId: string): readonly TraceEvent[] {
    const list = this.byRequestId.get(requestId);
    return list ? list.map((ev) => deepCloneJson(ev)) : [];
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
    return chain.map((ev) => deepCloneJson(ev));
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

    return result.sort((a, b) => a.traceSeq - b.traceSeq).map((ev) => deepCloneJson(ev));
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
      out.push(deepCloneJson(item));
    }

    return out;
  }

  public getAnchor(): TraceAnchor {
    if (this.hasRestoredAnchor && !this.hasMixedSinceRestore) {
      return {
        nextTraceSeq: this.nextTraceSeq,
        evictedCount: this.truncatedCount,
        traceTruncated: this.traceTruncated,
        tracePrefixDigest: this.inheritedPrefixDigest
      };
    }
    const tracePrefixDigest = sha256Hex(
      canonicalStringify({
        inheritedPrefixDigest: this.inheritedPrefixDigest,
        overflowPolicy: this.overflowPolicy,
        nextTraceSeq: this.nextTraceSeq,
        traceTruncated: this.traceTruncated,
        evictedCount: this.truncatedCount,
        mixWords: [this.mixW0, this.mixW1, this.mixW2, this.mixW3]
      })
    );
    return {
      nextTraceSeq: this.nextTraceSeq,
      evictedCount: this.truncatedCount,
      traceTruncated: this.traceTruncated,
      tracePrefixDigest
    };
  }

  public restoreAnchor(anchor: TraceAnchor): void {
    if (
      !anchor ||
      typeof anchor !== "object" ||
      !Number.isSafeInteger(anchor.nextTraceSeq) ||
      anchor.nextTraceSeq < 1 ||
      !Number.isSafeInteger(anchor.evictedCount) ||
      anchor.evictedCount < 0 ||
      typeof anchor.traceTruncated !== "boolean" ||
      typeof anchor.tracePrefixDigest !== "string" ||
      !/^[0-9a-f]{64}$/.test(anchor.tracePrefixDigest)
    ) {
      throw new ParadoxError("INVALID_STATE", "Invalid TraceAnchor payload");
    }
    this.clear();
    this.nextTraceSeq = anchor.nextTraceSeq;
    this.truncatedCount = anchor.evictedCount;
    this.traceTruncated = anchor.traceTruncated;
    this.inheritedPrefixDigest = anchor.tracePrefixDigest;
    this.hasRestoredAnchor = true;
    this.hasMixedSinceRestore = false;
    this.revision += 1;
  }

  /**
   * Computes and caches the canonical trace digest strictly against internal revision state
   * without deep-cloning the full event buffer. Never conflates with snapshotDigest or canonicalStateHash.
   */
  public getCachedDigest(
    compute: (
      events: readonly TraceEvent[],
      overflowPolicy: TraceOverflowPolicy,
      traceTruncated: boolean,
      truncatedCount: number
    ) => string
  ): string {
    if (this.cachedDigestRevision === this.revision) {
      return this.cachedDigestValue;
    }
    const eventsView = this.head === 0 ? this.buffer : this.buffer.slice(this.head);
    const digest = compute(eventsView, this.overflowPolicy, this.traceTruncated, this.truncatedCount);
    this.cachedDigestRevision = this.revision;
    this.cachedDigestValue = digest;
    return digest;
  }

  public exportEvents(fromSeqInclusive = 1, toSeqInclusive = Number.MAX_SAFE_INTEGER): readonly TraceEvent[] {
    const out: TraceEvent[] = [];
    for (let i = this.head; i < this.buffer.length; i++) {
      const ev = this.buffer[i]!;
      if (ev.traceSeq >= fromSeqInclusive && ev.traceSeq <= toSeqInclusive) {
        out.push(deepCloneJson(ev));
      }
    }
    return out;
  }

  public snapshot(): TraceStoreSnapshot {
    const anchor = this.getAnchor();
    return {
      maxTraceEvents: this.maxTraceEvents,
      overflowPolicy: this.overflowPolicy,
      nextTraceSeq: anchor.nextTraceSeq,
      traceTruncated: anchor.traceTruncated,
      truncatedCount: anchor.evictedCount,
      tracePrefixDigest: anchor.tracePrefixDigest,
      inheritedPrefixDigest: this.inheritedPrefixDigest,
      mixWords: [this.mixW0, this.mixW1, this.mixW2, this.mixW3],
      events: (this.head === 0 ? this.buffer : this.buffer.slice(this.head)).map((ev) => deepCloneJson(ev))
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", "Invalid TraceStore snapshot");
    }
    const snap = state as Partial<TraceStoreSnapshot>;
    if (
      !Array.isArray(snap.events) ||
      !Number.isSafeInteger(snap.nextTraceSeq) ||
      (snap.nextTraceSeq as number) < 1 ||
      typeof snap.traceTruncated !== "boolean" ||
      !Number.isSafeInteger(snap.truncatedCount) ||
      (snap.truncatedCount as number) < 0
    ) {
      throw new ParadoxError("INVALID_STATE", "Malformed TraceStore snapshot metadata");
    }
    if (snap.overflowPolicy !== undefined && snap.overflowPolicy !== this.overflowPolicy) {
      throw new ParadoxError(
        "INVALID_STATE",
        `TraceStore overflowPolicy mismatch (${String(snap.overflowPolicy)} vs ${this.overflowPolicy})`
      );
    }

    this.clear();
    this.nextTraceSeq = snap.nextTraceSeq as number;
    this.traceTruncated = snap.traceTruncated;
    this.truncatedCount = snap.truncatedCount as number;
    const snapInheritedDigest = snap.inheritedPrefixDigest;
    const snapMixWords = snap.mixWords;
    const hasExactAnchorState =
      typeof snapInheritedDigest === "string" &&
      /^[0-9a-f]{64}$/.test(snapInheritedDigest) &&
      Array.isArray(snapMixWords) &&
      snapMixWords.length === 4 &&
      snapMixWords.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffffffff);
    if (hasExactAnchorState) {
      this.inheritedPrefixDigest = snapInheritedDigest;
      this.mixW0 = (snapMixWords[0] ?? 0) >>> 0;
      this.mixW1 = (snapMixWords[1] ?? 0) >>> 0;
      this.mixW2 = (snapMixWords[2] ?? 0) >>> 0;
      this.mixW3 = (snapMixWords[3] ?? 0) >>> 0;
    } else if (typeof snap.tracePrefixDigest === "string") {
      if (!/^[0-9a-f]{64}$/.test(snap.tracePrefixDigest)) {
        throw new ParadoxError("INVALID_STATE", "Invalid tracePrefixDigest in TraceStore snapshot");
      }
      this.inheritedPrefixDigest = snap.tracePrefixDigest;
      this.hasRestoredAnchor = true;
      this.hasMixedSinceRestore = false;
    }

    const seenSeqs = new Set<number>();
    for (const rawEv of snap.events as readonly unknown[]) {
      if (!rawEv || typeof rawEv !== "object" || Array.isArray(rawEv)) {
        throw new ParadoxError("INVALID_STATE", "Invalid TraceEvent entry in snapshot");
      }
      const ev = deepCloneJson(rawEv as TraceEvent);
      if (
        typeof ev.traceId !== "string" ||
        !Number.isSafeInteger(ev.traceSeq) ||
        ev.traceSeq < 1 ||
        ev.traceSeq >= this.nextTraceSeq ||
        ev.traceId !== `tr-${String(ev.traceSeq)}` ||
        seenSeqs.has(ev.traceSeq) ||
        typeof ev.eventId !== "string" ||
        !Number.isSafeInteger(ev.virtualTimeUs) ||
        ev.virtualTimeUs < 0 ||
        typeof ev.type !== "string" ||
        typeof ev.componentId !== "string"
      ) {
        throw new ParadoxError("INVALID_STATE", `Malformed TraceEvent in snapshot: ${String(ev.traceId)}`);
      }
      seenSeqs.add(ev.traceSeq);
      if (this.size >= this.maxTraceEvents) {
        if (this.overflowPolicy === "HALT_ON_LIMIT") {
          throw new ParadoxError(
            "RESOURCE_LIMIT_EXCEEDED",
            `Restored trace buffer exceeded hard limit (${String(this.maxTraceEvents)})`,
            { maxTraceEvents: this.maxTraceEvents }
          );
        }
        this.evictOldest();
      }
      this.buffer.push(ev);
      this.indexRecord(ev);
      if (!hasExactAnchorState && typeof snap.tracePrefixDigest !== "string") {
        this.mixRecordIntoAnchor(ev);
      }
    }
  }

  public clear(): void {
    this.buffer = [];
    this.head = 0;
    this.nextTraceSeq = 1;
    this.traceTruncated = false;
    this.truncatedCount = 0;
    this.inheritedPrefixDigest = sha256Hex("");
    this.hasRestoredAnchor = false;
    this.hasMixedSinceRestore = false;
    this.mixW0 = 0x811c9dc5;
    this.mixW1 = 0x9e3779b9;
    this.mixW2 = 0x85ebca6b;
    this.mixW3 = 0xc2b2ae35;
    this.byTraceId.clear();
    this.bySimEventId.clear();
    this.childrenByParentSimEventId.clear();
    this.byRequestId.clear();
    this.revision += 1;
    this.cachedDigestRevision = -1;
    this.cachedDigestValue = "";
  }

  private mixRecordIntoAnchor(record: TraceEvent): void {
    this.mixW0 = (Math.imul(this.mixW0 ^ record.traceSeq, 0x01000193) + fnv1a32(record.type)) >>> 0;
    this.mixW1 = (Math.imul(this.mixW1 ^ record.seq, 0x85ebca6b) + fnv1a32(record.componentId)) >>> 0;
    this.mixW2 = (Math.imul(this.mixW2 ^ (record.virtualTimeUs | 0), 0xc2b2ae35) + fnv1a32(record.eventId)) >>> 0;
    this.mixW3 = (Math.imul(this.mixW3 ^ this.mixW0, 0x27d4eb2f) ^ fnv1a32(record.failureReason ?? "")) >>> 0;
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
    this.revision += 1;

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
