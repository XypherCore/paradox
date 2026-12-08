import { EXPERIMENT_SCHEMA_VERSION_1_2, RESILIENCE_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_RESIL_CLOCK_SKEW_ANOMALIES: ReferenceLab = {
  id: "lab-16-resil-clock-skew-anomalies",
  slug: "16-resil-clock-skew-anomalies",
  title: "16 — Component-Local Clock Skew & Lease / TTL Anomalies",
  difficulty: "Intermediate",
  summary:
    "Injects deterministic forward CLOCK_SKEW jumps and clock drift onto a MessageQueue broker and database while holding the canonical engine clock (SimTimeUs) strictly monotonic, triggering lease-timeout redeliveries and premature TTL expiry.",
  learningObjectives: [
    "Verify that component-local clock jumps/drift reschedule affected node timers without altering canonical SimTimeUs ordering.",
    "Observe lease-expiry anomalies (clockSkewAnomalies > 0) forcing redundant consumer redeliveries despite healthy consumers.",
    "Track clockSkewEvents and clockSkewTimersRescheduled in ResilienceMonitor alongside duplicate-write idempotency protection."
  ],
  expectedObservations: [
    "Forward +550ms CLOCK_SKEW on mq-1 at 180ms reschedules active ack leases (clockSkewTimersRescheduled > 0) and induces CLOCK_SKEW_ANOMALY redeliveries.",
    "Canonical virtual time advances strictly monotonically with zero heap causality violations.",
    "Downstream Persistent IdempotencyCache absorbs redundant redeliveries cleanly until +1500ms clock skew on db-1 prematurely ages local TTL entries."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
    engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-16-resil-clock-skew-anomalies",
      name: "16 — Component-Local Clock Skew & Lease / TTL Anomalies",
      description: "Component-local clock offset/drift vs invariant canonical simulation clock and lease anomalies.",
      tags: ["resilience", "clock-skew", "timers", "lease-expiry", "ttl"]
    },
    seed: "paradox-lab-16",
    termination: {
      maxVirtualTimeMs: 5_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Write Client (25 RPS)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "app-1",
          arrivalPattern: "finite_batch",
          rateRps: 25,
          maxRequests: 32,
          requestTimeoutMs: 900,
          readRatio: 0,
          attachIdempotencyKey: true,
          retryPolicy: {
            maxAttempts: 2,
            perAttemptTimeoutMs: 400,
            backoffStrategy: "FIXED",
            baseBackoffMs: 25,
            maxBackoffMs: 25,
            jitterMode: "NONE"
          }
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "Producer Service",
        position: { x: 280, y: 180 },
        config: {
          serviceTimeMs: 4,
          maxConcurrency: 8,
          maxQueueDepth: 16,
          downstreamTargetId: "mq-1",
          downstreamTimeoutMs: 500,
          downstreamQueueTarget: true
        }
      },
      {
        id: "mq-1",
        kind: "message_queue",
        label: "Skew-Sensitive Queue",
        position: { x: 520, y: 180 },
        config: {
          consumerIds: ["db-1"],
          deliveryGuarantee: "AT_LEAST_ONCE",
          producerAckMode: "ON_ENQUEUE",
          maxQueueDepth: 32,
          maxInFlightDeliveries: 4,
          maxDeliveries: 3,
          ackTimeoutMs: 450,
          redeliveryDelayMs: 10,
          maxDlqDepth: 16,
          overflowPolicy: "REJECT_NEW",
          durabilityMode: "DURABLE_LOG"
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Storage Engine",
        position: { x: 760, y: 180 },
        config: {
          readLatencyMs: 8,
          writeLatencyMs: 65,
          maxConnections: 4,
          maxQueueDepth: 16,
          idempotency: {
            enabled: true,
            ttlMs: 1_200,
            maxEntries: 128,
            inFlightPolicy: "COALESCE_WAITERS",
            durability: "PERSISTENT"
          }
        }
      }
    ],
    links: [
      createBidirectionalLink("link-client-app", "client-1", "app-1", 3),
      createBidirectionalLink("link-app-mq", "app-1", "mq-1", 3),
      createBidirectionalLink("link-mq-db", "mq-1", "db-1", 5)
    ],
    faults: [
      {
        id: "fault-mq-clock-skew",
        atTimeMs: 180,
        type: "CLOCK_SKEW",
        targetId: "mq-1",
        offsetMs: 550,
        driftPpm: 2_000,
        durationMs: 600
      },
      {
        id: "fault-db-clock-skew",
        atTimeMs: 300,
        type: "CLOCK_SKEW",
        targetId: "db-1",
        offsetMs: 1_500,
        durationMs: 700
      }
    ],
    recordedCommands: []
  }
};
