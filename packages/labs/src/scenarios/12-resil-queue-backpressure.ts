import { EXPERIMENT_SCHEMA_VERSION_1_2, RESILIENCE_ENGINE_COMPATIBILITY } from "@paradox/schema";
import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";

export const LAB_RESIL_QUEUE_BACKPRESSURE: ReferenceLab = {
  id: "lab-12-resil-queue-backpressure",
  slug: "12-resil-queue-backpressure",
  title: "12 — Bounded Queue Saturation & Backpressure",
  difficulty: "Baseline",
  summary:
    "Demonstrates bounded FIFO MessageQueue behavior under consumer saturation: ingress producer bursts trigger high-watermark backpressure and REJECT_NEW overflow rejections before draining queued/in-flight deliveries to zero at idle.",
  learningObjectives: [
    "Separate broker enqueue acceptance (ON_ENQUEUE) from consumer capacity (maxInFlightDeliveries) and ACK retirement.",
    "Observe deterministic highWatermarkRatio backpressure activation and REJECT_NEW overflow shedding.",
    "Verify AT_LEAST_ONCE drain completion with zero stranded queue items once arrivals stop."
  ],
  expectedObservations: [
    "Fast 90 RPS enqueue burst overtakes 2-slot consumer throughput and crosses highWatermarkRatio (0.5).",
    "brokerRejectedFull rises strictly when queueDepth hits maxQueueDepth (6), returning QUEUE_FULL_503 upstream.",
    "After all 48 batch arrivals finish, queued and in-flight counts drain cleanly to 0 with strict request conservation."
  ],
  definition: {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
    engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
    metadata: {
      id: "lab-12-resil-queue-backpressure",
      name: "12 — Bounded Queue Saturation & Backpressure",
      description: "Bounded FIFO MessageQueue saturation, backpressure watermark, and finite-burst drain.",
      tags: ["resilience", "message-queue", "backpressure", "bounded-queue"]
    },
    seed: "paradox-lab-12",
    termination: {
      maxVirtualTimeMs: 5_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Burst Producer (48 writes)",
        position: { x: 40, y: 180 },
        config: {
          targetId: "app-1",
          arrivalPattern: "finite_batch",
          rateRps: 90,
          maxRequests: 48,
          requestTimeoutMs: 400,
          readRatio: 0
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "Ingestion API",
        position: { x: 280, y: 180 },
        config: {
          serviceTimeMs: 3,
          maxConcurrency: 16,
          maxQueueDepth: 32,
          downstreamTargetId: "mq-1",
          downstreamTimeoutMs: 350,
          downstreamQueueTarget: true
        }
      },
      {
        id: "mq-1",
        kind: "message_queue",
        label: "Order Queue (Cap 6)",
        position: { x: 520, y: 180 },
        config: {
          consumerIds: ["db-1"],
          deliveryGuarantee: "AT_LEAST_ONCE",
          producerAckMode: "ON_ENQUEUE",
          maxQueueDepth: 6,
          maxInFlightDeliveries: 2,
          maxDeliveries: 2,
          ackTimeoutMs: 250,
          redeliveryDelayMs: 10,
          highWatermarkRatio: 0.5,
          maxDlqDepth: 16,
          dlqRetentionPolicy: "DROP_OLDEST_DLQ",
          overflowPolicy: "REJECT_NEW",
          durabilityMode: "DURABLE_LOG"
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Slow Consumer DB",
        position: { x: 760, y: 180 },
        config: {
          readLatencyMs: 6,
          writeLatencyMs: 35,
          maxConnections: 2,
          maxQueueDepth: 8
        }
      }
    ],
    links: [
      createBidirectionalLink("link-client-app", "client-1", "app-1", 2),
      createBidirectionalLink("link-app-mq", "app-1", "mq-1", 2),
      createBidirectionalLink("link-mq-db", "mq-1", "db-1", 3)
    ],
    faults: [],
    recordedCommands: []
  }
};
