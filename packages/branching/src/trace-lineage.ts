import { ParadoxError, deepCloneJson, type SimTimeUs } from "@paradox/core";
import {
  computeTraceEventsDigest,
  type TraceEvent,
  type TraceOverflowPolicy,
  type TraceStore
} from "@paradox/trace";
import { deepFreeze } from "./snapshot-v2.js";
import {
  BRANCHING_LIMITS,
  type CheckpointRecord,
  type ExperimentBranch,
  type ForkBoundaryMarker,
  type MaterializedBranchTrace,
  type TraceSegmentRecord
} from "./types.js";

/**
 * Manages immutable ancestry-shared trace segments with SHA-256 integrity checks and reference-safe GC.
 */
export class TraceLineageStore {
  private readonly segments = new Map<string, TraceSegmentRecord>();
  private nextSegmentSeq = 1;

  public loadSegments(records: readonly TraceSegmentRecord[]): void {
    for (const raw of records) {
      this.verifySegment(raw);
      const frozen = deepFreeze(deepCloneJson(raw));
      this.segments.set(frozen.segmentId, frozen);
    }
  }

  public getSegment(segmentId: string): TraceSegmentRecord | undefined {
    return this.segments.get(segmentId);
  }

  public getAllSegments(): readonly TraceSegmentRecord[] {
    return [...this.segments.values()].sort((a, b) => a.startSeq - b.startSeq || a.segmentId.localeCompare(b.segmentId));
  }

  /**
   * Seals buffered events in [fromSeqInclusive, toSeqInclusive] from an active TraceStore
   * into an immutable, digest-verified TraceSegmentRecord if non-empty.
   */
  public sealSegmentFromStore(input: {
    readonly experimentId: string;
    readonly branchId: string;
    readonly traceStore: TraceStore;
    readonly fromSeqInclusive: number;
    readonly toSeqInclusive: number;
    readonly segmentId?: string;
  }): TraceSegmentRecord | null {
    if (input.toSeqInclusive < input.fromSeqInclusive) {
      return null;
    }
    const events = input.traceStore.exportEvents(input.fromSeqInclusive, input.toSeqInclusive);
    if (events.length === 0) {
      return null;
    }
    const startSeq = events[0]!.traceSeq;
    const endSeq = events[events.length - 1]!.traceSeq;
    const eventsDigest = computeTraceEventsDigest(
      events,
      input.traceStore.overflowPolicy,
      input.traceStore.isTruncated,
      input.traceStore.evictedCount
    );
    let segmentId = input.segmentId ?? `seg-${input.branchId}-${String(this.nextSegmentSeq++)}`;
    while (this.segments.has(segmentId)) {
      if (input.segmentId !== undefined) {
        throw new ParadoxError("INVALID_STATE", `Duplicate trace segmentId "${segmentId}"`);
      }
      segmentId = `seg-${input.branchId}-${String(this.nextSegmentSeq++)}`;
    }

    const record: TraceSegmentRecord = deepFreeze({
      segmentId,
      experimentId: input.experimentId,
      branchId: input.branchId,
      startSeq,
      endSeq,
      overflowPolicy: input.traceStore.overflowPolicy,
      traceTruncated: input.traceStore.isTruncated,
      truncatedCount: input.traceStore.evictedCount,
      eventsDigest,
      events
    });
    this.segments.set(record.segmentId, record);
    return record;
  }

  /**
   * Splits or slices an existing immutable segment prefix up to maxSeqInclusive cleanly without mutating the source segment.
   */
  public getSliceEvents(segmentIds: readonly string[], maxSeqInclusive: number): readonly TraceEvent[] {
    const seenSeq = new Set<number>();
    const collected: TraceEvent[] = [];

    for (const segId of segmentIds) {
      const seg = this.segments.get(segId);
      if (!seg) {
        throw new ParadoxError("INVALID_STATE", `Missing referenced trace segment "${segId}"`);
      }
      for (const ev of seg.events) {
        if (ev.traceSeq <= maxSeqInclusive && !seenSeq.has(ev.traceSeq)) {
          seenSeq.add(ev.traceSeq);
          collected.push(ev);
        }
      }
    }

    collected.sort((a, b) => a.traceSeq - b.traceSeq);
    return collected;
  }

