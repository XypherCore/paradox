import {
  EventPriority,
  PARADOX_CORE_VERSION,
  SimulationEngine,
  msToUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import { FaultSchedulerComponent } from "@paradox/faults";
import { describe, expect, it } from "vitest";
import {
  ApplicationServerComponent,
  BidirectionalNetworkLinkComponent,
  DatabaseComponent,
  LinkDirectory,
  MessageQueueComponent,
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink,
  type NetworkEnvelope
} from "../src/index.js";

class ScriptedSender implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "test_sender";
  public readonly replies: NetworkEnvelope[] = [];
  private readonly links: LinkDirectory;
  private readonly sendAtMs: number;
  private readonly targetId: string;
  private readonly op: "READ" | "WRITE";

  public constructor(id: string, links: LinkDirectory, targetId: string, sendAtMs = 5, op: "READ" | "WRITE" = "WRITE") {
    this.id = id;
    this.links = links;
    this.targetId = targetId;
    this.sendAtMs = sendAtMs;
    this.op = op;
  }

  public init(ctx: SimulationContext): void {
    this.replies.length = 0;
    ctx.schedule({
      timestampUs: msToUs(this.sendAtMs),
      priority: EventPriority.WORKLOAD_ARRIVAL,
      kind: "test.send",
      targetComponentId: this.id,
      causalParentEventId: null
    });
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      const env = event.payload as NetworkEnvelope;
      if (env.kind === "MQ_DELIVER") {
        // Consumer never ACKs (simulates crash before ack)
        return;
      }
      this.replies.push(env);
      return;
    }
    if (event.kind === "test.send") {
      sendOverLink(ctx, this.links, {
        messageId: "m-1",
        kind: this.targetId.startsWith("mq") ? "MQ_ENQUEUE" : "CLIENT_REQUEST",
        requestId: "r-1",
        operation: this.op,
        sourceNodeId: this.id,
        targetNodeId: this.targetId,
        replyToNodeId: this.id,
        correlationTag: "r-1",
        meta: { key: "k1", value: "v1" },
        causalParentEventId: event.eventId
      });
    }
  }

  public snapshot(): unknown {
    return { replies: this.replies.length };
  }

  public restore(): void {}
}

class AckingConsumer implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "test_consumer";
  public deliveredCount = 0;
  private readonly links: LinkDirectory;
  private readonly mqId: string;
  private readonly ack: boolean;

  public constructor(id: string, links: LinkDirectory, mqId: string, ack: boolean) {
    this.id = id;
    this.links = links;
    this.mqId = mqId;
    this.ack = ack;
  }

  public init(): void {
    this.deliveredCount = 0;
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind !== NODE_DELIVERY_EVENT_KIND) return;
    const env = event.payload as NetworkEnvelope;
    if (env.kind !== "MQ_DELIVER") return;
    this.deliveredCount += 1;
    if (!this.ack) return;
    sendOverLink(ctx, this.links, {
      messageId: `ack-${String(this.deliveredCount)}`,
      kind: "MQ_ACK",
      requestId: env.requestId,
      operation: env.operation,
      sourceNodeId: this.id,
      targetNodeId: this.mqId,
      replyToNodeId: this.id,
      correlationTag: env.correlationTag,
      meta: env.meta,
      causalParentEventId: event.eventId
    });
  }

  public snapshot(): unknown {
    return { deliveredCount: this.deliveredCount };
  }

  public restore(): void {}
}

