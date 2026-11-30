import { EXPERIMENT_SCHEMA_VERSION, SUPPORTED_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";

export const LAB_HEALTHY_THREE_TIER: ReferenceLab = {
  id: "lab-01-healthy-three-tier",
  slug: "01-healthy-three-tier",
  title: "01 — Healthy 3-Tier Baseline",
  difficulty: "Baseline",
  summary:
    "Steady Poisson workload traversing a round-robin Load Balancer, two Application Servers, and an abstract Database with ample capacity.",
  learningObjectives: [
    "Establish baseline round-trip latency and utilization under Poisson arrivals.",
    "Verify balanced round-robin routing across healthy backend servers.",
    "Inspect multi-hop causal traces from request generation through DB execution to completion."
  ],
  expectedObservations: [
    "Zero dropped, timed-out, or stranded requests across the 360-request Poisson run.",
    "Approximately equal request distribution between app-1 and app-2.",
    "Moderate server and database utilization with near-zero queuing delay."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    engineCompatibility: SUPPORTED_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-01-healthy-three-tier",
      name: "01 — Healthy 3-Tier Baseline",
      description: "Steady Poisson workload across Client -> LB -> 2 App Servers -> Database.",
      tags: ["baseline", "three-tier", "round-robin"]
    },
    seed: "paradox-lab-01",
    termination: {
      maxVirtualTimeMs: 12_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "API Client (40 RPS)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "lb-1",
          arrivalPattern: "poisson",
          rateRps: 40,
          maxRequests: 360,
          requestTimeoutMs: 500,
          readRatio: 0.8
        }
      },
      {
        id: "lb-1",
        kind: "load_balancer",
        label: "Edge Load Balancer",
        position: { x: 280, y: 180 },
        config: {
          targets: ["app-1", "app-2"],
          routingPolicy: "round_robin",
          healthCheck: {
            enabled: true,
            intervalMs: 1000,
            timeoutMs: 200,
            unhealthyThreshold: 2,
            healthyThreshold: 2
          },
          noHealthyBackendPolicy: "FAIL_FAST_503"
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server 1",
        position: { x: 540, y: 80 },
        config: {
          serviceTimeMs: 8,
          serviceJitterMs: 2,
          maxConcurrency: 8,
          maxQueueDepth: 32,
          downstreamTargetId: "db-1"
        }
      },
      {
        id: "app-2",
        kind: "app_server",
        label: "App Server 2",
        position: { x: 540, y: 280 },
        config: {
          serviceTimeMs: 8,
          serviceJitterMs: 2,
          maxConcurrency: 8,
          maxQueueDepth: 32,
          downstreamTargetId: "db-1"
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Primary Store (Abstract)",
        position: { x: 820, y: 180 },
        config: {
          readLatencyMs: 6,
          writeLatencyMs: 14,
          latencyJitterMs: 2,
          maxConnections: 8,
          maxQueueDepth: 16
        }
      }
    ],
    links: [
      {
        id: "link-client-lb",
        sourceId: "client-1",
        targetId: "lb-1",
        forward: { baseLatencyMs: 4, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 4, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "link-lb-app1",
        sourceId: "lb-1",
        targetId: "app-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "link-lb-app2",
        sourceId: "lb-1",
        targetId: "app-2",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "link-app1-db",
        sourceId: "app-1",
        targetId: "db-1",
        forward: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "link-app2-db",
        sourceId: "app-2",
        targetId: "db-1",
        forward: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [],
    recordedCommands: []
  }
};
