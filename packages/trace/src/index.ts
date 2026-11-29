export { computeTraceDigest } from "./digest.js";
export { TraceStore, type TraceStoreOptions } from "./trace-store.js";
export type { TraceEvent, TraceFilter, TraceOverflowPolicy, TraceStoreSnapshot } from "./types.js";

export const TRACE_PACKAGE_INFO = {
  packageName: "@paradox/trace",
  version: "0.1.0"
} as const;
