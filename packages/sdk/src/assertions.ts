import { assertSafeJsonStructure, deepCloneJson } from "@paradox/core";
import { ParadoxSdkError, normalizeToSdkError } from "./errors.js";
import {
  BATCH_LIMIT_CEILINGS,
  type AssertionComparator,
  type AssertionEvaluation,
  type AssertionOutcome,
  type AssertionReport,
  type AssertionTarget,
  type CompareAssertionMetricName,
  type CompareAssertionReport,
  type DeclarativeAssertion,
  type DeclarativeCompareAssertion,
  type EvaluateAssertionsOptions,
  type IndependentExperimentComparisonReport,
  type SdkAssertionMetricName,
  type SdkBranchComparisonReport,
  type SdkConsensusClusterReportView,
  type SdkMetricsSnapshot,
  type SdkReplicationConsistencySummary,
  type SdkRunResultV1,
  type SdkRunStatus
} from "./types.js";

function isIndependentComparisonReport(
  report: IndependentExperimentComparisonReport | SdkBranchComparisonReport
): report is IndependentExperimentComparisonReport {
  return "comparisonKind" in report && report.comparisonKind === "INDEPENDENT_EXPERIMENTS";
}

const OUTCOME_SEVERITY: Record<AssertionOutcome, number> = {
  PASS: 0,
  NOT_APPLICABLE: 1,
  INCONCLUSIVE: 2,
  FAIL: 3,
  ERROR: 4
};

export const ALLOWED_ASSERTION_METRICS: readonly SdkAssertionMetricName[] = [
  "generatedRequests",
  "completedRequests",
  "failedRequests",
  "pendingRequests",
  "droppedRequests",
  "timedOutRequests",
  "availabilityRatio",
  "latencyMeanMs",
  "latencyP50Ms",
  "latencyP95Ms",
  "latencyP99Ms",
  "latencyMaxMs",
  "throughputRps",
  "nodeQueueDepth",
  "nodeActiveSlots",
  "nodeUtilization",
  "nodeDowntimeMs",
  "nodeAvailabilityPct",
  "dlqMessages",
  "retriesAttempted",
  "retryBudgetExhausted",
  "retriesSuppressedForSafety",
  "circuitOpenTransitions",
  "circuitBreakerRejections",
  "rateLimitedRequests",
  "duplicateWritesPrevented",
  "clockSkewAnomalies",
  "diskIoErrors",
  "consensusElectionsStarted",
  "consensusElectionWins",
  "consensusCommittedEntries",
  "consensusAppliedClientOps",
  "consensusStaleReadsServed",
  "consensusDiskIoErrors",
  "consensusInvariantViolationsTotal"
] as const;

const METRIC_SET = new Set<string>(ALLOWED_ASSERTION_METRICS);

const NODE_METRICS = new Set<string>([
  "nodeQueueDepth",
  "nodeActiveSlots",
  "nodeUtilization",
  "nodeDowntimeMs",
  "nodeAvailabilityPct"
]);

const RESILIENCE_METRICS = new Set<string>([
  "dlqMessages",
  "retriesAttempted",
  "retryBudgetExhausted",
  "retriesSuppressedForSafety",
  "circuitOpenTransitions",
  "circuitBreakerRejections",
  "rateLimitedRequests",
  "duplicateWritesPrevented",
  "clockSkewAnomalies",
  "diskIoErrors"
]);

const CONSENSUS_METRICS = new Set<string>([
  "consensusElectionsStarted",
  "consensusElectionWins",
  "consensusCommittedEntries",
  "consensusAppliedClientOps",
  "consensusStaleReadsServed",
  "consensusDiskIoErrors",
  "consensusInvariantViolationsTotal"
]);

export const ALLOWED_COMPARE_METRICS: readonly CompareAssertionMetricName[] = [
  "completedRequestsDelta",
  "failedRequestsDelta",
  "availabilityRatioDelta",
  "throughputRpsDelta",
  "p95LatencyMsDelta",
  "meanLatencyMsDelta",
  "replicationWritesCommittedDelta",
  "resilienceRetryAttemptsDelta",
  "consensusViolationsDelta",
  "firstDivergencePresent",
  "durationsMatch",
  "tracesIdenticalPostFork"
] as const;

const COMPARE_METRIC_SET = new Set<string>(ALLOWED_COMPARE_METRICS);

export interface EvaluatableSimulationOutcome {
  readonly complete: boolean;
  readonly canonicalStateHash: string;
  readonly termination: {
    readonly status: SdkRunStatus;
    readonly deterministic: boolean;
    readonly virtualTimeUs: number;
    readonly eventsProcessed: number;
  };
  readonly traceDigest: {
    readonly digest: string;
    readonly traceEventCount: number;
    readonly traceTruncated: boolean;
    readonly traceEvictedCount: number;
  };
  readonly metrics: SdkMetricsSnapshot;
  readonly replicationSummary: SdkReplicationConsistencySummary | null;
  readonly replicationMaxLagEntries: number | null;
  readonly consensusReports: readonly SdkConsensusClusterReportView[];
}

export function rollupAssertionOutcome(outcomes: readonly AssertionOutcome[]): AssertionOutcome {
  let worst: AssertionOutcome = "PASS";
  for (const outcome of outcomes) {
    if (OUTCOME_SEVERITY[outcome] > OUTCOME_SEVERITY[worst]) {
      worst = outcome;
    }
  }
  return worst;
}

export function formatComparatorSummary(comp: AssertionComparator): string {
  switch (comp.op) {
    case "eq":
      return `=== ${JSON.stringify(comp.value)}`;
    case "neq":
      return `!== ${JSON.stringify(comp.value)}`;
    case "gt":
      return `> ${String(comp.value)}`;
    case "gte":
      return `>= ${String(comp.value)}`;
    case "lt":
      return `< ${String(comp.value)}`;
    case "lte":
      return `<= ${String(comp.value)}`;
    case "between":
      return `in [${String(comp.min)}, ${String(comp.max)}]`;
    case "in":
      return `in [${comp.values.map((v) => JSON.stringify(v)).join(", ")}]`;
  }
}

