import { EXPERIMENT_SCHEMA_VERSION_1_2, RESILIENCE_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_RESIL_COUNTERFACTUAL_COMPARISON: ReferenceLab = {
  id: "lab-19-resil-counterfactual-comparison",
  slug: "19-resil-counterfactual-comparison",
  title: "19 — Counterfactual Resilience Comparison (Divergence)",
  difficulty: "Intermediate",
  summary:
    "Establishes an unbuffered, non-idempotent fixed-retry baseline under a mid-run link latency spike—causing severe attempt amplification and duplicate write execution—primed for Divergence checkpoint branching into jittered budgets, CircuitBreaker isolation, and IdempotencyCache deduplication.",
  learningObjectives: [
    "Fork mid-run prior to a 600ms network latency spike and apply explicit UPDATE_RETRY_POLICY, UPDATE_CIRCUIT_BREAKER, and UPDATE_IDEMPOTENCY_POLICY mutations.",
    "Quantify duplicateMutationsExecuted vs idempotentReplaysServed and transport attempt amplification across branches.",
    "Verify non-retroactive isolation ensuring pre-fork retries/duplicates remain untouched in comparative baselines."
  ],
  expectedObservations: [
    "Trunk aggressively retries unkeyed uncertain write timeouts every 5ms without circuit breaking, amplifying transport load and executing duplicate mutations.",
    "A forked branch enabling attachIdempotencyKey + EXPONENTIAL/FULL jitter + retryBudget + CircuitBreaker + DB IdempotencyCache cuts duplicate writes and caps post-fork retry amplification.",
    "Branch Compare reports exact post-fork deltas across logical success, attemptAmplification, circuitBreakerRejections, and idempotentReplaysServed."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
    engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-19-resil-counterfactual-comparison",
      name: "19 — Counterfactual Resilience Comparison (Divergence)",
      description: "Brittle fixed-retry non-idempotent baseline for Divergence resilience policy branching.",
      tags: ["resilience", "divergence", "counterfactual", "retry-storm", "idempotency", "circuit-breaker"]
    },
    seed: "paradox-lab-19",
    termination: {
      maxVirtualTimeMs: 3_500,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Brittle Retry Client (50 RPS)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "app-1",
          arrivalPattern: "constant",
          rateRps: 50,
          requestTimeoutMs: 650,
          readRatio: 0,
          attachIdempotencyKey: false,
          retryPolicy: {
            maxAttempts: 4,
            perAttemptTimeoutMs: 95,
            backoffStrategy: "FIXED",
            baseBackoffMs: 5,
            maxBackoffMs: 5,
            jitterMode: "NONE",
            allowNonIdempotentWriteRetries: true,
            retryOnUncertainTimeout: true
          }
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "API Gateway",
        position: { x: 300, y: 180 },
        config: {
          serviceTimeMs: 4,
          maxConcurrency: 16,
          maxQueueDepth: 32,
          downstreamTargetId: "db-1",
          downstreamTimeoutMs: 450
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Ledger Store (Unkeyed)",
        position: { x: 560, y: 180 },
        config: {
          readLatencyMs: 8,
          writeLatencyMs: 12,
          maxConnections: 6,
          maxQueueDepth: 16
        }
      }
    ],
    links: [
      createBidirectionalLink("link-client-app", "client-1", "app-1", 3),
      createBidirectionalLink("link-app-db", "app-1", "db-1", 4)
    ],
    faults: [
      {
        id: "fault-spike-compare",
        atTimeMs: 600,
        type: "LINK_LATENCY_SPIKE",
        targetId: "link-app-db",
        direction: "BOTH",
        addedLatencyMs: 120,
        durationMs: 1_200
      }
    ],
    recordedCommands: []
  }
};
