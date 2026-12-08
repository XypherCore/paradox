import { EXPERIMENT_SCHEMA_VERSION_1_2, RESILIENCE_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_RESIL_RATE_LIMITER_SHAPING: ReferenceLab = {
  id: "lab-15-resil-rate-limiter-shaping",
  slug: "15-resil-rate-limiter-shaping",
  title: "15 — Token-Bucket Rate Limiting & Overload Protection",
  difficulty: "Baseline",
  summary:
    "Demonstrates exact-remainder BigInt TokenBucket rate limiting at the application tier under a 140 RPS burst, shedding excess load via HTTP 429 while shielding downstream database connections from saturation.",
  learningObjectives: [
    "Observe fixed-point BigInt micro-token replenishment under steady and burst arrival intervals.",
    "Distinguish RATE_LIMITED_429 rejections from downstream QUEUE_FULL_503 database exhaustion.",
    "Verify strict request conservation across admitted completions and 429 rejections."
  ],
  expectedObservations: [
    "Initial bucketCapacity (10 tokens) admits early burst traffic cleanly before rateLimitRejected rises during 140 RPS spikes.",
    "Database pool (maxConnections: 4) stays unsaturated with zero downstream DB queue rejections.",
    "Quiet windows allow exact token refill recovery with zero cumulative rounding drift."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
    engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-15-resil-rate-limiter-shaping",
      name: "15 — Token-Bucket Rate Limiting & Overload Protection",
      description: "Token-bucket ingress rate limiting protecting constrained downstream DB connections.",
      tags: ["resilience", "rate-limiter", "token-bucket", "overload-protection"]
    },
    seed: "paradox-lab-15",
    termination: {
      maxVirtualTimeMs: 3_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Burst Client (25 -> 140 RPS)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "app-1",
          arrivalPattern: "burst",
          rateRps: 25,
          burstConfig: {
            burstRateRps: 140,
            burstDurationMs: 800,
            quietDurationMs: 1_200
          },
          requestTimeoutMs: 400,
          readRatio: 0.7
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "Rate-Limited API",
        position: { x: 300, y: 180 },
        config: {
          serviceTimeMs: 8,
          maxConcurrency: 12,
          maxQueueDepth: 24,
          downstreamTargetId: "db-1",
          downstreamTimeoutMs: 350,
          rateLimiter: {
            enabled: true,
            bucketCapacity: 10,
            refillRatePerSec: 35,
            tokensPerRequest: 1,
            exceededPolicy: "REJECT_429",
            maxQueueDepth: 0
          }
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Protected DB",
        position: { x: 560, y: 180 },
        config: {
          readLatencyMs: 6,
          writeLatencyMs: 12,
          maxConnections: 4,
          maxQueueDepth: 12
        }
      }
    ],
    links: [
      createBidirectionalLink("link-client-app", "client-1", "app-1", 3),
      createBidirectionalLink("link-app-db", "app-1", "db-1", 4)
    ],
    faults: [],
    recordedCommands: []
  }
};
