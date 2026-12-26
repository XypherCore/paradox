export const SDK_VERSION = "0.7.0" as const;
export const RESULT_FORMAT_VERSION = "1.0.0" as const;
export const REPRODUCIBILITY_FORMAT_VERSION = "1.0.0" as const;
export const BATCH_REPORT_VERSION = "1.0.0" as const;
export const BATCH_SCHEMA_VERSION = "1.0.0" as const;
export const SUPPORTED_EXPERIMENT_SCHEMA_VERSIONS = ["1.0.0", "1.1.0", "1.2.0", "1.3.0"] as const;

export const BATCH_LIMIT_CEILINGS = {
  maxBatchSweepSpecBytes: 1_048_576,
  maxAxesPerBatch: 4,
  defaultMaxRunsPerBatch: 32,
  hardMaxRunsPerBatch: 128,
  defaultMaxTotalEventsPerBatch: 2_000_000,
  hardMaxTotalEventsPerBatch: 10_000_000,
  maxAssertionsPerRun: 64,
  maxAggregateAssertionsPerBatch: 64,
  maxViolationsRetainedPerBatchRun: 16,
  maxRetainedTraceEventsInBatchReport: 0,
  progressiveReportAccumulationBytes: 8_388_608,
  maxBatchReportSerializedBytes: 16_777_216,
  concurrency: 1
} as const;

export interface SdkByteLimits {
  readonly maxExperimentJsonBytes: number;
  readonly maxWorkspaceBundleBytes: number;
  readonly maxArtifactBytes: number;
}

export type SdkExperimentSchemaVersion = "1.0.0" | "1.1.0" | "1.2.0" | "1.3.0";

export type SdkRunStatus =
  | "IDLE"
  | "RUNNING"
  | "PAUSED"
  | "COMPLETED_BY_CONDITION"
  | "ABORTED_LIMIT_EXCEEDED"
  | "ABORTED_SAFETY_TIMEOUT"
  | "ABORTED_USER_CANCEL"
  | "FAILED_INTERNAL";

export type SessionLifecycleState = SdkRunStatus | "DISPOSED";

export type SdkTraceOverflowPolicy = "RING_BUFFER" | "HALT_ON_LIMIT";

export type SdkFaultDirection = "BOTH" | "FORWARD" | "REVERSE";

export type SdkReplicationConsistencyMode =
  | "EVENTUAL"
  | "MONOTONIC_READS"
  | "READ_YOUR_WRITES"
  | "PRIMARY_LOCAL_READ";

export type SdkAppReadRoutingPolicy =
  | "PRIMARY_ONLY"
  | "REPLICAS_ROUND_ROBIN"
  | "PRIMARY_AND_REPLICAS_RR"
  | "SESSION_STICKY_REPLICA";

export type SdkRaftReadConsistencyPolicy = "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ";

export type SdkComparisonWindowMode = "FULL_RUN" | "SHARED_HORIZON";

export type ParadoxSdkErrorCode =
  | "INVALID_EXPERIMENT"
  | "INVALID_ARGUMENT"
  | "INVALID_STATE"
  | "OPERATION_IN_PROGRESS"
  | "INCOMPATIBLE_SCHEMA"
  | "INCOMPATIBLE_SNAPSHOT"
  | "SNAPSHOT_INTEGRITY_FAILED"
  | "RESOURCE_LIMIT_EXCEEDED"
  | "ZERO_TIME_CYCLE_LIMIT_EXCEEDED"
  | "CANCELLED"
  | "UNSUPPORTED_METRIC"
  | "INTERNAL_ERROR";

export type ParadoxSdkErrorCategory =
  | "VALIDATION"
  | "COMPATIBILITY"
  | "RESOURCE_LIMIT"
  | "CANCELLATION"
  | "STATE"
  | "INTERNAL";

export interface ParadoxSdkDiagnostic {
  readonly code: ParadoxSdkErrorCode;
  readonly category: ParadoxSdkErrorCategory;
  readonly message: string;
  readonly retryable: false;
  readonly causeCode?: string | undefined;
  readonly path?: string | undefined;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}

export interface SdkParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
  readonly buildMetadata: readonly string[];
  readonly raw: string;
}

export interface SdkEngineCompatibilityAssessment {
  readonly compatible: boolean;
  readonly legacyRangeMatch: boolean;
  readonly exactRuntimeMatch: boolean;
  readonly declaredRange: string;
  readonly currentEngineVersion: string;
  readonly parsedCurrentVersion: SdkParsedSemver | null;
  readonly advisoryNotice?: string | undefined;
}

export interface SdkValidationIssue {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly entityId?: string | undefined;
  readonly fieldPath?: string | undefined;
}

export interface SdkRetryBudgetConfig {
  readonly enabled: boolean;
  readonly windowMs: number;
  readonly maxRetryRatio: number;
  readonly minRetriesInWindow: number;
}

export interface SdkRetryPolicyConfig {
  readonly maxAttempts: number;
  readonly perAttemptTimeoutMs?: number | undefined;
  readonly backoffStrategy: "FIXED" | "EXPONENTIAL";
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly jitterMode: "NONE" | "FULL" | "EQUAL" | "DECORRELATED";
  readonly staleAttemptPolicy?: "IGNORE_STALE_ATTEMPT" | undefined;
  readonly allowNonIdempotentWriteRetries?: boolean | undefined;
  readonly retryOnUncertainTimeout?: boolean | undefined;
  readonly retryableFailureReasons?: readonly string[] | undefined;
  readonly retryBudget?: SdkRetryBudgetConfig | undefined;
}

export interface SdkCircuitBreakerConfig {
  readonly enabled: boolean;
  readonly slidingWindowSize: number;
  readonly minimumNumberOfCalls: number;
  readonly failureRateThreshold: number;
  readonly consecutiveFailureThreshold?: number | undefined;
  readonly openDurationMs: number;
  readonly halfOpenMaxCalls: number;
  readonly halfOpenSuccessThreshold?: number | undefined;
  readonly resetOnCrash?: boolean | undefined;
  readonly cooldownClockMode?: "CANONICAL" | "LOCAL_CLOCK" | undefined;
  readonly countRateLimitAsFailure?: boolean | undefined;
}

export interface SdkTokenBucketConfig {
  readonly enabled: boolean;
  readonly bucketCapacity: number;
  readonly refillRatePerSec: number;
  readonly tokensPerRequest?: number | undefined;
  readonly exceededPolicy?: "REJECT_429" | "QUEUE_UP_TO_CAPACITY" | undefined;
  readonly maxQueueDepth?: number | undefined;
}

export interface SdkIdempotencyCacheConfig {
  readonly enabled: boolean;
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly inFlightPolicy?: "REJECT_IN_FLIGHT_409" | "COALESCE_WAITERS" | undefined;
  readonly durability?: "PERSISTENT" | "VOLATILE" | undefined;
  readonly maxWaitersPerKey?: number | undefined;
}

export interface SdkNodePosition {
  readonly x: number;
  readonly y: number;
}

export interface SdkClientNode {
  readonly id: string;
  readonly kind: "client";
  readonly label: string;
  readonly position: SdkNodePosition;
  readonly config: {
    readonly targetId: string;
    readonly arrivalPattern: "constant" | "poisson" | "burst" | "finite_batch";
    readonly rateRps: number;
    readonly burstConfig?: {
      readonly burstRateRps: number;
      readonly burstDurationMs: number;
      readonly quietDurationMs: number;
    } | undefined;
    readonly maxRequests?: number | undefined;
    readonly requestTimeoutMs: number;
    readonly readRatio: number;
    readonly keySpaceSize?: number | undefined;
    readonly sessionCount?: number | undefined;
    readonly operationConsistency?: SdkReplicationConsistencyMode | undefined;
    readonly retryPolicy?: SdkRetryPolicyConfig | undefined;
    readonly circuitBreaker?: SdkCircuitBreakerConfig | undefined;
    readonly attachIdempotencyKey?: boolean | undefined;
    readonly consensusPeerIds?: readonly string[] | undefined;
    readonly raftReadConsistency?: SdkRaftReadConsistencyPolicy | undefined;
  };
}

export interface SdkLoadBalancerNode {
  readonly id: string;
  readonly kind: "load_balancer";
  readonly label: string;
  readonly position: SdkNodePosition;
  readonly config: {
    readonly targets: readonly string[];
    readonly routingPolicy: "round_robin";
    readonly healthCheck: {
      readonly enabled: boolean;
      readonly intervalMs: number;
      readonly timeoutMs: number;
      readonly unhealthyThreshold: number;
      readonly healthyThreshold: number;
    };
    readonly noHealthyBackendPolicy: "FAIL_FAST_503";
  };
}

