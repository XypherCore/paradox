import {
  EventPriority,
  MAX_VIRTUAL_TIME_US,
  ParadoxError,
  addSimTimeUs,
  assertSafeJsonStructure,
  deepCloneJson,
  msToUs,
  type RecordedCommand,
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
  TokenBucketRateLimiter,
  applyNodeResilienceFault,
  type DiskIoFaultSnapshot,
  type IdempotencyCacheConfig,
  type IdempotencyCacheSnapshot,
  type LocalClockSnapshot,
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
  type ReplicationEnvelopeMeta,
  type SimulationMetricsSink
} from "./messages.js";

export interface DatabaseOptions {
  readonly id: string;
  readonly readLatencyMs: number;
  readonly writeLatencyMs: number;
  readonly latencyJitterMs?: number | undefined;
  readonly maxConnections: number;
  readonly maxQueueDepth: number;
  readonly rateLimiter?: TokenBucketConfig | undefined;
  readonly idempotency?: IdempotencyCacheConfig | undefined;
  readonly resilienceMonitor?: ResilienceMonitor | undefined;
  readonly links: LinkDirectory;
  readonly metricsSink?: SimulationMetricsSink | undefined;
}

export interface ActiveDbOp {
  opKey?: string | undefined;
  requestId: string;
  generation: number;
  timerId: string;
  envelope: NetworkEnvelope;
  idempotencyKey?: string | undefined;
  idempotencyFingerprint?: string | undefined;
}

export interface DatabaseSerializedSnapshot {
  availability: "HEALTHY" | "CRASHED";
  generation: number;
  activeOps: ActiveDbOp[];
  queue: NetworkEnvelope[];
  rateLimiter?: TokenBucketSnapshot<NetworkEnvelope>;
  rateDrainEventId?: string | null;
  idempotencyCache?: IdempotencyCacheSnapshot;
  coalescedWaiters?: readonly (readonly [string, readonly NetworkEnvelope[]])[];
  queuedIdemRequestIds?: readonly string[];
  localClock?: LocalClockSnapshot;
  diskModel?: DiskIoFaultSnapshot;
  pendingCommandRestoreIds?: string[];
}

const DB_OP_DONE_EVENT = "paradox.db.op_done" as const;
const DB_RATE_DRAIN_EVENT = "paradox.db.rate_drain" as const;

function buildDbFingerprint(envelope: NetworkEnvelope): string {
  const key = envelope.meta?.key ?? "k1";
  const val = envelope.meta?.value ?? "";
  return `${envelope.operation}:${key}:${val}`;
}

function buildDbReplyKind(reqEnvelope: NetworkEnvelope, ok: boolean): MessageKind {
  if (reqEnvelope.kind === "MQ_DELIVER") {
    return ok ? "MQ_ACK" : "MQ_NACK";
  }
  return "DB_RESPONSE";
}

function buildDbReplyMeta(
  reqEnvelope: NetworkEnvelope,
  extraMeta: ReplicationEnvelopeMeta | undefined
): ReplicationEnvelopeMeta | undefined {
  if (reqEnvelope.kind === "MQ_DELIVER") {
    const mqMeta: ReplicationEnvelopeMeta = {
      ...(extraMeta ?? {}),
      ...(reqEnvelope.meta?.queueItemId !== undefined
        ? { queueItemId: reqEnvelope.meta.queueItemId }
        : {}),
      ...(reqEnvelope.meta?.deliveryAttemptId !== undefined
        ? { deliveryAttemptId: reqEnvelope.meta.deliveryAttemptId }
        : {})
    };
    return Object.keys(mqMeta).length > 0 ? mqMeta : undefined;
  }
  return extraMeta !== undefined ? deepCloneJson(extraMeta) : undefined;
}

/**
 * Abstract single-node request-processing store (explicitly does not model commercial DB internals).
 */
