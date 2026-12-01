import type { SimTimeUs } from "@paradox/core";

export type FailureReason =
  | "FAILED_TIMEOUT"
  | "QUEUE_FULL_503"
  | "NO_HEALTHY_BACKENDS_503"
  | "DB_SATURATED_503"
  | "NODE_CRASHED_DROP"
  | "LINK_DOWN_DROP"
  | "PACKET_LOSS_DROP"
  | (string & {});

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
