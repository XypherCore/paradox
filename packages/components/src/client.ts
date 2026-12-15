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
  CircuitBreaker,
  LocalClockModel,
  RetryBudgetTracker,
  applyNodeResilienceFault,
  evaluateRetryDecision,
  validateRetryPolicyConfig,
  type CircuitBreakerConfig,
  type CircuitBreakerSnapshot,
  type LocalClockSnapshot,
  type ResilienceMonitor,
  type RetryBudgetSnapshot,
  type RetryPolicyConfig
} from "@paradox/resilience";
import {
  NODE_DELIVERY_EVENT_KIND,
  selectConsensusRedirectPeer,
  sendOverLink,
  type ClientReplicationSink,
  type LinkDirectory,
  type NetworkEnvelope,
  type NodeTelemetrySnapshot,
  type OperationKind,
  type ReplicationConsistencyMode,
  type ReplicationEnvelopeMeta,
  type SimulationMetricsSink
} from "./messages.js";

export interface ClientWorkloadOptions {
  readonly id: string;
  readonly targetId: string;
  readonly arrivalPattern: "constant" | "poisson" | "burst" | "finite_batch";
  readonly rateRps: number;
  readonly burstConfig?:
    | {
        readonly burstRateRps: number;
        readonly burstDurationMs: number;
        readonly quietDurationMs: number;
      }
    | undefined;
  readonly maxRequests?: number | undefined;
  readonly requestTimeoutMs: number;
  readonly readRatio: number;
  readonly keySpaceSize?: number | undefined;
  readonly sessionCount?: number | undefined;
  readonly operationConsistency?: ReplicationConsistencyMode | undefined;
  readonly links: LinkDirectory;
  readonly metricsSink?: SimulationMetricsSink | undefined;
  readonly replicationSink?: ClientReplicationSink | undefined;
  readonly retryPolicy?: RetryPolicyConfig | undefined;
  readonly circuitBreaker?: CircuitBreakerConfig | undefined;
  readonly attachIdempotencyKey?: boolean | undefined;
  readonly consensusPeerIds?: readonly string[] | undefined;
  readonly raftReadConsistency?: "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ" | undefined;
  readonly resilienceMonitor?: ResilienceMonitor | undefined;
}

export interface SessionWatermarkEntry {
  sessionId: string;
  nextClientRequestSeq: number;
  highestAckedWriteEpoch: number;
  highestAckedWriteLsn: number;
  highestCompletedReadEpoch: number;
  highestCompletedReadLsn: number;
}

export interface PendingSessionMeta {
  operation: OperationKind;
  sessionId: string;
  key: string;
  clientRequestSeq: number;
  consistency: ReplicationConsistencyMode;
  requiredMinWriteEpoch: number;
  requiredMinWriteLsn: number;
  requiredMinReadEpoch: number;
  requiredMinReadLsn: number;
}

export interface PendingRequestEntry {
  requestId: string;
  sentAtUs: SimTimeUs;
  timeoutEventId: string;
  sessionMeta?: PendingSessionMeta | undefined;
  operation?: OperationKind | undefined;
  logicalDeadlineUs?: SimTimeUs | undefined;
  attemptNumber?: number | undefined;
  activeAttemptTag?: string | null | undefined;
  activeProbeGeneration?: number | undefined;
  attemptProbeGenerations?: Record<string, number> | undefined;
  attemptTimeoutEventId?: string | null | undefined;
  retryBackoffTimerId?: string | null | undefined;
  prevBackoffDelayUs?: number | undefined;
  envelopeMetaTemplate?: ReplicationEnvelopeMeta | undefined;
  idempotencyKey?: string | undefined;
  lastTargetNodeId?: string | undefined;
  redirectAttempts?: number | undefined;
}

export interface ClientSerializedSnapshot {
  generated: number;
  completed: number;
  failed: number;
  arrivalsStopped: boolean;
  nextArrivalEventId: string | null;
  pending: PendingRequestEntry[];
  operationConsistency?: ReplicationConsistencyMode;
  sessions?: SessionWatermarkEntry[];
  attachIdempotencyKey?: boolean;
  retryPolicy?: RetryPolicyConfig;
  retryBudget?: RetryBudgetSnapshot;
  circuitBreaker?: CircuitBreakerSnapshot;
  cooldownWakeupEventId?: string | null;
  activeConsensusTargetId?: string;
  consensusTargetCursor?: number;
  localClock?: LocalClockSnapshot;
  pendingCommandRestoreIds?: string[];
}

function isNewerLogPosition(epoch: number, lsn: number, baseEpoch: number, baseLsn: number): boolean {
  return epoch !== baseEpoch ? epoch > baseEpoch : lsn > baseLsn;
}

const VALID_CONSISTENCY_MODES = new Set<string>([
  "EVENTUAL",
  "MONOTONIC_READS",
  "READ_YOUR_WRITES",
  "PRIMARY_LOCAL_READ"
]);

function isNonNegativeInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

const CLIENT_ARRIVAL_EVENT = "paradox.client.arrival" as const;
const CLIENT_TIMEOUT_EVENT = "paradox.client.timeout" as const;
const CLIENT_ATTEMPT_TIMEOUT_EVENT = "paradox.client.attempt_timeout" as const;
const CLIENT_RETRY_FIRE_EVENT = "paradox.client.retry_fire" as const;
const CLIENT_CB_COOLDOWN_EVENT = "paradox.client.cb_cooldown" as const;

interface AttemptEventPayload {
  readonly requestId: string;
  readonly attemptNumber: number;
}

interface CbCooldownPayload {
  readonly expectedGeneration: number;
}

/**
 * Client workload generator supporting single-attempt legacy semantics as well as
 * bounded deterministic retries, jitter, retry budgets, idempotency keys, and
 * generation-aware client circuit breaking.
 */
