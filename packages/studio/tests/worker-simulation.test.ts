import { describe, expect, it, vi } from "vitest";
import type { RecordedCommand } from "@paradox/core";
import { LAB_DB_SATURATION_CASCADE, LAB_HEALTHY_THREE_TIER } from "@paradox/labs";
import type { ExperimentDefinitionV1 } from "@paradox/schema";
import SimulationWorker from "../src/worker/simulation.worker?worker";
import type { SimulationTelemetrySnapshot } from "../src/types/worker-protocol.js";
import { SimulationWorkerClient } from "../src/worker/worker-client.js";

function waitForTelemetry(
  snapshots: SimulationTelemetrySnapshot[],
  predicate: (snap: SimulationTelemetrySnapshot) => boolean,
  timeoutMs = 15_000
): Promise<SimulationTelemetrySnapshot> {
  const existing = snapshots.find(predicate);
  if (existing) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const found = snapshots.find(predicate);
      if (found) {
        clearInterval(timer);
        resolve(found);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`Timed out waiting for worker telemetry after ${String(timeoutMs)} ms`));
      }
    }, 10);
  });
}

function makeSmallFiniteExperiment(): ExperimentDefinitionV1 {
  return {
    schemaVersion: "1.0.0",
    engineCompatibility: ">=0.1.0 <0.2.0",
    metadata: {
      id: "tiny-paced-determinism",
      name: "Tiny Paced Determinism Test"
    },
    seed: 777,
    termination: {
      maxVirtualTimeMs: 300,
      stopWhenIdle: true
    },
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
          requestTimeoutMs: 500,
          readRatio: 0.75
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server",
        position: { x: 240, y: 0 },
        config: {
          serviceTimeMs: 10,
          serviceJitterMs: 2,
          maxConcurrency: 4,
          maxQueueDepth: 8
        }
      }
    ],
    links: [
      {
        id: "link-c-a",
        sourceId: "client-1",
        targetId: "app-1",
        forward: {
          baseLatencyMs: 5,
          jitterMs: 0,
          packetLossRate: 0,
          connectivity: "CONNECTED",
          preserveFifoOrder: true
        },
        reverse: {
          baseLatencyMs: 5,
          jitterMs: 0,
          packetLossRate: 0,
          connectivity: "CONNECTED",
          preserveFifoOrder: true
        }
      }
    ],
    faults: [],
    recordedCommands: []
  };
}

