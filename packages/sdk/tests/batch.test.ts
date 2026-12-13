import { describe, expect, it } from "vitest";
import {
  BATCH_LIMIT_CEILINGS,
  ParadoxSdkError,
  parseBatchSpecJson,
  runBatch,
  runBatchAsync,
  validateBatchSpec,
  type BatchExperimentSpecV1
} from "../src/index.js";
import { getLab, runLabBatch, runLabBatchAsync } from "../src/labs.js";

function smallHealthySpec(overrides: Partial<BatchExperimentSpecV1> = {}): BatchExperimentSpecV1 {
  const lab1 = getLab("lab-01-healthy-three-tier")!.definition;
  return {
    batchSchemaVersion: "1.0.0",
    name: "healthy-3tier-sweep",
    source: {
      kind: "EXPERIMENT",
      experiment: {
        ...lab1,
        termination: { ...lab1.termination, maxVirtualTimeMs: 1_200 }
      }
    },
    seedSpec: { mode: "LIST", seeds: [11, 22] },
    ...overrides
  };
}

describe("@paradox/sdk P6.3 bounded sequential batch experimentation", () => {
  it("enforces BATCH_LIMIT_CEILINGS strictly before running oversized specs or Cartesian sweeps", () => {
    // Reject > 1 MiB spec text
    const oversizedJson = JSON.stringify({
      ...smallHealthySpec(),
      description: "x".repeat(BATCH_LIMIT_CEILINGS.maxBatchSweepSpecBytes + 64)
    });
    expect(() => parseBatchSpecJson(oversizedJson)).toThrow(ParadoxSdkError);

    // Reject > 4 axes
    expect(() =>
      validateBatchSpec(
        smallHealthySpec({
          sweepAxes: [
            { kind: "NODE_WORKLOAD_RPS", nodeId: "client-1", values: [20] },
            { kind: "NODE_CAPACITY", nodeId: "app-1", field: "maxConcurrency", values: [4] },
            { kind: "LINK_LATENCY_MS", linkId: "link-1", direction: "FORWARD", values: [5] },
            { kind: "LINK_PACKET_LOSS", linkId: "link-1", direction: "FORWARD", values: [0] },
            { kind: "NODE_WORKLOAD_RPS", nodeId: "client-1", values: [30] }
          ]
        })
      )
    ).toThrow(ParadoxSdkError);

    // Reject Cartesian expansion exceeding 128 runs BEFORE execution
    expect(() =>
      validateBatchSpec(
        smallHealthySpec({
          seedSpec: { mode: "RANGE", startSeed: 1, count: 65, step: 1 },
          sweepAxes: [{ kind: "NODE_WORKLOAD_RPS", nodeId: "client-1", values: [20, 40] }]
        })
      )
    ).toThrow(ParadoxSdkError);

    // Reject EXPERIMENT_FILE without host resolution inside direct SDK runBatch
    expect(() =>
      runBatch(
        smallHealthySpec({
          source: { kind: "EXPERIMENT_FILE", path: "./missing.json" }
        })
      )
    ).toThrow(ParadoxSdkError);

    // Reject PASS_RATE on METRIC without explicit perRunComparator
    expect(() =>
      validateBatchSpec(
        smallHealthySpec({
          aggregateAssertions: [
            {
              id: "missing-per-run-comparator",
              scope: "PASS_RATE",
              target: { kind: "METRIC", metric: "completedRequests" },
              comparator: { op: "eq", value: 1 }
            }
          ]
        })
      )
    ).toThrow(ParadoxSdkError);

    // Reject > 10M event budget
    expect(() =>
      validateBatchSpec(
        smallHealthySpec({
          runLimits: {
            maxTotalEventsPerBatch: BATCH_LIMIT_CEILINGS.hardMaxTotalEventsPerBatch + 1
          }
        })
      )
    ).toThrow(ParadoxSdkError);
  });

  it("matches canonical batchDigest across sync and cooperative async runs regardless of slice or wall-clock speed", async () => {
    const spec = smallHealthySpec({
      sweepAxes: [
        { kind: "NODE_WORKLOAD_RPS", nodeId: "client-1", values: [20, 40] },
        { kind: "NODE_CAPACITY", nodeId: "app-1", field: "maxConcurrency", values: [4, 8] }
      ],
      assertions: [
        {
          id: "status-complete",
          target: { kind: "RUN_STATUS" },
          when: { op: "eq", value: "COMPLETED_BY_CONDITION" }
        },
        {
          id: "requests-processed",
          target: { kind: "METRIC", metric: "completedRequests" },
          when: { op: "gt", value: 0 }
        }
      ],
      aggregateAssertions: [
        {
          id: "all-runs-pass",
          scope: "PASS_RATE",
          target: { kind: "METRIC", metric: "completedRequests" },
          perRunComparator: { op: "gt", value: 0 },
          comparator: { op: "eq", value: 1 }
        },
        {
          id: "mean-completed-above-zero",
          scope: "MEAN",
          target: { kind: "METRIC", metric: "completedRequests" },
          comparator: { op: "gt", value: 5 }
        },
        {
          id: "min-completed-above-zero",
          scope: "MIN",
          target: { kind: "METRIC", metric: "completedRequests" },
          comparator: { op: "gt", value: 0 }
        },
        {
          id: "max-failed-bounded",
          scope: "MAX",
          target: { kind: "METRIC", metric: "failedRequests" },
          comparator: { op: "lt", value: 1_000 }
        }
      ]
    });

    const progressEvents: number[] = [];
    const syncReport = runBatch(spec);
    let fakeTickA = 1000;
    const asyncReport = await runBatchAsync(spec, {
      maxSliceEvents: 25,
      nowMs: () => (fakeTickA += 5),
      onProgress: (ev) => {
        progressEvents.push(ev.lastRunIndex);
      }
    });

    expect(syncReport.concurrency).toBe(1);
    expect(syncReport.status).toBe("COMPLETED");
    expect(syncReport.scheduledRunCount).toBe(8);
    expect(syncReport.completedRunCount).toBe(8);
    expect(syncReport.skippedRunCount).toBe(0);
    expect(syncReport.overallAssertionsPassed).toBe(true);
    expect(syncReport.aggregateAssertions?.passedCount).toBe(4);
    expect(syncReport.limitsApplied.maxRetainedTraceEventsInBatchReport).toBe(0);

    // Zero retained raw trace events in batch run entries
    for (const run of syncReport.runs) {
      expect("traceEvents" in run).toBe(false);
    }

    // Identical canonical digest despite wildly different simulated wall-clock timings and slice budgets
    expect(asyncReport.batchDigest).toBe(syncReport.batchDigest);
    expect(asyncReport.specDigest).toBe(syncReport.specDigest);
    expect(asyncReport.executionTelemetry.batchWallDurationMs).not.toBe(
      syncReport.executionTelemetry.batchWallDurationMs
    );
    expect(progressEvents).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("supports replication, consensus election timeout, and mutation preset sweeps via runLabBatch/runLabBatchAsync", async () => {
    const replBatch = await runLabBatchAsync({
      batchSchemaVersion: "1.0.0",
      name: "repl-mode-sweep",
      source: { kind: "LAB", labId: "lab-05-repl-healthy-baseline" },
      seedSpec: { mode: "LIST", seeds: [1, 2] },
      sweepAxes: [
        {
          kind: "REPLICATION_MODE",
          nodeId: "primary-1",
          values: ["ASYNC", "SYNC_ALL"]
        }
      ],
      runLimits: { maxVirtualTimeMs: 1_200 },
      assertions: [
        {
          id: "zero-repl-violations",
          target: { kind: "REPLICATION_INVARIANT", check: "ZERO_VIOLATIONS" }
        }
      ]
    });

    expect(replBatch.status).toBe("COMPLETED");
    expect(replBatch.completedRunCount).toBe(4);
    expect(replBatch.overallAssertionsPassed).toBe(true);

    const consBatch = runLabBatch({
      batchSchemaVersion: "1.0.0",
      name: "cons-timeout-and-mutation-sweep",
      source: { kind: "LAB", labId: "20-cons-healthy-consensus" },
      seedSpec: { mode: "LIST", seeds: [11, 12] },
      sweepAxes: [
        {
          kind: "CONSENSUS_ELECTION_TIMEOUT_MS",
          clusterId: "raft-cluster-1",
          minValues: [90, 120],
          maxValues: [155, 200]
        },
        {
          kind: "MUTATION_PRESET",
          presets: [{ label: "baseline", mutations: [] }]
        }
      ],
      runLimits: { maxVirtualTimeMs: 1_800 },
      assertions: [
        {
          id: "raft-safe",
          target: { kind: "CONSENSUS_INVARIANT", clusterId: "raft-cluster-1", check: "ZERO_VIOLATIONS" }
        }
      ]
    });

    expect(consBatch.status).toBe("COMPLETED");
    expect(consBatch.completedRunCount).toBe(4);
    expect(consBatch.overallAssertionsPassed).toBe(true);
    expect(consBatch.runs.every((r) => r.consensusViolationsTotal === 0)).toBe(true);
  });

  it("enforces maxTotalEventsPerBatch budget exhaustion, failFast stop, AbortController cancellation, and wall timeout", async () => {
    // 1. Total event budget exhaustion -> PARTIAL_BUDGET_EXCEEDED + SKIPPED_BATCH_BUDGET + INCONCLUSIVE aggregate
    const budgetSpec = smallHealthySpec({
      seedSpec: { mode: "RANGE", startSeed: 1, count: 6, step: 1 },
      runLimits: { maxTotalEventsPerBatch: 150, maxVirtualTimeMs: 5_000 },
      aggregateAssertions: [
        {
          id: "require-all-runs",
          scope: "ALL_RUNS",
          target: { kind: "RUN_STATUS" },
          comparator: { op: "eq", value: "COMPLETED_BY_CONDITION" },
          minCompletedRunsFraction: 1
        }
      ]
    });
    const budgetReport = runBatch(budgetSpec);
    expect(budgetReport.status).toBe("PARTIAL_BUDGET_EXCEEDED");
    expect(budgetReport.batchBudgetExhausted).toBe(true);
    expect(budgetReport.skippedRunCount).toBeGreaterThan(0);
    expect(budgetReport.runs.some((r) => r.trialOutcome === "SKIPPED_BATCH_BUDGET")).toBe(true);
    expect(budgetReport.aggregateAssertions?.evaluations[0]?.outcome).toBe("INCONCLUSIVE");
    expect(budgetReport.overallAssertionsPassed).toBe(false);

    // 2. failFast stops after first failing run
    const failFastSpec = smallHealthySpec({
      seedSpec: { mode: "RANGE", startSeed: 1, count: 5, step: 1 },
      failFast: true,
      assertions: [
        {
          id: "impossible",
          target: { kind: "METRIC", metric: "completedRequests" },
          when: { op: "gt", value: 1_000_000 }
        }
      ]
    });
    const ffReport = runBatch(failFastSpec);
    expect(ffReport.status).toBe("FAIL_FAST_STOPPED");
    expect(ffReport.executedRunCount).toBe(1);
    expect(ffReport.skippedRunCount).toBe(4);
    expect(ffReport.runs[1]?.trialOutcome).toBe("SKIPPED_FAIL_FAST");
    expect(ffReport.overallAssertionsPassed).toBe(false);

    // 3. Cooperative mid-batch CooperativeSignal cancellation
    const signal = { aborted: false, reason: undefined as unknown };
    const cancelSpec = smallHealthySpec({
      seedSpec: { mode: "RANGE", startSeed: 1, count: 6, step: 1 }
    });
    const cancelledReport = await runBatchAsync(cancelSpec, {
      signal,
      maxSliceEvents: 10,
      onProgress: (ev) => {
        if (ev.lastRunIndex === 1) {
          signal.aborted = true;
          signal.reason = "test-stop";
        }
      }
    });
    expect(cancelledReport.status).toBe("CANCELLED");
    expect(cancelledReport.deterministic).toBe(false);
    expect(cancelledReport.executedRunCount).toBe(2);
    expect(cancelledReport.skippedRunCount).toBe(4);
    expect(cancelledReport.runs[2]?.trialOutcome).toBe("SKIPPED_CANCELLED");

    // 4. Wall timeout -> ABORTED_SAFETY_TIMEOUT
    let tick = 0;
    const timeoutReport = await runBatchAsync(cancelSpec, {
      maxWallClockMs: 20,
      nowMs: () => (tick += 15),
      maxSliceEvents: 5
    });
    expect(timeoutReport.status).toBe("ABORTED_SAFETY_TIMEOUT");
    expect(timeoutReport.deterministic).toBe(false);
  });
});
