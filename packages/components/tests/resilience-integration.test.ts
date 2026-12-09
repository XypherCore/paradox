import { describe, expect, it } from "vitest";
import {
  EventPriority,
  MAX_VIRTUAL_TIME_US,
  ParadoxError,
  SimulationEngine,
  asSimTimeUs,
  computeCanonicalStateHashFromSnapshot,
  msToUs,
  type SimTimeUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import { FaultSchedulerComponent, type ScheduledFault } from "@paradox/faults";
import { ResilienceMonitor } from "@paradox/resilience";
import { TraceStore } from "@paradox/trace";
import {
  ApplicationServerComponent,
  BidirectionalNetworkLinkComponent,
  ClientWorkloadComponent,
  DatabaseComponent,
  LinkDirectory,
  LoadBalancerComponent,
  MessageQueueComponent,
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink,
  type NetworkEnvelope,
  type SimulationMetricsSink
} from "../src/index.js";

type TestEnvelopeInput = Omit<NetworkEnvelope, "causalParentEventId">;

class ConservationMetricsSink implements SimulationMetricsSink {
  public generated = 0;
  public completed = 0;
  public failed = 0;
  private readonly pending = new Set<string>();

  public recordRequestGenerated(requestId: string, _atUs: SimTimeUs): void {
    this.pending.add(requestId);
    this.generated += 1;
  }

  public recordRequestCompleted(requestId: string): boolean {
    if (!this.pending.delete(requestId)) return false;
    this.completed += 1;
    return true;
  }

  public recordRequestFailed(requestId: string): boolean {
    if (!this.pending.delete(requestId)) return false;
    this.failed += 1;
    return true;
  }

  public recordComponentState(): void {}

  public getPendingCount(): number {
    return this.pending.size;
  }
}

function createLink(
  id: string,
  sourceId: string,
  targetId: string,
  latencyMs = 5
): BidirectionalNetworkLinkComponent {
  return new BidirectionalNetworkLinkComponent({
    id,
    sourceId,
    targetId,
    forward: {
      baseLatencyMs: latencyMs,
      jitterMs: 0,
      packetLossRate: 0,
      connectivity: "CONNECTED",
      preserveFifoOrder: true
    },
    reverse: {
      baseLatencyMs: latencyMs,
      jitterMs: 0,
      packetLossRate: 0,
      connectivity: "CONNECTED",
      preserveFifoOrder: true
    }
  });
}

class CustomEnvelopeSender implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "test_sender";
  public readonly replies: NetworkEnvelope[] = [];
  private readonly links: LinkDirectory;
  private readonly scheduleItems: Array<{ readonly atMs: number; readonly envelope: TestEnvelopeInput }>;

  public constructor(
    id: string,
    links: LinkDirectory,
    scheduleItems: Array<{ readonly atMs: number; readonly envelope: TestEnvelopeInput }>
  ) {
    this.id = id;
    this.links = links;
    this.scheduleItems = scheduleItems;
  }

  public init(ctx: SimulationContext): void {
    for (let i = 0; i < this.scheduleItems.length; i += 1) {
      ctx.schedule({
        timestampUs: msToUs(this.scheduleItems[i]!.atMs),
        priority: EventPriority.WORKLOAD_ARRIVAL,
        kind: "TEST_SEND",
        targetComponentId: this.id,
        payload: i
      });
    }
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === "TEST_SEND") {
      const idx = event.payload as number;
      const item = this.scheduleItems[idx]!;
      sendOverLink(ctx, this.links, {
        ...item.envelope,
        causalParentEventId: event.eventId
      });
    } else if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.replies.push(event.payload as NetworkEnvelope);
    }
  }

  public snapshot(): unknown {
    return { replies: this.replies };
  }

  public restore(state: unknown): void {
    const s = state as { replies: NetworkEnvelope[] };
    this.replies.length = 0;
    this.replies.push(...s.replies);
  }
}

/**
 * Configurable mock MQ consumer to deterministically simulate normal ACKs, NACKs, slow processing
 * causing queue lease expiry, and late duplicate ACKs carrying obsolete deliveryAttemptIds.
 */
class ScriptedQueueConsumer implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "mock_consumer";
  public readonly deliveries: NetworkEnvelope[] = [];
  private readonly links: LinkDirectory;
  private readonly handler: (env: NetworkEnvelope, attemptIndex: number, ctx: SimulationContext) => Array<{
    readonly delayMs: number;
    readonly ok: boolean;
    readonly overrideDeliveryAttemptId?: string | undefined;
    readonly suppressReply?: boolean | undefined;
  }>;

  public constructor(
    id: string,
    links: LinkDirectory,
    handler: ScriptedQueueConsumer["handler"]
  ) {
    this.id = id;
    this.links = links;
    this.handler = handler;
  }

  public init(): void {}

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      const env = event.payload as NetworkEnvelope;
      if (env.kind !== "MQ_DELIVER") return;
      this.deliveries.push(env);
      const attemptIdx = this.deliveries.length;
      const actions = this.handler(env, attemptIdx, ctx);
      for (const act of actions) {
        if (act.suppressReply) continue;
        ctx.schedule({
          timestampUs: asSimTimeUs(ctx.virtualTimeUs + msToUs(act.delayMs)),
          priority: EventPriority.COMPONENT_WORK,
          kind: "TEST_CONSUME_DONE",
          targetComponentId: this.id,
          causalParentEventId: event.eventId,
          payload: {
            req: env,
            ok: act.ok,
            attemptId: act.overrideDeliveryAttemptId ?? env.meta?.deliveryAttemptId
          }
        });
      }
      return;
    }

    if (event.kind === "TEST_CONSUME_DONE") {
      const p = event.payload as { req: NetworkEnvelope; ok: boolean; attemptId?: string };
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: p.ok ? "MQ_ACK" : "MQ_NACK",
        requestId: p.req.requestId,
        operation: p.req.operation,
        sourceNodeId: this.id,
        targetNodeId: p.req.replyToNodeId,
        replyToNodeId: this.id,
        correlationTag: p.req.correlationTag,
        ok: p.ok,
        failureReason: p.ok ? undefined : "CONSUMER_FAILED",
        meta: {
          queueItemId: p.req.meta?.queueItemId,
          deliveryAttemptId: p.attemptId
        },
        causalParentEventId: event.eventId
      });
    }
  }

  public snapshot(): unknown {
    return { deliveries: this.deliveries };
  }

  public restore(state: unknown): void {
    const s = state as { deliveries: NetworkEnvelope[] };
    this.deliveries.length = 0;
    this.deliveries.push(...s.deliveries);
  }
}

