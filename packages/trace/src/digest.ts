import { IncrementalSha256, canonicalStringify } from "@paradox/core";
import type { TraceStore } from "./trace-store.js";
import type { TraceEvent, TraceOverflowPolicy } from "./types.js";

export interface IncrementalTraceDigestInput {
  readonly events: readonly TraceEvent[];
  readonly overflowPolicy: TraceOverflowPolicy;
  readonly traceTruncated: boolean;
  readonly truncatedCount: number;
  readonly batchCheckSize?: number;
}

export interface IncrementalTraceDigestStepResult {
  readonly done: boolean;
  readonly processedCount: number;
  readonly totalCount: number;
  readonly digest?: string;
}

export interface IncrementalTraceDigestRunner {
  stepSlice(maxWallClockMs?: number, nowMs?: () => number): IncrementalTraceDigestStepResult;
}

/**
 * Streams canonical trace events + metadata through IncrementalSha256 cooperatively within a wall-clock budget.
 */
export function createIncrementalTraceDigestRunner(
  input: IncrementalTraceDigestInput
): IncrementalTraceDigestRunner {
  const batchCheckSize = Math.max(1, input.batchCheckSize ?? 16);
  const totalCount = input.events.length;
  const hasher = new IncrementalSha256().updateUtf8('{"events":[');
  let index = 0;
  let done = false;
  let cachedDigest = "";

  const finalize = (): string => {
    hasher.updateUtf8(
      `],"overflowPolicy":${canonicalStringify(input.overflowPolicy)},"traceTruncated":${canonicalStringify(
        input.traceTruncated
      )},"truncatedCount":${canonicalStringify(input.truncatedCount)}}`
    );
    cachedDigest = hasher.digestHex();
    done = true;
    return cachedDigest;
  };

  return {
    stepSlice(
      maxWallClockMs = Number.POSITIVE_INFINITY,
      nowMs?: () => number
    ): IncrementalTraceDigestStepResult {
      if (done) {
        return {
          done: true,
          processedCount: totalCount,
          totalCount,
          digest: cachedDigest
        };
      }

      const startMs = nowMs ? nowMs() : 0;
      let processedInSlice = 0;

      while (index < totalCount) {
        const endBatch = Math.min(totalCount, index + batchCheckSize);
        for (; index < endBatch; index++) {
          const ev = input.events[index];
          if (index > 0) {
            hasher.updateUtf8(",");
          }
          hasher.updateUtf8(ev === undefined ? "null" : canonicalStringify(ev));
          processedInSlice += 1;
        }
        if (nowMs && index < totalCount && processedInSlice > 0 && nowMs() - startMs >= maxWallClockMs) {
          return {
            done: false,
            processedCount: index,
            totalCount
          };
        }
      }

      const digest = finalize();
      return {
        done: true,
        processedCount: totalCount,
        totalCount,
        digest
      };
    }
  };
}

/**
 * Computes a deterministic SHA-256 canonical digest over explicit trace metadata and ordered events.
 */
export function computeTraceEventsDigest(
  events: readonly TraceEvent[],
  overflowPolicy: TraceOverflowPolicy,
  traceTruncated: boolean,
  truncatedCount: number
): string {
  const runner = createIncrementalTraceDigestRunner({
    events,
    overflowPolicy,
    traceTruncated,
    truncatedCount
  });
  const res = runner.stepSlice();
  return res.digest!;
}

/**
 * Computes a deterministic SHA-256 canonical digest over all recorded trace events and truncation metadata.
 */
export function computeTraceDigest(traceStore: TraceStore): string {
  const snap = traceStore.snapshot();
  return computeTraceEventsDigest(
    snap.events,
    snap.overflowPolicy,
    snap.traceTruncated,
    snap.truncatedCount
  );
}

/**
 * Computes canonical digest across an immutable parent prefix segment stitched with branch-local delta events.
 */
export function computeStitchedTraceDigest(
  prefixEvents: readonly TraceEvent[],
  deltaTraceStore: TraceStore,
  options?: { readonly prefixTruncated?: boolean; readonly prefixTruncatedCount?: number }
): string {
  const snap = deltaTraceStore.snapshot();
  const combined = [...prefixEvents, ...snap.events];
  return computeTraceEventsDigest(
    combined,
    snap.overflowPolicy,
    snap.traceTruncated || options?.prefixTruncated === true,
    Math.max(snap.truncatedCount, options?.prefixTruncatedCount ?? 0)
  );
}