export interface SdkAppServerNode {
  readonly id: string;
  readonly kind: "app_server";
  readonly label: string;
  readonly position: SdkNodePosition;
  readonly config: {
    readonly serviceTimeMs: number;
    readonly serviceJitterMs?: number | undefined;
    readonly maxConcurrency: number;
    readonly maxQueueDepth: number;
    readonly downstreamTargetId?: string | undefined;
    readonly downstreamTimeoutMs?: number | undefined;
    readonly downstreamWriteTargetId?: string | undefined;
    readonly downstreamReadTargets?: readonly string[] | undefined;
    readonly downstreamConsensusTargets?: readonly string[] | undefined;
    readonly raftReadConsistency?: SdkRaftReadConsistencyPolicy | undefined;
    readonly readRoutingPolicy?: SdkAppReadRoutingPolicy | undefined;
    readonly rateLimiter?: SdkTokenBucketConfig | undefined;
    readonly downstreamCircuitBreaker?: SdkCircuitBreakerConfig | undefined;
    readonly downstreamRetryPolicy?: SdkRetryPolicyConfig | undefined;
    readonly attachIdempotencyKey?: boolean | undefined;
    readonly downstreamQueueTarget?: boolean | undefined;
  };
}

export interface SdkDatabaseNode {
  readonly id: string;
  readonly kind: "database";
  readonly label: string;
  readonly position: SdkNodePosition;
  readonly config: {
    readonly readLatencyMs: number;
    readonly writeLatencyMs: number;
    readonly latencyJitterMs?: number | undefined;
    readonly maxConnections: number;
    readonly maxQueueDepth: number;
    readonly rateLimiter?: SdkTokenBucketConfig | undefined;
    readonly idempotency?: SdkIdempotencyCacheConfig | undefined;
  };
}

export interface SdkReplicatedPrimaryNode {
  readonly id: string;
  readonly kind: "replicated_primary";
  readonly label: string;
  readonly position: SdkNodePosition;
  readonly config: {
    readonly replicaIds: readonly string[];
    readonly replicationMode: "ASYNC" | "SEMI_SYNC" | "SYNC_ALL";
    readonly writeAckPolicy: "LEADER_ONLY" | "SYNC_QUORUM" | "SYNC_ALL";
    readonly requiredSyncReplicas?: number | undefined;
    readonly standbyAckStage: "LOG_RECEIVED" | "APPLIED";
    readonly writeAckTimeoutMs?: number | undefined;
    readonly writeTimeoutBehavior: string;
    readonly crashDurabilityMode: "DURABLE_WAL" | "VOLATILE_TAIL_LOSS";
    readonly recoveryPolicy: string;
    readonly readLatencyMs: number;
    readonly writeLatencyMs: number;
    readonly latencyJitterMs?: number | undefined;
    readonly maxConnections: number;
    readonly maxQueueDepth: number;
    readonly replicationDelayMs?: number | undefined;
    readonly replicationBatchSize?: number | undefined;
    readonly catchupIntervalMs?: number | undefined;
    readonly maxLogEntries?: number | undefined;
    readonly walFlushIntervalMs?: number | undefined;
    readonly rateLimiter?: SdkTokenBucketConfig | undefined;
    readonly idempotency?: SdkIdempotencyCacheConfig | undefined;
  };
}

export interface SdkReplicatedReplicaNode {
  readonly id: string;
  readonly kind: "replicated_replica";
  readonly label: string;
  readonly position: SdkNodePosition;
  readonly config: {
    readonly primaryId: string;
    readonly applyLatencyMs: number;
    readonly applyJitterMs?: number | undefined;
    readonly readLatencyMs: number;
    readonly maxConnections: number;
    readonly maxQueueDepth: number;
    readonly maxOutOfOrderBuffer?: number | undefined;
    readonly crashPersistence: "PERSISTENT_KV" | "VOLATILE_RESET";
    readonly defaultReadConsistency: SdkReplicationConsistencyMode;
    readonly consistencyViolationBehavior: "SERVE_ANYWAY" | "FAIL_UNMET_503" | "WAIT_FOR_LSN" | "FORWARD_TO_PRIMARY";
    readonly waitForLsnTimeoutMs?: number | undefined;
  };
}

export interface SdkMessageQueueNode {
  readonly id: string;
  readonly kind: "message_queue";
  readonly label: string;
  readonly position: SdkNodePosition;
  readonly config: {
    readonly consumerIds: readonly string[];
    readonly deliveryGuarantee: "AT_MOST_ONCE" | "AT_LEAST_ONCE" | "EXACTLY_ONCE";
    readonly producerAckMode?: "ON_ENQUEUE" | "ON_CONSUMER_ACK" | undefined;
    readonly maxQueueDepth: number;
    readonly maxInFlightDeliveries: number;
    readonly maxDeliveries: number;
    readonly ackTimeoutMs: number;
    readonly redeliveryDelayMs?: number | undefined;
    readonly messageTtlMs?: number | undefined;
    readonly highWatermarkRatio?: number | undefined;
    readonly maxDlqDepth: number;
    readonly dlqRetentionPolicy?: "DROP_OLDEST_DLQ" | "REJECT_WHEN_FULL" | undefined;
    readonly overflowPolicy: "REJECT_NEW" | "DROP_OLDEST" | "DEAD_LETTER_NEW";
    readonly durabilityMode: "IN_MEMORY" | "DURABLE_LOG";
    readonly rateLimiter?: SdkTokenBucketConfig | undefined;
    readonly idempotency?: SdkIdempotencyCacheConfig | undefined;
  };
}

export interface SdkRaftNode {
  readonly id: string;
  readonly kind: "raft_node";
  readonly label: string;
  readonly position: SdkNodePosition;
  readonly config: {
    readonly clusterId: string;
    readonly clusterNodeIds: readonly string[];
    readonly storageMode: string;
    readonly readConsistency: string;
    readonly enablePreVote?: boolean | undefined;
    readonly heartbeatIntervalMs: number;
    readonly electionTimeoutMinMs: number;
    readonly electionTimeoutMaxMs: number;
    readonly diskFlushLatencyMs: number;
    readonly maxLogEntries?: number | undefined;
    readonly maxPendingAppendEntriesPerPeer?: number | undefined;
    readonly maxPendingPersistenceOpsPerNode?: number | undefined;
  };
}

export type SdkExperimentNode =
  | SdkClientNode
  | SdkLoadBalancerNode
  | SdkAppServerNode
  | SdkDatabaseNode
  | SdkReplicatedPrimaryNode
  | SdkReplicatedReplicaNode
  | SdkMessageQueueNode
  | SdkRaftNode;

export interface SdkLinkDirectionConfig {
  readonly baseLatencyMs: number;
  readonly jitterMs: number;
  readonly packetLossRate: number;
  readonly connectivity: "CONNECTED" | "DISCONNECTED";
  readonly preserveFifoOrder: boolean;
}

export interface SdkExperimentLink {
  readonly id: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly label?: string | undefined;
  readonly forward: SdkLinkDirectionConfig;
  readonly reverse: SdkLinkDirectionConfig;
}

