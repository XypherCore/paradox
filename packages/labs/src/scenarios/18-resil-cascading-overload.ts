import { EXPERIMENT_SCHEMA_VERSION_1_2, RESILIENCE_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_RESIL_CASCADING_OVERLOAD: ReferenceLab = {
  id: "lab-18-resil-cascading-overload",
  slug: "18-resil-cascading-overload",
  title: "18 — Cascading Disk-Slowdown Overload & Containment",
  difficulty: "Failure Analysis",
  summary:
    "Simulates a multi-tier cascading failure triggered when database DISK_SLOW_IO collides with burst arrivals, demonstrating layered defense across TokenBucket rate limits, DEAD_LETTER_NEW queue overflow, sliding retry budgets, and CircuitBreaker fail-fast isolation.",
  learningObjectives: [
    "Trace how storage latency degradation propagates upstream across message queues and consumer leases.",
    "Observe multiple coordinated resilience boundaries firing deterministically: diskSlowIoOps, dlqMovedTotal, rateLimitRejected, and circuitBreakerRejections.",
    "Verify clean post-fault drain recovery once slow I/O restores at 1100ms."
  ],
  expectedObservations: [
    "350ms–1100ms +180ms DISK_SLOW_IO exhausts DB slots, triggering queue ack timeouts, retries, and DEAD_LETTER_NEW overflows.",
    "TokenBucket shedding and CircuitBreaker fail-fast containment arrest cascade amplification while idempotency keeps duplicate mutations zeroed.",
    "Traffic settles cleanly at stopWhenIdle === true after disk latency recovers."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
    engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-18-resil-cascading-overload",
      name: "18 — Cascading Disk-Slowdown Overload & Containment",
      description: "Multi-layer cascade triggered by disk slowdown and contained by rate limiter, DLQ, retry budget, and breaker.",
      tags: ["resilience", "cascade", "disk-slow-io", "dlq", "circuit-breaker", "rate-limiter"]
    },
    seed: "paradox-lab-18",
    termination: {
      maxVirtualTimeMs: 3_500,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Burst Client (30 -> 90 RPS)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "app-1",
          arrivalPattern: "burst",
          rateRps: 30,
          burstConfig: {
            burstRateRps: 90,
            burstDurationMs: 1_000,
            quietDurationMs: 1_000
          },
          requestTimeoutMs: 500,
          readRatio: 0.2,
          attachIdempotencyKey: true,
          retryPolicy: {
            maxAttempts: 3,
            perAttemptTimeoutMs: 110,
            backoffStrategy: "EXPONENTIAL",
            baseBackoffMs: 15,
            maxBackoffMs: 100,
            jitterMode: "FULL",
            retryBudget: {
              enabled: true,
              windowMs: 1_500,
              maxRetryRatio: 0.4,
              minRetriesInWindow: 2
            }
          },
          circuitBreaker: {
            enabled: true,
            slidingWindowSize: 8,
            minimumNumberOfCalls: 4,
            failureRateThreshold: 0.5,
            consecutiveFailureThreshold: 3,
            openDurationMs: 250,
            halfOpenMaxCalls: 2,
            halfOpenSuccessThreshold: 1,
            cooldownClockMode: "CANONICAL"
          }
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "Guarded API",
        position: { x: 280, y: 180 },
        config: {
          serviceTimeMs: 5,
          maxConcurrency: 8,
          maxQueueDepth: 16,
          downstreamTargetId: "mq-1",
          downstreamTimeoutMs: 350,
          downstreamQueueTarget: true,
          rateLimiter: {
            enabled: true,
            bucketCapacity: 12,
            refillRatePerSec: 45,
            tokensPerRequest: 1,
            exceededPolicy: "REJECT_429",
            maxQueueDepth: 0
          }
        }
      },
      {
        id: "mq-1",
        kind: "message_queue",
        label: "Dead-Letter Queue Broker",
        position: { x: 520, y: 180 },
        config: {
          consumerIds: ["db-1"],
          deliveryGuarantee: "AT_LEAST_ONCE",
          producerAckMode: "ON_ENQUEUE",
          maxQueueDepth: 10,
          maxInFlightDeliveries: 3,
          maxDeliveries: 2,
          ackTimeoutMs: 150,
          redeliveryDelayMs: 15,
          maxDlqDepth: 24,
          dlqRetentionPolicy: "DROP_OLDEST_DLQ",
          overflowPolicy: "DEAD_LETTER_NEW",
          durabilityMode: "DURABLE_LOG"
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Slow-IO DB",
        position: { x: 760, y: 180 },
        config: {
          readLatencyMs: 6,
          writeLatencyMs: 14,
          maxConnections: 3,
          maxQueueDepth: 8,
          idempotency: {
            enabled: true,
            ttlMs: 4_000,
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
      createBidirectionalLink("link-mq-db", "mq-1", "db-1", 4)
    ],
    faults: [
      {
        id: "fault-cascade-disk-slow",
        atTimeMs: 350,
        type: "DISK_SLOW_IO",
        targetId: "db-1",
        addedLatencyMs: 180,
        ioScope: "ALL_IO",
        durationMs: 750
      }
    ],
    recordedCommands: []
  }
};
