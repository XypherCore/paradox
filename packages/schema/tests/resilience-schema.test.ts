import { describe, expect, it } from "vitest";
import { deepCloneJson } from "@paradox/core";
import { computeTraceDigest } from "@paradox/trace";
import {
  EXPERIMENT_SCHEMA_VERSION,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  EXPERIMENT_SCHEMA_VERSION_1_2,
  REPLICATION_ENGINE_COMPATIBILITY,
  RESILIENCE_ENGINE_COMPATIBILITY,
  SUPPORTED_ENGINE_COMPATIBILITY,
  assessExperimentEngineCompatibility,
  hydrateExperiment,
  migrateLegacyExperimentToCurrentEngine,
  parseAndValidateExperimentJson,
  serializeExperiment,
  validateExperiment,
  type ExperimentDefinitionV1
} from "../src/index.js";

function createResilienceQueueExperiment(): ExperimentDefinitionV1 {
  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
    engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
    metadata: {
      id: "exp-resilience-queue-1",
      name: "Queue + Retries + CB + RateLimiter + Idempotency"
    },
    seed: "resilience-seed-12",
    termination: {
      maxVirtualTimeMs: 1_200,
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
          rateRps: 40,
          maxRequests: 10,
          requestTimeoutMs: 800,
          readRatio: 0,
          attachIdempotencyKey: true,
          retryPolicy: {
            maxAttempts: 3,
            perAttemptTimeoutMs: 180,
            backoffStrategy: "EXPONENTIAL",
            baseBackoffMs: 10,
            maxBackoffMs: 60,
            jitterMode: "FULL",
            allowNonIdempotentWriteRetries: false,
            retryOnUncertainTimeout: true,
            retryBudget: {
              enabled: true,
              windowMs: 5_000,
              maxRetryRatio: 0.5,
              minRetriesInWindow: 2
            }
          },
          circuitBreaker: {
            enabled: true,
            slidingWindowSize: 10,
            minimumNumberOfCalls: 4,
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
        label: "App Server",
        position: { x: 220, y: 120 },
        config: {
          serviceTimeMs: 4,
          maxConcurrency: 8,
          maxQueueDepth: 32,
          downstreamTargetId: "mq-1",
          downstreamTimeoutMs: 400,
          downstreamQueueTarget: true,
          attachIdempotencyKey: true,
          rateLimiter: {
            enabled: true,
            bucketCapacity: 12,
            refillRatePerSec: 30,
            tokensPerRequest: 1,
            exceededPolicy: "QUEUE_UP_TO_CAPACITY",
            maxQueueDepth: 16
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
          producerAckMode: "ON_CONSUMER_ACK",
          maxQueueDepth: 64,
          maxInFlightDeliveries: 4,
          maxDeliveries: 3,
          ackTimeoutMs: 150,
          redeliveryDelayMs: 10,
          messageTtlMs: 900,
          highWatermarkRatio: 0.8,
          maxDlqDepth: 32,
          dlqRetentionPolicy: "DROP_OLDEST_DLQ",
          overflowPolicy: "REJECT_NEW",
          durabilityMode: "DURABLE_LOG",
          rateLimiter: {
            enabled: true,
            bucketCapacity: 20,
            refillRatePerSec: 50,
            tokensPerRequest: 1,
            exceededPolicy: "REJECT_429",
            maxQueueDepth: 0
          },
          idempotency: {
            enabled: true,
            ttlMs: 2_000,
            maxEntries: 128,
            inFlightPolicy: "COALESCE_WAITERS",
            durability: "PERSISTENT"
          }
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Orders DB",
        position: { x: 660, y: 120 },
        config: {
          readLatencyMs: 3,
          writeLatencyMs: 6,
          maxConnections: 8,
          maxQueueDepth: 32,
          idempotency: {
            enabled: true,
            ttlMs: 5_000,
            maxEntries: 256,
            inFlightPolicy: "COALESCE_WAITERS",
            durability: "PERSISTENT"
          }
        }
      }
    ],
    links: [
      {
        id: "l-c-app",
        sourceId: "client-1",
        targetId: "app-1",
        forward: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-app-mq",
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
      { id: "f-clock", atTimeMs: 40, type: "CLOCK_SKEW", targetId: "mq-1", offsetMs: 30, driftPpm: 1_000, durationMs: 120 },
      { id: "f-slow", atTimeMs: 80, type: "DISK_SLOW_IO", targetId: "db-1", addedLatencyMs: 8, ioScope: "WRITES_ONLY", durationMs: 100 },
      { id: "f-disk-fail", atTimeMs: 220, type: "DISK_FAILURE", targetId: "db-1", mode: "FAIL_WRITES", durationMs: 60 }
    ],
    recordedCommands: []
  };
}

describe("Schema 1.2.0 & Resilience Validation/Hydration", () => {
  it("validates, serializes, hydrates, and deterministically replays a full schema 1.2.0 resilience topology", () => {
    const def = createResilienceQueueExperiment();
    const validated = validateExperiment(def);
    expect(validated.valid).toBe(true);

    const raw = serializeExperiment(def);
    const reparsed = parseAndValidateExperimentJson(raw);
    expect(reparsed.valid).toBe(true);

    const simA = hydrateExperiment(def);
    const outA = simA.engine.runToCompletion();
    const simB = hydrateExperiment(def);
    const outB = simB.engine.runToCompletion();

    expect(outA.status).toBe("COMPLETED_BY_CONDITION");
    expect(outA.canonicalStateHash).toBe(outB.canonicalStateHash);
    expect(computeTraceDigest(simA.trace)).toBe(computeTraceDigest(simB.trace));

    expect(simA.resilienceMonitor).toBeDefined();
    const summary = simA.metrics.getSummary(outA.virtualTimeUs).resilience;
    expect(summary).toBeDefined();
    expect(summary!.logicalRequestsStarted).toBe(10);
    expect(summary!.brokerAccepted).toBeGreaterThanOrEqual(1);
    expect(summary!.clockSkewEvents).toBeGreaterThanOrEqual(1);
    expect(summary!.diskSlowIoOps).toBeGreaterThanOrEqual(1);
    expect(summary!.diskIoErrors).toBeGreaterThanOrEqual(1);
  });

  it("supports schema 1.2.0 combined replication + resilience topologies cleanly", () => {
    const combined: ExperimentDefinitionV1 = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
      engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
      metadata: { id: "exp-comb-1", name: "Combined Replication + Disk/Idempotency" },
      seed: "comb-seed",
      termination: { maxVirtualTimeMs: 500, stopWhenIdle: true },
      nodes: [
        {
          id: "client-1",
          kind: "client",
          label: "Client",
          position: { x: 0, y: 100 },
          config: {
            targetId: "app-1",
            arrivalPattern: "finite_batch",
            rateRps: 30,
            maxRequests: 6,
            requestTimeoutMs: 400,
            readRatio: 0.5,
            keySpaceSize: 2,
            sessionCount: 1,
            operationConsistency: "READ_YOUR_WRITES",
            attachIdempotencyKey: true,
            retryPolicy: {
              maxAttempts: 2,
              backoffStrategy: "FIXED",
              baseBackoffMs: 15,
              maxBackoffMs: 15,
              jitterMode: "NONE",
              retryOnUncertainTimeout: true
            }
          }
        },
        {
          id: "app-1",
          kind: "app_server",
          label: "App",
          position: { x: 180, y: 100 },
          config: {
            serviceTimeMs: 2,
            maxConcurrency: 8,
            maxQueueDepth: 16,
            downstreamWriteTargetId: "primary-1",
            downstreamReadTargets: ["replica-1"],
            readRoutingPolicy: "PRIMARY_AND_REPLICAS_RR",
            downstreamTimeoutMs: 300
          }
        },
        {
          id: "primary-1",
          kind: "replicated_primary",
          label: "Primary",
          position: { x: 380, y: 100 },
          config: {
            replicaIds: ["replica-1"],
            replicationMode: "SEMI_SYNC",
            writeAckPolicy: "SYNC_QUORUM",
            requiredSyncReplicas: 1,
            standbyAckStage: "APPLIED",
            writeAckTimeoutMs: 150,
            writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
            crashDurabilityMode: "DURABLE_WAL",
            recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
            readLatencyMs: 2,
            writeLatencyMs: 4,
            maxConnections: 8,
            maxQueueDepth: 16,
            idempotency: { enabled: true, ttlMs: 1_000, maxEntries: 64 }
          }
        },
        {
          id: "replica-1",
          kind: "replicated_replica",
          label: "Replica",
          position: { x: 580, y: 100 },
          config: {
            primaryId: "primary-1",
            applyLatencyMs: 3,
            readLatencyMs: 2,
            maxConnections: 8,
            maxQueueDepth: 16,
            crashPersistence: "PERSISTENT_KV",
            defaultReadConsistency: "EVENTUAL",
            consistencyViolationBehavior: "SERVE_ANYWAY"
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
          id: "l-ap",
          sourceId: "app-1",
          targetId: "primary-1",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-ar",
          sourceId: "app-1",
          targetId: "replica-1",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-pr",
          sourceId: "primary-1",
          targetId: "replica-1",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        }
      ],
      faults: [{ id: "f-p-disk", atTimeMs: 40, type: "DISK_FAILURE", targetId: "primary-1", mode: "FAIL_WRITES", durationMs: 40 }],
      recordedCommands: []
    };

    const sim = hydrateExperiment(combined);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    expect(sim.replicationMonitor).toBeDefined();
    expect(sim.resilienceMonitor).toBeDefined();
    expect(sim.metrics.getSummary(out.virtualTimeUs).resilience?.diskIoErrors).toBeGreaterThanOrEqual(1);
  });

  it("enforces schema 1.2.0 gating, EXACTLY_ONCE rejection, fault target rules, and aggregate budgets", () => {
    const base = createResilienceQueueExperiment();

    const wrongSchema = { ...base, schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1 };
    const rSchema = validateExperiment(wrongSchema);
    expect(rSchema.valid).toBe(false);
    expect(rSchema.issues.some((i) => i.code === "RESILIENCE_REQUIRES_SCHEMA_1_2")).toBe(true);

    const oldCompat = { ...base, engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY };
    const rCompat = validateExperiment(oldCompat);
    expect(rCompat.valid).toBe(false);
    expect(rCompat.issues.some((i) => i.code === "INCOMPATIBLE_RESILIENCE_ENGINE_METADATA")).toBe(true);

    const exactlyOnce = deepCloneJson(base);
    (exactlyOnce.nodes[2] as { config: { deliveryGuarantee: string } }).config.deliveryGuarantee = "EXACTLY_ONCE";
    const rEo = validateExperiment(exactlyOnce);
    expect(rEo.valid).toBe(false);
    expect(rEo.issues.some((i) => i.code === "UNVERIFIED_EXACTLY_ONCE_REJECTED")).toBe(true);

    const diskOnApp = deepCloneJson(base);
    diskOnApp.faults = [{ id: "bad-d", atTimeMs: 10, type: "DISK_FAILURE", targetId: "app-1", mode: "FAIL_WRITES" }];
    const rDiskTarget = validateExperiment(diskOnApp);
    expect(rDiskTarget.valid).toBe(false);
    expect(rDiskTarget.issues.some((i) => i.code === "INVALID_FAULT_TARGET_KIND")).toBe(true);

    const clockOnClient = deepCloneJson(base);
    clockOnClient.faults = [{ id: "bad-c", atTimeMs: 10, type: "CLOCK_SKEW", targetId: "client-1", offsetMs: 10 }];
    const rClockClient = validateExperiment(clockOnClient);
    expect(rClockClient.valid).toBe(false);
    expect(rClockClient.issues.some((i) => i.code === "INVALID_FAULT_TARGET_KIND")).toBe(true);

    const badCmd = deepCloneJson(base);
    badCmd.recordedCommands = [
      {
        commandSeq: 1,
        atTimeUs: 10_000,
        afterSeq: 0,
        action: { kind: "CLOCK_SKEW", targetId: "db-1", params: { offsetMs: 9_999_999 } }
      }
    ];
    const rCmd = validateExperiment(badCmd);
    expect(rCmd.valid).toBe(false);
    expect(rCmd.issues.some((i) => i.code === "INVALID_COMMAND_PARAMS")).toBe(true);

    // Aggregate resilience snapshot budget violation across multiple queues/caches
    const oversized = deepCloneJson(base);
    oversized.limits = { maxQueueDepthPerComponent: 10_000 };
    const q1 = deepCloneJson(oversized.nodes[2]!);
    const q2 = deepCloneJson(oversized.nodes[2]!);
    q2.id = "mq-2";
    const q3 = deepCloneJson(oversized.nodes[2]!);
    q3.id = "mq-3";
    if (q1.kind === "message_queue" && q2.kind === "message_queue" && q3.kind === "message_queue") {
      q1.config.maxQueueDepth = 9_500;
      q2.config.maxQueueDepth = 9_500;
      q3.config.maxQueueDepth = 9_500;
    }
    oversized.nodes[2] = q1;
    oversized.nodes.push(q2, q3);
    oversized.links.push(
      {
        id: "l-mq2-db",
        sourceId: "mq-2",
        targetId: "db-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-mq3-db",
        sourceId: "mq-3",
        targetId: "db-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    );
    const rBudget = validateExperiment(oversized);
    expect(rBudget.valid).toBe(false);
    expect(rBudget.issues.some((i) => i.code === "RESOURCE_LIMIT_EXCEEDED")).toBe(true);
  });

  it("preserves legacy 1.0.0 and 1.1.0 compatibility assessment & migration while omitting resilience monitor", () => {
    const legacyV1: ExperimentDefinitionV1 = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION,
      engineCompatibility: ">=0.1.0 <0.2.0",
      metadata: { id: "legacy-v01", name: "Legacy Genesis" },
      seed: "genesis-legacy",
      termination: { maxVirtualTimeMs: 120, stopWhenIdle: true },
      nodes: [
        {
          id: "c1",
          kind: "client",
          label: "Client",
          position: { x: 0, y: 0 },
          config: { targetId: "a1", arrivalPattern: "constant", rateRps: 20, requestTimeoutMs: 100, readRatio: 0.8 }
        },
        {
          id: "a1",
          kind: "app_server",
          label: "App",
          position: { x: 100, y: 0 },
          config: { serviceTimeMs: 5, maxConcurrency: 4, maxQueueDepth: 8 }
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

    const compat = assessExperimentEngineCompatibility(legacyV1, "0.5.0");
    expect(compat.compatible).toBe(true);
    expect(compat.legacyGenesisRange).toBe(true);

    const compatV04 = assessExperimentEngineCompatibility(
      { ...legacyV1, engineCompatibility: ">=0.4.0 <0.5.0" },
      "0.5.0"
    );
    expect(compatV04.compatible).toBe(true);
    expect(compatV04.legacyGenesisRange).toBe(true);
    expect(compatV04.advisoryNotice).toContain("v0.4.0");

    const burstExceedsLimit = validateExperiment({
      ...legacyV1,
      limits: { maxVirtualTimeMs: 120 },
      nodes: legacyV1.nodes.map((n) =>
        n.kind === "client"
          ? {
              ...n,
              config: {
                ...n.config,
                arrivalPattern: "burst",
                burstConfig: { burstRateRps: 200, burstDurationMs: 500, quietDurationMs: 100 }
              }
            }
          : n
      )
    });
    expect(burstExceedsLimit.valid).toBe(false);
    expect(burstExceedsLimit.issues.some((i) => i.code === "TIME_EXCEEDS_LIMIT")).toBe(true);

    const jitterExceedsLimit = validateExperiment({
      ...legacyV1,
      limits: { maxVirtualTimeMs: 120 },
      nodes: [
        ...legacyV1.nodes,
        {
          id: "db-j",
          kind: "database",
          label: "DB Jitter",
          config: { readLatencyMs: 2, writeLatencyMs: 5, latencyJitterMs: 500, maxConnections: 2, maxQueueDepth: 4 },
          position: { x: 200, y: 0 }
        }
      ]
    });
    expect(jitterExceedsLimit.valid).toBe(false);
    expect(jitterExceedsLimit.issues.some((i) => i.code === "TIME_EXCEEDS_LIMIT")).toBe(true);

    const migrated = migrateLegacyExperimentToCurrentEngine(legacyV1);
    expect(migrated.engineCompatibility).toBe(SUPPORTED_ENGINE_COMPATIBILITY);

    const sim = hydrateExperiment(legacyV1);
    expect(sim.resilienceMonitor).toBeUndefined();
    const out = sim.engine.runToCompletion();
    expect(sim.metrics.getSummary(out.virtualTimeUs).resilience).toBeUndefined();
  });
});
