import { EXPERIMENT_SCHEMA_VERSION_1_1, REPLICATION_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_REPL_ASYNC_STALE_READS: ReferenceLab = {
  id: "lab-06-repl-async-stale-reads",
  slug: "06-repl-async-stale-reads",
  title: "06 — Async Replication Stale Reads & Session Anomalies",
  difficulty: "Intermediate",
  summary:
    "Demonstrates why ASYNC + LEADER_ONLY acknowledgments paired with asymmetrical replica latency generate expected stale reads and client-observed read-your-writes / monotonic-read anomalies without violating EVENTUAL read contracts.",
  learningObjectives: [
    "Separate expected stale reads (reading behind Primary latest version) from enforced consistency violations.",
    "Observe Read-Your-Writes and Monotonic-Read session anomalies when round-robin reads bounce between unevenly lagging replicas.",
    "Verify low write latency under LEADER_ONLY acknowledgment despite cross-region replica lag."
  ],
  expectedObservations: [
    "expectedStaleReads climbs steadily as hot-key writes acknowledge before reaching lagging replicas.",
    "Both observedSessionAnomalies.readYourWrites and observedSessionAnomalies.monotonicReads register positive counts.",
    "enforcedViolations stays at zero because clients explicitly request EVENTUAL read consistency."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
    engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-06-repl-async-stale-reads",
      name: "06 — Async Replication Stale Reads & Session Anomalies",
      description: "Asynchronous replication stale reads and session anomalies under eventual reads.",
      tags: ["replication", "stale-reads", "eventual-consistency", "session-anomalies"]
    },
    seed: "paradox-lab-06",
    termination: {
      maxVirtualTimeMs: 4_500,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Hot-Key Session Client (60 RPS)",
        position: { x: 40, y: 190 },
        config: {
          targetId: "app-1",
          arrivalPattern: "constant",
          rateRps: 60,
          requestTimeoutMs: 400,
          readRatio: 0.72,
          keySpaceSize: 3,
          sessionCount: 3,
          operationConsistency: "EVENTUAL"
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "API Router (RR Replicas)",
        position: { x: 320, y: 190 },
        config: {
          serviceTimeMs: 3,
          serviceJitterMs: 0,
          maxConcurrency: 32,
          maxQueueDepth: 64,
          downstreamWriteTargetId: "primary-1",
          downstreamReadTargets: ["replica-1", "replica-2"],
          readRoutingPolicy: "REPLICAS_ROUND_ROBIN",
          downstreamTimeoutMs: 350
        }
      },
      {
        id: "primary-1",
        kind: "replicated_primary",
        label: "Primary DB (ASYNC Fast Ack)",
        position: { x: 640, y: 80 },
        config: {
          replicaIds: ["replica-1", "replica-2"],
          replicationMode: "ASYNC",
          writeAckPolicy: "LEADER_ONLY",
          standbyAckStage: "APPLIED",
          writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
          crashDurabilityMode: "DURABLE_WAL",
          recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
          readLatencyMs: 3,
          writeLatencyMs: 5,
          latencyJitterMs: 0,
          maxConnections: 16,
          maxQueueDepth: 64,
          replicationDelayMs: 90,
          replicationBatchSize: 4,
          catchupIntervalMs: 60
        }
      },
      {
        id: "replica-1",
        kind: "replicated_replica",
        label: "Replica 1 (Near: +15ms)",
        position: { x: 640, y: 220 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 4,
          applyJitterMs: 0,
          readLatencyMs: 3,
          maxConnections: 16,
          maxQueueDepth: 64,
          maxOutOfOrderBuffer: 64,
          crashPersistence: "PERSISTENT_KV",
          defaultReadConsistency: "EVENTUAL",
          consistencyViolationBehavior: "SERVE_ANYWAY",
          waitForLsnTimeoutMs: 250
        }
      },
      {
        id: "replica-2",
        kind: "replicated_replica",
        label: "Replica 2 (Far: +140ms)",
        position: { x: 640, y: 360 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 4,
          applyJitterMs: 0,
          readLatencyMs: 3,
          maxConnections: 16,
          maxQueueDepth: 64,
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
      createBidirectionalLink("link-app-replica2", "app-1", "replica-2", 2),
      createBidirectionalLink("link-primary-replica1", "primary-1", "replica-1", 15),
      createBidirectionalLink("link-primary-replica2", "primary-1", "replica-2", 140)
    ],
    faults: [],
    recordedCommands: []
  }
};
