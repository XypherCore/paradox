import type {
  AutoCheckpointPolicy,
  BranchComparisonReport,
  BranchMutation,
  CheckpointKind,
  CheckpointRecord,
  ComparisonObservationWindow,
  ExperimentBranch,
  ExperimentWorkspaceBundleV2,
  ForkBoundaryMarker
} from "@paradox/branching";
import type { InFlightMessageTelemetry, LinkTelemetrySnapshot, NodeTelemetrySnapshot } from "@paradox/components";
import type { ParadoxErrorCode, RecordedCommand, RunStatus, SimTimeUs } from "@paradox/core";
import type { LiveFaultInput } from "@paradox/faults";
import type { ConsensusSummaryView, MetricsSnapshot, ResilienceSummaryView } from "@paradox/metrics";
import type {
  ClusterInvariantReport,
  RaftNodeInspectionSnapshot,
  ReplicationConsistencySummary,
  VersionedKvEntry
} from "@paradox/protocols";
import type { ExperimentDefinitionV1, ValidationIssue } from "@paradox/schema";
import type { TraceEvent, TraceFilter } from "@paradox/trace";

export type PlaybackSpeed = "0.25x" | "0.5x" | "1x" | "2x" | "5x" | "MAX";

export const PLAYBACK_SPEED_OPTIONS: readonly PlaybackSpeed[] = [
  "0.25x",
  "0.5x",
  "1x",
  "2x",
  "5x",
  "MAX"
] as const;

export function playbackSpeedToMultiplier(speed: PlaybackSpeed): number {
  switch (speed) {
    case "0.25x":
      return 0.25;
    case "0.5x":
      return 0.5;
    case "1x":
      return 1;
    case "2x":
      return 2;
    case "5x":
      return 5;
    case "MAX":
      return Number.POSITIVE_INFINITY;
  }
}

export interface FaultTimelineMarker {
  readonly id: string;
  readonly timestampUs: SimTimeUs;
  readonly faultType: string;
  readonly targetId: string;
  readonly direction?: string | undefined;
  readonly source: "SCHEDULED" | "LIVE_COMMAND";
}

export interface WorkerErrorInfo {
  readonly code:
    | ParadoxErrorCode
    | "WORKER_CRASH"
    | "WORKER_MESSAGE_ERROR"
    | "WORKER_POST_FAILED"
    | "INVALID_WORKER_MESSAGE"
    | "INVALID_COMMAND"
    | "VALIDATION_ERROR"
    | "UNKNOWN_ERROR";
  readonly message: string;
  readonly details?: unknown;
  readonly issues?: readonly ValidationIssue[] | undefined;
}

/**
 * Compact checkpoint summary streamed to the Studio UI without carrying heavy SimulationSnapshotV2 payloads.
 */
export interface CheckpointSummary {
  readonly checkpointId: string;
  readonly experimentId: string;
  readonly branchId: string;
  readonly parentCheckpointId: string | null;
  readonly kind: CheckpointKind;
  readonly label: string;
  readonly createdAtIso: string;
  readonly pinned: boolean;
  readonly virtualTimeUs: SimTimeUs;
  readonly lastProcessedSeq: number;
  readonly eventsProcessed: number;
  readonly atTimestampBoundary: boolean;
  readonly canonicalStateHash: string;
  readonly snapshotDigest: string;
  readonly traceCutoffSeq: number;
  readonly traceSegmentIds: readonly string[];
  readonly snapshotByteSize: number;
  readonly metricsSummary: MetricsSnapshot | null;
  readonly effectiveConfigSummary: {
    readonly nodeCount: number;
    readonly linkCount: number;
    readonly faultCount: number;
    readonly appliedMutationsCount: number;
  };
}

