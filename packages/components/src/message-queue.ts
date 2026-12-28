import {
  EventPriority,
  MAX_VIRTUAL_TIME_US,
  ParadoxError,
  addSimTimeUs,
  assertSafeJsonStructure,
  deepCloneJson,
  msToUs,
  type RecordedCommand,
  type SimTimeUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import {
  FAULT_EVENT_KIND,
  externalCommandToFaultPayload,
  scheduleCommandRestoreIfNeeded,
  type FaultDispatchPayload
} from "@paradox/faults";
import {
  BoundedIdempotencyCache,
  DiskIoFaultModel,
  LocalClockModel,
  RESILIENCE_LIMIT_CEILINGS,
  TokenBucketRateLimiter,
  applyNodeResilienceFault,
  type DiskIoFaultSnapshot,
  type IdempotencyCacheConfig,
  type IdempotencyCacheSnapshot,
  type LocalClockSnapshot,
  type PendingLocalTimer,
  type ResilienceMonitor,
  type TokenBucketConfig,
  type TokenBucketSnapshot
} from "@paradox/resilience";
import {
  NODE_DELIVERY_EVENT_KIND,
  cloneAndValidateEnvelope,
  sendOverLink,
  type LinkDirectory,
  type MessageKind,
  type NetworkEnvelope,
  type NodeTelemetrySnapshot,
  type SimulationMetricsSink
} from "./messages.js";

export type QueueDeliveryGuarantee = "AT_MOST_ONCE" | "AT_LEAST_ONCE";
export type QueueProducerAckMode = "ON_ENQUEUE" | "ON_CONSUMER_ACK";
export type QueueOverflowPolicy = "REJECT_NEW" | "DROP_OLDEST" | "DEAD_LETTER_NEW";
export type QueueDurabilityMode = "IN_MEMORY" | "DURABLE_LOG";
export type DlqRetentionPolicy = "DROP_OLDEST_DLQ" | "REJECT_WHEN_FULL";

export interface MessageQueueOptions {
  readonly id: string;
  readonly consumerIds: readonly string[];
  readonly deliveryGuarantee: QueueDeliveryGuarantee | "EXACTLY_ONCE";
  readonly producerAckMode?: QueueProducerAckMode | undefined;
  readonly maxQueueDepth: number;
  readonly maxInFlightDeliveries: number;
  readonly maxDeliveries: number;
  readonly ackTimeoutMs: number;
  readonly redeliveryDelayMs?: number | undefined;
  readonly messageTtlMs?: number | undefined;
  readonly highWatermarkRatio?: number | undefined;
  readonly maxDlqDepth: number;
  readonly dlqRetentionPolicy?: DlqRetentionPolicy | undefined;
  readonly overflowPolicy: QueueOverflowPolicy;
  readonly durabilityMode: QueueDurabilityMode;
  readonly rateLimiter?: TokenBucketConfig | undefined;
  readonly idempotency?: IdempotencyCacheConfig | undefined;
  readonly links: LinkDirectory;
  readonly metricsSink?: SimulationMetricsSink | undefined;
  readonly resilienceMonitor?: ResilienceMonitor | undefined;
}

export interface QueuedMessageItem {
  readonly queueSeq: number;
  readonly queueItemId: string;
  readonly enqueuedAtCanonicalUs: SimTimeUs;
  readonly enqueuedAtLocalUs: number;
  readonly producerEnvelope: NetworkEnvelope;
  deliveryCount: number;
  awaitingProducerResponse: boolean;
}

export interface InFlightDeliveryEntry {
  readonly item: QueuedMessageItem;
  readonly consumerId: string;
  readonly deliveryAttemptId: string;
  readonly dispatchedAtCanonicalUs: SimTimeUs;
  readonly leaseDeadlineLocalUs: number;
  readonly ackTimeoutEventId: string;
  readonly triggeredPrematurely?: boolean | undefined;
}

export interface DeadLetterRecord {
  readonly queueSeq: number;
  readonly queueItemId: string;
  readonly requestId: string;
  readonly reason: string;
  readonly deadLetteredAtUs: SimTimeUs;
  readonly deliveryCount: number;
}

export interface PendingDiskEnqueueOp {
  readonly opId: string;
  readonly generation: number;
  readonly timerId: string;
  readonly envelope: NetworkEnvelope;
  readonly fingerprint: string;
}

export interface PendingDiskAckOp {
  readonly opId: string;
  readonly generation: number;
  readonly timerId: string;
  readonly item: QueuedMessageItem;
  readonly envelope: NetworkEnvelope;
  readonly consumerId: string;
  readonly deliveryAttemptId: string;
}

export interface PendingRedeliveryTimer {
  readonly queueItemId: string;
  readonly timerId: string;
}

export interface QueueInspectionItem {
  readonly queueSeq: number;
  readonly requestId: string;
  readonly deliveryCount: number;
}

export interface QueueInspectionView {
  readonly queueDepth: number;
  readonly inFlightCount: number;
  readonly dlqDepth: number;
  readonly backpressureActive: boolean;
  readonly dlqDroppedCount: number;
  readonly messagesLostOnCrash: number;
  readonly queuedPreview: readonly QueueInspectionItem[];
  readonly dlqPreview: readonly DeadLetterRecord[];
}

export interface MessageQueueSerializedSnapshot {
  readonly availability: "HEALTHY" | "CRASHED";
  readonly generation: number;
  readonly consumerIds: readonly string[];
  readonly nextQueueSeq: number;
  readonly nextDeliverySeq: number;
  readonly consumerRrCursor: number;
  readonly backpressureActive: boolean;
  readonly dlqDroppedCount: number;
  readonly messagesLostOnCrash: number;
  readonly readyQueue: readonly QueuedMessageItem[];
  readonly inFlightDeliveries: readonly InFlightDeliveryEntry[];
  readonly dlq: readonly DeadLetterRecord[];
  readonly pendingDiskOps: readonly PendingDiskEnqueueOp[];
  readonly pendingDiskAckOps?: readonly PendingDiskAckOp[];
  readonly redeliveryWaiters: readonly (readonly [QueuedMessageItem, PendingRedeliveryTimer])[];
  readonly rateDrainEventId: string | null;
  readonly localClock: LocalClockSnapshot;
  readonly diskModel: DiskIoFaultSnapshot;
  readonly rateLimiter?: TokenBucketSnapshot<NetworkEnvelope>;
  readonly idempotencyCache?: IdempotencyCacheSnapshot;
  readonly pendingCommandRestoreIds?: readonly string[];
}

const MQ_LEASE_TIMEOUT_EVENT = "paradox.mq.lease_timeout" as const;
const MQ_REDELIVERY_READY_EVENT = "paradox.mq.redelivery_ready" as const;
const MQ_DISK_ENQUEUE_DONE_EVENT = "paradox.mq.disk_enqueue_done" as const;
const MQ_DISK_ACK_DONE_EVENT = "paradox.mq.disk_ack_done" as const;
const MQ_RATE_DRAIN_EVENT = "paradox.mq.rate_drain" as const;

function producerReplyKind(reqKind: MessageKind): MessageKind {
  if (reqKind === "CLIENT_REQUEST") return "CLIENT_RESPONSE";
  if (reqKind === "DB_REQUEST") return "DB_RESPONSE";
  return "MQ_ENQUEUE_ACK";
}

function buildRequestFingerprint(envelope: NetworkEnvelope): string {
  const key = envelope.meta?.key ?? "k1";
  const val = envelope.meta?.value ?? "";
  return `${envelope.operation}:${key}:${val}`;
}

/**
 * Bounded deterministic FIFO message queue broker supporting AT_MOST_ONCE and AT_LEAST_ONCE
 * with unique delivery-attempt correlation, high-watermark backpressure, DLQ caps, local-clock leases,
 * ingress token-bucket rate limiting, idempotency deduplication, and DURABLE_LOG vs IN_MEMORY faults.
 */
export class MessageQueueComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "message_queue";

  private consumerIds: string[];
  private readonly deliveryGuarantee: QueueDeliveryGuarantee;
  private producerAckMode: QueueProducerAckMode;
  private maxQueueDepth: number;
  private maxInFlightDeliveries: number;
  private maxDeliveries: number;
  private ackTimeoutUs: number;
  private redeliveryDelayUs: number;
  private messageTtlUs: number | undefined;
  private highWatermarkRatio: number;
  private maxDlqDepth: number;
  private dlqRetentionPolicy: DlqRetentionPolicy;
  private overflowPolicy: QueueOverflowPolicy;
  private readonly durabilityMode: QueueDurabilityMode;

  private readonly links: LinkDirectory;
  private readonly metricsSink: SimulationMetricsSink | undefined;
  private readonly monitor: ResilienceMonitor | undefined;

  private readonly localClock = new LocalClockModel();
  private readonly diskModel = new DiskIoFaultModel();
  private rateLimiter: TokenBucketRateLimiter<NetworkEnvelope> | undefined;
  private idempotencyCache: BoundedIdempotencyCache | undefined;

  private availability: "HEALTHY" | "CRASHED" = "HEALTHY";
  private generation = 1;
  private nextQueueSeq = 1;
  private nextDeliverySeq = 1;
  private consumerRrCursor = 0;
  private backpressureActive = false;
  private dlqDroppedCount = 0;
  private messagesLostOnCrash = 0;

  private readyQueue: QueuedMessageItem[] = [];
  private readonly inFlightDeliveries = new Map<string, InFlightDeliveryEntry>();
  private dlq: DeadLetterRecord[] = [];
  private readonly pendingDiskOps = new Map<string, PendingDiskEnqueueOp>();
  private readonly pendingDiskAckOps = new Map<string, PendingDiskAckOp>();
  private readonly redeliveryWaiters = new Map<string, { readonly item: QueuedMessageItem; readonly timer: PendingRedeliveryTimer }>();
  private rateDrainEventId: string | null = null;
  private readonly pendingCommandRestoreIds = new Set<string>();

  public constructor(options: MessageQueueOptions) {
    if (options.deliveryGuarantee === "EXACTLY_ONCE") {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `MessageQueue "${options.id}" rejects EXACTLY_ONCE delivery: PARADOX v0.4.0 explicitly models AT_MOST_ONCE and AT_LEAST_ONCE only`,
        { reasonCode: "UNVERIFIED_EXACTLY_ONCE_REJECTED" }
      );
    }
    if (options.consumerIds.length === 0) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `MessageQueue "${options.id}" requires at least 1 consumer`);
    }
    if (
      !Number.isInteger(options.maxQueueDepth) ||
      options.maxQueueDepth < 1 ||
      options.maxQueueDepth > RESILIENCE_LIMIT_CEILINGS.maxQueueDepthPerNode
    ) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `MessageQueue maxQueueDepth out of bounds`);
    }
    if (
      !Number.isInteger(options.maxInFlightDeliveries) ||
      options.maxInFlightDeliveries < 1 ||
      options.maxInFlightDeliveries > RESILIENCE_LIMIT_CEILINGS.maxInFlightDeliveriesPerQueue
    ) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `MessageQueue maxInFlightDeliveries out of bounds`);
    }
    if (!Number.isInteger(options.maxDeliveries) || options.maxDeliveries < 1 || options.maxDeliveries > 32) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `MessageQueue maxDeliveries must be in [1, 32]`);
    }
    if (!Number.isFinite(options.ackTimeoutMs) || options.ackTimeoutMs <= 0) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `MessageQueue ackTimeoutMs must be > 0`);
    }
    if (
      !Number.isInteger(options.maxDlqDepth) ||
      options.maxDlqDepth < 0 ||
      options.maxDlqDepth > RESILIENCE_LIMIT_CEILINGS.maxDlqDepthPerQueue
    ) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `MessageQueue maxDlqDepth out of bounds`);
    }

    this.id = options.id;
    this.consumerIds = [...options.consumerIds];
    this.deliveryGuarantee = options.deliveryGuarantee;
    this.producerAckMode = options.producerAckMode ?? "ON_ENQUEUE";
    this.maxQueueDepth = options.maxQueueDepth;
    this.maxInFlightDeliveries = options.maxInFlightDeliveries;
    this.maxDeliveries = options.maxDeliveries;
    this.ackTimeoutUs = msToUs(options.ackTimeoutMs);
    this.redeliveryDelayUs = options.redeliveryDelayMs !== undefined ? msToUs(options.redeliveryDelayMs) : 0;
    this.messageTtlUs = options.messageTtlMs !== undefined ? msToUs(options.messageTtlMs) : undefined;
    this.highWatermarkRatio = options.highWatermarkRatio ?? 0.8;
    this.maxDlqDepth = options.maxDlqDepth;
    this.dlqRetentionPolicy = options.dlqRetentionPolicy ?? "DROP_OLDEST_DLQ";
    this.overflowPolicy = options.overflowPolicy;
    this.durabilityMode = options.durabilityMode;
    this.links = options.links;
    this.metricsSink = options.metricsSink;
    this.monitor = options.resilienceMonitor;

    if (options.rateLimiter) {
      this.rateLimiter = new TokenBucketRateLimiter(options.rateLimiter);
    }
    if (options.idempotency) {
      this.idempotencyCache = new BoundedIdempotencyCache(options.idempotency);
    }
  }

  public init(ctx: SimulationContext): void {
    this.reportMetrics(ctx);
    this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, this.availability);
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === FAULT_EVENT_KIND) {
      this.pendingCommandRestoreIds.delete(event.eventId);
      this.applyFault(event.payload as FaultDispatchPayload, ctx);
      return;
    }
    if (event.kind === MQ_LEASE_TIMEOUT_EVENT) {
      const p = event.payload as { queueItemId: string; deliveryAttemptId: string; generation: number };
      this.handleLeaseTimeout(p.queueItemId, p.deliveryAttemptId, p.generation, event, ctx);
      return;
    }
    if (event.kind === MQ_REDELIVERY_READY_EVENT) {
      const p = event.payload as { queueItemId: string; generation: number };
      this.handleRedeliveryReady(p.queueItemId, p.generation, event, ctx);
      return;
    }
    if (event.kind === MQ_DISK_ENQUEUE_DONE_EVENT) {
      const p = event.payload as { opId: string; generation: number };
      this.handleDiskEnqueueDone(p.opId, p.generation, event, ctx);
      return;
    }
    if (event.kind === MQ_DISK_ACK_DONE_EVENT) {
      const p = event.payload as { opId: string; generation: number };
      this.handleDiskAckDone(p.opId, p.generation, event, ctx);
      return;
    }
    if (event.kind === MQ_RATE_DRAIN_EVENT) {
      this.handleRateLimiterDrain(ctx);
      return;
    }
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.handleNetworkMessage(event.payload as NetworkEnvelope, event, ctx);
    }
  }

  public onExternalCommand(command: RecordedCommand, ctx: SimulationContext): void {
    const payload = externalCommandToFaultPayload(command);
    const restoreEventId = scheduleCommandRestoreIfNeeded(payload, ctx);
    if (restoreEventId !== null) {
      this.pendingCommandRestoreIds.add(restoreEventId);
    }
    this.applyFault(payload, ctx);
  }

  public getTelemetry(): NodeTelemetrySnapshot {
    return {
      id: this.id,
      kind: "message_queue",
      availability: this.availability,
      activeSlots: this.inFlightDeliveries.size,
      maxSlots: this.maxInFlightDeliveries,
      queueDepth: this.readyQueue.length,
      maxQueueDepth: this.maxQueueDepth,
      extra: {
        generation: this.generation,
        dlqDepth: this.dlq.length,
        maxDlqDepth: this.maxDlqDepth,
        backpressureActive: this.backpressureActive,
        durabilityMode: this.durabilityMode,
        deliveryGuarantee: this.deliveryGuarantee,
        producerAckMode: this.producerAckMode,
        overflowPolicy: this.overflowPolicy,
        dlqDroppedCount: this.dlqDroppedCount,
        messagesLostOnCrash: this.messagesLostOnCrash,
        ...(this.rateLimiter
          ? {
              rateLimiterTokens: this.rateLimiter.getRemainingTokens(),
              rateLimiterWaitQueue: this.rateLimiter.getQueueLength(),
              rateLimiterRejected: this.rateLimiter.getRejectedCount()
            }
          : {}),
        ...(this.idempotencyCache
          ? (() => {
              const idStats = this.idempotencyCache.getStats();
              return {
                idempotencyEntries: idStats.entriesCount,
                idempotencyReplaysServed: idStats.replaysServed,
                idempotencyEvictions: idStats.evictions,
                idempotencyConflicts: idStats.fingerprintConflicts
              };
            })()
          : {}),
        clockOffsetMs: this.localClock.getOffsetMs(),
        diskFailureMode: this.diskModel.getFailureMode(),
        diskSlowActive: this.diskModel.isSlowActive()
      }
    };
  }

  public getDeadLetterRecords(): readonly DeadLetterRecord[] {
    return this.dlq.map((d) => ({ ...d }));
  }

  public getQueueInspection(maxPreview = 24): QueueInspectionView {
    return {
      queueDepth: this.readyQueue.length,
      inFlightCount: this.inFlightDeliveries.size,
      dlqDepth: this.dlq.length,
      backpressureActive: this.backpressureActive,
      dlqDroppedCount: this.dlqDroppedCount,
      messagesLostOnCrash: this.messagesLostOnCrash,
      queuedPreview: this.readyQueue.slice(0, maxPreview).map((q) => ({
        queueSeq: q.queueSeq,
        requestId: q.producerEnvelope.requestId,
        deliveryCount: q.deliveryCount
      })),
      dlqPreview: this.dlq.slice(-maxPreview).map((d) => ({ ...d }))
    };
  }

  public getPendingTimerEventIds(): readonly string[] {
    const ids: string[] = [];
    for (const d of this.inFlightDeliveries.values()) {
      ids.push(d.ackTimeoutEventId);
    }
    for (const op of this.pendingDiskOps.values()) {
      ids.push(op.timerId);
    }
    for (const ackOp of this.pendingDiskAckOps.values()) {
      ids.push(ackOp.timerId);
    }
    for (const w of this.redeliveryWaiters.values()) {
      ids.push(w.timer.timerId);
    }
    if (this.rateDrainEventId !== null) {
      ids.push(this.rateDrainEventId);
    }
    for (const restoreId of this.pendingCommandRestoreIds) {
      ids.push(restoreId);
    }
    return ids;
  }

  public isIdle(): boolean {
    return (
      this.readyQueue.length === 0 &&
      this.inFlightDeliveries.size === 0 &&
      this.pendingDiskOps.size === 0 &&
      this.pendingDiskAckOps.size === 0 &&
      this.redeliveryWaiters.size === 0 &&
      (this.rateLimiter?.getQueueLength() ?? 0) === 0
    );
  }

  public reconfigureQueue(patch: {
    readonly maxQueueDepth?: number | undefined;
    readonly maxInFlightDeliveries?: number | undefined;
    readonly maxDeliveries?: number | undefined;
    readonly ackTimeoutMs?: number | undefined;
    readonly overflowPolicy?: QueueOverflowPolicy | undefined;
    readonly consumerIds?: readonly string[] | undefined;
  }, ctx: SimulationContext): void {
    if (patch.maxQueueDepth !== undefined) this.maxQueueDepth = patch.maxQueueDepth;
    if (patch.maxInFlightDeliveries !== undefined) this.maxInFlightDeliveries = patch.maxInFlightDeliveries;
    if (patch.maxDeliveries !== undefined) this.maxDeliveries = patch.maxDeliveries;
    if (patch.ackTimeoutMs !== undefined) this.ackTimeoutUs = msToUs(patch.ackTimeoutMs);
    if (patch.overflowPolicy !== undefined) this.overflowPolicy = patch.overflowPolicy;
    if (patch.consumerIds !== undefined && patch.consumerIds.length > 0) {
      this.consumerIds = [...patch.consumerIds];
      this.consumerRrCursor = 0;
    }
    this.updateBackpressureFlag(ctx);
    this.dispatchReadyDeliveries(ctx);
    this.reportMetrics(ctx);
  }

  public reconfigureRateLimiter(cfg: TokenBucketConfig, ctx: SimulationContext): void {
    if (!this.rateLimiter) {
      this.rateLimiter = new TokenBucketRateLimiter(cfg);
    } else {
      this.rateLimiter.updatePolicy(cfg, ctx.virtualTimeUs);
    }
    this.scheduleNextRateDrainIfNeeded(ctx);
  }

  public reconfigureIdempotency(cfg: IdempotencyCacheConfig): void {
    if (!this.idempotencyCache) {
      this.idempotencyCache = new BoundedIdempotencyCache(cfg);
    } else {
      this.idempotencyCache.updateConfig(cfg);
    }
  }

  public onRemoved(ctx: SimulationContext): void {
    this.cancelAllTimers(ctx);
    for (const item of this.readyQueue) {
      this.failPendingProducerOnTermination(item, "ENTITY_REMOVED", ctx);
    }
    for (const d of this.inFlightDeliveries.values()) {
      this.failPendingProducerOnTermination(d.item, "ENTITY_REMOVED", ctx);
    }
    for (const w of this.redeliveryWaiters.values()) {
      this.failPendingProducerOnTermination(w.item, "ENTITY_REMOVED", ctx);
    }
    for (const op of this.pendingDiskOps.values()) {
      this.abortIdempotencyWithWaiters(op.envelope, op.fingerprint, "ENTITY_REMOVED", ctx.currentEventId, ctx);
      this.sendProducerReply(op.envelope, false, "ENTITY_REMOVED", undefined, ctx.currentEventId, ctx);
    }
    for (const ackOp of this.pendingDiskAckOps.values()) {
      this.failPendingProducerOnTermination(ackOp.item, "ENTITY_REMOVED", ctx);
    }
    if (this.rateLimiter) {
      for (const dropped of this.rateLimiter.clearQueue()) {
        this.sendProducerReply(dropped.payload, false, "ENTITY_REMOVED", undefined, ctx.currentEventId, ctx);
      }
    }
    for (const restoreId of this.pendingCommandRestoreIds) {
      ctx.cancel(restoreId);
    }
    this.pendingCommandRestoreIds.clear();
    this.readyQueue = [];
    this.inFlightDeliveries.clear();
    this.redeliveryWaiters.clear();
    this.pendingDiskOps.clear();
    this.pendingDiskAckOps.clear();
    this.metricsSink?.markComponentRemoved?.(this.id, ctx.virtualTimeUs);
    ctx.emitTrace({
      type: "BRANCH_MUTATION_ENTITY_REMOVED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateAfter: { removed: true }
    });
  }

  public snapshot(): MessageQueueSerializedSnapshot {
    return {
      availability: this.availability,
      generation: this.generation,
      consumerIds: [...this.consumerIds],
      nextQueueSeq: this.nextQueueSeq,
      nextDeliverySeq: this.nextDeliverySeq,
      consumerRrCursor: this.consumerRrCursor,
      backpressureActive: this.backpressureActive,
      dlqDroppedCount: this.dlqDroppedCount,
      messagesLostOnCrash: this.messagesLostOnCrash,
      readyQueue: this.readyQueue.map((q) => ({
        ...q,
        producerEnvelope: deepCloneJson(q.producerEnvelope)
      })),
      inFlightDeliveries: [...this.inFlightDeliveries.values()]
        .sort((a, b) => a.item.queueSeq - b.item.queueSeq)
        .map((d) => ({
          ...d,
          item: {
            ...d.item,
            producerEnvelope: deepCloneJson(d.item.producerEnvelope)
          }
        })),
      dlq: this.dlq.map((d) => ({ ...d })),
      pendingDiskOps: [...this.pendingDiskOps.values()]
        .sort((a, b) => a.opId.localeCompare(b.opId))
        .map((op) => ({
          ...op,
          envelope: deepCloneJson(op.envelope)
        })),
      ...(this.pendingDiskAckOps.size > 0
        ? {
            pendingDiskAckOps: [...this.pendingDiskAckOps.values()]
              .sort((a, b) => a.opId.localeCompare(b.opId))
              .map((op) => ({
                ...op,
                item: {
                  ...op.item,
                  producerEnvelope: deepCloneJson(op.item.producerEnvelope)
                },
                envelope: deepCloneJson(op.envelope)
              }))
          }
        : {}),
      redeliveryWaiters: [...this.redeliveryWaiters.values()]
        .sort((a, b) => a.item.queueSeq - b.item.queueSeq)
        .map((w) => [
          {
            ...w.item,
            producerEnvelope: deepCloneJson(w.item.producerEnvelope)
          },
          { ...w.timer }
        ]),
      rateDrainEventId: this.rateDrainEventId,
      localClock: this.localClock.snapshot(),
      diskModel: this.diskModel.snapshot(),
      ...(this.rateLimiter ? { rateLimiter: this.rateLimiter.snapshot() } : {}),
      ...(this.idempotencyCache ? { idempotencyCache: this.idempotencyCache.snapshot() } : {}),
      ...(this.pendingCommandRestoreIds.size > 0
        ? { pendingCommandRestoreIds: [...this.pendingCommandRestoreIds].sort() }
        : {})
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid MessageQueue snapshot for ${this.id}`);
    }
    const s = state as Partial<MessageQueueSerializedSnapshot>;
    if (
      (s.availability !== "HEALTHY" && s.availability !== "CRASHED") ||
      !Number.isSafeInteger(s.generation) ||
      !Array.isArray(s.consumerIds) ||
      !Number.isSafeInteger(s.nextQueueSeq) ||
      !Number.isSafeInteger(s.nextDeliverySeq) ||
      !Number.isSafeInteger(s.consumerRrCursor) ||
      typeof s.backpressureActive !== "boolean" ||
      !Number.isSafeInteger(s.dlqDroppedCount) ||
      !Number.isSafeInteger(s.messagesLostOnCrash) ||
      !Array.isArray(s.readyQueue) ||
      !Array.isArray(s.inFlightDeliveries) ||
      !Array.isArray(s.dlq) ||
      !Array.isArray(s.pendingDiskOps) ||
      !Array.isArray(s.redeliveryWaiters)
    ) {
      throw new ParadoxError("INVALID_STATE", `Malformed MessageQueue snapshot fields for ${this.id}`);
    }

    this.localClock.restore(s.localClock);
    this.diskModel.restore(s.diskModel);
    if (s.rateLimiter !== undefined) {
      if (!this.rateLimiter) {
        this.rateLimiter = new TokenBucketRateLimiter(s.rateLimiter.config);
      }
      this.rateLimiter.restore(s.rateLimiter);
    } else {
      this.rateLimiter = undefined;
    }
    if (s.idempotencyCache !== undefined) {
      if (!this.idempotencyCache) {
        this.idempotencyCache = new BoundedIdempotencyCache(s.idempotencyCache.config);
      }
      this.idempotencyCache.restore(s.idempotencyCache);
    } else {
      this.idempotencyCache = undefined;
    }

    this.availability = s.availability;
    this.generation = s.generation as number;
    this.consumerIds = [...(s.consumerIds as readonly string[])];
    this.nextQueueSeq = s.nextQueueSeq as number;
    this.nextDeliverySeq = s.nextDeliverySeq as number;
    this.consumerRrCursor = s.consumerRrCursor as number;
    this.backpressureActive = s.backpressureActive;
    this.dlqDroppedCount = s.dlqDroppedCount as number;
    this.messagesLostOnCrash = s.messagesLostOnCrash as number;
    this.rateDrainEventId = s.rateDrainEventId ?? null;

    this.readyQueue = (s.readyQueue as readonly QueuedMessageItem[]).map((q) => {
      if (!q || typeof q !== "object" || typeof q.queueItemId !== "string" || !Number.isSafeInteger(q.queueSeq)) {
        throw new ParadoxError("INVALID_STATE", `Malformed readyQueue item in snapshot for ${this.id}`);
      }
      return {
        ...q,
        producerEnvelope: cloneAndValidateEnvelope(q.producerEnvelope, this.id)
      };
    });
    this.inFlightDeliveries.clear();
    for (const d of s.inFlightDeliveries as readonly InFlightDeliveryEntry[]) {
      if (
        !d ||
        typeof d !== "object" ||
        !d.item ||
        typeof d.consumerId !== "string" ||
        typeof d.deliveryAttemptId !== "string" ||
        typeof d.ackTimeoutEventId !== "string"
      ) {
        throw new ParadoxError("INVALID_STATE", `Malformed inFlightDelivery in snapshot for ${this.id}`);
      }
      const item: QueuedMessageItem = {
        ...d.item,
        producerEnvelope: cloneAndValidateEnvelope(d.item.producerEnvelope, this.id)
      };
      this.inFlightDeliveries.set(item.queueItemId, { ...d, item });
    }
    this.dlq = (s.dlq as readonly DeadLetterRecord[]).map((r) => {
      if (!r || typeof r !== "object" || typeof r.queueItemId !== "string" || typeof r.requestId !== "string") {
        throw new ParadoxError("INVALID_STATE", `Malformed DLQ record in snapshot for ${this.id}`);
      }
      return { ...r };
    });
    this.pendingDiskOps.clear();
    for (const op of s.pendingDiskOps as readonly PendingDiskEnqueueOp[]) {
      if (!op || typeof op !== "object" || typeof op.opId !== "string" || typeof op.timerId !== "string") {
        throw new ParadoxError("INVALID_STATE", `Malformed pendingDiskOp in snapshot for ${this.id}`);
      }
      this.pendingDiskOps.set(op.opId, {
        ...op,
        envelope: cloneAndValidateEnvelope(op.envelope, this.id)
      });
    }
    this.pendingDiskAckOps.clear();
    if (Array.isArray(s.pendingDiskAckOps)) {
      for (const ackOp of s.pendingDiskAckOps as readonly PendingDiskAckOp[]) {
        if (
          !ackOp ||
          typeof ackOp !== "object" ||
          typeof ackOp.opId !== "string" ||
          typeof ackOp.timerId !== "string" ||
          !ackOp.item ||
          typeof ackOp.consumerId !== "string" ||
          typeof ackOp.deliveryAttemptId !== "string"
        ) {
          throw new ParadoxError("INVALID_STATE", `Malformed pendingDiskAckOp in snapshot for ${this.id}`);
        }
        this.pendingDiskAckOps.set(ackOp.opId, {
          ...ackOp,
          item: {
            ...ackOp.item,
            producerEnvelope: cloneAndValidateEnvelope(ackOp.item.producerEnvelope, this.id)
          },
          envelope: cloneAndValidateEnvelope(ackOp.envelope, this.id)
        });
      }
    }
    this.redeliveryWaiters.clear();
    for (const pair of s.redeliveryWaiters as readonly (readonly [QueuedMessageItem, PendingRedeliveryTimer])[]) {
      if (!Array.isArray(pair) || pair.length !== 2 || !pair[0] || !pair[1] || typeof pair[1].timerId !== "string") {
        throw new ParadoxError("INVALID_STATE", `Malformed redeliveryWaiter tuple in snapshot for ${this.id}`);
      }
      const item: QueuedMessageItem = {
        ...pair[0],
        producerEnvelope: cloneAndValidateEnvelope(pair[0].producerEnvelope, this.id)
      };
      this.redeliveryWaiters.set(item.queueItemId, { item, timer: { ...pair[1] } });
    }
    this.pendingCommandRestoreIds.clear();
    if (Array.isArray(s.pendingCommandRestoreIds)) {
      for (const id of s.pendingCommandRestoreIds) {
        if (typeof id === "string") {
          this.pendingCommandRestoreIds.add(id);
        }
      }
    }
  }

  private handleNetworkMessage(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    if (this.availability === "CRASHED") {
      ctx.emitTrace({
        type: "NODE_UNAVAILABLE_DROPPED",
        componentId: this.id,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: event.causalParentEventId,
        failureReason: "NODE_CRASHED_DROP"
      });
      return;
    }

    if (envelope.kind === "HEALTH_PROBE") {
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "HEALTH_PROBE_ACK",
        requestId: envelope.requestId,
        operation: "READ",
        sourceNodeId: this.id,
        targetNodeId: envelope.replyToNodeId,
        replyToNodeId: this.id,
        correlationTag: envelope.correlationTag,
        ok: true,
        causalParentEventId: event.eventId
      });
      return;
    }

    if (envelope.kind === "MQ_ACK" || envelope.kind === "MQ_NACK") {
      this.handleConsumerAckOrNack(envelope, event, ctx);
      return;
    }

    if (
      envelope.kind === "MQ_ENQUEUE" ||
      envelope.kind === "CLIENT_REQUEST" ||
      envelope.kind === "DB_REQUEST"
    ) {
      this.handleIngressEnqueue(envelope, event, ctx);
    }
  }

  private handleIngressEnqueue(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    if (this.rateLimiter) {
      const res = this.rateLimiter.tryAcquireOrEnqueue(ctx.virtualTimeUs, envelope.requestId, envelope);
      this.monitor?.recordRateLimitOutcome(
        res.outcome === "ALLOWED" ? "ALLOWED" : res.outcome === "QUEUED" ? "QUEUED" : "REJECTED"
      );
      if (res.outcome === "REJECTED_429") {
        ctx.emitTrace({
          type: "RATE_LIMITED_429",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: event.causalParentEventId,
          failureReason: "RATE_LIMITED_429"
        });
        this.sendProducerReply(envelope, false, "RATE_LIMITED_429", undefined, event.eventId, ctx);
        return;
      }
      if (res.outcome === "QUEUED") {
        ctx.emitTrace({
          type: "RATE_LIMIT_QUEUED",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: event.causalParentEventId,
          details: { estimatedDispatchUs: res.estimatedDispatchUs }
        });
        this.scheduleNextRateDrainIfNeeded(ctx);
        return;
      }
    }

    this.processAdmittedEnqueue(envelope, event.eventId, ctx);
  }

  private scheduleNextRateDrainIfNeeded(ctx: SimulationContext): void {
    if (!this.rateLimiter || this.availability === "CRASHED") return;
    if (this.rateDrainEventId !== null) {
      ctx.cancel(this.rateDrainEventId);
      this.rateDrainEventId = null;
    }
    const queue = this.rateLimiter.peekQueue();
    const head = queue[0];
    if (!head) return;
    const waitUs = this.rateLimiter.waitTimeUsForTokens(head.costTokens, ctx.virtualTimeUs);
    const stepUs = Math.max(1, waitUs);
    if (ctx.virtualTimeUs >= MAX_VIRTUAL_TIME_US || stepUs > MAX_VIRTUAL_TIME_US - ctx.virtualTimeUs) {
      return;
    }
    const fireUs = addSimTimeUs(ctx.virtualTimeUs, stepUs);
    this.rateDrainEventId = ctx.schedule({
      timestampUs: fireUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: MQ_RATE_DRAIN_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId
    });
  }

  private handleRateLimiterDrain(ctx: SimulationContext): void {
    this.rateDrainEventId = null;
    if (this.availability === "CRASHED" || !this.rateLimiter) return;
    let drained = 0;
    while (drained < 64) {
      const ready = this.rateLimiter.tryDequeueReadyForExecution(ctx.virtualTimeUs);
      if (!ready) break;
      drained += 1;
      this.processAdmittedEnqueue(ready.payload, ctx.currentEventId, ctx);
    }
    this.scheduleNextRateDrainIfNeeded(ctx);
  }

  private processAdmittedEnqueue(
    envelope: NetworkEnvelope,
    causalEventId: string | null,
    ctx: SimulationContext
  ): void {
    const fingerprint = buildRequestFingerprint(envelope);
    const idemKey = envelope.meta?.idempotencyKey;
    const localNowUs = this.localClock.nowUs(ctx.virtualTimeUs);

    if (idemKey !== undefined && this.idempotencyCache) {
      const res = this.idempotencyCache.beginOrLookup({
        key: idemKey,
        fingerprint,
        attemptTag: envelope.meta?.attemptTag ?? envelope.requestId,
        waiterRequestId: envelope.requestId,
        waiterReplyToNodeId: envelope.replyToNodeId,
        localNowUs
      });

      if (res.status === "FINGERPRINT_CONFLICT") {
        this.monitor?.recordIdempotencyConflict();
        this.sendProducerReply(envelope, false, "IDEMPOTENCY_CONFLICT_409", undefined, causalEventId, ctx);
        return;
      }
      if (res.status === "REJECTED_IN_FLIGHT") {
        this.monitor?.recordIdempotentInFlight("REJECTED");
        this.sendProducerReply(envelope, false, "IDEMPOTENCY_IN_FLIGHT_409", undefined, causalEventId, ctx);
        return;
      }
      if (res.status === "COALESCED_IN_FLIGHT") {
        this.monitor?.recordIdempotentInFlight("COALESCED");
        return;
      }
      if (res.status === "CAPACITY_EXCEEDED") {
        this.sendProducerReply(envelope, false, "IDEMPOTENCY_CAPACITY_EXCEEDED", undefined, causalEventId, ctx);
        return;
      }
      if (res.status === "REPLAY_COMMITTED") {
        this.monitor?.recordIdempotentReplay();
        ctx.emitTrace({
          type: "IDEMPOTENT_REPLAY_SERVED",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: causalEventId,
          details: { idempotencyKey: idemKey }
        });
        this.sendProducerReply(
          envelope,
          true,
          undefined,
          { ...(res.cachedResponse as NetworkEnvelope["meta"]), idempotentReplay: true },
          causalEventId,
          ctx
        );
        return;
      }
    }

    if (this.durabilityMode === "DURABLE_LOG") {
      const ioEval = this.diskModel.evaluateIoOperation("WRITE", ctx.getPrng(`${this.id}:disk`));
      if (!ioEval.ok) {
        this.monitor?.recordDiskIoError();
        this.abortIdempotencyWithWaiters(envelope, fingerprint, "DISK_IO_ERROR", causalEventId, ctx);
        this.sendProducerReply(envelope, false, "DISK_IO_ERROR", undefined, causalEventId, ctx);
        ctx.emitTrace({
          type: "DISK_IO_ERROR",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: causalEventId,
          failureReason: "DISK_IO_ERROR"
        });
        return;
      }
      if (ioEval.extraDelayUs > 0) {
        this.monitor?.recordDiskSlowIo(ioEval.extraDelayUs);
        const opId = ctx.nextEntityId("mqdisk");
        const gen = this.generation;
        const timerId = ctx.schedule({
          timestampUs: addSimTimeUs(ctx.virtualTimeUs, ioEval.extraDelayUs),
          priority: EventPriority.COMPONENT_WORK,
          kind: MQ_DISK_ENQUEUE_DONE_EVENT,
          targetComponentId: this.id,
          causalParentEventId: causalEventId,
          payload: { opId, generation: gen }
        });
        this.pendingDiskOps.set(opId, { opId, generation: gen, timerId, envelope, fingerprint });
        return;
      }
    }

    this.finalizeEnqueueAdmission(envelope, fingerprint, causalEventId, ctx);
  }

  private handleDiskEnqueueDone(
    opId: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) return;
    const op = this.pendingDiskOps.get(opId);
    if (!op) return;
    this.pendingDiskOps.delete(opId);

    // Check failure mode again at fsync completion time!
    if (this.diskModel.getFailureMode() !== "NONE") {
      this.monitor?.recordDiskIoError();
      this.abortIdempotencyWithWaiters(op.envelope, op.fingerprint, "DISK_IO_ERROR", event.eventId, ctx);
      this.sendProducerReply(op.envelope, false, "DISK_IO_ERROR", undefined, event.eventId, ctx);
      ctx.emitTrace({
        type: "DISK_IO_ERROR",
        componentId: this.id,
        requestId: op.envelope.requestId,
        causalParentEventId: event.eventId,
        failureReason: "DISK_IO_ERROR"
      });
      return;
    }

    this.finalizeEnqueueAdmission(op.envelope, op.fingerprint, event.eventId, ctx);
  }

  private finalizeEnqueueAdmission(
    envelope: NetworkEnvelope,
    fingerprint: string,
    causalEventId: string | null,
    ctx: SimulationContext
  ): void {
    const localNowUs = this.localClock.nowUs(ctx.virtualTimeUs);

    if (this.readyQueue.length >= this.maxQueueDepth) {
      if (this.overflowPolicy === "REJECT_NEW") {
        this.monitor?.recordBrokerRejectedFull();
        this.abortIdempotencyWithWaiters(envelope, fingerprint, "QUEUE_FULL_503", causalEventId, ctx);
        this.sendProducerReply(envelope, false, "QUEUE_FULL_503", undefined, causalEventId, ctx);
        ctx.emitTrace({
          type: "QUEUE_FULL_503",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: causalEventId,
          failureReason: "QUEUE_FULL_503"
        });
        return;
      }

      if (this.overflowPolicy === "DEAD_LETTER_NEW") {
        const seq = this.nextQueueSeq++;
        const itemId = `${this.id}:msg-${String(seq)}`;
        const reason = this.appendToDlq(
          {
            queueSeq: seq,
            queueItemId: itemId,
            enqueuedAtCanonicalUs: ctx.virtualTimeUs,
            enqueuedAtLocalUs: localNowUs,
            producerEnvelope: envelope,
            deliveryCount: 0,
            awaitingProducerResponse: false
          },
          "QUEUE_OVERFLOW_DLQ",
          ctx
        );
        this.abortIdempotencyWithWaiters(envelope, fingerprint, reason, causalEventId, ctx);
        this.sendProducerReply(envelope, false, reason, { queueSeq: seq, queueItemId: itemId }, causalEventId, ctx);
        return;
      }

      // DROP_OLDEST: evict head item and move to DLQ / overflow audit
      const evicted = this.readyQueue.shift()!;
      this.monitor?.recordBrokerEvictedOverflow();
      ctx.emitTrace({
        type: "MQ_MESSAGE_EVICTED",
        componentId: this.id,
        requestId: evicted.producerEnvelope.requestId,
        causalParentEventId: causalEventId,
        failureReason: "OVERFLOW_EVICTED"
      });
      this.appendToDlq(evicted, "OVERFLOW_EVICTED", ctx);
      this.failPendingProducerOnTermination(evicted, "OVERFLOW_EVICTED", ctx);
    }

    const queueSeq = this.nextQueueSeq++;
    const queueItemId = `${this.id}:msg-${String(queueSeq)}`;
    const item: QueuedMessageItem = {
      queueSeq,
      queueItemId,
      enqueuedAtCanonicalUs: ctx.virtualTimeUs,
      enqueuedAtLocalUs: localNowUs,
      producerEnvelope: envelope,
      deliveryCount: 0,
      awaitingProducerResponse: this.producerAckMode === "ON_CONSUMER_ACK"
    };

    this.readyQueue.push(item);
    this.monitor?.recordBrokerAccepted();
    this.updateBackpressureFlag(ctx);
    this.reportMetrics(ctx);

    ctx.emitTrace({
      type: "MQ_MESSAGE_ENQUEUED",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId: causalEventId,
      details: {
        queueSeq,
        queueItemId,
        queueDepth: this.readyQueue.length,
        producerAckMode: this.producerAckMode
      }
    });

    if (this.producerAckMode === "ON_ENQUEUE") {
      const ackMeta: NetworkEnvelope["meta"] = {
        ...envelope.meta,
        queueSeq,
        queueItemId,
        enqueuedAtLocalUs: localNowUs
      };
      this.commitIdempotencyWithWaiters(envelope, fingerprint, ackMeta, localNowUs, causalEventId, ctx);
      this.sendProducerReply(envelope, true, undefined, ackMeta, causalEventId, ctx);
    }

    this.dispatchReadyDeliveries(ctx);
  }

  private dispatchReadyDeliveries(ctx: SimulationContext): void {
    while (
      this.availability === "HEALTHY" &&
      this.inFlightDeliveries.size < this.maxInFlightDeliveries &&
      this.readyQueue.length > 0
    ) {
      const item = this.readyQueue.shift()!;
      const localNowUs = this.localClock.nowUs(ctx.virtualTimeUs);

      if (this.messageTtlUs !== undefined && localNowUs - item.enqueuedAtLocalUs >= this.messageTtlUs) {
        const reason = this.appendToDlq(item, "TTL_EXPIRED", ctx);
        this.failPendingProducerOnTermination(item, reason, ctx);
        continue;
      }

      // D-12b: DURABLE_LOG crash recovery requeues previously dispatched items; enforce maxDeliveries before redelivery.
      if (item.deliveryCount >= this.maxDeliveries) {
        const reason = this.appendToDlq(item, "MAX_DELIVERIES_EXCEEDED", ctx);
        this.failPendingProducerOnTermination(item, reason, ctx);
        continue;
      }

      const consumerId = this.consumerIds[this.consumerRrCursor % this.consumerIds.length]!;
      this.consumerRrCursor = (this.consumerRrCursor + 1) % this.consumerIds.length;
      item.deliveryCount += 1;
      const deliveryAttemptId = `${item.queueItemId}:d-${String(item.deliveryCount)}:s-${String(this.nextDeliverySeq++)}`;
      this.monitor?.recordConsumerDeliveryDispatched();

      const deliveryEnvelope: NetworkEnvelope = {
        messageId: ctx.nextEntityId("msg"),
        kind: "MQ_DELIVER",
        requestId: item.producerEnvelope.requestId,
        operation: item.producerEnvelope.operation,
        sourceNodeId: this.id,
        targetNodeId: consumerId,
        replyToNodeId: this.id,
        correlationTag: deliveryAttemptId,
        meta: {
          ...item.producerEnvelope.meta,
          queueSeq: item.queueSeq,
          queueItemId: item.queueItemId,
          deliveryAttempt: item.deliveryCount,
          deliveryAttemptId,
          enqueuedAtLocalUs: item.enqueuedAtLocalUs,
          senderLocalTimeUs: localNowUs
        },
        causalParentEventId: ctx.currentEventId
      };

      ctx.emitTrace({
        type: "MQ_DELIVERY_DISPATCHED",
        componentId: this.id,
        targetId: consumerId,
        requestId: item.producerEnvelope.requestId,
        causalParentEventId: ctx.currentEventId,
        details: {
          queueItemId: item.queueItemId,
          deliveryAttemptId,
          deliveryAttempt: item.deliveryCount,
          deliveryGuarantee: this.deliveryGuarantee
        }
      });

      sendOverLink(ctx, this.links, deliveryEnvelope);

      if (this.deliveryGuarantee === "AT_MOST_ONCE" && !item.awaitingProducerResponse) {
        continue;
      }

      const leaseDeadlineLocalUs = localNowUs + this.ackTimeoutUs;
      const resolved = this.localClock.canonicalTimeForLocalDeadline(leaseDeadlineLocalUs, ctx.virtualTimeUs);
      const ackTimeoutEventId = ctx.schedule({
        timestampUs: resolved.canonicalUs,
        priority: EventPriority.COMPONENT_WORK,
        kind: MQ_LEASE_TIMEOUT_EVENT,
        targetComponentId: this.id,
        causalParentEventId: ctx.currentEventId,
        payload: {
          queueItemId: item.queueItemId,
          deliveryAttemptId,
          generation: this.generation
        }
      });

      this.inFlightDeliveries.set(item.queueItemId, {
        item,
        consumerId,
        deliveryAttemptId,
        dispatchedAtCanonicalUs: ctx.virtualTimeUs,
        leaseDeadlineLocalUs,
        ackTimeoutEventId
      });
    }

    this.updateBackpressureFlag(ctx);
    this.reportMetrics(ctx);
  }

  private handleConsumerAckOrNack(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    const queueItemId = envelope.meta?.queueItemId;
    const entry = queueItemId ? this.inFlightDeliveries.get(queueItemId) : undefined;
    const receivedAttemptId = envelope.meta?.deliveryAttemptId ?? envelope.correlationTag;
    if (
      !entry ||
      envelope.correlationTag !== entry.deliveryAttemptId ||
      receivedAttemptId !== entry.deliveryAttemptId
    ) {
      this.monitor?.recordBrokerStaleAckIgnored();
      ctx.emitTrace({
        type: "MQ_STALE_ACK_IGNORED",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId: event.eventId,
        details: {
          receivedCorrelationTag: envelope.correlationTag,
          expectedCorrelationTag: entry?.deliveryAttemptId
        }
      });
      return;
    }

    ctx.cancel(entry.ackTimeoutEventId);
    this.inFlightDeliveries.delete(queueItemId!);

    if (envelope.kind === "MQ_ACK" && envelope.ok !== false) {
      this.monitor?.recordConsumerExecution(true);

      // Durable settlement requires disk persistence under DURABLE_LOG!
      if (this.durabilityMode === "DURABLE_LOG") {
        const settleIo = this.diskModel.evaluateIoOperation("WRITE", ctx.getPrng(`${this.id}:disk`));
        if (!settleIo.ok) {
          this.monitor?.recordDiskIoError();
          ctx.emitTrace({
            type: "MQ_SETTLEMENT_DISK_ERROR",
            componentId: this.id,
            requestId: envelope.requestId,
            causalParentEventId: event.eventId,
            failureReason: "DISK_IO_ERROR",
            details: { queueItemId, deliveryAttemptId: entry.deliveryAttemptId }
          });
          // Broker could not durably record ACK retirement -> item stays eligible for AT_LEAST_ONCE redelivery!
          this.handleDeliveryFailure(entry.item, "DISK_IO_ERROR", event.eventId, ctx);
          return;
        }
        if (settleIo.extraDelayUs > 0) {
          // D-12e: Schedule durable ACK settlement after slow disk I/O delay and re-check disk health on completion.
          this.monitor?.recordDiskSlowIo(settleIo.extraDelayUs);
          const opId = ctx.nextEntityId("mqackdisk");
          const gen = this.generation;
          const timerId = ctx.schedule({
            timestampUs: addSimTimeUs(ctx.virtualTimeUs, settleIo.extraDelayUs),
            priority: EventPriority.COMPONENT_WORK,
            kind: MQ_DISK_ACK_DONE_EVENT,
            targetComponentId: this.id,
            causalParentEventId: event.eventId,
            payload: { opId, generation: gen }
          });
          this.pendingDiskAckOps.set(opId, {
            opId,
            generation: gen,
            timerId,
            item: entry.item,
            envelope,
            consumerId: entry.consumerId,
            deliveryAttemptId: entry.deliveryAttemptId
          });
          this.reportMetrics(ctx);
          return;
        }
      }

      this.finalizeConsumerAck(entry.item, envelope, entry.consumerId, entry.deliveryAttemptId, event.eventId, ctx);
      return;
    }

    // Explicit MQ_NACK from consumer
    this.monitor?.recordConsumerExecution(false);
    this.handleDeliveryFailure(entry.item, envelope.failureReason ?? "CONSUMER_NACK", event.eventId, ctx);
  }

  private handleDiskAckDone(
    opId: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) return;
    const op = this.pendingDiskAckOps.get(opId);
    if (!op) return;
    this.pendingDiskAckOps.delete(opId);

    if (this.diskModel.getFailureMode() !== "NONE") {
      this.monitor?.recordDiskIoError();
      ctx.emitTrace({
        type: "MQ_SETTLEMENT_DISK_ERROR",
        componentId: this.id,
        requestId: op.envelope.requestId,
        causalParentEventId: event.eventId,
        failureReason: "DISK_IO_ERROR",
        details: { queueItemId: op.item.queueItemId, deliveryAttemptId: op.deliveryAttemptId }
      });
      this.handleDeliveryFailure(op.item, "DISK_IO_ERROR", event.eventId, ctx);
      return;
    }

    this.finalizeConsumerAck(op.item, op.envelope, op.consumerId, op.deliveryAttemptId, event.eventId, ctx);
  }

  private finalizeConsumerAck(
    item: QueuedMessageItem,
    envelope: NetworkEnvelope,
    consumerId: string,
    deliveryAttemptId: string,
    causalEventId: string,
    ctx: SimulationContext
  ): void {
    ctx.emitTrace({
      type: "MQ_MESSAGE_ACKED",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId: causalEventId,
      details: {
        queueItemId: item.queueItemId,
        deliveryAttemptId,
        consumerId
      }
    });

    if (item.awaitingProducerResponse) {
      item.awaitingProducerResponse = false;
      const fp = buildRequestFingerprint(item.producerEnvelope);
      const ackMeta: NetworkEnvelope["meta"] = {
        ...envelope.meta,
        queueSeq: item.queueSeq,
        queueItemId: item.queueItemId,
        deliveryAttempt: item.deliveryCount
      };
      this.commitIdempotencyWithWaiters(
        item.producerEnvelope,
        fp,
        ackMeta,
        this.localClock.nowUs(ctx.virtualTimeUs),
        causalEventId,
        ctx
      );
      this.sendProducerReply(item.producerEnvelope, true, undefined, ackMeta, causalEventId, ctx);
    }
    this.dispatchReadyDeliveries(ctx);
  }

  private handleLeaseTimeout(
    queueItemId: string,
    deliveryAttemptId: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) return;
    const entry = this.inFlightDeliveries.get(queueItemId);
    if (!entry || entry.deliveryAttemptId !== deliveryAttemptId) return;

    this.inFlightDeliveries.delete(queueItemId);
    const canonicalElapsed = ctx.virtualTimeUs - entry.dispatchedAtCanonicalUs;
    const isPremature = canonicalElapsed < this.ackTimeoutUs;
    if (isPremature) {
      this.monitor?.recordClockSkewAnomaly();
      ctx.emitTrace({
        type: "MQ_LEASE_EXPIRED_PREMATURELY",
        componentId: this.id,
        requestId: entry.item.producerEnvelope.requestId,
        causalParentEventId: event.eventId,
        details: {
          queueItemId,
          deliveryAttemptId,
          canonicalElapsedUs: canonicalElapsed,
          ackTimeoutUs: this.ackTimeoutUs,
          localClockOffsetMs: this.localClock.getOffsetMs()
        }
      });
    } else {
      ctx.emitTrace({
        type: "MQ_ACK_LEASE_TIMED_OUT",
        componentId: this.id,
        requestId: entry.item.producerEnvelope.requestId,
        causalParentEventId: event.eventId,
        details: { queueItemId, deliveryAttemptId }
      });
    }

    this.handleDeliveryFailure(entry.item, "FAILED_TIMEOUT", event.eventId, ctx);
  }

  private handleDeliveryFailure(
    item: QueuedMessageItem,
    failureReason: string,
    causalEventId: string,
    ctx: SimulationContext
  ): void {
    const canRedeliver =
      this.deliveryGuarantee === "AT_LEAST_ONCE" && item.deliveryCount < this.maxDeliveries;

    if (!canRedeliver) {
      const dlqReason =
        failureReason === "DISK_IO_ERROR"
          ? "DISK_IO_ERROR"
          : this.deliveryGuarantee === "AT_LEAST_ONCE"
            ? "MAX_DELIVERIES_EXCEEDED"
            : failureReason;
      const finalReason = this.appendToDlq(item, dlqReason, ctx);
      this.failPendingProducerOnTermination(item, finalReason, ctx);
      this.dispatchReadyDeliveries(ctx);
      return;
    }

    if (this.redeliveryDelayUs <= 0) {
      this.readyQueue.push(item);
      this.dispatchReadyDeliveries(ctx);
      return;
    }

    const gen = this.generation;
    const timerId = ctx.schedule({
      timestampUs: addSimTimeUs(ctx.virtualTimeUs, this.redeliveryDelayUs),
      priority: EventPriority.COMPONENT_WORK,
      kind: MQ_REDELIVERY_READY_EVENT,
      targetComponentId: this.id,
      causalParentEventId: causalEventId,
      payload: { queueItemId: item.queueItemId, generation: gen }
    });
    this.redeliveryWaiters.set(item.queueItemId, {
      item,
      timer: { queueItemId: item.queueItemId, timerId }
    });
    this.reportMetrics(ctx);
  }

  private handleRedeliveryReady(
    queueItemId: string,
    generation: number,
    _event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) return;
    const waiter = this.redeliveryWaiters.get(queueItemId);
    if (!waiter) return;
    this.redeliveryWaiters.delete(queueItemId);
    this.readyQueue.push(waiter.item);
    this.dispatchReadyDeliveries(ctx);
  }

  private appendToDlq(item: QueuedMessageItem, reason: string, ctx: SimulationContext): string {
    if (this.maxDlqDepth === 0) {
      this.dlqDroppedCount += 1;
      this.monitor?.recordDlqDroppedOrEvicted();
      return "DLQ_FULL_DROP";
    }
    if (this.dlq.length >= this.maxDlqDepth) {
      if (this.dlqRetentionPolicy === "REJECT_WHEN_FULL") {
        this.dlqDroppedCount += 1;
        this.monitor?.recordDlqDroppedOrEvicted();
        ctx.emitTrace({
          type: "DLQ_FULL_DROP",
          componentId: this.id,
          requestId: item.producerEnvelope.requestId,
          causalParentEventId: ctx.currentEventId,
          failureReason: "DLQ_FULL_DROP"
        });
        return "DLQ_FULL_DROP";
      }
      this.dlq.shift();
      this.dlqDroppedCount += 1;
      this.monitor?.recordDlqDroppedOrEvicted();
    }

    this.dlq.push({
      queueSeq: item.queueSeq,
      queueItemId: item.queueItemId,
      requestId: item.producerEnvelope.requestId,
      reason,
      deadLetteredAtUs: ctx.virtualTimeUs,
      deliveryCount: item.deliveryCount
    });
    this.monitor?.recordDlqMoved();
    ctx.emitTrace({
      type: "MQ_DLQ_MOVED",
      componentId: this.id,
      requestId: item.producerEnvelope.requestId,
      causalParentEventId: ctx.currentEventId,
      failureReason: reason,
      details: { queueItemId: item.queueItemId, dlqDepth: this.dlq.length, deliveryCount: item.deliveryCount }
    });
    return reason;
  }

  private updateBackpressureFlag(ctx: SimulationContext): void {
    const ratio = this.maxQueueDepth > 0 ? this.readyQueue.length / this.maxQueueDepth : 0;
    const next = ratio >= this.highWatermarkRatio;
    if (next !== this.backpressureActive) {
      this.backpressureActive = next;
      ctx.emitTrace({
        type: next ? "MQ_BACKPRESSURE_ACTIVE" : "MQ_BACKPRESSURE_CLEARED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        details: { queueDepth: this.readyQueue.length, maxQueueDepth: this.maxQueueDepth, ratio }
      });
    }
  }

  private rescheduleInFlightLeases(ctx: SimulationContext): void {
    if (this.inFlightDeliveries.size === 0 || this.availability === "CRASHED") return;
    const pendingTimers: PendingLocalTimer[] = [];
    for (const d of this.inFlightDeliveries.values()) {
      pendingTimers.push({
        timerId: d.item.queueItemId,
        currentEventId: d.ackTimeoutEventId,
        targetLocalUs: d.leaseDeadlineLocalUs
      });
    }
    const updated = this.localClock.recomputeLocalTimers(pendingTimers, ctx.virtualTimeUs);
    this.monitor?.recordClockSkewTimersRescheduled(updated.length);
    for (const u of updated) {
      const existing = this.inFlightDeliveries.get(u.timerId);
      if (!existing) continue;
      ctx.cancel(existing.ackTimeoutEventId);
      const nextEventId = ctx.schedule({
        timestampUs: u.nextCanonicalFireUs,
        priority: EventPriority.COMPONENT_WORK,
        kind: MQ_LEASE_TIMEOUT_EVENT,
        targetComponentId: this.id,
        causalParentEventId: ctx.currentEventId,
        payload: {
          queueItemId: existing.item.queueItemId,
          deliveryAttemptId: existing.deliveryAttemptId,
          generation: this.generation
        }
      });
      this.inFlightDeliveries.set(existing.item.queueItemId, {
        ...existing,
        ackTimeoutEventId: nextEventId
      });
    }
  }

  private commitIdempotencyWithWaiters(
    envelope: NetworkEnvelope,
    fingerprint: string,
    responseMeta: NetworkEnvelope["meta"],
    localNowUs: number,
    causalEventId: string | null,
    ctx: SimulationContext
  ): void {
    const key = envelope.meta?.idempotencyKey;
    if (!key || !this.idempotencyCache) return;
    if (!this.idempotencyCache.hasReservation(key, fingerprint)) {
      return;
    }
    const waiters = this.idempotencyCache.commit(key, fingerprint, responseMeta, localNowUs);
    for (const w of waiters) {
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: producerReplyKind(envelope.kind),
        requestId: w.waiterRequestId,
        operation: envelope.operation,
        sourceNodeId: this.id,
        targetNodeId: w.replyToNodeId ?? envelope.replyToNodeId,
        replyToNodeId: this.id,
        correlationTag: w.attemptTag,
        ok: true,
        meta: { ...responseMeta, idempotentReplay: true },
        causalParentEventId: causalEventId
      });
    }
  }

  private abortIdempotencyWithWaiters(
    envelope: NetworkEnvelope,
    fingerprint: string,
    failureReason: string,
    causalEventId: string | null,
    ctx: SimulationContext
  ): void {
    const key = envelope.meta?.idempotencyKey;
    if (!key || !this.idempotencyCache) return;
    const waiters = this.idempotencyCache.abortInFlight(key, fingerprint);
    for (const w of waiters) {
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: producerReplyKind(envelope.kind),
        requestId: w.waiterRequestId,
        operation: envelope.operation,
        sourceNodeId: this.id,
        targetNodeId: w.replyToNodeId ?? envelope.replyToNodeId,
        replyToNodeId: this.id,
        correlationTag: w.attemptTag,
        ok: false,
        failureReason,
        causalParentEventId: causalEventId
      });
    }
  }

  private failPendingProducerOnTermination(
    item: QueuedMessageItem,
    failureReason: string,
    ctx: SimulationContext
  ): void {
    if (!item.awaitingProducerResponse) return;
    item.awaitingProducerResponse = false;
    const fp = buildRequestFingerprint(item.producerEnvelope);
    this.abortIdempotencyWithWaiters(item.producerEnvelope, fp, failureReason, ctx.currentEventId, ctx);
    this.sendProducerReply(item.producerEnvelope, false, failureReason, undefined, ctx.currentEventId, ctx);
  }

  private sendProducerReply(
    req: NetworkEnvelope,
    ok: boolean,
    failureReason: string | undefined,
    meta: NetworkEnvelope["meta"] | undefined,
    causalEventId: string | null,
    ctx: SimulationContext
  ): void {
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: producerReplyKind(req.kind),
      requestId: req.requestId,
      operation: req.operation,
      sourceNodeId: this.id,
      targetNodeId: req.replyToNodeId,
      replyToNodeId: this.id,
      correlationTag: req.correlationTag,
      ok,
      failureReason,
      ...(meta !== undefined ? { meta: deepCloneJson(meta) } : {}),
      causalParentEventId: causalEventId
    });
  }

  private cancelAllTimers(ctx: SimulationContext): void {
    for (const d of this.inFlightDeliveries.values()) ctx.cancel(d.ackTimeoutEventId);
    for (const op of this.pendingDiskOps.values()) ctx.cancel(op.timerId);
    for (const ackOp of this.pendingDiskAckOps.values()) ctx.cancel(ackOp.timerId);
    for (const w of this.redeliveryWaiters.values()) ctx.cancel(w.timer.timerId);
    if (this.rateDrainEventId !== null) {
      ctx.cancel(this.rateDrainEventId);
      this.rateDrainEventId = null;
    }
  }

  private applyFault(payload: FaultDispatchPayload, ctx: SimulationContext): void {
    if (
      applyNodeResilienceFault(payload, ctx, {
        componentId: this.id,
        localClock: this.localClock,
        diskModel: this.diskModel,
        monitor: this.monitor,
        onClockUpdated: (c) => this.rescheduleInFlightLeases(c)
      })
    ) {
      return;
    }

    if (payload.type === "NODE_CRASH" && this.availability !== "CRASHED") {
      this.availability = "CRASHED";
      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "CRASHED");
      this.cancelAllTimers(ctx);

      if (this.rateLimiter) {
        for (const dropped of this.rateLimiter.clearQueue()) {
          ctx.emitTrace({
            type: "REQUEST_LOST_IN_CRASH",
            componentId: this.id,
            requestId: dropped.requestId,
            causalParentEventId: ctx.currentEventId,
            failureReason: "NODE_CRASHED_DROP"
          });
        }
      }
      for (const op of this.pendingDiskOps.values()) {
        ctx.emitTrace({
          type: "OPERATION_ABORTED_CRASH",
          componentId: this.id,
          requestId: op.envelope.requestId,
          causalParentEventId: ctx.currentEventId,
          failureReason: "NODE_CRASHED_DROP"
        });
      }
      this.pendingDiskOps.clear();
      this.idempotencyCache?.onNodeCrash();

      if (this.durabilityMode === "IN_MEMORY") {
        const lostCount =
          this.readyQueue.length +
          this.inFlightDeliveries.size +
          this.pendingDiskAckOps.size +
          this.redeliveryWaiters.size;
        this.messagesLostOnCrash += lostCount;
        this.monitor?.recordQueueMessagesLostOnCrash(lostCount);
        this.readyQueue = [];
        this.inFlightDeliveries.clear();
        this.pendingDiskAckOps.clear();
        this.redeliveryWaiters.clear();
        this.dlq = [];
        this.backpressureActive = false;
      } else {
        // DURABLE_LOG recovers un-settled IN_FLIGHT, pending slow-disk ACKs, & redelivery items back to readyQueue in FIFO order
        const recovered: QueuedMessageItem[] = [];
        for (const d of this.inFlightDeliveries.values()) recovered.push(d.item);
        for (const ackOp of this.pendingDiskAckOps.values()) recovered.push(ackOp.item);
        for (const w of this.redeliveryWaiters.values()) recovered.push(w.item);
        recovered.sort((a, b) => a.queueSeq - b.queueSeq);
        this.inFlightDeliveries.clear();
        this.pendingDiskAckOps.clear();
        this.redeliveryWaiters.clear();
        this.readyQueue = [...recovered, ...this.readyQueue];
        if (this.idempotencyCache) {
          const localNowUs = this.localClock.nowUs(ctx.virtualTimeUs);
          for (const item of this.readyQueue) {
            const key = item.producerEnvelope.meta?.idempotencyKey;
            if (key !== undefined) {
              this.idempotencyCache.ensureInFlightAfterRecovery(
                key,
                buildRequestFingerprint(item.producerEnvelope),
                item.producerEnvelope.meta?.attemptTag ?? item.producerEnvelope.requestId,
                localNowUs
              );
            }
          }
        }
      }

      this.reportMetrics(ctx);
      ctx.emitTrace({
        type: "NODE_CRASHED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "HEALTHY" },
        stateAfter: {
          availability: "CRASHED",
          durabilityMode: this.durabilityMode,
          survivingQueueDepth: this.readyQueue.length,
          messagesLostOnCrash: this.messagesLostOnCrash
        },
        details: { faultId: payload.faultId }
      });
    } else if (payload.type === "NODE_RECOVER" && this.availability !== "HEALTHY") {
      this.availability = "HEALTHY";
      this.generation += 1;
      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "HEALTHY");
      this.updateBackpressureFlag(ctx);
      this.reportMetrics(ctx);
      ctx.emitTrace({
        type: "NODE_RECOVERED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "CRASHED" },
        stateAfter: { availability: "HEALTHY", generation: this.generation, readyQueue: this.readyQueue.length },
        details: { faultId: payload.faultId }
      });
      this.dispatchReadyDeliveries(ctx);
    }
  }

  private reportMetrics(ctx: SimulationContext): void {
    this.metricsSink?.recordComponentState(
      this.id,
      ctx.virtualTimeUs,
      this.inFlightDeliveries.size,
      this.maxInFlightDeliveries,
      this.readyQueue.length
    );
  }
}