export class DatabaseComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "database";

  private readLatencyUs: number;
  private writeLatencyUs: number;
  private jitterUs: number;
  private maxConnections: number;
  private maxQueueDepth: number;
  private readonly links: LinkDirectory;
  private readonly metricsSink: SimulationMetricsSink | undefined;
  private readonly resilienceMonitor: ResilienceMonitor | undefined;

  private rateLimiter: TokenBucketRateLimiter<NetworkEnvelope> | undefined;
  private rateDrainEventId: string | null = null;
  private idempotencyCache: BoundedIdempotencyCache | undefined;
  private readonly coalescedWaiters = new Map<string, NetworkEnvelope[]>();
  private readonly queuedIdemRequestIds = new Set<string>();
  private localClock: LocalClockModel | undefined;
  private diskModel: DiskIoFaultModel | undefined;
  private localClockUsed = false;
  private diskModelUsed = false;

  private availability: "HEALTHY" | "CRASHED" = "HEALTHY";
  private generation = 1;
  private readonly activeOps = new Map<string, ActiveDbOp>();
  private queue: NetworkEnvelope[] = [];
  private readonly pendingCommandRestoreIds = new Set<string>();

  public constructor(options: DatabaseOptions) {
    this.id = options.id;
    this.readLatencyUs = msToUs(options.readLatencyMs);
    this.writeLatencyUs = msToUs(options.writeLatencyMs);
    this.jitterUs = options.latencyJitterMs !== undefined ? msToUs(options.latencyJitterMs) : 0;
    this.maxConnections = options.maxConnections;
    this.maxQueueDepth = options.maxQueueDepth;
    this.links = options.links;
    this.metricsSink = options.metricsSink;
    this.resilienceMonitor = options.resilienceMonitor;
    if (options.rateLimiter) {
      this.rateLimiter = new TokenBucketRateLimiter<NetworkEnvelope>(options.rateLimiter);
    }
    if (options.idempotency) {
      this.idempotencyCache = new BoundedIdempotencyCache(options.idempotency);
    }
  }

  private ensureLocalClock(): LocalClockModel {
    if (!this.localClock) {
      this.localClock = new LocalClockModel();
    }
    return this.localClock;
  }

  private ensureDiskModel(): DiskIoFaultModel {
    if (!this.diskModel) {
      this.diskModel = new DiskIoFaultModel();
    }
    return this.diskModel;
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
    if (event.kind === DB_OP_DONE_EVENT) {
      const payload = event.payload as { opKey?: string; requestId: string; generation: number };
      this.handleOpDone(payload.opKey ?? payload.requestId, payload.generation, event, ctx);
      return;
    }
    if (event.kind === DB_RATE_DRAIN_EVENT) {
      this.handleRateDrainEvent(event, ctx);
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
      kind: "database",
      availability: this.availability,
      activeSlots: this.activeOps.size,
      maxSlots: this.maxConnections,
      queueDepth: this.queue.length,
      maxQueueDepth: this.maxQueueDepth,
      extra: {
        generation: this.generation,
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
        ...(this.localClockUsed && this.localClock ? { clockOffsetMs: this.localClock.getOffsetMs() } : {}),
        ...(this.diskModelUsed && this.diskModel
          ? {
              diskFailureMode: this.diskModel.getFailureMode(),
              diskSlowActive: this.diskModel.isSlowActive()
            }
          : {})
      }
    };
  }

  public getPendingTimerEventIds(): readonly string[] {
    const ids = [...this.activeOps.values()].map((op) => op.timerId);
    if (this.rateDrainEventId !== null) {
      ids.push(this.rateDrainEventId);
    }
    for (const restoreId of this.pendingCommandRestoreIds) {
      ids.push(restoreId);
    }
    return ids;
  }

  public snapshot(): DatabaseSerializedSnapshot {
    const snap: DatabaseSerializedSnapshot = {
      availability: this.availability,
      generation: this.generation,
      activeOps: [...this.activeOps.values()]
        .sort((a, b) => (a.opKey ?? a.requestId).localeCompare(b.opKey ?? b.requestId))
        .map((op) => deepCloneJson(op)),
      queue: this.queue.map((env) => deepCloneJson(env))
    };
    if (this.rateLimiter) {
      snap.rateLimiter = this.rateLimiter.snapshot();
      snap.rateDrainEventId = this.rateDrainEventId;
    }
    if (this.idempotencyCache) {
      snap.idempotencyCache = this.idempotencyCache.snapshot();
      snap.coalescedWaiters = [...this.coalescedWaiters.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, waiters]) => [k, waiters.map((w) => deepCloneJson(w))] as const);
      if (this.queuedIdemRequestIds.size > 0) {
        snap.queuedIdemRequestIds = [...this.queuedIdemRequestIds].sort();
      }
    }
    if (this.localClockUsed && this.localClock) {
      snap.localClock = this.localClock.snapshot();
    }
    if (this.diskModelUsed && this.diskModel) {
      snap.diskModel = this.diskModel.snapshot();
    }
    if (this.pendingCommandRestoreIds.size > 0) {
      snap.pendingCommandRestoreIds = [...this.pendingCommandRestoreIds].sort();
    }
    return snap;
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid Database snapshot for ${this.id}`);
    }
    const s = state as Partial<DatabaseSerializedSnapshot>;
    if (
      (s.availability !== "HEALTHY" && s.availability !== "CRASHED") ||
      !Number.isSafeInteger(s.generation) ||
      (s.generation as number) < 1 ||
      !Array.isArray(s.activeOps) ||
      !Array.isArray(s.queue)
    ) {
      throw new ParadoxError("INVALID_STATE", `Malformed Database snapshot fields for ${this.id}`);
    }

    const nextOps = new Map<string, ActiveDbOp>();
    for (const raw of s.activeOps) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParadoxError("INVALID_STATE", `Malformed activeOp in Database snapshot for ${this.id}`);
      }
      const op = deepCloneJson(raw) as Partial<ActiveDbOp>;
      if (
        typeof op.requestId !== "string" ||
        op.requestId.length === 0 ||
        !Number.isSafeInteger(op.generation) ||
        (op.generation as number) < 1 ||
        typeof op.timerId !== "string" ||
        op.timerId.length === 0
      ) {
        throw new ParadoxError("INVALID_STATE", `Invalid activeOp fields in Database snapshot for ${this.id}`);
      }
      const envelope = cloneAndValidateEnvelope(op.envelope, this.id);
      const restoreKey = op.opKey ?? op.requestId;
      nextOps.set(restoreKey, {
        ...(op as ActiveDbOp),
        envelope
      });
    }

    const nextQueue = s.queue.map((raw) => cloneAndValidateEnvelope(raw, this.id));

    this.availability = s.availability;
    this.generation = s.generation as number;
    this.activeOps.clear();
    for (const [k, v] of nextOps) {
      this.activeOps.set(k, v);
    }
    this.queue = nextQueue;
    if (s.rateLimiter !== undefined) {
      if (!this.rateLimiter) {
        this.rateLimiter = new TokenBucketRateLimiter<NetworkEnvelope>(s.rateLimiter.config);
      }
      this.rateLimiter.restore(s.rateLimiter);
    } else {
      this.rateLimiter = undefined;
    }
    this.rateDrainEventId = s.rateDrainEventId ?? null;
    if (s.idempotencyCache !== undefined) {
      if (!this.idempotencyCache) {
        this.idempotencyCache = new BoundedIdempotencyCache(s.idempotencyCache.config);
      }
      this.idempotencyCache.restore(s.idempotencyCache);
    } else {
      this.idempotencyCache = undefined;
    }
    this.coalescedWaiters.clear();
    if (s.coalescedWaiters !== undefined) {
      const pairs: readonly unknown[] = s.coalescedWaiters;
      for (const rawPair of pairs) {
        if (!Array.isArray(rawPair) || rawPair.length !== 2) {
          throw new ParadoxError("INVALID_STATE", `Invalid coalescedWaiters in Database snapshot for ${this.id}`);
        }
        const key = (rawPair as readonly unknown[])[0];
        const rawWaiters = (rawPair as readonly unknown[])[1];
        if (typeof key !== "string" || !Array.isArray(rawWaiters)) {
          throw new ParadoxError("INVALID_STATE", `Invalid coalescedWaiters tuple in Database snapshot for ${this.id}`);
        }
        const rawList: readonly unknown[] = rawWaiters;
        this.coalescedWaiters.set(
          key,
          rawList.map((w) => cloneAndValidateEnvelope(w, this.id))
        );
      }
    }
    this.queuedIdemRequestIds.clear();
    if (s.queuedIdemRequestIds !== undefined) {
      for (const reqId of s.queuedIdemRequestIds) {
        if (typeof reqId === "string") this.queuedIdemRequestIds.add(reqId);
      }
    }
    if (s.localClock !== undefined) {
      this.localClockUsed = true;
      this.ensureLocalClock().restore(s.localClock);
    } else {
      this.localClock = undefined;
      this.localClockUsed = false;
    }
    if (s.diskModel !== undefined) {
      this.diskModelUsed = true;
      this.ensureDiskModel().restore(s.diskModel);
    } else {
      this.diskModel = undefined;
      this.diskModelUsed = false;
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

  public reconfigureResilience(
    patch: {
      readonly rateLimiter?: TokenBucketConfig | undefined;
      readonly idempotency?: IdempotencyCacheConfig | undefined;
    },
    ctx: SimulationContext
  ): void {
    if (patch.rateLimiter !== undefined) {
      if (!this.rateLimiter) {
        this.rateLimiter = new TokenBucketRateLimiter<NetworkEnvelope>(patch.rateLimiter);
      } else {
        this.rateLimiter.updatePolicy(patch.rateLimiter, ctx.virtualTimeUs);
      }
      this.scheduleNextRateDrainIfNeeded(ctx);
    }
    if (patch.idempotency !== undefined) {
      if (!this.idempotencyCache) {
        this.idempotencyCache = new BoundedIdempotencyCache(patch.idempotency);
      } else {
        this.idempotencyCache.updateConfig(patch.idempotency);
      }
    }
  }

  public isIdle(): boolean {
    return this.activeOps.size === 0 && this.queue.length === 0;
  }

  /**
   * Scales DB connections/queue depth: scale-up admits FIFO queue items; scale-down drains naturally.
   */
  public reconfigureCapacity(
    patch: { readonly maxConnections?: number | undefined; readonly maxQueueDepth?: number | undefined },
    ctx: SimulationContext
  ): void {
    if (patch.maxQueueDepth !== undefined) {
      this.maxQueueDepth = patch.maxQueueDepth;
    }
    if (patch.maxConnections !== undefined) {
      this.maxConnections = patch.maxConnections;
      while (this.availability === "HEALTHY" && this.activeOps.size < this.maxConnections && this.queue.length > 0) {
        const next = this.queue.shift()!;
        this.startOp(next, ctx.currentEventId, ctx);
      }
    }
    this.reportMetrics(ctx);
  }

  /**
   * Updates DB latency/jitter settings for subsequent operations.
   */
  public reconfigureProcessing(patch: {
    readonly readLatencyMs?: number | undefined;
    readonly writeLatencyMs?: number | undefined;
    readonly latencyJitterMs?: number | undefined;
  }): void {
    if (patch.readLatencyMs !== undefined) {
      this.readLatencyUs = msToUs(patch.readLatencyMs);
    }
    if (patch.writeLatencyMs !== undefined) {
      this.writeLatencyUs = msToUs(patch.writeLatencyMs);
    }
    if (patch.latencyJitterMs !== undefined) {
      this.jitterUs = msToUs(patch.latencyJitterMs);
    }
  }

  /**
   * Cancels active DB op timers, clears queue with causal removal trace events, and freezes component metrics.
   */
  public onRemoved(ctx: SimulationContext): void {
    this.drainActiveAndQueued("ENTITY_REMOVED", "BRANCH_MUTATION_ENTITY_REMOVED", "BRANCH_MUTATION_ENTITY_REMOVED", ctx);
    for (const restoreId of this.pendingCommandRestoreIds) {
      ctx.cancel(restoreId);
    }
    this.pendingCommandRestoreIds.clear();
    this.metricsSink?.markComponentRemoved?.(this.id, ctx.virtualTimeUs);
    ctx.emitTrace({
      type: "BRANCH_MUTATION_ENTITY_REMOVED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateAfter: { removed: true }
    });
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

    if (envelope.kind !== "DB_REQUEST" && envelope.kind !== "MQ_DELIVER") {
      return;
    }

    if (this.rateLimiter) {
      const res = this.rateLimiter.tryAcquireOrEnqueue(ctx.virtualTimeUs, envelope.requestId, envelope);
      this.resilienceMonitor?.recordRateLimitOutcome(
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
        this.sendOpReply(envelope, false, "RATE_LIMITED_429", undefined, event.eventId, ctx);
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

    this.admitDbRequest(envelope, event.eventId, event.causalParentEventId, ctx);
  }

  private scheduleNextRateDrainIfNeeded(ctx: SimulationContext): void {
    if (!this.rateLimiter || this.availability === "CRASHED") {
      return;
    }
    if (this.rateDrainEventId !== null) {
      ctx.cancel(this.rateDrainEventId);
      this.rateDrainEventId = null;
    }
    const head = this.rateLimiter.peekQueue()[0];
    if (!head) {
      return;
    }
    const waitUs = this.rateLimiter.waitTimeUsForTokens(head.costTokens, ctx.virtualTimeUs);
    const stepUs = Math.max(1, waitUs);
    if (ctx.virtualTimeUs >= MAX_VIRTUAL_TIME_US || stepUs > MAX_VIRTUAL_TIME_US - ctx.virtualTimeUs) {
      return;
    }
    const fireAtUs = addSimTimeUs(ctx.virtualTimeUs, stepUs);
    this.rateDrainEventId = ctx.schedule({
      timestampUs: fireAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: DB_RATE_DRAIN_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId
    });
  }

  private handleRateDrainEvent(event: SimulationEvent, ctx: SimulationContext): void {
    this.rateDrainEventId = null;
    if (!this.rateLimiter || this.availability === "CRASHED") {
      return;
    }
    while (this.availability === "HEALTHY") {
      const next = this.rateLimiter.tryDequeueReadyForExecution(ctx.virtualTimeUs);
      if (!next) {
        break;
      }
      this.admitDbRequest(next.payload, event.eventId, event.causalParentEventId, ctx);
    }
    this.scheduleNextRateDrainIfNeeded(ctx);
  }

  private sendOpReply(
    reqEnvelope: NetworkEnvelope,
    ok: boolean,
    failureReason: string | undefined,
    extraMeta: ReplicationEnvelopeMeta | undefined,
    causalEventId: string,
    ctx: SimulationContext
  ): void {
    const replyMeta = buildDbReplyMeta(reqEnvelope, extraMeta);
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: buildDbReplyKind(reqEnvelope, ok),
      requestId: reqEnvelope.requestId,
      operation: reqEnvelope.operation,
      sourceNodeId: this.id,
      targetNodeId: reqEnvelope.replyToNodeId,
      replyToNodeId: this.id,
      ...(reqEnvelope.correlationTag !== undefined ? { correlationTag: reqEnvelope.correlationTag } : {}),
      ok,
      failureReason,
      ...(replyMeta !== undefined ? { meta: replyMeta } : {}),
      causalParentEventId: causalEventId
    });
  }

  private admitDbRequest(
    envelope: NetworkEnvelope,
    eventId: string,
    causalParentEventId: string | null,
    ctx: SimulationContext
  ): void {
    let idemKey: string | undefined;
    let idemFingerprint: string | undefined;
    const rawKey = envelope.meta?.idempotencyKey;

    if (this.idempotencyCache && rawKey !== undefined) {
      const localNowUs = this.localClock ? this.localClock.nowUs(ctx.virtualTimeUs) : ctx.virtualTimeUs;
      const fp = buildDbFingerprint(envelope);
      const decision = this.idempotencyCache.beginOrLookup({
        key: rawKey,
        fingerprint: fp,
        attemptTag: envelope.correlationTag ?? envelope.messageId,
        waiterRequestId: envelope.requestId,
        localNowUs
      });

      if (decision.status === "REPLAY_COMMITTED") {
        this.resilienceMonitor?.recordIdempotentReplay();
        ctx.emitTrace({
          type: "IDEMPOTENCY_REPLAY_SERVED",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId,
          details: { idempotencyKey: rawKey }
        });
        this.sendOpReply(
          envelope,
          true,
          undefined,
          decision.cachedResponse as ReplicationEnvelopeMeta | undefined,
          eventId,
          ctx
        );
        return;
      }

      if (decision.status === "COALESCED_IN_FLIGHT") {
        const list = this.coalescedWaiters.get(rawKey) ?? [];
        list.push(deepCloneJson(envelope));
        this.coalescedWaiters.set(rawKey, list);
        this.resilienceMonitor?.recordIdempotentInFlight("COALESCED");
        ctx.emitTrace({
          type: "IDEMPOTENCY_IN_FLIGHT_COALESCED",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId,
          details: { idempotencyKey: rawKey, ownerAttemptTag: decision.ownerAttemptTag }
        });
        return;
      }

      if (decision.status === "REJECTED_IN_FLIGHT") {
        this.resilienceMonitor?.recordIdempotentInFlight("REJECTED");
        ctx.emitTrace({
          type: "IDEMPOTENCY_IN_FLIGHT_409",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId,
          failureReason: "IDEMPOTENCY_IN_FLIGHT_409",
          details: { idempotencyKey: rawKey }
        });
        this.sendOpReply(envelope, false, "IDEMPOTENCY_IN_FLIGHT_409", undefined, eventId, ctx);
        return;
      }

      if (decision.status === "FINGERPRINT_CONFLICT") {
        this.resilienceMonitor?.recordIdempotencyConflict();
        ctx.emitTrace({
          type: "IDEMPOTENCY_CONFLICT_409",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId,
          failureReason: "IDEMPOTENCY_CONFLICT_409",
          details: { idempotencyKey: rawKey }
        });
        this.sendOpReply(envelope, false, "IDEMPOTENCY_CONFLICT_409", undefined, eventId, ctx);
        return;
      }

      if (decision.status === "CAPACITY_EXCEEDED") {
        this.sendOpReply(envelope, false, "IDEMPOTENCY_CAPACITY_EXCEEDED", undefined, eventId, ctx);
        return;
      }

      if (decision.status === "ACQUIRED_NEW") {
        idemKey = rawKey;
        idemFingerprint = fp;
      }
    }

    if (this.activeOps.size < this.maxConnections) {
      this.startOp(envelope, eventId, ctx, idemKey, idemFingerprint);
      return;
    }

    if (this.queue.length < this.maxQueueDepth) {
      if (idemKey !== undefined) {
        this.queuedIdemRequestIds.add(envelope.requestId);
      }
      this.queue.push(envelope);
      this.reportMetrics(ctx);
      ctx.emitTrace({
        type: "DB_QUERY_QUEUED",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId,
        stateAfter: { queueDepth: this.queue.length, activeConnections: this.activeOps.size }
      });
      return;
    }

    if (this.idempotencyCache && idemKey !== undefined && idemFingerprint !== undefined) {
      this.idempotencyCache.abortInFlight(idemKey, idemFingerprint);
      this.coalescedWaiters.delete(idemKey);
    }

    ctx.emitTrace({
      type: "DB_SATURATED_503",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId,
      failureReason: "DB_SATURATED_503",
      stateAfter: { activeConnections: this.activeOps.size, queueDepth: this.queue.length }
    });

    this.sendOpReply(envelope, false, "DB_SATURATED_503", undefined, eventId, ctx);
  }

  private startOp(
    envelope: NetworkEnvelope,
    causalEventId: string | null,
    ctx: SimulationContext,
    explicitIdemKey?: string,
    explicitIdemFingerprint?: string
  ): void {
    const baseUs = envelope.operation === "READ" ? this.readLatencyUs : this.writeLatencyUs;
    const jitterDelta = this.jitterUs > 0 ? ctx.getPrng(this.id).nextInt(0, this.jitterUs + 1) : 0;
    let diskExtraUs = 0;
    if (this.diskModelUsed && this.diskModel) {
      const slowEval = this.diskModel.evaluateSlowDelay(envelope.operation, ctx.getPrng(`${this.id}:disk`));
      if (slowEval.slowed && slowEval.extraDelayUs > 0) {
        diskExtraUs = slowEval.extraDelayUs;
        this.resilienceMonitor?.recordDiskSlowIo(diskExtraUs);
      }
    }
    const doneAtUs = addSimTimeUs(ctx.virtualTimeUs, baseUs + jitterDelta + diskExtraUs);
    const currentGen = this.generation;

    const idemKey =
      explicitIdemKey ??
      (this.queuedIdemRequestIds.delete(envelope.requestId) ? envelope.meta?.idempotencyKey : undefined);
    const idemFp =
      explicitIdemFingerprint ??
      (idemKey !== undefined ? buildDbFingerprint(envelope) : undefined);

    const opKey =
      this.activeOps.has(envelope.requestId) || envelope.correlationTag !== undefined
        ? `${envelope.requestId}::${envelope.messageId}`
        : envelope.requestId;

    const timerId = ctx.schedule({
      timestampUs: doneAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: DB_OP_DONE_EVENT,
      targetComponentId: this.id,
      causalParentEventId: causalEventId,
      payload: {
        requestId: envelope.requestId,
        generation: currentGen,
        ...(opKey !== envelope.requestId ? { opKey } : {})
      }
    });

    this.activeOps.set(opKey, {
      ...(opKey !== envelope.requestId ? { opKey } : {}),
      requestId: envelope.requestId,
      generation: currentGen,
      timerId,
      envelope,
      ...(idemKey !== undefined ? { idempotencyKey: idemKey } : {}),
      ...(idemFp !== undefined ? { idempotencyFingerprint: idemFp } : {})
    });
    this.reportMetrics(ctx);

    ctx.emitTrace({
      type: "DB_OP_STARTED",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId: ctx.currentCausalParentEventId,
      details: {
        operation: envelope.operation,
        activeConnections: this.activeOps.size,
        ...(diskExtraUs > 0 ? { diskSlowAddedUs: diskExtraUs } : {})
      }
    });
  }

  private handleOpDone(
    opKey: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) {
      return;
    }
    const op = this.activeOps.get(opKey);
    if (!op) {
      return;
    }
    this.activeOps.delete(opKey);
    const requestId = op.requestId;

    if (this.diskModelUsed && this.diskModel) {
      const commitEval = this.diskModel.evaluateFailure(op.envelope.operation);
      if (!commitEval.ok) {
        this.resilienceMonitor?.recordDiskIoError();
        if (this.idempotencyCache && op.idempotencyKey !== undefined && op.idempotencyFingerprint !== undefined) {
          this.idempotencyCache.abortInFlight(op.idempotencyKey, op.idempotencyFingerprint);
        }
        const waiters =
          op.idempotencyKey !== undefined ? (this.coalescedWaiters.get(op.idempotencyKey) ?? []) : [];
        if (op.idempotencyKey !== undefined) {
          this.coalescedWaiters.delete(op.idempotencyKey);
        }

        ctx.emitTrace({
          type: "DISK_IO_ERROR",
          componentId: this.id,
          requestId,
          causalParentEventId: event.causalParentEventId,
          failureReason: "DISK_IO_ERROR",
          details: { operation: op.envelope.operation }
        });
        this.sendOpReply(op.envelope, false, "DISK_IO_ERROR", undefined, event.eventId, ctx);
        for (const w of waiters) {
          this.sendOpReply(w, false, "DISK_IO_ERROR", undefined, event.eventId, ctx);
        }

        if (this.queue.length > 0 && this.availability === "HEALTHY" && this.activeOps.size < this.maxConnections) {
          const next = this.queue.shift()!;
          this.startOp(next, event.eventId, ctx);
        } else {
          this.reportMetrics(ctx);
        }
        return;
      }
    }

    if (this.idempotencyCache && op.idempotencyKey !== undefined && op.idempotencyFingerprint !== undefined) {
      const localNowUs = this.localClock ? this.localClock.nowUs(ctx.virtualTimeUs) : ctx.virtualTimeUs;
      const cachedMeta: ReplicationEnvelopeMeta = {
        ...(op.envelope.meta?.key !== undefined ? { key: op.envelope.meta.key } : {}),
        ...(op.envelope.meta?.value !== undefined ? { value: op.envelope.meta.value } : {})
      };
      this.idempotencyCache.commit(op.idempotencyKey, op.idempotencyFingerprint, cachedMeta, localNowUs);
      const waiters = this.coalescedWaiters.get(op.idempotencyKey) ?? [];
      this.coalescedWaiters.delete(op.idempotencyKey);
      for (const w of waiters) {
        this.sendOpReply(w, true, undefined, cachedMeta, event.eventId, ctx);
      }
    }

    if (op.envelope.operation === "WRITE") {
      this.resilienceMonitor?.recordCommittedLogicalMutation(op.envelope.requestId);
    }

    this.sendOpReply(op.envelope, true, undefined, undefined, event.eventId, ctx);

    if (this.queue.length > 0 && this.availability === "HEALTHY" && this.activeOps.size < this.maxConnections) {
      const next = this.queue.shift()!;
      this.startOp(next, event.eventId, ctx);
    } else {
      this.reportMetrics(ctx);
    }
  }

  private drainActiveAndQueued(
    reason: string,
    activeTraceType: string,
    queuedTraceType: string,
    ctx: SimulationContext
  ): void {
    for (const op of this.activeOps.values()) {
      ctx.cancel(op.timerId);
      if (this.idempotencyCache && reason === "ENTITY_REMOVED" && op.idempotencyKey && op.idempotencyFingerprint) {
        this.idempotencyCache.abortInFlight(op.idempotencyKey, op.idempotencyFingerprint);
      }
      ctx.emitTrace({
        type: activeTraceType,
        componentId: this.id,
        requestId: op.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.activeOps.clear();
    if (this.rateDrainEventId !== null) {
      ctx.cancel(this.rateDrainEventId);
      this.rateDrainEventId = null;
    }
    if (this.rateLimiter) {
      for (const dropped of this.rateLimiter.clearQueue()) {
        ctx.emitTrace({
          type: queuedTraceType,
          componentId: this.id,
          requestId: dropped.requestId,
          causalParentEventId: ctx.currentEventId,
          failureReason: reason
        });
      }
    }

    for (const queued of this.queue) {
      if (this.idempotencyCache && reason === "ENTITY_REMOVED" && queued.meta?.idempotencyKey !== undefined) {
        this.idempotencyCache.abortInFlight(queued.meta.idempotencyKey, buildDbFingerprint(queued));
      }
      ctx.emitTrace({
        type: queuedTraceType,
        componentId: this.id,
        requestId: queued.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.queue = [];
    for (const list of this.coalescedWaiters.values()) {
      for (const w of list) {
        ctx.emitTrace({
          type: queuedTraceType,
          componentId: this.id,
          requestId: w.requestId,
          causalParentEventId: ctx.currentEventId,
          failureReason: reason
        });
      }
    }
    this.coalescedWaiters.clear();
    this.queuedIdemRequestIds.clear();
    this.reportMetrics(ctx);
  }

  private applyFault(payload: FaultDispatchPayload, ctx: SimulationContext): void {
    if (payload.type === "CLOCK_SKEW" || payload.type === "CLOCK_SKEW_RESET") {
      this.localClockUsed = true;
    } else if (
      payload.type === "DISK_SLOW_IO" ||
      payload.type === "DISK_SLOW_IO_RESTORE" ||
      payload.type === "DISK_FAILURE" ||
      payload.type === "DISK_RECOVER"
    ) {
      this.diskModelUsed = true;
    }

    if (
      applyNodeResilienceFault(payload, ctx, {
        componentId: this.id,
        localClock: this.localClockUsed ? this.ensureLocalClock() : undefined,
        diskModel: this.diskModelUsed ? this.ensureDiskModel() : undefined,
        monitor: this.resilienceMonitor
      })
    ) {
      return;
    }

    if (payload.type === "NODE_CRASH" && this.availability !== "CRASHED") {
      this.availability = "CRASHED";
      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "CRASHED");
      this.drainActiveAndQueued("NODE_CRASHED_DROP", "OPERATION_ABORTED_CRASH", "REQUEST_LOST_IN_CRASH", ctx);
      this.idempotencyCache?.onNodeCrash();

      ctx.emitTrace({
        type: "NODE_CRASHED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "HEALTHY" },
        stateAfter: { availability: "CRASHED" },
        details: { faultId: payload.faultId }
      });
    } else if (payload.type === "NODE_RECOVER" && this.availability !== "HEALTHY") {
      this.availability = "HEALTHY";
      this.generation += 1;
      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "HEALTHY");
      this.reportMetrics(ctx);
      ctx.emitTrace({
        type: "NODE_RECOVERED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "CRASHED" },
        stateAfter: { availability: "HEALTHY", generation: this.generation },
        details: { faultId: payload.faultId }
      });
    }
  }

  private reportMetrics(ctx: SimulationContext): void {
    this.metricsSink?.recordComponentState(
      this.id,
      ctx.virtualTimeUs,
      this.activeOps.size,
      this.maxConnections,
      this.queue.length
    );
  }
}
