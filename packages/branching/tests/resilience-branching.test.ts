import { describe, expect, it } from "vitest";
import { ParadoxError, msToUs } from "@paradox/core";
import { computeTraceDigest } from "@paradox/trace";
import {
  EXPERIMENT_SCHEMA_VERSION,
  EXPERIMENT_SCHEMA_VERSION_1_2,
  RESILIENCE_ENGINE_COMPATIBILITY,
  SUPPORTED_ENGINE_COMPATIBILITY,
  hydrateExperiment,
  type ExperimentDefinitionV1
} from "@paradox/schema";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  compareBranches,
  createBranchComparisonSession,
  exportBranchAsExperimentV1,
  parseAndValidateWorkspaceBundleJson,
  serializeWorkspaceBundle
} from "../src/index.js";

function makeResilienceBranchExperiment(overrides?: {
  queueDepth?: number;
  rateLimitPerSec?: number;
  maxRequests?: number;
  maxVirtualTimeMs?: number;
}): ExperimentDefinitionV1 {
  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
    engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
    metadata: {
      id: "exp-res-branch-1",
      name: "Resilience Branching & Comparison"
    },
    seed: "res-branch-seed",
    termination: {
      maxVirtualTimeMs: overrides?.maxVirtualTimeMs ?? 1_100,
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
          rateRps: 60,
          maxRequests: overrides?.maxRequests ?? 24,
          requestTimeoutMs: 750,
          readRatio: 0,
          attachIdempotencyKey: true,
          retryPolicy: {
            maxAttempts: 2,
            perAttemptTimeoutMs: 160,
            backoffStrategy: "EXPONENTIAL",
            baseBackoffMs: 12,
            maxBackoffMs: 48,
            jitterMode: "NONE",
            retryOnUncertainTimeout: true,
            retryBudget: {
              enabled: true,
              windowMs: 4_000,
              maxRetryRatio: 0.4,
              minRetriesInWindow: 2
            }
          },
          circuitBreaker: {
            enabled: true,
            slidingWindowSize: 8,
            minimumNumberOfCalls: 3,
            failureRateThreshold: 0.5,
            openDurationMs: 120,
            halfOpenMaxCalls: 2,
            halfOpenSuccessThreshold: 1,
            cooldownClockMode: "CANONICAL"
          }
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server",
        position: { x: 200, y: 120 },
        config: {
          serviceTimeMs: 4,
          maxConcurrency: 8,
          maxQueueDepth: 32,
          downstreamTargetId: "mq-1",
          downstreamTimeoutMs: 500,
          downstreamQueueTarget: true,
          rateLimiter: {
            enabled: true,
            bucketCapacity: 6,
            refillRatePerSec: overrides?.rateLimitPerSec ?? 20,
            tokensPerRequest: 1,
            exceededPolicy: "REJECT_429",
            maxQueueDepth: 0
          }
        }
      },
      {
        id: "mq-1",
        kind: "message_queue",
        label: "Queue",
        position: { x: 400, y: 120 },
        config: {
          consumerIds: ["db-1"],
          deliveryGuarantee: "AT_LEAST_ONCE",
          producerAckMode: "ON_ENQUEUE",
          maxQueueDepth: overrides?.queueDepth ?? 3,
          maxInFlightDeliveries: 2,
          maxDeliveries: 2,
          ackTimeoutMs: 180,
          redeliveryDelayMs: 15,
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
        label: "DB",
        position: { x: 600, y: 120 },
        config: {
          readLatencyMs: 8,
          writeLatencyMs: 25,
          maxConnections: 2,
          maxQueueDepth: 16,
          idempotency: {
            enabled: true,
            ttlMs: 3_000,
            maxEntries: 128,
            inFlightPolicy: "COALESCE_WAITERS",
            durability: "PERSISTENT"
          }
        }
      }
    ],
    links: [
      {
        id: "l-ca",
        sourceId: "client-1",
        targetId: "app-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-am",
        sourceId: "app-1",
        targetId: "mq-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-md",
        sourceId: "mq-1",
        targetId: "db-1",
        forward: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [
      { id: "f-slow-db", atTimeMs: 300, type: "DISK_SLOW_IO", targetId: "db-1", addedLatencyMs: 20, ioScope: "WRITES_ONLY", durationMs: 120 }
    ],
    recordedCommands: []
  };
}

function advanceUntilMs(sim: ReturnType<typeof hydrateExperiment>, targetMs: number): void {
  sim.engine.initialize();
  const targetUs = msToUs(targetMs);
  while (sim.engine.getVirtualTimeUs() < targetUs) {
    if (!sim.engine.step().executed) break;
  }
}

describe("Schema 1.2.0 Checkpoints, Resilience Mutations & Counterfactual Comparison", () => {
  it("restores Schema 1.2.0 checkpoints 3x identically including queue, clock, disk, and ResilienceMonitor state", () => {
    const exp = makeResilienceBranchExperiment();

    const full = hydrateExperiment(exp);
    const fullOut = full.engine.runToCompletion();
    const fullTraceDigest = computeTraceDigest(full.trace);
    const fullResilience = full.resilienceMonitor!.getSummary();

    const traceLineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(traceLineage);
    const branches = new BranchManager(ckpts, traceLineage);
    const { sim } = branches.initTrunkWorkspace(exp);
    advanceUntilMs(sim, 220);

    const mid = branches.recordCheckpointOnBranch({
      sim,
      branchId: "trunk",
      effectiveConfig: exp,
      kind: "MANUAL",
      label: "Midpoint 220ms"
    });
    expect(mid.snapshot.experimentSchemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_2);

    const outTrunk = sim.engine.runToCompletion();
    const trunkSynced = branches.syncBranchProgress("trunk", sim);
    expect(outTrunk.canonicalStateHash).toBe(fullOut.canonicalStateHash);
    expect(
      traceLineage.materializeBranchTrace({
        branch: trunkSynced,
        ancestryForkMarkers: branches.getForkBoundariesForBranch("trunk")
      }).traceDigest
    ).toBe(fullTraceDigest);

    for (let i = 0; i < 3; i++) {
      const restored = ckpts.restoreCheckpoint(mid.checkpointId);
      const outR = restored.sim.engine.runToCompletion();
      expect(outR.canonicalStateHash).toBe(fullOut.canonicalStateHash);
      expect(restored.sim.resilienceMonitor!.getSummary()).toEqual(fullResilience);
    }

    // Unmutated fork reproduces uninterrupted trace digest & canonical hash bit-for-bit
    const unmutated = branches.forkBranch({
      parentCheckpointId: mid.checkpointId,
      name: "unmutated-fork"
    });
    const outFork = unmutated.sim.engine.runToCompletion();
    const forkSynced = branches.syncBranchProgress(unmutated.branch.branchId, unmutated.sim);
    expect(outFork.canonicalStateHash).toBe(fullOut.canonicalStateHash);
    expect(
      traceLineage.materializeBranchTrace({
        branch: forkSynced,
        ancestryForkMarkers: branches.getForkBoundariesForBranch(unmutated.branch.branchId)
      }).traceDigest
    ).toBe(fullTraceDigest);
  });

  it("supports all 5 resilience BranchMutations, preserves historical state cleanly, and computes counterfactual deltas", () => {
    const exp = makeResilienceBranchExperiment({ queueDepth: 2, rateLimitPerSec: 12 });
    const traceLineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(traceLineage);
    const branches = new BranchManager(ckpts, traceLineage);
    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);
    advanceUntilMs(trunkSim, 180);

    const forkCkpt = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      branchId: "trunk",
      effectiveConfig: exp,
      kind: "MANUAL",
      label: "Fork @ 180ms"
    });
    const preForkEvents = trunkSim.trace.exportEvents().slice();

    // Continue trunk under tight queue & rate limiter
    trunkSim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", trunkSim);

    // Reject modifying/removing past faults across fork boundary
    const pastMutExp: ExperimentDefinitionV1 = {
      ...exp,
      faults: [{ id: "f-early", atTimeMs: 50, type: "DISK_FAILURE", targetId: "db-1", mode: "FAIL_WRITES" }]
    };
    const pastTrace = new TraceLineageStore();
    const pastCkpts = new CheckpointManager(pastTrace);
    const pastBranches = new BranchManager(pastCkpts, pastTrace);
    const { sim: pastSim } = pastBranches.initTrunkWorkspace(pastMutExp);
    advanceUntilMs(pastSim, 180);
    const pastFork = pastBranches.recordCheckpointOnBranch({
      sim: pastSim,
      branchId: "trunk",
      effectiveConfig: pastMutExp,
      kind: "MANUAL",
      label: "Past check"
    });
    expect(() =>
      pastBranches.forkBranch({
        parentCheckpointId: pastFork.checkpointId,
        name: "Invalid Past Remove",
        mutations: [{ kind: "REMOVE_FUTURE_FAULT", faultId: "f-early" }]
      })
    ).toThrow(ParadoxError);

    // Counterfactual branch: widen queue + rate limit + increase retries + swap CB + extend idempotency TTL + remove slow IO
    const { branch: hardBranch, baseCheckpoint: hardBase, sim: hardSim } = branches.forkBranch({
      parentCheckpointId: forkCkpt.checkpointId,
      name: "Hardened Config",
      mutations: [
        {
          kind: "UPDATE_RETRY_POLICY",
          targetId: "client-1",
          attachIdempotencyKey: true,
          retryPolicy: {
            maxAttempts: 4,
            perAttemptTimeoutMs: 220,
            backoffStrategy: "EXPONENTIAL",
            baseBackoffMs: 10,
            maxBackoffMs: 80,
            jitterMode: "NONE",
            retryOnUncertainTimeout: true,
            retryBudget: { enabled: true, windowMs: 4_000, maxRetryRatio: 0.9, minRetriesInWindow: 10 }
          }
        },
        {
          kind: "UPDATE_CIRCUIT_BREAKER",
          targetId: "client-1",
          forceResetCircuitBreaker: true,
          circuitBreaker: {
            enabled: true,
            slidingWindowSize: 16,
            minimumNumberOfCalls: 8,
            failureRateThreshold: 0.8,
            openDurationMs: 60,
            halfOpenMaxCalls: 2,
            halfOpenSuccessThreshold: 1,
            cooldownClockMode: "CANONICAL"
          }
        },
        {
          kind: "UPDATE_RATE_LIMITER",
          targetId: "app-1",
          rateLimiter: {
            enabled: true,
            bucketCapacity: 30,
            refillRatePerSec: 200,
            tokensPerRequest: 1,
            exceededPolicy: "QUEUE_UP_TO_CAPACITY",
            maxQueueDepth: 32
          }
        },
        {
          kind: "UPDATE_QUEUE_CONFIG",
          targetId: "mq-1",
          maxQueueDepth: 64,
          maxInFlightDeliveries: 8,
          maxDeliveries: 4,
          ackTimeoutMs: 250,
          overflowPolicy: "DEAD_LETTER_NEW"
        },
        {
          kind: "UPDATE_IDEMPOTENCY_POLICY",
          targetId: "db-1",
          idempotency: {
            enabled: true,
            ttlMs: 10_000,
            maxEntries: 512,
            inFlightPolicy: "COALESCE_WAITERS",
            durability: "PERSISTENT"
          }
        },
        {
          kind: "REMOVE_FUTURE_FAULT",
          faultId: "f-slow-db"
        }
      ]
    });

    hardSim.engine.runToCompletion();
    const hardSynced = branches.syncBranchProgress(hardBranch.branchId, hardSim);

    // Pre-fork history in child trace remains identical to trunk pre-fork snapshot (Correction #9)
    const hardMat = traceLineage.materializeBranchTrace({
      branch: hardSynced,
      ancestryForkMarkers: branches.getForkBoundariesForBranch(hardBranch.branchId)
    });
    const hardPreFork = hardMat.events.filter((e) => e.traceSeq <= forkCkpt.traceCutoffSeq);
    expect(hardPreFork).toEqual(preForkEvents);

    // Compare sync & sliced
    const hydrated = new Map([
      ["trunk", trunkSim],
      [hardBranch.branchId, hardSim]
    ]);
    const report = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: hardBranch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage,
      windowMode: "SHARED_HORIZON",
      hydratedBranches: hydrated
    });

    const session = createBranchComparisonSession({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: hardBranch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage,
      windowMode: "SHARED_HORIZON",
      hydratedBranches: hydrated
    });
    let step = session.stepSlice();
    while (!step.done) {
      step = session.stepSlice();
    }
    expect(step.report).toEqual(report);

    expect(report.resilience).toBeDefined();
    expect(report.resilience!.branchA).toBeDefined();
    expect(report.resilience!.branchB).toBeDefined();
    expect(report.resilience!.deltas.rateLimitRejectedDelta).toBeLessThanOrEqual(0);
    expect(report.resilience!.deltas.attemptAmplificationA).not.toBeNull();
    expect(report.resilience!.deltas.attemptAmplificationB).not.toBeNull();

    // WorkspaceBundleV2 export + SHA-256 verification round-trip & declarative export
    const bundle = branches.exportWorkspaceBundle(exp);
    const rawBundle = serializeWorkspaceBundle(bundle);
    const parsedBundle = parseAndValidateWorkspaceBundleJson(rawBundle);
    expect(parsedBundle.valid).toBe(true);

    const exported = exportBranchAsExperimentV1({
      effectiveConfig: hardBase.snapshot.effectiveConfig,
      branchName: hardBranch.name
    });
    expect(exported.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_2);
  });

  it("supports ADD_NODE / REMOVE_NODE on message_queue and omits resilience summary on non-resilience 1.0.0 runs", () => {
    const base: ExperimentDefinitionV1 = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION,
      engineCompatibility: SUPPORTED_ENGINE_COMPATIBILITY,
      metadata: { id: "plain-v1", name: "Plain v1.0.0" },
      seed: "plain-seed",
      termination: { maxVirtualTimeMs: 250, stopWhenIdle: true },
      nodes: [
        {
          id: "c1",
          kind: "client",
          label: "Client",
          position: { x: 0, y: 0 },
          config: { targetId: "a1", arrivalPattern: "finite_batch", rateRps: 20, maxRequests: 4, requestTimeoutMs: 150, readRatio: 0.8 }
        },
        {
          id: "a1",
          kind: "app_server",
          label: "App",
          position: { x: 100, y: 0 },
          config: { serviceTimeMs: 4, maxConcurrency: 4, maxQueueDepth: 8 }
        }
      ],
      links: [
        {
          id: "l1",
          sourceId: "c1",
          targetId: "a1",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        }
      ],
      faults: [],
      recordedCommands: []
    };

    const traceLineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(traceLineage);
    const branches = new BranchManager(ckpts, traceLineage);
    const { sim: simA } = branches.initTrunkWorkspace(base);
    advanceUntilMs(simA, 80);
    const fk = branches.recordCheckpointOnBranch({
      sim: simA,
      branchId: "trunk",
      effectiveConfig: base,
      kind: "MANUAL",
      label: "Fork"
    });
    simA.engine.runToCompletion();
    branches.syncBranchProgress("trunk", simA);

    const { branch: b2, sim: simB } = branches.forkBranch({
      parentCheckpointId: fk.checkpointId,
      name: "Faster App",
      mutations: [{ kind: "UPDATE_NODE_PROCESSING", targetId: "a1", serviceTimeMs: 1 }]
    });
    simB.engine.runToCompletion();
    branches.syncBranchProgress(b2.branchId, simB);

    const plainReport = compareBranches({
      baseExperiment: base,
      branchIdA: "trunk",
      branchIdB: b2.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage
    });
    expect(plainReport.resilience).toBeUndefined();

    // Schema 1.2.0 dynamic ADD_NODE (app-2 consumer) + REMOVE_NODE consumer sync
    const resExp = makeResilienceBranchExperiment();
    const rTrace = new TraceLineageStore();
    const rCkpt = new CheckpointManager(rTrace);
    const rBranches = new BranchManager(rCkpt, rTrace);
    const { sim: rSim } = rBranches.initTrunkWorkspace(resExp);
    advanceUntilMs(rSim, 50);
    const rf = rBranches.recordCheckpointOnBranch({
      sim: rSim,
      branchId: "trunk",
      effectiveConfig: resExp,
      kind: "MANUAL",
      label: "Before topology change"
    });
    const { baseCheckpoint: addBase, sim: addConsumerSim } = rBranches.forkBranch({
      parentCheckpointId: rf.checkpointId,
      name: "Add Consumer App-2",
      mutations: [
        {
          kind: "ADD_NODE",
          node: {
            id: "app-2",
            kind: "app_server",
            label: "Consumer 2",
            position: { x: 400, y: 260 },
            config: { serviceTimeMs: 3, maxConcurrency: 4, maxQueueDepth: 8 }
          }
        },
        {
          kind: "ADD_LINK",
          link: {
            id: "l-mq-app2",
            sourceId: "mq-1",
            targetId: "app-2",
            forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
            reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
          }
        },
        {
          kind: "UPDATE_QUEUE_CONFIG",
          targetId: "mq-1",
          consumerIds: ["db-1", "app-2"]
        },
        {
          kind: "ADD_FUTURE_FAULT",
          fault: { id: "f-skew-mq", atTimeMs: 120, type: "CLOCK_SKEW", targetId: "mq-1", offsetMs: 40, durationMs: 80 }
        }
      ]
    });
    const addOut = addConsumerSim.engine.runToCompletion();
    expect(addOut.status).toBe("COMPLETED_BY_CONDITION");
    const mqNode = addBase.snapshot.effectiveConfig.nodes.find((n) => n.id === "mq-1");
    expect(mqNode?.kind === "message_queue" && mqNode.config.consumerIds).toEqual(["db-1", "app-2"]);

    // Now fork to remove app-2 cleanly and verify consumerIds automatically prunes back to ["db-1"]
    const cp2 = rBranches.recordCheckpointOnBranch({
      sim: addConsumerSim,
      branchId: addBase.branchId,
      effectiveConfig: addBase.snapshot.effectiveConfig,
      kind: "MANUAL",
      label: "After add consumer"
    });
    const removedConsumer = rBranches.forkBranch({
      parentCheckpointId: cp2.checkpointId,
      name: "Remove app-2",
      mutations: [
        { kind: "REMOVE_LINK", targetId: "l-mq-app2" },
        { kind: "REMOVE_NODE", targetId: "app-2" }
      ]
    });
    const mqAfter = removedConsumer.baseCheckpoint.snapshot.effectiveConfig.nodes.find((n) => n.id === "mq-1");
    expect(mqAfter?.kind === "message_queue" && mqAfter.config.consumerIds).toEqual(["db-1"]);
  });
});
