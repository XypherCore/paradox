import { EXPERIMENT_SCHEMA_VERSION_1_1, REPLICATION_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_REPL_HEALTHY_BASELINE: ReferenceLab = {
  id: "lab-05-repl-healthy-baseline",
  slug: "05-repl-healthy-baseline",
  title: "05 — Healthy Primary-Replica Replication",
  difficulty: "Baseline",
  summary:
    "Demonstrates steady primary-replica ASYNC replication under finite workload bursts: writes commit to Primary WAL log sequence numbers and replicate cleanly to two read replicas before drain completion.",
  learningObjectives: [
    "Trace ordered (epoch, lsn) log generation from Primary writes through asynchronous replica replay.",
    "Distinguish Primary read/write paths from App Server read routing across read replicas.",
    "Verify full replica catch-up and identical committed key-value convergence after traffic drains."
  ],
  expectedObservations: [
    "All 120 finite-batch requests complete deterministically with zero enforced consistency violations.",
    "Both replica-1 and replica-2 remain bounded at small LSN lag during traffic and catch up to 0 lag at idle.",
    "All written keys in keyspace [k0..k11] converge identically on primary-1, replica-1, and replica-2."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
    engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-05-repl-healthy-baseline",
      name: "05 — Healthy Primary-Replica Replication",
      description: "Steady primary-replica async replication baseline with full replica convergence.",
      tags: ["replication", "baseline", "async", "primary-replica"]
    },
    seed: "paradox-lab-05",
    termination: {
      maxVirtualTimeMs: 5_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Client Workload (120 reqs)",
        position: { x: 40, y: 200 },
        config: {
          targetId: "lb-1",
          arrivalPattern: "finite_batch",
          rateRps: 40,
          maxRequests: 120,
          requestTimeoutMs: 400,
          readRatio: 0.7,
          keySpaceSize: 12,
          sessionCount: 4,
          operationConsistency: "EVENTUAL"
        }
      },
      {
        id: "lb-1",
        kind: "load_balancer",
        label: "Load Balancer",
        position: { x: 250, y: 200 },
        config: {
          targets: ["app-1", "app-2"],
          routingPolicy: "round_robin",
          healthCheck: {
            enabled: true,
            intervalMs: 1000,
            timeoutMs: 250,
            unhealthyThreshold: 3,
            healthyThreshold: 2
          },
          noHealthyBackendPolicy: "FAIL_FAST_503"
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server 1",
        position: { x: 470, y: 110 },
        config: {
          serviceTimeMs: 4,
          serviceJitterMs: 1,
          maxConcurrency: 16,
          maxQueueDepth: 32,
          downstreamWriteTargetId: "primary-1",
          downstreamReadTargets: ["replica-1", "replica-2"],
          readRoutingPolicy: "REPLICAS_ROUND_ROBIN",
          downstreamTimeoutMs: 350
        }
      },
      {
        id: "app-2",
        kind: "app_server",
        label: "App Server 2",
        position: { x: 470, y: 290 },
        config: {
          serviceTimeMs: 4,
          serviceJitterMs: 1,
          maxConcurrency: 16,
          maxQueueDepth: 32,
          downstreamWriteTargetId: "primary-1",
          downstreamReadTargets: ["replica-1", "replica-2"],
          readRoutingPolicy: "REPLICAS_ROUND_ROBIN",
          downstreamTimeoutMs: 350
        }
      },
      {
        id: "primary-1",
        kind: "replicated_primary",
        label: "Primary DB (ASYNC)",
        position: { x: 740, y: 80 },
        config: {
          replicaIds: ["replica-1", "replica-2"],
          replicationMode: "ASYNC",
          writeAckPolicy: "LEADER_ONLY",
          standbyAckStage: "APPLIED",
          writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
          crashDurabilityMode: "DURABLE_WAL",
          recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
          readLatencyMs: 3,
          writeLatencyMs: 6,
          latencyJitterMs: 1,
          maxConnections: 16,
          maxQueueDepth: 32,
          replicationDelayMs: 4,
          replicationBatchSize: 4,
          catchupIntervalMs: 40
        }
      },
      {
        id: "replica-1",
        kind: "replicated_replica",
        label: "Replica 1 (EU)",
        position: { x: 740, y: 220 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 3,
          applyJitterMs: 1,
          readLatencyMs: 3,
          maxConnections: 16,
          maxQueueDepth: 32,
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
        label: "Replica 2 (US)",
        position: { x: 740, y: 360 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 3,
          applyJitterMs: 1,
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
      createBidirectionalLink("link-client-lb", "client-1", "lb-1", 2),
      createBidirectionalLink("link-lb-app1", "lb-1", "app-1", 1),
      createBidirectionalLink("link-lb-app2", "lb-1", "app-2", 1),
      createBidirectionalLink("link-app1-primary", "app-1", "primary-1", 3),
      createBidirectionalLink("link-app2-primary", "app-2", "primary-1", 3),
      createBidirectionalLink("link-app1-replica1", "app-1", "replica-1", 3),
      createBidirectionalLink("link-app1-replica2", "app-1", "replica-2", 3),
      createBidirectionalLink("link-app2-replica1", "app-2", "replica-1", 3),
      createBidirectionalLink("link-app2-replica2", "app-2", "replica-2", 3),
      createBidirectionalLink("link-primary-replica1", "primary-1", "replica-1", 5),
      createBidirectionalLink("link-primary-replica2", "primary-1", "replica-2", 8)
    ],
    faults: [],
    recordedCommands: []
  }
};
