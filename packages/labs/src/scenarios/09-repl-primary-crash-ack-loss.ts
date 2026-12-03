import { EXPERIMENT_SCHEMA_VERSION_1_1, REPLICATION_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_REPL_PRIMARY_CRASH_ACK_LOSS: ReferenceLab = {
  id: "lab-09-repl-primary-crash-ack-loss",
  slug: "09-repl-primary-crash-ack-loss",
  title: "09 — Primary Crash & Volatile Tail Acknowledged Write Loss",
  difficulty: "Failure Analysis",
  summary:
    "Simulates primary crash recovery under ASYNC + LEADER_ONLY + VOLATILE_TAIL_LOSS: writes committed and acknowledged before periodic WAL flush or asynchronous replication disappear on restart, raising epoch identity and surfacing ACKED_WRITE_LOST.",
  learningObjectives: [
    "Understand why ASYNC + LEADER_ONLY acknowledgments do not survive volatile primary crashes prior to WAL flush or replication.",
    "Observe monotonic primary epoch fencing (epoch 1 -> epoch 2) on FIXED_LEADER_LOG_RECONCILE restart.",
    "Inspect ACKED_WRITE_LOST anomaly telemetry without silently hiding lost client-acknowledged operations."
  ],
  expectedObservations: [
    "At 1800ms primary-1 crashes, dropping unflushed entries accumulated since the 1200ms WAL flush.",
    "At 2800ms primary-1 restarts on epoch 2, triggering ACKED_WRITE_LOST diagnostics for orphaned writes.",
    "Replicas preserve epoch safety cleanly and reject stale pre-crash frames or truncate divergent tails."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
    engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-09-repl-primary-crash-ack-loss",
      name: "09 — Primary Crash & Volatile Tail Acknowledged Write Loss",
      description: "Primary volatile tail loss before WAL flush triggers acknowledged write loss and epoch recovery.",
      tags: ["replication", "crash-recovery", "volatile-tail-loss", "ack-loss"]
    },
    seed: "paradox-lab-09",
    termination: {
      maxVirtualTimeMs: 4_800,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Write-Heavy Client (40 RPS)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "app-1",
          arrivalPattern: "constant",
          rateRps: 40,
          requestTimeoutMs: 400,
          readRatio: 0.25,
          keySpaceSize: 8,
          sessionCount: 2,
          operationConsistency: "EVENTUAL"
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server",
        position: { x: 320, y: 180 },
        config: {
          serviceTimeMs: 3,
          serviceJitterMs: 0,
          maxConcurrency: 16,
          maxQueueDepth: 32,
          downstreamWriteTargetId: "primary-1",
          downstreamReadTargets: ["replica-1"],
          readRoutingPolicy: "REPLICAS_ROUND_ROBIN",
          downstreamTimeoutMs: 350
        }
      },
      {
        id: "primary-1",
        kind: "replicated_primary",
        label: "Primary (VOLATILE_TAIL_LOSS)",
        position: { x: 640, y: 100 },
        config: {
          replicaIds: ["replica-1"],
          replicationMode: "ASYNC",
          writeAckPolicy: "LEADER_ONLY",
          standbyAckStage: "APPLIED",
          writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
          crashDurabilityMode: "VOLATILE_TAIL_LOSS",
          recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
          walFlushIntervalMs: 1200,
          readLatencyMs: 3,
          writeLatencyMs: 5,
          latencyJitterMs: 0,
          maxConnections: 16,
          maxQueueDepth: 32,
          replicationDelayMs: 350,
          replicationBatchSize: 8,
          catchupIntervalMs: 100
        }
      },
      {
        id: "replica-1",
        kind: "replicated_replica",
        label: "Replica 1 (Persistent KV)",
        position: { x: 640, y: 270 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 4,
          applyJitterMs: 0,
          readLatencyMs: 3,
          maxConnections: 16,
          maxQueueDepth: 32,
          maxOutOfOrderBuffer: 64,
          crashPersistence: "PERSISTENT_KV",
          defaultReadConsistency: "EVENTUAL",
          consistencyViolationBehavior: "SERVE_ANYWAY",
          waitForLsnTimeoutMs: 250
        }
      }
    ],
    links: [
      createBidirectionalLink("link-client-app", "client-1", "app-1", 2),
      createBidirectionalLink("link-app-primary", "app-1", "primary-1", 2),
      createBidirectionalLink("link-app-replica1", "app-1", "replica-1", 2),
      createBidirectionalLink("link-primary-replica1", "primary-1", "replica-1", 120)
    ],
    faults: [
      {
        id: "fault-primary-crash",
        atTimeMs: 1800,
        type: "NODE_CRASH",
        targetId: "primary-1"
      },
      {
        id: "fault-primary-recover",
        atTimeMs: 2800,
        type: "NODE_RECOVER",
        targetId: "primary-1"
      }
    ],
    recordedCommands: []
  }
};
