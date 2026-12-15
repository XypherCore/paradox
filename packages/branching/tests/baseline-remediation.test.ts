import { describe, expect, it } from "vitest";
import { ParadoxError, msToUs } from "@paradox/core";
import { LAB_CONS_COUNTERFACTUAL_COMPARISON } from "../../labs/src/scenarios/29-cons-counterfactual-comparison.js";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  createBranchComparisonSession,
  verifyAndRestoreSnapshotV2
} from "../src/index.js";

function setupLab29BranchTree() {
  const def = LAB_CONS_COUNTERFACTUAL_COMPARISON.definition;
  const lineage = new TraceLineageStore();
  const ckptMgr = new CheckpointManager(lineage);
  const branchMgr = new BranchManager(ckptMgr, lineage);
  const { sim } = branchMgr.initTrunkWorkspace(def);

  sim.engine.initialize();
  const targetUs = msToUs(600);
  while (sim.engine.getVirtualTimeUs() < targetUs) {
    const nextTs = sim.engine.peekNextEventTimestampUs();
    if (nextTs === undefined || nextTs > targetUs) break;
    if (!sim.engine.step().executed) break;
  }
  const preFork = branchMgr.recordCheckpointOnBranch({
    sim,
    branchId: "trunk",
    effectiveConfig: def,
    kind: "MANUAL",
    label: "pre-fork"
  });

  sim.engine.runToCompletion();
  branchMgr.syncBranchProgress("trunk", sim);

  const forked = branchMgr.forkBranch({
    parentCheckpointId: preFork.checkpointId,
    name: "faster-recovery",
    mutations: [
      {
        kind: "UPDATE_CONSENSUS_CONFIG",
        targetId: "raft-1",
        applyToCluster: true,
        heartbeatIntervalMs: 12,
        electionTimeoutMinMs: 55,
        electionTimeoutMaxMs: 95
      }
    ]
  });
  forked.sim.engine.runToCompletion();
  branchMgr.syncBranchProgress(forked.branch.branchId, forked.sim);

  return { def, branchMgr, ckptMgr, lineage, branchBId: forked.branch.branchId };
}

describe("@paradox/branching P6.0 baseline remediation regressions", () => {
  it("yields cleanly before buildFinalReport when cooperative budget expires and rejects finite budget without nowMs (B2)", () => {
    const setup = setupLab29BranchTree();
    const session = createBranchComparisonSession({
      baseExperiment: setup.def,
      branchManager: setup.branchMgr,
      checkpointManager: setup.ckptMgr,
      traceLineage: setup.lineage,
      branchIdA: "trunk",
      branchIdB: setup.branchBId,
      windowMode: "SHARED_HORIZON"
    });

    // Calling stepSlice(8) with finite budget and omitted nowMs silently ran unbudgeted before P6.0
    expect(() => session.stepSlice(8)).toThrowError(ParadoxError);

    // Synthetic monotonic clock advances 5 ms per read; budget=8 allows ~1-2 chunks per slice so all stages
    // (REPLAYING, DIGESTING, ANALYZING, and DONE pre-report yield) complete well within 2,000 slices.
    let ticks = 0;
    const synthClock = (): number => {
      ticks += 5;
      return ticks;
    };

    let slices = 0;
    let sawPreDoneYield = false;
    let res = session.stepSlice(8, synthClock);
    slices += 1;
    while (!res.done && slices < 2_000) {
      if (res.progressFraction === 0.99) {
        sawPreDoneYield = true;
      }
      res = session.stepSlice(8, synthClock);
      slices += 1;
    }

    expect(res.done).toBe(true);
    expect(res.report).toBeDefined();
    expect(sawPreDoneYield).toBe(true);
    expect(slices).toBeGreaterThanOrEqual(7);
  });

  it("executes Lab 29 counterfactual comparison across >= 2 cooperative slices with real performance clock (B2 Addendum)", () => {
    const setup = setupLab29BranchTree();
    const session = createBranchComparisonSession({
      baseExperiment: setup.def,
      branchManager: setup.branchMgr,
      checkpointManager: setup.ckptMgr,
      traceLineage: setup.lineage,
      branchIdA: "trunk",
      branchIdB: setup.branchBId,
      windowMode: "SHARED_HORIZON"
    });

    const nowFn = (): number =>
      (globalThis as { performance?: { now(): number } }).performance?.now() ?? Date.now();
    let slices = 0;
    let res = session.stepSlice(8, nowFn);
    slices += 1;
    while (!res.done) {
      res = session.stepSlice(8, nowFn);
      slices += 1;
    }
    expect(res.done).toBe(true);
    expect(slices).toBeGreaterThanOrEqual(2);
    expect(res.report?.consensus?.deltas).toBeDefined();
  });

  it("rejects v0.5.0 snapshots with INCOMPATIBLE_SNAPSHOT_VERSION on 0.6.0 engine (UQ-025 / DEC-018)", () => {
    const setup = setupLab29BranchTree();
    const trunk = setup.branchMgr.getBranch("trunk")!;
    const ckpt = setup.ckptMgr.getCheckpoint(trunk.headCheckpointId!)!;
    const v050Snapshot = {
      ...ckpt.snapshot,
      engineVersion: "0.5.0",
      kernelSnapshot: {
        ...ckpt.snapshot.kernelSnapshot,
        engineVersion: "0.5.0"
      }
    };
    try {
      verifyAndRestoreSnapshotV2(v050Snapshot);
      expect.unreachable("Expected INCOMPATIBLE_SNAPSHOT_VERSION");
    } catch (err) {
      expect(err).toBeInstanceOf(ParadoxError);
      expect((err as ParadoxError).code).toBe("INCOMPATIBLE_SNAPSHOT_VERSION");
    }
  });
});
