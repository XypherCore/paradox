import { describe, expect, it } from "vitest";
import { ParadoxError, msToUs } from "@paradox/core";
import { RAFT_RESOURCE_CEILINGS, RaftNodeComponent } from "@paradox/protocols";
import {
  CONSENSUS_ENGINE_COMPATIBILITY,
  EXPERIMENT_SCHEMA_VERSION_1_3,
  utf8ByteLength,
  type ExperimentDefinitionV1,
  type HydratedSimulation
} from "@paradox/schema";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  compareBranches,
  createBranchComparisonSession,
  exportBranchAsExperimentV1,
  parseAndValidateWorkspaceBundleJson,
  serializeWorkspaceBundle,
  verifyAndRestoreSnapshotV2
} from "../src/index.js";

function stepUntilVirtualTime(sim: HydratedSimulation, targetUs: number): void {
  sim.engine.initialize();
  while (sim.engine.getVirtualTimeUs() < targetUs) {
    const nextTs = sim.engine.peekNextEventTimestampUs();
    if (nextTs === undefined || nextTs > targetUs) {
      break;
    }
    sim.engine.step();
  }
}

function connectedLink(
  id: string,
  sourceId: string,
  targetId: string,
  baseLatencyMs = 2
): ExperimentDefinitionV1["links"][number] {
  return {
    id,
    sourceId,
    targetId,
    forward: {
      baseLatencyMs,
      jitterMs: 0,
      packetLossRate: 0,
      connectivity: "CONNECTED",
      preserveFifoOrder: true
    },
    reverse: {
      baseLatencyMs,
      jitterMs: 0,
      packetLossRate: 0,
      connectivity: "CONNECTED",
      preserveFifoOrder: true
    }
  };
}

function makeConsensusBranchExperiment(opts?: {
  readConsistency?: "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ";
  maxRequests?: number;
  rateRps?: number;
  maxVirtualTimeMs?: number;
  maxLogEntries?: number;
  heartbeatIntervalMs?: number;
  electionTimeoutMinMs?: number;
  electionTimeoutMaxMs?: number;
  diskFlushLatencyMs?: number;
  baseLatencyMs?: number;
}): ExperimentDefinitionV1 {
  const clusterNodeIds = ["raft-1", "raft-2", "raft-3"];
  const lat = opts?.baseLatencyMs ?? 2;
  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_3,
    engineCompatibility: CONSENSUS_ENGINE_COMPATIBILITY,
    metadata: {
      id: "exp-raft-branch-1",
      name: "Consensus Branching & Counterfactual Comparison"
    },
    seed: "consensus-branch-seed",
    termination: {
      maxVirtualTimeMs: opts?.maxVirtualTimeMs ?? 900,
      stopWhenIdle: false
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Client",
        position: { x: 60, y: 180 },
        config: {
          targetId: "app-1",
          arrivalPattern: "finite_batch",
          rateRps: opts?.rateRps ?? 45,
          maxRequests: opts?.maxRequests ?? 24,
          requestTimeoutMs: 750,
          readRatio: 0.45,
          keySpaceSize: 6
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server",
        position: { x: 220, y: 180 },
        config: {
          serviceTimeMs: 2,
          maxConcurrency: 16,
          maxQueueDepth: 64,
          downstreamTargetId: "raft-1",
          downstreamConsensusTargets: clusterNodeIds,
          downstreamTimeoutMs: 500,
          raftReadConsistency: opts?.readConsistency ?? "READ_AS_LOG_ENTRY"
        }
      },
      ...clusterNodeIds.map((id, idx) => ({
        id,
        kind: "raft_node" as const,
        label: `Raft ${String(idx + 1)}`,
        position: { x: 440, y: 60 + idx * 110 },
        config: {
          clusterId: "cluster-main",
          clusterNodeIds,
          storageMode: "DURABLE_ATOMIC_FSYNC",
          readConsistency: opts?.readConsistency ?? "READ_AS_LOG_ENTRY",
          heartbeatIntervalMs: opts?.heartbeatIntervalMs ?? 15,
          electionTimeoutMinMs: opts?.electionTimeoutMinMs ?? 70,
          electionTimeoutMaxMs: opts?.electionTimeoutMaxMs ?? 120,
          diskFlushLatencyMs: opts?.diskFlushLatencyMs ?? 1,
          ...(opts?.maxLogEntries !== undefined ? { maxLogEntries: opts.maxLogEntries } : {})
        }
      }))
    ],
    links: [
      connectedLink("link-c-app", "client-1", "app-1", lat),
      connectedLink("link-app-r1", "app-1", "raft-1", lat),
      connectedLink("link-app-r2", "app-1", "raft-2", lat),
      connectedLink("link-app-r3", "app-1", "raft-3", lat),
      connectedLink("link-r1-r2", "raft-1", "raft-2", lat),
      connectedLink("link-r1-r3", "raft-1", "raft-3", lat),
      connectedLink("link-r2-r3", "raft-2", "raft-3", lat)
    ],
    faults: [],
    recordedCommands: []
  };
}

