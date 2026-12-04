export { MetricsCollector, type MetricsCollectorOptions } from "./metrics-collector.js";
export {
  METRIC_DEFINITIONS,
  type ComponentMetricSummary,
  type FailureReason,
  type LatencySummary,
  type MetricDefinition,
  type MetricsSnapshot,
  type TimeSeriesPoint
} from "./types.js";

export const METRICS_PACKAGE_INFO = {
  packageName: "@paradox/metrics",
  version: "0.3.0"
} as const;
