import { EXPERIMENT_SCHEMA_VERSION, SUPPORTED_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";

export const LAB_DB_SATURATION_CASCADE: ReferenceLab = {
  id: "lab-02-db-saturation-cascade",
  slug: "02-db-saturation-cascade",
  title: "02 — DB Saturation & Thread-Pool Cascade",
  difficulty: "Failure Analysis",
  summary:
    "Burst workload paired with a DB link latency spike saturates the database connection pool, exhausting upstream App Server concurrency slots and triggering 503 rejections.",
  learningObjectives: [
    "Observe how slow downstream database operations hold App Server concurrency slots.",
    "Trace cascading backpressure from DB connection saturation to App Server queue overflow.",
    "Differentiate DB_SATURATED_503, QUEUE_FULL_503, and FAILED_TIMEOUT failure reasons."
  ],
  expectedObservations: [
    "Prior to the 2000ms link latency spike, requests complete reliably.",
    "During the spike (2000ms–6000ms), App Server active slots and queue saturate rapidly.",
    "High utilization (~1.0), elevated p95 latency, and 503/timeout failures during saturation."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    engineCompatibility: SUPPORTED_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-02-db-saturation-cascade",
      name: "02 — DB Saturation & Thread-Pool Cascade",
      description: "Downstream DB latency spike triggers worker-pool exhaustion and cascading 503s.",
      tags: ["saturation", "cascade", "backpressure"]
    },
    seed: "paradox-lab-02",
    termination: {
      maxVirtualTimeMs: 9_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Burst Client",
        position: { x: 40, y: 180 },
        config: {
          targetId: "lb-1",
          arrivalPattern: "burst",
          rateRps: 60,
          burstConfig: {
            burstRateRps: 140,
            burstDurationMs: 2500,
            quietDurationMs: 1500
          },
          requestTimeoutMs: 350,
          readRatio: 0.6
        }
      },
      {
        id: "lb-1",
        kind: "load_balancer",
        label: "Load Balancer",
        position: { x: 280, y: 180 },
        config: {
          targets: ["app-1"],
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
        label: "App Server (4 Slots)",
        position: { x: 540, y: 180 },
        config: {
          serviceTimeMs: 6,
          serviceJitterMs: 2,
          maxConcurrency: 4,
          maxQueueDepth: 4,
          downstreamTargetId: "db-1",
          downstreamTimeoutMs: 320
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Constrained DB (2 Conns)",
        position: { x: 800, y: 180 },
        config: {
          readLatencyMs: 18,
          writeLatencyMs: 45,
          latencyJitterMs: 5,
          maxConnections: 2,
          maxQueueDepth: 2
        }
      }
    ],
    links: [
      {
        id: "link-client-lb",
        sourceId: "client-1",
        targetId: "lb-1",
        forward: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "link-lb-app1",
        sourceId: "lb-1",
        targetId: "app-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "link-app1-db",
        sourceId: "app-1",
        targetId: "db-1",
        forward: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [
      {
        id: "fault-db-latency-spike",
        atTimeMs: 2000,
        type: "LINK_LATENCY_SPIKE",
        targetId: "link-app1-db",
        direction: "BOTH",
        addedLatencyMs: 110,
        durationMs: 4000
      }
    ],
    recordedCommands: []
  }
};
