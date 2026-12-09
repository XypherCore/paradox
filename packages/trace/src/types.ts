import type { SimTimeUs, TraceEventInput } from "@paradox/core";

export type TraceOverflowPolicy = "RING_BUFFER" | "HALT_ON_LIMIT";

export interface TraceEvent extends TraceEventInput {
  readonly traceId: string;
  readonly traceSeq: number;
}

export interface TraceFilter {
  readonly searchText?: string;
  readonly types?: readonly string[];
  readonly componentId?: string;
  readonly requestId?: string;
  readonly failuresOnly?: boolean;
  readonly minTimeUs?: SimTimeUs;
  readonly maxTimeUs?: SimTimeUs;
}

export interface TraceStoreSnapshot {
  readonly maxTraceEvents: number;
  readonly overflowPolicy: TraceOverflowPolicy;
  readonly nextTraceSeq: number;
  readonly traceTruncated: boolean;
  readonly truncatedCount: number;
  readonly tracePrefixDigest?: string;
  readonly inheritedPrefixDigest?: string;
  readonly mixWords?: readonly [number, number, number, number];
  readonly events: readonly TraceEvent[];
}
