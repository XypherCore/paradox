import { EXPERIMENT_SCHEMA_VERSION_1_1, REPLICATION_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_REPL_COUNTERFACTUAL_DIVERGENCE: ReferenceLab = {
  id: "lab-11-repl-counterfactual-divergence",
  slug: "11-repl-counterfactual-divergence",
  title: "11 — Counterfactual Replication Policy Branching (Divergence)",
  difficulty: "Intermediate",
  summary:
    "Designed for Divergence timeline branching: establishes an ASYNC + EVENTUAL baseline exhibiting heavy stale reads, ready to fork mid-run with SEMI_SYNC quorum acknowledgments and READ_YOUR_WRITES enforcement for direct counterfactual delta comparison.",
  learningObjectives: [
    "Fork from an identical checkpoint under identical workload, topology, and PRNG history.",
    "Mutate UPDATE_REPLICATION_POLICY (ASYNC -> SEMI_SYNC) and UPDATE_READ_CONSISTENCY (EVENTUAL -> READ_YOUR_WRITES / WAIT_FOR_LSN).",
    "Quantify write latency vs stale-read reduction trade-offs inside Branch Compare."
  ],
  expectedObservations: [
    "Baseline main branch completes fast writes but accumulates frequent expectedStaleReads and session anomalies.",
    "Forked SEMI_SYNC + READ_YOUR_WRITES branch cuts expectedStaleReads sharply at the cost of higher p95 latency.",
    "Comparative replication deltas remain isolated per branch and never retroactively modify pre-fork history."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
    engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-11-repl-counterfactual-divergence",
      name: "11 — Counterfactual Replication Policy Branching (Divergence)",
      description: "Counterfactual baseline for Divergence fork-and-mutate replication policy comparison.",
      tags: ["replication", "divergence", "counterfactual", "semi-sync", "read-your-writes"]
    },
    seed: "paradox-lab-11",
    termination: {
      maxVirtualTimeMs: 4_500,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Counterfactual Client (45 RPS)",
        position: { x: 40, y: 190 },
        config: {
          targetId: "app-1",
          arrivalPattern: "constant",
          rateRps: 45,
          requestTimeoutMs: 650,
          readRatio: 0.6,
          keySpaceSize: 5,
          sessionCount: 4
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server",
        position: { x: 320, y: 190 },
        config: {
          serviceTimeMs: 3,
          serviceJitterMs: 0,
          maxConcurrency: 32,
          maxQueueDepth: 64,
          downstreamWriteTargetId: "primary-1",
          downstreamReadTargets: ["replica-1", "replica-2"],
          readRoutingPolicy: "REPLICAS_ROUND_ROBIN",
          downstreamTimeoutMs: 600
        }
      },
      {
        id: "primary-1",
        kind: "replicated_primary",
        label: "Primary (Fork Target)",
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
          maxConnections: 32,
          maxQueueDepth: 64,
          replicationDelayMs: 60,
          replicationBatchSize: 4,
          catchupIntervalMs: 60
        }
      },
      {
        id: "replica-1",
        kind: "replicated_replica",
        label: "Replica 1 (Near: +20ms)",
        position: { x: 640, y: 220 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 4,
          applyJitterMs: 0,
          readLatencyMs: 3,
          maxConnections: 32,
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
        label: "Replica 2 (Far: +90ms)",
        position: { x: 640, y: 360 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 4,
          applyJitterMs: 0,
          readLatencyMs: 3,
          maxConnections: 32,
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
      createBidirectionalLink("link-primary-replica1", "primary-1", "replica-1", 20),
      createBidirectionalLink("link-primary-replica2", "primary-1", "replica-2", 90)
    ],
    faults: [],
    recordedCommands: []
  }
};