export function toCheckpointSummary(record: CheckpointRecord): CheckpointSummary {
  return {
    checkpointId: record.checkpointId,
    experimentId: record.experimentId,
    branchId: record.branchId,
    parentCheckpointId: record.parentCheckpointId,
    kind: record.kind,
    label: record.label,
    createdAtIso: record.createdAtIso,
    pinned: record.pinned,
    virtualTimeUs: record.virtualTimeUs,
    lastProcessedSeq: record.lastProcessedSeq,
    eventsProcessed: record.eventsProcessed,
    atTimestampBoundary: record.atTimestampBoundary,
    canonicalStateHash: record.canonicalStateHash,
    snapshotDigest: record.snapshotDigest,
    traceCutoffSeq: record.traceCutoffSeq,
    traceSegmentIds: record.traceSegmentIds,
    snapshotByteSize: record.snapshotByteSize,
    metricsSummary: record.metricsSummary,
    effectiveConfigSummary: {
      nodeCount: record.snapshot.effectiveConfig.nodes.length,
      linkCount: record.snapshot.effectiveConfig.links.length,
      faultCount: record.snapshot.effectiveConfig.faults.length,
      appliedMutationsCount: record.snapshot.branchMutationsApplied.length
    }
  };
}

export interface ReplicationTelemetryPoint {
  readonly timestampUs: SimTimeUs;
  readonly maxLagEntries: number;
  readonly totalViolations: number;
  readonly expectedStaleReads: number;
  readonly ackedWritesLost: number;
}

export interface ReplicationOooEntryPreview {
  readonly epoch: number;
  readonly lsn: number;
  readonly key: string;
  readonly value: string;
}

export interface ReplicationNodeDetailSnapshot {
  readonly kind: "replicated_primary" | "replicated_replica";
  readonly kvEntries: readonly VersionedKvEntry[];
  readonly totalKvKeys: number;
  readonly outOfOrderEntries: readonly ReplicationOooEntryPreview[];
  readonly outOfOrderCount: number;
}

export interface ResilienceTelemetryPoint {
  readonly timestampUs: SimTimeUs;
  readonly totalTransportAttempts: number;
  readonly retryAttemptsSent: number;
  readonly rateLimitRejected: number;
  readonly circuitBreakerRejections: number;
  readonly dlqMovedTotal: number;
  readonly queueDepthTotal: number;
  readonly clockSkewAnomalies: number;
  readonly diskIoErrors: number;
}

export interface ResilienceQueueItemPreview {
  readonly queueSeq: number;
  readonly requestId: string;
  readonly deliveryCount: number;
}

export interface ResilienceDlqEntryPreview {
  readonly queueSeq: number;
  readonly queueItemId: string;
  readonly requestId: string;
  readonly reason: string;
  readonly deadLetteredAtUs: SimTimeUs;
  readonly deliveryCount: number;
}

export interface ResilienceNodeDetailSnapshot {
  readonly kind: "message_queue";
  readonly queueDepth: number;
  readonly inFlightCount: number;
  readonly dlqDepth: number;
  readonly backpressureActive: boolean;
  readonly dlqDroppedCount: number;
  readonly messagesLostOnCrash: number;
  readonly queuedPreview: readonly ResilienceQueueItemPreview[];
  readonly dlqPreview: readonly ResilienceDlqEntryPreview[];
}

export interface ConsensusTelemetryPoint {
  readonly timestampUs: SimTimeUs;
  readonly maxTermObserved: number;
  readonly electionsStarted: number;
  readonly electionWins: number;
  readonly leaderCountCurrent: number;
  readonly maxCommitIndex: number;
  readonly maxLastApplied: number;
  readonly committedEntriesTotal: number;
  readonly appliedClientOpsTotal: number;
  readonly diskIoErrors: number;
  readonly invariantViolationsTotal: number;
}

export interface ConsensusNodeDetailSnapshot extends RaftNodeInspectionSnapshot {
  readonly reachablePeerIds: readonly string[];
}

export interface ConsensusObservedLeaderEntry {
  readonly nodeId: string;
  readonly term: number;
  readonly reachablePeersCount: number;
  readonly clusterSize: number;
  readonly quorumSize: number;
  readonly staleRelativeToMaxTerm: boolean;
}

