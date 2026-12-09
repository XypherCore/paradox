import { describe, expect, it } from "vitest";
import { ParadoxError, deepCloneJson, msToUs } from "@paradox/core";
import { EXPERIMENT_SCHEMA_VERSION, SUPPORTED_ENGINE_COMPATIBILITY, type ExperimentDefinitionV1 } from "@paradox/schema";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  compareBranches,
  createBranchComparisonSession,
  exportBranchAsExperimentV1
} from "../src/index.js";

function makeMultiNodeExperiment(): ExperimentDefinitionV1 {
  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    engineCompatibility: SUPPORTED_ENGINE_COMPATIBILITY,
    metadata: {
      id: "mut-exp-1",
      name: "Branch Mutation Test"
    },
    seed: "seed-p23",
    termination: {
      maxVirtualTimeMs: 1200,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Client",
        position: { x: 0, y: 100 },
        config: {
          targetId: "lb-1",
          arrivalPattern: "finite_batch",
          rateRps: 50,
          maxRequests: 25,
          requestTimeoutMs: 250,
          readRatio: 0.75
        }
      },
      {
        id: "lb-1",
        kind: "load_balancer",
        label: "LB",
        position: { x: 200, y: 100 },
        config: {
          targets: ["app-1", "app-2"],
          routingPolicy: "round_robin",
          healthCheck: {
            enabled: true,
            intervalMs: 150,
            timeoutMs: 60,
            unhealthyThreshold: 2,
            healthyThreshold: 1
          },
          noHealthyBackendPolicy: "FAIL_FAST_503"
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App 1",
        position: { x: 420, y: 40 },
        config: {
          serviceTimeMs: 18,
          serviceJitterMs: 2,
          maxConcurrency: 2,
          maxQueueDepth: 8,
          downstreamTargetId: "db-1",
          downstreamTimeoutMs: 200
        }
      },
      {
        id: "app-2",
        kind: "app_server",
        label: "App 2",
        position: { x: 420, y: 160 },
        config: {
          serviceTimeMs: 18,
          serviceJitterMs: 2,
          maxConcurrency: 2,
          maxQueueDepth: 8,
          downstreamTargetId: "db-1",
          downstreamTimeoutMs: 200
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Primary DB",
        position: { x: 640, y: 100 },
        config: {
          readLatencyMs: 25,
          writeLatencyMs: 40,
          latencyJitterMs: 2,
          maxConnections: 1,
          maxQueueDepth: 16
        }
      }
    ],
    links: [
      {
        id: "l-c-lb",
        sourceId: "client-1",
        targetId: "lb-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-lb-app1",
        sourceId: "lb-1",
        targetId: "app-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-lb-app2",
        sourceId: "lb-1",
        targetId: "app-2",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-app1-db",
        sourceId: "app-1",
        targetId: "db-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-app2-db",
        sourceId: "app-2",
        targetId: "db-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [
      {
        id: "f-future-spike",
        atTimeMs: 400,
        type: "LINK_LATENCY_SPIKE",
        targetId: "l-app1-db",
        direction: "FORWARD",
        addedLatencyMs: 80,
        durationMs: 300
      }
    ],
    recordedCommands: []
  };
}

describe("@paradox/branching explicit mutations and comparative analytics", () => {
  it("applies capacity scale-up FIFO admission, non-destructive scale-down, processing, LB, workload & link mutations", () => {
    const exp = makeMultiNodeExperiment();
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);
    trunkSim.engine.initialize();

    // Advance into saturated DB queue around 220ms
    while (trunkSim.engine.getVirtualTimeUs() < msToUs(220)) {
      if (!trunkSim.engine.step().executed) break;
    }
    const forkCkpt = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL",
      label: "Before DB scale-up"
    });
    trunkSim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", trunkSim);

    // Fork 1: scale DB up, speed up DB reads, change LB health check interval, expand client batch, tighten link latency
    const scaled = branches.forkBranch({
      parentCheckpointId: forkCkpt.checkpointId,
      name: "scale-up-and-tune",
      mutations: [
        { kind: "UPDATE_NODE_CAPACITY", targetId: "db-1", maxConnections: 6, maxQueueDepth: 32 },
        { kind: "UPDATE_NODE_PROCESSING", targetId: "db-1", readLatencyMs: 6, writeLatencyMs: 12 },
        {
          kind: "UPDATE_LB_CONFIG",
          targetId: "lb-1",
          healthCheck: { enabled: true, intervalMs: 100, timeoutMs: 40, unhealthyThreshold: 2, healthyThreshold: 1 }
        },
        { kind: "UPDATE_WORKLOAD_CONFIG", targetId: "client-1", rateRps: 75, maxRequests: 35, readRatio: 0.9 },
        { kind: "UPDATE_LINK_PARAMS", targetId: "l-app1-db", direction: "BOTH", baseLatencyMs: 1 },
        {
          kind: "MODIFY_FUTURE_FAULT",
          faultId: "f-future-spike",
          fault: {
            id: "f-future-spike",
            atTimeMs: 450,
            type: "LINK_LATENCY_SPIKE",
            targetId: "l-app1-db",
            direction: "FORWARD",
            addedLatencyMs: 5,
            durationMs: 100
          }
        }
      ]
    });

    // If DB had queued items at fork, scale-up immediately admitted FIFO waiters at fork time.
    expect(scaled.sim.metrics.getSummary(scaled.sim.engine.getVirtualTimeUs()).components["db-1"]?.maxConcurrency).toBe(6);
    scaled.sim.engine.runToCompletion();
    branches.syncBranchProgress(scaled.branch.branchId, scaled.sim);

    const exported = exportBranchAsExperimentV1({
      effectiveConfig: scaled.baseCheckpoint.snapshot.effectiveConfig,
      branchName: scaled.branch.name
    });
    expect(exported.nodes.find((n) => n.id === "db-1")?.config).toMatchObject({ maxConnections: 6, readLatencyMs: 6 });

    // Fork 2: non-destructive scale-down on app-1 from 2 -> 1 while requests active
    const scaledDown = branches.forkBranch({
      parentCheckpointId: forkCkpt.checkpointId,
      name: "scale-down",
      mutations: [
        { kind: "UPDATE_NODE_CAPACITY", targetId: "app-1", maxConcurrency: 1, maxQueueDepth: 4 },
        { kind: "UPDATE_NODE_PROCESSING", targetId: "app-1", serviceTimeMs: 25, serviceJitterMs: 1 },
        {
          kind: "ADD_FUTURE_FAULT",
          fault: { id: "f-loss", atTimeMs: 500, type: "LINK_PACKET_LOSS", targetId: "l-lb-app1", direction: "FORWARD", packetLossRate: 0.25, durationMs: 150 }
        },
        { kind: "REMOVE_FUTURE_FAULT", faultId: "f-future-spike" }
      ]
    });
    const outDown = scaledDown.sim.engine.runToCompletion();
    expect(outDown.status).toBe("COMPLETED_BY_CONDITION");
    branches.syncBranchProgress(scaledDown.branch.branchId, scaledDown.sim);

    // Compare trunk vs scaled-up in BOTH FULL_RUN and SHARED_HORIZON modes
    const fullCmp = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: scaled.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "FULL_RUN"
    });
    expect(fullCmp.firstDivergence).not.toBeNull();
    expect(fullCmp.tracesIdenticalPostFork).toBe(false);

    const sharedSession = createBranchComparisonSession({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: scaled.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON"
    });
    let tickMs = 0;
    const stepClock = (): number => {
      tickMs += 0.35;
      return tickMs;
    };
    let sliceCount = 0;
    let res = sharedSession.stepSlice(0.5, stepClock);
    sliceCount += 1;
    while (!res.done) {
      res = sharedSession.stepSlice(0.5, stepClock);
      sliceCount += 1;
    }
    expect(sliceCount).toBeGreaterThan(1);
    expect(res.report?.windowBounds.durationsMatch).toBe(true);
    expect(res.report?.branchA.metrics.windowEndUs).toBe(res.report?.branchB.metrics.windowEndUs);
    expect(res.report?.warnings.some((w) => w.code === "NON_PRODUCTION_ESTIMATE")).toBe(true);
  });

  it("supports dynamic ADD_NODE/ADD_LINK, causal REMOVE_LINK/REMOVE_NODE drain, PRNG order-independence, and transactional validation errors", () => {
    const exp = makeMultiNodeExperiment();
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);
    trunkSim.engine.initialize();

    while (trunkSim.engine.getVirtualTimeUs() < msToUs(420)) {
      if (!trunkSim.engine.step().executed) break;
    }
    const ckptAfterSpikeStarted = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL"
    });
    trunkSim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", trunkSim);

    // Reject removing already-fired fault or scheduling a fault in the past
    expect(() =>
      branches.forkBranch({
        parentCheckpointId: ckptAfterSpikeStarted.checkpointId,
        name: "past-fault-remove",
        mutations: [{ kind: "REMOVE_FUTURE_FAULT", faultId: "f-future-spike" }]
      })
    ).toThrowError(ParadoxError);

    expect(() =>
      branches.forkBranch({
        parentCheckpointId: ckptAfterSpikeStarted.checkpointId,
        name: "past-fault-add",
        mutations: [
          {
            kind: "ADD_FUTURE_FAULT",
            fault: { id: "f-past", atTimeMs: 100, type: "NODE_CRASH", targetId: "app-1" }
          }
        ]
      })
    ).toThrowError(ParadoxError);

    // Reject orphaned graph mutation without updating LB targets + links
    expect(() =>
      branches.forkBranch({
        parentCheckpointId: ckptAfterSpikeStarted.checkpointId,
        name: "invalid-remove",
        mutations: [{ kind: "REMOVE_NODE", targetId: "app-2" }]
      })
    ).toThrowError(ParadoxError);

    // Valid atomic removal of app-2 with explicit route & link cleanup
    const removedBranch = branches.forkBranch({
      parentCheckpointId: ckptAfterSpikeStarted.checkpointId,
      name: "remove-app2-cleanly",
      mutations: [
        { kind: "UPDATE_LB_CONFIG", targetId: "lb-1", targets: ["app-1"] },
        { kind: "REMOVE_LINK", targetId: "l-lb-app2" },
        { kind: "REMOVE_LINK", targetId: "l-app2-db" },
        { kind: "REMOVE_NODE", targetId: "app-2" }
      ]
    });
    expect(removedBranch.sim.nodes.has("app-2")).toBe(false);
    expect(removedBranch.sim.links.has("l-lb-app2")).toBe(false);
    const remOut = removedBranch.sim.engine.runToCompletion();
    expect(remOut.status).toBe("COMPLETED_BY_CONDITION");
    branches.syncBranchProgress(removedBranch.branch.branchId, removedBranch.sim);

    const remMat = lineage.materializeBranchTrace({
      branch: branches.getBranch(removedBranch.branch.branchId)!,
      ancestryForkMarkers: branches.getForkBoundariesForBranch(removedBranch.branch.branchId)
    });
    expect(remMat.events.some((e) => e.type === "BRANCH_MUTATION_ENTITY_REMOVED" && e.componentId === "app-2")).toBe(true);
    expect(
      removedBranch.sim.metrics.getSummary(remOut.virtualTimeUs).components["app-2"]?.availability
    ).toBe("REMOVED");

    // Identical ADD_NODE branches forked from same checkpoint in separate runs produce identical hashes (no branchId PRNG salt)
    const addMutations = [
      {
        kind: "ADD_NODE",
        node: {
          id: "app-3",
          kind: "app_server",
          label: "App 3",
          position: { x: 420, y: 280 },
          config: {
            serviceTimeMs: 10,
            serviceJitterMs: 5,
            maxConcurrency: 4,
            maxQueueDepth: 8,
            downstreamTargetId: "db-1"
          }
        }
      },
      {
        kind: "ADD_LINK",
        link: {
          id: "l-lb-app3",
          sourceId: "lb-1",
          targetId: "app-3",
          forward: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        }
      },
      {
        kind: "ADD_LINK",
        link: {
          id: "l-app3-db",
          sourceId: "app-3",
          targetId: "db-1",
          forward: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        }
      },
      { kind: "UPDATE_LB_CONFIG", targetId: "lb-1", targets: ["app-1", "app-2", "app-3"] }
    ] as const;

    const addA = branches.forkBranch({
      parentCheckpointId: ckptAfterSpikeStarted.checkpointId,
      name: "add-node-A",
      mutations: [...addMutations]
    });
    const addB = branches.forkBranch({
      parentCheckpointId: ckptAfterSpikeStarted.checkpointId,
      name: "add-node-B",
      mutations: [...addMutations]
    });

    const outA = addA.sim.engine.runToCompletion();
    const outB = addB.sim.engine.runToCompletion();
    expect(outA.canonicalStateHash).toBe(outB.canonicalStateHash);
    branches.syncBranchProgress(addA.branch.branchId, addA.sim);
    branches.syncBranchProgress(addB.branch.branchId, addB.sim);

    const sameCmp = compareBranches({
      baseExperiment: exp,
      branchIdA: addA.branch.branchId,
      branchIdB: addB.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage
    });
    expect(sameCmp.tracesIdenticalPostFork).toBe(true);
    expect(sameCmp.firstDivergence).toBeNull();
  });

  it("applies UPDATE_LINK_PARAMS connectivity=DISCONNECTED drop physics immediately", () => {
    const exp = makeMultiNodeExperiment();
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim } = branches.initTrunkWorkspace(exp);
    sim.engine.initialize();
    for (let i = 0; i < 15; i++) sim.engine.step();
    const cp = branches.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "MANUAL" });

    const cut = branches.forkBranch({
      parentCheckpointId: cp.checkpointId,
      name: "cut-reverse",
      mutations: [
        {
          kind: "UPDATE_LINK_PARAMS",
          targetId: "l-app1-db",
          direction: "REVERSE",
          connectivity: "DISCONNECTED"
        }
      ]
    });
    const out = cut.sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    expect(cut.sim.trace.query({ types: ["LINK_DISCONNECTED"] }).length).toBeGreaterThanOrEqual(1);
    expect(cut.sim.metrics.getSummary(out.virtualTimeUs).failedRequests).toBeGreaterThan(0);
  });

  it("purges future recordedCommands on REMOVE_NODE, clears downstream target via clearDownstreamTarget, and slices digest/divergence phases identically", () => {
    const base = makeMultiNodeExperiment();
    const withFutureCommand: ExperimentDefinitionV1 = {
      ...base,
      recordedCommands: [
        {
          commandSeq: 1,
          atTimeUs: msToUs(80),
          afterSeq: 25,
          action: {
            kind: "NODE_CRASH",
            targetId: "app-2",
            params: {}
          }
        }
      ]
    };

    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim: trunkSim } = branches.initTrunkWorkspace(withFutureCommand);
    trunkSim.engine.initialize();
    for (let i = 0; i < 12; i++) trunkSim.engine.step();

    const preRemoveCkpt = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: withFutureCommand,
      branchId: "trunk",
      kind: "MANUAL"
    });
    trunkSim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", trunkSim);

    // JSON round-trip with clearDownstreamTarget & REMOVE_NODE on component referenced by future recordedCommand
    const rpcBatch = deepCloneJson([
      {
        kind: "UPDATE_LB_CONFIG" as const,
        targetId: "lb-1",
        targets: ["app-1"]
      },
      {
        kind: "UPDATE_NODE_PROCESSING" as const,
        targetId: "app-1",
        clearDownstreamTarget: true
      },
      {
        kind: "REMOVE_LINK" as const,
        targetId: "l-lb-app2"
      },
      {
        kind: "REMOVE_LINK" as const,
        targetId: "l-app2-db"
      },
      {
        kind: "REMOVE_LINK" as const,
        targetId: "l-app1-db"
      },
      {
        kind: "REMOVE_NODE" as const,
        targetId: "app-2"
      },
      {
        kind: "REMOVE_NODE" as const,
        targetId: "db-1"
      }
    ]);

    const forked = branches.forkBranch({
      parentCheckpointId: preRemoveCkpt.checkpointId,
      name: "remove-and-clear-downstream",
      mutations: rpcBatch
    });
    const out = forked.sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    branches.syncBranchProgress(forked.branch.branchId, forked.sim);
    const exportedFork = exportBranchAsExperimentV1({
      effectiveConfig: forked.baseCheckpoint.snapshot.effectiveConfig,
      branchName: forked.branch.name
    });
    expect(exportedFork.nodes.find((n) => n.id === "app-1")?.kind).toBe("app_server");
    const app1Node = exportedFork.nodes.find((n) => n.id === "app-1");
    expect(app1Node && app1Node.kind === "app_server" ? app1Node.config.downstreamTargetId : "unexpected").toBeUndefined();
    expect(exportedFork.recordedCommands).toHaveLength(0);

    // Verify cooperative multi-slice comparison (REPLAYING -> DIGESTING_A -> DIGESTING_B -> ANALYZING_*) equals synchronous compareBranches
    const syncReport = compareBranches({
      baseExperiment: withFutureCommand,
      branchIdA: "trunk",
      branchIdB: forked.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON"
    });

    const slicedSession = createBranchComparisonSession({
      baseExperiment: withFutureCommand,
      branchIdA: "trunk",
      branchIdB: forked.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON"
    });
    let syntheticNow = 0;
    const monoClock = (): number => {
      syntheticNow += 1;
      return syntheticNow;
    };
    const progressValues: number[] = [];
    let stepRes = slicedSession.stepSlice(0, monoClock);
    progressValues.push(stepRes.progressFraction);
    while (!stepRes.done) {
      stepRes = slicedSession.stepSlice(0, monoClock);
      progressValues.push(stepRes.progressFraction);
    }

    // Proves cooperative multi-slice progression through replay + digest A/B + divergence scans
    expect(progressValues.length).toBeGreaterThan(5);
    expect(progressValues.some((p) => p >= 0.7 && p < 0.94)).toBe(true);
    expect(stepRes.report?.branchA.traceDigest).toBe(syncReport.branchA.traceDigest);
    expect(stepRes.report?.branchB.traceDigest).toBe(syncReport.branchB.traceDigest);
    expect(stepRes.report?.firstDivergence).toEqual(syncReport.firstDivergence);
    expect(stepRes.report?.firstOperationalDivergence).toEqual(syncReport.firstOperationalDivergence);
  });

  it("removes deleted backend from load_balancer targets and upgrades schemaVersion when resilience policy is added on branch", () => {
    const exp = makeMultiNodeExperiment(); // schemaVersion "1.0.0" with lb-1 -> ["app-1", "app-2"]
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);
    trunkSim.engine.initialize();
    for (let i = 0; i < 4; i++) trunkSim.engine.step();
    const ckpt = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL"
    });

    const forked = branches.forkBranch({
      parentCheckpointId: ckpt.checkpointId,
      name: "remove-backend-and-add-retry",
      mutations: [
        { kind: "REMOVE_LINK", targetId: "l-lb-app2" },
        { kind: "REMOVE_LINK", targetId: "l-app2-db" },
        { kind: "REMOVE_NODE", targetId: "app-2" },
        {
          kind: "UPDATE_RETRY_POLICY",
          targetId: "client-1",
          retryPolicy: {
            maxAttempts: 2,
            perAttemptTimeoutMs: 50,
            backoffStrategy: "FIXED",
            baseBackoffMs: 5,
            maxBackoffMs: 5,
            jitterMode: "NONE"
          }
        }
      ]
    });

    const out = forked.sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    const lbNode = forked.baseCheckpoint.snapshot.effectiveConfig.nodes.find((n) => n.id === "lb-1");
    expect(lbNode?.kind === "load_balancer" ? lbNode.config.targets : []).toEqual(["app-1"]);
    expect(forked.baseCheckpoint.snapshot.effectiveConfig.schemaVersion).toBe("1.2.0");
  });
});
