import {
  EventPriority,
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
  type FaultDispatchPayload
} from "@paradox/faults";
import {
  NODE_DELIVERY_EVENT_KIND,
  cloneAndValidateEnvelope,
  sendOverLink,
  type LinkDirectory,
  type NetworkEnvelope,
  type NodeTelemetrySnapshot,
  type ReplicationLogEntryMeta,
  type SimulationMetricsSink
} from "@paradox/components";
import {
  validateReplicationPolicyConfig,
  type CrashDurabilityMode,
  type PrimaryRecoveryPolicy,
  type ReplicaProgressState,
  type ReplicationLogEntry,
  type ReplicationMode,
  type StandbyAckStage,
  type VersionedKvEntry,
  type WriteAckPolicy,
  type WriteTimeoutBehavior
} from "./types.js";
import type { ReplicationConsistencyMonitor } from "./replication-monitor.js";

export interface ReplicatedPrimaryOptions {
  readonly id: string;
  readonly replicaIds: readonly string[];
  readonly replicationMode: ReplicationMode;
  readonly writeAckPolicy: WriteAckPolicy;
  readonly requiredSyncReplicas?: number | undefined;
  readonly standbyAckStage?: StandbyAckStage | undefined;
  readonly writeAckTimeoutMs?: number | undefined;
  readonly writeTimeoutBehavior?: WriteTimeoutBehavior | undefined;
  readonly crashDurabilityMode?: CrashDurabilityMode | undefined;
  readonly recoveryPolicy?: PrimaryRecoveryPolicy | undefined;
  readonly readLatencyMs: number;
  readonly writeLatencyMs: number;
  readonly latencyJitterMs?: number | undefined;
  readonly maxConnections: number;
  readonly maxQueueDepth: number;
  readonly replicationDelayMs?: number | undefined;
  readonly replicationBatchSize?: number | undefined;
  readonly catchupIntervalMs?: number | undefined;
  readonly maxLogEntries?: number | undefined;
  readonly walFlushIntervalMs?: number | undefined;
  readonly links: LinkDirectory;
  readonly metricsSink?: SimulationMetricsSink | undefined;
  readonly monitor?: ReplicationConsistencyMonitor | undefined;
}

interface ActivePrimaryOp {
  requestId: string;
  generation: number;
  timerId: string;
  envelope: NetworkEnvelope;
}

interface PendingWriteAckEntry {
  requestId: string;
  epoch: number;
  lsn: number;
  key: string;
  value: string;
  version: number;
  replyToNodeId: string;
  correlationTag?: string | undefined;
  createdAtUs: SimTimeUs;
  ackTimeoutEventId?: string | undefined;
  causalParentEventId: string | null;
  ackedByReplicas: string[];
}

interface PrimarySerializedSnapshot {
  availability: "HEALTHY" | "CRASHED";
  generation: number;
  epoch: number;
  nextLsn: number;
  durableFlushedLsn: number;
  replicationMode: ReplicationMode;
  writeAckPolicy: WriteAckPolicy;
  requiredSyncReplicas: number;
  standbyAckStage: StandbyAckStage;
  writeAckTimeoutUs: number | undefined;
  replicationDelayUs: number;
  replicaIds: string[];
  log: ReplicationLogEntry[];
  kv: Record<string, VersionedKvEntry>;
  replicas: Record<string, ReplicaProgressState>;
  activeOps: ActivePrimaryOp[];
  queue: NetworkEnvelope[];
  pendingWriteAcks: PendingWriteAckEntry[];
  pendingPumpTimerId: string | null;
  catchupTimerId: string | null;
  walFlushTimerId: string | null;
}

const PRIMARY_OP_DONE_EVENT = "paradox.repl.primary.op_done" as const;
const PRIMARY_REPL_PUMP_EVENT = "paradox.repl.primary.pump" as const;
const PRIMARY_CATCHUP_TICK_EVENT = "paradox.repl.primary.catchup_tick" as const;
const PRIMARY_WRITE_ACK_TIMEOUT_EVENT = "paradox.repl.primary.write_ack_timeout" as const;
const PRIMARY_WAL_FLUSH_TICK_EVENT = "paradox.repl.primary.wal_flush_tick" as const;

/**
 * Single fixed-leader replicated KV Primary managing ordered (epoch, lsn) log generation,
 * validated ASYNC/SEMI_SYNC/SYNC_ALL commit ack policies, volatile tail crash semantics,
 * and batch replication/reconciliation over real BidirectionalNetworkLinks.
 */
