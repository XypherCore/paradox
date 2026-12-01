export { computeStitchedTraceDigest, computeTraceDigest, computeTraceEventsDigest } from "./digest.js";
export { TraceStore, type TraceStoreOptions } from "./trace-store.js";
export type { TraceEvent, TraceFilter, TraceOverflowPolicy, TraceStoreSnapshot } from "./types.js";

export const TRACE_PACKAGE_INFO = {
  packageName: "@paradox/trace",
  version: "0.2.0"
} as const;
