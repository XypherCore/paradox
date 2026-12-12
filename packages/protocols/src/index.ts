export { PROTOCOL_MODEL_DOCS, type ProtocolModelDoc } from "./protocol-docs.js";
export {
  REPLICATION_MONITOR_ID,
  ReplicationConsistencyMonitor,
  type MonitorSerializedSnapshot,
  type TrackedWriteRecord
} from "./replication-monitor.js";
export {
  ReplicatedPrimaryComponent,
  type PrimarySerializedSnapshot,
  type ReplicatedPrimaryOptions
} from "./replicated-primary.js";
export {
  ReplicatedReplicaComponent,
  type ReplicaSerializedSnapshot,
  type ReplicatedReplicaOptions
} from "./replicated-replica.js";
export {
  compareLogId,
  formatLogId,
  isAtLeastLogId,
  validateReplicationPolicyConfig,
  type ConsistencyViolationBehavior,
  type CrashDurabilityMode,
  type LogIdentity,
  type PrimaryRecoveryPolicy,
  type ProtocolConsistencyMode,
  type ReplicaCrashPersistence,
  type ReplicaProgressState,
  type ReplicationConsistencySummary,
  type ReplicationLogEntry,
  type ReplicationMode,
  type ReplicationPolicyValidationInput,
  type StandbyAckStage,
  type VersionedKvEntry,
  type WriteAckPolicy,
  type WriteTimeoutBehavior
} from "./types.js";
export {
  RAFT_RESOURCE_CEILINGS,
  assessAggregateConsensusBudget,
  assertAggregateConsensusBudget,
  computeMatchedThrough,
  computeRaftCommandDigest,
  computeSafeFollowerCommitIndex,
  validateConsensusConfig,
  type AggregateConsensusBudgetAssessment,
  type AppendEntriesRequest,
  type AppendEntriesResponse,
  type ConsensusClusterBudgetInput,
  type ConsensusConfigValidationInput,
  type RaftClientOutcomeKind,
  type RaftEntryKind,
  type RaftInvariantId,
  type RaftInvariantObservation,
  type RaftInvariantViolation,
  type RaftLogEntry,
  type RaftPersistenceMode,
  type RaftReadConsistencyPolicy,
  type RaftRole,
  type RequestVoteRequest,
  type RequestVoteResponse
} from "./raft/raft-types.js";
export {
  CONSENSUS_INVARIANT_MONITOR_ID,
  RaftInvariantMonitor,
  type AppliedEntryRecord,
  type ClusterInvariantReport,
  type CommittedEntryRecord,
  type ConsensusElectionEventRecord,
  type DurableNodeBaseline,
  type PersistenceOpRecord,
  type RaftInvariantMonitorOptions,
  type RaftInvariantMonitorSnapshot,
  type RaftInvariantReport,
  type SerializedClusterLedger
} from "./raft/raft-invariants.js";
export {
  RaftNodeComponent,
  extractConsensusSummaryView,
  type DurableRaftState,
  type PendingOutboundRpc,
  type PendingRaftClientOp,
  type PersistAction,
  type PersistQueueItem,
  type RaftConsensusReconfigurePatch,
  type RaftKvEntryPreview,
  type RaftLogEntryPreview,
  type RaftNodeInspectionSnapshot,
  type RaftNodeOptions,
  type RaftNodeSerializedSnapshot,
  type RaftPeerProgressView,
  type RaftPendingClientOpPreview
} from "./raft/raft-node.js";
export {
  minimizeExplorerActionPath,
  minimizeFaultSchedule,
  minimizeSequenceDeltaDebug,
  replayExplorerActions,
  runBoundedRaftStateExploration,
  type BoundedExplorationOptions,
  type BoundedExplorationReport,
  type BoundedExplorerBounds,
  type ExplorerActionKind,
  type ExplorerActionStep,
  type ExplorerNodeObservation,
  type ExplorerProtocolObservation,
  type ExplorerSearchStrategy,
  type MinimizeResult
} from "./raft/raft-explorer.js";

export const PROTOCOLS_PACKAGE_INFO = {
  packageName: "@paradox/protocols",
  version: "0.6.0"
} as const;