export class ReplicatedPrimaryComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "replicated_primary";

  private replicaIds: string[];
  private replicationMode: ReplicationMode;
  private writeAckPolicy: WriteAckPolicy;
  private requiredSyncReplicas: number;
  private standbyAckStage: StandbyAckStage;
  private writeAckTimeoutUs: number | undefined;
  private readonly writeTimeoutBehavior: WriteTimeoutBehavior;
  private readonly crashDurabilityMode: CrashDurabilityMode;
  private readonly recoveryPolicy: PrimaryRecoveryPolicy;

  private readLatencyUs: number;
  private writeLatencyUs: number;
  private jitterUs: number;
  private maxConnections: number;
  private maxQueueDepth: number;
  private replicationDelayUs: number;
  private readonly replicationBatchSize: number;
  private readonly catchupIntervalUs: number;
  private readonly maxLogEntries: number;
  private readonly walFlushIntervalUs: number | undefined;

  private readonly links: LinkDirectory;
  private readonly metricsSink: SimulationMetricsSink | undefined;
  private readonly monitor: ReplicationConsistencyMonitor | undefined;

  private availability: "HEALTHY" | "CRASHED" = "HEALTHY";
  private generation = 1;
  private epoch = 1;
  private nextLsn = 1;
  private durableFlushedLsn = 0;

  private log: ReplicationLogEntry[] = [];
  private readonly kv = new Map<string, VersionedKvEntry>();
  private readonly replicas = new Map<string, ReplicaProgressState>();
  private readonly activeOps = new Map<string, ActivePrimaryOp>();
  private queue: NetworkEnvelope[] = [];
  private readonly pendingWriteAcks = new Map<number, PendingWriteAckEntry>();

  private pendingPumpTimerId: string | null = null;
  private catchupTimerId: string | null = null;
  private walFlushTimerId: string | null = null;

  public constructor(options: ReplicatedPrimaryOptions) {
    const standbyAckStage = options.standbyAckStage ?? "APPLIED";
    const crashDurabilityMode = options.crashDurabilityMode ?? "DURABLE_WAL";
    const writeTimeoutBehavior = options.writeTimeoutBehavior ?? "RETURN_TIMEOUT_KEEP_LOCAL";
    const recoveryPolicy = options.recoveryPolicy ?? "FIXED_LEADER_LOG_RECONCILE";

    const reqSync = validateReplicationPolicyConfig({
      replicaIds: options.replicaIds,
      replicationMode: options.replicationMode,
      writeAckPolicy: options.writeAckPolicy,
      requiredSyncReplicas: options.requiredSyncReplicas,
      standbyAckStage,
      writeAckTimeoutMs: options.writeAckTimeoutMs,
      writeTimeoutBehavior,
      crashDurabilityMode,
      recoveryPolicy,
      replicationDelayMs: options.replicationDelayMs,
      replicationBatchSize: options.replicationBatchSize,
      catchupIntervalMs: options.catchupIntervalMs,
      maxLogEntries: options.maxLogEntries,
      walFlushIntervalMs: options.walFlushIntervalMs
    });

    this.id = options.id;
    this.replicaIds = [...options.replicaIds];
    this.replicationMode = options.replicationMode;
    this.writeAckPolicy = options.writeAckPolicy;
    this.requiredSyncReplicas = reqSync;
    this.standbyAckStage = standbyAckStage;
    this.writeAckTimeoutUs = options.writeAckTimeoutMs !== undefined ? msToUs(options.writeAckTimeoutMs) : undefined;
    this.writeTimeoutBehavior = writeTimeoutBehavior;
    this.crashDurabilityMode = crashDurabilityMode;
    this.recoveryPolicy = recoveryPolicy;

    this.readLatencyUs = msToUs(options.readLatencyMs);
    this.writeLatencyUs = msToUs(options.writeLatencyMs);
    this.jitterUs = options.latencyJitterMs !== undefined ? msToUs(options.latencyJitterMs) : 0;
    this.maxConnections = options.maxConnections;
    this.maxQueueDepth = options.maxQueueDepth;
    this.replicationDelayUs = options.replicationDelayMs !== undefined ? msToUs(options.replicationDelayMs) : 0;
    this.replicationBatchSize = options.replicationBatchSize ?? 32;
    this.catchupIntervalUs = msToUs(options.catchupIntervalMs ?? 100);
    this.maxLogEntries = options.maxLogEntries ?? 50_000;
    this.walFlushIntervalUs = options.walFlushIntervalMs !== undefined ? msToUs(options.walFlushIntervalMs) : undefined;

    this.links = options.links;
    this.metricsSink = options.metricsSink;
    this.monitor = options.monitor;

    for (const replicaId of this.replicaIds) {
      this.replicas.set(replicaId, this.createInitialProgress(replicaId));
    }
  }

  private createInitialProgress(replicaId: string): ReplicaProgressState {
    return {
      replicaId,
      nextSendLsn: 1,
      lastSentLsn: 0,
      lastSeenEpoch: 0,
      lastReceivedEpoch: 0,
      lastReceivedLsn: 0,
      lastAppliedEpoch: 0,
      lastAppliedLsn: 0,
      lastDurableEpoch: 0,
      lastDurableLsn: 0,
      lastAckAtUs: 0 as SimTimeUs,
      lagEntries: 0
    };
  }

  public init(ctx: SimulationContext): void {
    this.monitor?.registerPrimary(this.id);
    this.reportMetrics(ctx);
    this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, this.availability);
    this.scheduleCatchupTick(ctx);
    this.scheduleWalFlushIfNeeded(ctx);
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === FAULT_EVENT_KIND) {
      this.applyFault(event.payload as FaultDispatchPayload, ctx);
      return;
    }
    if (event.kind === PRIMARY_OP_DONE_EVENT) {
      const payload = event.payload as { requestId: string; generation: number };
      this.handleOpDone(payload.requestId, payload.generation, event, ctx);
      return;
    }
    if (event.kind === PRIMARY_REPL_PUMP_EVENT) {
      this.pendingPumpTimerId = null;
      if (this.availability === "HEALTHY") {
        this.pumpReplicationToReplicas(ctx, false);
      }
      return;
    }
    if (event.kind === PRIMARY_CATCHUP_TICK_EVENT) {
      this.catchupTimerId = null;
      if (this.availability === "HEALTHY") {
        this.pumpReplicationToReplicas(ctx, true);
        this.scheduleCatchupTick(ctx);
      }
      return;
    }
    if (event.kind === PRIMARY_WAL_FLUSH_TICK_EVENT) {
      this.walFlushTimerId = null;
      if (this.availability === "HEALTHY") {
        this.flushVolatileTailToDurable(ctx);
        this.scheduleWalFlushIfNeeded(ctx);
      }
      return;
    }
    if (event.kind === PRIMARY_WRITE_ACK_TIMEOUT_EVENT) {
      const payload = event.payload as { lsn: number; epoch: number };
      this.handleWriteAckTimeout(payload.lsn, payload.epoch, event, ctx);
      return;
    }
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.handleNetworkMessage(event.payload as NetworkEnvelope, event, ctx);
    }
  }

  public onExternalCommand(command: RecordedCommand, ctx: SimulationContext): void {
    this.applyFault(externalCommandToFaultPayload(command), ctx);
  }

  public getHeadLsn(): number {
    return this.log.length > 0 ? this.log[this.log.length - 1]!.lsn : 0;
  }

  public getHeadEpoch(): number {
    return this.log.length > 0 ? this.log[this.log.length - 1]!.epoch : this.epoch;
  }

  public getEpoch(): number {
    return this.epoch;
  }

  public getReplicaProgress(): readonly ReplicaProgressState[] {
    return [...this.replicas.values()]
      .sort((a, b) => a.replicaId.localeCompare(b.replicaId))
      .map((r) => ({ ...r }));
  }

  public getKvEntry(key: string): VersionedKvEntry | undefined {
    const entry = this.kv.get(key);
    return entry ? { ...entry } : undefined;
  }

  public getLogEntries(): readonly ReplicationLogEntry[] {
    return this.log.map((e) => ({ ...e }));
  }

  public getTelemetry(): NodeTelemetrySnapshot {
    const progresses = this.getReplicaProgress();
    const maxLagEntries = progresses.reduce((acc, p) => Math.max(acc, p.lagEntries), 0);
    return {
      id: this.id,
      kind: "replicated_primary",
      availability: this.availability,
      activeSlots: this.activeOps.size,
      maxSlots: this.maxConnections,
      queueDepth: this.queue.length,
      maxQueueDepth: this.maxQueueDepth,
      extra: {
        generation: this.generation,
        epoch: this.epoch,
        headLsn: this.getHeadLsn(),
        durableFlushedLsn: this.durableFlushedLsn,
        replicationMode: this.replicationMode,
        writeAckPolicy: this.writeAckPolicy,
        standbyAckStage: this.standbyAckStage,
        pendingWriteAcks: this.pendingWriteAcks.size,
        maxLagEntries,
        replicas: progresses
      }
    };
  }

  public getPendingTimerEventIds(): readonly string[] {
    const ids: string[] = [];
    for (const op of this.activeOps.values()) {
      ids.push(op.timerId);
    }
    for (const ack of this.pendingWriteAcks.values()) {
      if (ack.ackTimeoutEventId !== undefined) {
        ids.push(ack.ackTimeoutEventId);
      }
    }
    if (this.pendingPumpTimerId !== null) ids.push(this.pendingPumpTimerId);
    if (this.catchupTimerId !== null) ids.push(this.catchupTimerId);
    if (this.walFlushTimerId !== null) ids.push(this.walFlushTimerId);
    return ids;
  }

  public isIdle(): boolean {
    return this.activeOps.size === 0 && this.queue.length === 0 && this.pendingWriteAcks.size === 0;
  }

  public reconfigureReplicationPolicy(
    patch: {
      readonly replicationMode?: ReplicationMode | undefined;
      readonly writeAckPolicy?: WriteAckPolicy | undefined;
      readonly requiredSyncReplicas?: number | undefined;
      readonly standbyAckStage?: StandbyAckStage | undefined;
      readonly writeAckTimeoutMs?: number | undefined;
      readonly replicationDelayMs?: number | undefined;
    },
    ctx: SimulationContext
  ): void {
    const nextMode = patch.replicationMode ?? this.replicationMode;
    const nextAckPolicy = patch.writeAckPolicy ?? this.writeAckPolicy;
    const nextStandbyStage = patch.standbyAckStage ?? this.standbyAckStage;
    const nextRequired =
      patch.requiredSyncReplicas ??
      (nextMode === "ASYNC" ? 0 : nextMode === "SYNC_ALL" ? this.replicaIds.length : Math.max(1, this.requiredSyncReplicas));
    const nextTimeoutMs =
      patch.writeAckTimeoutMs !== undefined
        ? patch.writeAckTimeoutMs
        : this.writeAckTimeoutUs !== undefined
          ? this.writeAckTimeoutUs / 1000
          : undefined;
    const nextDelayMs = patch.replicationDelayMs !== undefined ? patch.replicationDelayMs : this.replicationDelayUs / 1000;

    const validatedReq = validateReplicationPolicyConfig({
      replicaIds: this.replicaIds,
      replicationMode: nextMode,
      writeAckPolicy: nextAckPolicy,
      requiredSyncReplicas: nextRequired,
      standbyAckStage: nextStandbyStage,
      writeAckTimeoutMs: nextTimeoutMs,
      writeTimeoutBehavior: this.writeTimeoutBehavior,
      crashDurabilityMode: this.crashDurabilityMode,
      recoveryPolicy: this.recoveryPolicy,
      replicationDelayMs: nextDelayMs,
      replicationBatchSize: this.replicationBatchSize,
      catchupIntervalMs: this.catchupIntervalUs / 1000,
      maxLogEntries: this.maxLogEntries,
      walFlushIntervalMs: this.walFlushIntervalUs !== undefined ? this.walFlushIntervalUs / 1000 : undefined
    });

    this.replicationMode = nextMode;
    this.writeAckPolicy = nextAckPolicy;
    this.requiredSyncReplicas = validatedReq;
    this.standbyAckStage = nextStandbyStage;
    if (patch.writeAckTimeoutMs !== undefined) {
      this.writeAckTimeoutUs = msToUs(patch.writeAckTimeoutMs);
    }
    if (patch.replicationDelayMs !== undefined) {
      this.replicationDelayUs = msToUs(patch.replicationDelayMs);
    }

    ctx.emitTrace({
      type: "REPL_POLICY_RECONFIGURED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateAfter: {
        replicationMode: this.replicationMode,
        writeAckPolicy: this.writeAckPolicy,
        requiredSyncReplicas: this.requiredSyncReplicas,
        standbyAckStage: this.standbyAckStage
      }
    });

    // Re-evaluate currently pending write acks cleanly at current virtual time without altering past history.
    this.evaluateAllPendingWriteAcks(ctx);
  }

  public addReplicaTarget(replicaId: string, ctx: SimulationContext): void {
    if (this.replicas.has(replicaId)) return;
    this.replicaIds.push(replicaId);
    const prog = this.createInitialProgress(replicaId);
    prog.lagEntries = this.getHeadLsn();
    this.replicas.set(replicaId, prog);
    if (this.replicationMode === "SYNC_ALL") {
      this.requiredSyncReplicas = this.replicaIds.length;
    }
    if (this.availability === "HEALTHY") {
      this.scheduleReplicationPump(ctx);
      this.scheduleCatchupTick(ctx);
    }
  }

  public removeReplicaTarget(replicaId: string, ctx: SimulationContext): void {
    this.replicaIds = this.replicaIds.filter((id) => id !== replicaId);
    this.replicas.delete(replicaId);
    for (const ack of this.pendingWriteAcks.values()) {
      ack.ackedByReplicas = ack.ackedByReplicas.filter((id) => id !== replicaId);
    }
    if (this.replicationMode === "SYNC_ALL") {
      this.requiredSyncReplicas = this.replicaIds.length;
    } else if (this.requiredSyncReplicas > this.replicaIds.length) {
      this.requiredSyncReplicas = this.replicaIds.length;
    }
    this.evaluateAllPendingWriteAcks(ctx);
  }

  public onRemoved(ctx: SimulationContext): void {
    this.drainActiveAndQueued("ENTITY_REMOVED", "BRANCH_MUTATION_ENTITY_REMOVED", ctx);
    this.cancelMaintenanceTimers(ctx);
    this.metricsSink?.markComponentRemoved?.(this.id, ctx.virtualTimeUs);
    ctx.emitTrace({
      type: "BRANCH_MUTATION_ENTITY_REMOVED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateAfter: { removed: true }
    });
  }

  public snapshot(): PrimarySerializedSnapshot {
    const kvOut: Record<string, VersionedKvEntry> = {};
    for (const k of [...this.kv.keys()].sort()) {
      kvOut[k] = deepCloneJson(this.kv.get(k)!);
    }
    const replicasOut: Record<string, ReplicaProgressState> = {};
    for (const k of [...this.replicas.keys()].sort()) {
      replicasOut[k] = deepCloneJson(this.replicas.get(k)!);
    }
    return {
      availability: this.availability,
      generation: this.generation,
      epoch: this.epoch,
      nextLsn: this.nextLsn,
      durableFlushedLsn: this.durableFlushedLsn,
      replicationMode: this.replicationMode,
      writeAckPolicy: this.writeAckPolicy,
      requiredSyncReplicas: this.requiredSyncReplicas,
      standbyAckStage: this.standbyAckStage,
      writeAckTimeoutUs: this.writeAckTimeoutUs,
      replicationDelayUs: this.replicationDelayUs,
      replicaIds: [...this.replicaIds],
      log: this.log.map((e) => deepCloneJson(e)),
      kv: kvOut,
      replicas: replicasOut,
      activeOps: [...this.activeOps.values()]
        .sort((a, b) => a.requestId.localeCompare(b.requestId))
        .map((op) => deepCloneJson(op)),
      queue: this.queue.map((env) => deepCloneJson(env)),
      pendingWriteAcks: [...this.pendingWriteAcks.values()]
        .sort((a, b) => a.lsn - b.lsn)
        .map((ack) => deepCloneJson(ack)),
      pendingPumpTimerId: this.pendingPumpTimerId,
      catchupTimerId: this.catchupTimerId,
      walFlushTimerId: this.walFlushTimerId
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid ReplicatedPrimary snapshot for ${this.id}`);
    }
    const s = state as Partial<PrimarySerializedSnapshot>;
    if (
      (s.availability !== "HEALTHY" && s.availability !== "CRASHED") ||
      !Number.isSafeInteger(s.generation) ||
      (s.generation as number) < 1 ||
      !Number.isSafeInteger(s.epoch) ||
      (s.epoch as number) < 1 ||
      !Number.isSafeInteger(s.nextLsn) ||
      (s.nextLsn as number) < 1 ||
      !Number.isSafeInteger(s.durableFlushedLsn) ||
      (s.durableFlushedLsn as number) < 0 ||
      !Array.isArray(s.replicaIds) ||
      !Array.isArray(s.log) ||
      !s.kv ||
      typeof s.kv !== "object" ||
      !s.replicas ||
      typeof s.replicas !== "object" ||
      !Array.isArray(s.activeOps) ||
      !Array.isArray(s.queue) ||
      !Array.isArray(s.pendingWriteAcks)
    ) {
      throw new ParadoxError("INVALID_STATE", `Malformed ReplicatedPrimary snapshot fields for ${this.id}`);
    }

    const nextActive = new Map<string, ActivePrimaryOp>();
    for (const raw of s.activeOps) {
      const op = deepCloneJson(raw) as Partial<ActivePrimaryOp>;
      if (
        typeof op.requestId !== "string" ||
        !Number.isSafeInteger(op.generation) ||
        typeof op.timerId !== "string"
      ) {
        throw new ParadoxError("INVALID_STATE", `Malformed activeOp in ReplicatedPrimary snapshot for ${this.id}`);
      }
      nextActive.set(op.requestId, {
        ...(op as ActivePrimaryOp),
        envelope: cloneAndValidateEnvelope(op.envelope, this.id)
      });
    }
    const nextQueue = s.queue.map((raw) => cloneAndValidateEnvelope(raw, this.id));
    const nextLog = s.log.map((e) => deepCloneJson(e));
    const nextKv = new Map<string, VersionedKvEntry>();
    for (const [k, v] of Object.entries(s.kv)) {
      nextKv.set(k, deepCloneJson(v));
    }
    const nextReplicas = new Map<string, ReplicaProgressState>();
    for (const [k, v] of Object.entries(s.replicas)) {
      nextReplicas.set(k, deepCloneJson(v));
    }
    const nextPendingAcks = new Map<number, PendingWriteAckEntry>();
    for (const raw of s.pendingWriteAcks) {
      const ack = deepCloneJson(raw);
      nextPendingAcks.set(ack.lsn, ack);
    }

    this.availability = s.availability;
    this.generation = s.generation!;
    this.epoch = s.epoch!;
    this.nextLsn = s.nextLsn!;
    this.durableFlushedLsn = s.durableFlushedLsn!;
    if (s.replicationMode) this.replicationMode = s.replicationMode;
    if (s.writeAckPolicy) this.writeAckPolicy = s.writeAckPolicy;
    if (typeof s.requiredSyncReplicas === "number") this.requiredSyncReplicas = s.requiredSyncReplicas;
    if (s.standbyAckStage) this.standbyAckStage = s.standbyAckStage;
    this.writeAckTimeoutUs = s.writeAckTimeoutUs;
    if (typeof s.replicationDelayUs === "number") this.replicationDelayUs = s.replicationDelayUs;
    this.replicaIds = [...s.replicaIds];
    this.log = nextLog;
    this.kv.clear();
    for (const [k, v] of nextKv) this.kv.set(k, v);
    this.replicas.clear();
    for (const [k, v] of nextReplicas) this.replicas.set(k, v);
    this.activeOps.clear();
    for (const [k, v] of nextActive) this.activeOps.set(k, v);
    this.queue = nextQueue;
    this.pendingWriteAcks.clear();
    for (const [k, v] of nextPendingAcks) this.pendingWriteAcks.set(k, v);
    this.pendingPumpTimerId = s.pendingPumpTimerId ?? null;
    this.catchupTimerId = s.catchupTimerId ?? null;
    this.walFlushTimerId = s.walFlushTimerId ?? null;
    this.monitor?.registerPrimary(this.id);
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

    if (envelope.kind === "REPL_APPEND_ACK") {
      this.handleReplAppendAck(envelope, event, ctx);
      return;
    }

    if (envelope.kind === "REPL_NACK_GAP") {
      this.handleReplNackGap(envelope, event, ctx);
      return;
    }

    if (envelope.kind !== "DB_REQUEST" && envelope.kind !== "REPL_FORWARD_READ") {
      return;
    }

    if (this.activeOps.size < this.maxConnections) {
      this.startOp(envelope, event.eventId, ctx);
      return;
    }

    if (this.queue.length < this.maxQueueDepth) {
      this.queue.push(envelope);
      this.reportMetrics(ctx);
      ctx.emitTrace({
        type: "DB_QUERY_QUEUED",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId: event.causalParentEventId,
        stateAfter: { queueDepth: this.queue.length, activeConnections: this.activeOps.size }
      });
      return;
    }

    ctx.emitTrace({
      type: "DB_SATURATED_503",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId: event.causalParentEventId,
      failureReason: "DB_SATURATED_503"
    });

    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: envelope.kind === "REPL_FORWARD_READ" ? "REPL_FORWARD_RESP" : "DB_RESPONSE",
      requestId: envelope.requestId,
      operation: envelope.operation,
      sourceNodeId: this.id,
      targetNodeId: envelope.replyToNodeId,
      replyToNodeId: this.id,
      correlationTag: envelope.correlationTag,
      ok: false,
      failureReason: "DB_SATURATED_503",
      causalParentEventId: event.eventId
    });
  }

  private startOp(envelope: NetworkEnvelope, causalEventId: string | null, ctx: SimulationContext): void {
    const baseUs = envelope.operation === "READ" ? this.readLatencyUs : this.writeLatencyUs;
    const jitterDelta = this.jitterUs > 0 ? ctx.getPrng(this.id).nextInt(0, this.jitterUs + 1) : 0;
    const doneAtUs = addSimTimeUs(ctx.virtualTimeUs, baseUs + jitterDelta);
    const currentGen = this.generation;

    const timerId = ctx.schedule({
      timestampUs: doneAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: PRIMARY_OP_DONE_EVENT,
      targetComponentId: this.id,
      causalParentEventId: causalEventId,
      payload: { requestId: envelope.requestId, generation: currentGen }
    });

    this.activeOps.set(envelope.requestId, {
      requestId: envelope.requestId,
      generation: currentGen,
      timerId,
      envelope
    });
    this.reportMetrics(ctx);
  }

  private handleOpDone(
    requestId: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) {
      return;
    }
    const op = this.activeOps.get(requestId);
    if (!op) {
      return;
    }
    this.activeOps.delete(requestId);

    const { envelope } = op;
    if (envelope.operation === "READ" || envelope.kind === "REPL_FORWARD_READ") {
      const key = envelope.meta?.key ?? "k1";
      const valEntry = this.kv.get(key);
      const replyKind = envelope.kind === "REPL_FORWARD_READ" ? "REPL_FORWARD_RESP" : "DB_RESPONSE";
      const readEpoch = this.log.length > 0 ? this.getHeadEpoch() : this.epoch > 1 ? this.epoch : 0;
      const readLsn = this.getHeadLsn();
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: replyKind,
        requestId: envelope.requestId,
        operation: "READ",
        sourceNodeId: this.id,
        targetNodeId: envelope.replyToNodeId,
        replyToNodeId: this.id,
        correlationTag: envelope.correlationTag,
        ok: true,
        meta: {
          key,
          value: valEntry?.value,
          epoch: readEpoch,
          lsn: readLsn,
          version: valEntry?.version ?? 0,
          replicaId: this.id
        },
        causalParentEventId: event.eventId
      });
      this.admitNextFromQueue(event.eventId, ctx);
      return;
    }

    // WRITE operation
    if (this.log.length >= this.maxLogEntries) {
      ctx.emitTrace({
        type: "REPL_LOG_LIMIT_EXCEEDED",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId: event.eventId,
        failureReason: "RESOURCE_LIMIT_EXCEEDED"
      });
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "DB_RESPONSE",
        requestId: envelope.requestId,
        operation: "WRITE",
        sourceNodeId: this.id,
        targetNodeId: envelope.replyToNodeId,
        replyToNodeId: this.id,
        correlationTag: envelope.correlationTag,
        ok: false,
        failureReason: "RESOURCE_LIMIT_EXCEEDED",
        causalParentEventId: event.eventId
      });
      this.admitNextFromQueue(event.eventId, ctx);
      return;
    }

    const key = envelope.meta?.key ?? "k1";
    const value = envelope.meta?.value ?? envelope.requestId;
    const lsn = this.nextLsn;
    this.nextLsn += 1;
    const epoch = this.epoch;
    const prevVersion = this.kv.get(key)?.version ?? 0;
    const version = prevVersion + 1;

    const durableAtWrite = this.crashDurabilityMode === "DURABLE_WAL";
    const logEntry: ReplicationLogEntry = {
      epoch,
      lsn,
      key,
      value,
      createdAtUs: ctx.virtualTimeUs,
      causalParentEventId: event.eventId,
      primaryDurableAtWrite: durableAtWrite,
      durableOnPrimaryNow: durableAtWrite
    };
    this.log.push(logEntry);
    this.kv.set(key, {
      key,
      value,
      epoch,
      lsn,
      version,
      writtenAtUs: ctx.virtualTimeUs
    });
    if (durableAtWrite) {
      this.durableFlushedLsn = lsn;
    }

    this.monitor?.onPrimaryWriteCommitted(logEntry);
    this.updateAllLagMetrics();

    ctx.emitTrace({
      type: "REPL_WRITE_APPLIED_LOCAL",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId: event.eventId,
      details: {
        epoch,
        lsn,
        key,
        value,
        version,
        primaryDurable: durableAtWrite,
        writeAckPolicy: this.writeAckPolicy
      }
    });

    this.scheduleReplicationPump(ctx);

    if (this.writeAckPolicy === "LEADER_ONLY" || this.requiredSyncReplicas === 0) {
      this.monitor?.onPrimaryWriteAcknowledged(epoch, lsn, true, false);
      ctx.emitTrace({
        type: "REPL_WRITE_ACKED",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId: event.eventId,
        details: { epoch, lsn, ackPolicy: "LEADER_ONLY", primaryDurable: durableAtWrite }
      });
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "DB_RESPONSE",
        requestId: envelope.requestId,
        operation: "WRITE",
        sourceNodeId: this.id,
        targetNodeId: envelope.replyToNodeId,
        replyToNodeId: this.id,
        correlationTag: envelope.correlationTag,
        ok: true,
        meta: {
          key,
          value,
          epoch,
          lsn,
          version,
          durable: durableAtWrite,
          acked: true,
          replicaId: this.id
        },
        causalParentEventId: event.eventId
      });
    } else {
      let ackTimeoutEventId: string | undefined;
      if (this.writeAckTimeoutUs !== undefined) {
        ackTimeoutEventId = ctx.schedule({
          timestampUs: addSimTimeUs(ctx.virtualTimeUs, this.writeAckTimeoutUs),
          priority: EventPriority.COMPONENT_WORK,
          kind: PRIMARY_WRITE_ACK_TIMEOUT_EVENT,
          targetComponentId: this.id,
          causalParentEventId: event.eventId,
          payload: { lsn, epoch }
        });
      }
      this.pendingWriteAcks.set(lsn, {
        requestId: envelope.requestId,
        epoch,
        lsn,
        key,
        value,
        version,
        replyToNodeId: envelope.replyToNodeId,
        correlationTag: envelope.correlationTag,
        createdAtUs: ctx.virtualTimeUs,
        ackTimeoutEventId,
        causalParentEventId: event.eventId,
        ackedByReplicas: []
      });
    }

    this.admitNextFromQueue(event.eventId, ctx);
  }

  private admitNextFromQueue(causalEventId: string, ctx: SimulationContext): void {
    if (this.availability === "HEALTHY" && this.activeOps.size < this.maxConnections && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.startOp(next, causalEventId, ctx);
    } else {
      this.reportMetrics(ctx);
    }
  }

  private scheduleReplicationPump(ctx: SimulationContext): void {
    if (this.pendingPumpTimerId !== null || this.replicaIds.length === 0) {
      return;
    }
    this.pendingPumpTimerId = ctx.schedule({
      timestampUs: addSimTimeUs(ctx.virtualTimeUs, this.replicationDelayUs),
      priority: EventPriority.COMPONENT_WORK,
      kind: PRIMARY_REPL_PUMP_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId
    });
  }

  private scheduleCatchupTick(ctx: SimulationContext): void {
    if (this.catchupTimerId !== null || this.availability === "CRASHED" || this.replicaIds.length === 0) {
      return;
    }
    this.catchupTimerId = ctx.schedule({
      timestampUs: addSimTimeUs(ctx.virtualTimeUs, this.catchupIntervalUs),
      priority: EventPriority.LIFECYCLE_HEALTHCHECK,
      kind: PRIMARY_CATCHUP_TICK_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId
    });
  }

  private scheduleWalFlushIfNeeded(ctx: SimulationContext): void {
    if (
      this.walFlushTimerId !== null ||
      this.availability === "CRASHED" ||
      this.crashDurabilityMode !== "VOLATILE_TAIL_LOSS" ||
      this.walFlushIntervalUs === undefined
    ) {
      return;
    }
    this.walFlushTimerId = ctx.schedule({
      timestampUs: addSimTimeUs(ctx.virtualTimeUs, this.walFlushIntervalUs),
      priority: EventPriority.LIFECYCLE_HEALTHCHECK,
      kind: PRIMARY_WAL_FLUSH_TICK_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId
    });
  }

  private flushVolatileTailToDurable(ctx: SimulationContext): void {
    const head = this.getHeadLsn();
    if (head <= this.durableFlushedLsn) return;
    this.durableFlushedLsn = head;
    this.log = this.log.map((entry) =>
      entry.durableOnPrimaryNow ? entry : { ...entry, durableOnPrimaryNow: true }
    );
    ctx.emitTrace({
      type: "REPL_PRIMARY_WAL_FLUSHED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      details: { durableFlushedLsn: this.durableFlushedLsn, epoch: this.epoch }
    });
  }

  private pumpReplicationToReplicas(ctx: SimulationContext, isPeriodicCatchup: boolean): void {
    const head = this.getHeadLsn();
    for (const replicaId of this.replicaIds) {
      const progress = this.replicas.get(replicaId);
      if (!progress) continue;

      const confirmedLsn =
        this.standbyAckStage === "LOG_RECEIVED" ? progress.lastReceivedLsn : progress.lastAppliedLsn;

      if (isPeriodicCatchup && confirmedLsn < head && progress.nextSendLsn > confirmedLsn + 1) {
        progress.nextSendLsn = confirmedLsn + 1;
        ctx.emitTrace({
          type: "REPL_CATCHUP_STARTED",
          componentId: this.id,
          targetId: replicaId,
          causalParentEventId: ctx.currentEventId,
          details: { fromLsn: progress.nextSendLsn, targetHeadLsn: head, epoch: this.epoch }
        });
      }

      if (progress.nextSendLsn > head) {
        // Send empty epoch reconciliation if replica has not seen our new epoch yet or trails volatile truncation
        if (progress.lastSeenEpoch < this.epoch || progress.lastReceivedLsn > head) {
          this.sendAppendBatch(replicaId, head + 1, 0, ctx);
        }
        continue;
      }

      const startIdx = Math.max(0, progress.nextSendLsn - 1);
      const batch = this.log.slice(startIdx, startIdx + this.replicationBatchSize);
      if (batch.length === 0) continue;

      this.sendAppendBatch(replicaId, batch[0]!.lsn, batch.length, ctx);
      progress.lastSentLsn = Math.max(progress.lastSentLsn, batch[batch.length - 1]!.lsn);
      progress.nextSendLsn = batch[batch.length - 1]!.lsn + 1;
    }
  }

  private sendAppendBatch(
    replicaId: string,
    startLsn: number,
    maxCount: number,
    ctx: SimulationContext
  ): void {
    const prevLsn = Math.max(0, startLsn - 1);
    const prevEntry = prevLsn > 0 && prevLsn <= this.log.length ? this.log[prevLsn - 1] : undefined;
    const prevEpoch = prevEntry ? prevEntry.epoch : 0;

    const batchEntries: ReplicationLogEntryMeta[] =
      maxCount > 0 && startLsn >= 1 && startLsn <= this.log.length
        ? this.log.slice(startLsn - 1, startLsn - 1 + maxCount).map((e) => ({
            epoch: e.epoch,
            lsn: e.lsn,
            key: e.key,
            value: e.value,
            writtenAtUs: e.createdAtUs
          }))
        : [];

    const reqId = `repl-${this.id}-${replicaId}-${String(this.epoch)}-${String(startLsn)}`;
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "REPL_APPEND_REQ",
      requestId: reqId,
      operation: "WRITE",
      sourceNodeId: this.id,
      targetNodeId: replicaId,
      replyToNodeId: this.id,
      meta: {
        epoch: this.epoch,
        prevLsn,
        prevEpoch,
        expectedLsn: this.getHeadLsn(),
        entries: batchEntries
      },
      causalParentEventId: ctx.currentEventId
    });
  }

  private handleReplAppendAck(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    const meta = envelope.meta;
    if (!meta) return;
    const msgEpoch = meta.epoch ?? 0;
    if (msgEpoch < this.epoch) {
      this.monitor?.recordStaleMessageRejected();
      ctx.emitTrace({
        type: "REPL_STALE_MESSAGE_REJECTED",
        componentId: this.id,
        targetId: envelope.sourceNodeId,
        requestId: envelope.requestId,
        causalParentEventId: event.causalParentEventId,
        details: { messageEpoch: msgEpoch, currentEpoch: this.epoch, kind: envelope.kind }
      });
      return;
    }

    const replicaId = meta.replicaId ?? envelope.sourceNodeId;
    const progress = this.replicas.get(replicaId);
    if (!progress) return;

    progress.lastSeenEpoch = Math.max(progress.lastSeenEpoch, msgEpoch);
    progress.lastAckAtUs = ctx.virtualTimeUs;

    const recLsn = meta.receivedLsn ?? 0;
    const appLsn = meta.appliedLsn ?? 0;
    if (
      msgEpoch > progress.lastReceivedEpoch ||
      (msgEpoch === progress.lastReceivedEpoch && recLsn > progress.lastReceivedLsn)
    ) {
      progress.lastReceivedEpoch = msgEpoch;
      progress.lastReceivedLsn = Math.min(recLsn, this.getHeadLsn());
    }
    if (
      msgEpoch > progress.lastAppliedEpoch ||
      (msgEpoch === progress.lastAppliedEpoch && appLsn > progress.lastAppliedLsn)
    ) {
      progress.lastAppliedEpoch = msgEpoch;
      progress.lastAppliedLsn = Math.min(appLsn, this.getHeadLsn());
    }
    if (meta.durable === true) {
      const durableTarget = Math.min(Math.max(appLsn, recLsn), this.getHeadLsn());
      if (
        msgEpoch > progress.lastDurableEpoch ||
        (msgEpoch === progress.lastDurableEpoch && durableTarget > progress.lastDurableLsn)
      ) {
        progress.lastDurableEpoch = msgEpoch;
        progress.lastDurableLsn = durableTarget;
      }
    }

    const prevLag = progress.lagEntries;
    progress.lagEntries = Math.max(0, this.getHeadLsn() - progress.lastAppliedLsn);
    if (prevLag > 0 && progress.lagEntries === 0 && this.getHeadLsn() > 0) {
      ctx.emitTrace({
        type: "REPL_CATCHUP_COMPLETED",
        componentId: this.id,
        targetId: replicaId,
        causalParentEventId: event.causalParentEventId,
        details: { replicaId, caughtUpLsn: progress.lastAppliedLsn, epoch: this.epoch }
      });
    }

    this.evaluateAllPendingWriteAcks(ctx);
  }

  private handleReplNackGap(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    const meta = envelope.meta;
    if (!meta) return;
    const msgEpoch = meta.epoch ?? 0;
    if (msgEpoch < this.epoch) {
      this.monitor?.recordStaleMessageRejected();
      ctx.emitTrace({
        type: "REPL_STALE_MESSAGE_REJECTED",
        componentId: this.id,
        targetId: envelope.sourceNodeId,
        requestId: envelope.requestId,
        causalParentEventId: event.causalParentEventId,
        details: { messageEpoch: msgEpoch, currentEpoch: this.epoch, kind: envelope.kind }
      });
      return;
    }

    const replicaId = meta.replicaId ?? envelope.sourceNodeId;
    const progress = this.replicas.get(replicaId);
    if (!progress) return;

    const expectedLsn = Math.max(1, meta.expectedLsn ?? 1);
    progress.nextSendLsn = Math.min(expectedLsn, this.getHeadLsn() + 1);
    progress.lastReceivedLsn = Math.min(meta.receivedLsn ?? progress.lastReceivedLsn, this.getHeadLsn());
    progress.lastAppliedLsn = Math.min(meta.appliedLsn ?? progress.lastAppliedLsn, this.getHeadLsn());
    this.updateAllLagMetrics();

    if (progress.nextSendLsn <= this.getHeadLsn()) {
      const startIdx = progress.nextSendLsn - 1;
      const batch = this.log.slice(startIdx, startIdx + this.replicationBatchSize);
      if (batch.length > 0) {
        this.sendAppendBatch(replicaId, batch[0]!.lsn, batch.length, ctx);
        progress.lastSentLsn = Math.max(progress.lastSentLsn, batch[batch.length - 1]!.lsn);
        progress.nextSendLsn = batch[batch.length - 1]!.lsn + 1;
      }
    }
  }

  private evaluateAllPendingWriteAcks(ctx: SimulationContext): void {
    if (this.availability === "CRASHED") return;
    const completedLsns: number[] = [];

    for (const ack of this.pendingWriteAcks.values()) {
      if (ack.epoch !== this.epoch) continue;
      let satisfiedCount = 0;
      for (const replicaId of this.replicaIds) {
        const prog = this.replicas.get(replicaId);
        if (!prog) continue;
        const confirmed =
          this.standbyAckStage === "LOG_RECEIVED"
            ? prog.lastReceivedEpoch === this.epoch && prog.lastReceivedLsn >= ack.lsn
            : prog.lastAppliedEpoch === this.epoch && prog.lastAppliedLsn >= ack.lsn;
        if (confirmed) {
          if (!ack.ackedByReplicas.includes(replicaId)) {
            ack.ackedByReplicas.push(replicaId);
          }
          satisfiedCount += 1;
        }
      }

      if (satisfiedCount >= this.requiredSyncReplicas) {
        completedLsns.push(ack.lsn);
      }
    }

    for (const lsn of completedLsns) {
      const ack = this.pendingWriteAcks.get(lsn);
      if (!ack) continue;
      this.pendingWriteAcks.delete(lsn);
      if (ack.ackTimeoutEventId !== undefined) {
        ctx.cancel(ack.ackTimeoutEventId);
        ack.ackTimeoutEventId = undefined;
      }

      this.monitor?.onPrimaryWriteAcknowledged(ack.epoch, ack.lsn, true, false);
      ctx.emitTrace({
        type: "REPL_WRITE_ACKED",
        componentId: this.id,
        requestId: ack.requestId,
        causalParentEventId: ctx.currentEventId,
        details: {
          epoch: ack.epoch,
          lsn: ack.lsn,
          ackPolicy: this.writeAckPolicy,
          standbyAckStage: this.standbyAckStage,
          ackedByReplicas: [...ack.ackedByReplicas]
        }
      });

      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "DB_RESPONSE",
        requestId: ack.requestId,
        operation: "WRITE",
        sourceNodeId: this.id,
        targetNodeId: ack.replyToNodeId,
        replyToNodeId: this.id,
        correlationTag: ack.correlationTag,
        ok: true,
        meta: {
          key: ack.key,
          value: ack.value,
          epoch: ack.epoch,
          lsn: ack.lsn,
          version: ack.version,
          acked: true,
          ackStage: this.standbyAckStage,
          replicaId: this.id
        },
        causalParentEventId: ctx.currentEventId
      });
    }
  }

  private handleWriteAckTimeout(
    lsn: number,
    epoch: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    const ack = this.pendingWriteAcks.get(lsn);
    if (!ack || ack.epoch !== epoch) return;
    ack.ackTimeoutEventId = undefined;
    if (this.availability === "CRASHED" || epoch !== this.epoch) return;

    this.pendingWriteAcks.delete(lsn);
    // Option A (RETURN_TIMEOUT_KEEP_LOCAL): Local commit stays intact in Primary WAL/KV without rollback.
    this.monitor?.onPrimaryWriteAcknowledged(ack.epoch, ack.lsn, false, true);

    ctx.emitTrace({
      type: "REPL_WRITE_ACK_TIMEOUT_UNCERTAIN",
      componentId: this.id,
      requestId: ack.requestId,
      causalParentEventId: event.eventId,
      failureReason: "REPL_WRITE_ACK_TIMEOUT",
      details: {
        epoch: ack.epoch,
        lsn: ack.lsn,
        key: ack.key,
        writeTimeoutBehavior: this.writeTimeoutBehavior,
        locallyAppliedRetained: true
      }
    });

    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "DB_RESPONSE",
      requestId: ack.requestId,
      operation: "WRITE",
      sourceNodeId: this.id,
      targetNodeId: ack.replyToNodeId,
      replyToNodeId: this.id,
      correlationTag: ack.correlationTag,
      ok: false,
      failureReason: "REPL_WRITE_ACK_TIMEOUT",
      meta: {
        key: ack.key,
        value: ack.value,
        epoch: ack.epoch,
        lsn: ack.lsn,
        version: ack.version,
        acked: false,
        uncertainTimeout: true,
        replicaId: this.id
      },
      causalParentEventId: event.eventId
    });
  }

  private updateAllLagMetrics(): void {
    const head = this.getHeadLsn();
    for (const p of this.replicas.values()) {
      p.lagEntries = Math.max(0, head - p.lastAppliedLsn);
    }
  }

  private cancelMaintenanceTimers(ctx: SimulationContext): void {
    if (this.pendingPumpTimerId !== null) {
      ctx.cancel(this.pendingPumpTimerId);
      this.pendingPumpTimerId = null;
    }
    if (this.catchupTimerId !== null) {
      ctx.cancel(this.catchupTimerId);
      this.catchupTimerId = null;
    }
    if (this.walFlushTimerId !== null) {
      ctx.cancel(this.walFlushTimerId);
      this.walFlushTimerId = null;
    }
  }

  private drainActiveAndQueued(reason: string, activeType: string, ctx: SimulationContext): void {
    for (const op of this.activeOps.values()) {
      ctx.cancel(op.timerId);
      ctx.emitTrace({
        type: activeType,
        componentId: this.id,
        requestId: op.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.activeOps.clear();

    for (const queued of this.queue) {
      ctx.emitTrace({
        type: "REQUEST_LOST_IN_CRASH",
        componentId: this.id,
        requestId: queued.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.queue = [];

    for (const ack of this.pendingWriteAcks.values()) {
      if (ack.ackTimeoutEventId !== undefined) {
        ctx.cancel(ack.ackTimeoutEventId);
        ack.ackTimeoutEventId = undefined;
      }
      ctx.emitTrace({
        type: activeType,
        componentId: this.id,
        requestId: ack.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.pendingWriteAcks.clear();
    this.reportMetrics(ctx);
  }

  private rebuildKvFromLog(): void {
    this.kv.clear();
    const versionMap = new Map<string, number>();
    for (const entry of this.log) {
      const nextVer = (versionMap.get(entry.key) ?? 0) + 1;
      versionMap.set(entry.key, nextVer);
      this.kv.set(entry.key, {
        key: entry.key,
        value: entry.value,
        epoch: entry.epoch,
        lsn: entry.lsn,
        version: nextVer,
        writtenAtUs: entry.createdAtUs
      });
    }
  }

  private applyFault(payload: FaultDispatchPayload, ctx: SimulationContext): void {
    if (payload.type === "NODE_CRASH" && this.availability !== "CRASHED") {
      this.availability = "CRASHED";
      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "CRASHED");
      this.drainActiveAndQueued("NODE_CRASHED_DROP", "OPERATION_ABORTED_CRASH", ctx);
      this.cancelMaintenanceTimers(ctx);

      let lostTailCount = 0;
      if (this.crashDurabilityMode === "VOLATILE_TAIL_LOSS") {
        const before = this.log.length;
        this.log = this.log.filter((e) => e.lsn <= this.durableFlushedLsn);
        lostTailCount = before - this.log.length;
        this.nextLsn = this.durableFlushedLsn + 1;
        this.rebuildKvFromLog();
      }

      ctx.emitTrace({
        type: "NODE_CRASHED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "HEALTHY", epoch: this.epoch },
        stateAfter: {
          availability: "CRASHED",
          epoch: this.epoch,
          crashDurabilityMode: this.crashDurabilityMode,
          volatileTailEntriesDropped: lostTailCount,
          survivingHeadLsn: this.getHeadLsn()
        },
        details: { faultId: payload.faultId }
      });
    } else if (payload.type === "NODE_RECOVER" && this.availability !== "HEALTHY") {
      this.availability = "HEALTHY";
      this.generation += 1;
      this.epoch += 1;
      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "HEALTHY");

      // Reconcile cursors cleanly and audit whether any previously acked writes vanished under VOLATILE_TAIL_LOSS
      const head = this.getHeadLsn();
      for (const prog of this.replicas.values()) {
        prog.nextSendLsn = Math.min(prog.nextSendLsn, head + 1);
        prog.lastSentLsn = Math.min(prog.lastSentLsn, head);
        if (this.crashDurabilityMode === "VOLATILE_TAIL_LOSS") {
          prog.nextSendLsn = Math.min(prog.nextSendLsn, this.durableFlushedLsn + 1);
          prog.lastReceivedLsn = Math.min(prog.lastReceivedLsn, head);
          prog.lastAppliedLsn = Math.min(prog.lastAppliedLsn, head);
          prog.lastDurableLsn = Math.min(prog.lastDurableLsn, head);
        }
        prog.lagEntries = Math.max(0, head - prog.lastAppliedLsn);
      }

      this.monitor?.onPrimaryCrashRecovered(this.id, this.epoch, this.log, ctx);
      this.reportMetrics(ctx);

      ctx.emitTrace({
        type: "NODE_RECOVERED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "CRASHED" },
        stateAfter: {
          availability: "HEALTHY",
          generation: this.generation,
          epoch: this.epoch,
          survivingHeadLsn: head
        },
        details: { faultId: payload.faultId }
      });

      this.scheduleReplicationPump(ctx);
      this.scheduleCatchupTick(ctx);
      this.scheduleWalFlushIfNeeded(ctx);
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