describe("v0.4.0 @paradox/components resilience integration", () => {
  it("enforces MessageQueue EXACTLY_ONCE rejection, ON_ENQUEUE vs ON_CONSUMER_ACK, bounded overflow, and DLQ caps", () => {
    const links = new LinkDirectory();
    expect(
      () =>
        new MessageQueueComponent({
          id: "mq-bad",
          consumerIds: ["c-1"],
          deliveryGuarantee: "EXACTLY_ONCE",
          maxQueueDepth: 4,
          maxInFlightDeliveries: 2,
          maxDeliveries: 3,
          ackTimeoutMs: 100,
          maxDlqDepth: 2,
          overflowPolicy: "REJECT_NEW",
          durabilityMode: "IN_MEMORY",
          links
        })
    ).toThrowError(ParadoxError);

    links.register("l-p-mq", "prod-1", "mq-1");
    links.register("l-mq-c1", "mq-1", "cons-1");
    const monitor = new ResilienceMonitor();
    const trace = new TraceStore();
    const sender = new CustomEnvelopeSender(
      "prod-1",
      links,
      [1, 2, 3, 4, 5].map((idx) => ({
        atMs: idx * 2,
        envelope: {
          messageId: `m-${String(idx)}`,
          kind: "MQ_ENQUEUE",
          requestId: `qreq-${String(idx)}`,
          operation: "WRITE",
          sourceNodeId: "prod-1",
          targetNodeId: "mq-1",
          replyToNodeId: "prod-1",
          meta: { key: "k1", value: `v-${String(idx)}` }
        }
      }))
    );

    const mq = new MessageQueueComponent({
      id: "mq-1",
      consumerIds: ["cons-1"],
      deliveryGuarantee: "AT_LEAST_ONCE",
      producerAckMode: "ON_ENQUEUE",
      maxQueueDepth: 1,
      maxInFlightDeliveries: 1,
      maxDeliveries: 2,
      ackTimeoutMs: 200,
      maxDlqDepth: 2,
      dlqRetentionPolicy: "DROP_OLDEST_DLQ",
      overflowPolicy: "DEAD_LETTER_NEW",
      durabilityMode: "IN_MEMORY",
      links,
      resilienceMonitor: monitor
    });
    const consumer = new ScriptedQueueConsumer("cons-1", links, () => [{ delayMs: 40, ok: false }]);

    const engine = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.1.0",
      masterSeed: "mq-dlq",
      termination: { maxVirtualTimeUs: msToUs(2000), stopWhenIdle: true },
      traceRecorder: trace
    });
    engine.registerComponent(createLink("l-p-mq", "prod-1", "mq-1", 5));
    engine.registerComponent(createLink("l-mq-c1", "mq-1", "cons-1", 5));
    engine.registerComponent(sender);
    engine.registerComponent(mq);
    engine.registerComponent(consumer);

    const out = engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    expect(sender.replies).toHaveLength(5);
    expect(mq.getDeadLetterRecords().length).toBeLessThanOrEqual(2);
    expect(monitor.getSummary().dlqMovedTotal).toBeGreaterThanOrEqual(3);
    expect(monitor.getSummary().dlqDroppedOrEvicted).toBeGreaterThanOrEqual(1);
    expect(monitor.getSummary().consumerExecutionsNacked).toBeGreaterThan(0);

    // Verify ON_CONSUMER_ACK defers producer reply until consumer settles MQ_ACK
    const links2 = new LinkDirectory();
    links2.register("l2-p-mq", "p2", "mq2");
    links2.register("l2-mq-db", "mq2", "db2");
    const trace2 = new TraceStore();
    const sender2 = new CustomEnvelopeSender("p2", links2, [
      {
        atMs: 0,
        envelope: {
          messageId: "m-ack",
          kind: "MQ_ENQUEUE",
          requestId: "r-cons-ack",
          operation: "WRITE",
          sourceNodeId: "p2",
          targetNodeId: "mq2",
          replyToNodeId: "p2",
          meta: { key: "k1", value: "settled" }
        }
      }
    ]);
    const mq2 = new MessageQueueComponent({
      id: "mq2",
      consumerIds: ["db2"],
      deliveryGuarantee: "AT_LEAST_ONCE",
      producerAckMode: "ON_CONSUMER_ACK",
      maxQueueDepth: 8,
      maxInFlightDeliveries: 2,
      maxDeliveries: 2,
      ackTimeoutMs: 500,
      maxDlqDepth: 4,
      overflowPolicy: "REJECT_NEW",
      durabilityMode: "DURABLE_LOG",
      links: links2
    });
    const db2 = new DatabaseComponent({
      id: "db2",
      readLatencyMs: 5,
      writeLatencyMs: 30,
      maxConnections: 2,
      maxQueueDepth: 4,
      links: links2
    });
    const eng2 = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.1.0",
      masterSeed: "mq-cons-ack",
      termination: { maxVirtualTimeUs: msToUs(1000), stopWhenIdle: true },
      traceRecorder: trace2
    });
    eng2.registerComponent(createLink("l2-p-mq", "p2", "mq2", 5));
    eng2.registerComponent(createLink("l2-mq-db", "mq2", "db2", 5));
    eng2.registerComponent(sender2);
    eng2.registerComponent(mq2);
    eng2.registerComponent(db2);
    eng2.runToCompletion();

    expect(sender2.replies).toHaveLength(1);
    expect(sender2.replies[0]!.ok).toBe(true);
    const mqAckEvents = trace2.query({ types: ["MQ_MESSAGE_ACKED"] });
    expect(mqAckEvents).toHaveLength(1);
  });

  it("correlates deliveryAttemptIds, ignores stale duplicate ACKs, and handles DISK_FAILURE and CLOCK_SKEW on leases", () => {
    const links = new LinkDirectory();
    links.register("l-p-mq", "prod", "mq");
    links.register("l-mq-c", "mq", "cons");
    const monitor = new ResilienceMonitor();
    const sender = new CustomEnvelopeSender("prod", links, [
      {
        atMs: 0,
        envelope: {
          messageId: "m1",
          kind: "MQ_ENQUEUE",
          requestId: "req-lease",
          operation: "WRITE",
          sourceNodeId: "prod",
          targetNodeId: "mq",
          replyToNodeId: "prod",
          meta: { key: "k1", value: "v1" }
        }
      }
    ]);
    const mq = new MessageQueueComponent({
      id: "mq",
      consumerIds: ["cons"],
      deliveryGuarantee: "AT_LEAST_ONCE",
      producerAckMode: "ON_CONSUMER_ACK",
      maxQueueDepth: 8,
      maxInFlightDeliveries: 2,
      maxDeliveries: 4,
      ackTimeoutMs: 30,
      redeliveryDelayMs: 5,
      maxDlqDepth: 4,
      overflowPolicy: "REJECT_NEW",
      durabilityMode: "DURABLE_LOG",
      links,
      resilienceMonitor: monitor
    });
    let attempt1Id: string | undefined;
    const consumer = new ScriptedQueueConsumer("cons", links, (env, attemptIndex) => {
      if (attemptIndex === 1) {
        attempt1Id = env.meta?.deliveryAttemptId;
        return [{ delayMs: 60, ok: true, overrideDeliveryAttemptId: attempt1Id }];
      }
      return [{ delayMs: 20, ok: true }];
    });

    const sched = new FaultSchedulerComponent([
      { id: "df-settle", atTimeMs: 62, type: "DISK_FAILURE", targetId: "mq", mode: "FAIL_WRITES", durationMs: 35 }
    ]);

    const eng = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.1.0",
      masterSeed: "mq-stale-ack-and-disk",
      termination: { maxVirtualTimeUs: msToUs(1500), stopWhenIdle: true }
    });
    eng.registerComponent(createLink("l-p-mq", "prod", "mq", 5));
    eng.registerComponent(createLink("l-mq-c", "mq", "cons", 5));
    eng.registerComponent(sender);
    eng.registerComponent(mq);
    eng.registerComponent(consumer);
    eng.registerComponent(sched);

    eng.runToCompletion();
    expect(consumer.deliveries.length).toBeGreaterThanOrEqual(2);
    expect(consumer.deliveries[0]!.meta?.deliveryAttemptId).not.toBe(
      consumer.deliveries[1]!.meta?.deliveryAttemptId
    );
    expect(monitor.getSummary().brokerStaleAcksIgnored).toBe(1);
    expect(monitor.getSummary().diskIoErrors).toBeGreaterThanOrEqual(1);
    expect(sender.replies).toHaveLength(1);
    expect(sender.replies[0]!.ok).toBe(true);
    expect(mq.isIdle()).toBe(true);

    // Verify CLOCK_SKEW reschedules in-flight lease deterministically and triggers premature expiry
    const l2 = new LinkDirectory();
    l2.register("lc-p-mq", "p", "mqc");
    l2.register("lc-mq-c", "mqc", "cc");
    const monClock = new ResilienceMonitor();
    const sClock = new CustomEnvelopeSender("p", l2, [
      {
        atMs: 0,
        envelope: {
          messageId: "mc1",
          kind: "MQ_ENQUEUE",
          requestId: "req-clk",
          operation: "WRITE",
          sourceNodeId: "p",
          targetNodeId: "mqc",
          replyToNodeId: "p"
        }
      }
    ]);
    const mqClock = new MessageQueueComponent({
      id: "mqc",
      consumerIds: ["cc"],
      deliveryGuarantee: "AT_LEAST_ONCE",
      producerAckMode: "ON_ENQUEUE",
      maxQueueDepth: 8,
      maxInFlightDeliveries: 2,
      maxDeliveries: 3,
      ackTimeoutMs: 500,
      maxDlqDepth: 4,
      overflowPolicy: "REJECT_NEW",
      durabilityMode: "IN_MEMORY",
      links: l2,
      resilienceMonitor: monClock
    });
    const slowCons = new ScriptedQueueConsumer("cc", l2, (_env, idx) =>
      idx === 1 ? [{ delayMs: 250, ok: true }] : [{ delayMs: 10, ok: true }]
    );
    const clockSched = new FaultSchedulerComponent([
      { id: "skew-1", atTimeMs: 30, type: "CLOCK_SKEW", targetId: "mqc", offsetMs: 600, durationMs: 40 }
    ]);
    const engClk = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.1.0",
      masterSeed: "mq-clock-skew",
      termination: { maxVirtualTimeUs: msToUs(1000), stopWhenIdle: true }
    });
    engClk.registerComponent(createLink("lc-p-mq", "p", "mqc", 5));
    engClk.registerComponent(createLink("lc-mq-c", "mqc", "cc", 5));
    engClk.registerComponent(sClock);
    engClk.registerComponent(mqClock);
    engClk.registerComponent(slowCons);
    engClk.registerComponent(clockSched);
    engClk.runToCompletion();

    expect(monClock.getSummary().clockSkewEvents).toBeGreaterThanOrEqual(1);
    expect(monClock.getSummary().clockSkewTimersRescheduled).toBeGreaterThanOrEqual(1);
    expect(slowCons.deliveries.length).toBeGreaterThanOrEqual(2);
  });

  it("blocks unsafe non-idempotent write retries on timeout and protects CB recovery from obsolete generations", () => {
    const makeSafeRetrySim = (allowUnsafe: boolean) => {
      const links = new LinkDirectory();
      links.register("c-app", "c1", "app1");
      links.register("app-db", "app1", "db1");
      const metrics = new ConservationMetricsSink();
      const mon = new ResilienceMonitor();

      const client = new ClientWorkloadComponent({
        id: "c1",
        targetId: "app1",
        arrivalPattern: "constant",
        rateRps: 50,
        maxRequests: 2,
        requestTimeoutMs: 500,
        readRatio: 0,
        attachIdempotencyKey: false,
        retryPolicy: {
          maxAttempts: 3,
          perAttemptTimeoutMs: 25,
          backoffStrategy: "EXPONENTIAL",
          baseBackoffMs: 10,
          maxBackoffMs: 40,
          jitterMode: "NONE",
          allowNonIdempotentWriteRetries: allowUnsafe,
          retryOnUncertainTimeout: allowUnsafe
        },
        links,
        metricsSink: metrics,
        resilienceMonitor: mon
      });
      const app = new ApplicationServerComponent({
        id: "app1",
        serviceTimeMs: 1,
        maxConcurrency: 8,
        maxQueueDepth: 8,
        downstreamTargetId: "db1",
        downstreamTimeoutMs: 500,
        links,
        metricsSink: metrics,
        resilienceMonitor: mon
      });
      const db = new DatabaseComponent({
        id: "db1",
        readLatencyMs: 5,
        writeLatencyMs: 40,
        maxConnections: 8,
        maxQueueDepth: 8,
        links,
        metricsSink: metrics,
        resilienceMonitor: mon
      });
      const eng = new SimulationEngine({
        engineVersion: "0.4.0",
        experimentSchemaVersion: "1.1.0",
        masterSeed: "retry-safety",
        termination: { maxVirtualTimeUs: msToUs(2000), stopWhenIdle: true }
      });
      eng.registerComponent(createLink("c-app", "c1", "app1", 2));
      eng.registerComponent(createLink("app-db", "app1", "db1", 2));
      eng.registerComponent(client);
      eng.registerComponent(app);
      eng.registerComponent(db);
      eng.runToCompletion();
      return { metrics, mon: mon.getSummary() };
    };

    const safeRun = makeSafeRetrySim(false);
    expect(safeRun.metrics.generated).toBe(2);
    expect(safeRun.metrics.failed).toBe(2);
    expect(
      safeRun.metrics.completed + safeRun.metrics.failed + safeRun.metrics.getPendingCount()
    ).toBe(2);
    expect(safeRun.mon.logicalRetriesSuppressedForSafety).toBe(2);
    expect(safeRun.mon.duplicateMutationsExecuted).toBe(0);

    const unsafeRun = makeSafeRetrySim(true);
    expect(unsafeRun.mon.logicalRetriesSuppressedForSafety).toBe(0);
    expect(unsafeRun.mon.retryAttemptsSent).toBeGreaterThanOrEqual(2);
    expect(unsafeRun.mon.duplicateMutationsExecuted).toBeGreaterThanOrEqual(2);

    // Generation-aware CircuitBreaker: late response from stale timeout ignores obsolete breaker generation without corrupting HALF_OPEN recovery
    const links3 = new LinkDirectory();
    links3.register("c3-app3", "c3", "app3");
    links3.register("app3-db3", "app3", "db3");
    const mon3 = new ResilienceMonitor();
    const trace3 = new TraceStore();
    const c3 = new ClientWorkloadComponent({
      id: "c3",
      targetId: "app3",
      arrivalPattern: "constant",
      rateRps: 20, // 0ms, 50ms, 100ms, 150ms, 200ms...
      maxRequests: 8,
      requestTimeoutMs: 400,
      readRatio: 1,
      retryPolicy: {
        maxAttempts: 2,
        perAttemptTimeoutMs: 25,
        backoffStrategy: "FIXED",
        baseBackoffMs: 40,
        maxBackoffMs: 40,
        jitterMode: "NONE"
      },
      circuitBreaker: {
        enabled: true,
        slidingWindowSize: 4,
        minimumNumberOfCalls: 2,
        failureRateThreshold: 0.5,
        consecutiveFailureThreshold: 2,
        openDurationMs: 60,
        halfOpenMaxCalls: 1,
        halfOpenSuccessThreshold: 1
      },
      links: links3,
      resilienceMonitor: mon3
    });
    const app3 = new ApplicationServerComponent({
      id: "app3",
      serviceTimeMs: 2,
      maxConcurrency: 8,
      maxQueueDepth: 8,
      downstreamTargetId: "db3",
      downstreamTimeoutMs: 300,
      links: links3
    });
    const db3 = new DatabaseComponent({
      id: "db3",
      readLatencyMs: 3,
      writeLatencyMs: 5,
      maxConnections: 8,
      maxQueueDepth: 8,
      links: links3
    });
    const link3 = createLink("c3-app3", "c3", "app3", 5);
    const fault3: ScheduledFault[] = [
      { id: "lat-1", atTimeMs: 0, type: "LINK_LATENCY_SPIKE", targetId: "c3-app3", direction: "BOTH", addedLatencyMs: 20, durationMs: 80 }
    ];
    const eng3 = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.1.0",
      masterSeed: "cb-stale-gen",
      termination: { maxVirtualTimeUs: msToUs(2000), stopWhenIdle: true },
      traceRecorder: trace3
    });
    eng3.registerComponent(link3);
    eng3.registerComponent(createLink("app3-db3", "app3", "db3", 2));
    eng3.registerComponent(c3);
    eng3.registerComponent(app3);
    eng3.registerComponent(db3);
    eng3.registerComponent(new FaultSchedulerComponent(fault3));
    eng3.runToCompletion();

    expect(mon3.getSummary().circuitBreakerTransitions).toBeGreaterThanOrEqual(3);
    expect(mon3.getSummary().circuitBreakerRejections).toBeGreaterThanOrEqual(1);
    expect(mon3.getSummary().circuitBreakerStaleOutcomesIgnored).toBeGreaterThanOrEqual(1);
    expect(mon3.getSummary().staleAttemptResponsesIgnored).toBeGreaterThanOrEqual(1);
    expect(mon3.getSummary().logicalRequestsSucceeded).toBeGreaterThanOrEqual(1);
  });

  it("integrates AppServer rate limiting + DB idempotency coalescing/conflicts/atomic disk aborts + 3x snapshot parity", () => {
    const buildWorld = () => {
      const l = new LinkDirectory();
      l.register("s-app", "sender", "app");
      l.register("app-db", "app", "db");
      const m = new ResilienceMonitor();
      const snd = new CustomEnvelopeSender("sender", l, [
        {
          atMs: 0,
          envelope: {
            messageId: "m1",
            kind: "CLIENT_REQUEST",
            requestId: "r-dup-1",
            operation: "WRITE",
            sourceNodeId: "sender",
            targetNodeId: "app",
            replyToNodeId: "sender",
            meta: { key: "k1", value: "alpha", idempotencyKey: "idem-alpha" }
          }
        },
        {
          atMs: 2,
          envelope: {
            messageId: "m2",
            kind: "CLIENT_REQUEST",
            requestId: "r-dup-2",
            operation: "WRITE",
            sourceNodeId: "sender",
            targetNodeId: "app",
            replyToNodeId: "sender",
            meta: { key: "k1", value: "alpha", idempotencyKey: "idem-alpha" }
          }
        },
        {
          atMs: 4,
          envelope: {
            messageId: "m3",
            kind: "CLIENT_REQUEST",
            requestId: "r-conflict",
            operation: "WRITE",
            sourceNodeId: "sender",
            targetNodeId: "app",
            replyToNodeId: "sender",
            meta: { key: "k1", value: "BETA", idempotencyKey: "idem-alpha" }
          }
        },
        {
          atMs: 100,
          envelope: {
            messageId: "m4",
            kind: "CLIENT_REQUEST",
            requestId: "r-disk-fail",
            operation: "WRITE",
            sourceNodeId: "sender",
            targetNodeId: "app",
            replyToNodeId: "sender",
            meta: { key: "k2", value: "gamma", idempotencyKey: "idem-gamma" }
          }
        },
        {
          atMs: 250,
          envelope: {
            messageId: "m5",
            kind: "CLIENT_REQUEST",
            requestId: "r-disk-retry",
            operation: "WRITE",
            sourceNodeId: "sender",
            targetNodeId: "app",
            replyToNodeId: "sender",
            meta: { key: "k2", value: "gamma", idempotencyKey: "idem-gamma" }
          }
        }
      ]);
      const a = new ApplicationServerComponent({
        id: "app",
        serviceTimeMs: 5,
        maxConcurrency: 4,
        maxQueueDepth: 8,
        downstreamTargetId: "db",
        downstreamTimeoutMs: 500,
        rateLimiter: {
          enabled: true,
          bucketCapacity: 2,
          refillRatePerSec: 100,
          exceededPolicy: "QUEUE_UP_TO_CAPACITY",
          maxQueueDepth: 8
        },
        links: l,
        resilienceMonitor: m
      });
      const d = new DatabaseComponent({
        id: "db",
        readLatencyMs: 5,
        writeLatencyMs: 25,
        maxConnections: 4,
        maxQueueDepth: 8,
        idempotency: {
          enabled: true,
          ttlMs: 5000,
          maxEntries: 64,
          inFlightPolicy: "COALESCE_WAITERS",
          durability: "PERSISTENT"
        },
        links: l,
        resilienceMonitor: m
      });
      const sc = new FaultSchedulerComponent([
        { id: "df", atTimeMs: 95, type: "DISK_FAILURE", targetId: "db", mode: "FAIL_WRITES", durationMs: 100 }
      ]);
      const e = new SimulationEngine({
        engineVersion: "0.4.0",
        experimentSchemaVersion: "1.1.0",
        masterSeed: "app-db-resilience",
        termination: { maxVirtualTimeUs: msToUs(1000), stopWhenIdle: true }
      });
      e.registerComponent(createLink("s-app", "sender", "app", 2));
      e.registerComponent(createLink("app-db", "app", "db", 2));
      e.registerComponent(snd);
      e.registerComponent(a);
      e.registerComponent(d);
      e.registerComponent(sc);
      return { e, snd, m };
    };

    const baseline = buildWorld();
    baseline.e.runToCompletion();

    expect(baseline.snd.replies).toHaveLength(5);
    const byId = new Map(baseline.snd.replies.map((r) => [r.requestId, r]));
    expect(byId.get("r-dup-1")?.ok).toBe(true);
    expect(byId.get("r-dup-2")?.ok).toBe(true);
    expect(byId.get("r-conflict")?.ok).toBe(false);
    expect(byId.get("r-conflict")?.failureReason).toBe("IDEMPOTENCY_CONFLICT_409");
    expect(byId.get("r-disk-fail")?.ok).toBe(false);
    expect(byId.get("r-disk-fail")?.failureReason).toBe("DISK_IO_ERROR");
    expect(byId.get("r-disk-retry")?.ok).toBe(true);

    expect(baseline.m.getSummary().rateLimitQueued).toBeGreaterThanOrEqual(1);
    expect(baseline.m.getSummary().idempotentInFlightCoalesced).toBe(1);
    expect(baseline.m.getSummary().idempotencyFingerprintConflicts).toBe(1);
    expect(baseline.m.getSummary().diskIoErrors).toBe(1);
    expect(baseline.m.getSummary().duplicateMutationsExecuted).toBe(0);

    // 3x checkpoint snapshot/restore deterministic parity
    const targetHash = baseline.e.getCanonicalStateHash();
    for (const stopSteps of [2, 6, 12]) {
      const run1 = buildWorld();
      run1.e.initialize();
      for (let i = 0; i < stopSteps; i += 1) {
        run1.e.step();
      }
      const snap = run1.e.snapshot();
      const monSnap = run1.m.snapshot();

      const restored = buildWorld();
      restored.e.restore(snap);
      restored.m.restore(monSnap);
      restored.e.runToCompletion();
      expect(restored.e.getCanonicalStateHash()).toBe(targetHash);
      expect(restored.m.getSummary()).toEqual(baseline.m.getSummary());
    }
  });

  it("snapshots drift-only Client localClock, records single clockSkewEvents count, and resets absent submodels on restore", () => {
    const links = new LinkDirectory();
    links.register("c-app", "c1", "app1");
    const metrics = new ConservationMetricsSink();
    const mon = new ResilienceMonitor();
    const faults: ScheduledFault[] = [
      { id: "f-fail", type: "NODE_CRASH", targetId: "app1", atTimeMs: 0 },
      { id: "f-skew", type: "CLOCK_SKEW", targetId: "c1", atTimeMs: 40, durationMs: 2_000, offsetMs: 0, driftPpm: 50_000 }
    ];

    const client = new ClientWorkloadComponent({
      id: "c1",
      targetId: "app1",
      arrivalPattern: "constant",
      rateRps: 200,
      maxRequests: 2,
      requestTimeoutMs: 5,
      readRatio: 0,
      circuitBreaker: {
        enabled: true,
        slidingWindowSize: 4,
        minimumNumberOfCalls: 1,
        failureRateThreshold: 0.5,
        consecutiveFailureThreshold: 1,
        openDurationMs: 200,
        halfOpenMaxCalls: 1,
        halfOpenSuccessThreshold: 1,
        cooldownClockMode: "LOCAL_CLOCK"
      },
      links,
      metricsSink: metrics,
      resilienceMonitor: mon
    });
    const app = new ApplicationServerComponent({
      id: "app1",
      serviceTimeMs: 1,
      maxConcurrency: 4,
      maxQueueDepth: 4,
      links,
      metricsSink: metrics,
      resilienceMonitor: mon
    });
    const eng = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.2.0",
      masterSeed: "drift-client-clock",
      termination: { maxVirtualTimeUs: msToUs(100), stopWhenIdle: true }
    });
    eng.registerComponent(createLink("c-app", "c1", "app1", 2));
    eng.registerComponent(client);
    eng.registerComponent(app);
    eng.registerSystemComponent(mon);
    eng.registerSystemComponent(new FaultSchedulerComponent(faults));

    eng.initialize();
    const preSkewSnap = eng.snapshot();
    expect((client.snapshot() as { localClock?: unknown }).localClock).toBeUndefined();

    eng.runToCompletion();
    expect(mon.getSummary().clockSkewEvents).toBe(1);
    expect(mon.getSummary().clockSkewTimersRescheduled).toBe(1);
    const postSkewClientSnap = client.snapshot() as { localClock?: { driftPpm: number; offsetMs: number } };
    expect(postSkewClientSnap.localClock).toBeDefined();
    expect(postSkewClientSnap.localClock?.driftPpm).toBe(50_000);

    // Restoring pre-skew checkpoint onto live skewed engine clears absent localClock
    eng.restore(preSkewSnap);
    expect((client.snapshot() as { localClock?: unknown }).localClock).toBeUndefined();
    expect(eng.getCanonicalStateHash()).toBe(computeCanonicalStateHashFromSnapshot(preSkewSnap));
  });

  it("preserves LB correlationTag across retries, settles DURABLE_LOG ON_CONSUMER_ACK after crash, routes coalesced waiters, and bounds MAX_VIRTUAL_TIME_US rate drains", () => {
    // B4: LoadBalancer correlationTag + multi-attempt routing + dropped attempt cleanup
    const lbLinks = new LinkDirectory();
    lbLinks.register("c-lb", "c1", "lb1");
    lbLinks.register("lb-app1", "lb1", "app1");
    lbLinks.register("lb-app2", "lb1", "app2");
    const lbMetrics = new ConservationMetricsSink();
    const lbMon = new ResilienceMonitor();
    const client = new ClientWorkloadComponent({
      id: "c1",
      targetId: "lb1",
      arrivalPattern: "constant",
      rateRps: 100,
      maxRequests: 1,
      requestTimeoutMs: 500,
      readRatio: 0,
      retryPolicy: {
        maxAttempts: 2,
        perAttemptTimeoutMs: 35,
        backoffStrategy: "FIXED",
        baseBackoffMs: 5,
        maxBackoffMs: 5,
        jitterMode: "NONE",
        allowNonIdempotentWriteRetries: true,
        retryOnUncertainTimeout: true
      },
      links: lbLinks,
      metricsSink: lbMetrics,
      resilienceMonitor: lbMon
    });
    const lb = new LoadBalancerComponent({
      id: "lb1",
      targets: ["app1", "app2"],
      routingPolicy: "round_robin",
      healthCheck: { enabled: false, intervalMs: 50, timeoutMs: 10, unhealthyThreshold: 2, healthyThreshold: 1 },
      noHealthyBackendPolicy: "FAIL_FAST_503",
      links: lbLinks,
      metricsSink: lbMetrics
    });
    const slowApp = new ApplicationServerComponent({
      id: "app1",
      serviceTimeMs: 40,
      maxConcurrency: 4,
      maxQueueDepth: 4,
      links: lbLinks,
      metricsSink: lbMetrics
    });
    const fastApp = new ApplicationServerComponent({
      id: "app2",
      serviceTimeMs: 12,
      maxConcurrency: 4,
      maxQueueDepth: 4,
      links: lbLinks,
      metricsSink: lbMetrics
    });
    const lbEng = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.2.0",
      masterSeed: "lb-retry-corr",
      termination: { maxVirtualTimeUs: msToUs(1000), stopWhenIdle: true }
    });
    lbEng.registerComponent(createLink("c-lb", "c1", "lb1", 2));
    lbEng.registerComponent(createLink("lb-app1", "lb1", "app1", 2));
    lbEng.registerComponent(createLink("lb-app2", "lb1", "app2", 2));
    lbEng.registerComponent(client);
    lbEng.registerComponent(lb);
    lbEng.registerComponent(slowApp);
    lbEng.registerComponent(fastApp);
    lbEng.runToCompletion();
    expect(lbMetrics.completed).toBe(1);
    expect(lbMetrics.failed).toBe(0);
    expect(lbMon.getSummary().staleAttemptResponsesIgnored).toBe(1);
    expect(lb.isIdle()).toBe(true);

    // B6a + B6b: DURABLE_LOG ON_CONSUMER_ACK survives crash with idempotency + coalesced waiters route to distinct producers
    const mqLinks = new LinkDirectory();
    mqLinks.register("p1-mq", "p1", "mq1");
    mqLinks.register("p2-mq", "p2", "mq1");
    mqLinks.register("mq-cons", "mq1", "cons1");
    const mqMon = new ResilienceMonitor();
    const p1 = new CustomEnvelopeSender("p1", mqLinks, [
      {
        atMs: 0,
        envelope: {
          messageId: "mp1",
          kind: "MQ_ENQUEUE",
          requestId: "r-p1",
          operation: "WRITE",
          sourceNodeId: "p1",
          targetNodeId: "mq1",
          replyToNodeId: "p1",
          meta: { key: "k", value: "v", idempotencyKey: "ik-1" }
        }
      },
      {
        atMs: 200,
        envelope: {
          messageId: "mp1b",
          kind: "MQ_ENQUEUE",
          requestId: "r-p1-waiter-target",
          operation: "WRITE",
          sourceNodeId: "p1",
          targetNodeId: "mq1",
          replyToNodeId: "p1",
          meta: { key: "k2", value: "v2", idempotencyKey: "ik-wait" }
        }
      }
    ]);
    const p2 = new CustomEnvelopeSender("p2", mqLinks, [
      {
        atMs: 202,
        envelope: {
          messageId: "mp2b",
          kind: "MQ_ENQUEUE",
          requestId: "r-p2-coalesced",
          operation: "WRITE",
          sourceNodeId: "p2",
          targetNodeId: "mq1",
          replyToNodeId: "p2",
          meta: { key: "k2", value: "v2", idempotencyKey: "ik-wait" }
        }
      }
    ]);
    const mq = new MessageQueueComponent({
      id: "mq1",
      consumerIds: ["cons1"],
      deliveryGuarantee: "AT_LEAST_ONCE",
      producerAckMode: "ON_CONSUMER_ACK",
      maxQueueDepth: 8,
      maxInFlightDeliveries: 4,
      maxDeliveries: 3,
      ackTimeoutMs: 500,
      maxDlqDepth: 4,
      overflowPolicy: "REJECT_NEW",
      durabilityMode: "DURABLE_LOG",
      idempotency: { enabled: true, ttlMs: 5000, maxEntries: 32, inFlightPolicy: "COALESCE_WAITERS", durability: "PERSISTENT" },
      links: mqLinks,
      resilienceMonitor: mqMon
    });
    const cons = new ScriptedQueueConsumer("cons1", mqLinks, () => [{ delayMs: 25, ok: true }]);
    const mqEng = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.2.0",
      masterSeed: "mq-crash-waiter",
      termination: { maxVirtualTimeUs: msToUs(1000), stopWhenIdle: true }
    });
    mqEng.registerComponent(createLink("p1-mq", "p1", "mq1", 2));
    mqEng.registerComponent(createLink("p2-mq", "p2", "mq1", 2));
    mqEng.registerComponent(createLink("mq-cons", "mq1", "cons1", 2));
    mqEng.registerComponent(p1);
    mqEng.registerComponent(p2);
    mqEng.registerComponent(mq);
    mqEng.registerComponent(cons);
    mqEng.registerSystemComponent(
      new FaultSchedulerComponent([
        { id: "c1", atTimeMs: 10, type: "NODE_CRASH", targetId: "mq1" },
        { id: "r1", atTimeMs: 50, type: "NODE_RECOVER", targetId: "mq1" }
      ])
    );
    const mqOutcome = mqEng.runToCompletion();
    expect(mqOutcome.status).toBe("COMPLETED_BY_CONDITION");
    expect(p1.replies.map((r) => r.requestId)).toEqual(["r-p1", "r-p1-waiter-target"]);
    expect(p2.replies.map((r) => r.requestId)).toEqual(["r-p2-coalesced"]);
    expect(p2.replies[0]?.ok).toBe(true);

    // B6c: Rate-limiter drain near MAX_VIRTUAL_TIME_US never spins into ZERO_TIME_CYCLE_LIMIT_EXCEEDED
    const maxLinks = new LinkDirectory();
    maxLinks.register("pm-mq", "pm", "mqmax");
    maxLinks.register("mq-cm", "mqmax", "cm");
    const pm = new CustomEnvelopeSender("pm", maxLinks, [
      {
        atMs: 86_399_900,
        envelope: {
          messageId: "m1",
          kind: "MQ_ENQUEUE",
          requestId: "r-max-1",
          operation: "WRITE",
          sourceNodeId: "pm",
          targetNodeId: "mqmax",
          replyToNodeId: "pm"
        }
      },
      {
        atMs: 86_399_900,
        envelope: {
          messageId: "m2",
          kind: "MQ_ENQUEUE",
          requestId: "r-max-2",
          operation: "WRITE",
          sourceNodeId: "pm",
          targetNodeId: "mqmax",
          replyToNodeId: "pm"
        }
      }
    ]);
    const mqMax = new MessageQueueComponent({
      id: "mqmax",
      consumerIds: ["cm"],
      deliveryGuarantee: "AT_LEAST_ONCE",
      maxQueueDepth: 4,
      maxInFlightDeliveries: 2,
      maxDeliveries: 2,
      ackTimeoutMs: 20,
      maxDlqDepth: 2,
      overflowPolicy: "REJECT_NEW",
      durabilityMode: "IN_MEMORY",
      rateLimiter: { enabled: true, bucketCapacity: 1, refillRatePerSec: 1, exceededPolicy: "QUEUE_UP_TO_CAPACITY", maxQueueDepth: 4 },
      links: maxLinks
    });
    const cm = new ScriptedQueueConsumer("cm", maxLinks, () => [{ delayMs: 1, ok: true }]);
    const maxEng = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.2.0",
      masterSeed: "max-vt-drain",
      limits: { maxVirtualTimeUs: MAX_VIRTUAL_TIME_US },
      termination: { maxVirtualTimeUs: MAX_VIRTUAL_TIME_US }
    });
    maxEng.registerComponent(createLink("pm-mq", "pm", "mqmax", 0));
    maxEng.registerComponent(createLink("mq-cm", "mqmax", "cm", 0));
    maxEng.registerComponent(pm);
    maxEng.registerComponent(mqMax);
    maxEng.registerComponent(cm);
    const maxOutcome = maxEng.runToCompletion();
    expect(maxOutcome.status).toBe("COMPLETED_BY_CONDITION");
  });
});