export type SdkScheduledFault =
  | { readonly id: string; readonly atTimeMs: number; readonly type: "NODE_CRASH"; readonly targetId: string }
  | { readonly id: string; readonly atTimeMs: number; readonly type: "NODE_RECOVER"; readonly targetId: string }
  | {
      readonly id: string;
      readonly atTimeMs: number;
      readonly type: "LINK_DISCONNECT";
      readonly targetId: string;
      readonly direction?: SdkFaultDirection | undefined;
    }
  | {
      readonly id: string;
      readonly atTimeMs: number;
      readonly type: "LINK_RECONNECT";
      readonly targetId: string;
      readonly direction?: SdkFaultDirection | undefined;
    }
  | {
      readonly id: string;
      readonly atTimeMs: number;
      readonly type: "LINK_LATENCY_SPIKE";
      readonly targetId: string;
      readonly direction?: SdkFaultDirection | undefined;
      readonly addedLatencyMs: number;
      readonly durationMs?: number | undefined;
    }
  | {
      readonly id: string;
      readonly atTimeMs: number;
      readonly type: "LINK_PACKET_LOSS";
      readonly targetId: string;
      readonly direction?: SdkFaultDirection | undefined;
      readonly packetLossRate: number;
      readonly durationMs?: number | undefined;
    }
  | {
      readonly id: string;
      readonly atTimeMs: number;
      readonly type: "CLOCK_SKEW";
      readonly targetId: string;
      readonly offsetMs: number;
      readonly driftPpm?: number | undefined;
      readonly durationMs?: number | undefined;
    }
  | { readonly id: string; readonly atTimeMs: number; readonly type: "CLOCK_SKEW_RESET"; readonly targetId: string }
  | {
      readonly id: string;
      readonly atTimeMs: number;
      readonly type: "DISK_SLOW_IO";
      readonly targetId: string;
      readonly addedLatencyMs: number;
      readonly jitterMs?: number | undefined;
      readonly ioScope?: "WRITES_ONLY" | "ALL_IO" | undefined;
      readonly durationMs?: number | undefined;
    }
  | {
      readonly id: string;
      readonly atTimeMs: number;
      readonly type: "DISK_SLOW_IO_RESTORE";
      readonly targetId: string;
    }
  | {
      readonly id: string;
      readonly atTimeMs: number;
      readonly type: "DISK_FAILURE";
      readonly targetId: string;
      readonly mode?: "FAIL_WRITES" | "FAIL_ALL_IO" | undefined;
      readonly durationMs?: number | undefined;
    }
  | { readonly id: string; readonly atTimeMs: number; readonly type: "DISK_RECOVER"; readonly targetId: string };

export type SdkLiveFaultInput =
  | { readonly type: "NODE_CRASH"; readonly targetId: string }
  | { readonly type: "NODE_RECOVER"; readonly targetId: string }
  | { readonly type: "CLOCK_SKEW"; readonly targetId: string; readonly offsetMs: number; readonly driftPpm?: number | undefined; readonly durationMs?: number | undefined }
  | { readonly type: "CLOCK_SKEW_RESET"; readonly targetId: string }
  | {
      readonly type: "DISK_SLOW_IO";
      readonly targetId: string;
      readonly addedLatencyMs: number;
      readonly jitterMs?: number | undefined;
      readonly ioScope?: "WRITES_ONLY" | "ALL_IO" | undefined;
      readonly durationMs?: number | undefined;
    }
  | { readonly type: "DISK_SLOW_IO_RESTORE"; readonly targetId: string }
  | {
      readonly type: "DISK_FAILURE";
      readonly targetId: string;
      readonly mode?: "FAIL_WRITES" | "FAIL_ALL_IO" | undefined;
      readonly durationMs?: number | undefined;
    }
  | { readonly type: "DISK_RECOVER"; readonly targetId: string }
  | { readonly type: "LINK_DISCONNECT"; readonly targetId: string; readonly direction?: SdkFaultDirection | undefined }
  | { readonly type: "LINK_RECONNECT"; readonly targetId: string; readonly direction?: SdkFaultDirection | undefined }
  | {
      readonly type: "LINK_LATENCY_SPIKE";
      readonly targetId: string;
      readonly direction?: SdkFaultDirection | undefined;
      readonly addedLatencyMs: number;
      readonly durationMs?: number | undefined;
    }
  | {
      readonly type: "LINK_PACKET_LOSS";
      readonly targetId: string;
      readonly direction?: SdkFaultDirection | undefined;
      readonly packetLossRate: number;
      readonly durationMs?: number | undefined;
    };

export interface SdkRecordedCommand {
  readonly commandSeq: number;
  readonly atTimeUs: number;
  readonly afterSeq: number;
  readonly action: {
    readonly kind:
      | "NODE_CRASH"
      | "NODE_RECOVER"
      | "CLOCK_SKEW"
      | "CLOCK_SKEW_RESET"
      | "DISK_SLOW_IO"
      | "DISK_SLOW_IO_RESTORE"
      | "DISK_FAILURE"
      | "DISK_RECOVER"
      | "LINK_DISCONNECT"
      | "LINK_RECONNECT"
      | "LINK_LATENCY_SPIKE"
      | "LINK_PACKET_LOSS";
    readonly targetId: string;
    readonly params: Readonly<Record<string, string | number | boolean>>;
  };
}

export interface SdkResourceLimitsOverride {
  readonly maxNodes?: number | undefined;
  readonly maxLinks?: number | undefined;
  readonly maxVirtualTimeMs?: number | undefined;
  readonly maxPendingEvents?: number | undefined;
  readonly maxSimulationEvents?: number | undefined;
  readonly maxSameTimestampEvents?: number | undefined;
  readonly maxQueueDepthPerComponent?: number | undefined;
  readonly maxTraceEvents?: number | undefined;
  readonly maxTrackedRequestLatencies?: number | undefined;
}

export interface SdkTerminationCondition {
  readonly maxVirtualTimeMs?: number | undefined;
  readonly maxEventsProcessed?: number | undefined;
  readonly maxGeneratedRequests?: number | undefined;
  readonly stopWhenIdle?: boolean | undefined;
}

export interface SdkExperimentDefinitionV1 {
  readonly schemaVersion: SdkExperimentSchemaVersion;
  readonly engineCompatibility: string;
  readonly metadata: {
    readonly id: string;
    readonly name: string;
    readonly description?: string | undefined;
    readonly author?: string | undefined;
    readonly tags?: readonly string[] | undefined;
  };
  readonly seed: string | number;
  readonly limits?: SdkResourceLimitsOverride | undefined;
  readonly termination: SdkTerminationCondition;
  readonly nodes: readonly SdkExperimentNode[];
  readonly links: readonly SdkExperimentLink[];
  readonly faults: readonly SdkScheduledFault[];
  readonly recordedCommands: readonly SdkRecordedCommand[];
}

export interface SdkExperimentValidationReport {
  readonly valid: boolean;
  readonly schemaVersion?: SdkExperimentSchemaVersion | undefined;
  readonly engineVersion: string;
  readonly compatibility: SdkEngineCompatibilityAssessment;
  readonly compatible: boolean;
  readonly requiresUpgradeWarning?: string | undefined;
  readonly issues: readonly SdkValidationIssue[];
  readonly normalizedExperiment?: SdkExperimentDefinitionV1 | undefined;
}

export interface SdkLatencySummary {
  readonly count: number;
  readonly minMs: number | null;
  readonly meanMs: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
  readonly maxMs: number | null;
  readonly sampleTruncated: boolean;
  readonly percentilesValid?: boolean | undefined;
}

export interface SdkComponentMetricSummary {
  readonly componentId: string;
  readonly availability: "HEALTHY" | "CRASHED" | "REMOVED";
  readonly activeSlots: number;
  readonly maxConcurrency: number;
  readonly queueDepth: number;
  readonly maxQueueDepth: number;
  readonly utilization: number;
  readonly downtimeMs: number;
  readonly availabilityPct: number;
}

export interface SdkTimeSeriesPoint {
  readonly timestampUs: number;
  readonly generatedRequests: number;
  readonly completedRequests: number;
  readonly failedRequests: number;
  readonly pendingRequests: number;
  readonly completedRps: number;
  readonly failedRps: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly totalQueueDepth: number;
  readonly avgUtilization: number;
}

export interface SdkReplicationConsistencySummary {
  readonly writesCommitted: number;
  readonly writesAcknowledged: number;
  readonly writeAckTimeouts: number;
  readonly readsCompleted: number;
  readonly expectedStaleReads: number;
  readonly observedSessionAnomalies: {
    readonly readYourWrites: number;
    readonly monotonicReads: number;
  };
  readonly enforcedViolations: {
    readonly readYourWrites: number;
    readonly monotonicReads: number;
    readonly primaryLocalRead: number;
    readonly consistentPrefix: number;
  };
  readonly ackedWritesLost: number;
  readonly uncertainTimeoutsTotal: number;
  readonly duplicateEntriesIgnored: number;
  readonly outOfOrderBufferedTotal: number;
  readonly staleMessagesRejected: number;
  readonly divergentTailsReconciled: number;
}

