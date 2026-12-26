import { describe, expect, it } from "vitest";
import {
  EventPriority,
  PARADOX_CORE_VERSION,
  SimulationEngine,
  asSimTimeUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import { FaultSchedulerComponent, type ScheduledFault } from "@paradox/faults";
import { ResilienceMonitor } from "@paradox/resilience";
import { TraceStore } from "@paradox/trace";
import {
  BidirectionalNetworkLinkComponent,
  LinkDirectory,
  MessageQueueComponent,
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink,
  type NetworkEnvelope
} from "../src/index.js";

function runScenario(faults: readonly ScheduledFault[]) {
  const trace = new TraceStore({ maxTraceEvents: 500 });
  const links = new LinkDirectory();
  const monitor = new ResilienceMonitor();
  const engine = new SimulationEngine({
    engineVersion: PARADOX_CORE_VERSION,
    experimentSchemaVersion: "1.2.0",
    masterSeed: "d12e-mq-slow-disk",
    traceRecorder: trace,
    termination: { maxVirtualTimeUs: asSimTimeUs(2_000_000), stopWhenIdle: true }
  });

  const mq = new MessageQueueComponent({
    id: "mq-1",
    consumerIds: ["consumer-1"],
    deliveryGuarantee: "AT_LEAST_ONCE",
    producerAckMode: "ON_CONSUMER_ACK",
    maxQueueDepth: 10,
    maxInFlightDeliveries: 4,
    maxDeliveries: 2,
    ackTimeoutMs: 500,
    redeliveryDelayMs: 5,
    maxDlqDepth: 10,
    overflowPolicy: "REJECT_NEW",
    durabilityMode: "DURABLE_LOG",
    links,
    resilienceMonitor: monitor
  });

  const producerReplies: Array<{ readonly atUs: number; readonly ok: boolean | undefined; readonly reason: string | undefined }> = [];
  const producer: SimulationComponent = {
    id: "prod-1",
    kind: "test_producer",
    init(ctx: SimulationContext) {
      ctx.schedule({
        timestampUs: asSimTimeUs(10_000),
        priority: EventPriority.WORKLOAD_ARRIVAL,
        kind: "test.send",
        targetComponentId: "prod-1",
        causalParentEventId: null
      });
    },
    onEvent(ev: SimulationEvent, ctx: SimulationContext) {
      if (ev.kind === "test.send") {
        sendOverLink(ctx, links, {
          messageId: "m-enq-1",
          kind: "MQ_ENQUEUE",
          requestId: "req-1",
          operation: "WRITE",
          sourceNodeId: "prod-1",
          targetNodeId: "mq-1",
          replyToNodeId: "prod-1",
          correlationTag: "req-1",
          causalParentEventId: ev.eventId
        });
      } else if (ev.kind === NODE_DELIVERY_EVENT_KIND) {
        const env = ev.payload as NetworkEnvelope;
        producerReplies.push({ atUs: ctx.virtualTimeUs, ok: env.ok, reason: env.failureReason });
      }
    },
    snapshot: () => ({}),
    restore: () => {}
  };

  let deliveriesReceived = 0;
  const consumer: SimulationComponent = {
    id: "consumer-1",
    kind: "test_consumer",
    init() {},
    onEvent(ev: SimulationEvent, ctx: SimulationContext) {
      if (ev.kind !== NODE_DELIVERY_EVENT_KIND) return;
      const env = ev.payload as NetworkEnvelope;
      if (env.kind !== "MQ_DELIVER") return;
      deliveriesReceived += 1;
      sendOverLink(ctx, links, {
        messageId: `m-ack-${String(deliveriesReceived)}`,
        kind: "MQ_ACK",
        requestId: env.requestId,
        operation: env.operation,
        sourceNodeId: "consumer-1",
        targetNodeId: "mq-1",
        replyToNodeId: "consumer-1",
        correlationTag: env.correlationTag,
        ok: true,
        meta: {
          queueItemId: env.meta?.queueItemId,
          deliveryAttemptId: env.meta?.deliveryAttemptId
        },
        causalParentEventId: ev.eventId
      });
    },
    snapshot: () => ({}),
    restore: () => {}
  };

  links.register("l-prod-mq", "prod-1", "mq-1");
  links.register("l-mq-con", "mq-1", "consumer-1");
  const zeroDir = { baseLatencyMs: 0, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED" as const, preserveFifoOrder: true };
  engine.registerComponent(producer);
  engine.registerComponent(consumer);
  engine.registerComponent(mq);
  engine.registerComponent(new BidirectionalNetworkLinkComponent({ id: "l-prod-mq", sourceId: "prod-1", targetId: "mq-1", forward: zeroDir, reverse: zeroDir }));
  engine.registerComponent(new BidirectionalNetworkLinkComponent({ id: "l-mq-con", sourceId: "mq-1", targetId: "consumer-1", forward: zeroDir, reverse: zeroDir }));
  engine.registerSystemComponent(new FaultSchedulerComponent(faults));

  engine.runToCompletion();
  return { trace: trace.getAll(), producerReplies, deliveriesReceived: () => deliveriesReceived };
}

describe("v0.7.0 P7.2 DURABLE_LOG MessageQueue ACK slow disk I/O (D-12e)", () => {
  it("delays durable ACK retirement and ON_CONSUMER_ACK reply by DISK_SLOW_IO addedLatencyMs", () => {
    const res = runScenario([
      { id: "slow-1", atTimeMs: 10, type: "DISK_SLOW_IO", targetId: "mq-1", addedLatencyMs: 80, ioScope: "WRITES_ONLY" }
    ]);
    // Enqueue at 10ms + 80ms slow enqueue = 90ms; ACK arrives at 90ms + 80ms slow ACK = 170ms!
    const acked = res.trace.find((e) => e.type === "MQ_MESSAGE_ACKED");
    expect(acked).toBeDefined();
    expect(acked?.virtualTimeUs).toBe(170_000);
    expect(res.producerReplies).toEqual([{ atUs: 170_000, ok: true, reason: undefined }]);
  });

  it("aborts slow durable ACK if DISK_FAILURE occurs mid-flush and redelivers after recovery", () => {
    const res = runScenario([
      { id: "slow-1", atTimeMs: 10, type: "DISK_SLOW_IO", targetId: "mq-1", addedLatencyMs: 80, ioScope: "WRITES_ONLY" },
      { id: "fail-1", atTimeMs: 120, type: "DISK_FAILURE", targetId: "mq-1", mode: "FAIL_WRITES" },
      { id: "rec-1", atTimeMs: 172, type: "DISK_RECOVER", targetId: "mq-1" }
    ]);
    expect(res.trace.some((e) => e.type === "MQ_SETTLEMENT_DISK_ERROR" && e.virtualTimeUs === 170_000)).toBe(true);
    // Delivery 1 failed mid-flush at 170ms -> redelivery 2 arrives after recovery at 180ms
    expect(res.deliveriesReceived()).toBe(2);
    expect(res.producerReplies.length).toBe(1);
    expect(res.producerReplies[0]?.ok).toBe(true);
    expect(res.producerReplies[0]?.atUs).toBe(255_000); // 170ms + 5ms redeliveryDelay + 80ms slow ACK
  });

  it("recovers un-retired DURABLE_LOG item back to readyQueue when NODE_CRASH occurs mid-ACK flush", () => {
    const res = runScenario([
      { id: "slow-1", atTimeMs: 10, type: "DISK_SLOW_IO", targetId: "mq-1", addedLatencyMs: 80, ioScope: "WRITES_ONLY" },
      { id: "crash-1", atTimeMs: 120, type: "NODE_CRASH", targetId: "mq-1" },
      { id: "rec-1", atTimeMs: 200, type: "NODE_RECOVER", targetId: "mq-1" }
    ]);
    expect(res.deliveriesReceived()).toBe(2);
    expect(res.trace.some((e) => e.type === "MQ_MESSAGE_ACKED" && e.virtualTimeUs === 280_000)).toBe(true);
    expect(res.producerReplies).toEqual([{ atUs: 280_000, ok: true, reason: undefined }]);
  });
});
