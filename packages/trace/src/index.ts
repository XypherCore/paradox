export {
  computeStitchedTraceDigest,
  computeTraceDigest,
  computeTraceEventsDigest,
  createIncrementalTraceDigestRunner,
  type IncrementalTraceDigestInput,
  type IncrementalTraceDigestRunner,
  type IncrementalTraceDigestStepResult
} from "./digest.js";
export { TraceStore, type TraceStoreOptions } from "./trace-store.js";
export type { TraceEvent, TraceFilter, TraceOverflowPolicy, TraceStoreSnapshot } from "./types.js";

export const TRACE_PACKAGE_INFO = {
  packageName: "@paradox/trace",
  version: "0.5.0"
} as const;