export interface SdkResilienceSummaryView {
  readonly logicalRequestsStarted: number;
  readonly logicalRequestsSucceeded: number;
  readonly logicalRequestsFailed: number;
  readonly logicalRetriesSuppressedForSafety: number;
  readonly totalTransportAttempts: number;
  readonly retryAttemptsSent: number;
  readonly retrySuccesses: number;
  readonly retriesSuppressedByBudget: number;
  readonly staleAttemptResponsesIgnored: number;
  readonly brokerAccepted: number;
  readonly brokerRejectedFull: number;
  readonly brokerEvictedOverflow: number;
  readonly consumerDeliveriesDispatched: number;
  readonly consumerExecutionsSucceeded: number;
  readonly consumerExecutionsNacked: number;
  readonly brokerStaleAcksIgnored: number;
  readonly dlqMovedTotal: number;
  readonly dlqDroppedOrEvicted: number;
  readonly queueMessagesLostOnCrash: number;
  readonly idempotentReplaysServed: number;
  readonly idempotentInFlightCoalesced: number;
  readonly idempotentInFlightRejected: number;
  readonly idempotencyFingerprintConflicts: number;
  readonly idempotencyCacheEvictions: number;
  readonly duplicateMutationsExecuted: number;
  readonly writeAuditTruncated: boolean;
  readonly writeAuditEvictedCount: number;
  readonly writeAuditMaxEntries: number;
  readonly circuitBreakerRejections: number;
  readonly circuitBreakerTransitions: number;
  readonly circuitBreakerStaleOutcomesIgnored: number;
  readonly rateLimitAllowed: number;
  readonly rateLimitRejected: number;
  readonly rateLimitQueued: number;
  readonly clockSkewEvents: number;
  readonly clockSkewTimersRescheduled: number;
  readonly clockSkewAnomalies: number;
  readonly diskSlowIoOps: number;
  readonly diskSlowAddedLatencyTotalUs: number;
  readonly diskIoErrors: number;
  readonly diskWalFlushFailures: number;
}

export interface SdkConsensusSummaryView {
  readonly clusterCount: number;
  readonly nodeCount: number;
  readonly maxTermObserved: number;
  readonly electionsStarted: number;
  readonly electionWins: number;
  readonly leaderCountCurrent: number;
  readonly maxCommitIndex: number;
  readonly maxLastApplied: number;
  readonly clientWritesAdmitted: number;
  readonly clientLoggedReadsAdmitted: number;
  readonly staleLocalReadsServed: number;
  readonly nonLeaderRejections: number;
  readonly diskAbortedClientOps: number;
  readonly committedEntriesTotal: number;
  readonly appliedClientOpsTotal: number;
  readonly staleRpcsIgnored: number;
  readonly stalePersistencesIgnored: number;
  readonly diskIoErrors: number;
  readonly invariantViolationsTotal: number;
  readonly anyIncompleteEvidence: boolean;
}

export interface SdkMetricsSnapshot {
  readonly atTimeUs: number;
  readonly windowUs: number;
  readonly generatedRequests: number;
  readonly completedRequests: number;
  readonly failedRequests: number;
  readonly pendingRequests: number;
  readonly failedByReason: Readonly<Record<string, number>>;
  readonly cumulativeThroughputRps: number;
  readonly windowCompletedRps: number;
  readonly windowFailedRps: number;
  readonly completedLatency: SdkLatencySummary;
  readonly components: Readonly<Record<string, SdkComponentMetricSummary>>;
  readonly timeSeries: readonly SdkTimeSeriesPoint[];
  readonly timeSeriesTruncated?: boolean | undefined;
  readonly timeSeriesDecimatedCount?: number | undefined;
  readonly resilience?: SdkResilienceSummaryView | undefined;
  readonly consensus?: SdkConsensusSummaryView | undefined;
}

export type SdkRaftInvariantId =
  | "ELECTION_SAFETY"
  | "LEADER_APPEND_ONLY"
  | "LOG_MATCHING"
  | "LEADER_COMPLETENESS"
  | "STATE_MACHINE_SAFETY"
  | "PERSISTENCE_BOUNDARY"
  | "FOLLOWER_COMMIT_SAFETY";

export interface SdkRaftInvariantViolation {
  readonly invariant: SdkRaftInvariantId;
  readonly code: string;
  readonly clusterId: string;
  readonly branchId: string;
  readonly message: string;
  readonly term?: number | undefined;
  readonly index?: number | undefined;
  readonly nodeId?: string | undefined;
  readonly peerNodeId?: string | undefined;
  readonly timestampUs: number;
  readonly eventSeq: number;
}

export interface SdkConsensusElectionEventRecord {
  readonly term: number;
  readonly leaderId: string;
  readonly voterIds: readonly string[];
  readonly quorumSize?: number | undefined;
  readonly electedAtUs: number;
  readonly eventSeq: number;
}

export interface SdkClusterInvariantReport {
  readonly clusterId: string;
  readonly branchId: string;
  readonly observationCount: number;
  readonly violationCount: number;
  readonly violationsTruncated: boolean;
  readonly violationsDroppedCount: number;
  readonly incompleteEvidence: boolean;
  readonly evidenceGaps: readonly string[];
  readonly leadersByTerm: Readonly<Record<string, string>>;
  readonly electionHistory: readonly SdkConsensusElectionEventRecord[];
  readonly committedCount: number;
  readonly appliedCount: number;
  readonly violations: readonly SdkRaftInvariantViolation[];
}

export interface SdkConsensusObservedLeaderEntry {
  readonly nodeId: string;
  readonly term: number;
  readonly reachablePeersCount: number;
  readonly clusterSize: number;
  readonly quorumSize: number;
  readonly staleRelativeToMaxTerm: boolean;
}

export interface SdkConsensusClusterReportView {
  readonly clusterId: string;
  readonly branchId: string;
  readonly memberIds: readonly string[];
  readonly quorumSize: number;
  readonly observedLeaders: readonly SdkConsensusObservedLeaderEntry[];
  readonly invariantReport: SdkClusterInvariantReport;
}

export interface SdkTraceEvent {
  readonly traceId: string;
  readonly traceSeq: number;
  readonly eventId: string;
  readonly seq: number;
  readonly virtualTimeUs: number;
  readonly type: string;
  readonly componentId: string;
  readonly targetId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly messageId?: string | undefined;
  readonly causalParentEventId: string | null;
  readonly stateBefore?: unknown;
  readonly stateAfter?: unknown;
  readonly failureReason?: string | undefined;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}

export interface SdkTraceFilter {
  readonly searchText?: string | undefined;
  readonly types?: readonly string[] | undefined;
  readonly componentId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly failuresOnly?: boolean | undefined;
  readonly minTimeUs?: number | undefined;
  readonly maxTimeUs?: number | undefined;
}

export interface SdkTraceQueryPage {
  readonly totalMatched: number;
  readonly offset: number;
  readonly limit: number;
  readonly events: readonly SdkTraceEvent[];
  readonly traceTruncated: boolean;
  readonly evictedCount: number;
}

export interface SdkCausalChainView {
  readonly targetEvent: SdkTraceEvent | null;
  readonly ancestors: readonly SdkTraceEvent[];
  readonly descendants: readonly SdkTraceEvent[];
}

export type SdkAutoCheckpointPolicy =
  | { readonly mode: "OFF" }
  | { readonly mode: "ON_FAULT_INJECTION"; readonly maxRetainedAuto?: number | undefined }
  | { readonly mode: "INTERVAL_TIME"; readonly everyVirtualMs: number; readonly maxRetainedAuto?: number | undefined }
  | { readonly mode: "INTERVAL_EVENTS"; readonly everyEvents: number; readonly maxRetainedAuto?: number | undefined };

export interface SdkCheckpointSummary {
  readonly checkpointId: string;
  readonly experimentId: string;
  readonly branchId: string;
  readonly parentCheckpointId: string | null;
  readonly kind: "MANUAL" | "AUTO" | "BRANCH_BASE";
  readonly label: string;
  readonly createdAtIso: string;
  readonly pinned: boolean;
  readonly virtualTimeUs: number;
  readonly lastProcessedSeq: number;
  readonly eventsProcessed: number;
  readonly atTimestampBoundary: boolean;
  readonly canonicalStateHash: string;
  readonly snapshotDigest: string;
  readonly traceCutoffSeq: number;
  readonly traceSegmentIds: readonly string[];
  readonly snapshotByteSize: number;
  readonly metricsSummary: SdkMetricsSnapshot | null;
  readonly effectiveConfigSummary: {
    readonly nodeCount: number;
    readonly linkCount: number;
    readonly faultCount: number;
    readonly appliedMutationsCount: number;
  };
}

