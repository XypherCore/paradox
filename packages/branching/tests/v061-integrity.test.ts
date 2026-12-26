import { TraceStore, computeStitchedTraceDigest } from "@paradox/trace";
import { LAB_HEALTHY_THREE_TIER } from "../../labs/src/scenarios/01-healthy-three-tier.js";
import { describe, expect, it } from "vitest";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  compareBranches,
  verifyAndRestoreSnapshotV2
} from "../src/index.js";

describe("v0.6.1 core/trace/branching integrity regressions (D-02, D-03, D-04, D-08, D-09, D-10)", () => {
  it("D-02: forking a 1.0.0 experiment with UPDATE_RETRY_POLICY auto-upgrades kernel schema & registers ResilienceMonitor cleanly so BRANCH_BASE restores", () => {
    const lab01 = LAB_HEALTHY_THREE_TIER.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim } = branches.initTrunkWorkspace(lab01);
    sim.engine.initialize();
    for (let i = 0; i < 10; i++) sim.engine.step();

    const trunkCkpt = branches.recordCheckpointOnBranch({
      branchId: "trunk",
      sim,
      effectiveConfig: lab01,
      kind: "MANUAL"
    });
    const clientNode = lab01.nodes.find((n) => n.kind === "client")!;
    const forked = branches.forkBranch({
      parentCheckpointId: trunkCkpt.checkpointId,
      name: "retry-upgrade",
      mutations: [
        {
          kind: "UPDATE_RETRY_POLICY",
          targetId: clientNode.id,
          retryPolicy: {
            maxAttempts: 2,
            backoffStrategy: "FIXED",
            baseBackoffMs: 20,
            maxBackoffMs: 100,
            jitterMode: "NONE"
          }
        }
      ]
    });

    expect(forked.baseCheckpoint.snapshot.experimentSchemaVersion).toBe("1.2.0");
    expect(forked.baseCheckpoint.snapshot.kernelSnapshot.experimentSchemaVersion).toBe("1.2.0");
    const restored = verifyAndRestoreSnapshotV2(forked.baseCheckpoint.snapshot);
    expect(restored.engine.experimentSchemaVersion).toBe("1.2.0");
  });

  it("D-03: 4-level branch tree preserves grandparent and great-grandparent mutations on recordCheckpointOnBranch", () => {
    const lab01 = LAB_HEALTHY_THREE_TIER.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim } = branches.initTrunkWorkspace(lab01);
    sim.engine.initialize();
    for (let i = 0; i < 5; i++) sim.engine.step();

    const c0 = branches.recordCheckpointOnBranch({
      branchId: "trunk",
      sim,
      effectiveConfig: lab01,
      kind: "MANUAL"
    });
    const appId = lab01.nodes.find((n) => n.kind === "app_server")!.id;
    const dbId = lab01.nodes.find((n) => n.kind === "database")!.id;

    const f1 = branches.forkBranch({
      parentCheckpointId: c0.checkpointId,
      name: "b1",
      mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: appId, maxConcurrency: 12 }]
    });
    const f2 = branches.forkBranch({
      parentCheckpointId: f1.baseCheckpoint.checkpointId,
      name: "b2",
      mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: dbId, maxConnections: 8 }]
    });
    const f3 = branches.forkBranch({
      parentCheckpointId: f2.baseCheckpoint.checkpointId,
      name: "b3",
      mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: appId, maxQueueDepth: 200 }]
    });

    const c3Manual = branches.recordCheckpointOnBranch({
      branchId: f3.branch.branchId,
      sim: f3.sim,
      effectiveConfig: f3.baseCheckpoint.snapshot.effectiveConfig,
      kind: "MANUAL"
    });

    expect(c3Manual.snapshot.branchMutationsApplied).toHaveLength(3);
    expect(branches.collectAncestryMutations(f3.branch.branchId)).toHaveLength(3);
  });

  it("D-04: TraceStore.restoreAnchor is idempotent across repeated getAnchor calls", () => {
    const ts = new TraceStore({ maxTraceEvents: 100, overflowPolicy: "RING_BUFFER" });
    ts.record({
      virtualTimeUs: 1000 as never,
      seq: 1,
      eventId: "e1",
      causalParentEventId: null,
      type: "NODE_START",
      componentId: "n1"
    });
    const a1 = ts.getAnchor();
    ts.restoreAnchor(a1);
    const a2 = ts.getAnchor();
    expect(a2.tracePrefixDigest).toBe(a1.tracePrefixDigest);

    // Mixing a new event after restore advances the digest normally
    ts.record({
      virtualTimeUs: 2000 as never,
      seq: 2,
      eventId: "e2",
      causalParentEventId: null,
      type: "NODE_STOP",
      componentId: "n1"
    });
    expect(ts.getAnchor().tracePrefixDigest).not.toBe(a1.tracePrefixDigest);
  });

  it("D-08: collectRawBranchTrace & computeStitchedTraceDigest preserve ancestor truncation metadata", () => {
    const lineage = new TraceLineageStore();
    const ts = new TraceStore({ maxTraceEvents: 1, overflowPolicy: "RING_BUFFER" });
    ts.record({ virtualTimeUs: 100 as never, seq: 1, eventId: "e1", causalParentEventId: null, type: "T", componentId: "c1" });
    ts.record({ virtualTimeUs: 200 as never, seq: 2, eventId: "e2", causalParentEventId: null, type: "T", componentId: "c1" });
    const seg = lineage.sealSegmentFromStore({
      experimentId: "exp",
      branchId: "trunk",
      traceStore: ts,
      fromSeqInclusive: 1,
      toSeqInclusive: 2
    });
    expect(seg).not.toBeNull();
    const child = {
      branchId: "child",
      experimentId: "exp",
      name: "child",
      parentBranchId: "trunk",
      forkCheckpointId: "ck",
      forkVirtualTimeUs: 200 as never,
      forkAfterSeq: 2,
      forkTraceSeq: 2,
      appliedMutations: [],
      ancestorTraceSegmentIds: [seg!.segmentId],
      branchTraceSegmentIds: [],
      headCheckpointId: null,
      status: "IDLE" as const,
      lastVirtualTimeUs: 200 as never,
      lastEventsProcessed: 0,
      createdAtIso: "2026-01-01T00:00:00.000Z"
    };
    const collected = lineage.collectRawBranchTrace({ branch: child, ancestryForkMarkers: [] });
    expect(collected.traceTruncated).toBe(true);
    expect(collected.truncatedCount).toBe(1);

    const delta = new TraceStore({ maxTraceEvents: 10, overflowPolicy: "RING_BUFFER" });
    const dWithTrunc = computeStitchedTraceDigest(seg!.events, delta, {
      prefixTruncated: true,
      prefixTruncatedCount: 1
    });
    const dNoTrunc = computeStitchedTraceDigest(seg!.events, delta);
    expect(dWithTrunc).not.toBe(dNoTrunc);
  });

  it("D-09: comparison tracesIdenticalPostFork is false when event payload details diverge", () => {
    const lab01 = LAB_HEALTHY_THREE_TIER.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim } = branches.initTrunkWorkspace(lab01);
    sim.engine.initialize();
    sim.engine.step();
    const c0 = branches.recordCheckpointOnBranch({ branchId: "trunk", sim, effectiveConfig: lab01, kind: "MANUAL" });
    const fA = branches.forkBranch({ parentCheckpointId: c0.checkpointId, name: "a", mutations: [] });
    const fB = branches.forkBranch({ parentCheckpointId: c0.checkpointId, name: "b", mutations: [] });

    // Record identical header tuple with different payload details after fork
    fA.sim.trace.record({
      virtualTimeUs: 5000 as never, seq: 99, eventId: "x", causalParentEventId: null, type: "CUSTOM", componentId: "n1", details: { val: 1 }
    });
    fB.sim.trace.record({
      virtualTimeUs: 5000 as never, seq: 99, eventId: "x", causalParentEventId: null, type: "CUSTOM", componentId: "n1", details: { val: 2 }
    });
    branches.syncBranchProgress(fA.branch.branchId, fA.sim);
    branches.syncBranchProgress(fB.branch.branchId, fB.sim);

    const report = compareBranches({
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      branchIdA: fA.branch.branchId,
      branchIdB: fB.branch.branchId,
      windowMode: "FULL_RUN",
      liveSimsByBranchId: new Map([
        [fA.branch.branchId, fA.sim],
        [fB.branch.branchId, fB.sim]
      ]),
      configsByBranchId: new Map([
        [fA.branch.branchId, fA.baseCheckpoint.snapshot.effectiveConfig],
        [fB.branch.branchId, fB.baseCheckpoint.snapshot.effectiveConfig]
      ])
    });
    expect(report.tracesIdenticalPostFork).toBe(false);
  });

  it("D-10: BranchManager.loadWorkspaceBundle preserves existing workspace when bundle load fails", () => {
    const lab01 = LAB_HEALTHY_THREE_TIER.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    branches.initTrunkWorkspace(lab01);
    expect(branches.listBranches()).toHaveLength(1);

    expect(() =>
      branches.loadWorkspaceBundle({
        bundleVersion: "2.0.0",
        exportedAtIso: "2026-01-01T00:00:00.000Z",
        baseExperiment: lab01,
        checkpoints: [{ checkpointId: "bad", experimentId: "exp" } as never],
        branches: [],
        traceSegments: []
      })
    ).toThrow();
    expect(branches.listBranches()).toHaveLength(1);
  });
});
