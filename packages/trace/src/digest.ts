import { canonicalStringify, sha256Hex } from "@paradox/core";
import type { TraceStore } from "./trace-store.js";

/**
 * Computes a deterministic SHA-256 canonical digest over all recorded trace events and truncation metadata.
 */
export function computeTraceDigest(traceStore: TraceStore): string {
  const snap = traceStore.snapshot();
  return sha256Hex(
    canonicalStringify({
      overflowPolicy: snap.overflowPolicy,
      traceTruncated: snap.traceTruncated,
      truncatedCount: snap.truncatedCount,
      events: snap.events
    })
  );
}
