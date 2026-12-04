import { describe, expect, it } from "vitest";
import { deepCloneJson } from "@paradox/core";
import { ReplicatedPrimaryComponent, ReplicatedReplicaComponent } from "@paradox/protocols";
import {
  EXPERIMENT_SCHEMA_VERSION,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  REPLICATION_ENGINE_COMPATIBILITY,
  hydrateExperiment,
  parseAndValidateExperimentJson,
  serializeExperiment,
  validateExperiment,
  type ExperimentDefinitionV1
} from "../src/index.js";

function createReplicationExperiment(): ExperimentDefinitionV1 {
  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
    engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
    metadata: {
      id: "exp-repl-1-1",
      name: "Replicated Primary + 2 Replicas"
    },
    seed: "repl-schema-seed",
    termination: {
      maxVirtualTimeMs: 500
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Client",
        position: { x: 0, y: 100 },
        config: {
          targetId: "app-1",
          arrivalPattern: "finite_batch",
          rateRps: 40,
          maxRequests: 6,
          requestTimeoutMs: 400,
          readRatio: 0.5,
          keySpaceSize: 2,
          sessionCount: 2,
          operationConsistency: "READ_YOUR_WRITES"
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server",
        position: { x: 200, y: 100 },
        config: {
          serviceTimeMs: 2,
          maxConcurrency: 16,
          maxQueueDepth: 32,
          downstreamTimeoutMs: 350,
          downstreamWriteTargetId: "primary-1",
          downstreamReadTargets: ["replica-1", "replica-2"],
          readRoutingPolicy: "REPLICAS_ROUND_ROBIN"
        }
      },
      {
        id: "primary-1",
        kind: "replicated_primary",
        label: "Primary DB",
        position: { x: 420, y: 100 },
        config: {
          replicaIds: ["replica-1", "replica-2"],
          replicationMode: "SEMI_SYNC",
          writeAckPolicy: "SYNC_QUORUM",
          requiredSyncReplicas: 1,
          standbyAckStage: "APPLIED",
          writeAckTimeoutMs: 120,
          writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
          crashDurabilityMode: "DURABLE_WAL",
          recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
          readLatencyMs: 2,
          writeLatencyMs: 3,
          maxConnections: 16,
          maxQueueDepth: 32,
          replicationDelayMs: 2,
          replicationBatchSize: 8,
          catchupIntervalMs: 25
        }
      },
      {
        id: "replica-1",
        kind: "replicated_replica",
        label: "Replica 1",
        position: { x: 650, y: 40 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 3,
          readLatencyMs: 2,
          maxConnections: 16,
          maxQueueDepth: 32,
          maxOutOfOrderBuffer: 64,
          crashPersistence: "PERSISTENT_KV",
          defaultReadConsistency: "READ_YOUR_WRITES",
          consistencyViolationBehavior: "WAIT_FOR_LSN",
          waitForLsnTimeoutMs: 200
        }
      },
      {
        id: "replica-2",
        kind: "replicated_replica",
        label: "Replica 2",
        position: { x: 650, y: 180 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 4,
          readLatencyMs: 2,
          maxConnections: 16,
          maxQueueDepth: 32,
          maxOutOfOrderBuffer: 64,
          crashPersistence: "PERSISTENT_KV",
          defaultReadConsistency: "READ_YOUR_WRITES",
          consistencyViolationBehavior: "WAIT_FOR_LSN",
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
        forward: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [],
    recordedCommands: []
  };
}

describe("@paradox/schema 1.1.0 replication validation and hydration", () => {
  it("validates, round-trip serializes, hydrates, and executes 1.1.0 replication topologies deterministically", () => {
    const exp = createReplicationExperiment();
    const res = validateExperiment(exp);
    expect(res.valid).toBe(true);
    expect(res.issues).toHaveLength(0);

    const json = serializeExperiment(exp);
    const reparsed = parseAndValidateExperimentJson(json);
    expect(reparsed.valid).toBe(true);

    const hydrated = hydrateExperiment(reparsed.experiment!);
    expect(hydrated.replicationMonitor).toBeDefined();
    expect(hydrated.nodes.get("primary-1")).toBeInstanceOf(ReplicatedPrimaryComponent);
    expect(hydrated.nodes.get("replica-1")).toBeInstanceOf(ReplicatedReplicaComponent);

    const outcome = hydrated.engine.runToCompletion();
    expect(outcome.status).toBe("COMPLETED_BY_CONDITION");
    const summary = hydrated.replicationMonitor!.getSummary();
    expect(summary.writesCommitted).toBeGreaterThanOrEqual(1);
    expect(summary.enforcedViolations.readYourWrites).toBe(0);
    expect(summary.enforcedViolations.consistentPrefix).toBe(0);
  });

  it("enforces schema 1.1.0 gating, engine compatibility exclusions, and replication protocol invariants", () => {
    const base = createReplicationExperiment();

    // 1.0.0 rejects replication nodes cleanly
    const v1WithRepl = { ...base, schemaVersion: EXPERIMENT_SCHEMA_VERSION };
    const r1 = validateExperiment(v1WithRepl);
    expect(r1.valid).toBe(false);
    expect(r1.issues.some((i) => i.code === "REPLICATION_REQUIRES_SCHEMA_1_1")).toBe(true);

    // 1.1.0 replication rejects pre-v0.3.0 engineCompatibility ranges
    const oldCompat = { ...base, engineCompatibility: ">=0.2.0 <0.4.0" };
    const r2 = validateExperiment(oldCompat);
    expect(r2.valid).toBe(false);
    expect(r2.issues.some((i) => i.code === "INCOMPATIBLE_REPLICATION_ENGINE_METADATA")).toBe(true);

    // Consensus-requiring recovery rejected with structured issue code
    const badRecovery = deepCloneJson(base);
    (badRecovery.nodes[2] as { config: { recoveryPolicy: string } }).config.recoveryPolicy = "AUTO_FAILOVER";
    const r3 = validateExperiment(badRecovery);
    expect(r3.valid).toBe(false);
    expect(r3.issues.some((i) => i.code === "CONSENSUS_REQUIRED_FOR_RECOVERY")).toBe(true);

    // Contradictory ASYNC + SYNC_QUORUM rejected
    const badAck = deepCloneJson(base);
    (badAck.nodes[2] as { config: { replicationMode: string } }).config.replicationMode = "ASYNC";
    const r4 = validateExperiment(badAck);
    expect(r4.valid).toBe(false);
    expect(r4.issues.some((i) => i.code === "INVALID_REPLICATION_CONFIG")).toBe(true);

    // ABORT_UNAPPLIED rejected
    const badTimeout = deepCloneJson(base);
    (badTimeout.nodes[2] as { config: { writeTimeoutBehavior: string } }).config.writeTimeoutBehavior = "ABORT_UNAPPLIED";
    const r5 = validateExperiment(badTimeout);
    expect(r5.valid).toBe(false);
    expect(r5.issues.some((i) => i.code === "INVALID_REPLICATION_CONFIG")).toBe(true);

    // Writing to a read replica directly from AppServer rejected
    const writeToReplica = deepCloneJson(base);
    (writeToReplica.nodes[1] as { config: { downstreamWriteTargetId: string } }).config.downstreamWriteTargetId = "replica-1";
    const r6 = validateExperiment(writeToReplica);
    expect(r6.valid).toBe(false);
    expect(r6.issues.some((i) => i.code === "INVALID_WRITE_TARGET_KIND")).toBe(true);

    // Missing physical link between Primary and Replica rejected
    const unlinked = {
      ...base,
      links: base.links.filter((l) => l.id !== "l-p-r2")
    };
    const r7 = validateExperiment(unlinked);
    expect(r7.valid).toBe(false);
    expect(r7.issues.some((i) => i.code === "MISSING_LINK_FOR_ROUTE")).toBe(true);

    // Primary <-> Replica mismatch rejected
    const mismatched = deepCloneJson(base);
    (mismatched.nodes[4] as { config: { primaryId: string } }).config.primaryId = "primary-other";
    const r8 = validateExperiment(mismatched);
    expect(r8.valid).toBe(false);
    expect(r8.issues.some((i) => i.code === "PRIMARY_REPLICA_MISMATCH")).toBe(true);
  });
});