export type SdkBranchMutation =
  | {
      readonly kind: "UPDATE_NODE_CAPACITY";
      readonly targetId: string;
      readonly maxConcurrency?: number | undefined;
      readonly maxConnections?: number | undefined;
      readonly maxQueueDepth?: number | undefined;
    }
  | {
      readonly kind: "UPDATE_NODE_PROCESSING";
      readonly targetId: string;
      readonly serviceTimeMs?: number | undefined;
      readonly serviceJitterMs?: number | undefined;
      readonly downstreamTargetId?: string | undefined;
      readonly clearDownstreamTarget?: boolean | undefined;
      readonly downstreamTimeoutMs?: number | undefined;
      readonly readLatencyMs?: number | undefined;
      readonly writeLatencyMs?: number | undefined;
      readonly latencyJitterMs?: number | undefined;
    }
  | {
      readonly kind: "UPDATE_LB_CONFIG";
      readonly targetId: string;
      readonly targets?: readonly string[] | undefined;
      readonly healthCheck?: {
        readonly enabled: boolean;
        readonly intervalMs: number;
        readonly timeoutMs: number;
        readonly unhealthyThreshold: number;
        readonly healthyThreshold: number;
      } | undefined;
    }
  | {
      readonly kind: "UPDATE_WORKLOAD_CONFIG";
      readonly targetId: string;
      readonly arrivalPattern?: "constant" | "poisson" | "burst" | "finite_batch" | undefined;
      readonly rateRps?: number | undefined;
      readonly burstConfig?: {
        readonly burstRateRps: number;
        readonly burstDurationMs: number;
        readonly quietDurationMs: number;
      } | undefined;
      readonly maxRequests?: number | undefined;
      readonly requestTimeoutMs?: number | undefined;
      readonly readRatio?: number | undefined;
    }
  | {
      readonly kind: "UPDATE_LINK_PARAMS";
      readonly targetId: string;
      readonly direction: SdkFaultDirection;
      readonly baseLatencyMs?: number | undefined;
      readonly jitterMs?: number | undefined;
      readonly packetLossRate?: number | undefined;
      readonly preserveFifoOrder?: boolean | undefined;
      readonly connectivity?: "CONNECTED" | "DISCONNECTED" | undefined;
    }
  | { readonly kind: "ADD_FUTURE_FAULT"; readonly fault: SdkScheduledFault }
  | { readonly kind: "REMOVE_FUTURE_FAULT"; readonly faultId: string }
  | { readonly kind: "MODIFY_FUTURE_FAULT"; readonly faultId: string; readonly fault: SdkScheduledFault }
  | { readonly kind: "ADD_NODE"; readonly node: SdkExperimentNode }
  | { readonly kind: "ADD_LINK"; readonly link: SdkExperimentLink }
  | { readonly kind: "REMOVE_NODE"; readonly targetId: string }
  | { readonly type?: never; readonly kind: "REMOVE_LINK"; readonly targetId: string }
  | {
      readonly kind: "UPDATE_REPLICATION_POLICY";
      readonly targetId: string;
      readonly replicationMode?: "ASYNC" | "SEMI_SYNC" | "SYNC_ALL" | undefined;
      readonly writeAckPolicy?: "LEADER_ONLY" | "SYNC_QUORUM" | "SYNC_ALL" | undefined;
      readonly requiredSyncReplicas?: number | undefined;
      readonly standbyAckStage?: "LOG_RECEIVED" | "APPLIED" | undefined;
      readonly writeAckTimeoutMs?: number | undefined;
      readonly replicationDelayMs?: number | undefined;
    }
  | {
      readonly kind: "UPDATE_READ_CONSISTENCY";
      readonly targetId: string;
      readonly defaultReadConsistency?: SdkReplicationConsistencyMode | undefined;
      readonly consistencyViolationBehavior?: "SERVE_ANYWAY" | "FAIL_UNMET_503" | "WAIT_FOR_LSN" | "FORWARD_TO_PRIMARY" | undefined;
      readonly operationConsistency?: SdkReplicationConsistencyMode | undefined;
      readonly readRoutingPolicy?: SdkAppReadRoutingPolicy | undefined;
      readonly downstreamWriteTargetId?: string | undefined;
      readonly downstreamReadTargets?: readonly string[] | undefined;
    }
  | {
      readonly kind: "UPDATE_RETRY_POLICY";
      readonly targetId: string;
      readonly retryPolicy?: SdkRetryPolicyConfig | undefined;
      readonly downstreamRetryPolicy?: SdkRetryPolicyConfig | undefined;
      readonly attachIdempotencyKey?: boolean | undefined;
    }
  | {
      readonly kind: "UPDATE_CIRCUIT_BREAKER";
      readonly targetId: string;
      readonly circuitBreaker?: SdkCircuitBreakerConfig | undefined;
      readonly downstreamCircuitBreaker?: SdkCircuitBreakerConfig | undefined;
      readonly forceResetCircuitBreaker?: boolean | undefined;
    }
  | {
      readonly kind: "UPDATE_RATE_LIMITER";
      readonly targetId: string;
      readonly rateLimiter: SdkTokenBucketConfig;
    }
  | {
      readonly kind: "UPDATE_QUEUE_CONFIG";
      readonly targetId: string;
      readonly maxQueueDepth?: number | undefined;
      readonly maxInFlightDeliveries?: number | undefined;
      readonly maxDeliveries?: number | undefined;
      readonly ackTimeoutMs?: number | undefined;
      readonly overflowPolicy?: "REJECT_NEW" | "DROP_OLDEST" | "DEAD_LETTER_NEW" | undefined;
      readonly consumerIds?: readonly string[] | undefined;
    }
  | {
      readonly kind: "UPDATE_IDEMPOTENCY_POLICY";
      readonly targetId: string;
      readonly idempotency: SdkIdempotencyCacheConfig;
    }
  | {
      readonly kind: "UPDATE_CONSENSUS_CONFIG";
      readonly targetId: string;
      readonly applyToCluster?: boolean | undefined;
      readonly readConsistency?: SdkRaftReadConsistencyPolicy | undefined;
      readonly heartbeatIntervalMs?: number | undefined;
      readonly electionTimeoutMinMs?: number | undefined;
      readonly electionTimeoutMaxMs?: number | undefined;
      readonly diskFlushLatencyMs?: number | undefined;
    };

export interface SdkBranchMutationRecord {
  readonly mutationSeq: number;
  readonly atTimeUs: number;
  readonly afterSeq: number;
  readonly mutation: SdkBranchMutation;
  readonly summary: string;
}

export interface SdkExperimentBranch {
  readonly branchId: string;
  readonly experimentId: string;
  readonly name: string;
  readonly parentBranchId: string | null;
  readonly forkCheckpointId: string | null;
  readonly forkVirtualTimeUs: number;
  readonly forkAfterSeq: number;
  readonly forkTraceSeq: number;
  readonly appliedMutations: readonly SdkBranchMutationRecord[];
  readonly ancestorTraceSegmentIds: readonly string[];
  readonly branchTraceSegmentIds: readonly string[];
  readonly headCheckpointId: string | null;
  readonly status: SdkRunStatus;
  readonly lastVirtualTimeUs: number;
  readonly lastEventsProcessed: number;
  readonly outcomeSummary?: {
    readonly status: SdkRunStatus;
    readonly endTimeUs: number;
    readonly eventsProcessed: number;
    readonly canonicalStateHash: string;
    readonly metrics: SdkMetricsSnapshot;
    readonly replicationSummary?: SdkReplicationConsistencySummary | undefined;
    readonly maxReplicaLagEntries?: number | undefined;
    readonly resilienceSummary?: SdkResilienceSummaryView | undefined;
    readonly consensusSummary?: SdkConsensusSummaryView | undefined;
  } | undefined;
}

export interface SdkBranchComparisonEntry {
  readonly branchId: string;
  readonly name: string;
  readonly status: SdkRunStatus;
  readonly endTimeUs: number;
  readonly eventsProcessed: number;
  readonly postForkEvents: number;
  readonly canonicalStateHash: string;
  readonly traceDigest: string;
  readonly traceTruncated: boolean;
  readonly truncatedCount: number;
  readonly metrics: SdkMetricsSnapshot & {
    readonly windowStartUs: number;
    readonly windowEndUs: number;
    readonly windowDurationMs: number;
    readonly postForkCompleted: number;
    readonly postForkThroughputRps: number;
    readonly resolvedFailureRate: number;
    readonly generatedFailureRate: number;
  };
  readonly appliedMutations: readonly SdkBranchMutationRecord[];
}

