import { describe, expect, it } from "vitest";
import { deepCloneJson, msToUs } from "@paradox/core";
import {
  BRANCHING_LIMITS,
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  captureSnapshotV2,
  compareBranches,
  parseAndValidateWorkspaceBundleJson,
  serializeWorkspaceBundle,
  verifyAndRestoreSnapshotV2
} from "@paradox/branching";
import { faultInputToExternalCommand } from "@paradox/faults";
import {
  hydrateExperiment,
  validateExperiment,
  type ExperimentDefinitionV1
} from "@paradox/schema";
import { computeTraceDigest } from "@paradox/trace";
import {
  LAB_RESIL_CASCADING_OVERLOAD,
  LAB_RESIL_CIRCUIT_BREAKER_RECOVERY,
  LAB_RESIL_CLOCK_SKEW_ANOMALIES,
  LAB_RESIL_COUNTERFACTUAL_COMPARISON,
  LAB_RESIL_DISK_FAILURE_DURABILITY,
  LAB_RESIL_QUEUE_BACKPRESSURE,
  LAB_RESIL_RATE_LIMITER_SHAPING,
  LAB_RESIL_RETRY_STORM_BACKOFF,
  getReferenceLabById
} from "../src/index.js";

const RESILIENCE_LABS = [
  LAB_RESIL_QUEUE_BACKPRESSURE,
  LAB_RESIL_RETRY_STORM_BACKOFF,
  LAB_RESIL_CIRCUIT_BREAKER_RECOVERY,
  LAB_RESIL_RATE_LIMITER_SHAPING,
  LAB_RESIL_CLOCK_SKEW_ANOMALIES,
  LAB_RESIL_DISK_FAILURE_DURABILITY,
  LAB_RESIL_CASCADING_OVERLOAD,
  LAB_RESIL_COUNTERFACTUAL_COMPARISON
] as const;

