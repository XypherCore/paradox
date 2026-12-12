import type { AppReadRoutingPolicy, ReplicationConsistencyMode } from "@paradox/components";
import type { RunStatus, SimTimeUs, SimulationSnapshot, SnapshotIntegrity } from "@paradox/core";
import type { FaultDirection } from "@paradox/faults";
import type { MetricsSnapshot, ResilienceSummaryView, ConsensusSummaryView } from "@paradox/metrics";
import type { QueueOverflowPolicy } from "@paradox/components";
import type {
  CircuitBreakerConfig,
  IdempotencyCacheConfig,
  RetryPolicyConfig,
  TokenBucketConfig
} from "@paradox/resilience";
import type {
  ConsistencyViolationBehavior,
  RaftReadConsistencyPolicy,
  ReplicationConsistencySummary,
  ReplicationMode,
  StandbyAckStage,
  WriteAckPolicy
} from "@paradox/protocols";
import type {
  ExperimentDefinitionV1,
  ExperimentLink,
  ExperimentNode,
  ExperimentScheduledFault,
  ExperimentSchemaVersion
} from "@paradox/schema";
import type { TraceEvent, TraceOverflowPolicy } from "@paradox/trace";

export const BRANCHING_LIMITS = {
  maxCheckpointsPerExperiment: 50,
  hardMaxCheckpointsPerExperiment: 100,
  maxAutoCheckpointsPerBranch: 20,
  maxBranchesPerExperiment: 16,
  hardMaxBranchesPerExperiment: 32,
  warnSnapshotJsonBytes: 4_194_304, // 4 MiB
  maxSnapshotJsonBytes: 8_388_608, // 8 MiB
  maxTraceEventsPerBranch: 50_000,
  hardMaxTraceEventsPerBranch: 100_000,
  maxMutationsPerBatch: 64,
  maxCumulativeBranchMutations: 256,
  maxWorkspaceBundleBytes: 16_777_216 // 16 MiB
} as const;

export type CheckpointKind = "MANUAL" | "AUTO" | "BRANCH_BASE";

export type AutoCheckpointPolicy =
  | { readonly mode: "OFF" }
  | { readonly mode: "ON_FAULT_INJECTION"; readonly maxRetainedAuto?: number }
  | { readonly mode: "INTERVAL_TIME"; readonly everyVirtualMs: number; readonly maxRetainedAuto?: number }
  | { readonly mode: "INTERVAL_EVENTS"; readonly everyEvents: number; readonly maxRetainedAuto?: number };

export type BranchMutation =
  | {
      readonly kind: "UPDATE_NODE_CAPACITY";
      readonly targetId: string;
      readonly maxConcurrency?: number;
      readonly maxConnections?: number;
      readonly maxQueueDepth?: number;
    }
  | {
      readonly kind: "UPDATE_NODE_PROCESSING";
      readonly targetId: string;
      readonly serviceTimeMs?: number;
      readonly serviceJitterMs?: number;
      readonly downstreamTargetId?: string;
      readonly clearDownstreamTarget?: boolean;
      readonly downstreamTimeoutMs?: number;
      readonly readLatencyMs?: number;
      readonly writeLatencyMs?: number;
      readonly latencyJitterMs?: number;
    }
  | {
      readonly kind: "UPDATE_LB_CONFIG";
      readonly targetId: string;
      readonly targets?: readonly string[];
      readonly healthCheck?: {
        readonly enabled: boolean;
        readonly intervalMs: number;
        readonly timeoutMs: number;
        readonly unhealthyThreshold: number;
        readonly healthyThreshold: number;
      };
    }
  | {
      readonly kind: "UPDATE_WORKLOAD_CONFIG";
      readonly targetId: string;
      readonly arrivalPattern?: "constant" | "poisson" | "burst" | "finite_batch";
      readonly rateRps?: number;
      readonly burstConfig?: {
        readonly burstRateRps: number;
        readonly burstDurationMs: number;
        readonly quietDurationMs: number;
      };
      readonly maxRequests?: number;
      readonly requestTimeoutMs?: number;
      readonly readRatio?: number;
    }
  | {
      readonly kind: "UPDATE_LINK_PARAMS";
      readonly targetId: string;
      readonly direction: FaultDirection;
      readonly baseLatencyMs?: number;
      readonly jitterMs?: number;
      readonly packetLossRate?: number;
      readonly preserveFifoOrder?: boolean;
      readonly connectivity?: "CONNECTED" | "DISCONNECTED";
    }
  | {
      readonly kind: "ADD_FUTURE_FAULT";
      readonly fault: ExperimentScheduledFault;
    }
  | {
      readonly kind: "REMOVE_FUTURE_FAULT";
      readonly faultId: string;
    }
  | {
      readonly kind: "MODIFY_FUTURE_FAULT";
      readonly faultId: string;
      readonly fault: ExperimentScheduledFault;
    }
  | {
      readonly kind: "ADD_NODE";
      readonly node: ExperimentNode;
    }
  | {
      readonly kind: "ADD_LINK";
      readonly link: ExperimentLink;
    }
  | {
      readonly kind: "REMOVE_NODE";
      readonly targetId: string;
    }
  | {
      readonly kind: "REMOVE_LINK";
      readonly targetId: string;
    }
  | {
      readonly kind: "UPDATE_REPLICATION_POLICY";
      readonly targetId: string;
      readonly replicationMode?: ReplicationMode;
      readonly writeAckPolicy?: WriteAckPolicy;
      readonly requiredSyncReplicas?: number;
      readonly standbyAckStage?: StandbyAckStage;
      readonly writeAckTimeoutMs?: number;
      readonly replicationDelayMs?: number;
    }
  | {
      readonly kind: "UPDATE_READ_CONSISTENCY";
      readonly targetId: string;
      readonly defaultReadConsistency?: ReplicationConsistencyMode;
      readonly consistencyViolationBehavior?: ConsistencyViolationBehavior;
      readonly operationConsistency?: ReplicationConsistencyMode;
      readonly readRoutingPolicy?: AppReadRoutingPolicy;
      readonly downstreamWriteTargetId?: string;
      readonly downstreamReadTargets?: readonly string[];
    }
  | {
      readonly kind: "UPDATE_RETRY_POLICY";
      readonly targetId: string;
      readonly retryPolicy?: RetryPolicyConfig | undefined;
      readonly downstreamRetryPolicy?: RetryPolicyConfig | undefined;
      readonly attachIdempotencyKey?: boolean | undefined;
    }
  | {
      readonly kind: "UPDATE_CIRCUIT_BREAKER";
      readonly targetId: string;
      readonly circuitBreaker?: CircuitBreakerConfig | undefined;
      readonly downstreamCircuitBreaker?: CircuitBreakerConfig | undefined;
      readonly forceResetCircuitBreaker?: boolean | undefined;
    }
  | {
      readonly kind: "UPDATE_RATE_LIMITER";
      readonly targetId: string;
      readonly rateLimiter: TokenBucketConfig;
    }
  | {
      readonly kind: "UPDATE_QUEUE_CONFIG";
      readonly targetId: string;
      readonly maxQueueDepth?: number | undefined;
      readonly maxInFlightDeliveries?: number | undefined;
      readonly maxDeliveries?: number | undefined;
      readonly ackTimeoutMs?: number | undefined;
      readonly overflowPolicy?: QueueOverflowPolicy | undefined;
      readonly consumerIds?: readonly string[] | undefined;
    }
  | {
      readonly kind: "UPDATE_IDEMPOTENCY_POLICY";
      readonly targetId: string;
      readonly idempotency: IdempotencyCacheConfig;
    }
  | {
      readonly kind: "UPDATE_CONSENSUS_CONFIG";
      readonly targetId: string;
      readonly applyToCluster?: boolean | undefined;
      readonly readConsistency?: RaftReadConsistencyPolicy | undefined;
      readonly heartbeatIntervalMs?: number | undefined;
      readonly electionTimeoutMinMs?: number | undefined;
      readonly electionTimeoutMaxMs?: number | undefined;
      readonly diskFlushLatencyMs?: number | undefined;
    };

