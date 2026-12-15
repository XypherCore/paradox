export {
  MAX_VIRTUAL_TIME_US,
  MIN_VIRTUAL_TIME_US,
  addSimTimeUs,
  asSimTimeUs,
  msToUs,
  usToMs,
  type SimTimeUs
} from "./clock.js";
export {
  IncrementalSha256,
  assertSafeJsonStructure,
  canonicalStringify,
  deepCloneJson,
  sha256Hex
} from "./canonical.js";
export {
  SimulationEngine,
  computeCanonicalStateHashFromSnapshot,
  type BatchResult,
  type RunOutcome,
  type SimulationEngineConfig,
  type StepBatchOptions,
  type StepResult
} from "./engine.js";
export { ParadoxError, type ParadoxErrorCode } from "./errors.js";
export { IndexedEventMinHeap, compareSimulationEvents } from "./event-queue.js";
export {
  PrngRegistry,
  Sfc32Prng,
  deriveStreamSeed,
  fnv1a32,
  splitMix32,
  type PrngStateTuple
} from "./prng.js";
export {
  DEFAULT_RESOURCE_LIMITS,
  EventPriority,
  HARD_RESOURCE_CEILINGS,
  MAX_SYSTEM_COMPONENTS,
  type ExternalCommandAction,
  type MetricsHook,
  type RecordedCommand,
  type ResourceLimits,
  type RunStatus,
  type ScheduleEventInput,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent,
  type SimulationSnapshot,
  type SnapshotIntegrity,
  type TerminationCondition,
  type TraceAnchor,
  type TraceEventInput,
  type TraceRecorder
} from "./types.js";

export const PARADOX_CORE_VERSION = "0.6.0" as const;
export const PARADOX_SNAPSHOT_FORMAT_VERSION = 2 as const;

export const CORE_BOUNDARY = {
  packageName: "@paradox/core",
  zeroDependencies: true
} as const;