describe("@paradox/labs resilience scenarios (12–19), invariants & adversarial stress", () => {
  it("validates all 8 resilience labs (12–19) cleanly against schema 1.2.0", () => {
    for (const lab of RESILIENCE_LABS) {
      expect(getReferenceLabById(lab.id)?.id).toBe(lab.id);
      expect(getReferenceLabById(lab.slug)?.id).toBe(lab.id);
      const res = validateExperiment(lab.definition);
      expect(res.valid, `${lab.id} invalid: ${JSON.stringify(res.issues)}`).toBe(true);
      expect(res.issues, `${lab.id} warnings/errors`).toEqual([]);
      expect(lab.definition.schemaVersion).toBe("1.2.0");
    }
  });

  it("12-resil-queue-backpressure: hits backpressure watermark & REJECT_NEW limit, then drains cleanly", () => {
    const sim = hydrateExperiment(LAB_RESIL_QUEUE_BACKPRESSURE.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs);
    expect(metrics.generatedRequests).toBe(48);
    expect(metrics.completedRequests + metrics.failedRequests + metrics.pendingRequests).toBe(48);
    expect(metrics.pendingRequests).toBe(0);

    const res = sim.resilienceMonitor!.getSummary();
    expect(res.brokerAccepted).toBeGreaterThan(0);
    expect(res.brokerRejectedFull).toBeGreaterThan(0);
    expect(res.consumerExecutionsSucceeded).toBe(res.brokerAccepted);

    const backpressureEvents = sim.trace.getAll().filter((e) => e.type === "MQ_BACKPRESSURE_ACTIVE");
    expect(backpressureEvents.length).toBeGreaterThan(0);

    const mqTel = sim.getNodeTelemetry().find((n) => n.id === "mq-1")!;
    expect(mqTel.queueDepth).toBe(0);
    expect(mqTel.activeSlots).toBe(0);
  });

  it("13-resil-retry-storm-backoff: amplifies attempts under spike, caps via RetryBudget, and preserves write idempotency", () => {
    const sim = hydrateExperiment(LAB_RESIL_RETRY_STORM_BACKOFF.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs);
    expect(metrics.generatedRequests).toBe(70);
    expect(metrics.completedRequests + metrics.failedRequests + metrics.pendingRequests).toBe(70);

    const res = sim.resilienceMonitor!.getSummary();
    expect(res.totalTransportAttempts).toBeGreaterThan(res.logicalRequestsStarted);
    expect(res.retryAttemptsSent).toBeGreaterThan(0);
    expect(res.retriesSuppressedByBudget).toBeGreaterThan(0);
    expect(res.duplicateMutationsExecuted).toBe(0);
  });

  it("14-resil-circuit-breaker-recovery: verifies full CLOSED -> OPEN -> HALF_OPEN -> CLOSED transition cycle", () => {
    const sim = hydrateExperiment(LAB_RESIL_CIRCUIT_BREAKER_RECOVERY.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const res = sim.resilienceMonitor!.getSummary();
    expect(res.circuitBreakerRejections).toBeGreaterThan(0);
    expect(res.circuitBreakerTransitions).toBeGreaterThanOrEqual(3);

    const transitionEvents = sim.trace.getAll().filter((e) => e.type === "CIRCUIT_BREAKER_STATE_CHANGED");
    const statesObserved = transitionEvents.map(
      (e) => (e.stateAfter as { readonly state?: string } | undefined)?.state
    );
    expect(statesObserved).toContain("OPEN");
    expect(statesObserved).toContain("HALF_OPEN");
    expect(statesObserved).toContain("CLOSED");

    const clientTel = sim.getNodeTelemetry().find((n) => n.id === "client-1")!;
    expect(clientTel.extra?.circuitBreakerState).toBe("CLOSED");
  });

  it("15-resil-rate-limiter-shaping: sheds burst excess via 429 while shielding downstream DB connections", () => {
    const sim = hydrateExperiment(LAB_RESIL_RATE_LIMITER_SHAPING.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs);
    expect(metrics.completedRequests + metrics.failedRequests + metrics.pendingRequests).toBe(
      metrics.generatedRequests
    );
    expect(metrics.failedByReason["RATE_LIMITED_429"] ?? 0).toBeGreaterThan(0);
    expect(metrics.failedByReason["DB_SATURATED_503"] ?? 0).toBe(0);

    const res = sim.resilienceMonitor!.getSummary();
    expect(res.rateLimitRejected).toBeGreaterThan(0);
    expect(res.rateLimitAllowed).toBeGreaterThan(0);
    expect(metrics.components["db-1"]!.utilization).toBeLessThan(0.75);
  });

  it("16-resil-clock-skew-anomalies: keeps canonical SimTimeUs strictly monotonic while local clock skew induces lease anomalies", () => {
    const sim = hydrateExperiment(LAB_RESIL_CLOCK_SKEW_ANOMALIES.definition);
    sim.engine.initialize();

    let prevTimeUs = -1;
    while (true) {
      const step = sim.engine.step();
      const nowUs = sim.engine.getVirtualTimeUs();
      expect(nowUs).toBeGreaterThanOrEqual(prevTimeUs);
      prevTimeUs = nowUs;
      if (!step.executed) break;
    }
    expect(sim.engine.getRunStatus()).toBe("COMPLETED_BY_CONDITION");

    const res = sim.resilienceMonitor!.getSummary();
    expect(res.clockSkewEvents).toBeGreaterThanOrEqual(2);
    expect(res.clockSkewTimersRescheduled).toBeGreaterThan(0);
    expect(res.clockSkewAnomalies).toBeGreaterThan(0);
  });

  it("17-resil-disk-failure-durability: couples DISK_FAILURE WAL flush failures directly to ACKED_WRITE_LOST on VOLATILE_TAIL_LOSS crash", () => {
    const sim = hydrateExperiment(LAB_RESIL_DISK_FAILURE_DURABILITY.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const res = sim.resilienceMonitor!.getSummary();
    expect(res.diskSlowIoOps).toBeGreaterThan(0);
    expect(res.diskIoErrors).toBeGreaterThan(0);
    expect(res.diskWalFlushFailures).toBeGreaterThan(0);

    const repl = sim.replicationMonitor!.getSummary();
    expect(repl.ackedWritesLost).toBeGreaterThan(0);
  });

  it("18-resil-cascading-overload: coordinates rate limits, retry budgets, breaker shedding & DLQ routing across disk slowdown cascade", () => {
    const sim = hydrateExperiment(LAB_RESIL_CASCADING_OVERLOAD.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const res = sim.resilienceMonitor!.getSummary();
    expect(res.diskSlowIoOps).toBeGreaterThan(0);
    expect(res.rateLimitRejected).toBeGreaterThan(0);
    expect(res.circuitBreakerRejections + res.retriesSuppressedByBudget + res.dlqMovedTotal).toBeGreaterThan(0);
    expect(res.duplicateMutationsExecuted).toBe(0);
  });

  it("19-resil-counterfactual-comparison: Divergence fork eliminates duplicate unkeyed writes & cuts retry amplification", () => {
    const exp = LAB_RESIL_COUNTERFACTUAL_COMPARISON.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);

    const { sim } = branches.initTrunkWorkspace(exp);
    sim.engine.initialize();
    while (sim.engine.getVirtualTimeUs() < msToUs(300)) {
      if (!sim.engine.step().executed) break;
    }

    const forkCkpt = branches.recordCheckpointOnBranch({
      sim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL",
      label: "Before latency spike @ 300ms",
      pinned: true,
      createdAtIso: "2026-12-08T19:15:00.000Z"
    });

    const trunkOut = sim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", sim);
    expect(trunkOut.status).toBe("COMPLETED_BY_CONDITION");
    const trunkRes = sim.resilienceMonitor!.getSummary();
    expect(trunkRes.duplicateMutationsExecuted).toBeGreaterThan(0);

    const forked = branches.forkBranch({
      parentCheckpointId: forkCkpt.checkpointId,
      name: "keyed-jittered-breaker",
      mutations: [
        {
          kind: "UPDATE_RETRY_POLICY",
          targetId: "client-1",
          attachIdempotencyKey: true,
          retryPolicy: {
            maxAttempts: 4,
            perAttemptTimeoutMs: 220,
            backoffStrategy: "EXPONENTIAL",
            baseBackoffMs: 25,
            maxBackoffMs: 200,
            jitterMode: "FULL",
            allowNonIdempotentWriteRetries: false,
            retryOnUncertainTimeout: false,
            retryBudget: {
              enabled: true,
              windowMs: 1_500,
              maxRetryRatio: 0.3,
              minRetriesInWindow: 1
            }
          }
        },
        {
          kind: "UPDATE_CIRCUIT_BREAKER",
          targetId: "client-1",
          circuitBreaker: {
            enabled: true,
            slidingWindowSize: 8,
            minimumNumberOfCalls: 4,
            failureRateThreshold: 0.5,
            openDurationMs: 200,
            halfOpenMaxCalls: 2,
            halfOpenSuccessThreshold: 1,
            cooldownClockMode: "CANONICAL"
          }
        },
        {
          kind: "UPDATE_IDEMPOTENCY_POLICY",
          targetId: "db-1",
          idempotency: {
            enabled: true,
            ttlMs: 4_000,
            maxEntries: 256,
            inFlightPolicy: "COALESCE_WAITERS",
            durability: "PERSISTENT"
          }
        }
      ]
    });

    const forkOut = forked.sim.engine.runToCompletion();
    branches.syncBranchProgress(forked.branch.branchId, forked.sim);
    expect(forkOut.status).toBe("COMPLETED_BY_CONDITION");

    const cmp = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: forked.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON"
    });
    expect(cmp.resilience).toBeDefined();
    expect(cmp.resilience!.deltas.duplicateMutationsExecutedDelta).toBeLessThan(0);
    expect(cmp.resilience!.deltas.retryAttemptsSentDelta).toBeLessThan(0);

    const bundle = branches.exportWorkspaceBundle(exp, "2026-12-08T19:20:00.000Z");
    const parsed = parseAndValidateWorkspaceBundleJson(serializeWorkspaceBundle(bundle));
    expect(parsed.valid).toBe(true);
    expect(parsed.bundle?.baseExperiment.schemaVersion).toBe("1.2.0");
  });

  it("enforces 4-way determinism equivalence (repeat, step, 3x snapshot restore, live command replay) across labs 12–19", () => {
    for (const lab of RESILIENCE_LABS) {
      const simCont = hydrateExperiment(lab.definition);
      const outCont = simCont.engine.runToCompletion();
      const digestCont = computeTraceDigest(simCont.trace);
      expect(outCont.status).toBe("COMPLETED_BY_CONDITION");

      // 1. Repeat Run parity
      const simRepeat = hydrateExperiment(lab.definition);
      const outRepeat = simRepeat.engine.runToCompletion();
      expect(outRepeat.canonicalStateHash).toBe(outCont.canonicalStateHash);
      expect(computeTraceDigest(simRepeat.trace)).toBe(digestCont);

      // 2. Single-step loop parity
      const simStep = hydrateExperiment(lab.definition);
      simStep.engine.initialize();
      while (simStep.engine.step().executed) {
        // single-event step loop
      }
      expect(simStep.engine.getRunStatus()).toBe("COMPLETED_BY_CONDITION");
      expect(simStep.engine.getCanonicalStateHash()).toBe(outCont.canonicalStateHash);
      expect(computeTraceDigest(simStep.trace)).toBe(digestCont);

      // 3. Mid-run snapshot capture + 3x isolated restores
      const simMid = hydrateExperiment(lab.definition);
      simMid.engine.initialize();
      const halfSteps = Math.max(5, Math.floor(outCont.eventsProcessed / 3));
      for (let i = 0; i < halfSteps; i += 1) {
        if (!simMid.engine.step().executed) break;
      }
      const preEvents = simMid.trace.getAll();
      const captured = captureSnapshotV2({
        sim: simMid,
        effectiveConfig: lab.definition,
        experimentId: lab.definition.metadata.id,
        branchId: "trunk",
        parentCheckpointId: null,
        branchMutationsApplied: []
      });
      for (let r = 0; r < 3; r += 1) {
        const restored = verifyAndRestoreSnapshotV2(captured.snapshot);
        const restoredOut = restored.engine.runToCompletion();
        expect(restoredOut.canonicalStateHash).toBe(outCont.canonicalStateHash);
        const stitched = [...preEvents, ...restored.trace.getAll()];
        expect(stitched).toHaveLength(simCont.trace.size);
        expect(stitched.map((ev) => ev.traceSeq)).toEqual(simCont.trace.getAll().map((ev) => ev.traceSeq));
      }
    }

    // 4. Live CLOCK_SKEW + DISK_FAILURE command injection & replay parity
    const simLive = hydrateExperiment(LAB_RESIL_RETRY_STORM_BACKOFF.definition);
    simLive.engine.initialize();
    for (let i = 0; i < 8; i += 1) {
      if (!simLive.engine.step().executed) break;
    }
    simLive.engine.enqueueLiveCommand(
      faultInputToExternalCommand({
        type: "DISK_FAILURE",
        targetId: "db-1",
        mode: "FAIL_WRITES",
        durationMs: 120
      })
    );
    simLive.engine.enqueueLiveCommand(
      faultInputToExternalCommand({
        type: "CLOCK_SKEW",
        targetId: "app-1",
        offsetMs: 250,
        driftPpm: 0
      })
    );
    const liveOut = simLive.engine.runToCompletion();
    const recordedCommands = simLive.engine.getRecordedCommands();
    expect(recordedCommands).toHaveLength(2);

    const replayDef: ExperimentDefinitionV1 = {
      ...deepCloneJson(LAB_RESIL_RETRY_STORM_BACKOFF.definition),
      recordedCommands: recordedCommands.map((c) => ({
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
    const simReplay = hydrateExperiment(replayDef);
    const replayOut = simReplay.engine.runToCompletion();
    expect(replayOut.canonicalStateHash).toBe(liveOut.canonicalStateHash);
  });

  it("handles adversarial 1,000+ RPS retry storm without zero-time cycle aborts and stays within snapshot byte ceilings", () => {
    const stormDef: ExperimentDefinitionV1 = {
      schemaVersion: "1.2.0",
      engineCompatibility: ">=0.4.0 <0.5.0",
      metadata: {
        id: "adv-1000-rps-retry-storm",
        name: "Adversarial 1000 RPS Storm Containment"
      },
      seed: "paradox-adv-storm",
      limits: {
        maxVirtualTimeMs: 10_000,
        maxSimulationEvents: 250_000,
        maxPendingEvents: 50_000,
        maxTraceEvents: 100_000,
        maxTrackedRequestLatencies: 50_000
      },
      termination: {
        maxVirtualTimeMs: 1_500,
        stopWhenIdle: true
      },
      nodes: [
        {
          id: "client-1",
          kind: "client",
          label: "Storm Client (1200 RPS)",
          position: { x: 40, y: 120 },
          config: {
            targetId: "app-1",
            arrivalPattern: "constant",
            rateRps: 1_200,
            maxRequests: 1_200,
            requestTimeoutMs: 300,
            readRatio: 0.3,
            attachIdempotencyKey: true,
            retryPolicy: {
              maxAttempts: 3,
              perAttemptTimeoutMs: 60,
              backoffStrategy: "EXPONENTIAL",
              baseBackoffMs: 10,
              maxBackoffMs: 60,
              jitterMode: "FULL",
              retryBudget: {
                enabled: true,
                windowMs: 1_000,
                maxRetryRatio: 0.25,
                minRetriesInWindow: 2
              }
            },
            circuitBreaker: {
              enabled: true,
              slidingWindowSize: 16,
              minimumNumberOfCalls: 6,
              failureRateThreshold: 0.5,
              openDurationMs: 100,
              halfOpenMaxCalls: 2,
              halfOpenSuccessThreshold: 1,
              cooldownClockMode: "CANONICAL"
            }
          }
        },
        {
          id: "app-1",
          kind: "app_server",
          label: "Guarded Ingress",
          position: { x: 240, y: 120 },
          config: {
            serviceTimeMs: 4,
            maxConcurrency: 16,
            maxQueueDepth: 64,
            downstreamTargetId: "mq-1",
            downstreamTimeoutMs: 200,
            downstreamQueueTarget: true,
            rateLimiter: {
              enabled: true,
              bucketCapacity: 32,
              refillRatePerSec: 250,
              tokensPerRequest: 1,
              exceededPolicy: "REJECT_429",
              maxQueueDepth: 0
            }
          }
        },
        {
          id: "mq-1",
          kind: "message_queue",
          label: "Bounded Queue",
          position: { x: 440, y: 120 },
          config: {
            consumerIds: ["db-1"],
            deliveryGuarantee: "AT_LEAST_ONCE",
            producerAckMode: "ON_ENQUEUE",
            maxQueueDepth: 256,
            maxInFlightDeliveries: 16,
            maxDeliveries: 2,
            ackTimeoutMs: 100,
            maxDlqDepth: 256,
            dlqRetentionPolicy: "DROP_OLDEST_DLQ",
            overflowPolicy: "DEAD_LETTER_NEW",
            durabilityMode: "DURABLE_LOG"
          }
        },
        {
          id: "db-1",
          kind: "database",
          label: "Slow DB",
          position: { x: 640, y: 120 },
          config: {
            readLatencyMs: 8,
            writeLatencyMs: 25,
            maxConnections: 8,
            maxQueueDepth: 32,
            idempotency: {
              enabled: true,
              ttlMs: 3_000,
              maxEntries: 1_024,
              inFlightPolicy: "COALESCE_WAITERS",
              durability: "PERSISTENT"
            }
          }
        }
      ],
      links: [
        {
          id: "l-1",
          sourceId: "client-1",
          targetId: "app-1",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-2",
          sourceId: "app-1",
          targetId: "mq-1",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-3",
          sourceId: "mq-1",
          targetId: "db-1",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        }
      ],
      faults: [],
      recordedCommands: []
    };

    const sim = hydrateExperiment(stormDef);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs);
    expect(metrics.generatedRequests).toBe(1_200);
    expect(metrics.completedRequests + metrics.failedRequests + metrics.pendingRequests).toBe(1_200);

    const captured = captureSnapshotV2({
      sim,
      effectiveConfig: stormDef,
      experimentId: stormDef.metadata.id,
      branchId: "trunk",
      parentCheckpointId: null,
      branchMutationsApplied: []
    });
    expect(captured.sizeWarning).toBe(false);
    expect(captured.byteSize).toBeLessThan(BRANCHING_LIMITS.warnSnapshotJsonBytes);
    expect(captured.byteSize).toBeLessThan(BRANCHING_LIMITS.maxSnapshotJsonBytes);
  });

  it("executes a 100k+ simulation-event resilience scale benchmark deterministically", () => {
    const scaleDef: ExperimentDefinitionV1 = deepCloneJson(LAB_RESIL_RETRY_STORM_BACKOFF.definition);
    scaleDef.metadata.id = "bench-resilience-100k";
    scaleDef.limits = {
      maxVirtualTimeMs: 60_000,
      maxSimulationEvents: 250_000,
      maxPendingEvents: 50_000,
      maxTraceEvents: 100_000,
      maxTrackedRequestLatencies: 50_000
    };
    scaleDef.termination = {
      maxVirtualTimeMs: 45_000,
      stopWhenIdle: true
    };
    scaleDef.nodes = scaleDef.nodes.map((n) => {
      if (n.kind === "client") {
        return {
          ...n,
          config: {
            ...n.config,
            arrivalPattern: "constant",
            rateRps: 400,
            maxRequests: 16_000
          }
        };
      }
      if (n.kind === "app_server") {
        return { ...n, config: { ...n.config, maxConcurrency: 32, maxQueueDepth: 128 } };
      }
      if (n.kind === "database") {
        return { ...n, config: { ...n.config, maxConnections: 32, maxQueueDepth: 128 } };
      }
      return n;
    });

    const t0 = Date.now();
    const simA = hydrateExperiment(scaleDef);
    const outA = simA.engine.runToCompletion();
    const wallMs = Date.now() - t0;

    expect(outA.status).toBe("COMPLETED_BY_CONDITION");
    expect(outA.eventsProcessed).toBeGreaterThanOrEqual(100_000);
    expect(wallMs).toBeLessThan(12_000);

    const simB = hydrateExperiment(scaleDef);
    const outB = simB.engine.runToCompletion();
    expect(outB.canonicalStateHash).toBe(outA.canonicalStateHash);
  }, 15_000);
});
