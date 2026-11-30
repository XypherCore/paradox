import { EXPERIMENT_SCHEMA_VERSION, SUPPORTED_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";

export const LAB_NODE_CRASH_FAILOVER: ReferenceLab = {
  id: "lab-03-node-crash-failover",
  slug: "03-node-crash-failover",
  title: "03 — Single Node Crash & Health-Check Failover",
  difficulty: "Intermediate",
  summary:
    "Simulates a sudden Application Server crash, active Load Balancer health-check detection, traffic drain to the surviving node, and automated re-inclusion after recovery.",
  learningObjectives: [
    "Observe the finite failure window between node crash and health-check threshold tripping.",
    "Verify clean failover routing exclusively to healthy backend app-2.",
    "Verify generation-guarded recovery and healthyThreshold probe restoration."
  ],
  expectedObservations: [
    "app-1 crashes at 2500ms; requests in flight or routed before probe detection fail.",
    "After two missed probes, LB logs BACKEND_MARKED_UNHEALTHY and routes 100% to app-2.",
    "After app-1 recovers at 6500ms and passes two probes, round-robin routing resumes."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    engineCompatibility: SUPPORTED_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-03-node-crash-failover",
      name: "03 — Single Node Crash & Health-Check Failover",
      description: "Active health probes isolate crashed backend app-1 and restore upon recovery.",
      tags: ["failover", "crash", "health-check"]
    },
    seed: "paradox-lab-03",
    termination: {
      maxVirtualTimeMs: 10_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "API Workload (30 RPS)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "lb-1",
          arrivalPattern: "constant",
          rateRps: 30,
          requestTimeoutMs: 250,
          readRatio: 0.75
        }
      },
      {
        id: "lb-1",
        kind: "load_balancer",
        label: "Active Health LB",
        position: { x: 280, y: 180 },
        config: {
          targets: ["app-1", "app-2"],
          routingPolicy: "round_robin",
          healthCheck: {
            enabled: true,
            intervalMs: 250,
            timeoutMs: 80,
            unhealthyThreshold: 2,
            healthyThreshold: 2
          },
          noHealthyBackendPolicy: "FAIL_FAST_503"
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server 1 (Target)",
        position: { x: 540, y: 80 },
        config: {
          serviceTimeMs: 10,
          serviceJitterMs: 2,
          maxConcurrency: 6,
          maxQueueDepth: 16,
          downstreamTargetId: "db-1"
        }
      },
      {
        id: "app-2",
        kind: "app_server",
        label: "App Server 2 (Standby)",
        position: { x: 540, y: 280 },
        config: {
          serviceTimeMs: 10,
          serviceJitterMs: 2,
          maxConcurrency: 6,
          maxQueueDepth: 16,
          downstreamTargetId: "db-1"
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Database",
        position: { x: 820, y: 180 },
        config: {
          readLatencyMs: 6,
          writeLatencyMs: 12,
          latencyJitterMs: 1,
          maxConnections: 12,
          maxQueueDepth: 16
        }
      }
    ],
    links: [
      {
        id: "link-client-lb",
        sourceId: "client-1",
        targetId: "lb-1",
        forward: { baseLatencyMs: 4, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 4, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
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
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "link-app2-db",
        sourceId: "app-2",
        targetId: "db-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [
      {
        id: "fault-crash-app1",
        atTimeMs: 2500,
        type: "NODE_CRASH",
        targetId: "app-1"
      },
      {
        id: "fault-recover-app1",
        atTimeMs: 6500,
        type: "NODE_RECOVER",
        targetId: "app-1"
      }
    ],
    recordedCommands: []
  }
};
