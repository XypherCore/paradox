import type { SimTimeUs } from "@paradox/core";

export type FailureReason =
  | "FAILED_TIMEOUT"
  | "ATTEMPT_TIMEOUT"
  | "QUEUE_FULL_503"
  | "NO_HEALTHY_BACKENDS_503"
  | "DB_SATURATED_503"
  | "DOWNSTREAM_TIMEOUT_504"
  | "NODE_CRASHED_DROP"
  | "LINK_DOWN_DROP"
  | "PACKET_LOSS_DROP"
  | "RATE_LIMITED_429"
  | "CIRCUIT_OPEN_REJECTED"
  | "CIRCUIT_HALF_OPEN_FULL"
  | "RETRY_BUDGET_EXHAUSTED"
  | "DISK_IO_ERROR"
  | "IDEMPOTENCY_CONFLICT_409"
  | "IDEMPOTENCY_IN_FLIGHT_409"
  | "IDEMPOTENCY_CAPACITY_EXCEEDED"
  | "CLOCK_SKEW_DEADLINE_REJECTED"
  | "DLQ_FULL_DROP"
  | "REJECTED_NOT_LEADER"
  | "UNSUPPORTED_CONSENSUS_READ_POLICY"
  | "INVALID_COMMAND_PAYLOAD"
  | "DISK_ABORTED"
  | "CONSENSUS_RECOVERY_BLOCKED"
  | (string & {});

export interface ConsensusSummaryView {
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

export interface ResilienceSummaryView {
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

export interface MetricDefinition {
  readonly id: string;
  readonly name: string;
  readonly unit: string;
  readonly windowDescription: string;
  readonly denominator: string;
  readonly incompleteRequestPolicy: string;
}

export interface LatencySummary {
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

export interface ComponentMetricSummary {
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

export interface TimeSeriesPoint {
  readonly timestampUs: SimTimeUs;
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

export interface MetricsSnapshot {
  readonly atTimeUs: SimTimeUs;
  readonly windowUs: SimTimeUs;
  readonly generatedRequests: number;
  readonly completedRequests: number;
  readonly failedRequests: number;
  readonly pendingRequests: number;
  readonly failedByReason: Readonly<Record<string, number>>;
  readonly cumulativeThroughputRps: number;
  readonly windowCompletedRps: number;
  readonly windowFailedRps: number;
  readonly completedLatency: LatencySummary;
  readonly components: Readonly<Record<string, ComponentMetricSummary>>;
  readonly timeSeries: readonly TimeSeriesPoint[];
  readonly timeSeriesTruncated?: boolean | undefined;
  readonly timeSeriesDecimatedCount?: number | undefined;
  readonly resilience?: ResilienceSummaryView | undefined;
  readonly consensus?: ConsensusSummaryView | undefined;
}

export const METRIC_DEFINITIONS: readonly MetricDefinition[] = [
  {
    id: "generatedRequests",
    name: "Generated Requests",
    unit: "requests",
    windowDescription: "Cumulative [0, t]",
    denominator: "None (exact count)",
    incompleteRequestPolicy: "Includes in-flight pending requests emitted by workload generators."
  },
  {
    id: "completedRequests",
    name: "Completed Requests",
    unit: "requests",
    windowDescription: "Cumulative [0, t]",
    denominator: "None (exact count)",
    incompleteRequestPolicy: "Excludes pending and failed requests."
  },
  {
    id: "failedRequests",
    name: "Failed Requests",
    unit: "requests",
    windowDescription: "Cumulative [0, t]",
    denominator: "None (exact count)",
    incompleteRequestPolicy: "Includes terminal timeouts, 503 rejections, and aborts; excludes pending."
  },
  {
    id: "pendingRequests",
    name: "Pending Requests",
    unit: "requests",
    windowDescription: "Instantaneous at virtual time t",
    denominator: "None (generated - completed - failed)",
    incompleteRequestPolicy: "Represents requests awaiting completion or timeout; excluded from latency percentiles."
  },
  {
    id: "windowCompletedRps",
    name: "Rolling Throughput",
    unit: "req/s",
    windowDescription: "Sliding window (max(0, t - windowUs), t] (default 1000 ms)",
    denominator: "min(t, windowUs) in seconds (0 when t == 0)",
    incompleteRequestPolicy: "Counts terminal completed requests only."
  },
  {
    id: "completedLatency",
    name: "Request Latency",
    unit: "ms",
    windowDescription: "Cumulative terminal completed requests in [0, t]",
    denominator: "Completed requests count (nearest-rank percentiles)",
    incompleteRequestPolicy: "Pending and failed/timed-out requests strictly excluded from completion percentiles."
  },
  {
    id: "utilization",
    name: "Component Utilization",
    unit: "ratio (0..1)",
    windowDescription: "Time-weighted integration over [0, t]",
    denominator: "maxConcurrency * t (0 when t == 0)",
    incompleteRequestPolicy: "Active in-flight processing slots count toward utilization while held."
  },
  {
    id: "availabilityPct",
    name: "Component Availability",
    unit: "ratio (0..1)",
    windowDescription: "Time-weighted HEALTHY duration over [startedAtUs, activeEndUs]",
    denominator: "Component active lifetime in virtual microseconds (1.0 when span == 0)",
    incompleteRequestPolicy: "CRASHED intervals count toward downtimeUs until RECOVER or branch removal."
  }
] as const;
