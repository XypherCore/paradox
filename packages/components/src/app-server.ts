import {
  EventPriority,
  MAX_VIRTUAL_TIME_US,
  ParadoxError,
  addSimTimeUs,
  assertSafeJsonStructure,
  deepCloneJson,
  fnv1a32,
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
  CircuitBreaker,
  DiskIoFaultModel,
  LocalClockModel,
  RetryBudgetTracker,
  TokenBucketRateLimiter,
  applyNodeResilienceFault,
  evaluateRetryDecision,
  validateRetryPolicyConfig,
  type CircuitBreakerConfig,
  type CircuitBreakerSnapshot,
  type DiskIoFaultSnapshot,
  type LocalClockSnapshot,
  type ResilienceMonitor,
  type RetryBudgetSnapshot,
  type RetryPolicyConfig,
  type TokenBucketConfig,
  type TokenBucketSnapshot
} from "@paradox/resilience";
import {
  NODE_DELIVERY_EVENT_KIND,
  cloneAndValidateEnvelope,
  selectConsensusRedirectPeer,
  sendOverLink,
  type LinkDirectory,
  type MessageKind,
  type NetworkEnvelope,
  type NodeTelemetrySnapshot,
  type ReplicationEnvelopeMeta,
  type SimulationMetricsSink
} from "./messages.js";

export type AppReadRoutingPolicy =
  | "PRIMARY_ONLY"
  | "REPLICAS_ROUND_ROBIN"
  | "PRIMARY_AND_REPLICAS_RR"
  | "SESSION_STICKY_REPLICA";

export interface ApplicationServerOptions {
  readonly id: string;
  readonly serviceTimeMs: number;
  readonly serviceJitterMs?: number | undefined;
  readonly maxConcurrency: number;
  readonly maxQueueDepth: number;
  readonly downstreamTargetId?: string | undefined;
  readonly downstreamTimeoutMs?: number | undefined;
  readonly downstreamWriteTargetId?: string | undefined;
  readonly downstreamReadTargets?: readonly string[] | undefined;
  readonly downstreamConsensusTargets?: readonly string[] | undefined;
  readonly raftReadConsistency?: "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ" | undefined;
  readonly readRoutingPolicy?: AppReadRoutingPolicy | undefined;
  readonly rateLimiter?: TokenBucketConfig | undefined;
  readonly downstreamCircuitBreaker?: CircuitBreakerConfig | undefined;
  readonly downstreamRetryPolicy?: RetryPolicyConfig | undefined;
  readonly attachIdempotencyKey?: boolean | undefined;
  readonly downstreamQueueTarget?: boolean | undefined;
  readonly resilienceMonitor?: ResilienceMonitor | undefined;
  readonly links: LinkDirectory;
  readonly metricsSink?: SimulationMetricsSink | undefined;
}

export interface ActiveWorkerSlot {
  slotKey?: string | undefined;
  requestId: string;
  phase: "LOCAL_WORK" | "AWAITING_DB";
  generation: number;
  workTimerId?: string | undefined;
  downstreamTimeoutId?: string | undefined;
  envelope: NetworkEnvelope;
  downstreamAttempt?: number | undefined;
  activeDownstreamTag?: string | null | undefined;
  downstreamProbeGenerations?: Record<string, number> | undefined;
  downstreamRetryTimerId?: string | null | undefined;
  prevDownstreamBackoffUs?: number | undefined;
  downstreamIdempotencyKey?: string | undefined;
  downstreamDeadlineUs?: SimTimeUs | undefined;
  lastDownstreamTargetId?: string | undefined;
  consensusRedirectCount?: number | undefined;
}

export interface AppServerSerializedSnapshot {
  availability: "HEALTHY" | "CRASHED";
  generation: number;
  activeSlots: ActiveWorkerSlot[];
  queue: NetworkEnvelope[];
  readRrCursor?: number;
  activeConsensusLeaderHint?: string | null;
  consensusCursor?: number;
  attachIdempotencyKey?: boolean;
  downstreamQueueTarget?: boolean;
  rateLimiter?: TokenBucketSnapshot<NetworkEnvelope>;
  rateDrainEventId?: string | null;
  downstreamCircuitBreaker?: CircuitBreakerSnapshot;
  downstreamCooldownEventId?: string | null;
  downstreamRetryPolicy?: RetryPolicyConfig;
  downstreamRetryBudget?: RetryBudgetSnapshot;
  localClock?: LocalClockSnapshot;
  diskModel?: DiskIoFaultSnapshot;
  pendingCommandRestoreIds?: string[];
}

const APP_LOCAL_DONE_EVENT = "paradox.app.local_done" as const;
const APP_DOWNSTREAM_TIMEOUT_EVENT = "paradox.app.downstream_timeout" as const;
const APP_DOWNSTREAM_RETRY_EVENT = "paradox.app.downstream_retry" as const;
const APP_RATE_DRAIN_EVENT = "paradox.app.rate_drain" as const;
const APP_CB_COOLDOWN_EVENT = "paradox.app.cb_cooldown" as const;

function buildAppReplyKind(requestEnvelope: NetworkEnvelope, ok: boolean): MessageKind {
  if (requestEnvelope.kind === "MQ_DELIVER") {
    return ok ? "MQ_ACK" : "MQ_NACK";
  }
  return "CLIENT_RESPONSE";
}

function buildAppReplyMeta(
  requestEnvelope: NetworkEnvelope,
  responseMeta: ReplicationEnvelopeMeta | undefined
): ReplicationEnvelopeMeta | undefined {
  if (requestEnvelope.kind === "MQ_DELIVER") {
    const mqMeta: ReplicationEnvelopeMeta = {
      ...(responseMeta ?? {}),
      ...(requestEnvelope.meta?.queueItemId !== undefined
        ? { queueItemId: requestEnvelope.meta.queueItemId }
        : {}),
      ...(requestEnvelope.meta?.deliveryAttemptId !== undefined
        ? { deliveryAttemptId: requestEnvelope.meta.deliveryAttemptId }
        : {})
    };
    return Object.keys(mqMeta).length > 0 ? mqMeta : undefined;
  }
  return responseMeta !== undefined ? deepCloneJson(responseMeta) : undefined;
}

/**
 * Stateful request processor with worker pool, bounded FIFO queue, downstream blocking, and generation-guarded recovery.
 */