export function isValidComparatorShape(comp: unknown): comp is AssertionComparator {
  if (!comp || typeof comp !== "object" || Array.isArray(comp)) {
    return false;
  }
  const rec = comp as Record<string, unknown>;
  switch (rec.op) {
    case "eq":
    case "neq":
      return (
        typeof rec.value === "string" ||
        typeof rec.value === "boolean" ||
        (typeof rec.value === "number" && Number.isFinite(rec.value))
      );
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return typeof rec.value === "number" && Number.isFinite(rec.value);
    case "between":
      return (
        typeof rec.min === "number" &&
        Number.isFinite(rec.min) &&
        typeof rec.max === "number" &&
        Number.isFinite(rec.max) &&
        rec.min <= rec.max
      );
    case "in":
      return (
        Array.isArray(rec.values) &&
        rec.values.length > 0 &&
        rec.values.every((v) => typeof v === "string" || (typeof v === "number" && Number.isFinite(v)))
      );
    default:
      return false;
  }
}

export function evaluateComparator(
  observed: unknown,
  comparator: unknown
):
  | { readonly ok: true; readonly matched: boolean; readonly summary: string }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  if (!isValidComparatorShape(comparator)) {
    return {
      ok: false,
      code: "INVALID_COMPARATOR",
      message: "Invalid or unsupported comparator definition"
    };
  }
  const summary = formatComparatorSummary(comparator);

  switch (comparator.op) {
    case "eq":
    case "neq": {
      if (typeof observed !== typeof comparator.value) {
        return {
          ok: false,
          code: "INVALID_COMPARATOR_OPERAND",
          message: `Type mismatch: expected ${typeof comparator.value} for "${comparator.op}", observed ${typeof observed}`
        };
      }
      if (typeof observed === "number" && !Number.isFinite(observed)) {
        return {
          ok: false,
          code: "INVALID_COMPARATOR_OPERAND",
          message: "Observed numeric value is not finite"
        };
      }
      const eq = observed === comparator.value;
      return { ok: true, matched: comparator.op === "eq" ? eq : !eq, summary };
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (typeof observed !== "number" || !Number.isFinite(observed)) {
        return {
          ok: false,
          code: "INVALID_COMPARATOR_OPERAND",
          message: `Operator "${comparator.op}" requires a finite numeric value (observed ${String(observed)})`
        };
      }
      const matched =
        comparator.op === "gt"
          ? observed > comparator.value
          : comparator.op === "gte"
            ? observed >= comparator.value
            : comparator.op === "lt"
              ? observed < comparator.value
              : observed <= comparator.value;
      return { ok: true, matched, summary };
    }
    case "between": {
      if (typeof observed !== "number" || !Number.isFinite(observed)) {
        return {
          ok: false,
          code: "INVALID_COMPARATOR_OPERAND",
          message: `Operator "between" requires a finite numeric value (observed ${String(observed)})`
        };
      }
      return { ok: true, matched: observed >= comparator.min && observed <= comparator.max, summary };
    }
    case "in": {
      if (typeof observed !== "string" && (typeof observed !== "number" || !Number.isFinite(observed))) {
        return {
          ok: false,
          code: "INVALID_COMPARATOR_OPERAND",
          message: `Operator "in" requires a string or finite number (observed ${String(observed)})`
        };
      }
      const matched = comparator.values.some((v) => v === observed);
      return { ok: true, matched, summary };
    }
  }
}

export function validateSingleAssertionTarget(target: unknown): target is AssertionTarget {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    return false;
  }
  const t = target as Record<string, unknown>;
  switch (t.kind) {
    case "RUN_STATUS":
    case "CANONICAL_HASH":
    case "TRACE_TRUNCATED":
      return Object.keys(t).length === 1;
    case "METRIC":
      if (typeof t.metric !== "string" || !METRIC_SET.has(t.metric)) {
        return false;
      }
      if (NODE_METRICS.has(t.metric)) {
        return typeof t.nodeId === "string" && t.nodeId.trim().length > 0;
      }
      return t.nodeId === undefined || (typeof t.nodeId === "string" && t.nodeId.trim().length > 0);
    case "CONSENSUS_INVARIANT":
      return (
        typeof t.clusterId === "string" &&
        t.clusterId.trim().length > 0 &&
        (t.check === "ZERO_VIOLATIONS" || t.check === "HAS_ELECTED_LEADER" || t.check === "MIN_MAX_TERM") &&
        (t.allowIncompleteEvidence === undefined || typeof t.allowIncompleteEvidence === "boolean")
      );
    case "REPLICATION_INVARIANT":
      return (
        t.check === "ZERO_VIOLATIONS" ||
        t.check === "ZERO_ACKED_WRITES_LOST" ||
        t.check === "ZERO_SESSION_ANOMALIES" ||
        t.check === "MAX_OBSERVED_LAG_OPS"
      );
    default:
      return false;
  }
}

