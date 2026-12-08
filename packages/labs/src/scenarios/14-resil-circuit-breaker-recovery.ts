import { EXPERIMENT_SCHEMA_VERSION_1_2, RESILIENCE_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_RESIL_CIRCUIT_BREAKER_RECOVERY: ReferenceLab = {
  id: "lab-14-resil-circuit-breaker-recovery",
  slug: "14-resil-circuit-breaker-recovery",
  title: "14 — Circuit Breaker Recovery Cycle (CLOSED → OPEN → HALF_OPEN)",
  difficulty: "Intermediate",
  summary:
    "Demonstrates deterministic generation-aware CircuitBreaker transitions across a backend database outage: sustained failures trip CLOSED -> OPEN (fail-fast CIRCUIT_OPEN_REJECTED), cooldown admits bounded HALF_OPEN probes, and probe success restores CLOSED.",
  learningObjectives: [
    "Trace deterministic CLOSED -> OPEN -> HALF_OPEN -> CLOSED state transitions anchored to virtual time.",
    "Observe zero downstream dispatch while OPEN and bounded probe concurrency (halfOpenMaxCalls = 2) during recovery.",
    "Verify full recovery to CLOSED throughput once backend database availability restores at 1100ms."
  ],
  expectedObservations: [
    "Crashing db-1 at 350ms drives failureRate above 0.50, tripping the breaker OPEN and shedding load locally via CIRCUIT_OPEN_REJECTED.",
    "After db-1 recovers at 1100ms, the subsequent openDurationMs (400ms) expiration admits HALF_OPEN probes that succeed and close the circuit.",
    "At least 3 state transitions complete cleanly with final circuitBreakerState === CLOSED."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
    engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-14-resil-circuit-breaker-recovery",
      name: "14 — Circuit Breaker Recovery Cycle (CLOSED → OPEN → HALF_OPEN)",
      description: "Full generation-aware CircuitBreaker outage trip, fail-fast shedding, and HALF_OPEN probe recovery.",
      tags: ["resilience", "circuit-breaker", "half-open", "fail-fast"]
    },
    seed: "paradox-lab-14",
    termination: {
      maxVirtualTimeMs: 3_500,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Breaker Client (30 RPS)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "app-1",
          arrivalPattern: "constant",
          rateRps: 30,
          requestTimeoutMs: 300,
          readRatio: 0.8,
          circuitBreaker: {
            enabled: true,
            slidingWindowSize: 8,
            minimumNumberOfCalls: 4,
            failureRateThreshold: 0.5,
            consecutiveFailureThreshold: 3,
            openDurationMs: 400,
            halfOpenMaxCalls: 2,
            halfOpenSuccessThreshold: 2,
            cooldownClockMode: "CANONICAL"
          }
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "Edge Service",
        position: { x: 300, y: 180 },
        config: {
          serviceTimeMs: 4,
          maxConcurrency: 8,
          maxQueueDepth: 16,
          downstreamTargetId: "db-1",
          downstreamTimeoutMs: 220
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Backend Store",
        position: { x: 560, y: 180 },
        config: {
          readLatencyMs: 5,
          writeLatencyMs: 10,
          maxConnections: 8,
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
        id: "fault-db-crash",
        atTimeMs: 350,
        type: "NODE_CRASH",
        targetId: "db-1"
      },
      {
        id: "fault-db-recover",
        atTimeMs: 1_100,
        type: "NODE_RECOVER",
        targetId: "db-1"
      }
    ],
    recordedCommands: []
  }
};