export interface SdkComponentComparisonDelta {
  readonly componentId: string;
  readonly presentInA: boolean;
  readonly presentInB: boolean;
  readonly availabilityA: SdkComponentMetricSummary["availability"] | null;
  readonly availabilityB: SdkComponentMetricSummary["availability"] | null;
  readonly availabilityPctA: number | null;
  readonly availabilityPctB: number | null;
  readonly availabilityPctDelta: number | null;
  readonly downtimeMsA: number;
  readonly downtimeMsB: number;
  readonly downtimeMsDelta: number;
  readonly utilizationA: number | null;
  readonly utilizationB: number | null;
  readonly utilizationDelta: number | null;
  readonly queueDepthA: number | null;
  readonly queueDepthB: number | null;
  readonly queueDepthDelta: number | null;
}

export interface SdkComparisonTimeSeriesPoint {
  readonly timeMs: number;
  readonly completedRpsA: number | null;
  readonly completedRpsB: number | null;
  readonly failedRpsA: number | null;
  readonly failedRpsB: number | null;
  readonly p95MsA: number | null;
  readonly p95MsB: number | null;
  readonly totalQueueDepthA: number | null;
  readonly totalQueueDepthB: number | null;
  readonly avgUtilizationA: number | null;
  readonly avgUtilizationB: number | null;
  readonly completedA: number | null;
  readonly completedB: number | null;
  readonly failedA: number | null;
  readonly failedB: number | null;
}

export interface SdkDivergenceEventTuple {
  readonly traceSeq: number;
  readonly relativeSeq: number;
  readonly virtualTimeUs: number;
  readonly relativeTimeMs: number;
  readonly type: string;
  readonly componentId: string;
  readonly requestId: string | null;
  readonly failureReason: string | null;
}

export interface SdkTraceDivergenceSummary {
  readonly relativeSeq: number;
  readonly virtualTimeUs: number;
  readonly relativeTimeMs: number;
  readonly reason: string;
  readonly eventA: SdkDivergenceEventTuple | null;
  readonly eventB: SdkDivergenceEventTuple | null;
}

export interface SdkBranchComparisonReport {
  readonly experimentId: string;
  readonly windowMode: SdkComparisonWindowMode;
  readonly lcaCheckpointId: string | null;
  readonly windowBounds: {
    readonly forkTimeUs: number;
    readonly forkTraceSeq: number;
    readonly endTimeAUs: number;
    readonly endTimeBUs: number;
    readonly commonHorizonUs: number;
    readonly durationsMatch: boolean;
  };
  readonly branchA: SdkBranchComparisonEntry;
  readonly branchB: SdkBranchComparisonEntry;
  readonly deltas: {
    readonly generatedRequestsDelta: number;
    readonly completedRequestsDelta: number;
    readonly failedRequestsDelta: number;
    readonly pendingRequestsDelta: number;
    readonly resolvedFailureRateDelta: number;
    readonly generatedFailureRateDelta: number;
    readonly postForkThroughputRpsDelta: number;
    readonly meanLatencyMsDelta: number | null;
    readonly p50LatencyMsDelta: number | null;
    readonly p95LatencyMsDelta: number | null;
    readonly p99LatencyMsDelta: number | null;
    readonly componentDeltas: readonly SdkComponentComparisonDelta[];
    readonly failureReasons: readonly {
      readonly reason: string;
      readonly countA: number;
      readonly countB: number;
      readonly delta: number;
    }[];
  };
  readonly replication?: object | undefined;
  readonly resilience?: object | undefined;
  readonly consensus?: object | undefined;
  readonly timeSeriesOverlay: readonly SdkComparisonTimeSeriesPoint[];
  readonly firstDivergence: SdkTraceDivergenceSummary | null;
  readonly firstOperationalDivergence: SdkTraceDivergenceSummary | null;
  readonly tracesIdenticalPostFork: boolean;
  readonly warnings: readonly {
    readonly code: string;
    readonly severity: "info" | "warning";
    readonly message: string;
  }[];
}

export type SdkWorkspaceBundleV2 = {
  readonly bundleVersion: "2.0.0";
  readonly exportedAtIso: string;
  readonly baseExperiment: SdkExperimentDefinitionV1;
  readonly checkpoints: readonly unknown[];
  readonly branches: readonly SdkExperimentBranch[];
  readonly traceSegments: readonly unknown[];
};

export interface SdkWorkspaceBundleValidationReport {
  readonly valid: boolean;
  readonly issues: readonly SdkValidationIssue[];
  readonly bundle?: SdkWorkspaceBundleV2 | undefined;
}

export interface CooperativeSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
}

export interface CooperativeYieldScheduler {
  yieldSlice(signal?: CooperativeSignal): Promise<void>;
}

export interface SessionProgressEvent {
  readonly branchId: string;
  readonly virtualTimeUs: number;
  readonly eventsProcessed: number;
  readonly pendingEventsCount: number;
}

export interface RunExecutionOptions {
  readonly signal?: CooperativeSignal | undefined;
  readonly maxWallClockMs?: number | undefined;
  readonly maxSliceWallMs?: number | undefined;
  readonly maxSliceEvents?: number | undefined;
  readonly scheduler?: CooperativeYieldScheduler | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly onProgress?: ((progress: SessionProgressEvent) => void | Promise<void>) | undefined;
}

export interface SdkStepOutcome {
  readonly stepsExecuted: number;
  readonly status: SdkRunStatus;
  readonly virtualTimeUs: number;
  readonly eventsProcessed: number;
  readonly pendingEventsCount: number;
}

export interface SdkBranchAncestryReference {
  readonly branchId: string;
  readonly parentBranchId: string | null;
  readonly forkCheckpointId: string | null;
  readonly forkVirtualTimeUs: number;
  readonly forkAfterSeq: number;
  readonly baseCheckpointDigest: string | null;
  readonly appliedMutationsCount: number;
}

export interface SdkReproducibilityMetadata {
  readonly effectiveSeed: string | number;
  readonly configDigest: string;
  readonly appliedLimits: {
    readonly maxNodes: number;
    readonly maxLinks: number;
    readonly maxVirtualTimeUs: number;
    readonly maxPendingEvents: number;
    readonly maxSimulationEvents: number;
    readonly maxSameTimestampEvents: number;
    readonly maxQueueDepthPerComponent: number;
    readonly maxTraceEvents: number;
    readonly maxTrackedRequestLatencies: number;
  };
  readonly terminationCondition: SdkTerminationCondition;
  readonly traceRetention: {
    readonly overflowPolicy: SdkTraceOverflowPolicy;
    readonly maxTraceEvents: number;
  };
  readonly recordedCommandsCount: number;
  readonly recordedCommandsDigest: string;
  readonly branchAncestry: SdkBranchAncestryReference | null;
  readonly note: string;
}

export interface SdkExecutionTelemetry {
  readonly deterministic: false;
  readonly runtime: "node" | "web-worker" | "browser" | "unknown";
  readonly wallDurationMs: number;
  readonly slicesExecuted: number;
}

export interface SdkRunResultV1 {
  readonly resultFormatVersion: typeof RESULT_FORMAT_VERSION;
  readonly sdkVersion: string;
  readonly engineVersion: string;
  readonly snapshotFormatVersion: 2;
  readonly experimentId: string;
  readonly experimentName: string;
  readonly experimentSchemaVersion: SdkExperimentSchemaVersion;
  readonly termination: {
    readonly status: SdkRunStatus;
    readonly deterministic: boolean;
    readonly virtualTimeUs: number;
    readonly eventsProcessed: number;
    readonly pendingEventsCount: number;
    readonly reason?: string | undefined;
    readonly error?: ParadoxSdkDiagnostic | undefined;
  };
  readonly complete: boolean;
  readonly canonicalStateHash: string;
  readonly traceDigest: {
    readonly digest: string;
    readonly traceEventCount: number;
    readonly traceTruncated: boolean;
    readonly traceEvictedCount: number;
    readonly overflowPolicy: SdkTraceOverflowPolicy;
  };
  readonly metrics: SdkMetricsSnapshot;
  readonly replicationSummary: SdkReplicationConsistencySummary | null;
  readonly replicationMaxLagEntries: number | null;
  readonly consensusReports: readonly SdkConsensusClusterReportView[];
  readonly reproducibility: SdkReproducibilityMetadata;
  readonly executionTelemetry: SdkExecutionTelemetry;
}