function validateAssertionRule(raw: unknown, idx: number, allowMissingComparatorOnChecks: boolean): DeclarativeAssertion {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", `Assertion[${String(idx)}] must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id.trim().length === 0) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", `Assertion[${String(idx)}] requires a non-empty string id`);
  }
  if (!validateSingleAssertionTarget(obj.target)) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Assertion "${obj.id}" has invalid or unsupported target`,
      { path: `assertions[${String(idx)}].target` }
    );
  }
  const target = obj.target;
  const requiresWhen =
    target.kind === "RUN_STATUS" ||
    target.kind === "METRIC" ||
    target.kind === "CANONICAL_HASH" ||
    (target.kind === "CONSENSUS_INVARIANT" && target.check === "MIN_MAX_TERM") ||
    (target.kind === "REPLICATION_INVARIANT" && target.check === "MAX_OBSERVED_LAG_OPS");

  if ((requiresWhen || !allowMissingComparatorOnChecks) && obj.when === undefined) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Assertion "${obj.id}" requires a "when" comparator for target kind "${target.kind}"`
    );
  }
  if (obj.when !== undefined && !isValidComparatorShape(obj.when)) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Assertion "${obj.id}" has an invalid "when" comparator`
    );
  }
  if (obj.failOnAborted !== undefined && typeof obj.failOnAborted !== "boolean") {
    throw new ParadoxSdkError("INVALID_ARGUMENT", `Assertion "${obj.id}" failOnAborted must be boolean`);
  }
  if (obj.failOnNotApplicable !== undefined && typeof obj.failOnNotApplicable !== "boolean") {
    throw new ParadoxSdkError("INVALID_ARGUMENT", `Assertion "${obj.id}" failOnNotApplicable must be boolean`);
  }
  return deepCloneJson(obj) as unknown as DeclarativeAssertion;
}

export function validateAssertions(assertions: unknown): readonly DeclarativeAssertion[] {
  try {
    assertSafeJsonStructure(assertions);
  } catch (err) {
    throw normalizeToSdkError(err, "INVALID_ARGUMENT");
  }
  if (!Array.isArray(assertions)) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "Assertions collection must be an array");
  }
  if (assertions.length > BATCH_LIMIT_CEILINGS.maxAssertionsPerRun) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Assertions count (${String(assertions.length)}) exceeds maxAssertionsPerRun (${String(BATCH_LIMIT_CEILINGS.maxAssertionsPerRun)})`
    );
  }
  return assertions.map((item, idx) => validateAssertionRule(item, idx, true));
}

