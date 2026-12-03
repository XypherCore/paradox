import { EXPERIMENT_SCHEMA_VERSION_1_1, REPLICATION_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_REPL_PARTITION_CATCHUP: ReferenceLab = {
  id: "lab-08-repl-partition-catchup",
  slug: "08-repl-partition-catchup",
  title: "08 — Network Partition & Replica Catch-Up",
  difficulty: "Failure Analysis",
  summary:
    "Isolates replica-2 via a scheduled bidirectional partition from 1200ms to 3200ms while READ_YOUR_WRITES consistency checks fail unmet stale reads with 503; reconnection triggers deterministic log catch-up.",
  learningObjectives: [
    "Trace replica-2 LSN stalling during link disconnection while replica-1 keeps advancing.",
    "Distinguish fail-fast consistency enforcement (REPL_CONSISTENCY_REJECTED_503) from silent stale reads.",
    "Observe periodic catchupIntervalMs probing emitting REPL_CATCHUP_STARTED and REPL_CATCHUP_COMPLETED after heal."
  ],
  expectedObservations: [
    "Between 1200ms and 3200ms, primary->replica-2 frames drop on disconnected link-primary-replica2.",
    "Partitioned reads routed to lagging replica-2 fail with REPL_CONSISTENCY_REJECTED_503 under READ_YOUR_WRITES.",
    "After LINK_RECONNECT at 3200ms, batched catch-up transfers missed WAL entries until replica-2 rejoins primary head."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
    engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-08-repl-partition-catchup",
      name: "08 — Network Partition & Replica Catch-Up",
      description: "Partition isolates replica-2, triggers RYW 503 rejections, and heals via batched catch-up.",
      tags: ["replication", "partition", "catch-up", "read-your-writes"]
    },
    seed: "paradox-lab-08",
    termination: {
      maxVirtualTimeMs: 5_800,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Session RYW Client (30 RPS)",
        position: { x: 40, y: 190 },
        config: {
          targetId: "app-1",
          arrivalPattern: "constant",
          rateRps: 30,
          requestTimeoutMs: 500,
          readRatio: 0.6,
          keySpaceSize: 8,
          sessionCount: 4,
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
        label: "Primary DB",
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
          maxQueueDepth: 32,
          replicationDelayMs: 4,
          replicationBatchSize: 6,
          catchupIntervalMs: 80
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
          consistencyViolationBehavior: "FAIL_UNMET_503",
          waitForLsnTimeoutMs: 250
        }
      },
      {
        id: "replica-2",
        kind: "replicated_replica",
        label: "Replica 2 (Partition Target)",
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
          consistencyViolationBehavior: "FAIL_UNMET_503",
          waitForLsnTimeoutMs: 250
        }
      }
    ],
    links: [
      createBidirectionalLink("link-client-app", "client-1", "app-1", 2),
      createBidirectionalLink("link-app-primary", "app-1", "primary-1", 2),
      createBidirectionalLink("link-app-replica1", "app-1", "replica-1", 2),
      createBidirectionalLink("link-app-replica2", "app-1", "replica-2", 2),
      createBidirectionalLink("link-primary-replica1", "primary-1", "replica-1", 4),
      createBidirectionalLink("link-primary-replica2", "primary-1", "replica-2", 4)
    ],
    faults: [
      {
        id: "fault-partition-r2",
        atTimeMs: 1200,
        type: "LINK_DISCONNECT",
        targetId: "link-primary-replica2",
        direction: "BOTH"
      },
      {
        id: "fault-heal-r2",
        atTimeMs: 3200,
        type: "LINK_RECONNECT",
        targetId: "link-primary-replica2",
        direction: "BOTH"
      }
    ],
    recordedCommands: []
  }
};
