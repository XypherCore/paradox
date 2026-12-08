import { EXPERIMENT_SCHEMA_VERSION_1_2, RESILIENCE_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_RESIL_DISK_FAILURE_DURABILITY: ReferenceLab = {
  id: "lab-17-resil-disk-failure-durability",
  slug: "17-resil-disk-failure-durability",
  title: "17 — Disk I/O Faults & Replication Durability Matrix",
  difficulty: "Failure Analysis",
  summary:
    "Combines DISK_SLOW_IO and DISK_FAILURE (FAIL_WRITES) faults with primary-replica ASYNC + VOLATILE_TAIL_LOSS replication, demonstrating WAL flush failures (REPL_PRIMARY_WAL_FLUSH_FAILED) and acknowledged write loss on subsequent primary crash.",
  learningObjectives: [
    "Observe DISK_SLOW_IO write-path latency amplification without corrupting log sequence monotonicity.",
    "Trace how FAIL_WRITES prevents background WAL flush persistence (diskWalFlushFailures > 0) and rejects new writes with DISK_IO_ERROR.",
    "Connect stalled WAL flushing directly to ACKED_WRITE_LOST upon primary NODE_CRASH recovery under VOLATILE_TAIL_LOSS."
  ],
  expectedObservations: [
    "100ms–350ms DISK_SLOW_IO adds deterministic write I/O latency across diskSlowIoOps > 0.",
    "FAIL_WRITES at 400ms triggers REPL_PRIMARY_WAL_FLUSH_FAILED (diskWalFlushFailures > 0) and rejects concurrent write requests (diskIoErrors > 0).",
    "Crashing primary-1 at 700ms before WAL flush completes surfaces non-zero ackedWritesLost cleanly."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
    engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-17-resil-disk-failure-durability",
      name: "17 — Disk I/O Faults & Replication Durability Matrix",
      description: "Combined resilience disk faults + single-leader replication durability interaction.",
      tags: ["resilience", "disk-failure", "disk-slow-io", "replication", "wal", "durability"]
    },
    seed: "paradox-lab-17",
    termination: {
      maxVirtualTimeMs: 4_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Write-Heavy Client (28 RPS)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "app-1",
          arrivalPattern: "finite_batch",
          rateRps: 28,
          maxRequests: 40,
          requestTimeoutMs: 600,
          readRatio: 0.25,
          keySpaceSize: 6,
          sessionCount: 2
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Router",
        position: { x: 280, y: 180 },
        config: {
          serviceTimeMs: 4,
          maxConcurrency: 8,
          maxQueueDepth: 24,
          downstreamWriteTargetId: "primary-1",
          downstreamReadTargets: ["replica-1"],
          readRoutingPolicy: "REPLICAS_ROUND_ROBIN",
          downstreamTimeoutMs: 400
        }
      },
      {
        id: "primary-1",
        kind: "replicated_primary",
        label: "Primary (VOLATILE_TAIL_LOSS)",
        position: { x: 560, y: 110 },
        config: {
          replicaIds: ["replica-1"],
          replicationMode: "ASYNC",
          writeAckPolicy: "LEADER_ONLY",
          standbyAckStage: "APPLIED",
          writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
          crashDurabilityMode: "VOLATILE_TAIL_LOSS",
          recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
          walFlushIntervalMs: 450,
          readLatencyMs: 3,
          writeLatencyMs: 6,
          maxConnections: 8,
          maxQueueDepth: 16,
          replicationDelayMs: 300,
          replicationBatchSize: 2,
          catchupIntervalMs: 60
        }
      },
      {
        id: "replica-1",
        kind: "replicated_replica",
        label: "Standby Replica",
        position: { x: 560, y: 270 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 4,
          readLatencyMs: 3,
          maxConnections: 8,
          maxQueueDepth: 16,
          maxOutOfOrderBuffer: 32,
          crashPersistence: "PERSISTENT_KV",
          defaultReadConsistency: "EVENTUAL",
          consistencyViolationBehavior: "SERVE_ANYWAY",
          waitForLsnTimeoutMs: 250
        }
      }
    ],
    links: [
      createBidirectionalLink("link-client-app", "client-1", "app-1", 3),
      createBidirectionalLink("link-app-primary", "app-1", "primary-1", 4),
      createBidirectionalLink("link-app-replica", "app-1", "replica-1", 4),
      createBidirectionalLink("link-primary-replica", "primary-1", "replica-1", 12)
    ],
    faults: [
      {
        id: "fault-disk-slow",
        atTimeMs: 100,
        type: "DISK_SLOW_IO",
        targetId: "primary-1",
        addedLatencyMs: 25,
        ioScope: "WRITES_ONLY",
        durationMs: 250
      },
      {
        id: "fault-disk-fail-writes",
        atTimeMs: 400,
        type: "DISK_FAILURE",
        targetId: "primary-1",
        mode: "FAIL_WRITES",
        durationMs: 450
      },
      {
        id: "fault-primary-crash",
        atTimeMs: 700,
        type: "NODE_CRASH",
        targetId: "primary-1"
      },
      {
        id: "fault-primary-recover",
        atTimeMs: 900,
        type: "NODE_RECOVER",
        targetId: "primary-1"
      }
    ],
    recordedCommands: []
  }
};