export interface BranchMutationRecord {
  readonly mutationSeq: number;
  readonly atTimeUs: SimTimeUs;
  readonly afterSeq: number;
  readonly mutation: BranchMutation;
  readonly summary: string;
}

export interface SimulationSnapshotV2 {
  readonly snapshotFormatVersion: 2;
  readonly engineVersion: string;
  readonly experimentSchemaVersion: ExperimentSchemaVersion;
  readonly integrity: SnapshotIntegrity;
  readonly identity: {
    readonly experimentId: string;
    readonly masterSeed: string | number;
    readonly branchId: string;
    readonly parentCheckpointId: string | null;
  };
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly branchMutationsApplied: readonly BranchMutationRecord[];
  readonly kernelSnapshot: SimulationSnapshot;
}

export interface CheckpointRecord {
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
  readonly snapshot: SimulationSnapshotV2;
}

export interface TraceSegmentRecord {
  readonly segmentId: string;
  readonly experimentId: string;
  readonly branchId: string;
  readonly startSeq: number;
  readonly endSeq: number;
  readonly overflowPolicy: TraceOverflowPolicy;
  readonly traceTruncated: boolean;
  readonly truncatedCount: number;
  readonly eventsDigest: string;
  readonly events: readonly TraceEvent[];
}

export interface ForkBoundaryMarker {
  readonly branchId: string;
  readonly forkTraceSeq: number;
  readonly forkTimeUs: SimTimeUs;
}

export interface MaterializedBranchTrace {
  readonly branchId: string;
  readonly events: readonly TraceEvent[];
  readonly forkBoundaries: readonly ForkBoundaryMarker[];
  readonly traceTruncated: boolean;
  readonly truncatedCount: number;
  readonly traceDigest: string;
}

export interface BranchOutcomeSummary {
  readonly status: RunStatus;
  readonly endTimeUs: SimTimeUs;
  readonly eventsProcessed: number;
  readonly canonicalStateHash: string;
  readonly metrics: MetricsSnapshot;
  readonly replicationSummary?: ReplicationConsistencySummary;
  readonly maxReplicaLagEntries?: number;
  readonly resilienceSummary?: ResilienceSummaryView;
  readonly consensusSummary?: ConsensusSummaryView;
}

export interface ExperimentBranch {
  readonly branchId: string;
  readonly experimentId: string;
  readonly name: string;
  readonly parentBranchId: string | null;
  readonly forkCheckpointId: string | null;
  readonly forkVirtualTimeUs: SimTimeUs;
  readonly forkAfterSeq: number;
  readonly forkTraceSeq: number;
  readonly appliedMutations: readonly BranchMutationRecord[];
  readonly ancestorTraceSegmentIds: readonly string[];
  readonly branchTraceSegmentIds: readonly string[];
  readonly headCheckpointId: string | null;
  readonly status: RunStatus;
  readonly lastVirtualTimeUs: SimTimeUs;
  readonly lastEventsProcessed: number;
  readonly outcomeSummary?: BranchOutcomeSummary;
}

export interface ExperimentWorkspaceBundleV2 {
  readonly bundleVersion: "2.0.0";
  readonly exportedAtIso: string;
  readonly baseExperiment: ExperimentDefinitionV1;
  readonly checkpoints: readonly CheckpointRecord[];
  readonly branches: readonly ExperimentBranch[];
  readonly traceSegments: readonly TraceSegmentRecord[];
}
