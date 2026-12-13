export {
  BranchManager,
  type BranchManagerOptions,
  type BranchMutationApplier,
  type ForkBranchInput,
  type ForkBranchResult
} from "./branch-manager.js";
export {
  BranchMutationSchema,
  ExperimentWorkspaceBundleV2Schema,
  parseAndValidateWorkspaceBundleJson,
  serializeWorkspaceBundle,
  type WorkspaceBundleValidationResult
} from "./bundle-schema.js";
export {
  CheckpointManager,
  shouldTriggerAutoCheckpoint,
  type CaptureCheckpointInput,
  type CaptureCheckpointResult,
  type CheckpointManagerOptions
} from "./checkpoint-manager.js";
export {
  compareBranches,
  createBranchComparisonSession,
  findFirstTraceDivergence,
  type BranchComparisonEntry,
  type BranchComparisonReport,
  type BranchComparisonSession,
  type BranchComparisonWarning,
  type BranchReplicationComparison,
  type BranchReplicationEntry,
  type BranchResilienceComparison,
  type BranchConsensusComparison,
  type CompareBranchesInput,
  type ComparisonMetricSummary,
  type ComparisonObservationWindow,
  type ComparisonSliceResult,
  type ComparisonTimeSeriesPoint,
  type ComponentComparisonDelta,
  type DivergenceEventTuple,
  type FailureReasonDelta,
  type TraceDivergenceSummary
} from "./comparison.js";
export {
  applyBranchMutationBatch,
  exportBranchAsExperimentV1,
  projectExperimentWithMutations
} from "./mutations.js";
export {
  captureSnapshotV2,
  computeSnapshotV2Digest,
  deepFreeze,
  extractReplicationStats,
  extractResilienceStats,
  extractConsensusStats,
  verifyAndRestoreSnapshotV2,
  type CaptureSnapshotV2Input,
  type CapturedSnapshotResult,
  type ExtractedReplicationStats
} from "./snapshot-v2.js";
export { TraceLineageStore, buildForkBoundary } from "./trace-lineage.js";
export {
  BRANCHING_LIMITS,
  type AutoCheckpointPolicy,
  type BranchMutation,
  type BranchMutationRecord,
  type BranchOutcomeSummary,
  type CheckpointKind,
  type CheckpointRecord,
  type ExperimentBranch,
  type ForkBoundaryMarker,
  type MaterializedBranchTrace,
  type SimulationSnapshotV2,
  type TraceSegmentRecord,
  type ExperimentWorkspaceBundleV2
} from "./types.js";

export const BRANCHING_PACKAGE_INFO = {
  packageName: "@paradox/branching",
  version: "0.6.0"
} as const;
