#!/usr/bin/env node
// Demonstrates zero-eval 5-state assertion outcomes: PASS, FAIL, INCONCLUSIVE, and NOT_APPLICABLE.
import assert from "node:assert/strict";
import { stdout } from "node:process";
import {
  evaluateAssertions,
  runExperiment,
  validateAssertions
} from "../packages/sdk/dist/index.js";
import { getLab, runLab } from "../packages/sdk/dist/labs.js";

// 1. PASS & FAIL on completed Raft cluster
const consensusResult = runLab("20-cons-healthy-consensus");
const assertions = [
  {
    id: "consensus-safe",
    target: { kind: "CONSENSUS_INVARIANT", clusterId: "raft-cluster-1", check: "ZERO_VIOLATIONS" }
  },
  {
    id: "missing-cluster-fails",
    target: { kind: "CONSENSUS_INVARIANT", clusterId: "nonexistent-cluster", check: "ZERO_VIOLATIONS" }
  }
];
const validated = validateAssertions(assertions);
assert.equal(validated.length, 2);

const strictReport = evaluateAssertions(consensusResult, assertions, { failOnNotApplicable: true });
assert.equal(strictReport.evaluations[0].outcome, "PASS");
assert.equal(strictReport.evaluations[1].outcome, "FAIL");
assert.equal(strictReport.allPassed, false);

// 2. Wildcard clusterId on a non-consensus topology -> NOT_APPLICABLE
const coreResult = runLab("lab-01-healthy-three-tier");
const wildcardReport = evaluateAssertions(
  coreResult,
  [
    {
      id: "wildcard-raft-only",
      target: { kind: "CONSENSUS_INVARIANT", clusterId: "*", check: "ZERO_VIOLATIONS" }
    }
  ],
  { failOnNotApplicable: false }
);
assert.equal(wildcardReport.evaluations[0].outcome, "NOT_APPLICABLE");

// 3. Aborted simulation cannot produce false-positive PASS -> INCONCLUSIVE
const cancelledSignal = { aborted: true, reason: "User cancelled pre-execution" };
const cancelledResult = runExperiment(getLab("lab-01-healthy-three-tier").definition, {
  signal: cancelledSignal
});
assert.equal(cancelledResult.termination.status, "ABORTED_USER_CANCEL");

const cancelledEval = evaluateAssertions(cancelledResult, [
  {
    id: "throughput-cannot-pass-aborted",
    target: { kind: "METRIC", metric: "completedRequests" },
    when: { op: "gte", value: 0 }
  }
]);
assert.equal(cancelledEval.evaluations[0].outcome, "INCONCLUSIVE");
assert.equal(cancelledEval.allPassed, false);

stdout.write(
  `${JSON.stringify(
    {
      example: "06-declarative-assertions",
      consensusOutcomes: strictReport.evaluations.map((e) => ({ id: e.id, outcome: e.outcome })),
      wildcardCoreOutcome: wildcardReport.evaluations[0].outcome,
      cancelledRunOutcome: cancelledEval.evaluations[0].outcome
    },
    null,
    2
  )}\n`
);
