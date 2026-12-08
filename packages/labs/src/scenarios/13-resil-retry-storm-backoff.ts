import { EXPERIMENT_SCHEMA_VERSION_1_2, RESILIENCE_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_RESIL_RETRY_STORM_BACKOFF: ReferenceLab = {
  id: "lab-13-resil-retry-storm-backoff",
  slug: "13-resil-retry-storm-backoff",
  title: "13 — Retry Storms, Exponential Backoff & Budget",
  difficulty: "Failure Analysis",
  summary:
    "Models transport retry amplification under a downstream latency spike, illustrating EXPONENTIAL + FULL jitter backoff, stale-attempt rejection, keyed write idempotency, and sliding O(1) retry budget capping.",
  learningObjectives: [
    "Distinguish logicalRequestsStarted/Succeeded/Failed strictly from totalTransportAttempts and retryAttemptsSent.",
    "Observe stale-attempt suppression (staleAttemptResponsesIgnored) when spiked delayed replies arrive past perAttemptTimeoutMs.",
    "Verify sliding RetryBudgetTracker capping storm amplification (retriesSuppressedByBudget > 0) while preserving write idempotency."
  ],
  expectedObservations: [
    "The 150ms–600ms +135ms link latency spike triggers retry attempts across clients while retriesSuppressedByBudget bounds amplification.",
    "Idempotency keys prevent retried writes from executing duplicate DB mutations (duplicateMutationsExecuted === 0).",
    "All 70 logical requests reconcile strictly under generated === completed + failed + pending."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
    engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-13-resil-retry-storm-backoff",
      name: "13 — Retry Storms, Exponential Backoff & Budget",
      description: "Exponential jitter backoff, retry budget clamping, and idempotent write deduplication under latency spike.",
      tags: ["resilience", "retries", "exponential-backoff", "jitter", "retry-budget", "idempotency"]
    },
    seed: "paradox-lab-13",
    termination: {
      maxVirtualTimeMs: 5_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Retrying Client (Budgeted)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "app-1",
          arrivalPattern: "finite_batch",
          rateRps: 70,
          maxRequests: 70,
          requestTimeoutMs: 650,
          readRatio: 0.5,
          attachIdempotencyKey: true,
          retryPolicy: {
            maxAttempts: 4,
            perAttemptTimeoutMs: 110,
            backoffStrategy: "EXPONENTIAL",
            baseBackoffMs: 20,
            maxBackoffMs: 160,
            jitterMode: "FULL",
            retryBudget: {
              enabled: true,
              windowMs: 2_000,
              maxRetryRatio: 0.35,
              minRetriesInWindow: 2
            }
          }
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "Stateless API",
        position: { x: 300, y: 180 },
        config: {
          serviceTimeMs: 5,
          maxConcurrency: 16,
          maxQueueDepth: 32,
          downstreamTargetId: "db-1",
          downstreamTimeoutMs: 400
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Idempotent DB",
        position: { x: 560, y: 180 },
        config: {
          readLatencyMs: 8,
          writeLatencyMs: 14,
          maxConnections: 8,
          maxQueueDepth: 32,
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
      createBidirectionalLink("link-app-db", "app-1", "db-1", 4)
    ],
    faults: [
      {
        id: "fault-spike-db",
        atTimeMs: 150,
        type: "LINK_LATENCY_SPIKE",
        targetId: "link-app-db",
        direction: "BOTH",
        addedLatencyMs: 135,
        durationMs: 450
      }
    ],
    recordedCommands: []
  }
};
