import { describe, expect, it } from "vitest";
import { ParadoxError, asSimTimeUs } from "@paradox/core";
import { EXPERIMENT_SCHEMA_VERSION, SUPPORTED_ENGINE_COMPATIBILITY, hydrateExperiment, type ExperimentDefinitionV1 } from "@paradox/schema";
import { computeTraceDigest } from "@paradox/trace";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  shouldTriggerAutoCheckpoint
} from "../src/index.js";

function sampleExperiment(): ExperimentDefinitionV1 {
  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    engineCompatibility: SUPPORTED_ENGINE_COMPATIBILITY,
    metadata: { id: "branch-exp-1", name: "Branch Core Test" },
    seed: "branch-seed-1",
    termination: { maxVirtualTimeMs: 1200, stopWhenIdle: true },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Client",
        position: { x: 0, y: 0 },
        config: {
          targetId: "lb-1",
          arrivalPattern: "poisson",
          rateRps: 25,
          requestTimeoutMs: 400,
          readRatio: 0.8
        }
      },
      {
        id: "lb-1",
        kind: "load_balancer",
        label: "LB",
        position: { x: 200, y: 0 },
        config: {
          targets: ["app-1"],
          routingPolicy: "round_robin",
          healthCheck: {
            enabled: true,
            intervalMs: 300,
            timeoutMs: 100,
            unhealthyThreshold: 2,
            healthyThreshold: 2
          },
          noHealthyBackendPolicy: "FAIL_FAST_503"
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App",
        position: { x: 400, y: 0 },
        config: {
          serviceTimeMs: 10,
          serviceJitterMs: 2,
          maxConcurrency: 4,
          maxQueueDepth: 8,
          downstreamTargetId: "db-1",
          downstreamTimeoutMs: 200
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "DB",
        position: { x: 600, y: 0 },
        config: {
          readLatencyMs: 8,
          writeLatencyMs: 20,
          maxConnections: 2,
          maxQueueDepth: 8
        }
      }
    ],
    links: [
      {
        id: "l-c-lb",
        sourceId: "client-1",
        targetId: "lb-1",
        forward: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-lb-app",
        sourceId: "lb-1",
        targetId: "app-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-app-db",
        sourceId: "app-1",
        targetId: "db-1",
        forward: { baseLatencyMs: 4, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 4, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [
      { id: "f-spike", atTimeMs: 400, type: "LINK_LATENCY_SPIKE", targetId: "l-app-db", direction: "FORWARD", addedLatencyMs: 30, durationMs: 250 }
    ],
    recordedCommands: []
  };
}

describe("@paradox/branching checkpoints, trace lineage, and branch isolation", () => {
  it("reproduces uninterrupted canonical hashes & stitched trace digests from immutable forked branches", () => {
    const exp = sampleExperiment();

    // Uninterrupted baseline run
    const full = hydrateExperiment(exp);
    const fullOut = full.engine.runToCompletion();
    const fullTraceDigest = computeTraceDigest(full.trace);
    const fullMetrics = full.metrics.getSummary(fullOut.virtualTimeUs);

    // Trunk workspace capturing manual checkpoint mid-run and forking unmutated branch
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);

    trunkSim.engine.initialize();
    for (let i = 0; i < 30; i++) {
      trunkSim.engine.step();
    }

    const cp1 = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL",
      label: "Mid-run cut"
    });
    const initialDigest = cp1.snapshotDigest;

    // Parent checkpoint snapshot is deeply frozen (immutable)
    expect(() => {
      (cp1.snapshot as { engineVersion: string }).engineVersion = "9.9.9";
    }).toThrow();

    // Continue trunk to completion
    trunkSim.engine.runToCompletion();
    const trunkSynced = branches.syncBranchProgress("trunk", trunkSim);

    // Fork unmutated branch from cp1 and run to completion
    const forked = branches.forkBranch({
      parentCheckpointId: cp1.checkpointId,
      name: "unmutated-clone"
    });
    const forkedOut = forked.sim.engine.runToCompletion();
    const branchSynced = branches.syncBranchProgress(forked.branch.branchId, forked.sim);

    expect(forkedOut.canonicalStateHash).toBe(fullOut.canonicalStateHash);
    expect(forkedOut.canonicalStateHash).toBe(trunkSynced.outcomeSummary?.canonicalStateHash);
    expect(forked.sim.metrics.getSummary(forkedOut.virtualTimeUs)).toEqual(fullMetrics);

    // Stitched trace digest for trunk & forked branch both equal uninterrupted trace digest bit-for-bit
    const trunkMaterialized = lineage.materializeBranchTrace({
      branch: trunkSynced,
      ancestryForkMarkers: branches.getForkBoundariesForBranch("trunk")
    });
    const branchMaterialized = lineage.materializeBranchTrace({
      branch: branchSynced,
      ancestryForkMarkers: branches.getForkBoundariesForBranch(forked.branch.branchId)
    });
    expect(trunkMaterialized.traceDigest).toBe(fullTraceDigest);
    expect(branchMaterialized.traceDigest).toBe(fullTraceDigest);

    // Parent checkpoint remained byte-identical after sibling fork & execution
    expect(ckpts.getCheckpoint(cp1.checkpointId)?.snapshotDigest).toBe(initialDigest);

    // Deleting branch frees ONLY child segments and leaves trunk trace prefix intact
    branches.deleteBranch(forked.branch.branchId);
    expect(
      lineage.materializeBranchTrace({
        branch: trunkSynced,
        ancestryForkMarkers: []
      }).traceDigest
    ).toBe(fullTraceDigest);
  });

  it("enforces FIFO auto-checkpoint eviction while protecting pinned, manual & fork-parent anchors", () => {
    const exp = sampleExperiment();
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage, {
      maxAutoCheckpointsPerBranch: 2,
      maxCheckpointsPerExperiment: 5
    });
    const branches = new BranchManager(ckpts, lineage);
    const { sim } = branches.initTrunkWorkspace(exp);
    sim.engine.initialize();

    const a1 = branches.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "AUTO" });
    sim.engine.step();
    const a2 = branches.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "AUTO" });
    // Fork off a2 so a2 becomes a protected fork-parent anchor even though kind === "AUTO"
    branches.forkBranch({ parentCheckpointId: a2.checkpointId, name: "child-off-auto" });
    sim.engine.step();
    const m1 = branches.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "MANUAL", label: "Pinned manual" });
    sim.engine.step();
    const a3 = branches.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "AUTO" });

    // a1 should have been FIFO evicted once a3 arrived while maxAuto=2, whereas a2 (referenced fork parent) and m1 remain
    expect(ckpts.getCheckpoint(a1.checkpointId)).toBeUndefined();
    expect(ckpts.getCheckpoint(a2.checkpointId)).toBeDefined();
    expect(ckpts.getCheckpoint(m1.checkpointId)).toBeDefined();
    expect(ckpts.getCheckpoint(a3.checkpointId)).toBeDefined();

    // Deleting a2 without cascade throws CHECKPOINT_HAS_CHILDREN
    expect(() =>
      branches.deleteCheckpointWithCascade(a2.checkpointId)
    ).toThrowError(ParadoxError);

    // Cascade delete succeeds cleanly and removes dependent child branch
    const cascadeRes = branches.deleteCheckpointWithCascade(a2.checkpointId, { cascade: true });
    expect(cascadeRes.deletedCheckpointIds).toContain(a2.checkpointId);
    expect(cascadeRes.deletedBranchIds).toHaveLength(1);
    expect(branches.listBranches(exp.metadata.id)).toHaveLength(1);
  });

  it("blocks resumable checkpointing & forking from nondeterministic aborted runs and triggers auto-checkpoint policies accurately", () => {
    const exp = sampleExperiment();
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim } = branches.initTrunkWorkspace(exp);
    sim.engine.initialize();
    sim.engine.step();
    sim.engine.abortNonDeterministic("ABORTED_USER_CANCEL", "user aborted");

    let err: unknown;
    try {
      branches.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "MANUAL" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ParadoxError);
    expect((err as ParadoxError).code).toBe("INVALID_STATE");

    // Verify policy evaluation semantics (OFF, ON_FAULT_INJECTION, INTERVAL_TIME, INTERVAL_EVENTS)
    expect(
      shouldTriggerAutoCheckpoint({
        policy: { mode: "OFF" },
        virtualTimeUs: asSimTimeUs(10_000_000),
        eventsProcessed: 1000,
        lastAutoTimeUs: asSimTimeUs(0),
        lastAutoEvents: 0,
        nextEventIsFault: true
      })
    ).toBe(false);

    expect(
      shouldTriggerAutoCheckpoint({
        policy: { mode: "ON_FAULT_INJECTION" },
        virtualTimeUs: asSimTimeUs(100_000),
        eventsProcessed: 5,
        lastAutoTimeUs: asSimTimeUs(0),
        lastAutoEvents: 0,
        nextEventIsFault: true
      })
    ).toBe(true);

    expect(
      shouldTriggerAutoCheckpoint({
        policy: { mode: "INTERVAL_TIME", everyVirtualMs: 500 },
        virtualTimeUs: asSimTimeUs(500_000),
        eventsProcessed: 12,
        lastAutoTimeUs: asSimTimeUs(0),
        lastAutoEvents: 0
      })
    ).toBe(true);

    expect(
      shouldTriggerAutoCheckpoint({
        policy: { mode: "INTERVAL_EVENTS", everyEvents: 100 },
        virtualTimeUs: asSimTimeUs(10_000),
        eventsProcessed: 200,
        lastAutoTimeUs: asSimTimeUs(0),
        lastAutoEvents: 100
      })
    ).toBe(true);
  });
});