  /**
   * Collects stitched immutable ancestor + branch-local + live tail trace events without cloning or hashing.
   */
  public collectRawBranchTrace(input: {
    readonly branch: ExperimentBranch;
    readonly ancestryForkMarkers: readonly ForkBoundaryMarker[];
    readonly liveTailTraceStore?: TraceStore;
    readonly maxTotalEvents?: number;
  }): {
    readonly branchId: string;
    readonly events: readonly TraceEvent[];
    readonly forkBoundaries: readonly ForkBoundaryMarker[];
    readonly overflowPolicy: TraceOverflowPolicy;
    readonly traceTruncated: boolean;
    readonly truncatedCount: number;
  } {
    const { branch } = input;
    const seenSeq = new Set<number>();
    const merged: TraceEvent[] = [];
    let traceTruncated = false;
    let truncatedCount = 0;
    let overflowPolicy: TraceOverflowPolicy = "RING_BUFFER";

    const ancestorEvents =
      branch.forkTraceSeq > 0
        ? this.getSliceEvents(branch.ancestorTraceSegmentIds, branch.forkTraceSeq)
        : [];
    for (const segId of branch.ancestorTraceSegmentIds) {
      const seg = this.segments.get(segId);
      if (!seg) continue;
      overflowPolicy = seg.overflowPolicy;
      if (seg.traceTruncated) {
        traceTruncated = true;
        truncatedCount = Math.max(truncatedCount, seg.truncatedCount);
      }
    }
    for (const ev of ancestorEvents) {
      seenSeq.add(ev.traceSeq);
      merged.push(ev);
    }

    for (const segId of branch.branchTraceSegmentIds) {
      const seg = this.segments.get(segId);
      if (!seg) {
        throw new ParadoxError("INVALID_STATE", `Missing branch trace segment "${segId}"`);
      }
      overflowPolicy = seg.overflowPolicy;
      if (seg.traceTruncated) {
        traceTruncated = true;
        truncatedCount = Math.max(truncatedCount, seg.truncatedCount);
      }
      for (const ev of seg.events) {
        if (ev.traceSeq > branch.forkTraceSeq && !seenSeq.has(ev.traceSeq)) {
          seenSeq.add(ev.traceSeq);
          merged.push(ev);
        }
      }
    }

    if (input.liveTailTraceStore) {
      overflowPolicy = input.liveTailTraceStore.overflowPolicy;
      if (input.liveTailTraceStore.isTruncated) {
        traceTruncated = true;
        truncatedCount = Math.max(truncatedCount, input.liveTailTraceStore.evictedCount);
      }
      for (const ev of input.liveTailTraceStore.exportEvents(branch.forkTraceSeq + 1)) {
        if (!seenSeq.has(ev.traceSeq)) {
          seenSeq.add(ev.traceSeq);
          merged.push(ev);
        }
      }
    }

    merged.sort((a, b) => a.traceSeq - b.traceSeq);
    const maxCap = input.maxTotalEvents ?? BRANCHING_LIMITS.hardMaxTraceEventsPerBranch;
    const finalEvents = merged.length > maxCap ? merged.slice(merged.length - maxCap) : merged;
    if (merged.length > maxCap) {
      traceTruncated = true;
      truncatedCount += merged.length - maxCap;
    }

    return {
      branchId: branch.branchId,
      events: finalEvents,
      forkBoundaries: [...input.ancestryForkMarkers].sort((a, b) => a.forkTraceSeq - b.forkTraceSeq),
      overflowPolicy,
      traceTruncated,
      truncatedCount
    };
  }

  /**
   * Reassembles immutable ancestor segments + branch-local segments (+ optional unsaved live tail events).
   */
  public materializeBranchTrace(input: {
    readonly branch: ExperimentBranch;
    readonly ancestryForkMarkers: readonly ForkBoundaryMarker[];
    readonly liveTailTraceStore?: TraceStore;
    readonly maxTotalEvents?: number;
  }): MaterializedBranchTrace {
    const raw = this.collectRawBranchTrace(input);
    const clonedEvents = raw.events.map((ev) => deepCloneJson(ev));
    const traceDigest = computeTraceEventsDigest(
      clonedEvents,
      raw.overflowPolicy,
      raw.traceTruncated,
      raw.truncatedCount
    );

    return {
      branchId: raw.branchId,
      events: clonedEvents,
      forkBoundaries: raw.forkBoundaries,
      traceTruncated: raw.traceTruncated,
      truncatedCount: raw.truncatedCount,
      traceDigest
    };
  }

  /**
   * Garbage-collects ONLY segments with zero direct or ancestral references from surviving branches/checkpoints.
   */
  public garbageCollectUnreferenced(
    branches: readonly ExperimentBranch[],
    checkpoints: readonly CheckpointRecord[]
  ): readonly string[] {
    const referenced = new Set<string>();
    for (const branch of branches) {
      for (const id of branch.ancestorTraceSegmentIds) referenced.add(id);
      for (const id of branch.branchTraceSegmentIds) referenced.add(id);
    }
    for (const ckpt of checkpoints) {
      for (const id of ckpt.traceSegmentIds) referenced.add(id);
    }

    const deleted: string[] = [];
    for (const segId of this.segments.keys()) {
      if (!referenced.has(segId)) {
        this.segments.delete(segId);
        deleted.push(segId);
      }
    }
    return deleted.sort();
  }

  public verifySegment(seg: TraceSegmentRecord): void {
    const expected = computeTraceEventsDigest(
      seg.events,
      seg.overflowPolicy,
      seg.traceTruncated,
      seg.truncatedCount
    );
    if (expected !== seg.eventsDigest) {
      throw new ParadoxError(
        "SNAPSHOT_INTEGRITY_FAILED",
        `Trace segment "${seg.segmentId}" failed SHA-256 digest verification`,
        { segmentId: seg.segmentId, expected, actual: seg.eventsDigest }
      );
    }
  }

  public clear(): void {
    this.segments.clear();
    this.nextSegmentSeq = 1;
  }
}

export function buildForkBoundary(branchId: string, forkTraceSeq: number, forkTimeUs: SimTimeUs): ForkBoundaryMarker {
  return { branchId, forkTraceSeq, forkTimeUs };
}
