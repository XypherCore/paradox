export {
  MetricsCollector,
  type CollectorSerializedState,
  type MetricsCollectorOptions
} from "./metrics-collector.js";
export {
  METRIC_DEFINITIONS,
  type ComponentMetricSummary,
  type ConsensusSummaryView,
  type FailureReason,
  type LatencySummary,
  type MetricDefinition,
  type MetricsSnapshot,
  type ResilienceSummaryView,
  type TimeSeriesPoint
} from "./types.js";

export const METRICS_PACKAGE_INFO = {
  packageName: "@paradox/metrics",
  version: "0.5.0"
} as const;