export interface ConsensusClusterReportView {
  readonly clusterId: string;
  readonly branchId: string;
  readonly memberIds: readonly string[];
  readonly quorumSize: number;
  readonly observedLeaders: readonly ConsensusObservedLeaderEntry[];
  readonly invariantReport: ClusterInvariantReport;
}

export interface SimulationTelemetrySnapshot {
  readonly runStatus: RunStatus;
  readonly virtualTimeUs: SimTimeUs;
  readonly eventsProcessed: number;
  readonly pendingEventsCount: number;
  readonly recordedCommands: readonly RecordedCommand[];
  readonly nodeTelemetry: readonly NodeTelemetrySnapshot[];
  readonly linkTelemetry: readonly LinkTelemetrySnapshot[];
  readonly metrics: MetricsSnapshot | null;
  readonly replicationSummary?: ReplicationConsistencySummary | null | undefined;
  readonly replicationTimeSeries?: readonly ReplicationTelemetryPoint[] | undefined;
  readonly replicationNodeDetails?: Readonly<Record<string, ReplicationNodeDetailSnapshot>> | undefined;
  readonly resilienceSummary?: ResilienceSummaryView | null | undefined;
  readonly resilienceTimeSeries?: readonly ResilienceTelemetryPoint[] | undefined;
  readonly resilienceNodeDetails?: Readonly<Record<string, ResilienceNodeDetailSnapshot>> | undefined;
  readonly consensusSummary?: ConsensusSummaryView | null | undefined;
  readonly consensusTimeSeries?: readonly ConsensusTelemetryPoint[] | undefined;
  readonly consensusNodeDetails?: Readonly<Record<string, ConsensusNodeDetailSnapshot>> | undefined;
  readonly consensusClusters?: readonly ConsensusClusterReportView[] | undefined;
  readonly faultMarkers: readonly FaultTimelineMarker[];
  readonly traceDelta: readonly TraceEvent[];
  readonly traceReset: boolean;
  readonly traceTotalSize: number;
  readonly traceMaxEvents: number;
  readonly traceTruncated: boolean;
  readonly traceEvictedCount: number;
  readonly canonicalStateHash?: string | undefined;
  readonly error?: WorkerErrorInfo | undefined;
  readonly networkLockdownActive: boolean;
  readonly activeBranchId: string;
  readonly activeEffectiveConfig: ExperimentDefinitionV1 | null;
  readonly autoCheckpointPolicy: AutoCheckpointPolicy;
  readonly checkpoints: readonly CheckpointSummary[];
  readonly branches: readonly ExperimentBranch[];
  readonly forkBoundaries: readonly ForkBoundaryMarker[];
}

