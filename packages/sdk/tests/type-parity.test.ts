import { describe, expect, it } from "vitest";
import type {
  AutoCheckpointPolicy,
  BranchComparisonEntry,
  BranchComparisonReport,
  BranchMutation,
  ExperimentBranch,
  ExperimentWorkspaceBundleV2
} from "@paradox/branching";
import type { ReplicationConsistencyMode } from "@paradox/components";
import type { LiveFaultInput } from "@paradox/faults";
import type { MetricsSnapshot } from "@paradox/metrics";
import type { ReplicationConsistencySummary } from "@paradox/protocols";
import type {
  CircuitBreakerConfig,
  IdempotencyCacheConfig,
  RetryPolicyConfig,
  TokenBucketConfig
} from "@paradox/resilience";
import type { ExperimentDefinitionV1, ParsedSemver } from "@paradox/schema";
import type { TraceEvent, TraceFilter } from "@paradox/trace";
import {
  RESULT_FORMAT_VERSION,
  REPRODUCIBILITY_FORMAT_VERSION,
  SDK_PACKAGE_INFO,
  SDK_VERSION,
  type SdkAutoCheckpointPolicy,
  type SdkBranchComparisonEntry,
  type SdkBranchComparisonReport,
  type SdkBranchMutation,
  type SdkCircuitBreakerConfig,
  type SdkExperimentBranch,
  type SdkExperimentDefinitionV1,
  type SdkIdempotencyCacheConfig,
  type SdkLiveFaultInput,
  type SdkMetricsSnapshot,
  type SdkParsedSemver,
  type SdkReplicationConsistencyMode,
  type SdkReplicationConsistencySummary,
  type SdkRetryPolicyConfig,
  type SdkTokenBucketConfig,
  type SdkTraceEvent,
  type SdkTraceFilter,
  type SdkWorkspaceBundleV2
} from "../src/index.js";

type AssertExtends<A, B extends A> = [A, B];

// Compile-time structural parity verification between self-contained @paradox/sdk DTOs and internal packages.
type SdkTypeParityChecks = [
  AssertExtends<SdkParsedSemver, ParsedSemver>,
  AssertExtends<ParsedSemver, SdkParsedSemver>,
  AssertExtends<SdkReplicationConsistencyMode, ReplicationConsistencyMode>,
  AssertExtends<ReplicationConsistencyMode, SdkReplicationConsistencyMode>,
  AssertExtends<SdkRetryPolicyConfig, RetryPolicyConfig>,
  AssertExtends<RetryPolicyConfig, SdkRetryPolicyConfig>,
  AssertExtends<SdkCircuitBreakerConfig, CircuitBreakerConfig>,
  AssertExtends<CircuitBreakerConfig, SdkCircuitBreakerConfig>,
  AssertExtends<SdkTokenBucketConfig, TokenBucketConfig>,
  AssertExtends<TokenBucketConfig, SdkTokenBucketConfig>,
  AssertExtends<SdkIdempotencyCacheConfig, IdempotencyCacheConfig>,
  AssertExtends<IdempotencyCacheConfig, SdkIdempotencyCacheConfig>,
  AssertExtends<SdkExperimentDefinitionV1, ExperimentDefinitionV1>,
  AssertExtends<SdkMetricsSnapshot, MetricsSnapshot>,
  AssertExtends<
    Omit<MetricsSnapshot, "atTimeUs" | "windowUs" | "timeSeries" | "completedLatency">,
    Omit<SdkMetricsSnapshot, "atTimeUs" | "windowUs" | "timeSeries" | "completedLatency">
  >,
  AssertExtends<MetricsSnapshot["completedLatency"], SdkMetricsSnapshot["completedLatency"]>,
  AssertExtends<SdkReplicationConsistencySummary, ReplicationConsistencySummary>,
  AssertExtends<ReplicationConsistencySummary, SdkReplicationConsistencySummary>,
  AssertExtends<SdkTraceEvent, TraceEvent>,
  AssertExtends<SdkTraceFilter, TraceFilter>,
  AssertExtends<SdkAutoCheckpointPolicy, AutoCheckpointPolicy>,
  AssertExtends<SdkBranchMutation, BranchMutation>,
  AssertExtends<SdkExperimentBranch, ExperimentBranch>,
  AssertExtends<SdkLiveFaultInput, LiveFaultInput>,
  AssertExtends<LiveFaultInput, SdkLiveFaultInput>,
  AssertExtends<SdkBranchComparisonEntry, BranchComparisonEntry>,
  AssertExtends<SdkBranchComparisonReport, BranchComparisonReport>,
  AssertExtends<SdkWorkspaceBundleV2, ExperimentWorkspaceBundleV2>
];

const _parityWitness: SdkTypeParityChecks | null = null;

describe("@paradox/sdk public package metadata & type parity", () => {
  it("exports bounded v0.6.0 SDK metadata and format versions", () => {
    expect(_parityWitness).toBeNull();
    expect(SDK_PACKAGE_INFO).toEqual({
      packageName: "@paradox/sdk",
      version: "0.8.0"
    });
    expect(SDK_VERSION).toBe("0.8.0");
    expect(RESULT_FORMAT_VERSION).toBe("1.0.0");
    expect(REPRODUCIBILITY_FORMAT_VERSION).toBe("1.0.0");
  });
});