describe("@paradox/branching Schema 1.3.0 consensus checkpoints, mutations, bundles & counterfactual comparisons", () => {
  it("captures and restores SimulationSnapshotV2 deterministically while preserving RaftInvariantMonitor verification history across forks", () => {
    const exp = makeConsensusBranchExperiment({ maxVirtualTimeMs: 900 });
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);

    const { sim: trunkSim } = mgr.initTrunkWorkspace(exp);
    stepUntilVirtualTime(trunkSim, msToUs(320));

    const forkCkpt = mgr.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL",
      label: "Before Leader Crash"
    });

    // Fresh independent restoration from trunk snapshot matches full un-paused trunk run bit-for-bit
    const restoredTrunk = verifyAndRestoreSnapshotV2(forkCkpt.snapshot);
    const trunkEnd = trunkSim.engine.runToCompletion();
    const restoredEnd = restoredTrunk.engine.runToCompletion();
    expect(restoredEnd.canonicalStateHash).toBe(trunkEnd.canonicalStateHash);
    mgr.syncBranchProgress("trunk", trunkSim);

    // Fork counterfactual branch with UPDATE_CONSENSUS_CONFIG + ADD_FUTURE_FAULT killing current leader
    const currentLeader = [...restoredTrunk.nodes.values()].find(
      (n): n is RaftNodeComponent => n instanceof RaftNodeComponent && n.getTelemetry().extra?.role === "LEADER"
    );
    expect(currentLeader).toBeDefined();

    const { branch: branchB, baseCheckpoint: baseB, sim: branchBSim } = mgr.forkBranch({
      parentCheckpointId: forkCkpt.checkpointId,
      name: "Leader Crash + Stale Reads",
      mutations: [
        {
          kind: "UPDATE_CONSENSUS_CONFIG",
          targetId: "raft-1",
          applyToCluster: true,
          readConsistency: "STALE_LOCAL_READ",
          heartbeatIntervalMs: 12,
          electionTimeoutMinMs: 55,
          electionTimeoutMaxMs: 95,
          diskFlushLatencyMs: 2
        },
        {
          kind: "UPDATE_READ_CONSISTENCY",
          targetId: "app-1",
          downstreamReadTargets: ["raft-1", "raft-2", "raft-3"]
        },
        {
          kind: "ADD_FUTURE_FAULT",
          fault: {
            id: "fault-leader-crash",
            atTimeMs: 360,
            type: "NODE_CRASH",
            targetId: currentLeader!.id
          }
        },
        {
          kind: "ADD_FUTURE_FAULT",
          fault: {
            id: "fault-leader-recover",
            atTimeMs: 520,
            type: "NODE_RECOVER",
            targetId: currentLeader!.id
          }
        }
      ]
    });

    // Verify fork ledger isolation on child branch nodes & monitor
    for (const node of branchBSim.nodes.values()) {
      if (node instanceof RaftNodeComponent) {
        expect(node.getBranchId()).toBe(branchB.branchId);
      }
    }
    expect(branchB.appliedMutations).toHaveLength(4);
    expect(baseB.snapshot.effectiveConfig.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_3);

    const endB = branchBSim.engine.runToCompletion();
    mgr.syncBranchProgress(branchB.branchId, branchBSim);
    expect(endB.status).toBe("COMPLETED_BY_CONDITION");

    const metricsB = branchBSim.metrics.getSummary(endB.virtualTimeUs);
    expect(metricsB.consensus).toBeDefined();
    expect(metricsB.consensus!.invariantViolationsTotal).toBe(0);
    expect(metricsB.consensus!.anyIncompleteEvidence).toBe(false);
    expect(metricsB.consensus!.electionsStarted).toBeGreaterThanOrEqual(
      trunkSim.metrics.getSummary(trunkEnd.virtualTimeUs).consensus!.electionsStarted
    );

    // Compare branches synchronously & via sliced session
    const report = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: branchB.branchId,
      branchManager: mgr,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON",
      hydratedBranches: new Map([
        ["trunk", trunkSim],
        [branchB.branchId, branchBSim]
      ])
    });

    expect(report.consensus).toBeDefined();
    expect(report.consensus!.branchA).not.toBeNull();
    expect(report.consensus!.branchB).not.toBeNull();
    expect(report.consensus!.deltas.invariantViolationsTotalDelta).toBe(0);

    const session = createBranchComparisonSession({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: branchB.branchId,
      branchManager: mgr,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "FULL_RUN"
    });
    let sliced = session.stepSlice();
    while (!sliced.done) {
      sliced = session.stepSlice();
    }
    expect(sliced.report?.consensus).toBeDefined();
    expect(sliced.report?.consensus?.deltas.invariantViolationsTotalDelta).toBe(0);

    // Export Bundle V2, serialize JSON, and verify round-trip + clean single-branch export
    const exportedJson = serializeWorkspaceBundle(
      mgr.exportWorkspaceBundle(exp, "2026-12-12T00:00:00.000Z")
    );
    const reimported = parseAndValidateWorkspaceBundleJson(exportedJson);
    expect(reimported.valid).toBe(true);
    expect(reimported.bundle?.baseExperiment.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_3);

    const singleExport = exportBranchAsExperimentV1({
      effectiveConfig: baseB.snapshot.effectiveConfig,
      branchName: branchB.name
    });
    expect(singleExport.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_3);
  });

  it("rejects dynamic Raft membership mutations (ADD_NODE, REMOVE_NODE, REMOVE_LINK) with DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE", () => {
    const exp = makeConsensusBranchExperiment({ maxVirtualTimeMs: 400 });
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);
    const { sim } = mgr.initTrunkWorkspace(exp);
    stepUntilVirtualTime(sim, msToUs(100));
    const cp = mgr.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "MANUAL" });

    expect(() =>
      mgr.forkBranch({
        parentCheckpointId: cp.checkpointId,
        name: "Bad Add Raft",
        mutations: [
          {
            kind: "ADD_NODE",
            node: {
              id: "raft-4",
              kind: "raft_node",
              label: "Raft 4",
              position: { x: 500, y: 400 },
              config: {
                clusterId: "cluster-main",
                clusterNodeIds: ["raft-1", "raft-2", "raft-3", "raft-4"],
                storageMode: "DURABLE_ATOMIC_FSYNC",
                readConsistency: "READ_AS_LOG_ENTRY",
                heartbeatIntervalMs: 15,
                electionTimeoutMinMs: 70,
                electionTimeoutMaxMs: 120,
                diskFlushLatencyMs: 1
              }
            }
          }
        ]
      })
    ).toThrowError(/DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE/);

    expect(() =>
      mgr.forkBranch({
        parentCheckpointId: cp.checkpointId,
        name: "Bad Remove Raft",
        mutations: [{ kind: "REMOVE_NODE", targetId: "raft-3" }]
      })
    ).toThrowError(/DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE/);

    expect(() =>
      mgr.forkBranch({
        parentCheckpointId: cp.checkpointId,
        name: "Bad Remove Peer Link",
        mutations: [{ kind: "REMOVE_LINK", targetId: "link-r1-r2" }]
      })
    ).toThrowError(/DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE/);
  });

  it("rejects incompatible cross-engine snapshots explicitly without modifying stored snapshot data", () => {
    const exp = makeConsensusBranchExperiment({ maxVirtualTimeMs: 300 });
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);
    const { sim } = mgr.initTrunkWorkspace(exp);
    stepUntilVirtualTime(sim, msToUs(100));
    const cp = mgr.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "MANUAL" });

    const incompatible = {
      ...cp.snapshot,
      engineVersion: "0.4.0"
    };
    const beforeStr = JSON.stringify(incompatible);
    expect(() => verifyAndRestoreSnapshotV2(incompatible)).toThrowError(ParadoxError);
    try {
      verifyAndRestoreSnapshotV2(incompatible);
    } catch (err) {
      expect((err as ParadoxError).code).toBe("INCOMPATIBLE_SNAPSHOT_VERSION");
    }
    expect(JSON.stringify(incompatible)).toBe(beforeStr);

    const bundle = mgr.exportWorkspaceBundle(exp, "2026-12-12T00:00:00.000Z");
    const staleBundleRaw = JSON.stringify({
      ...bundle,
      checkpoints: bundle.checkpoints.map((c, idx) =>
        idx === 0 ? { ...c, snapshot: { ...c.snapshot, engineVersion: "0.4.0" } } : c
      )
    });
    const checkBundle = parseAndValidateWorkspaceBundleJson(staleBundleRaw);
    expect(checkBundle.valid).toBe(false);
    expect(checkBundle.issues.some((i) => i.code === "INCOMPATIBLE_SNAPSHOT_VERSION")).toBe(true);
  });

  it("enforces aggregate runtime maxConsensusSnapshotBytes limit cleanly on oversized consensus state", () => {
    // Hydrate a 7-node cluster admitting enough entries cleanly in < 2s to exceed maxConsensusSnapshotBytes (2 MiB)
    const ids = ["raft-1", "raft-2", "raft-3", "raft-4", "raft-5", "raft-6", "raft-7"] as const;
    const links: ExperimentDefinitionV1["links"][number][] = [
      connectedLink("link-c-app", "client-1", "app-1", 1),
      ...ids.map((id) => connectedLink(`link-app-${id}`, "app-1", id, 1))
    ];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        links.push(connectedLink(`link-${ids[i]!}-${ids[j]!}`, ids[i]!, ids[j]!, 1));
      }
    }
    const fastExp: ExperimentDefinitionV1 = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_3,
      engineCompatibility: CONSENSUS_ENGINE_COMPATIBILITY,
      metadata: {
        id: "exp-raft-snap-cap",
        name: "Consensus Snapshot Cap Test"
      },
      seed: "consensus-branch-snap-cap",
      termination: {
        maxVirtualTimeMs: 1_050,
        stopWhenIdle: false
      },
      limits: {
        maxVirtualTimeMs: 20_000,
        maxSimulationEvents: 500_000,
        maxPendingEvents: 30_000,
        maxTraceEvents: 20_000,
        maxTrackedRequestLatencies: 20_000
      },
      nodes: [
        {
          id: "client-1",
          kind: "client",
          label: "Client",
          position: { x: 40, y: 120 },
          config: {
            targetId: "app-1",
            arrivalPattern: "finite_batch",
            rateRps: 750,
            maxRequests: 650,
            requestTimeoutMs: 1_500,
            readRatio: 0,
            keySpaceSize: 50
          }
        },
        {
          id: "app-1",
          kind: "app_server",
          label: "App Server",
          position: { x: 180, y: 120 },
          config: {
            serviceTimeMs: 0.2,
            maxConcurrency: 128,
            maxQueueDepth: 512,
            downstreamTargetId: "raft-1",
            downstreamConsensusTargets: [...ids],
            downstreamTimeoutMs: 1_400,
            raftReadConsistency: "READ_AS_LOG_ENTRY"
          }
        },
        ...ids.map((id, idx) => ({
          id,
          kind: "raft_node" as const,
          label: `Raft ${String(idx + 1)}`,
          position: { x: 360, y: 40 + idx * 70 },
          config: {
            clusterId: "cluster-cap",
            clusterNodeIds: [...ids],
            storageMode: "DURABLE_ATOMIC_FSYNC",
            readConsistency: "READ_AS_LOG_ENTRY",
            heartbeatIntervalMs: 30,
            electionTimeoutMinMs: 90,
            electionTimeoutMaxMs: 140,
            diskFlushLatencyMs: 0,
            maxLogEntries: 5_000,
            maxPendingPersistenceOpsPerNode: 32
          }
        }))
      ],
      links,
      faults: [],
      recordedCommands: []
    };
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);
    const { sim } = mgr.initTrunkWorkspace(fastExp);
    sim.engine.runToCompletion();

    // Measure actual consensus component snapshot size vs RAFT_RESOURCE_CEILINGS.maxConsensusSnapshotBytes
    const snapJsonSize = utf8ByteLength(
      JSON.stringify(sim.engine.snapshot().componentsState)
    );
    expect(snapJsonSize).toBeGreaterThan(RAFT_RESOURCE_CEILINGS.maxConsensusSnapshotBytes);

    let thrown: unknown;
    try {
      mgr.recordCheckpointOnBranch({
        sim,
        effectiveConfig: fastExp,
        branchId: "trunk",
        kind: "MANUAL"
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ParadoxError);
    expect((thrown as ParadoxError).code).toBe("RESOURCE_LIMIT_EXCEEDED");
    expect((thrown as Error).message).toContain("maxConsensusSnapshotBytes");
  }, 15_000);
});
