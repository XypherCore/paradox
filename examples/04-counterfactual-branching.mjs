#!/usr/bin/env node
// Counterfactual branching from an immutable checkpoint vs independent experiment comparison.
import assert from "node:assert/strict";
import { stdout } from "node:process";
import {
  compareIndependentExperiments,
  createSimulationSession
} from "../packages/sdk/dist/index.js";
import { getLab } from "../packages/sdk/dist/labs.js";

const lab = getLab("lab-02-db-saturation-cascade");
assert.ok(lab);

const session = createSimulationSession(lab.definition);
let branchComparison;
try {
  session.step(40);
  const preSaturationCkpt = session.captureCheckpoint({
    label: "Before DB saturation cascade",
    pinned: true
  });

  const trunkResult = session.runToCompletion();
  assert.equal(trunkResult.termination.status, "COMPLETED_BY_CONDITION");

  const forked = session.forkBranch({
    fromCheckpointId: preSaturationCkpt.checkpointId,
    name: "scale-db-connections",
    mutations: [
      {
        kind: "UPDATE_NODE_CAPACITY",
        targetId: "db-1",
        maxConnections: 16,
        maxQueueDepth: 64
      }
    ]
  });

  const childResult = forked ? session.runToCompletion() : null;
  assert.ok(childResult);
  assert.equal(childResult.termination.status, "COMPLETED_BY_CONDITION");

  branchComparison = await session.compareBranchesAsync({
    branchIdA: "trunk",
    branchIdB: forked.branch.branchId,
    windowMode: "SHARED_HORIZON"
  });
} finally {
  session.dispose();
}

assert.ok(branchComparison.lcaCheckpointId, "Counterfactual branch comparison must share an LCA checkpoint");

// Contrast with comparing two independent seeded variants (never fabricates LCA ancestry)
const altExperiment = JSON.parse(JSON.stringify(lab.definition));
altExperiment.seed = "independent-comparison-seed";
const independentComparison = compareIndependentExperiments({
  baseline: lab.definition,
  candidate: altExperiment
});
assert.equal(independentComparison.comparisonKind, "INDEPENDENT_EXPERIMENTS");
assert.equal(independentComparison.lcaCheckpointId, null);

stdout.write(
  `${JSON.stringify(
    {
      example: "04-counterfactual-branching",
      counterfactual: {
        lcaCheckpointId: branchComparison.lcaCheckpointId,
        completedRequestsDelta: branchComparison.deltas.completedRequestsDelta,
        failedRequestsDelta: branchComparison.deltas.failedRequestsDelta,
        firstDivergenceAtUs: branchComparison.firstOperationalDivergence?.virtualTimeUs ?? null
      },
      independent: {
        comparisonKind: independentComparison.comparisonKind,
        lcaCheckpointId: independentComparison.lcaCheckpointId,
        completedRequestsDelta: independentComparison.deltas.completedRequestsDelta
      }
    },
    null,
    2
  )}\n`
);