export class ClientWorkloadComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "client";

  private readonly targetId: string;
  private readonly consensusPeerIds: readonly string[];
  private readonly raftReadConsistency: "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ" | undefined;
  private activeConsensusTargetId: string;
  private consensusTargetCursor = 0;
  private arrivalPattern: "constant" | "poisson" | "burst" | "finite_batch";
  private rateRps: number;
  private burstConfig:
    | {
        readonly burstRateUs: number;
        readonly quietRateUs: number;
        readonly burstDurationUs: number;
        readonly cycleUs: number;
        readonly burstRateRps: number;
      }
    | undefined;
  private maxRequests: number | undefined;
  private timeoutUs: SimTimeUs;
  private readRatio: number;
  private readonly keySpaceSize: number | undefined;
  private readonly sessionCount: number | undefined;
  private operationConsistency: ReplicationConsistencyMode | undefined;
  private readonly links: LinkDirectory;
  private readonly metricsSink: SimulationMetricsSink | undefined;
  private readonly replicationSink: ClientReplicationSink | undefined;
  private readonly resilienceMonitor: ResilienceMonitor | undefined;

  private rawRetryPolicy: RetryPolicyConfig | undefined;
  private validatedRetryPolicy: ReturnType<typeof validateRetryPolicyConfig> | undefined;
  private retryBudget: RetryBudgetTracker | undefined;
  private circuitBreaker: CircuitBreaker | undefined;
  private attachIdempotencyKey: boolean;
  private cooldownWakeupEventId: string | null = null;
  private localClock: LocalClockModel | undefined;
  private localClockUsed = false;

  private generated = 0;
  private completed = 0;
  private failed = 0;
  private arrivalsStopped = false;
  private nextArrivalEventId: string | null = null;
  private readonly pending = new Map<string, PendingRequestEntry>();
  private readonly sessions = new Map<string, SessionWatermarkEntry>();
  private readonly pendingCommandRestoreIds = new Set<string>();

  public constructor(options: ClientWorkloadOptions) {
    this.id = options.id;
    this.targetId = options.targetId;
    this.consensusPeerIds = options.consensusPeerIds ? [...options.consensusPeerIds] : [];
    this.raftReadConsistency = options.raftReadConsistency;
    this.activeConsensusTargetId = options.targetId;
    this.arrivalPattern = options.arrivalPattern;
    this.rateRps = options.rateRps;
    if (options.burstConfig) {
      this.burstConfig = this.computeBurstParams(options.burstConfig, options.rateRps);
    }
    this.maxRequests = options.maxRequests;
    this.timeoutUs = msToUs(options.requestTimeoutMs);
    this.readRatio = options.readRatio;
    this.keySpaceSize = options.keySpaceSize;
    this.sessionCount = options.sessionCount;
    this.operationConsistency = options.operationConsistency;
    this.links = options.links;
    this.metricsSink = options.metricsSink;
    this.replicationSink = options.replicationSink;
    this.resilienceMonitor = options.resilienceMonitor;
    this.attachIdempotencyKey = options.attachIdempotencyKey ?? false;

    if (options.retryPolicy) {
      this.rawRetryPolicy = deepCloneJson(options.retryPolicy);
      this.validatedRetryPolicy = validateRetryPolicyConfig(options.retryPolicy);
      this.retryBudget = new RetryBudgetTracker(options.retryPolicy.retryBudget);
    }
    if (options.circuitBreaker) {
      this.circuitBreaker = new CircuitBreaker(options.circuitBreaker);
    }
  }

  private hasReplicationTracking(): boolean {
    return (
      this.keySpaceSize !== undefined ||
      this.sessionCount !== undefined ||
      this.operationConsistency !== undefined ||
      this.replicationSink !== undefined
    );
  }

  private hasResilienceTracking(): boolean {
    return (
      this.validatedRetryPolicy !== undefined ||
      this.circuitBreaker !== undefined ||
      this.attachIdempotencyKey
    );
  }

  private ensureLocalClock(): LocalClockModel {
    if (!this.localClock) {
      this.localClock = new LocalClockModel();
    }
    return this.localClock;
  }

  public reconfigureConsistency(consistency: ReplicationConsistencyMode): void {
    this.operationConsistency = consistency;
  }

  public getSessionWatermarks(): readonly SessionWatermarkEntry[] {
    return [...this.sessions.values()]
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
      .map((s) => deepCloneJson(s));
  }

  private computeBurstParams(
    burstCfg: { readonly burstRateRps: number; readonly burstDurationMs: number; readonly quietDurationMs: number },
    quietRateRps: number
  ): NonNullable<ClientWorkloadComponent["burstConfig"]> {
    const burstDurationUs = msToUs(burstCfg.burstDurationMs);
    const quietDurationUs = msToUs(burstCfg.quietDurationMs);
    return {
      burstRateRps: burstCfg.burstRateRps,
      burstRateUs: Math.max(1, Math.round(1_000_000 / burstCfg.burstRateRps)),
      quietRateUs: Math.max(1, Math.round(1_000_000 / quietRateRps)),
      burstDurationUs,
      cycleUs: burstDurationUs + quietDurationUs
    };
  }

  public init(ctx: SimulationContext): void {
    if (this.maxRequests !== undefined && this.maxRequests <= 0) {
      this.arrivalsStopped = true;
      this.nextArrivalEventId = null;
      return;
    }
    const deltaUs =
      this.arrivalPattern === "poisson"
        ? ctx.getPrng(this.id).nextExponentialUs(this.rateRps)
        : 0;

    if (ctx.virtualTimeUs + deltaUs > MAX_VIRTUAL_TIME_US) {
      this.arrivalsStopped = true;
      this.nextArrivalEventId = null;
      return;
    }

    this.nextArrivalEventId = ctx.schedule({
      timestampUs: addSimTimeUs(ctx.virtualTimeUs, deltaUs),
      priority: EventPriority.WORKLOAD_ARRIVAL,
      kind: CLIENT_ARRIVAL_EVENT,
      targetComponentId: this.id,
      causalParentEventId: null
    });
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === CLIENT_ARRIVAL_EVENT) {
      this.handleArrival(event, ctx);
      return;
    }
    if (event.kind === CLIENT_TIMEOUT_EVENT) {
      this.handleTimeout(event.payload as string, event, ctx);
      return;
    }
    if (event.kind === CLIENT_ATTEMPT_TIMEOUT_EVENT) {
      this.handleAttemptTimeout(event.payload as AttemptEventPayload, event, ctx);
      return;
    }
    if (event.kind === CLIENT_RETRY_FIRE_EVENT) {
      this.handleRetryFire(event.payload as AttemptEventPayload, event, ctx);
      return;
    }
    if (event.kind === CLIENT_CB_COOLDOWN_EVENT) {
      this.handleCbCooldownEvent(event.payload as CbCooldownPayload, ctx);
      return;
    }
    if (event.kind === FAULT_EVENT_KIND) {
      this.pendingCommandRestoreIds.delete(event.eventId);
      this.applyFault(event.payload as FaultDispatchPayload, ctx);
      return;
    }
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.handleResponse(event.payload as NetworkEnvelope, event, ctx);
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

  private applyFault(payload: FaultDispatchPayload, ctx: SimulationContext): void {
    if (payload.targetId !== this.id) {
      return;
    }
    if (payload.type === "CLOCK_SKEW" || payload.type === "CLOCK_SKEW_RESET") {
      this.localClockUsed = true;
    }
    applyNodeResilienceFault(payload, ctx, {
      componentId: this.id,
      localClock: this.localClockUsed ? this.ensureLocalClock() : undefined,
      monitor: this.resilienceMonitor,
      onClockUpdated: () => {
        const clock = this.ensureLocalClock();
        if (this.circuitBreaker && this.circuitBreaker.getConfig().cooldownClockMode === "LOCAL_CLOCK") {
          const wakeup = this.circuitBreaker.recomputeCooldownWakeup(ctx.virtualTimeUs, clock);
          if (wakeup) {
            if (this.cooldownWakeupEventId !== null) {
              ctx.cancel(this.cooldownWakeupEventId);
              this.cooldownWakeupEventId = null;
            }
            if (wakeup.expiredImmediately) {
              const trans = this.circuitBreaker.tryAdvanceCooldown(
                ctx.virtualTimeUs,
                this.circuitBreaker.getGeneration(),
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
              this.scheduleCbCooldownTimer(wakeup.canonicalFireUs, this.circuitBreaker.getGeneration(), ctx);
            }
            this.resilienceMonitor?.recordClockSkewTimersRescheduled(1);
          }
        }
      }
    });
  }

  public getTelemetry(): NodeTelemetrySnapshot {
    return {
      id: this.id,
      kind: "client",
      availability: "HEALTHY",
      activeSlots: this.pending.size,
      maxSlots: 0,
      queueDepth: 0,
      maxQueueDepth: 0,
      extra: {
        generated: this.generated,
        completed: this.completed,
        failed: this.failed,
        ...(this.circuitBreaker
          ? {
              circuitBreakerState: this.circuitBreaker.getState(),
              circuitBreakerGeneration: this.circuitBreaker.getGeneration(),
              circuitBreakerFailureRate: this.circuitBreaker.getFailureRate(),
              circuitBreakerRejections: this.circuitBreaker.getRejectionsCount()
            }
          : {}),
        ...(this.localClockUsed && this.localClock ? { clockOffsetMs: this.localClock.getOffsetMs() } : {})
      }
    };
  }

  public getPendingTimerEventIds(): readonly string[] {
    const ids: string[] = [];
    if (this.nextArrivalEventId !== null) {
      ids.push(this.nextArrivalEventId);
    }
    if (this.cooldownWakeupEventId !== null) {
      ids.push(this.cooldownWakeupEventId);
    }
    for (const entry of this.pending.values()) {
      ids.push(entry.timeoutEventId);
      if (entry.attemptTimeoutEventId !== undefined && entry.attemptTimeoutEventId !== null) {
        ids.push(entry.attemptTimeoutEventId);
      }
      if (entry.retryBackoffTimerId !== undefined && entry.retryBackoffTimerId !== null) {
        ids.push(entry.retryBackoffTimerId);
      }
    }
    for (const restoreId of this.pendingCommandRestoreIds) {
      ids.push(restoreId);
    }
    return ids;
  }

  public snapshot(): ClientSerializedSnapshot {
    const snap: ClientSerializedSnapshot = {
      generated: this.generated,
      completed: this.completed,
      failed: this.failed,
      arrivalsStopped: this.arrivalsStopped,
      nextArrivalEventId: this.nextArrivalEventId,
      pending: [...this.pending.values()]
        .sort((a, b) => a.requestId.localeCompare(b.requestId))
        .map((p) => deepCloneJson(p))
    };
    if (this.hasReplicationTracking() || this.sessions.size > 0) {
      if (this.operationConsistency !== undefined) {
        snap.operationConsistency = this.operationConsistency;
      }
      snap.sessions = this.getSessionWatermarks().map((s) => deepCloneJson(s));
    }
    if (this.hasResilienceTracking()) {
      snap.attachIdempotencyKey = this.attachIdempotencyKey;
      if (this.rawRetryPolicy) {
        snap.retryPolicy = deepCloneJson(this.rawRetryPolicy);
      }
      if (this.retryBudget) {
        snap.retryBudget = this.retryBudget.snapshot();
      }
      if (this.circuitBreaker) {
        snap.circuitBreaker = this.circuitBreaker.snapshot();
        snap.cooldownWakeupEventId = this.cooldownWakeupEventId;
      }
    }
    if (this.localClockUsed && this.localClock) {
      snap.localClock = this.localClock.snapshot();
    }
    if (this.pendingCommandRestoreIds.size > 0) {
      snap.pendingCommandRestoreIds = [...this.pendingCommandRestoreIds].sort();
    }
    if (this.consensusPeerIds.length > 0) {
      snap.activeConsensusTargetId = this.activeConsensusTargetId;
      snap.consensusTargetCursor = this.consensusTargetCursor;
    }
    return snap;
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid Client snapshot for ${this.id}`);
    }
    const s = state as Partial<ClientSerializedSnapshot>;
    if (
      !Number.isSafeInteger(s.generated) ||
      (s.generated as number) < 0 ||
      !Number.isSafeInteger(s.completed) ||
      (s.completed as number) < 0 ||
      !Number.isSafeInteger(s.failed) ||
      (s.failed as number) < 0 ||
      typeof s.arrivalsStopped !== "boolean" ||
      (s.nextArrivalEventId !== null && typeof s.nextArrivalEventId !== "string") ||
      !Array.isArray(s.pending)
    ) {
      throw new ParadoxError("INVALID_STATE", `Malformed Client snapshot fields for ${this.id}`);
    }
    const nextPending = new Map<string, PendingRequestEntry>();
    for (const raw of s.pending) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParadoxError("INVALID_STATE", `Malformed pending request entry for ${this.id}`);
      }
      const p = deepCloneJson(raw) as Partial<PendingRequestEntry>;
      if (
        typeof p.requestId !== "string" ||
        p.requestId.length === 0 ||
        !isNonNegativeInt(p.sentAtUs) ||
        typeof p.timeoutEventId !== "string" ||
        p.timeoutEventId.length === 0
      ) {
        throw new ParadoxError("INVALID_STATE", `Invalid pending entry in Client snapshot for ${this.id}`);
      }
      if (p.sessionMeta !== undefined) {
        const sm = p.sessionMeta as Partial<PendingSessionMeta>;
        if (
          !sm ||
          typeof sm !== "object" ||
          Array.isArray(sm) ||
          (sm.operation !== "READ" && sm.operation !== "WRITE") ||
          typeof sm.sessionId !== "string" ||
          sm.sessionId.length === 0 ||
          typeof sm.key !== "string" ||
          !Number.isSafeInteger(sm.clientRequestSeq) ||
          (sm.clientRequestSeq as number) < 1 ||
          typeof sm.consistency !== "string" ||
          !VALID_CONSISTENCY_MODES.has(sm.consistency) ||
          !isNonNegativeInt(sm.requiredMinWriteEpoch) ||
          !isNonNegativeInt(sm.requiredMinWriteLsn) ||
          !isNonNegativeInt(sm.requiredMinReadEpoch) ||
          !isNonNegativeInt(sm.requiredMinReadLsn)
        ) {
          throw new ParadoxError("INVALID_STATE", `Invalid pending sessionMeta in Client snapshot for ${this.id}`);
        }
      }
      nextPending.set(p.requestId, p as PendingRequestEntry);
    }
    if (
      s.operationConsistency !== undefined &&
      (typeof s.operationConsistency !== "string" || !VALID_CONSISTENCY_MODES.has(s.operationConsistency))
    ) {
      throw new ParadoxError("INVALID_STATE", `Invalid operationConsistency in Client snapshot for ${this.id}`);
    }
    const nextSessions = new Map<string, SessionWatermarkEntry>();
    if (s.sessions !== undefined) {
      if (!Array.isArray(s.sessions)) {
        throw new ParadoxError("INVALID_STATE", `Malformed sessions in Client snapshot for ${this.id}`);
      }
      for (const raw of s.sessions) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new ParadoxError("INVALID_STATE", `Malformed session entry in Client snapshot for ${this.id}`);
        }
        const se = deepCloneJson(raw) as Partial<SessionWatermarkEntry>;
        if (
          typeof se.sessionId !== "string" ||
          se.sessionId.length === 0 ||
          !Number.isSafeInteger(se.nextClientRequestSeq) ||
          (se.nextClientRequestSeq as number) < 1 ||
          !isNonNegativeInt(se.highestAckedWriteEpoch) ||
          !isNonNegativeInt(se.highestAckedWriteLsn) ||
          !isNonNegativeInt(se.highestCompletedReadEpoch) ||
          !isNonNegativeInt(se.highestCompletedReadLsn)
        ) {
          throw new ParadoxError("INVALID_STATE", `Invalid session watermark fields in Client snapshot for ${this.id}`);
        }
        nextSessions.set(se.sessionId, se as SessionWatermarkEntry);
      }
    }

    this.generated = s.generated as number;
    this.completed = s.completed as number;
    this.failed = s.failed as number;
    this.arrivalsStopped = s.arrivalsStopped;
    this.nextArrivalEventId = s.nextArrivalEventId;
    if (s.operationConsistency !== undefined) {
      this.operationConsistency = s.operationConsistency;
    }
    this.pending.clear();
    for (const [k, v] of nextPending) {
      this.pending.set(k, v);
    }
    this.sessions.clear();
    for (const [k, v] of nextSessions) {
      this.sessions.set(k, v);
    }
    this.attachIdempotencyKey = s.attachIdempotencyKey ?? false;
    if (s.retryPolicy !== undefined) {
      this.rawRetryPolicy = deepCloneJson(s.retryPolicy);
      this.validatedRetryPolicy = validateRetryPolicyConfig(s.retryPolicy);
      if (!this.retryBudget) {
        this.retryBudget = new RetryBudgetTracker(s.retryPolicy.retryBudget);
      }
    } else {
      this.rawRetryPolicy = undefined;
      this.validatedRetryPolicy = undefined;
    }
    if (s.retryBudget !== undefined) {
      if (!this.retryBudget) {
        this.retryBudget = new RetryBudgetTracker(s.retryPolicy?.retryBudget);
      }
      this.retryBudget.restore(s.retryBudget);
    } else if (s.retryPolicy === undefined) {
      this.retryBudget = undefined;
    }
    if (s.circuitBreaker !== undefined) {
      if (!this.circuitBreaker) {
        this.circuitBreaker = new CircuitBreaker({
          ...s.circuitBreaker.config,
          consecutiveFailureThreshold: s.circuitBreaker.config.consecutiveFailureThreshold ?? undefined
        });
      }
      this.circuitBreaker.restore(s.circuitBreaker);
    } else {
      this.circuitBreaker = undefined;
    }
    this.cooldownWakeupEventId = s.cooldownWakeupEventId ?? null;
    if (s.localClock !== undefined) {
      this.localClockUsed = true;
      this.ensureLocalClock().restore(s.localClock);
    } else {
      this.localClock = undefined;
      this.localClockUsed = false;
    }
    this.pendingCommandRestoreIds.clear();
    if (Array.isArray(s.pendingCommandRestoreIds)) {
      for (const id of s.pendingCommandRestoreIds) {
        if (typeof id === "string") {
          this.pendingCommandRestoreIds.add(id);
        }
      }
    }
    if (typeof s.activeConsensusTargetId === "string" && s.activeConsensusTargetId.length > 0) {
      this.activeConsensusTargetId = s.activeConsensusTargetId;
    } else {
      this.activeConsensusTargetId = this.targetId;
    }
    this.consensusTargetCursor =
      typeof s.consensusTargetCursor === "number" && Number.isSafeInteger(s.consensusTargetCursor) && s.consensusTargetCursor >= 0
        ? s.consensusTargetCursor
        : 0;
  }

  public reconfigureResilience(
    patch: {
      readonly retryPolicy?: RetryPolicyConfig | undefined;
      readonly circuitBreaker?: CircuitBreakerConfig | undefined;
      readonly attachIdempotencyKey?: boolean | undefined;
      readonly forceResetCircuitBreaker?: boolean | undefined;
    },
    nowUs?: SimTimeUs
  ): void {
    if (patch.attachIdempotencyKey !== undefined) {
      this.attachIdempotencyKey = patch.attachIdempotencyKey;
    }
    if (patch.retryPolicy !== undefined) {
      this.rawRetryPolicy = deepCloneJson(patch.retryPolicy);
      this.validatedRetryPolicy = validateRetryPolicyConfig(patch.retryPolicy);
      if (!this.retryBudget) {
        this.retryBudget = new RetryBudgetTracker(patch.retryPolicy.retryBudget);
      } else {
        this.retryBudget.updateConfig(patch.retryPolicy.retryBudget, nowUs);
      }
    }
    if (patch.circuitBreaker !== undefined) {
      if (!this.circuitBreaker) {
        this.circuitBreaker = new CircuitBreaker(patch.circuitBreaker);
      } else {
        this.circuitBreaker.updateConfig(patch.circuitBreaker, patch.forceResetCircuitBreaker ?? false);
      }
    }
  }

  public getGeneratedRequestsCount(): number {
    return this.generated;
  }

  public isIdle(): boolean {
    return this.pending.size === 0 && this.arrivalsStopped;
  }

  /**
   * Applies explicit branch-fork workload changes while leaving already in-flight request timeouts intact.
   */
  public reconfigureWorkload(
    patch: {
      readonly arrivalPattern?: "constant" | "poisson" | "burst" | "finite_batch" | undefined;
      readonly rateRps?: number | undefined;
      readonly burstConfig?:
        | {
            readonly burstRateRps: number;
            readonly burstDurationMs: number;
            readonly quietDurationMs: number;
          }
        | undefined;
      readonly maxRequests?: number | undefined;
      readonly requestTimeoutMs?: number | undefined;
      readonly readRatio?: number | undefined;
    },
    ctx: SimulationContext
  ): void {
    if (patch.arrivalPattern !== undefined) {
      this.arrivalPattern = patch.arrivalPattern;
    }
    if (patch.rateRps !== undefined) {
      this.rateRps = patch.rateRps;
    }
    if (patch.burstConfig !== undefined) {
      this.burstConfig = this.computeBurstParams(patch.burstConfig, this.rateRps);
    } else if (patch.rateRps !== undefined && this.burstConfig) {
      this.burstConfig = {
        ...this.burstConfig,
        quietRateUs: Math.max(1, Math.round(1_000_000 / this.rateRps))
      };
    }
    if (patch.maxRequests !== undefined) {
      this.maxRequests = patch.maxRequests;
    }
    if (patch.requestTimeoutMs !== undefined) {
      this.timeoutUs = msToUs(patch.requestTimeoutMs);
    }
    if (patch.readRatio !== undefined) {
      this.readRatio = patch.readRatio;
    }

    if (this.nextArrivalEventId !== null) {
      ctx.cancel(this.nextArrivalEventId);
      this.nextArrivalEventId = null;
    }

    if (this.maxRequests !== undefined && this.generated >= this.maxRequests) {
      this.arrivalsStopped = true;
      return;
    }

    this.arrivalsStopped = false;
    const nextDeltaUs = this.computeNextInterArrivalUs(ctx);
    if (ctx.virtualTimeUs + nextDeltaUs > MAX_VIRTUAL_TIME_US) {
      this.arrivalsStopped = true;
      this.nextArrivalEventId = null;
      return;
    }
    this.nextArrivalEventId = ctx.schedule({
      timestampUs: addSimTimeUs(ctx.virtualTimeUs, nextDeltaUs),
      priority: EventPriority.WORKLOAD_ARRIVAL,
      kind: CLIENT_ARRIVAL_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId
    });
  }

  /**
   * Cancels pending arrivals/timeouts and marks active client requests aborted upon causal node removal.
   */
  public onRemoved(ctx: SimulationContext): void {
    if (this.nextArrivalEventId !== null) {
      ctx.cancel(this.nextArrivalEventId);
      this.nextArrivalEventId = null;
    }
    if (this.cooldownWakeupEventId !== null) {
      ctx.cancel(this.cooldownWakeupEventId);
      this.cooldownWakeupEventId = null;
    }
    this.arrivalsStopped = true;
    for (const entry of this.pending.values()) {
      ctx.cancel(entry.timeoutEventId);
      if (entry.attemptTimeoutEventId !== undefined && entry.attemptTimeoutEventId !== null) {
        ctx.cancel(entry.attemptTimeoutEventId);
      }
      if (entry.retryBackoffTimerId !== undefined && entry.retryBackoffTimerId !== null) {
        ctx.cancel(entry.retryBackoffTimerId);
      }
      this.failed += 1;
      this.metricsSink?.recordRequestFailed(entry.requestId, ctx.virtualTimeUs, "ENTITY_REMOVED");
      this.resilienceMonitor?.recordLogicalRequestOutcome(false, (entry.attemptNumber ?? 1) > 1);
      ctx.emitTrace({
        type: "BRANCH_MUTATION_ENTITY_REMOVED",
        componentId: this.id,
        requestId: entry.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: "ENTITY_REMOVED"
      });
    }
    this.pending.clear();
    for (const restoreId of this.pendingCommandRestoreIds) {
      ctx.cancel(restoreId);
    }
    this.pendingCommandRestoreIds.clear();
    ctx.emitTrace({
      type: "BRANCH_MUTATION_ENTITY_REMOVED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateAfter: { removed: true }
    });
  }

  private handleArrival(event: SimulationEvent, ctx: SimulationContext): void {
    this.nextArrivalEventId = null;
    if (this.maxRequests !== undefined && this.generated >= this.maxRequests) {
      this.arrivalsStopped = true;
      return;
    }

    this.generated += 1;
    const requestId = `${this.id}-req-${String(this.generated)}`;
    const prng = ctx.getPrng(this.id);
    const operation: OperationKind = prng.nextFloat() < this.readRatio ? "READ" : "WRITE";

    let sessionMeta: PendingSessionMeta | undefined;
    let envelopeMeta: ReplicationEnvelopeMeta | undefined;
    if (this.hasReplicationTracking()) {
      const kCount = Math.max(1, this.keySpaceSize ?? 1);
      const keyIdx = kCount > 1 ? prng.nextInt(1, kCount + 1) : 1;
      const key = `k${String(keyIdx)}`;
      const sCount = Math.max(1, this.sessionCount ?? 1);
      const sessionIdx = ((this.generated - 1) % sCount) + 1;
      const sessionId = `${this.id}:s-${String(sessionIdx)}`;
      let sess = this.sessions.get(sessionId);
      if (!sess) {
        sess = {
          sessionId,
          nextClientRequestSeq: 1,
          highestAckedWriteEpoch: 0,
          highestAckedWriteLsn: 0,
          highestCompletedReadEpoch: 0,
          highestCompletedReadLsn: 0
        };
        this.sessions.set(sessionId, sess);
      }
      const clientRequestSeq = sess.nextClientRequestSeq;
      sess.nextClientRequestSeq += 1;
      const consistency = this.operationConsistency ?? "EVENTUAL";
      sessionMeta = {
        operation,
        sessionId,
        key,
        clientRequestSeq,
        consistency,
        requiredMinWriteEpoch: sess.highestAckedWriteEpoch,
        requiredMinWriteLsn: sess.highestAckedWriteLsn,
        requiredMinReadEpoch: sess.highestCompletedReadEpoch,
        requiredMinReadLsn: sess.highestCompletedReadLsn
      };
      envelopeMeta = {
        key,
        ...(operation === "WRITE" ? { value: `${this.id}#${String(this.generated)}` } : {}),
        sessionId,
        clientRequestSeq,
        consistency,
        minWriteEpoch: sess.highestAckedWriteEpoch,
        minWriteLsn: sess.highestAckedWriteLsn,
        minReadEpoch: sess.highestCompletedReadEpoch,
        minReadLsn: sess.highestCompletedReadLsn
      };
    }

    const idempotencyKey =
      this.attachIdempotencyKey && operation === "WRITE" ? `idem:${requestId}` : undefined;
    if (idempotencyKey !== undefined) {
      envelopeMeta = {
        ...(envelopeMeta ?? { key: "k1", value: `${this.id}#${String(this.generated)}` }),
        idempotencyKey
      };
    }

    const timeoutAtUs = addSimTimeUs(ctx.virtualTimeUs, this.timeoutUs);
    const timeoutEventId = ctx.schedule({
      timestampUs: timeoutAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: CLIENT_TIMEOUT_EVENT,
      targetComponentId: this.id,
      causalParentEventId: event.eventId,
      payload: requestId
    });

    const resilienceActive = this.hasResilienceTracking();
    const pendingEntry: PendingRequestEntry = {
      requestId,
      sentAtUs: ctx.virtualTimeUs,
      timeoutEventId,
      ...(sessionMeta !== undefined ? { sessionMeta } : {}),
      ...(resilienceActive
        ? {
            operation,
            logicalDeadlineUs: timeoutAtUs,
            attemptNumber: 0,
            activeAttemptTag: null,
            attemptProbeGenerations: {},
            attemptTimeoutEventId: null,
            retryBackoffTimerId: null,
            prevBackoffDelayUs: 0,
            ...(envelopeMeta !== undefined ? { envelopeMetaTemplate: deepCloneJson(envelopeMeta) } : {}),
            ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
          }
        : {
            ...(this.consensusPeerIds.length > 0 || this.raftReadConsistency !== undefined
              ? {
                  operation,
                  ...(envelopeMeta !== undefined ? { envelopeMetaTemplate: deepCloneJson(envelopeMeta) } : {})
                }
              : {})
          })
    };
    this.pending.set(requestId, pendingEntry);
    this.metricsSink?.recordRequestGenerated(requestId, ctx.virtualTimeUs);
    this.resilienceMonitor?.recordLogicalRequestStarted();

    const resolvedTarget =
      this.consensusPeerIds.length > 0 ? this.activeConsensusTargetId : this.targetId;
    if (this.consensusPeerIds.length > 0) {
      pendingEntry.lastTargetNodeId = resolvedTarget;
    }

    ctx.emitTrace({
      type: "REQUEST_GENERATED",
      componentId: this.id,
      targetId: resolvedTarget,
      requestId,
      causalParentEventId: event.causalParentEventId,
      details: {
        operation,
        timeoutAtUs,
        ...(sessionMeta !== undefined
          ? { key: sessionMeta.key, sessionId: sessionMeta.sessionId, consistency: sessionMeta.consistency }
          : {}),
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
      }
    });

    if (resilienceActive) {
      this.dispatchAttempt(pendingEntry, operation, envelopeMeta, event.eventId, ctx);
    } else {
      const messageId = ctx.nextEntityId("msg");
      const protocolPayload =
        operation === "READ" && this.raftReadConsistency !== undefined
          ? { readConsistency: this.raftReadConsistency }
          : undefined;
      sendOverLink(ctx, this.links, {
        messageId,
        kind: "CLIENT_REQUEST",
        requestId,
        operation,
        sourceNodeId: this.id,
        targetNodeId: resolvedTarget,
        replyToNodeId: this.id,
        ...(envelopeMeta !== undefined ? { meta: envelopeMeta } : {}),
        ...(protocolPayload !== undefined ? { protocolPayload } : {}),
        causalParentEventId: event.eventId
      });
    }

    if (this.maxRequests !== undefined && this.generated >= this.maxRequests) {
      this.arrivalsStopped = true;
      return;
    }

    const nextDeltaUs = this.computeNextInterArrivalUs(ctx);
    if (ctx.virtualTimeUs + nextDeltaUs > MAX_VIRTUAL_TIME_US) {
      this.arrivalsStopped = true;
      this.nextArrivalEventId = null;
      return;
    }
    this.nextArrivalEventId = ctx.schedule({
      timestampUs: addSimTimeUs(ctx.virtualTimeUs, nextDeltaUs),
      priority: EventPriority.WORKLOAD_ARRIVAL,
      kind: CLIENT_ARRIVAL_EVENT,
      targetComponentId: this.id,
      causalParentEventId: event.eventId
    });
  }

  private scheduleCbCooldownTimer(
    canonicalFireUs: SimTimeUs,
    expectedGeneration: number,
    ctx: SimulationContext
  ): void {
    if (this.cooldownWakeupEventId !== null) {
      ctx.cancel(this.cooldownWakeupEventId);
      this.cooldownWakeupEventId = null;
    }
    if (canonicalFireUs > MAX_VIRTUAL_TIME_US) {
      return;
    }
    this.cooldownWakeupEventId = ctx.schedule({
      timestampUs: canonicalFireUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: CLIENT_CB_COOLDOWN_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId,
      payload: { expectedGeneration } satisfies CbCooldownPayload
    });
  }

  private handleCbCooldownEvent(payload: CbCooldownPayload, ctx: SimulationContext): void {
    this.cooldownWakeupEventId = null;
    if (!this.circuitBreaker) {
      return;
    }
    const trans = this.circuitBreaker.tryAdvanceCooldown(
      ctx.virtualTimeUs,
      payload.expectedGeneration,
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

  private dispatchAttempt(
    entry: PendingRequestEntry,
    operation: OperationKind,
    envelopeMeta: ReplicationEnvelopeMeta | undefined,
    causalParentEventId: string | null,
    ctx: SimulationContext
  ): void {
    const attemptNumber = (entry.attemptNumber ?? 0) + 1;
    entry.attemptNumber = attemptNumber;
    const isRetry = attemptNumber > 1;
    if (!isRetry) {
      this.retryBudget?.recordFirstAttempt(ctx.virtualTimeUs);
    }

    const attemptTag = `${entry.requestId}#a${String(attemptNumber)}`;
    let probeGeneration = 0;

    if (this.circuitBreaker) {
      const permit = this.circuitBreaker.evaluateDispatch(ctx.virtualTimeUs, this.localClock);
      if (!permit.allowed) {
        this.resilienceMonitor?.recordCircuitBreakerRejection();
        ctx.emitTrace({
          type: "CIRCUIT_BREAKER_REJECTED",
          componentId: this.id,
          requestId: entry.requestId,
          causalParentEventId,
          failureReason: permit.failureReason,
          details: {
            state: permit.state,
            generation: permit.currentGeneration,
            attemptNumber
          }
        });
        this.handleAttemptFailure(entry, attemptNumber, permit.failureReason, false, causalParentEventId, ctx);
        return;
      }
      if (permit.transitioned) {
        this.resilienceMonitor?.recordCircuitBreakerTransition();
        if (this.cooldownWakeupEventId !== null) {
          ctx.cancel(this.cooldownWakeupEventId);
          this.cooldownWakeupEventId = null;
        }
        ctx.emitTrace({
          type: "CIRCUIT_BREAKER_STATE_CHANGED",
          componentId: this.id,
          requestId: entry.requestId,
          causalParentEventId,
          stateBefore: { state: permit.transitioned.from },
          stateAfter: { state: permit.transitioned.to, generation: permit.transitioned.newGeneration }
        });
      }
      probeGeneration = permit.probeGeneration;
      entry.activeProbeGeneration = probeGeneration;
      entry.attemptProbeGenerations = {
        ...(entry.attemptProbeGenerations ?? {}),
        [attemptTag]: probeGeneration
      };
    }

    entry.activeAttemptTag = attemptTag;
    this.resilienceMonitor?.recordTransportAttempt(isRetry);

    const logicalDeadlineUs = entry.logicalDeadlineUs ?? addSimTimeUs(entry.sentAtUs, this.timeoutUs);
    const remainingUs = logicalDeadlineUs - ctx.virtualTimeUs;
    const perAttemptUs = this.validatedRetryPolicy?.perAttemptTimeoutUs ?? null;
    if (perAttemptUs !== null && perAttemptUs < remainingUs && ctx.virtualTimeUs + perAttemptUs <= MAX_VIRTUAL_TIME_US) {
      entry.attemptTimeoutEventId = ctx.schedule({
        timestampUs: addSimTimeUs(ctx.virtualTimeUs, perAttemptUs),
        priority: EventPriority.COMPONENT_WORK,
        kind: CLIENT_ATTEMPT_TIMEOUT_EVENT,
        targetComponentId: this.id,
        causalParentEventId,
        payload: { requestId: entry.requestId, attemptNumber } satisfies AttemptEventPayload
      });
    }

    let targetNodeId = this.targetId;
    if (this.consensusPeerIds.length > 0) {
      if (isRetry && this.consensusPeerIds.length > 1) {
        const picked = selectConsensusRedirectPeer({
          ownerId: this.id,
          peers: this.consensusPeerIds,
          previousTargetId: entry.lastTargetNodeId ?? this.activeConsensusTargetId,
          leaderHint: undefined,
          cursor: this.consensusTargetCursor,
          links: this.links
        });
        this.consensusTargetCursor = picked.nextCursor;
        if (picked.targetId !== undefined) {
          this.activeConsensusTargetId = picked.targetId;
        }
      }
      targetNodeId = this.activeConsensusTargetId;
      entry.lastTargetNodeId = targetNodeId;
    }

    ctx.emitTrace({
      type: "ATTEMPT_DISPATCHED",
      componentId: this.id,
      targetId: targetNodeId,
      requestId: entry.requestId,
      causalParentEventId,
      details: {
        attemptNumber,
        attemptTag,
        isRetry,
        ...(probeGeneration > 0 ? { probeGeneration } : {})
      }
    });

    const messageId = ctx.nextEntityId("msg");
    const protocolPayload =
      operation === "READ" && this.raftReadConsistency !== undefined
        ? { readConsistency: this.raftReadConsistency }
        : undefined;
    sendOverLink(ctx, this.links, {
      messageId,
      kind: "CLIENT_REQUEST",
      requestId: entry.requestId,
      operation,
      sourceNodeId: this.id,
      targetNodeId,
      replyToNodeId: this.id,
      correlationTag: attemptTag,
      ...(envelopeMeta !== undefined ? { meta: deepCloneJson(envelopeMeta) } : {}),
      ...(protocolPayload !== undefined ? { protocolPayload } : {}),
      causalParentEventId
    });
  }

  private recordCircuitOutcome(
    ok: boolean,
    probeGeneration: number,
    failureReason: string | undefined,
    requestId: string,
    causalParentEventId: string | null,
    ctx: SimulationContext
  ): void {
    if (!this.circuitBreaker) {
      return;
    }
    const outcome = this.circuitBreaker.recordOutcome({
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
        this.scheduleCbCooldownTimer(
          outcome.transitioned.nextCooldownCanonicalUs,
          outcome.transitioned.newGeneration,
          ctx
        );
      } else if (outcome.transitioned.to !== "OPEN" && this.cooldownWakeupEventId !== null) {
        ctx.cancel(this.cooldownWakeupEventId);
        this.cooldownWakeupEventId = null;
      }
    }
  }

  private handleAttemptTimeout(
    payload: AttemptEventPayload,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    const entry = this.pending.get(payload.requestId);
    if (!entry || entry.attemptNumber !== payload.attemptNumber || entry.activeAttemptTag === null) {
      return;
    }
    entry.attemptTimeoutEventId = null;
    const probeGen = entry.activeProbeGeneration ?? 0;
    entry.activeAttemptTag = null;

    this.recordCircuitOutcome(
      false,
      probeGen,
      "ATTEMPT_TIMEOUT",
      entry.requestId,
      event.causalParentEventId,
      ctx
    );

    ctx.emitTrace({
      type: "ATTEMPT_TIMED_OUT",
      componentId: this.id,
      requestId: entry.requestId,
      causalParentEventId: event.causalParentEventId,
      failureReason: "ATTEMPT_TIMEOUT",
      details: { attemptNumber: payload.attemptNumber }
    });

    this.handleAttemptFailure(
      entry,
      payload.attemptNumber,
      "ATTEMPT_TIMEOUT",
      entry.operation === "WRITE",
      event.causalParentEventId,
      ctx
    );
  }

  private handleRetryFire(
    payload: AttemptEventPayload,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    const entry = this.pending.get(payload.requestId);
    if (!entry || entry.attemptNumber !== payload.attemptNumber) {
      return;
    }
    entry.retryBackoffTimerId = null;
    const op = entry.operation ?? entry.sessionMeta?.operation ?? "READ";
    this.dispatchAttempt(entry, op, entry.envelopeMetaTemplate, event.causalParentEventId, ctx);
  }

  private handleAttemptFailure(
    entry: PendingRequestEntry,
    attemptNumber: number,
    failureReason: string,
    isUncertainOutcomeAfterLocalWrite: boolean,
    causalParentEventId: string | null,
    ctx: SimulationContext
  ): void {
    if (!this.validatedRetryPolicy) {
      this.failLogicalRequest(entry, failureReason, causalParentEventId, undefined, undefined, ctx);
      return;
    }

    const op = entry.operation ?? entry.sessionMeta?.operation ?? "READ";
    const budget = this.retryBudget ?? new RetryBudgetTracker();
    const prng = ctx.getPrng(`${this.id}:retry`);
    const decision = evaluateRetryDecision({
      policy: this.validatedRetryPolicy,
      budget,
      operation: op,
      hasIdempotencyKey: entry.idempotencyKey !== undefined,
      isUncertainOutcomeAfterLocalWrite,
      attemptNumber,
      failureReason,
      logicalDeadlineUs: entry.logicalDeadlineUs ?? addSimTimeUs(entry.sentAtUs, this.timeoutUs),
      nowUs: ctx.virtualTimeUs,
      prevDelayUs: entry.prevBackoffDelayUs ?? 0,
      prng
    });

    if (!decision.shouldRetry) {
      if (
        decision.stopReason === "NON_IDEMPOTENT_WRITE_RETRY_BLOCKED" ||
        decision.stopReason === "UNCERTAIN_WRITE_OUTCOME_NOT_RETRYABLE"
      ) {
        this.resilienceMonitor?.recordRetrySuppressedForSafety();
        ctx.emitTrace({
          type: "RETRY_SUPPRESSED_SAFETY",
          componentId: this.id,
          requestId: entry.requestId,
          causalParentEventId,
          failureReason,
          details: { stopReason: decision.stopReason, attemptNumber, operation: op }
        });
      } else if (decision.stopReason === "RETRY_BUDGET_EXHAUSTED") {
        this.resilienceMonitor?.recordRetrySuppressedByBudget();
        ctx.emitTrace({
          type: "RETRY_SUPPRESSED_BUDGET",
          componentId: this.id,
          requestId: entry.requestId,
          causalParentEventId,
          failureReason,
          details: { attemptNumber }
        });
      }
      this.failLogicalRequest(entry, failureReason, causalParentEventId, undefined, decision.stopReason, ctx);
      return;
    }

    if (decision.nextAttemptAtUs > MAX_VIRTUAL_TIME_US) {
      this.failLogicalRequest(entry, failureReason, causalParentEventId, undefined, "LOGICAL_DEADLINE_EXHAUSTED", ctx);
      return;
    }

    entry.prevBackoffDelayUs = decision.backoffDelayUs;
    entry.retryBackoffTimerId = ctx.schedule({
      timestampUs: decision.nextAttemptAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: CLIENT_RETRY_FIRE_EVENT,
      targetComponentId: this.id,
      causalParentEventId,
      payload: { requestId: entry.requestId, attemptNumber } satisfies AttemptEventPayload
    });

    ctx.emitTrace({
      type: "RETRY_SCHEDULED",
      componentId: this.id,
      requestId: entry.requestId,
      causalParentEventId,
      failureReason,
      details: {
        attemptNumber,
        nextAttemptNumber: decision.nextAttemptNumber,
        backoffDelayUs: decision.backoffDelayUs,
        nextAttemptAtUs: decision.nextAttemptAtUs
      }
    });
  }

  private failLogicalRequest(
    entry: PendingRequestEntry,
    reason: string,
    causalParentEventId: string | null,
    envelope: NetworkEnvelope | undefined,
    stopReason: string | undefined,
    ctx: SimulationContext
  ): void {
    this.pending.delete(entry.requestId);
    ctx.cancel(entry.timeoutEventId);
    if (entry.attemptTimeoutEventId !== undefined && entry.attemptTimeoutEventId !== null) {
      ctx.cancel(entry.attemptTimeoutEventId);
    }
    if (entry.retryBackoffTimerId !== undefined && entry.retryBackoffTimerId !== null) {
      ctx.cancel(entry.retryBackoffTimerId);
    }

    this.failed += 1;
    this.metricsSink?.recordRequestFailed(entry.requestId, ctx.virtualTimeUs, reason);
    this.resilienceMonitor?.recordLogicalRequestOutcome(false, (entry.attemptNumber ?? 1) > 1);

    if (entry.sessionMeta) {
      this.replicationSink?.recordClientResponse?.(
        {
          clientId: this.id,
          requestId: entry.requestId,
          operation: entry.sessionMeta.operation,
          sessionId: entry.sessionMeta.sessionId,
          key: entry.sessionMeta.key,
          clientRequestSeq: entry.sessionMeta.clientRequestSeq,
          consistency: entry.sessionMeta.consistency,
          sentAtUs: entry.sentAtUs,
          respondedAtUs: ctx.virtualTimeUs,
          ok: false,
          failureReason: reason,
          requiredMinWriteEpoch: entry.sessionMeta.requiredMinWriteEpoch,
          requiredMinWriteLsn: entry.sessionMeta.requiredMinWriteLsn,
          requiredMinReadEpoch: entry.sessionMeta.requiredMinReadEpoch,
          requiredMinReadLsn: entry.sessionMeta.requiredMinReadLsn,
          observedEpoch: envelope?.meta?.epoch,
          observedLsn: envelope?.meta?.lsn,
          servedByNodeId: envelope?.meta?.replicaId ?? envelope?.sourceNodeId,
          uncertainTimeout: envelope?.meta?.uncertainTimeout
        },
        ctx
      );
    }

    ctx.emitTrace({
      type: "REQUEST_FAILED",
      componentId: this.id,
      requestId: entry.requestId,
      ...(envelope !== undefined ? { messageId: envelope.messageId } : {}),
      causalParentEventId,
      failureReason: reason,
      ...(stopReason !== undefined ? { details: { retryStopReason: stopReason } } : {})
    });
  }

  private handleResponse(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    if (envelope.kind !== "CLIENT_RESPONSE" && envelope.kind !== "MQ_ENQUEUE_ACK") {
      return;
    }

    const entry = this.pending.get(envelope.requestId);
    if (!entry) {
      ctx.emitTrace({
        type: "LATE_RESPONSE_IGNORED",
        componentId: this.id,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: event.causalParentEventId
      });
      return;
    }

    const resilienceActive = this.hasResilienceTracking();
    if (resilienceActive && envelope.correlationTag !== undefined) {
      const attemptProbeGen = entry.attemptProbeGenerations?.[envelope.correlationTag];
      if (entry.activeAttemptTag !== envelope.correlationTag) {
        if (attemptProbeGen !== undefined && this.circuitBreaker) {
          this.recordCircuitOutcome(
            envelope.ok === true,
            attemptProbeGen,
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
          causalParentEventId: event.causalParentEventId,
          details: {
            receivedTag: envelope.correlationTag,
            activeAttemptTag: entry.activeAttemptTag ?? null
          }
        });
        return;
      }
    }

    if (
      !(envelope.ok ?? false) &&
      envelope.failureReason === "REJECTED_NOT_LEADER" &&
      this.consensusPeerIds.length > 1 &&
      (entry.redirectAttempts ?? 0) < Math.max(1, this.consensusPeerIds.length)
    ) {
      const deadlineUs = entry.logicalDeadlineUs ?? addSimTimeUs(entry.sentAtUs, this.timeoutUs);
      if (ctx.virtualTimeUs < deadlineUs) {
        const picked = selectConsensusRedirectPeer({
          ownerId: this.id,
          peers: this.consensusPeerIds,
          previousTargetId: entry.lastTargetNodeId ?? envelope.sourceNodeId,
          leaderHint: envelope.protocolPayload?.leaderIdHint,
          cursor: this.consensusTargetCursor,
          links: this.links
        });
        this.consensusTargetCursor = picked.nextCursor;
        if (picked.targetId !== undefined) {
          const prevTarget = entry.lastTargetNodeId ?? envelope.sourceNodeId;
          this.activeConsensusTargetId = picked.targetId;
          entry.lastTargetNodeId = picked.targetId;
          entry.redirectAttempts = (entry.redirectAttempts ?? 0) + 1;

          ctx.emitTrace({
            type: "RAFT_CLIENT_REDIRECTED",
            componentId: this.id,
            requestId: entry.requestId,
            messageId: envelope.messageId,
            causalParentEventId: event.causalParentEventId,
            details: {
              fromTarget: prevTarget,
              toTarget: picked.targetId,
              leaderIdHint:
                typeof envelope.protocolPayload?.leaderIdHint === "string"
                  ? envelope.protocolPayload.leaderIdHint
                  : null,
              redirectAttempt: entry.redirectAttempts
            }
          });

          const op = entry.operation ?? entry.sessionMeta?.operation ?? "WRITE";
          const protocolPayload =
            op === "READ" && this.raftReadConsistency !== undefined
              ? { readConsistency: this.raftReadConsistency }
              : undefined;
          const sendMeta = entry.envelopeMetaTemplate ?? (entry.idempotencyKey ? { idempotencyKey: entry.idempotencyKey } : undefined);
          sendOverLink(ctx, this.links, {
            messageId: ctx.nextEntityId("msg"),
            kind: "CLIENT_REQUEST",
            requestId: entry.requestId,
            operation: op,
            sourceNodeId: this.id,
            targetNodeId: picked.targetId,
            replyToNodeId: this.id,
            ...(entry.activeAttemptTag ? { correlationTag: entry.activeAttemptTag } : {}),
            ...(sendMeta !== undefined ? { meta: deepCloneJson(sendMeta) } : {}),
            ...(protocolPayload !== undefined ? { protocolPayload } : {}),
            causalParentEventId: event.eventId
          });
          return;
        }
      }
    }

    if (resilienceActive && envelope.correlationTag !== undefined) {
      const attemptProbeGen = entry.attemptProbeGenerations?.[envelope.correlationTag];
      if (attemptProbeGen !== undefined) {
        this.recordCircuitOutcome(
          envelope.ok === true,
          attemptProbeGen,
          envelope.failureReason,
          envelope.requestId,
          event.causalParentEventId,
          ctx
        );
      }
    }

    if (envelope.ok) {
      this.pending.delete(envelope.requestId);
      ctx.cancel(entry.timeoutEventId);
      if (entry.attemptTimeoutEventId !== undefined && entry.attemptTimeoutEventId !== null) {
        ctx.cancel(entry.attemptTimeoutEventId);
      }
      if (entry.retryBackoffTimerId !== undefined && entry.retryBackoffTimerId !== null) {
        ctx.cancel(entry.retryBackoffTimerId);
      }

      this.completed += 1;
      this.metricsSink?.recordRequestCompleted(envelope.requestId, ctx.virtualTimeUs);
      this.resilienceMonitor?.recordLogicalRequestOutcome(true, (entry.attemptNumber ?? 1) > 1);
      if (entry.sessionMeta && envelope.meta?.lsn !== undefined) {
        const obsEpoch = envelope.meta.epoch ?? 0;
        const obsLsn = envelope.meta.lsn;
        const sess = this.sessions.get(entry.sessionMeta.sessionId);
        if (sess) {
          if (entry.sessionMeta.operation === "WRITE") {
            if (isNewerLogPosition(obsEpoch, obsLsn, sess.highestAckedWriteEpoch, sess.highestAckedWriteLsn)) {
              sess.highestAckedWriteEpoch = obsEpoch;
              sess.highestAckedWriteLsn = obsLsn;
            }
          } else if (isNewerLogPosition(obsEpoch, obsLsn, sess.highestCompletedReadEpoch, sess.highestCompletedReadLsn)) {
            sess.highestCompletedReadEpoch = obsEpoch;
            sess.highestCompletedReadLsn = obsLsn;
          }
        }
      }
      if (entry.sessionMeta) {
        this.replicationSink?.recordClientResponse?.(
          {
            clientId: this.id,
            requestId: envelope.requestId,
            operation: entry.sessionMeta.operation,
            sessionId: entry.sessionMeta.sessionId,
            key: entry.sessionMeta.key,
            clientRequestSeq: entry.sessionMeta.clientRequestSeq,
            consistency: entry.sessionMeta.consistency,
            sentAtUs: entry.sentAtUs,
            respondedAtUs: ctx.virtualTimeUs,
            ok: true,
            requiredMinWriteEpoch: entry.sessionMeta.requiredMinWriteEpoch,
            requiredMinWriteLsn: entry.sessionMeta.requiredMinWriteLsn,
            requiredMinReadEpoch: entry.sessionMeta.requiredMinReadEpoch,
            requiredMinReadLsn: entry.sessionMeta.requiredMinReadLsn,
            observedEpoch: envelope.meta?.epoch,
            observedLsn: envelope.meta?.lsn,
            observedValue: envelope.meta?.value,
            servedByNodeId: envelope.meta?.replicaId ?? envelope.sourceNodeId
          },
          ctx
        );
      }
      ctx.emitTrace({
        type: "REQUEST_COMPLETED",
        componentId: this.id,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: event.causalParentEventId,
        details: {
          latencyUs: ctx.virtualTimeUs - entry.sentAtUs,
          ...(envelope.meta?.lsn !== undefined
            ? { epoch: envelope.meta.epoch, lsn: envelope.meta.lsn, key: envelope.meta.key }
            : {}),
          ...(resilienceActive ? { attempts: entry.attemptNumber ?? 1 } : {})
        }
      });
    } else {
      const reason = envelope.failureReason ?? "REJECTED";
      if (!resilienceActive) {
        this.pending.delete(envelope.requestId);
        ctx.cancel(entry.timeoutEventId);
        this.failed += 1;
        this.metricsSink?.recordRequestFailed(envelope.requestId, ctx.virtualTimeUs, reason);
        if (entry.sessionMeta) {
          this.replicationSink?.recordClientResponse?.(
            {
              clientId: this.id,
              requestId: envelope.requestId,
              operation: entry.sessionMeta.operation,
              sessionId: entry.sessionMeta.sessionId,
              key: entry.sessionMeta.key,
              clientRequestSeq: entry.sessionMeta.clientRequestSeq,
              consistency: entry.sessionMeta.consistency,
              sentAtUs: entry.sentAtUs,
              respondedAtUs: ctx.virtualTimeUs,
              ok: false,
              failureReason: reason,
              requiredMinWriteEpoch: entry.sessionMeta.requiredMinWriteEpoch,
              requiredMinWriteLsn: entry.sessionMeta.requiredMinWriteLsn,
              requiredMinReadEpoch: entry.sessionMeta.requiredMinReadEpoch,
              requiredMinReadLsn: entry.sessionMeta.requiredMinReadLsn,
              observedEpoch: envelope.meta?.epoch,
              observedLsn: envelope.meta?.lsn,
              servedByNodeId: envelope?.meta?.replicaId ?? envelope.sourceNodeId,
              uncertainTimeout: envelope.meta?.uncertainTimeout
            },
            ctx
          );
        }
        ctx.emitTrace({
          type: "REQUEST_FAILED",
          componentId: this.id,
          requestId: envelope.requestId,
          messageId: envelope.messageId,
          causalParentEventId: event.causalParentEventId,
          failureReason: reason
        });
        return;
      }

      if (entry.attemptTimeoutEventId !== undefined && entry.attemptTimeoutEventId !== null) {
        ctx.cancel(entry.attemptTimeoutEventId);
        entry.attemptTimeoutEventId = null;
      }
      entry.activeAttemptTag = null;
      this.handleAttemptFailure(
        entry,
        entry.attemptNumber ?? 1,
        reason,
        envelope.meta?.uncertainTimeout === true,
        event.causalParentEventId,
        ctx
      );
    }
  }

  private handleTimeout(requestId: string, event: SimulationEvent, ctx: SimulationContext): void {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return;
    }
    this.pending.delete(requestId);
    if (entry.attemptTimeoutEventId !== undefined && entry.attemptTimeoutEventId !== null) {
      ctx.cancel(entry.attemptTimeoutEventId);
    }
    if (entry.retryBackoffTimerId !== undefined && entry.retryBackoffTimerId !== null) {
      ctx.cancel(entry.retryBackoffTimerId);
    }
    if (entry.activeAttemptTag !== undefined && entry.activeAttemptTag !== null && this.circuitBreaker) {
      this.recordCircuitOutcome(
        false,
        entry.activeProbeGeneration ?? 0,
        "FAILED_TIMEOUT",
        requestId,
        event.causalParentEventId,
        ctx
      );
    }
    this.failed += 1;
    this.metricsSink?.recordRequestFailed(requestId, ctx.virtualTimeUs, "FAILED_TIMEOUT");
    this.resilienceMonitor?.recordLogicalRequestOutcome(false, (entry.attemptNumber ?? 1) > 1);
    if (entry.sessionMeta) {
      this.replicationSink?.recordClientResponse?.(
        {
          clientId: this.id,
          requestId,
          operation: entry.sessionMeta.operation,
          sessionId: entry.sessionMeta.sessionId,
          key: entry.sessionMeta.key,
          clientRequestSeq: entry.sessionMeta.clientRequestSeq,
          consistency: entry.sessionMeta.consistency,
          sentAtUs: entry.sentAtUs,
          respondedAtUs: ctx.virtualTimeUs,
          ok: false,
          failureReason: "FAILED_TIMEOUT",
          requiredMinWriteEpoch: entry.sessionMeta.requiredMinWriteEpoch,
          requiredMinWriteLsn: entry.sessionMeta.requiredMinWriteLsn,
          requiredMinReadEpoch: entry.sessionMeta.requiredMinReadEpoch,
          requiredMinReadLsn: entry.sessionMeta.requiredMinReadLsn,
          uncertainTimeout: entry.sessionMeta.operation === "WRITE"
        },
        ctx
      );
    }
    ctx.emitTrace({
      type: "REQUEST_TIMED_OUT",
      componentId: this.id,
      requestId,
      causalParentEventId: event.causalParentEventId,
      failureReason: "FAILED_TIMEOUT"
    });
  }

  private computeNextInterArrivalUs(ctx: SimulationContext): number {
    if (this.arrivalPattern === "poisson") {
      return ctx.getPrng(this.id).nextExponentialUs(this.rateRps);
    }
    if (this.arrivalPattern === "burst" && this.burstConfig && this.burstConfig.cycleUs > 0) {
      const inCycle = ctx.virtualTimeUs % this.burstConfig.cycleUs;
      return inCycle < this.burstConfig.burstDurationUs
        ? this.burstConfig.burstRateUs
        : this.burstConfig.quietRateUs;
    }
    return Math.max(1, Math.round(1_000_000 / this.rateRps));
  }
}
