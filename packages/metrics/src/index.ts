import { TRACE_PACKAGE_INFO } from "@paradox/trace";

export const METRICS_PACKAGE_INFO = {
  packageName: "@paradox/metrics",
  traceVersion: TRACE_PACKAGE_INFO.coreVersion
} as const;