export interface SdkReproducibilityArtifactV1 {
  readonly reproducibilityFormatVersion: typeof REPRODUCIBILITY_FORMAT_VERSION;
  readonly sdkVersion: string;
  readonly engineVersion: string;
  readonly traceOverflowPolicy: SdkTraceOverflowPolicy;
  readonly configDigest: string;
  readonly recordedCommandsDigest: string;
  readonly experiment: SdkExperimentDefinitionV1;
  readonly branchAncestry: SdkBranchAncestryReference | null;
  readonly status: SdkRunStatus;
  readonly complete: boolean;
  readonly expectedCanonicalStateHash: string | null;
  readonly expectedTraceDigest: string | null;
}

export interface IndependentExperimentComparisonReport {
  readonly comparisonKind: "INDEPENDENT_EXPERIMENTS";
  readonly lcaCheckpointId: null;
  readonly baselineResult: SdkRunResultV1;
  readonly candidateResult: SdkRunResultV1;
  readonly durationUsA: number;
  readonly durationUsB: number;
  readonly durationsMatch: boolean;
  readonly generatedRequestsA: number;
  readonly completedRequestsA: number;
  readonly generatedRequestsB: number;
  readonly completedRequestsB: number;
  readonly durationMismatchWarning: string | null;
  readonly deltas: {
    readonly generatedRequestsDelta: number;
    readonly completedRequestsDelta: number;
    readonly failedRequestsDelta: number;
    readonly pendingRequestsDelta: number;
    readonly availabilityRatioA: number | null;
    readonly availabilityRatioB: number | null;
    readonly availabilityRatioDelta: number | null;
    readonly throughputRpsDelta: number;
    readonly meanLatencyMsDelta: number | null;
    readonly p50LatencyMsDelta: number | null;
    readonly p95LatencyMsDelta: number | null;
    readonly p99LatencyMsDelta: number | null;
  };
}

export interface SdkExperimentBuilderOptions {
  readonly id?: string | undefined;
  readonly name: string;
  readonly schemaVersion?: SdkExperimentSchemaVersion | undefined;
  readonly seed: string | number;
  readonly description?: string | undefined;
  readonly author?: string | undefined;
  readonly tags?: readonly string[] | undefined;
}

export interface SdkReferenceLabDescriptor {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly difficulty: "Baseline" | "Intermediate" | "Failure Analysis";
  readonly schemaVersion: SdkExperimentSchemaVersion;
  readonly summary: string;
  readonly learningObjectives: readonly string[];
  readonly expectedObservations: readonly string[];
}

export type AssertionOutcome = "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_APPLICABLE" | "ERROR";

export type AssertionComparator =
  | { readonly op: "eq"; readonly value: number | string | boolean }
  | { readonly op: "neq"; readonly value: number | string | boolean }
  | { readonly op: "gt"; readonly value: number }
  | { readonly op: "gte"; readonly value: number }
  | { readonly op: "lt"; readonly value: number }
  | { readonly op: "lte"; readonly value: number }
  | { readonly op: "between"; readonly min: number; readonly max: number }
  | { readonly op: "in"; readonly values: readonly (number | string)[] };

export type SdkAssertionMetricName =
  | "generatedRequests"
  | "completedRequests"
  | "failedRequests"
  | "pendingRequests"
  | "droppedRequests"
  | "timedOutRequests"
  | "availabilityRatio"
  | "latencyMeanMs"
  | "latencyP50Ms"
  | "latencyP95Ms"
  | "latencyP99Ms"
  | "latencyMaxMs"
  | "throughputRps"
  | "nodeQueueDepth"
  | "nodeActiveSlots"
  | "nodeUtilization"
  | "nodeDowntimeMs"
  | "nodeAvailabilityPct"
  | "dlqMessages"
  | "retriesAttempted"
  | "retryBudgetExhausted"
  | "retriesSuppressedForSafety"
  | "circuitOpenTransitions"
  | "circuitBreakerRejections"
  | "rateLimitedRequests"
  | "duplicateWritesPrevented"
  | "clockSkewAnomalies"
  | "diskIoErrors"
  | "consensusElectionsStarted"
  | "consensusElectionWins"
  | "consensusCommittedEntries"
  | "consensusAppliedClientOps"
  | "consensusStaleReadsServed"
  | "consensusDiskIoErrors"
  | "consensusInvariantViolationsTotal";

export type AssertionTarget =
  | { readonly kind: "RUN_STATUS" }
  | {
      readonly kind: "METRIC";
      readonly metric: SdkAssertionMetricName;
      readonly nodeId?: string | undefined;
    }
  | {
      readonly kind: "CONSENSUS_INVARIANT";
      readonly clusterId: string;
      readonly check: "ZERO_VIOLATIONS" | "HAS_ELECTED_LEADER" | "MIN_MAX_TERM";
      readonly allowIncompleteEvidence?: boolean | undefined;
    }
  | {
      readonly kind: "REPLICATION_INVARIANT";
      readonly check:
        | "ZERO_VIOLATIONS"
        | "ZERO_ACKED_WRITES_LOST"
        | "ZERO_SESSION_ANOMALIES"
        | "MAX_OBSERVED_LAG_OPS";
    }
  | { readonly kind: "CANONICAL_HASH" }
  | { readonly kind: "TRACE_TRUNCATED" };

export interface DeclarativeAssertion {
  readonly id: string;
  readonly description?: string | undefined;
  readonly target: AssertionTarget;
  readonly when?: AssertionComparator | undefined;
  readonly failOnAborted?: boolean | undefined;
  readonly failOnNotApplicable?: boolean | undefined;
}

export interface AssertionEvaluation {
  readonly id: string;
  readonly description?: string | undefined;
  readonly outcome: AssertionOutcome;
  readonly passed: boolean;
  readonly reasonCode: string;
  readonly message: string;
  readonly observedValue?: unknown;
  readonly expectedSummary?: string | undefined;
}

export interface AssertionReport {
  readonly total: number;
  readonly passedCount: number;
  readonly failCount: number;
  readonly inconclusiveCount: number;
  readonly notApplicableCount: number;
  readonly errorCount: number;
  readonly rollupOutcome: AssertionOutcome;
  readonly allPassed: boolean;
  readonly failOnNotApplicable: boolean;
  readonly onlyRunStatusAssertions: boolean;
  readonly evaluations: readonly AssertionEvaluation[];
}

export interface EvaluateAssertionsOptions {
  readonly failOnNotApplicable?: boolean | undefined;
}

export type CompareAssertionMetricName =
  | "completedRequestsDelta"
  | "failedRequestsDelta"
  | "availabilityRatioDelta"
  | "throughputRpsDelta"
  | "p95LatencyMsDelta"
  | "meanLatencyMsDelta"
  | "replicationWritesCommittedDelta"
  | "resilienceRetryAttemptsDelta"
  | "consensusViolationsDelta"
  | "firstDivergencePresent"
  | "durationsMatch"
  | "tracesIdenticalPostFork";

export interface DeclarativeCompareAssertion {
  readonly id: string;
  readonly description?: string | undefined;
  readonly target: {
    readonly kind: "COMPARE_DELTA";
    readonly metric: CompareAssertionMetricName;
  };
  readonly when: AssertionComparator;
  readonly failOnIncomplete?: boolean | undefined;
  readonly failOnNotApplicable?: boolean | undefined;
}

export interface CompareAssertionReport extends AssertionReport {
  readonly comparisonKind: "COUNTERFACTUAL_BRANCH" | "INDEPENDENT_EXPERIMENTS";
}

export type BatchSeedSpec =
  | {
      readonly mode: "LIST";
      readonly seeds: readonly (number | string)[];
    }
  | {
      readonly mode: "RANGE";
      readonly startSeed: number;
      readonly count: number;
      readonly step?: number | undefined;
    };

