#!/usr/bin/env node
// Sequential multi-seed Raft consensus batch sweep with aggregate safety & progress assertions.
import assert from "node:assert/strict";
import { stdout } from "node:process";
import { runLabBatchAsync } from "../packages/sdk/dist/labs.js";

const batchSpec = {
  batchSchemaVersion: "1.0.0",
  name: "Multi-Seed Raft Election Safety & Commit Progress",
  source: { kind: "LAB", labId: "20-cons-healthy-consensus" },
  seedSpec: { mode: "RANGE", startSeed: 500, count: 4, step: 1 },
  sweepAxes: [
    {
      kind: "CONSENSUS_ELECTION_TIMEOUT_MS",
      clusterId: "raft-cluster-1",
      minValues: [90, 120],
      maxValues: [155, 200]
    }
  ],
  runLimits: {
    maxVirtualTimeMs: 2_200,
    maxRunsPerBatch: 8,
    maxTotalEventsPerBatch: 500_000,
    traceOverflowPolicy: "RING_BUFFER"
  },
  failFast: true,
  failOnNotApplicable: true,
  assertions: [
    {
      id: "deterministic-completion",
      target: { kind: "RUN_STATUS" },
      when: { op: "eq", value: "COMPLETED_BY_CONDITION" }
    },
    {
      id: "zero-raft-safety-violations",
      target: { kind: "CONSENSUS_INVARIANT", clusterId: "raft-cluster-1", check: "ZERO_VIOLATIONS" }
    },
    {
      id: "committed-progress",
      target: { kind: "METRIC", metric: "consensusCommittedEntries" },
      when: { op: "gt", value: 0 }
    }
  ],
  aggregateAssertions: [
    {
      id: "all-runs-zero-violations",
      scope: "ALL_RUNS",
      target: { kind: "CONSENSUS_INVARIANT", clusterId: "raft-cluster-1", check: "ZERO_VIOLATIONS" },
      comparator: { op: "eq", value: true },
      minCompletedRunsFraction: 1
    },
    {
      id: "pass-rate-commit-progress",
      scope: "PASS_RATE",
      target: { kind: "METRIC", metric: "consensusCommittedEntries" },
      perRunComparator: { op: "gt", value: 0 },
      comparator: { op: "gte", value: 1 },
      minCompletedRunsFraction: 1
    }
  ]
};

const report = await runLabBatchAsync(batchSpec, {
  maxSliceEvents: 1_000,
  maxSliceWallMs: 8
});

assert.equal(report.status, "COMPLETED");
assert.equal(report.scheduledRunCount, 8);
assert.equal(report.completedRunCount, 8);
assert.equal(report.overallAssertionsPassed, true);

stdout.write(
  `${JSON.stringify(
    {
      example: "05-consensus-batch-sweep",
      status: report.status,
      completedRuns: `${String(report.completedRunCount)}/${String(report.scheduledRunCount)}`,
      totalEventsExecuted: report.totalEventsExecuted,
      overallAssertionsPassed: report.overallAssertionsPassed,
      batchDigest: report.batchDigest
    },
    null,
    2
  )}\n`
);