export function validateCompareAssertions(assertions: unknown): readonly DeclarativeCompareAssertion[] {
  try {
    assertSafeJsonStructure(assertions);
  } catch (err) {
    throw normalizeToSdkError(err, "INVALID_ARGUMENT");
  }
  if (!Array.isArray(assertions)) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "Compare assertions must be an array");
  }
  if (assertions.length > BATCH_LIMIT_CEILINGS.maxAssertionsPerRun) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Compare assertions count exceeds ${String(BATCH_LIMIT_CEILINGS.maxAssertionsPerRun)}`
    );
  }
  return assertions.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `Compare assertion[${String(idx)}] must be an object`);
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== "string" || obj.id.trim().length === 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `Compare assertion[${String(idx)}] requires non-empty id`);
    }
    const t = obj.target as Record<string, unknown> | undefined;
    if (!t || typeof t !== "object" || t.kind !== "COMPARE_DELTA" || typeof t.metric !== "string" || !COMPARE_METRIC_SET.has(t.metric)) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Compare assertion "${obj.id}" has invalid or unsupported target`
      );
    }
    if (!isValidComparatorShape(obj.when)) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Compare assertion "${obj.id}" has invalid "when" comparator`
      );
    }
    return deepCloneJson(obj) as unknown as DeclarativeCompareAssertion;
  });
}

export function resolveMetricValueFromRun(
  run: EvaluatableSimulationOutcome,
  target: Extract<AssertionTarget, { readonly kind: "METRIC" }>
):
  | { readonly status: "OK"; readonly value: number }
  | { readonly status: "FAIL" | "INCONCLUSIVE" | "NOT_APPLICABLE" | "ERROR"; readonly code: string; readonly message: string } {
  const { metric, nodeId } = target;
  if (!METRIC_SET.has(metric)) {
    return { status: "ERROR", code: "UNSUPPORTED_METRIC", message: `Unsupported assertion metric "${String(metric)}"` };
  }

  if (NODE_METRICS.has(metric)) {
    if (!nodeId || nodeId.trim().length === 0) {
      return { status: "ERROR", code: "INVALID_TARGET", message: `Node metric "${metric}" requires nodeId` };
    }
    const comp = run.metrics.components[nodeId];
    if (!comp) {
      return {
        status: "FAIL",
        code: "TARGET_NODE_NOT_FOUND",
        message: `Target node "${nodeId}" does not exist in simulation metrics`
      };
    }
    switch (metric) {
      case "nodeQueueDepth":
        return { status: "OK", value: comp.queueDepth };
      case "nodeActiveSlots":
        return { status: "OK", value: comp.activeSlots };
      case "nodeUtilization":
        return { status: "OK", value: comp.utilization };
      case "nodeDowntimeMs":
        return { status: "OK", value: comp.downtimeMs };
      case "nodeAvailabilityPct":
        return { status: "OK", value: comp.availabilityPct };
    }
  }

  if (RESILIENCE_METRICS.has(metric)) {
    const res = run.metrics.resilience;
    if (!res) {
      return {
        status: "NOT_APPLICABLE",
        code: "NO_RESILIENCE_SUBSYSTEM",
        message: `Metric "${metric}" is not applicable because experiment has no resilience subsystem`
      };
    }
    switch (metric) {
      case "dlqMessages":
        return { status: "OK", value: res.dlqMovedTotal };
      case "retriesAttempted":
        return { status: "OK", value: res.retryAttemptsSent };
      case "retryBudgetExhausted":
        return { status: "OK", value: res.retriesSuppressedByBudget };
      case "retriesSuppressedForSafety":
        return { status: "OK", value: res.logicalRetriesSuppressedForSafety };
      case "circuitOpenTransitions":
        return { status: "OK", value: res.circuitBreakerTransitions };
      case "circuitBreakerRejections":
        return { status: "OK", value: res.circuitBreakerRejections };
      case "rateLimitedRequests":
        return { status: "OK", value: res.rateLimitRejected };
      case "duplicateWritesPrevented":
        return { status: "OK", value: res.idempotentReplaysServed };
      case "clockSkewAnomalies":
        return { status: "OK", value: res.clockSkewAnomalies };
      case "diskIoErrors":
        return { status: "OK", value: res.diskIoErrors };
    }
  }

  if (CONSENSUS_METRICS.has(metric)) {
    const cons = run.metrics.consensus;
    if (!cons) {
      return {
        status: "NOT_APPLICABLE",
        code: "NO_CONSENSUS_SUBSYSTEM",
        message: `Metric "${metric}" is not applicable because experiment has no consensus subsystem`
      };
    }
    switch (metric) {
      case "consensusElectionsStarted":
        return { status: "OK", value: cons.electionsStarted };
      case "consensusElectionWins":
        return { status: "OK", value: cons.electionWins };
      case "consensusCommittedEntries":
        return { status: "OK", value: cons.committedEntriesTotal };
      case "consensusAppliedClientOps":
        return { status: "OK", value: cons.appliedClientOpsTotal };
      case "consensusStaleReadsServed":
        return { status: "OK", value: cons.staleLocalReadsServed };
      case "consensusDiskIoErrors":
        return { status: "OK", value: cons.diskIoErrors };
      case "consensusInvariantViolationsTotal":
        return { status: "OK", value: cons.invariantViolationsTotal };
    }
  }

  const m = run.metrics;
  switch (metric) {
    case "generatedRequests":
      return { status: "OK", value: m.generatedRequests };
    case "completedRequests":
      return { status: "OK", value: m.completedRequests };
    case "failedRequests":
      return { status: "OK", value: m.failedRequests };
    case "pendingRequests":
      return { status: "OK", value: m.pendingRequests };
    case "throughputRps":
      return { status: "OK", value: m.cumulativeThroughputRps };
    case "droppedRequests":
      return {
        status: "OK",
        value:
          (m.failedByReason["QUEUE_FULL_503"] ?? 0) +
          (m.failedByReason["NODE_CRASHED_DROP"] ?? 0) +
          (m.failedByReason["LINK_DOWN_DROP"] ?? 0) +
          (m.failedByReason["PACKET_LOSS_DROP"] ?? 0) +
          (m.failedByReason["DLQ_FULL_DROP"] ?? 0)
      };
    case "timedOutRequests":
      return {
        status: "OK",
        value:
          (m.failedByReason["FAILED_TIMEOUT"] ?? 0) +
          (m.failedByReason["DOWNSTREAM_TIMEOUT_504"] ?? 0)
      };
    case "availabilityRatio":
      if (m.generatedRequests === 0) {
        return {
          status: "INCONCLUSIVE",
          code: "ZERO_GENERATED_REQUESTS_DENOMINATOR",
          message: "Cannot compute availabilityRatio cleanly when generatedRequests === 0"
        };
      }
      return { status: "OK", value: m.completedRequests / m.generatedRequests };
    case "latencyMeanMs":
    case "latencyP50Ms":
    case "latencyP95Ms":
    case "latencyP99Ms":
    case "latencyMaxMs": {
      if (m.completedLatency.count === 0) {
        return {
          status: "INCONCLUSIVE",
          code: "ZERO_COMPLETED_REQUESTS_FOR_LATENCY",
          message: `Cannot evaluate ${metric} cleanly when completedLatency.count === 0`
        };
      }
      if (
        (metric === "latencyP50Ms" || metric === "latencyP95Ms" || metric === "latencyP99Ms") &&
        (m.completedLatency.sampleTruncated || m.completedLatency.percentilesValid === false)
      ) {
        return {
          status: "INCONCLUSIVE",
          code: "LATENCY_SAMPLE_TRUNCATED",
          message: `Cannot evaluate full-run percentile "${metric}" because latency samples truncated at maxTrackedRequestLatencies`
        };
      }
      const val =
        metric === "latencyMeanMs"
          ? m.completedLatency.meanMs
          : metric === "latencyP50Ms"
            ? m.completedLatency.p50Ms
            : metric === "latencyP95Ms"
              ? m.completedLatency.p95Ms
              : metric === "latencyP99Ms"
                ? m.completedLatency.p99Ms
                : m.completedLatency.maxMs;
      if (val === null || !Number.isFinite(val)) {
        return {
          status: "INCONCLUSIVE",
          code: "MISSING_LATENCY_SAMPLE",
          message: `Latency metric "${metric}" has null summary value`
        };
      }
      return { status: "OK", value: val };
    }
    default:
      return { status: "ERROR", code: "UNSUPPORTED_METRIC", message: `Unsupported metric "${metric}"` };
  }
}

export function evaluateSingleAssertionOnOutcome(
  run: EvaluatableSimulationOutcome,
  rawAssertion: unknown,
  defaultFailOnNotApplicable: boolean
): AssertionEvaluation {
  if (!rawAssertion || typeof rawAssertion !== "object" || Array.isArray(rawAssertion)) {
    return {
      id: "<invalid>",
      outcome: "ERROR",
      passed: false,
      reasonCode: "INVALID_ASSERTION",
      message: "Assertion entry must be a JSON object"
    };
  }
  const a = rawAssertion as Partial<DeclarativeAssertion>;
  const id = typeof a.id === "string" && a.id.trim().length > 0 ? a.id.trim() : "<unnamed>";
  const failOnNotApplicable = a.failOnNotApplicable ?? defaultFailOnNotApplicable;

  const finish = (
    outcome: AssertionOutcome,
    reasonCode: string,
    message: string,
    observedValue?: unknown,
    expectedSummary?: string
  ): AssertionEvaluation => ({
    id,
    ...(a.description !== undefined ? { description: a.description } : {}),
    outcome,
    passed: outcome === "PASS" || (outcome === "NOT_APPLICABLE" && !failOnNotApplicable),
    reasonCode,
    message,
    ...(observedValue !== undefined ? { observedValue } : {}),
    ...(expectedSummary !== undefined ? { expectedSummary } : {})
  });

  if (!validateSingleAssertionTarget(a.target)) {
    return finish(
      "ERROR",
      "UNSUPPORTED_METRIC",
      `Assertion "${id}" specifies an unknown or invalid target`
    );
  }

  const target = a.target;
  const failOnAborted = a.failOnAborted ?? target.kind !== "RUN_STATUS";

  if (target.kind === "RUN_STATUS") {
    if (!a.when) {
      return finish("ERROR", "MISSING_COMPARATOR", "RUN_STATUS assertion requires a comparator");
    }
    const cmp = evaluateComparator(run.termination.status, a.when);
    if (!cmp.ok) {
      return finish("ERROR", cmp.code, cmp.message, run.termination.status);
    }
    return finish(
      cmp.matched ? "PASS" : "FAIL",
      cmp.matched ? "COMPARATOR_MATCHED" : "COMPARATOR_VIOLATED",
      `RUN_STATUS is "${run.termination.status}" (expected ${cmp.summary})`,
      run.termination.status,
      cmp.summary
    );
  }

  if (failOnAborted && !run.complete) {
    return finish(
      "INCONCLUSIVE",
      "RUN_DID_NOT_COMPLETE_DETERMINISTICALLY",
      `Assertion blocked fail-closed because simulation ended with ${run.termination.status} instead of COMPLETED_BY_CONDITION`,
      run.termination.status
    );
  }

  switch (target.kind) {
    case "CANONICAL_HASH": {
      if (!a.when) {
        return finish("ERROR", "MISSING_COMPARATOR", "CANONICAL_HASH assertion requires a comparator");
      }
      const cmp = evaluateComparator(run.canonicalStateHash, a.when);
      if (!cmp.ok) {
        return finish("ERROR", cmp.code, cmp.message, run.canonicalStateHash);
      }
      return finish(
        cmp.matched ? "PASS" : "FAIL",
        cmp.matched ? "COMPARATOR_MATCHED" : "CANONICAL_HASH_MISMATCH",
        `Canonical hash=${run.canonicalStateHash} (expected ${cmp.summary})`,
        run.canonicalStateHash,
        cmp.summary
      );
    }

    case "TRACE_TRUNCATED": {
      const comp: AssertionComparator = a.when ?? { op: "eq", value: false };
      const cmp = evaluateComparator(run.traceDigest.traceTruncated, comp);
      if (!cmp.ok) {
        return finish("ERROR", cmp.code, cmp.message, run.traceDigest.traceTruncated);
      }
      return finish(
        cmp.matched ? "PASS" : "FAIL",
        cmp.matched ? "TRACE_RETENTION_OK" : "TRACE_TRUNCATED",
        `traceTruncated=${String(run.traceDigest.traceTruncated)} (evicted=${String(run.traceDigest.traceEvictedCount)})`,
        run.traceDigest.traceTruncated,
        cmp.summary
      );
    }

    case "METRIC": {
      if (!a.when) {
        return finish("ERROR", "MISSING_COMPARATOR", `Metric assertion "${target.metric}" requires a comparator`);
      }
      const resolved = resolveMetricValueFromRun(run, target);
      if (resolved.status !== "OK") {
        return finish(resolved.status, resolved.code, resolved.message);
      }
      const cmp = evaluateComparator(resolved.value, a.when);
      if (!cmp.ok) {
        return finish("ERROR", cmp.code, cmp.message, resolved.value);
      }
      return finish(
        cmp.matched ? "PASS" : "FAIL",
        cmp.matched ? "COMPARATOR_MATCHED" : "METRIC_THRESHOLD_VIOLATED",
        `Metric "${target.metric}"=${String(resolved.value)} (expected ${cmp.summary})`,
        resolved.value,
        cmp.summary
      );
    }

    case "CONSENSUS_INVARIANT": {
      const allowIncomplete = target.allowIncompleteEvidence === true;
      if (target.clusterId === "*") {
        if (run.consensusReports.length === 0) {
          return finish(
            "NOT_APPLICABLE",
            "NO_CONSENSUS_CLUSTERS_PRESENT",
            'No consensus clusters present in experiment for clusterId="*"'
          );
        }
      } else {
        const matchedCluster = run.consensusReports.find((c) => c.clusterId === target.clusterId);
        if (!matchedCluster) {
          return finish(
            "FAIL",
            "CLUSTER_NOT_FOUND",
            `Consensus cluster "${target.clusterId}" does not exist in simulation results`
          );
        }
      }

      const clusters =
        target.clusterId === "*"
          ? run.consensusReports
          : run.consensusReports.filter((c) => c.clusterId === target.clusterId);

      for (const c of clusters) {
        if (c.invariantReport.observationCount === 0) {
          return finish(
            "INCONCLUSIVE",
            "ZERO_INVARIANT_OBSERVATIONS",
            `Cluster "${c.clusterId}" recorded zero consensus invariant observations`
          );
        }
        if (c.invariantReport.incompleteEvidence && !allowIncomplete) {
          return finish(
            "INCONCLUSIVE",
            "INCOMPLETE_INVARIANT_EVIDENCE",
            `Cluster "${c.clusterId}" has incomplete invariant evidence (${c.invariantReport.evidenceGaps.join("; ") || "truncated history"}) and allowIncompleteEvidence is false`
          );
        }
      }

      if (target.check === "ZERO_VIOLATIONS") {
        const totalViolations = clusters.reduce((sum, c) => sum + c.invariantReport.violationCount, 0);
        const totalObs = clusters.reduce((sum, c) => sum + c.invariantReport.observationCount, 0);
        if (totalViolations > 0) {
          const first = clusters.find((c) => c.invariantReport.violationCount > 0)!;
          const vMsg = first.invariantReport.violations[0]?.message ?? `${String(totalViolations)} violations`;
          return finish(
            "FAIL",
            "CONSENSUS_INVARIANT_VIOLATED",
            `Observed ${String(totalViolations)} Raft invariant violation(s) on cluster "${first.clusterId}": ${vMsg}`,
            totalViolations,
            "=== 0 (bounded run safety evidence)"
          );
        }
        return finish(
          "PASS",
          "OBSERVED_SAFETY_VERIFIED",
          `Observed 0 Raft safety/persistence violations across ${String(totalObs)} bounded-run observation(s) (bounded evidence, not formal proof)`,
          0,
          "=== 0"
        );
      }

      if (target.check === "HAS_ELECTED_LEADER") {
        const missingLeaderCluster = clusters.find(
          (c) => !c.observedLeaders.some((l) => !l.staleRelativeToMaxTerm)
        );
        if (missingLeaderCluster) {
          return finish(
            "FAIL",
            "NO_ACTIVE_ELECTED_LEADER",
            `Cluster "${missingLeaderCluster.clusterId}" has no active non-stale leader at simulation termination`,
            0,
            ">= 1 active leader"
          );
        }
        return finish(
          "PASS",
          "ELECTED_LEADER_OBSERVED",
          `Active non-stale leader observed across target cluster(s)`,
          clusters.length,
          "active leader"
        );
      }

      if (!a.when) {
        return finish("ERROR", "MISSING_COMPARATOR", "MIN_MAX_TERM requires a numeric comparator");
      }
      let minTermAcrossTargets = Number.POSITIVE_INFINITY;
      for (const c of clusters) {
        const clusterMaxTerm = Math.max(
          0,
          ...c.invariantReport.electionHistory.map((e) => e.term),
          ...c.observedLeaders.map((l) => l.term),
          ...Object.keys(c.invariantReport.leadersByTerm).map((k) => Number(k) || 0)
        );
        if (clusterMaxTerm < minTermAcrossTargets) {
          minTermAcrossTargets = clusterMaxTerm;
        }
      }
      const cmp = evaluateComparator(minTermAcrossTargets, a.when);
      if (!cmp.ok) {
        return finish("ERROR", cmp.code, cmp.message, minTermAcrossTargets);
      }
      return finish(
        cmp.matched ? "PASS" : "FAIL",
        cmp.matched ? "COMPARATOR_MATCHED" : "TERM_THRESHOLD_VIOLATED",
        `Observed cluster min-max-term=${String(minTermAcrossTargets)} (expected ${cmp.summary})`,
        minTermAcrossTargets,
        cmp.summary
      );
    }

    case "REPLICATION_INVARIANT": {
      const repl = run.replicationSummary;
      if (!repl) {
        return finish(
          "NOT_APPLICABLE",
          "NO_REPLICATION_SUBSYSTEM",
          "Experiment has no replication subsystem"
        );
      }
      const totalActivity =
        repl.writesCommitted +
        repl.writesAcknowledged +
        repl.writeAckTimeouts +
        repl.readsCompleted +
        repl.expectedStaleReads +
        repl.uncertainTimeoutsTotal;
      if (totalActivity === 0) {
        return finish(
          "INCONCLUSIVE",
          "ZERO_REPLICATION_OBSERVATIONS",
          "Replication subsystem recorded zero write/read observations"
        );
      }

      if (target.check === "ZERO_VIOLATIONS") {
        const violations =
          repl.enforcedViolations.readYourWrites +
          repl.enforcedViolations.monotonicReads +
          repl.enforcedViolations.primaryLocalRead +
          repl.enforcedViolations.consistentPrefix;
        return finish(
          violations === 0 ? "PASS" : "FAIL",
          violations === 0 ? "OBSERVED_REPLICATION_SAFETY_VERIFIED" : "REPLICATION_INVARIANT_VIOLATED",
          `Enforced replication consistency violations=${String(violations)} across ${String(repl.readsCompleted)} reads / ${String(repl.writesCommitted)} writes`,
          violations,
          "=== 0"
        );
      }
      if (target.check === "ZERO_ACKED_WRITES_LOST") {
        return finish(
          repl.ackedWritesLost === 0 ? "PASS" : "FAIL",
          repl.ackedWritesLost === 0 ? "ZERO_ACKED_WRITES_LOST" : "ACKED_WRITES_LOST",
          `ackedWritesLost=${String(repl.ackedWritesLost)}`,
          repl.ackedWritesLost,
          "=== 0"
        );
      }
      if (target.check === "ZERO_SESSION_ANOMALIES") {
        const anomalies = repl.observedSessionAnomalies.readYourWrites + repl.observedSessionAnomalies.monotonicReads;
        return finish(
          anomalies === 0 ? "PASS" : "FAIL",
          anomalies === 0 ? "ZERO_SESSION_ANOMALIES" : "SESSION_ANOMALIES_OBSERVED",
          `observedSessionAnomalies=${String(anomalies)}`,
          anomalies,
          "=== 0"
        );
      }
      if (!a.when) {
        return finish("ERROR", "MISSING_COMPARATOR", "MAX_OBSERVED_LAG_OPS requires a numeric comparator");
      }
      if (run.replicationMaxLagEntries === null) {
        return finish(
          "INCONCLUSIVE",
          "MISSING_REPLICATION_LAG_METRIC",
          "Replication lag entries measurement unavailable"
        );
      }
      const cmp = evaluateComparator(run.replicationMaxLagEntries, a.when);
      if (!cmp.ok) {
        return finish("ERROR", cmp.code, cmp.message, run.replicationMaxLagEntries);
      }
      return finish(
        cmp.matched ? "PASS" : "FAIL",
        cmp.matched ? "COMPARATOR_MATCHED" : "LAG_THRESHOLD_VIOLATED",
        `maxReplicaLagEntries=${String(run.replicationMaxLagEntries)} (expected ${cmp.summary})`,
        run.replicationMaxLagEntries,
        cmp.summary
      );
    }
  }
}

export function evaluateAssertions(
  result: SdkRunResultV1 | EvaluatableSimulationOutcome,
  assertions: unknown,
  options: EvaluateAssertionsOptions = {}
): AssertionReport {
  try {
    assertSafeJsonStructure(assertions);
  } catch (err) {
    throw normalizeToSdkError(err, "INVALID_ARGUMENT");
  }
  if (!Array.isArray(assertions)) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "Assertions collection must be an array");
  }
  if (assertions.length > BATCH_LIMIT_CEILINGS.maxAssertionsPerRun) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Assertions count (${String(assertions.length)}) exceeds maxAssertionsPerRun (${String(BATCH_LIMIT_CEILINGS.maxAssertionsPerRun)})`
    );
  }

  const defaultFailOnNa = options.failOnNotApplicable ?? true;
  const evaluations = assertions.map((item) =>
    evaluateSingleAssertionOnOutcome(result, item, defaultFailOnNa)
  );

  let passedCount = 0;
  let failCount = 0;
  let inconclusiveCount = 0;
  let notApplicableCount = 0;
  let errorCount = 0;
  for (const ev of evaluations) {
    switch (ev.outcome) {
      case "PASS":
        passedCount += 1;
        break;
      case "FAIL":
        failCount += 1;
        break;
      case "INCONCLUSIVE":
        inconclusiveCount += 1;
        break;
      case "NOT_APPLICABLE":
        notApplicableCount += 1;
        break;
      case "ERROR":
        errorCount += 1;
        break;
    }
  }

  const rollup = rollupAssertionOutcome(evaluations.map((e) => e.outcome));
  const onlyRunStatusAssertions =
    assertions.length > 0 &&
    assertions.every(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        (item as { readonly target?: { readonly kind?: unknown } }).target?.kind === "RUN_STATUS"
    );

  return {
    total: evaluations.length,
    passedCount,
    failCount,
    inconclusiveCount,
    notApplicableCount,
    errorCount,
    rollupOutcome: rollup,
    allPassed: evaluations.every((e) => e.passed),
    failOnNotApplicable: defaultFailOnNa,
    onlyRunStatusAssertions,
    evaluations
  };
}