export type BatchParameterTarget =
  | {
      readonly kind: "NODE_WORKLOAD_RPS";
      readonly nodeId: string;
      readonly values: readonly number[];
    }
  | {
      readonly kind: "NODE_CAPACITY";
      readonly nodeId: string;
      readonly field: "maxConcurrency" | "maxQueueDepth" | "maxConnections";
      readonly values: readonly number[];
    }
  | {
      readonly kind: "LINK_LATENCY_MS";
      readonly linkId: string;
      readonly direction: SdkFaultDirection;
      readonly values: readonly number[];
    }
  | {
      readonly kind: "LINK_PACKET_LOSS";
      readonly linkId: string;
      readonly direction: SdkFaultDirection;
      readonly values: readonly number[];
    }
  | {
      readonly kind: "REPLICATION_MODE";
      readonly nodeId: string;
      readonly values: readonly ("ASYNC" | "SEMI_SYNC" | "SYNC_ALL")[];
      readonly writeAckPolicy?: "LEADER_ONLY" | "SYNC_QUORUM" | "SYNC_ALL" | undefined;
    }
  | {
      readonly kind: "CONSENSUS_ELECTION_TIMEOUT_MS";
      readonly clusterId: string;
      readonly minValues: readonly number[];
      readonly maxValues: readonly number[];
      readonly heartbeatIntervalMs?: number | undefined;
    }
  | {
      readonly kind: "MUTATION_PRESET";
      readonly label?: string | undefined;
      readonly presets: readonly {
        readonly label: string;
        readonly mutations: readonly SdkBranchMutation[];
      }[];
    };

export interface AggregateBatchAssertion {
  readonly id: string;
  readonly description?: string | undefined;
  readonly scope: "ALL_RUNS" | "PASS_RATE" | "MEAN" | "MIN" | "MAX";
  readonly target: AssertionTarget;
  readonly comparator: AssertionComparator;
  readonly perRunComparator?: AssertionComparator | undefined;
  readonly minCompletedRunsFraction?: number | undefined;
  readonly allowAbortedRuns?: boolean | undefined;
  readonly failOnNotApplicable?: boolean | undefined;
}

export interface AggregateAssertionEvaluation {
  readonly id: string;
  readonly description?: string | undefined;
  readonly scope: AggregateBatchAssertion["scope"];
  readonly outcome: AssertionOutcome;
  readonly passed: boolean;
  readonly reasonCode: string;
  readonly message: string;
  readonly observedValue?: unknown;
  readonly completedRunsEvaluated: number;
  readonly totalScheduledRuns: number;
}

export interface AggregateBatchAssertionReport {
  readonly total: number;
  readonly passedCount: number;
  readonly failCount: number;
  readonly inconclusiveCount: number;
  readonly notApplicableCount: number;
  readonly errorCount: number;
  readonly rollupOutcome: AssertionOutcome;
  readonly allPassed: boolean;
  readonly evaluations: readonly AggregateAssertionEvaluation[];
}

export interface BatchExperimentSpecV1 {
  readonly batchSchemaVersion: typeof BATCH_SCHEMA_VERSION;
  readonly name: string;
  readonly description?: string | undefined;
  readonly source:
    | { readonly kind: "LAB"; readonly labId: string }
    | { readonly kind: "EXPERIMENT"; readonly experiment: SdkExperimentDefinitionV1 }
    | { readonly kind: "EXPERIMENT_FILE"; readonly path: string };
  readonly seedSpec: BatchSeedSpec;
  readonly sweepAxes?: readonly BatchParameterTarget[] | undefined;
  readonly runLimits?: {
    readonly maxVirtualTimeMs?: number | undefined;
    readonly maxSimulationEvents?: number | undefined;
    readonly maxRunsPerBatch?: number | undefined;
    readonly maxTotalEventsPerBatch?: number | undefined;
    readonly traceOverflowPolicy?: SdkTraceOverflowPolicy | undefined;
  } | undefined;
  readonly failFast?: boolean | undefined;
  readonly failOnNotApplicable?: boolean | undefined;
  readonly assertions?: readonly DeclarativeAssertion[] | undefined;
  readonly aggregateAssertions?: readonly AggregateBatchAssertion[] | undefined;
}

export type BatchTrialOutcome =
  | "COMPLETED"
  | "RESOURCE_LIMIT"
  | "CANCELLED"
  | "FAILED_INTERNAL"
  | "SKIPPED_BATCH_BUDGET"
  | "SKIPPED_REPORT_SIZE_LIMIT"
  | "SKIPPED_FAIL_FAST"
  | "SKIPPED_CANCELLED";

export interface BatchParameterAssignment {
  readonly axisIndex: number;
  readonly axisKind: BatchParameterTarget["kind"];
  readonly label: string;
  readonly value: string | number | Readonly<Record<string, unknown>>;
}

export interface BatchRunEntry {
  readonly runIndex: number;
  readonly runKey: string;
  readonly trialOutcome: BatchTrialOutcome;
  readonly effectiveSeed: string | number;
  readonly parameterAssignments: readonly BatchParameterAssignment[];
  readonly configDigest: string | null;
  readonly recordedCommandsDigest: string | null;
  readonly canonicalStateHash: string | null;
  readonly traceDigest: SdkRunResultV1["traceDigest"] | null;
  readonly termination: SdkRunResultV1["termination"] | null;
  readonly metrics: SdkMetricsSnapshot | null;
  readonly replicationSummary: SdkReplicationConsistencySummary | null;
  readonly replicationMaxLagEntries: number | null;
  readonly consensusViolationsRetained: readonly SdkRaftInvariantViolation[];
  readonly consensusViolationsTotal: number;
  readonly violationsSummaryTruncated: boolean;
  readonly consensusClusterSummaries: readonly {
    readonly clusterId: string;
    readonly observationCount: number;
    readonly violationCount: number;
    readonly incompleteEvidence: boolean;
    readonly maxTermObserved: number;
    readonly observedLeaderCount: number;
  }[];
  readonly assertions: AssertionReport | null;
  readonly executionTelemetry: SdkExecutionTelemetry | null;
}

export type BatchExecutionStatus =
  | "COMPLETED"
  | "PARTIAL_BUDGET_EXCEEDED"
  | "PARTIAL_REPORT_LIMIT"
  | "CANCELLED"
  | "ABORTED_SAFETY_TIMEOUT"
  | "FAIL_FAST_STOPPED"
  | "FAILED_INTERNAL";

export interface BatchReportV1 {
  readonly reportFormatVersion: typeof BATCH_REPORT_VERSION;
  readonly sdkVersion: string;
  readonly engineVersion: string;
  readonly batchName: string;
  readonly batchSchemaVersion: typeof BATCH_SCHEMA_VERSION;
  readonly status: BatchExecutionStatus;
  readonly deterministic: boolean;
  readonly concurrency: 1;
  readonly specDigest: string;
  readonly batchDigest: string;
  readonly scheduledRunCount: number;
  readonly executedRunCount: number;
  readonly completedRunCount: number;
  readonly skippedRunCount: number;
  readonly totalEventsExecuted: number;
  readonly batchBudgetExhausted: boolean;
  readonly reportByteLimitReached: boolean;
  readonly retainedSerializedBytes: number;
  readonly limitsApplied: {
    readonly maxRunsPerBatch: number;
    readonly maxTotalEventsPerBatch: number;
    readonly maxAxesPerBatch: number;
    readonly maxAssertionsPerRun: number;
    readonly maxViolationsRetainedPerBatchRun: number;
    readonly maxRetainedTraceEventsInBatchReport: number;
    readonly progressiveReportAccumulationBytes: number;
    readonly maxBatchReportSerializedBytes: number;
    readonly traceOverflowPolicy: SdkTraceOverflowPolicy;
  };
  readonly baseExperiment: SdkExperimentDefinitionV1;
  readonly runs: readonly BatchRunEntry[];
  readonly perRunAssertionsPassedCount: number;
  readonly perRunAssertionsFailedCount: number;
  readonly aggregateAssertions: AggregateBatchAssertionReport | null;
  readonly overallAssertionsPassed: boolean;
  readonly executionTelemetry: {
    readonly deterministic: false;
    readonly runtime: SdkExecutionTelemetry["runtime"];
    readonly batchWallDurationMs: number;
  };
}

export interface BatchProgressEvent {
  readonly completedRuns: number;
  readonly totalScheduledRuns: number;
  readonly lastRunIndex: number;
  readonly totalEventsExecuted: number;
}

export interface RunBatchOptions {
  readonly maxRunsOverride?: number | undefined;
  readonly extraAssertions?: readonly DeclarativeAssertion[] | undefined;
  readonly failFast?: boolean | undefined;
  readonly failOnNotApplicable?: boolean | undefined;
  readonly resolveLab?: ((labId: string) => SdkExperimentDefinitionV1 | undefined) | undefined;
  readonly signal?: CooperativeSignal | undefined;
  readonly maxWallClockMs?: number | undefined;
  readonly maxSliceWallMs?: number | undefined;
  readonly maxSliceEvents?: number | undefined;
  readonly scheduler?: CooperativeYieldScheduler | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly onProgress?: ((event: BatchProgressEvent) => void | Promise<void>) | undefined;
}