describe("v0.6.1 component integrity regressions (D-12a, D-12b)", () => {
  it("D-12b: DURABLE_LOG MessageQueue crash recovery does not bypass maxDeliveries=1", () => {
    const links = new LinkDirectory();
    const l1 = new BidirectionalNetworkLinkComponent({
      id: "l-p-mq",
      sourceId: "prod",
      targetId: "mq-1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    });
    const l2 = new BidirectionalNetworkLinkComponent({
      id: "l-mq-c",
      sourceId: "mq-1",
      targetId: "c-1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    });
    links.register("l-p-mq", "prod", "mq-1");
    links.register("l-mq-c", "mq-1", "c-1");

    const prod = new ScriptedSender("prod", links, "mq-1", 5);
    const consumer = new AckingConsumer("c-1", links, "mq-1", false);
    const mq = new MessageQueueComponent({
      id: "mq-1",
      links,
      consumerIds: ["c-1"],
      deliveryGuarantee: "AT_LEAST_ONCE",
      durabilityMode: "DURABLE_LOG",
      producerAckMode: "ON_ENQUEUE",
      maxQueueDepth: 10,
      maxInFlightDeliveries: 4,
      ackTimeoutMs: 500,
      maxDeliveries: 1,
      redeliveryDelayMs: 5,
      overflowPolicy: "REJECT_NEW",
      maxDlqDepth: 10,
      dlqRetentionPolicy: "DROP_OLDEST_DLQ"
    });

    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.2.0",
      masterSeed: "d12b-max-del",
      termination: { maxVirtualTimeUs: msToUs(100) }
    });
    engine.registerComponent(prod);
    engine.registerComponent(consumer);
    engine.registerComponent(mq);
    engine.registerComponent(l1);
    engine.registerComponent(l2);
    engine.registerSystemComponent(
      new FaultSchedulerComponent([
        { id: "c1", atTimeMs: 20, type: "NODE_CRASH", targetId: "mq-1" },
        { id: "r1", atTimeMs: 30, type: "NODE_RECOVER", targetId: "mq-1" }
      ])
    );
    engine.initialize();
    engine.runToCompletion();

    expect(consumer.deliveredCount).toBe(1);
  });

  it("D-12b: MQ_SETTLEMENT_DISK_ERROR preserves DISK_IO_ERROR DLQ reason instead of masking as MAX_DELIVERIES_EXCEEDED", () => {
    const links = new LinkDirectory();
    const l1 = new BidirectionalNetworkLinkComponent({
      id: "l-p-mq",
      sourceId: "prod",
      targetId: "mq-1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    });
    const l2 = new BidirectionalNetworkLinkComponent({
      id: "l-mq-c",
      sourceId: "mq-1",
      targetId: "c-1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    });
    links.register("l-p-mq", "prod", "mq-1");
    links.register("l-mq-c", "mq-1", "c-1");

    const prod = new ScriptedSender("prod", links, "mq-1", 5);
    const consumer = new AckingConsumer("c-1", links, "mq-1", true);
    const mq = new MessageQueueComponent({
      id: "mq-1",
      links,
      consumerIds: ["c-1"],
      deliveryGuarantee: "AT_LEAST_ONCE",
      durabilityMode: "DURABLE_LOG",
      producerAckMode: "ON_CONSUMER_ACK",
      maxQueueDepth: 10,
      maxInFlightDeliveries: 4,
      ackTimeoutMs: 500,
      maxDeliveries: 1,
      redeliveryDelayMs: 5,
      overflowPolicy: "REJECT_NEW",
      maxDlqDepth: 10,
      dlqRetentionPolicy: "DROP_OLDEST_DLQ"
    });

    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.2.0",
      masterSeed: "d12b-disk-err",
      termination: { maxVirtualTimeUs: msToUs(100) }
    });
    engine.registerComponent(prod);
    engine.registerComponent(consumer);
    engine.registerComponent(mq);
    engine.registerComponent(l1);
    engine.registerComponent(l2);
    engine.registerSystemComponent(
      new FaultSchedulerComponent([
        { id: "df1", atTimeMs: 8, type: "DISK_FAILURE", targetId: "mq-1", mode: "FAIL_WRITES", durationMs: 30 }
      ])
    );
    engine.initialize();
    engine.runToCompletion();

    expect(prod.replies[0]?.failureReason).toBe("DISK_IO_ERROR");
  });

  it("D-12a: AppServer downstream retry clamps attempt timeout to downstreamDeadlineUs", () => {
    const links = new LinkDirectory();
    const l1 = new BidirectionalNetworkLinkComponent({
      id: "l-s-app",
      sourceId: "s-1",
      targetId: "app-1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    });
    const l2 = new BidirectionalNetworkLinkComponent({
      id: "l-app-db",
      sourceId: "app-1",
      targetId: "db-1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    });
    links.register("l-s-app", "s-1", "app-1");
    links.register("l-app-db", "app-1", "db-1");

    const sender = new ScriptedSender("s-1", links, "app-1", 5, "READ");
    const db = new DatabaseComponent({
      id: "db-1",
      links,
      maxConnections: 4,
      maxQueueDepth: 10,
      readLatencyMs: 120,
      writeLatencyMs: 120,
      latencyJitterMs: 0
    });
    const app = new ApplicationServerComponent({
      id: "app-1",
      links,
      maxConcurrency: 4,
      maxQueueDepth: 10,
      serviceTimeMs: 1,
      serviceJitterMs: 0,
      downstreamTargetId: "db-1",
      downstreamTimeoutMs: 50,
      downstreamRetryPolicy: {
        maxAttempts: 3,
        perAttemptTimeoutMs: 35,
        backoffStrategy: "FIXED",
        baseBackoffMs: 5,
        maxBackoffMs: 5,
        jitterMode: "NONE"
      }
    });

    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.2.0",
      masterSeed: "d12a-deadline",
      termination: { maxVirtualTimeUs: msToUs(250) }
    });
    let replyAtUs = 0;
    const obsEngine = engine;
    obsEngine.registerComponent(sender);
    obsEngine.registerComponent(app);
    obsEngine.registerComponent(db);
    obsEngine.registerComponent(l1);
    obsEngine.registerComponent(l2);
    obsEngine.initialize();
    while (sender.replies.length === 0 && obsEngine.step().executed) {
      replyAtUs = obsEngine.getVirtualTimeUs();
    }
    expect(sender.replies[0]?.ok).toBe(false);
    // Request arrived at app at t=6ms, local work=1ms -> deadline=57ms; reply should arrive ~58ms (not ~82ms!)
    expect(replyAtUs).toBeLessThanOrEqual(msToUs(65));
  });
});
