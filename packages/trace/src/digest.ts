import { canonicalStringify, sha256Hex } from "@paradox/core";
import type { TraceStore } from "./trace-store.js";
import type { TraceEvent, TraceOverflowPolicy } from "./types.js";

/**
 * Computes a deterministic SHA-256 canonical digest over explicit trace metadata and ordered events.
 */
export function computeTraceEventsDigest(
  events: readonly TraceEvent[],
  overflowPolicy: TraceOverflowPolicy,
  traceTruncated: boolean,
  truncatedCount: number
): string {
  return sha256Hex(
    canonicalStringify({
      overflowPolicy,
      traceTruncated,
      truncatedCount,
      events
    })
  );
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
  deltaTraceStore: TraceStore
): string {
  const snap = deltaTraceStore.snapshot();
  const combined = [...prefixEvents, ...snap.events];
  return computeTraceEventsDigest(
    combined,
    snap.overflowPolicy,
    snap.traceTruncated,
    snap.truncatedCount
  );
}
