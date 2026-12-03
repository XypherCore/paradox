import { EXPERIMENT_SCHEMA_VERSION_1_1, REPLICATION_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_REPL_SYNC_VS_ASYNC_TRADEOFFS: ReferenceLab = {
  id: "lab-10-repl-sync-vs-async-tradeoffs",
  slug: "10-repl-sync-vs-async-tradeoffs",
  title: "10 — Synchronous All-Standby Ack & Uncertain Timeout Semantics",
  difficulty: "Failure Analysis",
  summary:
    "Configures SYNC_ALL + writeAckPolicy=SYNC_ALL (standbyAckStage=APPLIED) against a mid-run replica-2 latency spike, exposing tail latency amplification and RETURN_TIMEOUT_KEEP_LOCAL uncertain write timeouts without false rollback.",
  learningObjectives: [
    "Measure how SYNC_ALL coupling causes even a single slow replica to degrade write tail latency and stall acknowledgments.",
    "Distinguish an uncertain client write ack timeout (REPL_WRITE_ACK_TIMEOUT_UNCERTAIN) from rollback—primary state remains committed.",
    "Understand why synchronous replication reduces stale reads but does not eliminate timeout uncertainty or imply linearizability."
  ],
  expectedObservations: [
    "Before 1500ms, writes succeed once both standbys confirm APPLIED stage.",
    "During the 1500ms–3000ms link latency spike on replica-2, pending ack timers expire at 110ms (writeAckTimeouts > 0).",
    "Local Primary KV retains the timed-out writes and replica-2 eventually converges once the latency spike clears."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
    engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-10-repl-sync-vs-async-tradeoffs",
      name: "10 — Synchronous All-Standby Ack & Uncertain Timeout Semantics",
      description: "SYNC_ALL latency amplification and RETURN_TIMEOUT_KEEP_LOCAL uncertain timeout behavior.",
      tags: ["replication", "sync-all", "write-timeout", "tradeoffs"]
    },
    seed: "paradox-lab-10",
    termination: {
      maxVirtualTimeMs: 5_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Sync Client (25 RPS)",
        position: { x: 40, y: 190 },
        config: {
          targetId: "app-1",
          arrivalPattern: "constant",
          rateRps: 25,
          requestTimeoutMs: 500,
          readRatio: 0.4,
          keySpaceSize: 6,
          sessionCount: 3,
          operationConsistency: "READ_YOUR_WRITES"
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server",
        position: { x: 320, y: 190 },
        config: {
          serviceTimeMs: 4,
          serviceJitterMs: 0,
          maxConcurrency: 16,
          maxQueueDepth: 32,
          downstreamWriteTargetId: "primary-1",
          downstreamReadTargets: ["replica-1", "replica-2"],
          readRoutingPolicy: "REPLICAS_ROUND_ROBIN",
          downstreamTimeoutMs: 450
        }
      },
      {
        id: "primary-1",
        kind: "replicated_primary",
        label: "Primary (SYNC_ALL, 110ms Ack)",
        position: { x: 640, y: 80 },
        config: {
          replicaIds: ["replica-1", "replica-2"],
          replicationMode: "SYNC_ALL",
          writeAckPolicy: "SYNC_ALL",
          requiredSyncReplicas: 2,
          standbyAckStage: "APPLIED",
          writeAckTimeoutMs: 110,
          writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
          crashDurabilityMode: "DURABLE_WAL",
          recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
          readLatencyMs: 3,
          writeLatencyMs: 5,
          latencyJitterMs: 0,
          maxConnections: 16,
          maxQueueDepth: 32,
          replicationDelayMs: 2,
          replicationBatchSize: 4,
          catchupIntervalMs: 60
        }
      },
      {
        id: "replica-1",
        kind: "replicated_replica",
        label: "Replica 1 (Healthy)",
        position: { x: 640, y: 220 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 3,
          applyJitterMs: 0,
          readLatencyMs: 3,
          maxConnections: 16,
          maxQueueDepth: 32,
          maxOutOfOrderBuffer: 64,
          crashPersistence: "PERSISTENT_KV",
          defaultReadConsistency: "READ_YOUR_WRITES",
          consistencyViolationBehavior: "SERVE_ANYWAY",
          waitForLsnTimeoutMs: 250
        }
      },
      {
        id: "replica-2",
        kind: "replicated_replica",
        label: "Replica 2 (Spiked Link)",
        position: { x: 640, y: 360 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 3,
          applyJitterMs: 0,
          readLatencyMs: 3,
          maxConnections: 16,
          maxQueueDepth: 32,
          maxOutOfOrderBuffer: 64,
          crashPersistence: "PERSISTENT_KV",
          defaultReadConsistency: "READ_YOUR_WRITES",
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
      createBidirectionalLink("link-primary-replica1", "primary-1", "replica-1", 5),
      createBidirectionalLink("link-primary-replica2", "primary-1", "replica-2", 5)
    ],
    faults: [
      {
        id: "fault-spike-replica2",
        atTimeMs: 1500,
        type: "LINK_LATENCY_SPIKE",
        targetId: "link-primary-replica2",
        direction: "BOTH",
        addedLatencyMs: 220,
        durationMs: 1500
      }
    ],
    recordedCommands: []
  }
};
