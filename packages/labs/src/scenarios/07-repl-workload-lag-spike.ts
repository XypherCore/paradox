import { EXPERIMENT_SCHEMA_VERSION_1_1, REPLICATION_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_REPL_WORKLOAD_LAG_SPIKE: ReferenceLab = {
  id: "lab-07-repl-workload-lag-spike",
  slug: "07-repl-workload-lag-spike",
  title: "07 — Replica Lag & Replay Saturation Under Burst Load",
  difficulty: "Intermediate",
  summary:
    "Write-heavy traffic bursts overwhelm a constrained single-threaded replica apply loop while a faster sibling stays near head, producing diverging per-replica LSN lag and time lag curves followed by quiet-window drain.",
  learningObjectives: [
    "Observe how slow standby apply latency (25ms, maxConnections=1) turns write bursts into growing LSN and virtual-time lag.",
    "Compare divergent replica lag trajectories inside Replication Time-Series charts.",
    "Verify deterministic queue-backed backlog drain during subsequent quiet intervals."
  ],
  expectedObservations: [
    "During the 180 RPS write-heavy burst, replica-2 lag peaks well above replica-1 lag.",
    "replica-1 stays closely caught up while replica-2 accumulates queued apply backlog.",
    "After the burst finishes inside the quiet interval, replica-2 drains queued log entries back toward zero lag."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
    engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-07-repl-workload-lag-spike",
      name: "07 — Replica Lag & Replay Saturation Under Burst Load",
      description: "Burst write load induces severe lag on a single-connection replica before quiet drain.",
      tags: ["replication", "lag", "burst", "replay-saturation"]
    },
    seed: "paradox-lab-07",
    termination: {
      maxVirtualTimeMs: 4_700,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Burst Write Workload",
        position: { x: 40, y: 190 },
        config: {
          targetId: "app-1",
          arrivalPattern: "burst",
          rateRps: 15,
          burstConfig: {
            burstRateRps: 160,
            burstDurationMs: 1200,
            quietDurationMs: 3600
          },
          requestTimeoutMs: 600,
          readRatio: 0.25,
          keySpaceSize: 16,
          sessionCount: 4,
          operationConsistency: "EVENTUAL"
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "Write-Heavy Router",
        position: { x: 320, y: 190 },
        config: {
          serviceTimeMs: 2,
          serviceJitterMs: 0,
          maxConcurrency: 64,
          maxQueueDepth: 128,
          downstreamWriteTargetId: "primary-1",
          downstreamReadTargets: ["replica-1", "replica-2"],
          readRoutingPolicy: "REPLICAS_ROUND_ROBIN",
          downstreamTimeoutMs: 500
        }
      },
      {
        id: "primary-1",
        kind: "replicated_primary",
        label: "Primary DB (Fast Apply)",
        position: { x: 640, y: 80 },
        config: {
          replicaIds: ["replica-1", "replica-2"],
          replicationMode: "ASYNC",
          writeAckPolicy: "LEADER_ONLY",
          standbyAckStage: "APPLIED",
          writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
          crashDurabilityMode: "DURABLE_WAL",
          recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
          readLatencyMs: 2,
          writeLatencyMs: 4,
          latencyJitterMs: 0,
          maxConnections: 32,
          maxQueueDepth: 128,
          replicationDelayMs: 4,
          replicationBatchSize: 1,
          catchupIntervalMs: 40
        }
      },
      {
        id: "replica-1",
        kind: "replicated_replica",
        label: "Fast Replica (8 slots, 3ms)",
        position: { x: 640, y: 220 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 3,
          applyJitterMs: 0,
          readLatencyMs: 3,
          maxConnections: 8,
          maxQueueDepth: 64,
          maxOutOfOrderBuffer: 128,
          crashPersistence: "PERSISTENT_KV",
          defaultReadConsistency: "EVENTUAL",
          consistencyViolationBehavior: "SERVE_ANYWAY",
          waitForLsnTimeoutMs: 250
        }
      },
      {
        id: "replica-2",
        kind: "replicated_replica",
        label: "Constrained Replica (1 slot, 18ms)",
        position: { x: 640, y: 360 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 18,
          applyJitterMs: 0,
          readLatencyMs: 4,
          maxConnections: 1,
          maxQueueDepth: 256,
          maxOutOfOrderBuffer: 256,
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
      createBidirectionalLink("link-app-replica2", "app-1", "replica-2", 2),
      createBidirectionalLink("link-primary-replica1", "primary-1", "replica-1", 3),
      createBidirectionalLink("link-primary-replica2", "primary-1", "replica-2", 3)
    ],
    faults: [],
    recordedCommands: []
  }
};
