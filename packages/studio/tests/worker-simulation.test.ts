import { describe, expect, it, vi } from "vitest";
import type { RecordedCommand } from "@paradox/core";
import { LAB_DB_SATURATION_CASCADE, LAB_HEALTHY_THREE_TIER } from "@paradox/labs";
import {
  CONSENSUS_ENGINE_COMPATIBILITY,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  EXPERIMENT_SCHEMA_VERSION_1_2,
  EXPERIMENT_SCHEMA_VERSION_1_3,
  REPLICATION_ENGINE_COMPATIBILITY,
  RESILIENCE_ENGINE_COMPATIBILITY,
  hydrateExperiment,
  type ExperimentDefinitionV1
} from "@paradox/schema";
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

  it("executes 1.1.0 replication in worker, streams replication summary/series/KV details, forks policy counterfactuals, and preserves Node canonical hash parity", async () => {
    const replExp: ExperimentDefinitionV1 = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
      engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
      metadata: {
        id: "worker-repl-1-1",
        name: "Worker Replication Parity Test"
      },
      seed: "worker-repl-seed",
      termination: {
        maxVirtualTimeMs: 900,
        stopWhenIdle: true
      },
      nodes: [
        {
          id: "client-1",
          kind: "client",
          label: "Client",
          position: { x: 0, y: 120 },
          config: {
            targetId: "app-1",
            arrivalPattern: "finite_batch",
            rateRps: 50,
            maxRequests: 24,
            requestTimeoutMs: 500,
            readRatio: 0.55,
            keySpaceSize: 2,
            sessionCount: 1,
            operationConsistency: "EVENTUAL"
          }
        },
        {
          id: "app-1",
          kind: "app_server",
          label: "App",
          position: { x: 200, y: 120 },
          config: {
            serviceTimeMs: 2,
            maxConcurrency: 16,
            maxQueueDepth: 32,
            downstreamTimeoutMs: 450,
            downstreamWriteTargetId: "primary-1",
            downstreamReadTargets: ["replica-1", "replica-2"],
            readRoutingPolicy: "REPLICAS_ROUND_ROBIN"
          }
        },
        {
          id: "primary-1",
          kind: "replicated_primary",
          label: "Primary",
          position: { x: 420, y: 120 },
          config: {
            replicaIds: ["replica-1", "replica-2"],
            replicationMode: "ASYNC",
            writeAckPolicy: "LEADER_ONLY",
            standbyAckStage: "APPLIED",
            writeAckTimeoutMs: 300,
            writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
            crashDurabilityMode: "DURABLE_WAL",
            recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
            readLatencyMs: 2,
            writeLatencyMs: 3,
            maxConnections: 16,
            maxQueueDepth: 32,
            replicationDelayMs: 20,
            replicationBatchSize: 8,
            catchupIntervalMs: 25
          }
        },
        {
          id: "replica-1",
          kind: "replicated_replica",
          label: "Replica 1",
          position: { x: 640, y: 40 },
          config: {
            primaryId: "primary-1",
            applyLatencyMs: 4,
            readLatencyMs: 2,
            maxConnections: 16,
            maxQueueDepth: 32,
            maxOutOfOrderBuffer: 64,
            crashPersistence: "PERSISTENT_KV",
            defaultReadConsistency: "EVENTUAL",
            consistencyViolationBehavior: "SERVE_ANYWAY",
            waitForLsnTimeoutMs: 200
          }
        },
        {
          id: "replica-2",
          kind: "replicated_replica",
          label: "Replica 2",
          position: { x: 640, y: 200 },
          config: {
            primaryId: "primary-1",
            applyLatencyMs: 18,
            readLatencyMs: 2,
            maxConnections: 16,
            maxQueueDepth: 32,
            maxOutOfOrderBuffer: 64,
            crashPersistence: "PERSISTENT_KV",
            defaultReadConsistency: "EVENTUAL",
            consistencyViolationBehavior: "SERVE_ANYWAY",
            waitForLsnTimeoutMs: 200
          }
        }
      ],
      links: [
        {
          id: "l-c-app",
          sourceId: "client-1",
          targetId: "app-1",
          forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-app-p",
          sourceId: "app-1",
          targetId: "primary-1",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-app-r1",
          sourceId: "app-1",
          targetId: "replica-1",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-app-r2",
          sourceId: "app-1",
          targetId: "replica-2",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-p-r1",
          sourceId: "primary-1",
          targetId: "replica-1",
          forward: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-p-r2",
          sourceId: "primary-1",
          targetId: "replica-2",
          forward: { baseLatencyMs: 60, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 60, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        }
      ],
      faults: [],
      recordedCommands: []
    };

    const nodeSim = hydrateExperiment(replExp);
    const nodeOut = nodeSim.engine.runToCompletion();
    const nodeSummary = nodeSim.replicationMonitor!.getSummary();

    const snapshots: SimulationTelemetrySnapshot[] = [];
    const client = new SimulationWorkerClient({
      workerFactory: () => new SimulationWorker(),
      heartbeatIntervalMs: 0,
      onTelemetry: (s) => snapshots.push(s)
    });

    try {
      await client.initExperiment(replExp);
      await client.setAutoCheckpointPolicy({ mode: "INTERVAL_TIME", everyVirtualMs: 80 });
      await client.run("MAX");
      const trunkDone = await waitForTelemetry(
        snapshots,
        (s) => s.activeBranchId === "trunk" && s.runStatus === "COMPLETED_BY_CONDITION"
      );

      expect(trunkDone.canonicalStateHash).toBe(nodeOut.canonicalStateHash);
      expect(trunkDone.replicationSummary).toEqual(nodeSummary);
      expect(trunkDone.replicationSummary?.expectedStaleReads).toBeGreaterThanOrEqual(1);
      expect((trunkDone.replicationTimeSeries ?? []).length).toBeGreaterThanOrEqual(2);
      expect((trunkDone.replicationNodeDetails?.["primary-1"]?.totalKvKeys ?? 0)).toBeGreaterThanOrEqual(1);
      expect((trunkDone.replicationNodeDetails?.["replica-1"]?.totalKvKeys ?? 0)).toBeGreaterThanOrEqual(1);

      const earlyCkpt = trunkDone.checkpoints.find((c) => c.branchId === "trunk" && c.virtualTimeUs > 0);
      expect(earlyCkpt).toBeDefined();

      const forked = await client.forkAndMutateBranch({
        parentCheckpointId: earlyCkpt!.checkpointId,
        name: "primary-local-fix",
        mutations: [
          {
            kind: "UPDATE_REPLICATION_POLICY",
            targetId: "primary-1",
            replicationMode: "SEMI_SYNC",
            writeAckPolicy: "SYNC_QUORUM",
            requiredSyncReplicas: 1
          },
          {
            kind: "UPDATE_READ_CONSISTENCY",
            targetId: "app-1",
            readRoutingPolicy: "PRIMARY_ONLY"
          }
        ]
      });

      await client.run("MAX");
      await waitForTelemetry(
        snapshots,
        (s) => s.activeBranchId === forked.branch.branchId && s.runStatus === "COMPLETED_BY_CONDITION"
      );

      const cmp = await client.compareBranches({
        branchIdA: "trunk",
        branchIdB: forked.branch.branchId,
        windowMode: "SHARED_HORIZON"
      });
      expect(cmp.replication).toBeDefined();
      expect(cmp.replication!.deltas.expectedStaleReadsDelta).toBeLessThan(0);

      const bundle = await client.exportWorkspaceBundle("2026-12-03T12:00:00.000Z");
      const countBeforeLoad = snapshots.length;
      await client.loadWorkspaceBundle(bundle, forked.branch.branchId);
      const reloaded = snapshots[countBeforeLoad] ?? snapshots[snapshots.length - 1]!;
      expect(reloaded.activeBranchId).toBe(forked.branch.branchId);
      expect(reloaded.replicationSummary).toBeDefined();
    } finally {
      client.dispose();
    }
  }, 15_000);

  it("executes 1.2.0 resilience topology in worker, streams queue/breaker/rate telemetry & queue previews, supports resilience forks & live clock/disk faults with Node parity", async () => {
    const resilienceExp: ExperimentDefinitionV1 = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
      engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
      metadata: {
        id: "studio-p44-resilience-worker-test",
        name: "Studio P4.4 Resilience Worker Integration"
      },
      seed: 4401,
      termination: {
        maxVirtualTimeMs: 900,
        stopWhenIdle: true
      },
      nodes: [
        {
          id: "client-1",
          kind: "client",
          label: "Client",
          position: { x: 40, y: 120 },
          config: {
            targetId: "app-1",
            arrivalPattern: "constant",
            rateRps: 40,
            maxRequests: 18,
            requestTimeoutMs: 450,
            readRatio: 0,
            attachIdempotencyKey: true,
            retryPolicy: {
              maxAttempts: 3,
              perAttemptTimeoutMs: 140,
              backoffStrategy: "EXPONENTIAL",
              baseBackoffMs: 15,
              maxBackoffMs: 80,
              jitterMode: "FULL"
            },
            circuitBreaker: {
              enabled: true,
              slidingWindowSize: 6,
              minimumNumberOfCalls: 3,
              failureRateThreshold: 0.5,
              openDurationMs: 120,
              halfOpenMaxCalls: 2,
              halfOpenSuccessThreshold: 1,
              cooldownClockMode: "LOCAL_CLOCK"
            }
          }
        },
        {
          id: "app-1",
          kind: "app_server",
          label: "Producer API",
          position: { x: 240, y: 120 },
          config: {
            serviceTimeMs: 4,
            maxConcurrency: 8,
            maxQueueDepth: 24,
            downstreamTargetId: "mq-1",
            downstreamTimeoutMs: 350,
            downstreamQueueTarget: true,
            rateLimiter: {
              enabled: true,
              bucketCapacity: 4,
              refillRatePerSec: 18,
              tokensPerRequest: 1,
              exceededPolicy: "REJECT_429",
              maxQueueDepth: 0
            }
          }
        },
        {
          id: "mq-1",
          kind: "message_queue",
          label: "Order Queue",
          position: { x: 440, y: 120 },
          config: {
            consumerIds: ["db-1"],
            deliveryGuarantee: "AT_LEAST_ONCE",
            producerAckMode: "ON_ENQUEUE",
            maxQueueDepth: 3,
            maxInFlightDeliveries: 2,
            maxDeliveries: 2,
            ackTimeoutMs: 120,
            redeliveryDelayMs: 10,
            maxDlqDepth: 16,
            overflowPolicy: "REJECT_NEW",
            durabilityMode: "DURABLE_LOG",
            idempotency: {
              enabled: true,
              ttlMs: 3_000,
              maxEntries: 64,
              inFlightPolicy: "COALESCE_WAITERS",
              durability: "PERSISTENT"
            }
          }
        },
        {
          id: "db-1",
          kind: "database",
          label: "Ledger DB",
          position: { x: 640, y: 120 },
          config: {
            readLatencyMs: 6,
            writeLatencyMs: 28,
            maxConnections: 2,
            maxQueueDepth: 12,
            idempotency: {
              enabled: true,
              ttlMs: 3_000,
              maxEntries: 64,
              inFlightPolicy: "COALESCE_WAITERS",
              durability: "PERSISTENT"
            }
          }
        }
      ],
      links: [
        {
          id: "l-c-a",
          sourceId: "client-1",
          targetId: "app-1",
          forward: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-a-mq",
          sourceId: "app-1",
          targetId: "mq-1",
          forward: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-mq-db",
          sourceId: "mq-1",
          targetId: "db-1",
          forward: { baseLatencyMs: 4, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 4, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        }
      ],
      faults: [
        {
          id: "fault-disk-slow",
          atTimeMs: 140,
          type: "DISK_SLOW_IO",
          targetId: "db-1",
          addedLatencyMs: 85,
          ioScope: "WRITES_ONLY",
          durationMs: 240
        },
        {
          id: "fault-clock-skew",
          atTimeMs: 200,
          type: "CLOCK_SKEW",
          targetId: "mq-1",
          offsetMs: 400,
          durationMs: 200
        }
      ],
      recordedCommands: []
    };

    const nodeSim = hydrateExperiment(resilienceExp);
    const nodeOut = nodeSim.engine.runToCompletion();
    const nodeSummary = nodeSim.resilienceMonitor!.getSummary();

    const snapshots: SimulationTelemetrySnapshot[] = [];
    const client = new SimulationWorkerClient({
      workerFactory: () => new SimulationWorker(),
      heartbeatIntervalMs: 0,
      onTelemetry: (s) => snapshots.push(s)
    });

    try {
      await client.initExperiment(resilienceExp);
      await client.setAutoCheckpointPolicy({ mode: "INTERVAL_TIME", everyVirtualMs: 100 });
      await client.run("MAX");
      const trunkDone = await waitForTelemetry(
        snapshots,
        (s) => s.activeBranchId === "trunk" && s.runStatus === "COMPLETED_BY_CONDITION"
      );

      expect(trunkDone.canonicalStateHash).toBe(nodeOut.canonicalStateHash);
      expect(trunkDone.resilienceSummary).toEqual(nodeSummary);
      expect((trunkDone.resilienceSummary?.totalTransportAttempts ?? 0)).toBeGreaterThan(0);
      expect((trunkDone.resilienceSummary?.brokerAccepted ?? 0)).toBeGreaterThan(0);
      expect((trunkDone.resilienceSummary?.diskSlowIoOps ?? 0)).toBeGreaterThan(0);
      expect((trunkDone.resilienceSummary?.clockSkewEvents ?? 0)).toBeGreaterThan(0);
      expect((trunkDone.resilienceTimeSeries ?? []).length).toBeGreaterThanOrEqual(2);
      expect(trunkDone.resilienceNodeDetails?.["mq-1"]).toBeDefined();
      expect((trunkDone.resilienceNodeDetails?.["mq-1"]?.queuedPreview.length ?? 0)).toBeLessThanOrEqual(24);
      expect((trunkDone.resilienceNodeDetails?.["mq-1"]?.dlqPreview.length ?? 0)).toBeLessThanOrEqual(24);

      // Step + inject live DISK_FAILURE and verify recordedCommands replay determinism
      await client.reset();
      for (let i = 0; i < 6; i += 1) {
        await client.step();
      }
      await client.injectFault({ type: "DISK_FAILURE", targetId: "db-1", mode: "FAIL_WRITES" });
      await client.run("MAX");
      const afterDiskFail = await waitForTelemetry(
        snapshots,
        (s) =>
          s.recordedCommands.some((c) => c.action.kind === "DISK_FAILURE") &&
          s.runStatus === "COMPLETED_BY_CONDITION"
      );
      expect((afterDiskFail.resilienceSummary?.diskIoErrors ?? 0)).toBeGreaterThan(0);

      const replayNode = hydrateExperiment({
        ...resilienceExp,
        recordedCommands: afterDiskFail.recordedCommands.map((c) => ({
          commandSeq: c.commandSeq,
          atTimeUs: c.atTimeUs,
          afterSeq: c.afterSeq,
          action: {
            kind: c.action.kind as ExperimentDefinitionV1["recordedCommands"][number]["action"]["kind"],
            targetId: c.action.targetId,
            params: c.action.params as Record<string, string | number | boolean>
          }
        }))
      });
      expect(replayNode.engine.runToCompletion().canonicalStateHash).toBe(
        afterDiskFail.canonicalStateHash
      );

      // Re-run clean trunk, capture checkpoint, fork with resilient tuning, and verify BranchResilienceComparison
      snapshots.length = 0;
      await client.initExperiment(resilienceExp);
      await client.setAutoCheckpointPolicy({ mode: "INTERVAL_TIME", everyVirtualMs: 100 });
      await client.run("MAX");
      const cleanTrunk = await waitForTelemetry(
        snapshots,
        (s) => s.activeBranchId === "trunk" && s.runStatus === "COMPLETED_BY_CONDITION"
      );
      const forkCkpt = cleanTrunk.checkpoints.find((c) => c.branchId === "trunk" && c.virtualTimeUs > 0)!;
      expect(forkCkpt).toBeDefined();

      const forked = await client.forkAndMutateBranch({
        parentCheckpointId: forkCkpt.checkpointId,
        name: "higher-capacity-resilience",
        mutations: [
          {
            kind: "UPDATE_RATE_LIMITER",
            targetId: "app-1",
            rateLimiter: {
              enabled: true,
              bucketCapacity: 32,
              refillRatePerSec: 200,
              tokensPerRequest: 1,
              exceededPolicy: "REJECT_429",
              maxQueueDepth: 0
            }
          },
          {
            kind: "UPDATE_QUEUE_CONFIG",
            targetId: "mq-1",
            maxQueueDepth: 32,
            maxInFlightDeliveries: 8,
            ackTimeoutMs: 300,
            overflowPolicy: "DEAD_LETTER_NEW"
          }
        ]
      });

      await client.run("MAX");
      await waitForTelemetry(
        snapshots,
        (s) => s.activeBranchId === forked.branch.branchId && s.runStatus === "COMPLETED_BY_CONDITION"
      );

      const cmp = await client.compareBranches({
        branchIdA: "trunk",
        branchIdB: forked.branch.branchId,
        windowMode: "SHARED_HORIZON"
      });
      expect(cmp.resilience).toBeDefined();
      expect(cmp.resilience!.branchA).not.toBeNull();
      expect(cmp.resilience!.branchB).not.toBeNull();

      const bundle = await client.exportWorkspaceBundle("2026-12-08T12:00:00.000Z");
      const countBeforeLoad = snapshots.length;
      await client.loadWorkspaceBundle(bundle, forked.branch.branchId);
      const reloaded = snapshots[countBeforeLoad] ?? snapshots[snapshots.length - 1]!;
      expect(reloaded.activeBranchId).toBe(forked.branch.branchId);
      expect(reloaded.resilienceSummary).toBeDefined();
    } finally {
      client.dispose();
    }
  }, 15_000);

  it("executes Schema 1.3.0 Raft consensus in worker, streams bounded <=24 log previews, clusters/elections/invariants, and forks UPDATE_CONSENSUS_CONFIG with Node hash parity", async () => {
    const clusterIds = ["raft-1", "raft-2", "raft-3"];
    const consExp: ExperimentDefinitionV1 = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_3,
      engineCompatibility: CONSENSUS_ENGINE_COMPATIBILITY,
      metadata: {
        id: "worker-cons-1-3",
        name: "Worker Consensus Parity Test"
      },
      seed: "worker-cons-seed",
      termination: {
        maxVirtualTimeMs: 1_200,
        stopWhenIdle: false
      },
      nodes: [
        {
          id: "client-1",
          kind: "client",
          label: "Client",
          position: { x: 40, y: 160 },
          config: {
            targetId: "app-1",
            arrivalPattern: "finite_batch",
            rateRps: 60,
            maxRequests: 36,
            requestTimeoutMs: 700,
            readRatio: 0.35,
            keySpaceSize: 8
          }
        },
        {
          id: "app-1",
          kind: "app_server",
          label: "Gateway",
          position: { x: 220, y: 160 },
          config: {
            serviceTimeMs: 2,
            maxConcurrency: 32,
            maxQueueDepth: 64,
            downstreamTargetId: "raft-1",
            downstreamConsensusTargets: clusterIds,
            downstreamTimeoutMs: 500,
            raftReadConsistency: "READ_AS_LOG_ENTRY"
          }
        },
        ...clusterIds.map((id, idx) => ({
          id,
          kind: "raft_node" as const,
          label: `Raft ${String(idx + 1)}`,
          position: { x: 440, y: 60 + idx * 110 },
          config: {
            clusterId: "cluster-w",
            clusterNodeIds: clusterIds,
            storageMode: "DURABLE_ATOMIC_FSYNC",
            readConsistency: "READ_AS_LOG_ENTRY",
            heartbeatIntervalMs: 15,
            electionTimeoutMinMs: 70,
            electionTimeoutMaxMs: 120,
            diskFlushLatencyMs: 1
          }
        }))
      ],
      links: [
        {
          id: "l-ca",
          sourceId: "client-1",
          targetId: "app-1",
          forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        ...clusterIds.map((id) => ({
          id: `l-app-${id}`,
          sourceId: "app-1",
          targetId: id,
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED" as const, preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED" as const, preserveFifoOrder: true }
        })),
        {
          id: "l-r1-r2",
          sourceId: "raft-1",
          targetId: "raft-2",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED" as const, preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED" as const, preserveFifoOrder: true }
        },
        {
          id: "l-r1-r3",
          sourceId: "raft-1",
          targetId: "raft-3",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED" as const, preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED" as const, preserveFifoOrder: true }
        },
        {
          id: "l-r2-r3",
          sourceId: "raft-2",
          targetId: "raft-3",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED" as const, preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED" as const, preserveFifoOrder: true }
        }
      ],
      faults: [],
      recordedCommands: []
    };

    const nodeSim = hydrateExperiment(consExp);
    const nodeSummary = nodeSim.engine.runToCompletion();
    expect(nodeSummary.status).toBe("COMPLETED_BY_CONDITION");

    const snapshots: SimulationTelemetrySnapshot[] = [];
    const client = new SimulationWorkerClient({
      workerFactory: () => new SimulationWorker(),
      onTelemetry: (snap) => snapshots.push(snap)
    });

    try {
      await client.initExperiment(consExp);
      await client.setAutoCheckpointPolicy({ mode: "INTERVAL_TIME", everyVirtualMs: 400 });
      await client.run("MAX");
      const trunkDone = await waitForTelemetry(
        snapshots,
        (s) => s.activeBranchId === "trunk" && s.runStatus === "COMPLETED_BY_CONDITION"
      );

      expect(trunkDone.canonicalStateHash).toBe(nodeSummary.canonicalStateHash);
      expect(trunkDone.consensusSummary).toBeDefined();
      expect(trunkDone.consensusSummary!.clusterCount).toBe(1);
      expect(trunkDone.consensusSummary!.nodeCount).toBe(3);
      expect(trunkDone.consensusSummary!.leaderCountCurrent).toBe(1);
      expect(trunkDone.consensusSummary!.invariantViolationsTotal).toBe(0);
      expect(trunkDone.consensusTimeSeries!.length).toBeGreaterThan(2);

      // Bounded <=24 log & KV preview check + real cluster observation check
      expect(trunkDone.consensusClusters).toHaveLength(1);
      const clusterView = trunkDone.consensusClusters![0]!;
      expect(clusterView.quorumSize).toBe(2);
      expect(clusterView.observedLeaders).toHaveLength(1);
      expect(clusterView.observedLeaders[0]!.reachablePeersCount).toBe(2);
      expect(clusterView.invariantReport.electionHistory.length).toBeGreaterThanOrEqual(1);

      const leaderDetail = trunkDone.consensusNodeDetails![clusterView.observedLeaders[0]!.nodeId]!;
      expect(leaderDetail.durableLogLength).toBeGreaterThan(24);
      expect(leaderDetail.logPreview.length).toBeLessThanOrEqual(24);
      expect(leaderDetail.logTruncatedCount).toBe(leaderDetail.durableLogLength - 24);
      expect(leaderDetail.peerProgress).toHaveLength(2);

      const forkCkpt = trunkDone.checkpoints.find((c) => c.branchId === "trunk" && c.virtualTimeUs > 0)!;
      expect(forkCkpt).toBeDefined();

      const forked = await client.forkAndMutateBranch({
        parentCheckpointId: forkCkpt.checkpointId,
        name: "stale-read-branch",
        mutations: [
          {
            kind: "UPDATE_CONSENSUS_CONFIG",
            targetId: "raft-1",
            applyToCluster: true,
            readConsistency: "STALE_LOCAL_READ",
            heartbeatIntervalMs: 12,
            electionTimeoutMinMs: 60,
            electionTimeoutMaxMs: 100,
            diskFlushLatencyMs: 2
          }
        ]
      });

      await client.run("MAX");
      const branchDone = await waitForTelemetry(
        snapshots,
        (s) => s.activeBranchId === forked.branch.branchId && s.runStatus === "COMPLETED_BY_CONDITION"
      );
      expect(branchDone.consensusSummary!.invariantViolationsTotal).toBe(0);

      const cmp = await client.compareBranches({
        branchIdA: "trunk",
        branchIdB: forked.branch.branchId,
        windowMode: "SHARED_HORIZON"
      });
      expect(cmp.consensus).toBeDefined();
      expect(cmp.consensus!.branchA).not.toBeNull();
      expect(cmp.consensus!.branchB).not.toBeNull();
      expect(cmp.consensus!.deltas.invariantViolationsTotalDelta).toBe(0);
    } finally {
      client.dispose();
    }
  }, 15_000);
});
