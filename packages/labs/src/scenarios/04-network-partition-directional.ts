import { EXPERIMENT_SCHEMA_VERSION, SUPPORTED_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";

export const LAB_DIRECTIONAL_PARTITION: ReferenceLab = {
  id: "lab-04-network-partition-directional",
  slug: "04-network-partition-directional",
  title: "04 — Directional Link Partition & Silent Drops",
  difficulty: "Failure Analysis",
  summary:
    "Demonstrates an asymmetric REVERSE-channel disconnection between App Server and Database: requests still reach and execute on the DB, while responses silently drop until client timeouts expire.",
  learningObjectives: [
    "Understand asymmetric channel failure where FORWARD traffic arrives but REVERSE responses drop.",
    "Inspect MESSAGE_DROPPED_LINK_DOWN trace events alongside authentic client FAILED_TIMEOUT delays.",
    "Verify clean restoration after LINK_RECONNECT on the REVERSE direction."
  ],
  expectedObservations: [
    "Between 2000ms and 5000ms, DB_OP_STARTED continues executing incoming requests.",
    "DB_RESPONSE packets drop silently on the REVERSE path of link-app-db.",
    "Clients observe FAILED_TIMEOUT until 5000ms reconnection restores full round-trip completions."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    engineCompatibility: SUPPORTED_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-04-network-partition-directional",
      name: "04 — Directional Link Partition & Silent Drops",
      description: "Asymmetric REVERSE link disconnect between App Server and Database.",
      tags: ["partition", "asymmetric", "packet-drop", "timeout"]
    },
    seed: "paradox-lab-04",
    termination: {
      maxVirtualTimeMs: 8_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Client (20 RPS)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "app-1",
          arrivalPattern: "constant",
          rateRps: 20,
          requestTimeoutMs: 250,
          readRatio: 0.5
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server",
        position: { x: 340, y: 180 },
        config: {
          serviceTimeMs: 8,
          serviceJitterMs: 0,
          maxConcurrency: 16,
          maxQueueDepth: 16,
          downstreamTargetId: "db-1",
          downstreamTimeoutMs: 280
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Database",
        position: { x: 640, y: 180 },
        config: {
          readLatencyMs: 8,
          writeLatencyMs: 14,
          latencyJitterMs: 0,
          maxConnections: 16,
          maxQueueDepth: 16
        }
      }
    ],
    links: [
      {
        id: "link-client-app",
        sourceId: "client-1",
        targetId: "app-1",
        forward: { baseLatencyMs: 4, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 4, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "link-app-db",
        sourceId: "app-1",
        targetId: "db-1",
        forward: { baseLatencyMs: 4, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 4, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [
      {
        id: "fault-rev-cut",
        atTimeMs: 2000,
        type: "LINK_DISCONNECT",
        targetId: "link-app-db",
        direction: "REVERSE"
      },
      {
        id: "fault-rev-heal",
        atTimeMs: 5000,
        type: "LINK_RECONNECT",
        targetId: "link-app-db",
        direction: "REVERSE"
      }
    ],
    recordedCommands: []
  }
};