export function evaluateCompareAssertions(
  report: IndependentExperimentComparisonReport | SdkBranchComparisonReport,
  assertions: unknown,
  options: EvaluateAssertionsOptions = {}
): CompareAssertionReport {
  try {
    assertSafeJsonStructure(assertions);
  } catch (err) {
    throw normalizeToSdkError(err, "INVALID_ARGUMENT");
  }
  if (!Array.isArray(assertions)) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "Compare assertions must be an array");
  }
  if (assertions.length > BATCH_LIMIT_CEILINGS.maxAssertionsPerRun) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Compare assertions count exceeds ${String(BATCH_LIMIT_CEILINGS.maxAssertionsPerRun)}`
    );
  }

  const defaultFailOnNa = options.failOnNotApplicable ?? true;
  const comparisonKind = isIndependentComparisonReport(report)
    ? "INDEPENDENT_EXPERIMENTS"
    : "COUNTERFACTUAL_BRANCH";
  const bothComplete = isIndependentComparisonReport(report)
    ? report.baselineResult.complete && report.candidateResult.complete
    : report.branchA.status === "COMPLETED_BY_CONDITION" && report.branchB.status === "COMPLETED_BY_CONDITION";

  const evaluations: AssertionEvaluation[] = assertions.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        id: "<invalid>",
        outcome: "ERROR",
        passed: false,
        reasonCode: "INVALID_ASSERTION",
        message: "Compare assertion entry must be an object"
      };
    }
    const item = raw as Partial<DeclarativeCompareAssertion>;
    const id = typeof item.id === "string" && item.id.trim().length > 0 ? item.id.trim() : "<unnamed>";
    const failOnNa = item.failOnNotApplicable ?? defaultFailOnNa;
    const failOnInc = item.failOnIncomplete ?? true;

    const finish = (
      outcome: AssertionOutcome,
      reasonCode: string,
      message: string,
      observedValue?: unknown,
      expectedSummary?: string
    ): AssertionEvaluation => ({
      id,
      ...(item.description !== undefined ? { description: item.description } : {}),
      outcome,
      passed: outcome === "PASS" || (outcome === "NOT_APPLICABLE" && !failOnNa),
      reasonCode,
      message,
      ...(observedValue !== undefined ? { observedValue } : {}),
      ...(expectedSummary !== undefined ? { expectedSummary } : {})
    });

    if (!item.target || typeof item.target !== "object" || item.target.kind !== "COMPARE_DELTA") {
      return finish("ERROR", "INVALID_ASSERTION_TARGET", "Compare assertion requires target.kind === COMPARE_DELTA");
    }
    const metric = item.target.metric;
    if (!COMPARE_METRIC_SET.has(metric)) {
      return finish("ERROR", "UNSUPPORTED_METRIC", `Unsupported compare metric "${String(metric)}"`);
    }
    if (!item.when) {
      return finish("ERROR", "MISSING_COMPARATOR", "Compare assertion requires a comparator");
    }
    if (failOnInc && !bothComplete) {
      return finish(
        "INCONCLUSIVE",
        "INCOMPLETE_COMPARISON_BRANCHES",
        "One or both compared executions did not complete deterministically"
      );
    }

    let val: number | boolean | null = null;
    if (isIndependentComparisonReport(report)) {
      const r = report;
      switch (metric) {
        case "completedRequestsDelta":
          val = r.deltas.completedRequestsDelta;
          break;
        case "failedRequestsDelta":
          val = r.deltas.failedRequestsDelta;
          break;
        case "availabilityRatioDelta":
          val = r.deltas.availabilityRatioDelta;
          break;
        case "throughputRpsDelta":
          val = r.deltas.throughputRpsDelta;
          break;
        case "p95LatencyMsDelta":
          val = r.deltas.p95LatencyMsDelta;
          break;
        case "meanLatencyMsDelta":
          val = r.deltas.meanLatencyMsDelta;
          break;
        case "durationsMatch":
          val = r.durationsMatch;
          break;
        case "replicationWritesCommittedDelta":
          if (!r.baselineResult.replicationSummary || !r.candidateResult.replicationSummary) {
            return finish("NOT_APPLICABLE", "NO_REPLICATION_SUBSYSTEM", "Replication absent on one or both experiments");
          }
          val =
            r.candidateResult.replicationSummary.writesCommitted - r.baselineResult.replicationSummary.writesCommitted;
          break;
        case "resilienceRetryAttemptsDelta":
          if (!r.baselineResult.metrics.resilience || !r.candidateResult.metrics.resilience) {
            return finish("NOT_APPLICABLE", "NO_RESILIENCE_SUBSYSTEM", "Resilience absent on one or both experiments");
          }
          val =
            r.candidateResult.metrics.resilience.retryAttemptsSent -
            r.baselineResult.metrics.resilience.retryAttemptsSent;
          break;
        case "consensusViolationsDelta":
          if (!r.baselineResult.metrics.consensus || !r.candidateResult.metrics.consensus) {
            return finish("NOT_APPLICABLE", "NO_CONSENSUS_SUBSYSTEM", "Consensus absent on one or both experiments");
          }
          val =
            r.candidateResult.metrics.consensus.invariantViolationsTotal -
            r.baselineResult.metrics.consensus.invariantViolationsTotal;
          break;
        case "firstDivergencePresent":
        case "tracesIdenticalPostFork":
          return finish(
            "NOT_APPLICABLE",
            "INDEPENDENT_COMPARISON_HAS_NO_FORK_LINEAGE",
            `Metric "${metric}" applies only to counterfactual branch comparisons`
          );
      }
    } else {
      const r = report;
      switch (metric) {
        case "completedRequestsDelta":
          val = r.deltas.completedRequestsDelta;
          break;
        case "failedRequestsDelta":
          val = r.deltas.failedRequestsDelta;
          break;
        case "availabilityRatioDelta": {
          const genA = r.branchA.metrics.generatedRequests;
          const genB = r.branchB.metrics.generatedRequests;
          if (genA === 0 || genB === 0) {
            val = null;
          } else {
            val = r.branchB.metrics.completedRequests / genB - r.branchA.metrics.completedRequests / genA;
          }
          break;
        }
        case "throughputRpsDelta":
          val = r.deltas.postForkThroughputRpsDelta;
          break;
        case "p95LatencyMsDelta":
          val = r.deltas.p95LatencyMsDelta;
          break;
        case "meanLatencyMsDelta":
          val = r.deltas.meanLatencyMsDelta;
          break;
        case "durationsMatch":
          val = r.windowBounds.durationsMatch;
          break;
        case "firstDivergencePresent":
          val = r.firstDivergence !== null;
          break;
        case "tracesIdenticalPostFork":
          val = r.tracesIdenticalPostFork;
          break;
        case "replicationWritesCommittedDelta": {
          const repl = r.replication as { readonly deltas?: { readonly writesCommittedDelta?: number | null } } | undefined;
          if (!repl?.deltas) {
            return finish("NOT_APPLICABLE", "NO_REPLICATION_SUBSYSTEM", "Replication comparison unavailable");
          }
          val = repl.deltas.writesCommittedDelta ?? null;
          break;
        }
        case "resilienceRetryAttemptsDelta": {
          const res = r.resilience as { readonly deltas?: { readonly retryAttemptsSentDelta?: number | null } } | undefined;
          if (!res?.deltas) {
            return finish("NOT_APPLICABLE", "NO_RESILIENCE_SUBSYSTEM", "Resilience comparison unavailable");
          }
          val = res.deltas.retryAttemptsSentDelta ?? null;
          break;
        }
        case "consensusViolationsDelta": {
          const cons = r.consensus as { readonly deltas?: { readonly invariantViolationsTotalDelta?: number | null } } | undefined;
          if (!cons?.deltas) {
            return finish("NOT_APPLICABLE", "NO_CONSENSUS_SUBSYSTEM", "Consensus comparison unavailable");
          }
          val = cons.deltas.invariantViolationsTotalDelta ?? null;
          break;
        }
      }
    }

    if (val === null) {
      return finish(
        "INCONCLUSIVE",
        "UNDEFINED_COMPARISON_METRIC_OR_DENOMINATOR",
        `Compare metric "${metric}" evaluated to null (empty denominator or missing latency sample)`
      );
    }

    const cmp = evaluateComparator(val, item.when);
    if (!cmp.ok) {
      return finish("ERROR", cmp.code, cmp.message, val);
    }
    return finish(
      cmp.matched ? "PASS" : "FAIL",
      cmp.matched ? "COMPARATOR_MATCHED" : "COMPARE_DELTA_VIOLATED",
      `Compare delta "${metric}"=${String(val)} (expected ${cmp.summary})`,
      val,
      cmp.summary
    );
  });

  let passedCount = 0;
  let failCount = 0;
  let inconclusiveCount = 0;
  let notApplicableCount = 0;
  let errorCount = 0;
  for (const ev of evaluations) {
    if (ev.outcome === "PASS") passedCount += 1;
    else if (ev.outcome === "FAIL") failCount += 1;
    else if (ev.outcome === "INCONCLUSIVE") inconclusiveCount += 1;
    else if (ev.outcome === "NOT_APPLICABLE") notApplicableCount += 1;
    else errorCount += 1;
  }

  return {
    comparisonKind,
    total: evaluations.length,
    passedCount,
    failCount,
    inconclusiveCount,
    notApplicableCount,
    errorCount,
    rollupOutcome: rollupAssertionOutcome(evaluations.map((e) => e.outcome)),
    allPassed: evaluations.every((e) => e.passed),
    failOnNotApplicable: defaultFailOnNa,
    onlyRunStatusAssertions: false,
    evaluations
  };
}
