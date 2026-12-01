import { describe, expect, it } from "vitest";
import { msToUs } from "@paradox/core";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  compareBranches
} from "@paradox/branching";
import {
  LAB_DB_SATURATION_CASCADE,
  LAB_DIRECTIONAL_PARTITION,
  LAB_NODE_CRASH_FAILOVER
} from "../src/index.js";

describe("@paradox/labs counterfactual branching & comparison scenarios", () => {
  it("02-db-saturation-cascade: scaling db-1 maxConnections eliminates 503 backpressure cascade vs trunk", () => {
    const exp = LAB_DB_SATURATION_CASCADE.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);
    trunkSim.engine.initialize();

    while (trunkSim.engine.getVirtualTimeUs() < msToUs(1800)) {
      if (!trunkSim.engine.step().executed) break;
    }
    const ckpt = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL",
      label: "Pre-spike @ 1800ms"
    });
    trunkSim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", trunkSim);

    const mitigated = branches.forkBranch({
      parentCheckpointId: ckpt.checkpointId,
      name: "scale-db-connections",
      mutations: [
        { kind: "UPDATE_NODE_CAPACITY", targetId: "db-1", maxConnections: 16, maxQueueDepth: 64 },
        { kind: "UPDATE_NODE_CAPACITY", targetId: "app-1", maxConcurrency: 24, maxQueueDepth: 64 }
      ]
    });
    mitigated.sim.engine.runToCompletion();
    branches.syncBranchProgress(mitigated.branch.branchId, mitigated.sim);

    const cmp = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: mitigated.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON"
    });

    expect(cmp.windowBounds.durationsMatch).toBe(true);
    expect(cmp.deltas.failedRequestsDelta).toBeLessThan(0);
    expect(cmp.deltas.completedRequestsDelta).toBeGreaterThan(0);
    expect(cmp.firstDivergence).not.toBeNull();
  });

  it("03-node-crash-failover: canceling app-1 scheduled crash eliminates component downtime", () => {
    const exp = LAB_NODE_CRASH_FAILOVER.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);
    trunkSim.engine.initialize();

    while (trunkSim.engine.getVirtualTimeUs() < msToUs(2000)) {
      if (!trunkSim.engine.step().executed) break;
    }
    const ckpt = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL"
    });
    trunkSim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", trunkSim);

    const noCrash = branches.forkBranch({
      parentCheckpointId: ckpt.checkpointId,
      name: "prevent-crash",
      mutations: [
        { kind: "REMOVE_FUTURE_FAULT", faultId: "fault-crash-app1" },
        { kind: "REMOVE_FUTURE_FAULT", faultId: "fault-recover-app1" }
      ]
    });
    noCrash.sim.engine.runToCompletion();
    branches.syncBranchProgress(noCrash.branch.branchId, noCrash.sim);

    const cmp = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: noCrash.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "FULL_RUN"
    });

    const app1Delta = cmp.deltas.componentDeltas.find((c) => c.componentId === "app-1");
    expect(app1Delta?.downtimeMsA).toBeGreaterThan(0);
    expect(app1Delta?.downtimeMsB).toBe(0);
    expect(app1Delta?.downtimeMsDelta).toBeLessThan(0);
  });

  it("04-network-partition-directional: healing/preventing reverse link cut avoids timeout bursts", () => {
    const exp = LAB_DIRECTIONAL_PARTITION.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);
    trunkSim.engine.initialize();

    while (trunkSim.engine.getVirtualTimeUs() < msToUs(1500)) {
      if (!trunkSim.engine.step().executed) break;
    }
    const ckpt = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL"
    });
    trunkSim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", trunkSim);

    const spared = branches.forkBranch({
      parentCheckpointId: ckpt.checkpointId,
      name: "skip-reverse-cut",
      mutations: [
        { kind: "REMOVE_FUTURE_FAULT", faultId: "fault-rev-cut" },
        { kind: "REMOVE_FUTURE_FAULT", faultId: "fault-rev-heal" }
      ]
    });
    spared.sim.engine.runToCompletion();
    branches.syncBranchProgress(spared.branch.branchId, spared.sim);

    const cmp = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: spared.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON"
    });

    expect(cmp.deltas.failedRequestsDelta).toBeLessThan(0);
    const timeoutDelta = cmp.deltas.failureReasons.find((r) => r.reason === "FAILED_TIMEOUT");
    expect(timeoutDelta?.delta).toBeLessThan(0);
    expect(cmp.firstOperationalDivergence).not.toBeNull();
    expect(cmp.firstOperationalDivergence?.eventA?.type).toBeDefined();
  });
});