export type WorkerCommand =
  | {
      readonly type: "INIT";
      readonly requestId: string;
      readonly experiment: ExperimentDefinitionV1;
    }
  | {
      readonly type: "RUN";
      readonly requestId: string;
      readonly playbackSpeed: PlaybackSpeed;
    }
  | {
      readonly type: "PAUSE";
      readonly requestId: string;
    }
  | {
      readonly type: "STEP";
      readonly requestId: string;
    }
  | {
      readonly type: "SET_SPEED";
      readonly requestId: string;
      readonly playbackSpeed: PlaybackSpeed;
    }
  | {
      readonly type: "INJECT_FAULT";
      readonly requestId: string;
      readonly fault: LiveFaultInput;
    }
  | {
      readonly type: "RESET";
      readonly requestId: string;
    }
  | {
      readonly type: "QUERY_TRACE";
      readonly requestId: string;
      readonly filter: TraceFilter;
      readonly offset?: number | undefined;
      readonly limit?: number | undefined;
    }
  | {
      readonly type: "GET_CAUSAL_CHAIN";
      readonly requestId: string;
      readonly traceId: string;
    }
  | {
      readonly type: "PING";
      readonly requestId: string;
    }
  | {
      readonly type: "SET_AUTO_CHECKPOINT_POLICY";
      readonly requestId: string;
      readonly policy: AutoCheckpointPolicy;
    }
  | {
      readonly type: "CAPTURE_CHECKPOINT";
      readonly requestId: string;
      readonly label?: string | undefined;
      readonly pinned?: boolean | undefined;
      readonly createdAtIso?: string | undefined;
    }
  | {
      readonly type: "SET_CHECKPOINT_PINNED";
      readonly requestId: string;
      readonly checkpointId: string;
      readonly pinned: boolean;
    }
  | {
      readonly type: "DELETE_CHECKPOINT";
      readonly requestId: string;
      readonly checkpointId: string;
      readonly cascade?: boolean | undefined;
    }
  | {
      readonly type: "RESTORE_CHECKPOINT";
      readonly requestId: string;
      readonly checkpointId: string;
    }
  | {
      readonly type: "FORK_AND_MUTATE_BRANCH";
      readonly requestId: string;
      readonly parentCheckpointId: string;
      readonly name: string;
      readonly mutations: readonly BranchMutation[];
      readonly nowIso?: string | undefined;
    }
  | {
      readonly type: "SWITCH_BRANCH";
      readonly requestId: string;
      readonly branchId: string;
    }
  | {
      readonly type: "DELETE_BRANCH";
      readonly requestId: string;
      readonly branchId: string;
      readonly cascade?: boolean | undefined;
    }
  | {
      readonly type: "COMPARE_BRANCHES";
      readonly requestId: string;
      readonly branchIdA: string;
      readonly branchIdB: string;
      readonly windowMode: ComparisonObservationWindow;
    }
  | {
      readonly type: "EXPORT_WORKSPACE_BUNDLE";
      readonly requestId: string;
      readonly exportedAtIso?: string | undefined;
    }
  | {
      readonly type: "LOAD_WORKSPACE_BUNDLE";
      readonly requestId: string;
      readonly bundle: ExperimentWorkspaceBundleV2;
      readonly activeBranchId?: string | undefined;
    }
  | {
      readonly type: "EXPORT_BRANCH_EXPERIMENT";
      readonly requestId: string;
      readonly branchId: string;
    };

export type WorkerOutboundMessage =
  | {
      readonly type: "ACK";
      readonly requestId: string;
    }
  | {
      readonly type: "ERROR";
      readonly requestId?: string | undefined;
      readonly error: WorkerErrorInfo;
    }
  | {
      readonly type: "TELEMETRY";
      readonly immediate: boolean;
      readonly snapshot: SimulationTelemetrySnapshot;
    }
  | {
      readonly type: "TRACE_QUERY_RESULT";
      readonly requestId: string;
      readonly totalMatched: number;
      readonly events: readonly TraceEvent[];
      readonly traceTruncated: boolean;
      readonly evictedCount: number;
    }
  | {
      readonly type: "CAUSAL_CHAIN_RESULT";
      readonly requestId: string;
      readonly targetEvent: TraceEvent | null;
      readonly ancestors: readonly TraceEvent[];
      readonly descendants: readonly TraceEvent[];
    }
  | {
      readonly type: "PONG";
      readonly requestId: string;
      readonly lockdownActive: boolean;
    }
  | {
      readonly type: "CHECKPOINT_CAPTURED";
      readonly requestId: string;
      readonly checkpoint: CheckpointSummary;
    }
  | {
      readonly type: "BRANCH_FORKED";
      readonly requestId: string;
      readonly branch: ExperimentBranch;
      readonly baseCheckpoint: CheckpointSummary;
    }
  | {
      readonly type: "COMPARE_PROGRESS";
      readonly requestId: string;
      readonly progressFraction: number;
    }
  | {
      readonly type: "COMPARE_RESULT";
      readonly requestId: string;
      readonly report: BranchComparisonReport;
    }
  | {
      readonly type: "WORKSPACE_BUNDLE_EXPORTED";
      readonly requestId: string;
      readonly bundle: ExperimentWorkspaceBundleV2;
    }
  | {
      readonly type: "BRANCH_EXPERIMENT_EXPORTED";
      readonly requestId: string;
      readonly experiment: ExperimentDefinitionV1;
    };

export type { InFlightMessageTelemetry, LinkTelemetrySnapshot, NodeTelemetrySnapshot };
