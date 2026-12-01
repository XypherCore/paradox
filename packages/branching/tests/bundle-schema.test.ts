import { describe, expect, it } from "vitest";
import { EXPERIMENT_SCHEMA_VERSION, SUPPORTED_ENGINE_COMPATIBILITY, type ExperimentDefinitionV1 } from "@paradox/schema";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  parseAndValidateWorkspaceBundleJson,
  serializeWorkspaceBundle
} from "../src/index.js";

function simpleExp(): ExperimentDefinitionV1 {
  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    engineCompatibility: SUPPORTED_ENGINE_COMPATIBILITY,
    metadata: { id: "bundle-exp", name: "Bundle Test" },
    seed: 123,
    termination: { maxVirtualTimeMs: 400, stopWhenIdle: true },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Client",
        position: { x: 0, y: 0 },
        config: {
          targetId: "app-1",
          arrivalPattern: "finite_batch",
          rateRps: 20,
          maxRequests: 4,
          requestTimeoutMs: 250,
          readRatio: 0.8
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App",
        position: { x: 150, y: 0 },
        config: {
          maxConcurrency: 4,
          maxQueueDepth: 8,
          serviceTimeMs: 4,
          downstreamTargetId: "db-1"
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "DB",
        position: { x: 300, y: 0 },
        config: {
          readLatencyMs: 5,
          writeLatencyMs: 12,
          maxConnections: 2,
          maxQueueDepth: 4
        }
      }
    ],
    links: [
      {
        id: "l-c-app",
        sourceId: "client-1",
        targetId: "app-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-app-db",
        sourceId: "app-1",
        targetId: "db-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [],
    recordedCommands: []
  };
}

describe("@paradox/branching ExperimentWorkspaceBundleV2 import/export & tamper rejection", () => {
  it("serializes, verifies SHA-256 digests, and restores multi-branch workspace bundles cleanly", () => {
    const exp = simpleExp();
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);
    const { sim: trunkSim } = mgr.initTrunkWorkspace(exp);

    trunkSim.engine.initialize();
    for (let i = 0; i < 6; i++) trunkSim.engine.step();
    const cp = mgr.recordCheckpointOnBranch({ sim: trunkSim, effectiveConfig: exp, branchId: "trunk", kind: "MANUAL" });
    trunkSim.engine.runToCompletion();
    mgr.syncBranchProgress("trunk", trunkSim);

    const child = mgr.forkBranch({ parentCheckpointId: cp.checkpointId, name: "clone" });
    child.sim.engine.runToCompletion();
    mgr.syncBranchProgress(child.branch.branchId, child.sim);

    const bundle = mgr.exportWorkspaceBundle(exp, "2026-12-01T10:00:00.000Z");
    const json = serializeWorkspaceBundle(bundle);
    const validated = parseAndValidateWorkspaceBundleJson(json);
    expect(validated.valid).toBe(true);
    expect(validated.bundle?.branches).toHaveLength(2);

    // Reload into fresh workspace manager cleanly
    const restoredLineage = new TraceLineageStore();
    const restoredCkpts = new CheckpointManager(restoredLineage);
    const restoredMgr = new BranchManager(restoredCkpts, restoredLineage);
    restoredMgr.loadWorkspaceBundle(validated.bundle!);
    expect(restoredMgr.listBranches("bundle-exp")).toHaveLength(2);

    // Tampering checkpoint clock fails SHA-256 validation
    const tamperedBundle = JSON.parse(json) as {
      checkpoints: Array<{ snapshot: { kernelSnapshot: { virtualTimeUs: number } } }>;
    };
    tamperedBundle.checkpoints[0]!.snapshot.kernelSnapshot.virtualTimeUs += 10;
    const tamperRes = parseAndValidateWorkspaceBundleJson(JSON.stringify(tamperedBundle));
    expect(tamperRes.valid).toBe(false);
    expect(tamperRes.issues[0]?.code).toBe("SNAPSHOT_INTEGRITY_FAILED");

    // Prototype pollution key rejected
    const protoRes = parseAndValidateWorkspaceBundleJson('{"bundleVersion":"2.0.0","__proto__":{"evil":1}}');
    expect(protoRes.valid).toBe(false);
  });
});