export class ApplicationServerComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "app_server";

  private serviceTimeUs: number;
  private serviceJitterUs: number;
  private maxConcurrency: number;
  private maxQueueDepth: number;
  private downstreamTargetId: string | undefined;
  private downstreamTimeoutUs: number | undefined;
  private downstreamWriteTargetId: string | undefined;
  private downstreamReadTargets: string[];
  private readonly downstreamConsensusTargets: string[];
  private readonly raftReadConsistency: "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ" | undefined;
  private readRoutingPolicy: AppReadRoutingPolicy;
  private activeConsensusLeaderHint: string | null = null;
  private consensusCursor = 0;
  private readonly links: LinkDirectory;
  private readonly metricsSink: SimulationMetricsSink | undefined;
  private readonly resilienceMonitor: ResilienceMonitor | undefined;

  private rateLimiter: TokenBucketRateLimiter<NetworkEnvelope> | undefined;
  private rateDrainEventId: string | null = null;
  private downstreamCircuitBreaker: CircuitBreaker | undefined;
  private downstreamCooldownEventId: string | null = null;
  private rawDownstreamRetryPolicy: RetryPolicyConfig | undefined;
  private validatedDownstreamRetryPolicy: ReturnType<typeof validateRetryPolicyConfig> | undefined;
  private downstreamRetryBudget: RetryBudgetTracker | undefined;
  private attachIdempotencyKey: boolean;
  private downstreamQueueTarget: boolean;
  private localClock: LocalClockModel | undefined;
  private diskModel: DiskIoFaultModel | undefined;
  private localClockUsed = false;
  private diskModelUsed = false;

  private availability: "HEALTHY" | "CRASHED" = "HEALTHY";
  private generation = 1;
  private readRrCursor = 0;
  private readonly activeSlots = new Map<string, ActiveWorkerSlot>();
  private queue: NetworkEnvelope[] = [];
  private readonly pendingCommandRestoreIds = new Set<string>();

  public constructor(options: ApplicationServerOptions) {
    this.id = options.id;
    this.serviceTimeUs = msToUs(options.serviceTimeMs);
    this.serviceJitterUs = options.serviceJitterMs !== undefined ? msToUs(options.serviceJitterMs) : 0;
    this.maxConcurrency = options.maxConcurrency;
    this.maxQueueDepth = options.maxQueueDepth;
    this.downstreamTargetId = options.downstreamTargetId;
    this.downstreamTimeoutUs =
      options.downstreamTimeoutMs !== undefined ? msToUs(options.downstreamTimeoutMs) : undefined;
    this.downstreamWriteTargetId = options.downstreamWriteTargetId;
    this.downstreamReadTargets = options.downstreamReadTargets ? [...options.downstreamReadTargets] : [];
    this.downstreamConsensusTargets = options.downstreamConsensusTargets ? [...options.downstreamConsensusTargets] : [];
    this.raftReadConsistency = options.raftReadConsistency;
    this.readRoutingPolicy = options.readRoutingPolicy ?? "PRIMARY_ONLY";
    this.links = options.links;
    this.metricsSink = options.metricsSink;
    this.resilienceMonitor = options.resilienceMonitor;
    this.attachIdempotencyKey = options.attachIdempotencyKey ?? false;
    this.downstreamQueueTarget = options.downstreamQueueTarget ?? false;
    if (options.rateLimiter) {
      this.rateLimiter = new TokenBucketRateLimiter<NetworkEnvelope>(options.rateLimiter);
    }
    if (options.downstreamCircuitBreaker) {
      this.downstreamCircuitBreaker = new CircuitBreaker(options.downstreamCircuitBreaker);
    }
    if (options.downstreamRetryPolicy) {
      this.rawDownstreamRetryPolicy = deepCloneJson(options.downstreamRetryPolicy);
      this.validatedDownstreamRetryPolicy = validateRetryPolicyConfig(options.downstreamRetryPolicy);
      this.downstreamRetryBudget = new RetryBudgetTracker(options.downstreamRetryPolicy.retryBudget);
    }
  }

  private hasDownstreamResilience(): boolean {
    return (
      this.downstreamCircuitBreaker !== undefined ||
      this.validatedDownstreamRetryPolicy !== undefined ||
      this.attachIdempotencyKey
    );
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
    if (event.kind === APP_LOCAL_DONE_EVENT) {
      const payload = event.payload as { slotKey?: string; requestId: string; generation: number };
      this.handleLocalDone(payload.slotKey ?? payload.requestId, payload.generation, event, ctx);
      return;
    }
    if (event.kind === APP_DOWNSTREAM_TIMEOUT_EVENT) {
      const payload = event.payload as {
        slotKey?: string;
        requestId: string;
        generation: number;
        attemptNumber?: number;
      };
      this.handleDownstreamTimeout(
        payload.slotKey ?? payload.requestId,
        payload.generation,
        payload.attemptNumber,
        event,
        ctx
      );
      return;
    }
    if (event.kind === APP_DOWNSTREAM_RETRY_EVENT) {
      const payload = event.payload as {
        slotKey?: string;
        requestId: string;
        generation: number;
        expectedAttempt: number;
      };
      this.handleDownstreamRetryFire(
        payload.slotKey ?? payload.requestId,
        payload.generation,
        payload.expectedAttempt,
        event,
        ctx
      );
      return;
    }
    if (event.kind === APP_RATE_DRAIN_EVENT) {
      this.handleRateDrainEvent(event, ctx);
      return;
    }
    if (event.kind === APP_CB_COOLDOWN_EVENT) {
      const payload = event.payload as { expectedGeneration: number };
      this.handleCbCooldownEvent(payload.expectedGeneration, ctx);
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
      kind: "app_server",
      availability: this.availability,
      activeSlots: this.activeSlots.size,
      maxSlots: this.maxConcurrency,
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
        ...(this.downstreamCircuitBreaker
          ? {
              circuitBreakerState: this.downstreamCircuitBreaker.getState(),
              circuitBreakerGeneration: this.downstreamCircuitBreaker.getGeneration(),
              circuitBreakerFailureRate: this.downstreamCircuitBreaker.getFailureRate(),
              circuitBreakerRejections: this.downstreamCircuitBreaker.getRejectionsCount()
            }
          : {}),
        ...(this.localClockUsed && this.localClock ? { clockOffsetMs: this.localClock.getOffsetMs() } : {})
      }
    };
  }

  public getPendingTimerEventIds(): readonly string[] {
    const ids: string[] = [];
    if (this.rateDrainEventId !== null) ids.push(this.rateDrainEventId);
    if (this.downstreamCooldownEventId !== null) ids.push(this.downstreamCooldownEventId);
    for (const slot of this.activeSlots.values()) {
      if (slot.workTimerId !== undefined) ids.push(slot.workTimerId);
      if (slot.downstreamTimeoutId !== undefined) ids.push(slot.downstreamTimeoutId);
      if (slot.downstreamRetryTimerId !== undefined && slot.downstreamRetryTimerId !== null) {
        ids.push(slot.downstreamRetryTimerId);
      }
    }
    for (const restoreId of this.pendingCommandRestoreIds) {
      ids.push(restoreId);
    }
    return ids;
  }

  public snapshot(): AppServerSerializedSnapshot {
    const snap: AppServerSerializedSnapshot = {
      availability: this.availability,
      generation: this.generation,
      activeSlots: [...this.activeSlots.values()]
        .sort((a, b) => (a.slotKey ?? a.requestId).localeCompare(b.slotKey ?? b.requestId))
        .map((slot) => deepCloneJson(slot)),
      queue: this.queue.map((env) => deepCloneJson(env))
    };
    if (this.downstreamWriteTargetId !== undefined || this.downstreamReadTargets.length > 0) {
      snap.readRrCursor = this.readRrCursor;
    }
    if (this.downstreamConsensusTargets.length > 0) {
      snap.activeConsensusLeaderHint = this.activeConsensusLeaderHint;
      snap.consensusCursor = this.consensusCursor;
    }
    if (this.rateLimiter) {
      snap.rateLimiter = this.rateLimiter.snapshot();
      snap.rateDrainEventId = this.rateDrainEventId;
    }
    if (this.downstreamCircuitBreaker) {
      snap.downstreamCircuitBreaker = this.downstreamCircuitBreaker.snapshot();
      snap.downstreamCooldownEventId = this.downstreamCooldownEventId;
    }
    if (this.rawDownstreamRetryPolicy) {
      snap.downstreamRetryPolicy = deepCloneJson(this.rawDownstreamRetryPolicy);
    }
    if (this.downstreamRetryBudget) {
      snap.downstreamRetryBudget = this.downstreamRetryBudget.snapshot();
    }
    if (this.attachIdempotencyKey) {
      snap.attachIdempotencyKey = true;
    }
    if (this.downstreamQueueTarget) {
      snap.downstreamQueueTarget = true;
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
      throw new ParadoxError("INVALID_STATE", `Invalid ApplicationServer snapshot for ${this.id}`);
    }
    const s = state as Partial<AppServerSerializedSnapshot>;
    if (
      (s.availability !== "HEALTHY" && s.availability !== "CRASHED") ||
      !Number.isSafeInteger(s.generation) ||
      (s.generation as number) < 1 ||
      !Array.isArray(s.activeSlots) ||
      !Array.isArray(s.queue)
    ) {
      throw new ParadoxError("INVALID_STATE", `Malformed ApplicationServer snapshot fields for ${this.id}`);
    }

    const nextSlots = new Map<string, ActiveWorkerSlot>();
    for (const raw of s.activeSlots) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParadoxError("INVALID_STATE", `Malformed activeSlot in ApplicationServer snapshot for ${this.id}`);
      }
      const slot = deepCloneJson(raw) as Partial<ActiveWorkerSlot>;
      if (
        typeof slot.requestId !== "string" ||
        slot.requestId.length === 0 ||
        (slot.phase !== "LOCAL_WORK" && slot.phase !== "AWAITING_DB") ||
        !Number.isSafeInteger(slot.generation) ||
        (slot.generation as number) < 1 ||
        (slot.workTimerId !== undefined && typeof slot.workTimerId !== "string") ||
        (slot.downstreamTimeoutId !== undefined && typeof slot.downstreamTimeoutId !== "string")
      ) {
        throw new ParadoxError("INVALID_STATE", `Invalid activeSlot fields in ApplicationServer snapshot for ${this.id}`);
      }
      const envelope = cloneAndValidateEnvelope(slot.envelope, this.id);
      const restoreKey = slot.slotKey ?? slot.requestId;
      nextSlots.set(restoreKey, {
        ...(slot as ActiveWorkerSlot),
        envelope
      });
    }

    const nextQueue = s.queue.map((raw) => cloneAndValidateEnvelope(raw, this.id));

    if (s.readRrCursor !== undefined && (!Number.isSafeInteger(s.readRrCursor) || s.readRrCursor < 0)) {
      throw new ParadoxError("INVALID_STATE", `Invalid readRrCursor in ApplicationServer snapshot for ${this.id}`);
    }

    this.availability = s.availability;
    this.generation = s.generation as number;
    this.readRrCursor = s.readRrCursor ?? 0;
    this.activeConsensusLeaderHint =
      typeof s.activeConsensusLeaderHint === "string" || s.activeConsensusLeaderHint === null
        ? s.activeConsensusLeaderHint
        : null;
    this.consensusCursor =
      typeof s.consensusCursor === "number" && Number.isSafeInteger(s.consensusCursor) && s.consensusCursor >= 0
        ? s.consensusCursor
        : 0;
    this.activeSlots.clear();
    for (const [k, v] of nextSlots) {
      this.activeSlots.set(k, v);
    }
    this.queue = nextQueue;
    this.attachIdempotencyKey = s.attachIdempotencyKey ?? false;
    this.downstreamQueueTarget = s.downstreamQueueTarget ?? false;
    if (s.rateLimiter !== undefined) {
      if (!this.rateLimiter) {
        this.rateLimiter = new TokenBucketRateLimiter<NetworkEnvelope>(s.rateLimiter.config);
      }
      this.rateLimiter.restore(s.rateLimiter);
    } else {
      this.rateLimiter = undefined;
    }
    this.rateDrainEventId = s.rateDrainEventId ?? null;
    if (s.downstreamCircuitBreaker !== undefined) {
      if (!this.downstreamCircuitBreaker) {
        this.downstreamCircuitBreaker = new CircuitBreaker({
          ...s.downstreamCircuitBreaker.config,
          consecutiveFailureThreshold: s.downstreamCircuitBreaker.config.consecutiveFailureThreshold ?? undefined
        });
      }
      this.downstreamCircuitBreaker.restore(s.downstreamCircuitBreaker);
    } else {
      this.downstreamCircuitBreaker = undefined;
    }
    this.downstreamCooldownEventId = s.downstreamCooldownEventId ?? null;
    if (s.downstreamRetryPolicy !== undefined) {
      this.rawDownstreamRetryPolicy = deepCloneJson(s.downstreamRetryPolicy);
      this.validatedDownstreamRetryPolicy = validateRetryPolicyConfig(s.downstreamRetryPolicy);
      if (!this.downstreamRetryBudget) {
        this.downstreamRetryBudget = new RetryBudgetTracker(s.downstreamRetryPolicy.retryBudget);
      }
    } else {
      this.rawDownstreamRetryPolicy = undefined;
      this.validatedDownstreamRetryPolicy = undefined;
    }
    if (s.downstreamRetryBudget !== undefined) {
      if (!this.downstreamRetryBudget) {
        this.downstreamRetryBudget = new RetryBudgetTracker(s.downstreamRetryPolicy?.retryBudget);
      }
      this.downstreamRetryBudget.restore(s.downstreamRetryBudget);
    } else if (s.downstreamRetryPolicy === undefined) {
      this.downstreamRetryBudget = undefined;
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
      readonly downstreamCircuitBreaker?: CircuitBreakerConfig | undefined;
      readonly downstreamRetryPolicy?: RetryPolicyConfig | undefined;
      readonly attachIdempotencyKey?: boolean | undefined;
      readonly downstreamQueueTarget?: boolean | undefined;
      readonly forceResetCircuitBreaker?: boolean | undefined;
    },
    ctx: SimulationContext
  ): void {
    if (patch.attachIdempotencyKey !== undefined) {
      this.attachIdempotencyKey = patch.attachIdempotencyKey;
    }
    if (patch.downstreamQueueTarget !== undefined) {
      this.downstreamQueueTarget = patch.downstreamQueueTarget;
    }
    if (patch.rateLimiter !== undefined) {
      if (!this.rateLimiter) {
        this.rateLimiter = new TokenBucketRateLimiter<NetworkEnvelope>(patch.rateLimiter);
      } else {
        this.rateLimiter.updatePolicy(patch.rateLimiter, ctx.virtualTimeUs);
      }
      this.scheduleNextRateDrainIfNeeded(ctx);
    }
    if (patch.downstreamCircuitBreaker !== undefined) {
      if (!this.downstreamCircuitBreaker) {
        this.downstreamCircuitBreaker = new CircuitBreaker(patch.downstreamCircuitBreaker);
      } else {
        this.downstreamCircuitBreaker.updateConfig(
          patch.downstreamCircuitBreaker,
          patch.forceResetCircuitBreaker ?? false
        );
      }
    }
    if (patch.downstreamRetryPolicy !== undefined) {
      this.rawDownstreamRetryPolicy = deepCloneJson(patch.downstreamRetryPolicy);
      this.validatedDownstreamRetryPolicy = validateRetryPolicyConfig(patch.downstreamRetryPolicy);
      if (!this.downstreamRetryBudget) {
        this.downstreamRetryBudget = new RetryBudgetTracker(patch.downstreamRetryPolicy.retryBudget);
      } else {
        this.downstreamRetryBudget.updateConfig(patch.downstreamRetryPolicy.retryBudget, ctx.virtualTimeUs);
      }
    }
  }

  public reconfigureReadSplit(patch: {
    readonly downstreamWriteTargetId?: string | undefined;
    readonly downstreamReadTargets?: readonly string[] | undefined;
    readonly readRoutingPolicy?: AppReadRoutingPolicy | undefined;
  }): void {
    if ("downstreamWriteTargetId" in patch) {
      this.downstreamWriteTargetId = patch.downstreamWriteTargetId;
    }
    if (patch.downstreamReadTargets !== undefined) {
      this.downstreamReadTargets = [...patch.downstreamReadTargets];
      this.readRrCursor = 0;
    }
    if (patch.readRoutingPolicy !== undefined) {
      this.readRoutingPolicy = patch.readRoutingPolicy;
    }
  }

  public isIdle(): boolean {
    return this.activeSlots.size === 0 && this.queue.length === 0;
  }

  /**
   * Scales concurrency/queue limits: scale-up admits FIFO queue items; scale-down drains active slots naturally.
   */
  public reconfigureCapacity(
    patch: { readonly maxConcurrency?: number | undefined; readonly maxQueueDepth?: number | undefined },
    ctx: SimulationContext
  ): void {
    if (patch.maxQueueDepth !== undefined) {
      this.maxQueueDepth = patch.maxQueueDepth;
    }
    if (patch.maxConcurrency !== undefined) {
      this.maxConcurrency = patch.maxConcurrency;
      while (this.availability === "HEALTHY" && this.activeSlots.size < this.maxConcurrency && this.queue.length > 0) {
        const nextEnvelope = this.queue.shift()!;
        this.startWorkerSlot(nextEnvelope, ctx.currentEventId, ctx);
      }
    }
    this.reportMetrics(ctx);
  }

  /**
   * Updates processing/downstream defaults for future invocations without invalidating active worker slots.
   */
  public reconfigureProcessing(patch: {
    readonly serviceTimeMs?: number | undefined;
    readonly serviceJitterMs?: number | undefined;
    readonly downstreamTargetId?: string | undefined;
    readonly hasDownstreamTargetId?: boolean | undefined;
    readonly downstreamTimeoutMs?: number | undefined;
    readonly hasDownstreamTimeoutMs?: boolean | undefined;
  }): void {
    if (patch.serviceTimeMs !== undefined) {
      this.serviceTimeUs = msToUs(patch.serviceTimeMs);
    }
    if (patch.serviceJitterMs !== undefined) {
      this.serviceJitterUs = msToUs(patch.serviceJitterMs);
    }
    if (patch.hasDownstreamTargetId) {
      this.downstreamTargetId = patch.downstreamTargetId;
    }
    if (patch.hasDownstreamTimeoutMs) {
      this.downstreamTimeoutUs =
        patch.downstreamTimeoutMs !== undefined ? msToUs(patch.downstreamTimeoutMs) : undefined;
    }
  }

  /**
   * Cancels internal timers, drains queued requests with removal trace events, and freezes component metrics.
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

    if (envelope.kind === "DB_RESPONSE" || envelope.kind === "MQ_ENQUEUE_ACK") {
      this.handleDatabaseResponse(envelope, event, ctx);
      return;
    }

    if (envelope.kind === "CLIENT_REQUEST" || envelope.kind === "MQ_DELIVER") {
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
          sendOverLink(ctx, this.links, {
            messageId: ctx.nextEntityId("msg"),
            kind: buildAppReplyKind(envelope, false),
            requestId: envelope.requestId,
            operation: envelope.operation,
            sourceNodeId: this.id,
            targetNodeId: envelope.replyToNodeId,
            replyToNodeId: this.id,
            ...(envelope.correlationTag !== undefined ? { correlationTag: envelope.correlationTag } : {}),
            ...(buildAppReplyMeta(envelope, undefined) !== undefined
              ? { meta: buildAppReplyMeta(envelope, undefined) }
              : {}),
            ok: false,
            failureReason: "RATE_LIMITED_429",
            causalParentEventId: event.eventId
          });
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

      this.admitIngressRequest(envelope, event.eventId, event.causalParentEventId, ctx);
    }
  }

  private admitIngressRequest(
    envelope: NetworkEnvelope,
    eventId: string,
    causalParentEventId: string | null,
    ctx: SimulationContext
  ): void {
    if (this.activeSlots.size < this.maxConcurrency) {
      this.startWorkerSlot(envelope, eventId, ctx);
      return;
    }

    if (this.queue.length < this.maxQueueDepth) {
      this.queue.push(envelope);
      this.reportMetrics(ctx);
      ctx.emitTrace({
        type: "REQUEST_QUEUED",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId,
        stateAfter: { queueDepth: this.queue.length, activeSlots: this.activeSlots.size }
      });
      return;
    }

    ctx.emitTrace({
      type: "QUEUE_FULL_503",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId,
      failureReason: "QUEUE_FULL_503",
      stateAfter: { queueDepth: this.queue.length, maxQueueDepth: this.maxQueueDepth }
    });

    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: buildAppReplyKind(envelope, false),
      requestId: envelope.requestId,
      operation: envelope.operation,
      sourceNodeId: this.id,
      targetNodeId: envelope.replyToNodeId,
      replyToNodeId: this.id,
      ...(envelope.correlationTag !== undefined ? { correlationTag: envelope.correlationTag } : {}),
      ...(buildAppReplyMeta(envelope, undefined) !== undefined
        ? { meta: buildAppReplyMeta(envelope, undefined) }
        : {}),
      ok: false,
      failureReason: "QUEUE_FULL_503",
      causalParentEventId: eventId
    });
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
      kind: APP_RATE_DRAIN_EVENT,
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
      this.admitIngressRequest(next.payload, event.eventId, event.causalParentEventId, ctx);
    }
    this.scheduleNextRateDrainIfNeeded(ctx);
  }

  private startWorkerSlot(envelope: NetworkEnvelope, causalEventId: string | null, ctx: SimulationContext): void {
    const jitterDelta =
      this.serviceJitterUs > 0 ? ctx.getPrng(this.id).nextInt(0, this.serviceJitterUs + 1) : 0;
    const doneAtUs = addSimTimeUs(ctx.virtualTimeUs, this.serviceTimeUs + jitterDelta);
    const currentGen = this.generation;
    const slotKey =
      this.activeSlots.has(envelope.requestId) || envelope.correlationTag !== undefined
        ? `${envelope.requestId}::${envelope.messageId}`
        : envelope.requestId;

    const timerId = ctx.schedule({
      timestampUs: doneAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: APP_LOCAL_DONE_EVENT,
      targetComponentId: this.id,
      causalParentEventId: causalEventId,
      payload: {
        requestId: envelope.requestId,
        generation: currentGen,
        ...(slotKey !== envelope.requestId ? { slotKey } : {})
      }
    });

    this.activeSlots.set(slotKey, {
      ...(slotKey !== envelope.requestId ? { slotKey } : {}),
      requestId: envelope.requestId,
      phase: "LOCAL_WORK",
      generation: currentGen,
      workTimerId: timerId,
      envelope
    });
    this.reportMetrics(ctx);

    ctx.emitTrace({
      type: "APP_PROCESSING_STARTED",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId: ctx.currentCausalParentEventId,
      stateAfter: { activeSlots: this.activeSlots.size, queueDepth: this.queue.length }
    });
  }

  private handleLocalDone(
    slotKey: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) {
      return;
    }
    const slot = this.activeSlots.get(slotKey);
    if (!slot) {
      return;
    }
    const requestId = slot.requestId;
    slot.workTimerId = undefined;

    const resolvedTargetId = this.selectDownstreamTarget(slot.envelope);
    if (resolvedTargetId !== undefined) {
      slot.phase = "AWAITING_DB";
      if (this.hasDownstreamResilience()) {
        if (this.attachIdempotencyKey && slot.envelope.operation === "WRITE") {
          slot.downstreamIdempotencyKey =
            slot.envelope.meta?.idempotencyKey ?? `${this.id}:${slot.requestId}:g${String(this.generation)}`;
        }
        slot.downstreamAttempt = 0;
        slot.downstreamProbeGenerations = {};
        slot.prevDownstreamBackoffUs = 0;
        slot.downstreamDeadlineUs =
          this.downstreamTimeoutUs !== undefined
            ? addSimTimeUs(ctx.virtualTimeUs, this.downstreamTimeoutUs)
            : MAX_VIRTUAL_TIME_US;
        this.dispatchDownstreamAttempt(slot, resolvedTargetId, event.eventId, ctx);
        return;
      }

      if (this.downstreamTimeoutUs !== undefined) {
        slot.downstreamTimeoutId = ctx.schedule({
          timestampUs: addSimTimeUs(ctx.virtualTimeUs, this.downstreamTimeoutUs),
          priority: EventPriority.COMPONENT_WORK,
          kind: APP_DOWNSTREAM_TIMEOUT_EVENT,
          targetComponentId: this.id,
          causalParentEventId: event.eventId,
          payload: {
            requestId,
            generation,
            ...(slot.slotKey !== undefined ? { slotKey: slot.slotKey } : {})
          }
        });
      }

      const outgoingTag =
        slot.slotKey !== undefined
          ? `${String(this.generation)}:${slot.slotKey}`
          : String(this.generation);

      const isQueueTarget =
        this.downstreamQueueTarget &&
        !(
          slot.envelope.operation === "READ" &&
          this.downstreamWriteTargetId !== undefined &&
          resolvedTargetId !== this.downstreamWriteTargetId &&
          this.downstreamReadTargets.includes(resolvedTargetId)
        );
      slot.lastDownstreamTargetId = resolvedTargetId;
      const forwardPayload =
        slot.envelope.protocolPayload !== undefined
          ? deepCloneJson(slot.envelope.protocolPayload)
          : slot.envelope.operation === "READ" && this.raftReadConsistency !== undefined
            ? { readConsistency: this.raftReadConsistency }
            : undefined;
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: isQueueTarget ? "MQ_ENQUEUE" : "DB_REQUEST",
        requestId,
        operation: slot.envelope.operation,
        sourceNodeId: this.id,
        targetNodeId: resolvedTargetId,
        replyToNodeId: this.id,
        correlationTag: outgoingTag,
        ...(slot.envelope.meta !== undefined ? { meta: deepCloneJson(slot.envelope.meta) } : {}),
        ...(forwardPayload !== undefined ? { protocolPayload: forwardPayload } : {}),
        causalParentEventId: event.eventId
      });
      return;
    }

    this.finishAndReleaseSlot(slot, true, undefined, undefined, event.eventId, ctx);
  }

  private scheduleDownstreamCooldownTimer(
    canonicalFireUs: SimTimeUs,
    expectedGeneration: number,
    ctx: SimulationContext
  ): void {
    if (this.downstreamCooldownEventId !== null) {
      ctx.cancel(this.downstreamCooldownEventId);
      this.downstreamCooldownEventId = null;
    }
    if (canonicalFireUs > MAX_VIRTUAL_TIME_US) {
      return;
    }
    this.downstreamCooldownEventId = ctx.schedule({
      timestampUs: canonicalFireUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: APP_CB_COOLDOWN_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId,
      payload: { expectedGeneration }
    });
  }

  private handleCbCooldownEvent(expectedGeneration: number, ctx: SimulationContext): void {
    this.downstreamCooldownEventId = null;
    if (!this.downstreamCircuitBreaker || this.availability === "CRASHED") {
      return;
    }
    const trans = this.downstreamCircuitBreaker.tryAdvanceCooldown(
      ctx.virtualTimeUs,
      expectedGeneration,
      this.localClock
    );
    if (trans) {
      this.resilienceMonitor?.recordCircuitBreakerTransition();
      ctx.emitTrace({
        type: "CIRCUIT_BREAKER_STATE_CHANGED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { state: trans.from },
        stateAfter: { state: trans.to, generation: trans.newGeneration }
      });
    }
  }

  private dispatchDownstreamAttempt(
    slot: ActiveWorkerSlot,
    targetNodeId: string,
    causalEventId: string,
    ctx: SimulationContext
  ): void {
    const attemptNumber = (slot.downstreamAttempt ?? 0) + 1;
    slot.downstreamAttempt = attemptNumber;
    const isRetry = attemptNumber > 1;
    if (!isRetry) {
      this.downstreamRetryBudget?.recordFirstAttempt(ctx.virtualTimeUs);
    }

    const slotKey = slot.slotKey ?? slot.requestId;
    const attemptTag = `${String(this.generation)}:${slotKey}#da${String(attemptNumber)}`;
    if (this.downstreamCircuitBreaker) {
      const permit = this.downstreamCircuitBreaker.evaluateDispatch(ctx.virtualTimeUs, this.localClock);
      if (!permit.allowed) {
        this.resilienceMonitor?.recordCircuitBreakerRejection();
        ctx.emitTrace({
          type: "CIRCUIT_BREAKER_REJECTED",
          componentId: this.id,
          requestId: slot.requestId,
          causalParentEventId: causalEventId,
          failureReason: permit.failureReason,
          details: { state: permit.state, generation: permit.currentGeneration, attemptNumber }
        });
        this.handleDownstreamAttemptFailure(
          slot,
          attemptNumber,
          permit.failureReason,
          false,
          causalEventId,
          ctx
        );
        return;
      }
      if (permit.transitioned) {
        this.resilienceMonitor?.recordCircuitBreakerTransition();
        if (this.downstreamCooldownEventId !== null) {
          ctx.cancel(this.downstreamCooldownEventId);
          this.downstreamCooldownEventId = null;
        }
        ctx.emitTrace({
          type: "CIRCUIT_BREAKER_STATE_CHANGED",
          componentId: this.id,
          requestId: slot.requestId,
          causalParentEventId: causalEventId,
          stateBefore: { state: permit.transitioned.from },
          stateAfter: { state: permit.transitioned.to, generation: permit.transitioned.newGeneration }
        });
      }
      slot.downstreamProbeGenerations = {
        ...(slot.downstreamProbeGenerations ?? {}),
        [attemptTag]: permit.probeGeneration
      };
    }

    slot.activeDownstreamTag = attemptTag;
    this.resilienceMonitor?.recordTransportAttempt(isRetry);

    const perAttemptTimeoutUs =
      this.validatedDownstreamRetryPolicy?.perAttemptTimeoutUs ?? this.downstreamTimeoutUs ?? null;
    const remainingDeadlineUs =
      slot.downstreamDeadlineUs !== undefined
        ? Math.max(0, slot.downstreamDeadlineUs - ctx.virtualTimeUs)
        : null;
    if (remainingDeadlineUs !== null && remainingDeadlineUs <= 0) {
      this.finishAndReleaseSlot(slot, false, "DOWNSTREAM_TIMEOUT_504", undefined, causalEventId, ctx);
      return;
    }
    const effectiveTimeoutUs =
      perAttemptTimeoutUs !== null
        ? remainingDeadlineUs !== null
          ? Math.min(perAttemptTimeoutUs, remainingDeadlineUs)
          : perAttemptTimeoutUs
        : remainingDeadlineUs;
    if (effectiveTimeoutUs !== null && ctx.virtualTimeUs + effectiveTimeoutUs <= MAX_VIRTUAL_TIME_US) {
      slot.downstreamTimeoutId = ctx.schedule({
        timestampUs: addSimTimeUs(ctx.virtualTimeUs, effectiveTimeoutUs),
        priority: EventPriority.COMPONENT_WORK,
        kind: APP_DOWNSTREAM_TIMEOUT_EVENT,
        targetComponentId: this.id,
        causalParentEventId: causalEventId,
        payload: {
          requestId: slot.requestId,
          generation: slot.generation,
          attemptNumber,
          ...(slot.slotKey !== undefined ? { slotKey: slot.slotKey } : {})
        }
      });
    }

    const baseMeta = slot.envelope.meta ? deepCloneJson(slot.envelope.meta) : undefined;
    const sendMeta: ReplicationEnvelopeMeta | undefined =
      slot.downstreamIdempotencyKey !== undefined
        ? {
            ...(baseMeta ?? { key: "k1", value: slot.requestId }),
            idempotencyKey: slot.downstreamIdempotencyKey
          }
        : baseMeta;

    slot.lastDownstreamTargetId = targetNodeId;
    const isQueueAttemptTarget =
      this.downstreamQueueTarget &&
      !(
        slot.envelope.operation === "READ" &&
        this.downstreamWriteTargetId !== undefined &&
        targetNodeId !== this.downstreamWriteTargetId &&
        this.downstreamReadTargets.includes(targetNodeId)
      );
    const forwardPayload =
      slot.envelope.protocolPayload !== undefined
        ? deepCloneJson(slot.envelope.protocolPayload)
        : slot.envelope.operation === "READ" && this.raftReadConsistency !== undefined
          ? { readConsistency: this.raftReadConsistency }
          : undefined;
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: isQueueAttemptTarget ? "MQ_ENQUEUE" : "DB_REQUEST",
      requestId: slot.requestId,
      operation: slot.envelope.operation,
      sourceNodeId: this.id,
      targetNodeId,
      replyToNodeId: this.id,
      correlationTag: attemptTag,
      ...(sendMeta !== undefined ? { meta: sendMeta } : {}),
      ...(forwardPayload !== undefined ? { protocolPayload: forwardPayload } : {}),
      causalParentEventId: causalEventId
    });
  }

  private recordDownstreamBreakerOutcome(
    ok: boolean,
    probeGeneration: number,
    failureReason: string | undefined,
    requestId: string,
    causalParentEventId: string | null,
    ctx: SimulationContext
  ): void {
    if (!this.downstreamCircuitBreaker) {
      return;
    }
    const outcome = this.downstreamCircuitBreaker.recordOutcome({
      ok,
      probeGeneration,
      canonicalNowUs: ctx.virtualTimeUs,
      localClock: this.localClock,
      failureReason
    });
    if (outcome.staleIgnored) {
      this.resilienceMonitor?.recordCircuitBreakerStaleOutcomeIgnored();
      ctx.emitTrace({
        type: "CIRCUIT_BREAKER_STALE_OUTCOME_IGNORED",
        componentId: this.id,
        requestId,
        causalParentEventId,
        details: {
          permitGeneration: outcome.permitGeneration,
          currentGeneration: outcome.currentGeneration,
          currentState: outcome.currentState
        }
      });
      return;
    }
    if (outcome.transitioned) {
      this.resilienceMonitor?.recordCircuitBreakerTransition();
      ctx.emitTrace({
        type: "CIRCUIT_BREAKER_STATE_CHANGED",
        componentId: this.id,
        requestId,
        causalParentEventId,
        stateBefore: { state: outcome.transitioned.from },
        stateAfter: { state: outcome.transitioned.to, generation: outcome.transitioned.newGeneration }
      });
      if (outcome.transitioned.to === "OPEN" && outcome.transitioned.nextCooldownCanonicalUs !== undefined) {
        this.scheduleDownstreamCooldownTimer(
          outcome.transitioned.nextCooldownCanonicalUs,
          outcome.transitioned.newGeneration,
          ctx
        );
      } else if (outcome.transitioned.to !== "OPEN" && this.downstreamCooldownEventId !== null) {
        ctx.cancel(this.downstreamCooldownEventId);
        this.downstreamCooldownEventId = null;
      }
    }
  }

  private handleDownstreamAttemptFailure(
    slot: ActiveWorkerSlot,
    attemptNumber: number,
    failureReason: string,
    isUncertainOutcomeAfterLocalWrite: boolean,
    causalEventId: string,
    ctx: SimulationContext
  ): void {
    if (!this.validatedDownstreamRetryPolicy) {
      this.finishAndReleaseSlot(slot, false, failureReason, undefined, causalEventId, ctx);
      return;
    }

    const budget = this.downstreamRetryBudget ?? new RetryBudgetTracker();
    const prng = ctx.getPrng(`${this.id}:retry`);
    const logicalDeadlineUs =
      slot.downstreamDeadlineUs ??
      (this.downstreamTimeoutUs !== undefined
        ? addSimTimeUs(ctx.virtualTimeUs, this.downstreamTimeoutUs)
        : MAX_VIRTUAL_TIME_US);
    const decision = evaluateRetryDecision({
      policy: this.validatedDownstreamRetryPolicy,
      budget,
      operation: slot.envelope.operation,
      hasIdempotencyKey:
        slot.downstreamIdempotencyKey !== undefined || slot.envelope.meta?.idempotencyKey !== undefined,
      isUncertainOutcomeAfterLocalWrite,
      attemptNumber,
      failureReason,
      logicalDeadlineUs,
      nowUs: ctx.virtualTimeUs,
      prevDelayUs: slot.prevDownstreamBackoffUs ?? 0,
      prng
    });

    if (!decision.shouldRetry) {
      if (
        decision.stopReason === "NON_IDEMPOTENT_WRITE_RETRY_BLOCKED" ||
        decision.stopReason === "UNCERTAIN_WRITE_OUTCOME_NOT_RETRYABLE"
      ) {
        this.resilienceMonitor?.recordRetrySuppressedForSafety();
      } else if (decision.stopReason === "RETRY_BUDGET_EXHAUSTED") {
        this.resilienceMonitor?.recordRetrySuppressedByBudget();
      }
      this.finishAndReleaseSlot(slot, false, failureReason, undefined, causalEventId, ctx);
      return;
    }

    if (decision.nextAttemptAtUs > MAX_VIRTUAL_TIME_US) {
      this.finishAndReleaseSlot(slot, false, failureReason, undefined, causalEventId, ctx);
      return;
    }

    slot.prevDownstreamBackoffUs = decision.backoffDelayUs;
    slot.downstreamRetryTimerId = ctx.schedule({
      timestampUs: decision.nextAttemptAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: APP_DOWNSTREAM_RETRY_EVENT,
      targetComponentId: this.id,
      causalParentEventId: causalEventId,
      payload: {
        requestId: slot.requestId,
        generation: slot.generation,
        expectedAttempt: attemptNumber,
        ...(slot.slotKey !== undefined ? { slotKey: slot.slotKey } : {})
      }
    });
  }

  private handleDownstreamRetryFire(
    slotKey: string,
    generation: number,
    expectedAttempt: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) {
      return;
    }
    const slot = this.activeSlots.get(slotKey);
    if (!slot || slot.downstreamAttempt !== expectedAttempt) {
      return;
    }
    slot.downstreamRetryTimerId = null;
    const targetNodeId = this.selectDownstreamTarget(slot.envelope, true, slot.lastDownstreamTargetId);
    if (!targetNodeId) {
      this.finishAndReleaseSlot(slot, false, "NO_DOWNSTREAM_TARGET", undefined, event.eventId, ctx);
      return;
    }
    this.dispatchDownstreamAttempt(slot, targetNodeId, event.eventId, ctx);
  }

  private selectDownstreamTarget(
    envelope: NetworkEnvelope,
    advanceConsensus = false,
    previousConsensusTarget?: string
  ): string | undefined {
    if (this.downstreamConsensusTargets.length > 0 && envelope.operation !== "READ") {
      if (advanceConsensus) {
        this.activeConsensusLeaderHint = null;
        const picked = selectConsensusRedirectPeer({
          ownerId: this.id,
          peers: this.downstreamConsensusTargets,
          previousTargetId: previousConsensusTarget,
          leaderHint: undefined,
          cursor: this.consensusCursor,
          links: this.links
        });
        this.consensusCursor = picked.nextCursor;
        return picked.targetId;
      }
      if (
        this.activeConsensusLeaderHint !== null &&
        this.downstreamConsensusTargets.includes(this.activeConsensusLeaderHint) &&
        this.links.getLinkId(this.id, this.activeConsensusLeaderHint) !== undefined
      ) {
        return this.activeConsensusLeaderHint;
      }
      if (
        this.downstreamTargetId !== undefined &&
        this.downstreamConsensusTargets.includes(this.downstreamTargetId) &&
        this.links.getLinkId(this.id, this.downstreamTargetId) !== undefined
      ) {
        return this.downstreamTargetId;
      }
      const fallback = this.downstreamConsensusTargets[this.consensusCursor % this.downstreamConsensusTargets.length];
      this.consensusCursor = (this.consensusCursor + 1) % this.downstreamConsensusTargets.length;
      return fallback;
    }
    if (
      this.downstreamConsensusTargets.length > 0 &&
      envelope.operation === "READ" &&
      this.downstreamWriteTargetId === undefined &&
      this.downstreamReadTargets.length === 0
    ) {
      if (this.raftReadConsistency === "STALE_LOCAL_READ") {
        const target = this.downstreamConsensusTargets[this.consensusCursor % this.downstreamConsensusTargets.length];
        this.consensusCursor = (this.consensusCursor + 1) % this.downstreamConsensusTargets.length;
        return target;
      }
      if (advanceConsensus) {
        this.activeConsensusLeaderHint = null;
        const picked = selectConsensusRedirectPeer({
          ownerId: this.id,
          peers: this.downstreamConsensusTargets,
          previousTargetId: previousConsensusTarget,
          leaderHint: undefined,
          cursor: this.consensusCursor,
          links: this.links
        });
        this.consensusCursor = picked.nextCursor;
        return picked.targetId;
      }
      if (
        this.activeConsensusLeaderHint !== null &&
        this.downstreamConsensusTargets.includes(this.activeConsensusLeaderHint) &&
        this.links.getLinkId(this.id, this.activeConsensusLeaderHint) !== undefined
      ) {
        return this.activeConsensusLeaderHint;
      }
      return this.downstreamTargetId ?? this.downstreamConsensusTargets[0];
    }
    const writeTarget = this.downstreamWriteTargetId ?? this.downstreamTargetId;
    if (this.downstreamWriteTargetId === undefined && this.downstreamReadTargets.length === 0) {
      return this.downstreamTargetId;
    }
    if (envelope.operation === "WRITE") {
      return writeTarget;
    }
    if (this.readRoutingPolicy === "PRIMARY_ONLY" || this.downstreamReadTargets.length === 0) {
      return writeTarget;
    }
    if (this.readRoutingPolicy === "SESSION_STICKY_REPLICA") {
      const key = envelope.meta?.sessionId ?? envelope.requestId;
      const idx = fnv1a32(key) % this.downstreamReadTargets.length;
      return this.downstreamReadTargets[idx];
    }
    if (this.readRoutingPolicy === "PRIMARY_AND_REPLICAS_RR") {
      const pool = writeTarget ? [writeTarget, ...this.downstreamReadTargets] : this.downstreamReadTargets;
      const target = pool[this.readRrCursor % pool.length];
      this.readRrCursor = (this.readRrCursor + 1) % pool.length;
      return target;
    }
    const target = this.downstreamReadTargets[this.readRrCursor % this.downstreamReadTargets.length];
    this.readRrCursor = (this.readRrCursor + 1) % this.downstreamReadTargets.length;
    return target;
  }

  private handleDatabaseResponse(
    envelope: NetworkEnvelope,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    const rawTag = envelope.correlationTag ?? "";
    const colonIdx = rawTag.indexOf(":");
    const tagGen = colonIdx >= 0 ? rawTag.slice(0, colonIdx) : rawTag;
    if (tagGen !== String(this.generation)) {
      ctx.emitTrace({
        type: "ORPHANED_RESPONSE_IGNORED",
        componentId: this.id,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: event.causalParentEventId,
        details: {
          responseGeneration: envelope.correlationTag,
          currentGeneration: this.generation
        }
      });
      return;
    }

    const afterGen = colonIdx >= 0 ? rawTag.slice(colonIdx + 1) : envelope.requestId;
    const daIdx = afterGen.lastIndexOf("#da");
    const lookupKey = daIdx >= 0 ? afterGen.slice(0, daIdx) : afterGen;
    const slot = this.activeSlots.get(lookupKey) ?? this.activeSlots.get(envelope.requestId);
    if (!slot) {
      return;
    }

    if (this.hasDownstreamResilience() && daIdx >= 0) {
      const probeGen = slot.downstreamProbeGenerations?.[rawTag];
      if (slot.activeDownstreamTag !== rawTag) {
        if (probeGen !== undefined) {
          this.recordDownstreamBreakerOutcome(
            envelope.ok === true,
            probeGen,
            envelope.failureReason,
            envelope.requestId,
            event.causalParentEventId,
            ctx
          );
        }
        this.resilienceMonitor?.recordStaleAttemptIgnored();
        ctx.emitTrace({
          type: "STALE_ATTEMPT_RESPONSE_IGNORED",
          componentId: this.id,
          requestId: envelope.requestId,
          messageId: envelope.messageId,
          causalParentEventId: event.causalParentEventId
        });
        return;
      }
    }

    if (slot.downstreamTimeoutId !== undefined) {
      ctx.cancel(slot.downstreamTimeoutId);
      slot.downstreamTimeoutId = undefined;
    }

    if (
      !(envelope.ok ?? false) &&
      envelope.failureReason === "REJECTED_NOT_LEADER" &&
      this.downstreamConsensusTargets.length > 0 &&
      (slot.consensusRedirectCount ?? 0) < Math.max(1, this.downstreamConsensusTargets.length)
    ) {
      const picked = selectConsensusRedirectPeer({
        ownerId: this.id,
        peers: this.downstreamConsensusTargets,
        previousTargetId: slot.lastDownstreamTargetId ?? envelope.sourceNodeId,
        leaderHint: envelope.protocolPayload?.leaderIdHint,
        cursor: this.consensusCursor,
        links: this.links
      });
      this.consensusCursor = picked.nextCursor;
      if (picked.targetId !== undefined) {
        const prevTarget = slot.lastDownstreamTargetId ?? envelope.sourceNodeId;
        this.activeConsensusLeaderHint = picked.targetId;
        slot.lastDownstreamTargetId = picked.targetId;
        slot.consensusRedirectCount = (slot.consensusRedirectCount ?? 0) + 1;

        ctx.emitTrace({
          type: "RAFT_APP_REDIRECTED",
          componentId: this.id,
          requestId: slot.requestId,
          messageId: envelope.messageId,
          causalParentEventId: event.causalParentEventId,
          details: {
            fromTarget: prevTarget,
            toTarget: picked.targetId,
            leaderIdHint:
              typeof envelope.protocolPayload?.leaderIdHint === "string"
                ? envelope.protocolPayload.leaderIdHint
                : null,
            redirectAttempt: slot.consensusRedirectCount
          }
        });

        const baseMeta = slot.envelope.meta ? deepCloneJson(slot.envelope.meta) : undefined;
        const sendMeta: ReplicationEnvelopeMeta | undefined =
          slot.downstreamIdempotencyKey !== undefined
            ? {
                ...(baseMeta ?? { key: "k1", value: slot.requestId }),
                idempotencyKey: slot.downstreamIdempotencyKey
              }
            : baseMeta;
        const forwardPayload =
          slot.envelope.protocolPayload !== undefined
            ? deepCloneJson(slot.envelope.protocolPayload)
            : slot.envelope.operation === "READ" && this.raftReadConsistency !== undefined
              ? { readConsistency: this.raftReadConsistency }
              : undefined;

        const remainingRedirectUs =
          slot.downstreamDeadlineUs !== undefined
            ? Math.max(0, slot.downstreamDeadlineUs - ctx.virtualTimeUs)
            : null;
        if (remainingRedirectUs !== null && remainingRedirectUs <= 0) {
          this.finishAndReleaseSlot(slot, false, "DOWNSTREAM_TIMEOUT_504", undefined, event.eventId, ctx);
          return;
        }
        if (this.downstreamTimeoutUs !== undefined) {
          const perAttemptTimeoutUs = this.validatedDownstreamRetryPolicy?.perAttemptTimeoutUs ?? this.downstreamTimeoutUs;
          const clampedRedirectTimeoutUs =
            remainingRedirectUs !== null
              ? Math.min(perAttemptTimeoutUs, remainingRedirectUs)
              : perAttemptTimeoutUs;
          if (ctx.virtualTimeUs + clampedRedirectTimeoutUs <= MAX_VIRTUAL_TIME_US) {
            slot.downstreamTimeoutId = ctx.schedule({
              timestampUs: addSimTimeUs(ctx.virtualTimeUs, clampedRedirectTimeoutUs),
              priority: EventPriority.COMPONENT_WORK,
              kind: APP_DOWNSTREAM_TIMEOUT_EVENT,
              targetComponentId: this.id,
              causalParentEventId: event.eventId,
              payload: {
                requestId: slot.requestId,
                generation: slot.generation,
                ...(slot.downstreamAttempt !== undefined ? { attemptNumber: slot.downstreamAttempt } : {}),
                ...(slot.slotKey !== undefined ? { slotKey: slot.slotKey } : {})
              }
            });
          }
        }

        sendOverLink(ctx, this.links, {
          messageId: ctx.nextEntityId("msg"),
          kind: "DB_REQUEST",
          requestId: slot.requestId,
          operation: slot.envelope.operation,
          sourceNodeId: this.id,
          targetNodeId: picked.targetId,
          replyToNodeId: this.id,
          correlationTag: slot.activeDownstreamTag ?? rawTag,
          ...(sendMeta !== undefined ? { meta: sendMeta } : {}),
          ...(forwardPayload !== undefined ? { protocolPayload: forwardPayload } : {}),
          causalParentEventId: event.eventId
        });
        return;
      }
    }

    if (this.hasDownstreamResilience() && daIdx >= 0) {
      const probeGen = slot.downstreamProbeGenerations?.[rawTag];
      if (probeGen !== undefined) {
        this.recordDownstreamBreakerOutcome(
          envelope.ok === true,
          probeGen,
          envelope.failureReason,
          envelope.requestId,
          event.causalParentEventId,
          ctx
        );
      }
    }
    slot.activeDownstreamTag = null;

    if (!(envelope.ok ?? false) && this.hasDownstreamResilience()) {
      this.handleDownstreamAttemptFailure(
        slot,
        slot.downstreamAttempt ?? 1,
        envelope.failureReason ?? "REJECTED",
        envelope.meta?.uncertainTimeout === true,
        event.eventId,
        ctx
      );
      return;
    }

    this.finishAndReleaseSlot(slot, envelope.ok ?? false, envelope.failureReason, envelope.meta, event.eventId, ctx);
  }

  private handleDownstreamTimeout(
    slotKey: string,
    generation: number,
    attemptNumber: number | undefined,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) {
      return;
    }
    const slot = this.activeSlots.get(slotKey);
    if (!slot || slot.phase !== "AWAITING_DB") {
      return;
    }
    if (attemptNumber !== undefined && slot.downstreamAttempt !== attemptNumber) {
      return;
    }
    slot.downstreamTimeoutId = undefined;

    if (this.hasDownstreamResilience()) {
      const tag = slot.activeDownstreamTag;
      const probeGen = tag ? slot.downstreamProbeGenerations?.[tag] : undefined;
      slot.activeDownstreamTag = null;
      if (probeGen !== undefined) {
        this.recordDownstreamBreakerOutcome(
          false,
          probeGen,
          "DOWNSTREAM_TIMEOUT_504",
          slot.requestId,
          event.causalParentEventId,
          ctx
        );
      }
      this.handleDownstreamAttemptFailure(
        slot,
        attemptNumber ?? slot.downstreamAttempt ?? 1,
        "DOWNSTREAM_TIMEOUT_504",
        slot.envelope.operation === "WRITE",
        event.eventId,
        ctx
      );
      return;
    }

    this.finishAndReleaseSlot(slot, false, "DOWNSTREAM_TIMEOUT_504", undefined, event.eventId, ctx);
  }

  private finishAndReleaseSlot(
    slot: ActiveWorkerSlot,
    ok: boolean,
    failureReason: string | undefined,
    responseMeta: NetworkEnvelope["meta"] | undefined,
    causalEventId: string,
    ctx: SimulationContext
  ): void {
    this.activeSlots.delete(slot.slotKey ?? slot.requestId);
    if (slot.downstreamRetryTimerId !== undefined && slot.downstreamRetryTimerId !== null) {
      ctx.cancel(slot.downstreamRetryTimerId);
    }

    const replyMeta = buildAppReplyMeta(slot.envelope, responseMeta);
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: buildAppReplyKind(slot.envelope, ok),
      requestId: slot.requestId,
      operation: slot.envelope.operation,
      sourceNodeId: this.id,
      targetNodeId: slot.envelope.replyToNodeId,
      replyToNodeId: this.id,
      ...(slot.envelope.correlationTag !== undefined ? { correlationTag: slot.envelope.correlationTag } : {}),
      ok,
      failureReason,
      ...(replyMeta !== undefined ? { meta: replyMeta } : {}),
      causalParentEventId: causalEventId
    });

    if (this.queue.length > 0 && this.availability === "HEALTHY" && this.activeSlots.size < this.maxConcurrency) {
      const nextEnvelope = this.queue.shift()!;
      this.startWorkerSlot(nextEnvelope, causalEventId, ctx);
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
    for (const slot of this.activeSlots.values()) {
      if (slot.workTimerId !== undefined) ctx.cancel(slot.workTimerId);
      if (slot.downstreamTimeoutId !== undefined) ctx.cancel(slot.downstreamTimeoutId);
      if (slot.downstreamRetryTimerId !== undefined && slot.downstreamRetryTimerId !== null) {
        ctx.cancel(slot.downstreamRetryTimerId);
      }
      ctx.emitTrace({
        type: activeTraceType,
        componentId: this.id,
        requestId: slot.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.activeSlots.clear();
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
      ctx.emitTrace({
        type: queuedTraceType,
        componentId: this.id,
        requestId: queued.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.queue = [];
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
        monitor: this.resilienceMonitor,
        onClockUpdated: () => {
          const clock = this.ensureLocalClock();
          if (
            this.downstreamCircuitBreaker &&
            this.downstreamCircuitBreaker.getConfig().cooldownClockMode === "LOCAL_CLOCK"
          ) {
            const wakeup = this.downstreamCircuitBreaker.recomputeCooldownWakeup(ctx.virtualTimeUs, clock);
            if (wakeup) {
              if (this.downstreamCooldownEventId !== null) {
                ctx.cancel(this.downstreamCooldownEventId);
                this.downstreamCooldownEventId = null;
              }
              if (wakeup.expiredImmediately) {
                const trans = this.downstreamCircuitBreaker.tryAdvanceCooldown(
                  ctx.virtualTimeUs,
                  this.downstreamCircuitBreaker.getGeneration(),
                  clock
                );
                if (trans) {
                  this.resilienceMonitor?.recordCircuitBreakerTransition();
                  ctx.emitTrace({
                    type: "CIRCUIT_BREAKER_STATE_CHANGED",
                    componentId: this.id,
                    causalParentEventId: ctx.currentEventId,
                    stateBefore: { state: trans.from },
                    stateAfter: { state: trans.to, generation: trans.newGeneration }
                  });
                }
              } else {
                this.scheduleDownstreamCooldownTimer(
                  wakeup.canonicalFireUs,
                  this.downstreamCircuitBreaker.getGeneration(),
                  ctx
                );
              }
              this.resilienceMonitor?.recordClockSkewTimersRescheduled(1);
            }
          }
        }
      })
    ) {
      return;
    }

    if (payload.type === "NODE_CRASH" && this.availability !== "CRASHED") {
      this.availability = "CRASHED";
      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "CRASHED");
      this.drainActiveAndQueued("NODE_CRASHED_DROP", "OPERATION_ABORTED_CRASH", "REQUEST_LOST_IN_CRASH", ctx);
      if (this.downstreamCooldownEventId !== null) {
        ctx.cancel(this.downstreamCooldownEventId);
        this.downstreamCooldownEventId = null;
      }
      this.downstreamCircuitBreaker?.onNodeCrashRecover();

      ctx.emitTrace({
        type: "NODE_CRASHED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "HEALTHY" },
        stateAfter: { availability: "CRASHED", activeSlots: 0, queueDepth: 0 },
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
      this.activeSlots.size,
      this.maxConcurrency,
      this.queue.length
    );
  }
}
