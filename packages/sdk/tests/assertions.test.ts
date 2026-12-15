import { describe, expect, it } from "vitest";
import {
  BATCH_LIMIT_CEILINGS,
  ParadoxSdkError,
  compareIndependentExperiments,
  createSimulationSession,
  evaluateAssertions,
  evaluateCompareAssertions,
  validateAssertions,
  validateCompareAssertions,
  type SdkRunResultV1
} from "../src/index.js";
import { getLab, runLab } from "../src/labs.js";

function runPartitionedThreeTier(maxVirtualTimeMs = 400): SdkRunResultV1 {
  const def = getLab("lab-01-healthy-three-tier")!.definition;
  const patched = {
    ...def,
    termination: {
      ...def.termination,
      maxVirtualTimeMs
    },
    links: def.links.map((l) => ({
      ...l,
      forward: { ...l.forward, connectivity: "DISCONNECTED" as const }
    }))
  };
  const session = createSimulationSession(patched);
  try {
    return session.runToCompletion();
  } finally {
    session.dispose();
  }
}

describe("@paradox/sdk P6.3 fail-closed declarative assertions", () => {
  it("validates assertion syntax strictly and rejects prototype pollution, unsupported metrics, or oversized arrays", () => {
    expect(() => validateAssertions("not-an-array")).toThrow(ParadoxSdkError);
    expect(() =>
      validateAssertions(JSON.parse('{"__proto__":{"polluted":true}}'))
    ).toThrow(ParadoxSdkError);

    expect(() =>
      validateAssertions([
        {
          id: "bad-metric",
          target: { kind: "METRIC", metric: "eval(process.exit(1))" },
          when: { op: "eq", value: 0 }
        }
      ])
    ).toThrow(ParadoxSdkError);

    const tooMany = Array.from({ length: BATCH_LIMIT_CEILINGS.maxAssertionsPerRun + 1 }, (_, i) => ({
      id: `rule-${String(i)}`,
      target: { kind: "RUN_STATUS" as const },
      when: { op: "eq" as const, value: "COMPLETED_BY_CONDITION" }
    }));
    expect(() => validateAssertions(tooMany)).toThrow(ParadoxSdkError);

    expect(() =>
      validateCompareAssertions([
        {
          id: "bad-cmp",
          target: { kind: "COMPARE_DELTA", metric: "nonExistentDelta" },
          when: { op: "eq", value: 0 }
        }
      ])
    ).toThrow(ParadoxSdkError);
  });

  it("produces all 5 assertion outcomes cleanly and enforces ERROR > FAIL > INCONCLUSIVE > NOT_APPLICABLE > PASS precedence", () => {
    const baseRun = runPartitionedThreeTier(400);
    expect(baseRun.metrics.completedRequests).toBe(0);
    expect(baseRun.metrics.completedLatency.meanMs).toBeNull();
    const zeroTrafficRun: SdkRunResultV1 = {
      ...baseRun,
      metrics: { ...baseRun.metrics, generatedRequests: 0 }
    };
    const mixedReport = evaluateAssertions(
      zeroTrafficRun,
      [
        {
          id: "pass-status",
          target: { kind: "RUN_STATUS" },
          when: { op: "eq", value: "COMPLETED_BY_CONDITION" }
        },
        {
          id: "na-wildcard-consensus",
          target: { kind: "CONSENSUS_INVARIANT", clusterId: "*", check: "ZERO_VIOLATIONS" }
        },
        {
          id: "inc-zero-availability",
          target: { kind: "METRIC", metric: "availabilityRatio" },
          when: { op: "gte", value: 0.99 }
        },
        {
          id: "fail-named-cluster",
          target: { kind: "CONSENSUS_INVARIANT", clusterId: "raft-missing", check: "ZERO_VIOLATIONS" }
        },
        {
          id: "error-bad-target",
          target: { kind: "METRIC", metric: "notRealMetric" } as never,
          when: { op: "eq", value: 0 }
        }
      ],
      { failOnNotApplicable: true }
    );

    expect(mixedReport.passedCount).toBe(1);
    expect(mixedReport.notApplicableCount).toBe(1);
    expect(mixedReport.inconclusiveCount).toBe(1);
    expect(mixedReport.failCount).toBe(1);
    expect(mixedReport.errorCount).toBe(1);
    expect(mixedReport.rollupOutcome).toBe("ERROR");
    expect(mixedReport.allPassed).toBe(false);

    const dropError = evaluateAssertions(baseRun, [
      {
        id: "fail-node-id",
        target: { kind: "METRIC", metric: "nodeQueueDepth", nodeId: "missing-node" },
        when: { op: "eq", value: 0 }
      },
      {
        id: "inc-zero-avail",
        target: { kind: "METRIC", metric: "availabilityRatio" },
        when: { op: "gte", value: 0.9 }
      }
    ]);
    expect(dropError.rollupOutcome).toBe("FAIL");

    const dropFail = evaluateAssertions(baseRun, [
      {
        id: "inc-zero-avail",
        target: { kind: "METRIC", metric: "latencyMeanMs" },
        when: { op: "lte", value: 100 }
      },
      {
        id: "na-repl",
        target: { kind: "REPLICATION_INVARIANT", check: "ZERO_VIOLATIONS" }
      }
    ]);
    expect(dropFail.rollupOutcome).toBe("INCONCLUSIVE");
    expect(dropFail.allPassed).toBe(false);
  });

  it("prevents false-positive consensus passes on incomplete evidence, zero observations, and aborted runs", () => {
    const consRun = runLab("20-cons-healthy-consensus");

    // Clean run passes consensus checks
    const healthyAssert = evaluateAssertions(consRun, [
      {
        id: "raft-safe",
        target: { kind: "CONSENSUS_INVARIANT", clusterId: "raft-cluster-1", check: "ZERO_VIOLATIONS" }
      },
      {
        id: "raft-leader",
        target: { kind: "CONSENSUS_INVARIANT", clusterId: "raft-cluster-1", check: "HAS_ELECTED_LEADER" }
      }
    ]);
    expect(healthyAssert.allPassed).toBe(true);
    expect(healthyAssert.rollupOutcome).toBe("PASS");

    // Non-zero violations fail loudly with CONSENSUS_INVARIANT_VIOLATED
    const violatedRun: SdkRunResultV1 = {
      ...consRun,
      consensusReports: consRun.consensusReports.map((c) => ({
        ...c,
        invariantReport: {
          ...c.invariantReport,
          violationCount: 1,
          violations: [
            {
              invariant: "ELECTION_SAFETY",
              code: "DUAL_LEADER_IN_TERM",
              clusterId: c.clusterId,
              branchId: "trunk",
              message: "Synthetic test violation: two leaders in term 2",
              term: 2,
              timestampUs: 1000,
              eventSeq: 10
            }
          ]
        }
      }))
    };
    const violatedAssert = evaluateAssertions(violatedRun, [
      {
        id: "raft-safe",
        target: { kind: "CONSENSUS_INVARIANT", clusterId: "raft-cluster-1", check: "ZERO_VIOLATIONS" }
      }
    ]);
    expect(violatedAssert.evaluations[0]?.outcome).toBe("FAIL");
    expect(violatedAssert.evaluations[0]?.reasonCode).toBe("CONSENSUS_INVARIANT_VIOLATED");
    expect(violatedAssert.allPassed).toBe(false);

    // Replication invariant assertions on Lab 05
    const replRun = runLab("lab-05-repl-healthy-baseline");
    const replAssert = evaluateAssertions(replRun, [
      { id: "repl-zero-v", target: { kind: "REPLICATION_INVARIANT", check: "ZERO_VIOLATIONS" } },
      { id: "repl-zero-lost", target: { kind: "REPLICATION_INVARIANT", check: "ZERO_ACKED_WRITES_LOST" } },
      { id: "repl-zero-anom", target: { kind: "REPLICATION_INVARIANT", check: "ZERO_SESSION_ANOMALIES" } },
      { id: "repl-lag", target: { kind: "REPLICATION_INVARIANT", check: "MAX_OBSERVED_LAG_OPS" }, when: { op: "gte", value: 0 } }
    ]);
    expect(replAssert.allPassed).toBe(true);

    // Incomplete evidence fails closed to INCONCLUSIVE unless allowIncompleteEvidence: true
    const incompleteRun: SdkRunResultV1 = {
      ...consRun,
      consensusReports: consRun.consensusReports.map((c) => ({
        ...c,
        invariantReport: {
          ...c.invariantReport,
          incompleteEvidence: true,
          evidenceGaps: ["simulated_ring_eviction"]
        }
      }))
    };

    const strictIncomplete = evaluateAssertions(incompleteRun, [
      {
        id: "raft-safe",
        target: { kind: "CONSENSUS_INVARIANT", clusterId: "raft-cluster-1", check: "ZERO_VIOLATIONS" }
      }
    ]);
    expect(strictIncomplete.evaluations[0]?.outcome).toBe("INCONCLUSIVE");
    expect(strictIncomplete.allPassed).toBe(false);

    const optedInIncomplete = evaluateAssertions(incompleteRun, [
      {
        id: "raft-safe",
        target: {
          kind: "CONSENSUS_INVARIANT",
          clusterId: "raft-cluster-1",
          check: "ZERO_VIOLATIONS",
          allowIncompleteEvidence: true
        }
      }
    ]);
    expect(optedInIncomplete.evaluations[0]?.outcome).toBe("PASS");
    expect(optedInIncomplete.allPassed).toBe(true);

    // Aborted runs mark non-RUN_STATUS assertions INCONCLUSIVE while preserving onlyRunStatusAssertions
    const limitedSession = createSimulationSession({
      ...getLab("lab-01-healthy-three-tier")!.definition,
      limits: { maxSimulationEvents: 5 }
    });
    const abortedRun = limitedSession.runToCompletion();
    limitedSession.dispose();

    expect(abortedRun.termination.status).toBe("ABORTED_LIMIT_EXCEEDED");

    const statusOnly = evaluateAssertions(abortedRun, [
      {
        id: "expect-limit",
        target: { kind: "RUN_STATUS" },
        when: { op: "eq", value: "ABORTED_LIMIT_EXCEEDED" }
      }
    ]);
    expect(statusOnly.allPassed).toBe(true);
    expect(statusOnly.onlyRunStatusAssertions).toBe(true);

    const abortedMetric = evaluateAssertions(abortedRun, [
      {
        id: "completed-gt-0",
        target: { kind: "METRIC", metric: "completedRequests" },
        when: { op: "gt", value: 0 }
      }
    ]);
    expect(abortedMetric.evaluations[0]?.outcome).toBe("INCONCLUSIVE");
    expect(abortedMetric.evaluations[0]?.reasonCode).toBe("RUN_DID_NOT_COMPLETE_DETERMINISTICALLY");
    expect(abortedMetric.onlyRunStatusAssertions).toBe(false);
    expect(abortedMetric.allPassed).toBe(false);

    // Aborted runs keep non-RUN_STATUS rules INCONCLUSIVE even when failOnNotApplicable is false
    const abortedNaStillInconclusive = evaluateAssertions(
      abortedRun,
      [{ id: "na-repl", target: { kind: "REPLICATION_INVARIANT", check: "ZERO_VIOLATIONS" } }],
      { failOnNotApplicable: false }
    );
    expect(abortedNaStillInconclusive.evaluations[0]?.outcome).toBe("INCONCLUSIVE");
    expect(abortedNaStillInconclusive.allPassed).toBe(false);

    // Completed runs return NOT_APPLICABLE on absent subsystem and pass when failOnNotApplicable is false
    const completedThreeTier = runPartitionedThreeTier(200);
    const naOptOut = evaluateAssertions(
      completedThreeTier,
      [{ id: "na-repl", target: { kind: "REPLICATION_INVARIANT", check: "ZERO_VIOLATIONS" } }],
      { failOnNotApplicable: false }
    );
    expect(naOptOut.evaluations[0]?.outcome).toBe("NOT_APPLICABLE");
    expect(naOptOut.allPassed).toBe(true);
  });

  it("evaluates compare assertions across independent and counterfactual comparisons accurately", () => {
    const lab1 = getLab("lab-01-healthy-three-tier")!.definition;
    const fastCap = {
      ...lab1,
      termination: { ...lab1.termination, maxVirtualTimeMs: 1_500 }
    };
    const cmpReport = compareIndependentExperiments({
      baseline: fastCap,
      candidate: fastCap
    });

    const compareEval = evaluateCompareAssertions(
      cmpReport,
      [
        {
          id: "same-throughput",
          target: { kind: "COMPARE_DELTA", metric: "throughputRpsDelta" },
          when: { op: "eq", value: 0 }
        },
        {
          id: "no-fork-lineage-on-independent",
          target: { kind: "COMPARE_DELTA", metric: "firstDivergencePresent" },
          when: { op: "eq", value: true }
        }
      ],
      { failOnNotApplicable: false }
    );
    expect(compareEval.evaluations[0]?.outcome).toBe("PASS");
    expect(compareEval.evaluations[1]?.outcome).toBe("NOT_APPLICABLE");
    expect(compareEval.allPassed).toBe(true);

    // Counterfactual branch compare
    const replLab = getLab("lab-05-repl-healthy-baseline")!.definition;
    const session = createSimulationSession({
      ...replLab,
      termination: { ...replLab.termination, maxVirtualTimeMs: 1_500 }
    });
    try {
      session.step(20);
      const ckpt = session.captureCheckpoint({ label: "fork-pt", createdAtIso: "2026-01-01T00:00:00.000Z" });
      session.runToCompletion();
      const fork = session.forkBranch({
        fromCheckpointId: ckpt.checkpointId,
        name: "mutated",
        mutations: [
          {
            kind: "UPDATE_REPLICATION_POLICY",
            targetId: "primary-1",
            replicationMode: "SYNC_ALL",
            writeAckPolicy: "SYNC_ALL"
          }
        ],
        nowIso: "2026-01-01T00:00:01.000Z"
      });
      session.runToCompletion();
      const cfReport = session.compareBranches({ branchIdA: "trunk", branchIdB: fork.branch.branchId });

      const cfEval = evaluateCompareAssertions(cfReport, [
        {
          id: "durations-match",
          target: { kind: "COMPARE_DELTA", metric: "durationsMatch" },
          when: { op: "eq", value: true }
        },
        {
          id: "has-repl-delta",
          target: { kind: "COMPARE_DELTA", metric: "replicationWritesCommittedDelta" },
          when: { op: "lte", value: 10_000 }
        }
      ]);
      expect(cfEval.comparisonKind).toBe("COUNTERFACTUAL_BRANCH");
      expect(cfEval.allPassed).toBe(true);
    } finally {
      session.dispose();
    }
  });
});