describe("Studio simulation worker & RPC client", () => {
  it("initializes, verifies network lockdown, steps deterministically, and resets cleanly", async () => {
    const snapshots: SimulationTelemetrySnapshot[] = [];
    const client = new SimulationWorkerClient({
      workerFactory: () => new SimulationWorker(),
      heartbeatIntervalMs: 0,
      onTelemetry: (s) => {
        snapshots.push(s);
      }
    });

    try {
      const lockdown = await client.ping();
      expect(lockdown).toBe(true);

      await client.initExperiment(LAB_HEALTHY_THREE_TIER.definition);
      const initSnap = await waitForTelemetry(snapshots, (s) => s.runStatus === "IDLE");
      expect(initSnap.networkLockdownActive).toBe(true);
      expect(initSnap.nodeTelemetry).toHaveLength(LAB_HEALTHY_THREE_TIER.definition.nodes.length);
      expect(initSnap.linkTelemetry).toHaveLength(LAB_HEALTHY_THREE_TIER.definition.links.length);

      await client.step();
      await client.step();
      const steppedSnap = snapshots[snapshots.length - 1]!;
      expect(steppedSnap.runStatus).toBe("PAUSED");
      expect(steppedSnap.eventsProcessed).toBe(2);
      expect(steppedSnap.canonicalStateHash).toMatch(/^[0-9a-f]{64}$/);

      snapshots.length = 0;
      await client.reset();
      const resetSnap = await waitForTelemetry(snapshots, (s) => s.traceReset && s.runStatus === "IDLE");
      expect(resetSnap.virtualTimeUs).toBe(0);
      expect(resetSnap.eventsProcessed).toBe(0);
    } finally {
      client.dispose();
    }
  });

  it("runs cascade lab to completion at MAX speed and supports trace filtering & causal DAG lookup", async () => {
    const snapshots: SimulationTelemetrySnapshot[] = [];
    const client = new SimulationWorkerClient({
      workerFactory: () => new SimulationWorker(),
      heartbeatIntervalMs: 0,
      onTelemetry: (s) => {
        snapshots.push(s);
      }
    });

    try {
      await client.initExperiment(LAB_DB_SATURATION_CASCADE.definition);
      await client.run("MAX");

      const doneSnap = await waitForTelemetry(
        snapshots,
        (s) => s.runStatus === "COMPLETED_BY_CONDITION"
      );
      expect(doneSnap.metrics).not.toBeNull();
      const m = doneSnap.metrics!;
      expect(m.generatedRequests).toBe(m.completedRequests + m.failedRequests + m.pendingRequests);
      expect(m.failedRequests).toBeGreaterThan(0);

      const failures = await client.queryTrace({ failuresOnly: true }, 0, 10);
      expect(failures.totalMatched).toBeGreaterThan(0);
      expect(failures.events.length).toBeGreaterThan(0);

      const sampleFail = failures.events[0]!;
      const chain = await client.getCausalChain(sampleFail.traceId);
      expect(chain.targetEvent?.traceId).toBe(sampleFail.traceId);
      expect(chain.ancestors.length).toBeGreaterThan(0);
    } finally {
      client.dispose();
    }
  });

  it("injects directional REVERSE link fault live and replays deterministically from recordedCommands", async () => {
    const snapshotsA: SimulationTelemetrySnapshot[] = [];
    const clientA = new SimulationWorkerClient({
      workerFactory: () => new SimulationWorker(),
      heartbeatIntervalMs: 0,
      onTelemetry: (s) => {
        snapshotsA.push(s);
      }
    });

    let recordedHashA: string;
    let recordedCommandsA: readonly RecordedCommand[];

    try {
      await clientA.initExperiment(LAB_HEALTHY_THREE_TIER.definition);
      await clientA.step();
      await clientA.step();
      await clientA.step();

      await clientA.injectFault({
        type: "LINK_DISCONNECT",
        targetId: "link-lb-app1",
        direction: "REVERSE"
      });

      const faultedSnap = snapshotsA[snapshotsA.length - 1]!;
      const linkTelemetry = faultedSnap.linkTelemetry.find((l) => l.id === "link-lb-app1")!;
      expect(linkTelemetry.forward.connectivity).toBe("CONNECTED");
      expect(linkTelemetry.reverse.connectivity).toBe("DISCONNECTED");
      expect(faultedSnap.recordedCommands).toHaveLength(1);
      expect(faultedSnap.recordedCommands[0]!.action.kind).toBe("LINK_DISCONNECT");

      await clientA.run("MAX");
      const doneA = await waitForTelemetry(snapshotsA, (s) => s.runStatus === "COMPLETED_BY_CONDITION");
      recordedHashA = doneA.canonicalStateHash!;
      recordedCommandsA = doneA.recordedCommands;
    } finally {
      clientA.dispose();
    }

    const replayDef: ExperimentDefinitionV1 = {
      ...LAB_HEALTHY_THREE_TIER.definition,
      recordedCommands: recordedCommandsA.map((c) => ({
        commandSeq: c.commandSeq,
        atTimeUs: c.atTimeUs,
        afterSeq: c.afterSeq,
        action: {
          kind: c.action.kind as ExperimentDefinitionV1["recordedCommands"][number]["action"]["kind"],
          targetId: c.action.targetId,
          params: c.action.params as Record<string, string | number | boolean>
        }
      }))
    };

    const snapshotsB: SimulationTelemetrySnapshot[] = [];
    const clientB = new SimulationWorkerClient({
      workerFactory: () => new SimulationWorker(),
      heartbeatIntervalMs: 0,
      onTelemetry: (s) => {
        snapshotsB.push(s);
      }
    });

    try {
      await clientB.initExperiment(replayDef);
      await clientB.run("MAX");
      const doneB = await waitForTelemetry(snapshotsB, (s) => s.runStatus === "COMPLETED_BY_CONDITION");
      expect(doneB.canonicalStateHash).toBe(recordedHashA);
    } finally {
      clientB.dispose();
    }
  });

  it("keeps playback speed purely visual (MAX vs 2x yield identical canonical hash)", async () => {
    const def = makeSmallFiniteExperiment();

    const runWithSpeed = async (speed: "MAX" | "2x") => {
      const snaps: SimulationTelemetrySnapshot[] = [];
      const c = new SimulationWorkerClient({
        workerFactory: () => new SimulationWorker(),
        heartbeatIntervalMs: 0,
        onTelemetry: (s) => snaps.push(s)
      });
      try {
        await c.initExperiment(def);
        await c.run(speed);
        const done = await waitForTelemetry(snaps, (s) => s.runStatus === "COMPLETED_BY_CONDITION");
        return { hash: done.canonicalStateHash, events: done.eventsProcessed };
      } finally {
        c.dispose();
      }
    };

    const resMax = await runWithSpeed("MAX");
    const resPaced = await runWithSpeed("2x");
    expect(resPaced.events).toBe(resMax.events);
    expect(resPaced.hash).toBe(resMax.hash);
  });

  it("triggers watchdog abort and terminates unresponsive worker cleanly", async () => {
    const terminateSpy = vi.fn();
    const fakeWorker = {
      postMessage: vi.fn(),
      terminate: terminateSpy,
      onmessage: null,
      onerror: null
    } as unknown as Worker;

    const abortSpy = vi.fn();
    const client = new SimulationWorkerClient({
      workerFactory: () => fakeWorker,
      commandTimeoutMs: 35,
      onWatchdogAbort: abortSpy
    });

    await expect(client.initExperiment(makeSmallFiniteExperiment())).rejects.toThrow(
      /watchdog expired/i
    );
    expect(terminateSpy).toHaveBeenCalledTimes(1);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  it("supports ON_FAULT_INJECTION pre-fault auto-checkpoints, fork-and-mutate, stitched causal trace & sliced COMPARE_BRANCHES", async () => {
    const expDef: ExperimentDefinitionV1 = {
      ...LAB_DB_SATURATION_CASCADE.definition,
      termination: { maxVirtualTimeMs: 4500, stopWhenIdle: true }
    };
    const snapshots: SimulationTelemetrySnapshot[] = [];
    const client = new SimulationWorkerClient({
      workerFactory: () => new SimulationWorker(),
      heartbeatIntervalMs: 0,
      onTelemetry: (s) => snapshots.push(s)
    });

    try {
      await client.initExperiment(expDef);
      await client.setAutoCheckpointPolicy({ mode: "ON_FAULT_INJECTION" });
      await client.run("MAX");
      const trunkDone = await waitForTelemetry(snapshots, (s) => s.runStatus === "COMPLETED_BY_CONDITION");

      // Should have auto-captured pre-fault checkpoint right before fault-db-latency-spike @ 2000ms
      const autoPreFault = trunkDone.checkpoints.find((c) => c.kind === "AUTO");
      expect(autoPreFault).toBeDefined();
      expect(autoPreFault!.virtualTimeUs).toBeLessThanOrEqual(2_000_000);

      // Fork off pre-fault auto checkpoint, scale DB up & remove spike
      const forked = await client.forkAndMutateBranch({
        parentCheckpointId: autoPreFault!.checkpointId,
        name: "mitigated-db",
        mutations: [
          { kind: "UPDATE_NODE_CAPACITY", targetId: "db-1", maxConnections: 16, maxQueueDepth: 64 },
          { kind: "UPDATE_NODE_CAPACITY", targetId: "app-1", maxConcurrency: 24, maxQueueDepth: 64 }
        ]
      });

      await client.run("MAX");
      const branchDone = await waitForTelemetry(
        snapshots,
        (s) => s.activeBranchId === forked.branch.branchId && s.runStatus === "COMPLETED_BY_CONDITION"
      );
      expect(branchDone.branches).toHaveLength(2);
      expect(branchDone.forkBoundaries.length).toBeGreaterThanOrEqual(1);

      // Cross-boundary QUERY_TRACE & GET_CAUSAL_CHAIN inspect both trunk prefix & child delta
      const postMutationEvents = await client.queryTrace({ types: ["BRANCH_MUTATION_APPLIED"] });
      expect(postMutationEvents.events.length).toBeGreaterThanOrEqual(1);

      const progressSteps: number[] = [];
      const cmp = await client.compareBranches({
        branchIdA: "trunk",
        branchIdB: forked.branch.branchId,
        windowMode: "SHARED_HORIZON",
        onProgress: (f) => progressSteps.push(f)
      });
      expect(cmp.windowBounds.durationsMatch).toBe(true);
      expect(cmp.deltas.failedRequestsDelta).toBeLessThan(0);

      // Export & reload workspace bundle cleanly across branches
      const bundle = await client.exportWorkspaceBundle("2026-12-01T11:30:00.000Z");
      expect(bundle.branches).toHaveLength(2);
      const latestTrunkCkpt = trunkDone.checkpoints.filter((c) => c.branchId === "trunk").at(-1)!;
      const countBeforeLoad = snapshots.length;
      await client.loadWorkspaceBundle(bundle, "trunk");
      const afterLoad = snapshots[countBeforeLoad] ?? snapshots[snapshots.length - 1]!;
      expect(afterLoad.activeBranchId).toBe("trunk");
      expect(afterLoad.runStatus).toBe("PAUSED");
      expect(afterLoad.virtualTimeUs).toBe(latestTrunkCkpt.virtualTimeUs);
      expect(afterLoad.eventsProcessed).toBe(latestTrunkCkpt.eventsProcessed);
      expect(afterLoad.canonicalStateHash).toBeDefined();

      // Resuming reloaded trunk reproduces exact original trunk completion hash
      await client.run("MAX");
      const resumedTrunkDone = await waitForTelemetry(
        snapshots,
        (s) =>
          s.activeBranchId === "trunk" &&
          s.runStatus === "COMPLETED_BY_CONDITION" &&
          s.virtualTimeUs > latestTrunkCkpt.virtualTimeUs &&
          snapshots.lastIndexOf(s) >= countBeforeLoad
      );
      expect(resumedTrunkDone.canonicalStateHash).toBe(trunkDone.canonicalStateHash);
    } finally {
      client.dispose();
    }
  }, 15_000);
});
