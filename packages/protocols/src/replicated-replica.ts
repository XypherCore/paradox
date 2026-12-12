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
  NODE_DELIVERY_EVENT_KIND,
  cloneAndValidateEnvelope,
  sendOverLink,
  type LinkDirectory,
  type NetworkEnvelope,
  type NodeTelemetrySnapshot,
  type ReplicationConsistencyMode,
  type SimulationMetricsSink
} from "@paradox/components";
import {
  DiskIoFaultModel,
  LocalClockModel,
  applyNodeResilienceFault,
  type DiskIoFaultSnapshot,
  type LocalClockSnapshot,
  type ResilienceMonitor
} from "@paradox/resilience";
import {
  isAtLeastLogId,
  type ConsistencyViolationBehavior,
  type ReplicaCrashPersistence,
  type ReplicationLogEntry,
  type VersionedKvEntry
} from "./types.js";
import type { ReplicationConsistencyMonitor } from "./replication-monitor.js";

export interface ReplicatedReplicaOptions {
  readonly id: string;
  readonly primaryId: string;
  readonly applyLatencyMs: number;
  readonly applyJitterMs?: number | undefined;
  readonly readLatencyMs: number;
  readonly maxConnections: number;
  readonly maxQueueDepth: number;
  readonly maxOutOfOrderBuffer?: number | undefined;
  readonly crashPersistence?: ReplicaCrashPersistence | undefined;
  readonly defaultReadConsistency?: ReplicationConsistencyMode | undefined;
  readonly consistencyViolationBehavior?: ConsistencyViolationBehavior | undefined;
  readonly waitForLsnTimeoutMs?: number | undefined;
  readonly links: LinkDirectory;
  readonly metricsSink?: SimulationMetricsSink | undefined;
  readonly monitor?: ReplicationConsistencyMonitor | undefined;
  readonly resilienceMonitor?: ResilienceMonitor | undefined;
}

export interface ActiveReplicaRead {
  opKey?: string | undefined;
  requestId: string;
  generation: number;
  timerId: string;
  envelope: NetworkEnvelope;
}

export interface PendingConsistencyWaiter {
  requestId: string;
  generation: number;
  minEpoch: number;
  minLsn: number;
  timeoutEventId: string;
  envelope: NetworkEnvelope;
}

export interface ReplicaSerializedSnapshot {
  availability: "HEALTHY" | "CRASHED";
  generation: number;
  knownPrimaryEpoch: number;
  receivedEpoch: number;
  receivedLsn: number;
  appliedEpoch: number;
  appliedLsn: number;
  defaultReadConsistency: ReplicationConsistencyMode;
  consistencyViolationBehavior: ConsistencyViolationBehavior;
  duplicateEntriesIgnored: number;
  outOfOrderEntriesBuffered: number;
  staleMessagesRejected: number;
  divergentTailsTruncated: number;
  log: ReplicationLogEntry[];
  kv: Record<string, VersionedKvEntry>;
  outOfOrderBuffer: Array<[number, ReplicationLogEntry]>;
  activeReads: ActiveReplicaRead[];
  readQueue: NetworkEnvelope[];
  pendingWaiters: PendingConsistencyWaiter[];
  forwardedReads: Record<string, NetworkEnvelope>;
  activeApplyTimerId: string | null;
  localClock?: LocalClockSnapshot;
  lastLocalReplicaClockUs?: number | null;
  diskModel?: DiskIoFaultSnapshot;
  forwardedTimeouts?: Array<[string, string]>;
  pendingCommandRestoreIds?: string[];
}

const REPLICA_READ_DONE_EVENT = "paradox.repl.replica.read_done" as const;
const REPLICA_APPLY_DONE_EVENT = "paradox.repl.replica.apply_done" as const;
const REPLICA_WAIT_TIMEOUT_EVENT = "paradox.repl.replica.wait_timeout" as const;
const REPLICA_FORWARD_TIMEOUT_EVENT = "paradox.repl.replica.forward_timeout" as const;

/**
 * Standby read replica tracking received log tail separate from asynchronously applied KV state,
 * enforcing consistent prefix, epoch-fenced reconciliation, duplicate idempotency, out-of-order
 * buffering/NACK gap requests, and session consistency enforcement policies.
 */
export class ReplicatedReplicaComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "replicated_replica";

  private readonly primaryId: string;
  private applyLatencyUs: number;
  private applyJitterUs: number;
  private readLatencyUs: number;
  private maxConnections: number;
  private maxQueueDepth: number;
  private readonly maxOutOfOrderBuffer: number;
  private readonly crashPersistence: ReplicaCrashPersistence;
  private defaultReadConsistency: ReplicationConsistencyMode;
  private consistencyViolationBehavior: ConsistencyViolationBehavior;
  private readonly waitForLsnTimeoutUs: number;

  private readonly links: LinkDirectory;
  private readonly metricsSink: SimulationMetricsSink | undefined;
  private readonly monitor: ReplicationConsistencyMonitor | undefined;
  private readonly resilienceMonitor: ResilienceMonitor | undefined;

  private localClock: LocalClockModel | undefined;
  private diskModel: DiskIoFaultModel | undefined;
  private localClockUsed = false;
  private diskModelUsed = false;
  private lastLocalReplicaClockUs: number | null = null;

  private availability: "HEALTHY" | "CRASHED" = "HEALTHY";
  private generation = 1;
  private knownPrimaryEpoch = 1;
  private receivedEpoch = 0;
  private receivedLsn = 0;
  private appliedEpoch = 0;
  private appliedLsn = 0;

  private duplicateEntriesIgnored = 0;
  private outOfOrderEntriesBuffered = 0;
  private staleMessagesRejected = 0;
  private divergentTailsTruncated = 0;

  private log: ReplicationLogEntry[] = [];
  private readonly kv = new Map<string, VersionedKvEntry>();
  private readonly outOfOrderBuffer = new Map<number, ReplicationLogEntry>();
  private readonly activeReads = new Map<string, ActiveReplicaRead>();
  private readQueue: NetworkEnvelope[] = [];
  private readonly pendingWaiters = new Map<string, PendingConsistencyWaiter>();
  private readonly forwardedReads = new Map<string, NetworkEnvelope>();
  private readonly forwardedTimeouts = new Map<string, string>();
  private activeApplyTimerId: string | null = null;
  private readonly pendingCommandRestoreIds = new Set<string>();

  public constructor(options: ReplicatedReplicaOptions) {
    if (!Number.isFinite(options.applyLatencyMs) || options.applyLatencyMs < 0) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "applyLatencyMs must be >= 0");
    }
    if (!Number.isFinite(options.readLatencyMs) || options.readLatencyMs < 0) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "readLatencyMs must be >= 0");
    }
    this.id = options.id;
    this.primaryId = options.primaryId;
    this.applyLatencyUs = msToUs(options.applyLatencyMs);
    this.applyJitterUs = options.applyJitterMs !== undefined ? msToUs(options.applyJitterMs) : 0;
    this.readLatencyUs = msToUs(options.readLatencyMs);
    this.maxConnections = options.maxConnections;
    this.maxQueueDepth = options.maxQueueDepth;
    this.maxOutOfOrderBuffer = options.maxOutOfOrderBuffer ?? 1024;
    this.crashPersistence = options.crashPersistence ?? "PERSISTENT_KV";
    this.defaultReadConsistency = options.defaultReadConsistency ?? "EVENTUAL";
    this.consistencyViolationBehavior = options.consistencyViolationBehavior ?? "SERVE_ANYWAY";
    this.waitForLsnTimeoutUs = msToUs(options.waitForLsnTimeoutMs ?? 500);
    this.links = options.links;
    this.metricsSink = options.metricsSink;
    this.monitor = options.monitor;
    this.resilienceMonitor = options.resilienceMonitor;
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
    if (event.kind === REPLICA_READ_DONE_EVENT) {
      const payload = event.payload as { opKey?: string; requestId: string; generation: number };
      this.handleReadDone(payload.opKey ?? payload.requestId, payload.generation, event, ctx);
      return;
    }
    if (event.kind === REPLICA_APPLY_DONE_EVENT) {
      const payload = event.payload as { generation: number };
      this.activeApplyTimerId = null;
      this.handleApplyDone(payload.generation, event, ctx);
      return;
    }
    if (event.kind === REPLICA_WAIT_TIMEOUT_EVENT) {
      const payload = event.payload as { requestId: string; generation: number };
      this.handleWaitTimeout(payload.requestId, payload.generation, event, ctx);
      return;
    }
    if (event.kind === REPLICA_FORWARD_TIMEOUT_EVENT) {
      const payload = event.payload as { fwdKey: string; generation: number };
      this.handleForwardTimeout(payload.fwdKey, payload.generation, event, ctx);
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

  public getReceivedLsn(): number {
    return this.receivedLsn;
  }

  public getAppliedLsn(): number {
    return this.appliedLsn;
  }

  public getKvEntry(key: string): VersionedKvEntry | undefined {
    const entry = this.kv.get(key);
    return entry ? { ...entry } : undefined;
  }

  public getDuplicateEntriesIgnored(): number {
    return this.duplicateEntriesIgnored;
  }

  public getOutOfOrderBufferSize(): number {
    return this.outOfOrderBuffer.size;
  }

  public getStaleMessagesRejected(): number {
    return this.staleMessagesRejected;
  }

  public getDivergentTailsTruncated(): number {
    return this.divergentTailsTruncated;
  }

  public getTelemetry(): NodeTelemetrySnapshot {
    return {
      id: this.id,
      kind: "replicated_replica",
      availability: this.availability,
      activeSlots: this.activeReads.size,
      maxSlots: this.maxConnections,
      queueDepth: this.readQueue.length,
      maxQueueDepth: this.maxQueueDepth,
      extra: {
        generation: this.generation,
        knownPrimaryEpoch: this.knownPrimaryEpoch,
        receivedEpoch: this.receivedEpoch,
        receivedLsn: this.receivedLsn,
        appliedEpoch: this.appliedEpoch,
        appliedLsn: this.appliedLsn,
        crashPersistence: this.crashPersistence,
        defaultReadConsistency: this.defaultReadConsistency,
        consistencyViolationBehavior: this.consistencyViolationBehavior,
        outOfOrderBufferedCount: this.outOfOrderBuffer.size,
        duplicateEntriesIgnored: this.duplicateEntriesIgnored,
        staleMessagesRejected: this.staleMessagesRejected,
        divergentTailsTruncated: this.divergentTailsTruncated,
        pendingConsistencyWaiters: this.pendingWaiters.size,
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
    const ids: string[] = [];
    for (const r of this.activeReads.values()) ids.push(r.timerId);
    for (const w of this.pendingWaiters.values()) ids.push(w.timeoutEventId);
    if (this.activeApplyTimerId !== null) ids.push(this.activeApplyTimerId);
    for (const timeoutId of this.forwardedTimeouts.values()) {
      ids.push(timeoutId);
    }
    for (const restoreId of this.pendingCommandRestoreIds) {
      ids.push(restoreId);
    }
    return ids;
  }

  public isIdle(): boolean {
    return (
      this.activeReads.size === 0 &&
      this.readQueue.length === 0 &&
      this.pendingWaiters.size === 0 &&
      this.forwardedReads.size === 0 &&
      this.activeApplyTimerId === null
    );
  }

  public reconfigureReadConsistency(
    patch: {
      readonly defaultReadConsistency?: ReplicationConsistencyMode | undefined;
      readonly consistencyViolationBehavior?: ConsistencyViolationBehavior | undefined;
    },
    ctx: SimulationContext
  ): void {
    if (patch.defaultReadConsistency !== undefined) {
      this.defaultReadConsistency = patch.defaultReadConsistency;
    }
    if (patch.consistencyViolationBehavior !== undefined) {
      this.consistencyViolationBehavior = patch.consistencyViolationBehavior;
    }
    ctx.emitTrace({
      type: "REPL_CONSISTENCY_RECONFIGURED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateAfter: {
        defaultReadConsistency: this.defaultReadConsistency,
        consistencyViolationBehavior: this.consistencyViolationBehavior
      }
    });
  }

  public onRemoved(ctx: SimulationContext): void {
    this.drainActiveAndQueued("ENTITY_REMOVED", "BRANCH_MUTATION_ENTITY_REMOVED", ctx);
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

  public snapshot(): ReplicaSerializedSnapshot {
    const kvOut: Record<string, VersionedKvEntry> = {};
    for (const k of [...this.kv.keys()].sort()) {
      kvOut[k] = deepCloneJson(this.kv.get(k)!);
    }
    const fwdOut: Record<string, NetworkEnvelope> = {};
    for (const k of [...this.forwardedReads.keys()].sort()) {
      fwdOut[k] = deepCloneJson(this.forwardedReads.get(k)!);
    }
    return {
      availability: this.availability,
      generation: this.generation,
      knownPrimaryEpoch: this.knownPrimaryEpoch,
      receivedEpoch: this.receivedEpoch,
      receivedLsn: this.receivedLsn,
      appliedEpoch: this.appliedEpoch,
      appliedLsn: this.appliedLsn,
      defaultReadConsistency: this.defaultReadConsistency,
      consistencyViolationBehavior: this.consistencyViolationBehavior,
      duplicateEntriesIgnored: this.duplicateEntriesIgnored,
      outOfOrderEntriesBuffered: this.outOfOrderEntriesBuffered,
      staleMessagesRejected: this.staleMessagesRejected,
      divergentTailsTruncated: this.divergentTailsTruncated,
      log: this.log.map((e) => deepCloneJson(e)),
      kv: kvOut,
      outOfOrderBuffer: [...this.outOfOrderBuffer.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([lsn, entry]) => [lsn, deepCloneJson(entry)]),
      activeReads: [...this.activeReads.values()]
        .sort((a, b) => (a.opKey ?? a.requestId).localeCompare(b.opKey ?? b.requestId))
        .map((r) => deepCloneJson(r)),
      readQueue: this.readQueue.map((env) => deepCloneJson(env)),
      pendingWaiters: [...this.pendingWaiters.values()]
        .sort((a, b) => a.requestId.localeCompare(b.requestId))
        .map((w) => deepCloneJson(w)),
      forwardedReads: fwdOut,
      activeApplyTimerId: this.activeApplyTimerId,
      ...(this.localClockUsed && this.localClock
        ? {
            localClock: this.localClock.snapshot(),
            lastLocalReplicaClockUs: this.lastLocalReplicaClockUs
          }
        : {}),
      ...(this.diskModelUsed && this.diskModel ? { diskModel: this.diskModel.snapshot() } : {}),
      ...(this.forwardedTimeouts.size > 0
        ? {
            forwardedTimeouts: [...this.forwardedTimeouts.entries()].sort((a, b) => a[0].localeCompare(b[0]))
          }
        : {}),
      ...(this.pendingCommandRestoreIds.size > 0
        ? { pendingCommandRestoreIds: [...this.pendingCommandRestoreIds].sort() }
        : {})
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid ReplicatedReplica snapshot for ${this.id}`);
    }
    const s = state as Partial<ReplicaSerializedSnapshot>;
    if (
      (s.availability !== "HEALTHY" && s.availability !== "CRASHED") ||
      !Number.isSafeInteger(s.generation) ||
      !Number.isSafeInteger(s.knownPrimaryEpoch) ||
      !Number.isSafeInteger(s.receivedLsn) ||
      !Number.isSafeInteger(s.appliedLsn) ||
      !Array.isArray(s.log) ||
      !s.kv ||
      !Array.isArray(s.outOfOrderBuffer) ||
      !Array.isArray(s.activeReads) ||
      !Array.isArray(s.readQueue) ||
      !Array.isArray(s.pendingWaiters) ||
      !s.forwardedReads
    ) {
      throw new ParadoxError("INVALID_STATE", `Malformed ReplicatedReplica snapshot for ${this.id}`);
    }

    const nextActiveReads = new Map<string, ActiveReplicaRead>();
    for (const raw of s.activeReads) {
      const r = deepCloneJson(raw) as Partial<ActiveReplicaRead>;
      if (typeof r.requestId !== "string" || !Number.isSafeInteger(r.generation) || typeof r.timerId !== "string") {
        throw new ParadoxError("INVALID_STATE", `Malformed activeRead in ReplicatedReplica snapshot for ${this.id}`);
      }
      const restoreKey =
        typeof r.opKey === "string" && r.opKey.length > 0 ? r.opKey : r.requestId;
      nextActiveReads.set(restoreKey, {
        ...(r as ActiveReplicaRead),
        envelope: cloneAndValidateEnvelope(r.envelope, this.id)
      });
    }
    const nextQueue = s.readQueue.map((raw) => cloneAndValidateEnvelope(raw, this.id));
    const nextWaiters = new Map<string, PendingConsistencyWaiter>();
    for (const raw of s.pendingWaiters) {
      const w = deepCloneJson(raw) as Partial<PendingConsistencyWaiter>;
      if (typeof w.requestId !== "string" || typeof w.timeoutEventId !== "string") {
        throw new ParadoxError("INVALID_STATE", `Malformed waiter in ReplicatedReplica snapshot for ${this.id}`);
      }
      nextWaiters.set(w.requestId, {
        ...(w as PendingConsistencyWaiter),
        envelope: cloneAndValidateEnvelope(w.envelope, this.id)
      });
    }
    const nextForwarded = new Map<string, NetworkEnvelope>();
    for (const [k, raw] of Object.entries(s.forwardedReads)) {
      nextForwarded.set(k, cloneAndValidateEnvelope(raw, this.id));
    }

    this.availability = s.availability;
    this.generation = s.generation!;
    this.knownPrimaryEpoch = s.knownPrimaryEpoch!;
    this.receivedEpoch = s.receivedEpoch ?? 0;
    this.receivedLsn = s.receivedLsn!;
    this.appliedEpoch = s.appliedEpoch ?? 0;
    this.appliedLsn = s.appliedLsn!;
    if (s.defaultReadConsistency) this.defaultReadConsistency = s.defaultReadConsistency;
    if (s.consistencyViolationBehavior) this.consistencyViolationBehavior = s.consistencyViolationBehavior;
    this.duplicateEntriesIgnored = s.duplicateEntriesIgnored ?? 0;
    this.outOfOrderEntriesBuffered = s.outOfOrderEntriesBuffered ?? 0;
    this.staleMessagesRejected = s.staleMessagesRejected ?? 0;
    this.divergentTailsTruncated = s.divergentTailsTruncated ?? 0;
    this.log = s.log.map((e) => deepCloneJson(e));
    this.kv.clear();
    for (const [k, v] of Object.entries(s.kv)) this.kv.set(k, deepCloneJson(v));
    this.outOfOrderBuffer.clear();
    for (const [lsn, entry] of s.outOfOrderBuffer) this.outOfOrderBuffer.set(lsn, deepCloneJson(entry));
    this.activeReads.clear();
    for (const [k, v] of nextActiveReads) this.activeReads.set(k, v);
    this.readQueue = nextQueue;
    this.pendingWaiters.clear();
    for (const [k, v] of nextWaiters) this.pendingWaiters.set(k, v);
    this.forwardedReads.clear();
    for (const [k, v] of nextForwarded) this.forwardedReads.set(k, v);
    this.activeApplyTimerId = s.activeApplyTimerId ?? null;
    if (s.localClock !== undefined) {
      this.localClockUsed = true;
      this.ensureLocalClock().restore(s.localClock);
      this.lastLocalReplicaClockUs = s.lastLocalReplicaClockUs ?? null;
    } else {
      this.localClock = undefined;
      this.localClockUsed = false;
      this.lastLocalReplicaClockUs = null;
    }
    if (s.diskModel !== undefined) {
      this.diskModelUsed = true;
      this.ensureDiskModel().restore(s.diskModel);
    } else {
      this.diskModel = undefined;
      this.diskModelUsed = false;
    }
    this.forwardedTimeouts.clear();
    if (Array.isArray(s.forwardedTimeouts)) {
      for (const pair of s.forwardedTimeouts) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
          this.forwardedTimeouts.set(pair[0], pair[1]);
        }
      }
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

    if (envelope.kind === "REPL_APPEND_REQ") {
      this.handleAppendReq(envelope, event, ctx);
      return;
    }

    if (envelope.kind === "REPL_FORWARD_RESP") {
      this.handleForwardResp(envelope, event, ctx);
      return;
    }

    if (envelope.kind !== "DB_REQUEST") {
      return;
    }

    if (envelope.operation === "WRITE") {
      ctx.emitTrace({
        type: "REPL_REPLICA_WRITE_REJECTED",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId: event.causalParentEventId,
        failureReason: "READ_ONLY_REPLICA"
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
        failureReason: "READ_ONLY_REPLICA",
        causalParentEventId: event.eventId
      });
      return;
    }

    const consistency = envelope.meta?.consistency ?? this.defaultReadConsistency;
    const minRequired =
      consistency === "MONOTONIC_READS"
        ? { epoch: envelope.meta?.minReadEpoch ?? 0, lsn: envelope.meta?.minReadLsn ?? 0 }
        : consistency === "READ_YOUR_WRITES"
          ? { epoch: envelope.meta?.minWriteEpoch ?? 0, lsn: envelope.meta?.minWriteLsn ?? 0 }
          : { epoch: 0, lsn: 0 };

    if (consistency === "PRIMARY_LOCAL_READ") {
      if (this.consistencyViolationBehavior === "FORWARD_TO_PRIMARY") {
        this.forwardReadToPrimary(envelope, event.eventId, ctx);
        return;
      }
      if (this.consistencyViolationBehavior === "SERVE_ANYWAY") {
        this.admitOrQueueRead(envelope, event.eventId, ctx);
        return;
      }
      // Replicas cannot safely certify Primary-Local Read freshness locally without contacting Primary.
      const reason =
        this.consistencyViolationBehavior === "WAIT_FOR_LSN"
          ? "PRIMARY_REQUIRED_503"
          : "CONSISTENCY_UNMET_503";
      ctx.emitTrace({
        type: "REPL_CONSISTENCY_REJECTED_503",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId: event.eventId,
        failureReason: reason,
        details: { consistency, appliedLsn: this.appliedLsn, appliedEpoch: this.appliedEpoch }
      });
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "DB_RESPONSE",
        requestId: envelope.requestId,
        operation: "READ",
        sourceNodeId: this.id,
        targetNodeId: envelope.replyToNodeId,
        replyToNodeId: this.id,
        correlationTag: envelope.correlationTag,
        ok: false,
        failureReason: reason,
        causalParentEventId: event.eventId
      });
      return;
    }

    const currentPos = { epoch: this.appliedEpoch, lsn: this.appliedLsn };
    if (
      (minRequired.epoch > 0 || minRequired.lsn > 0) &&
      !isAtLeastLogId(currentPos, minRequired)
    ) {
      if (this.consistencyViolationBehavior === "FAIL_UNMET_503") {
        ctx.emitTrace({
          type: "REPL_CONSISTENCY_REJECTED_503",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: event.eventId,
          failureReason: "CONSISTENCY_UNMET_503",
          details: { consistency, currentPos, minRequired }
        });
        sendOverLink(ctx, this.links, {
          messageId: ctx.nextEntityId("msg"),
          kind: "DB_RESPONSE",
          requestId: envelope.requestId,
          operation: "READ",
          sourceNodeId: this.id,
          targetNodeId: envelope.replyToNodeId,
          replyToNodeId: this.id,
          correlationTag: envelope.correlationTag,
          ok: false,
          failureReason: "CONSISTENCY_UNMET_503",
          causalParentEventId: event.eventId
        });
        return;
      }
      if (this.consistencyViolationBehavior === "FORWARD_TO_PRIMARY") {
        this.forwardReadToPrimary(envelope, event.eventId, ctx);
        return;
      }
      if (this.consistencyViolationBehavior === "WAIT_FOR_LSN") {
        if (this.pendingWaiters.size >= this.maxQueueDepth) {
          sendOverLink(ctx, this.links, {
            messageId: ctx.nextEntityId("msg"),
            kind: "DB_RESPONSE",
            requestId: envelope.requestId,
            operation: "READ",
            sourceNodeId: this.id,
            targetNodeId: envelope.replyToNodeId,
            replyToNodeId: this.id,
            correlationTag: envelope.correlationTag,
            ok: false,
            failureReason: "DB_SATURATED_503",
            causalParentEventId: event.eventId
          });
          return;
        }
        const timeoutEventId = ctx.schedule({
          timestampUs: addSimTimeUs(ctx.virtualTimeUs, this.waitForLsnTimeoutUs),
          priority: EventPriority.COMPONENT_WORK,
          kind: REPLICA_WAIT_TIMEOUT_EVENT,
          targetComponentId: this.id,
          causalParentEventId: event.eventId,
          payload: { requestId: envelope.requestId, generation: this.generation }
        });
        this.pendingWaiters.set(envelope.requestId, {
          requestId: envelope.requestId,
          generation: this.generation,
          minEpoch: minRequired.epoch,
          minLsn: minRequired.lsn,
          timeoutEventId,
          envelope
        });
        ctx.emitTrace({
          type: "REPL_CONSISTENCY_WAIT_STARTED",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: event.eventId,
          details: { consistency, currentPos, minRequired }
        });
        return;
      }
      // SERVE_ANYWAY falls through to normal read below so invariant detector observes any anomaly/violation cleanly.
    }

    this.admitOrQueueRead(envelope, event.eventId, ctx);
  }

  private forwardReadToPrimary(envelope: NetworkEnvelope, causalEventId: string, ctx: SimulationContext): void {
    const fwdKey =
      envelope.correlationTag !== undefined
        ? `${envelope.requestId}::${envelope.correlationTag}`
        : envelope.requestId;
    this.forwardedReads.set(fwdKey, envelope);
    if (ctx.virtualTimeUs <= MAX_VIRTUAL_TIME_US - this.waitForLsnTimeoutUs) {
      const timeoutEventId = ctx.schedule({
        timestampUs: addSimTimeUs(ctx.virtualTimeUs, this.waitForLsnTimeoutUs),
        priority: EventPriority.COMPONENT_WORK,
        kind: REPLICA_FORWARD_TIMEOUT_EVENT,
        targetComponentId: this.id,
        causalParentEventId: causalEventId,
        payload: { fwdKey, generation: this.generation }
      });
      this.forwardedTimeouts.set(fwdKey, timeoutEventId);
    }
    ctx.emitTrace({
      type: "REPL_READ_FORWARDED_TO_PRIMARY",
      componentId: this.id,
      targetId: this.primaryId,
      requestId: envelope.requestId,
      causalParentEventId: causalEventId
    });
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "REPL_FORWARD_READ",
      requestId: envelope.requestId,
      operation: "READ",
      sourceNodeId: this.id,
      targetNodeId: this.primaryId,
      replyToNodeId: this.id,
      correlationTag: `${String(this.generation)}|${fwdKey}`,
      ...(envelope.meta !== undefined ? { meta: deepCloneJson(envelope.meta) } : {}),
      causalParentEventId: causalEventId
    });
  }

  private handleForwardResp(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    const genPrefix = `${String(this.generation)}|`;
    let fwdKey: string;
    if (envelope.correlationTag !== undefined && envelope.correlationTag.startsWith(genPrefix)) {
      fwdKey = envelope.correlationTag.slice(genPrefix.length);
    } else if (envelope.correlationTag === String(this.generation)) {
      fwdKey = envelope.requestId;
    } else {
      return;
    }
    const orig = this.forwardedReads.get(fwdKey);
    if (!orig) return;
    this.forwardedReads.delete(fwdKey);
    const timeoutId = this.forwardedTimeouts.get(fwdKey);
    if (timeoutId !== undefined) {
      ctx.cancel(timeoutId);
      this.forwardedTimeouts.delete(fwdKey);
    }

    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "DB_RESPONSE",
      requestId: orig.requestId,
      operation: "READ",
      sourceNodeId: this.id,
      targetNodeId: orig.replyToNodeId,
      replyToNodeId: this.id,
      correlationTag: orig.correlationTag,
      ok: envelope.ok,
      failureReason: envelope.failureReason,
      ...(envelope.meta !== undefined ? { meta: deepCloneJson(envelope.meta) } : {}),
      causalParentEventId: event.eventId
    });
  }

  private handleForwardTimeout(
    fwdKey: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) return;
    this.forwardedTimeouts.delete(fwdKey);
    const orig = this.forwardedReads.get(fwdKey);
    if (!orig) return;
    this.forwardedReads.delete(fwdKey);
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "DB_RESPONSE",
      requestId: orig.requestId,
      operation: "READ",
      sourceNodeId: this.id,
      targetNodeId: orig.replyToNodeId,
      replyToNodeId: this.id,
      correlationTag: orig.correlationTag,
      ok: false,
      failureReason: "FORWARD_READ_TIMEOUT_504",
      causalParentEventId: event.eventId
    });
  }

  private handleWaitTimeout(
    requestId: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) return;
    const w = this.pendingWaiters.get(requestId);
    if (!w) return;
    this.pendingWaiters.delete(requestId);

    ctx.emitTrace({
      type: "REPL_CONSISTENCY_WAIT_TIMEOUT",
      componentId: this.id,
      requestId,
      causalParentEventId: event.eventId,
      failureReason: "CONSISTENCY_WAIT_TIMEOUT_503"
    });
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "DB_RESPONSE",
      requestId: w.envelope.requestId,
      operation: "READ",
      sourceNodeId: this.id,
      targetNodeId: w.envelope.replyToNodeId,
      replyToNodeId: this.id,
      correlationTag: w.envelope.correlationTag,
      ok: false,
      failureReason: "CONSISTENCY_WAIT_TIMEOUT_503",
      causalParentEventId: event.eventId
    });
  }

  private admitOrQueueRead(envelope: NetworkEnvelope, causalEventId: string, ctx: SimulationContext): void {
    if (this.activeReads.size < this.maxConnections) {
      this.startRead(envelope, causalEventId, ctx);
      return;
    }
    if (this.readQueue.length < this.maxQueueDepth) {
      this.readQueue.push(envelope);
      this.reportMetrics(ctx);
      return;
    }
    ctx.emitTrace({
      type: "DB_SATURATED_503",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId: causalEventId,
      failureReason: "DB_SATURATED_503"
    });
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "DB_RESPONSE",
      requestId: envelope.requestId,
      operation: "READ",
      sourceNodeId: this.id,
      targetNodeId: envelope.replyToNodeId,
      replyToNodeId: this.id,
      correlationTag: envelope.correlationTag,
      ok: false,
      failureReason: "DB_SATURATED_503",
      causalParentEventId: causalEventId
    });
  }

  private startRead(envelope: NetworkEnvelope, causalEventId: string, ctx: SimulationContext): void {
    let diskExtraUs = 0;
    if (this.diskModelUsed && this.diskModel) {
      const slowEval = this.diskModel.evaluateSlowDelay("READ", ctx.getPrng(`${this.id}:disk`));
      if (slowEval.slowed && slowEval.extraDelayUs > 0) {
        diskExtraUs = slowEval.extraDelayUs;
        this.resilienceMonitor?.recordDiskSlowIo(diskExtraUs);
      }
    }
    const doneAtUs = addSimTimeUs(ctx.virtualTimeUs, this.readLatencyUs + diskExtraUs);
    const currentGen = this.generation;
    const opKey =
      this.activeReads.has(envelope.requestId) || envelope.correlationTag !== undefined
        ? `${envelope.requestId}::${envelope.messageId}`
        : envelope.requestId;
    const timerId = ctx.schedule({
      timestampUs: doneAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: REPLICA_READ_DONE_EVENT,
      targetComponentId: this.id,
      causalParentEventId: causalEventId,
      payload: {
        requestId: envelope.requestId,
        generation: currentGen,
        ...(opKey !== envelope.requestId ? { opKey } : {})
      }
    });
    this.activeReads.set(opKey, {
      ...(opKey !== envelope.requestId ? { opKey } : {}),
      requestId: envelope.requestId,
      generation: currentGen,
      timerId,
      envelope
    });
    this.reportMetrics(ctx);
  }

  private handleReadDone(
    opKey: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) return;
    const op = this.activeReads.get(opKey);
    if (!op) return;
    this.activeReads.delete(opKey);
    const requestId = op.requestId;

    if (this.diskModelUsed && this.diskModel) {
      const ioEval = this.diskModel.evaluateFailure("READ");
      if (!ioEval.ok) {
        this.resilienceMonitor?.recordDiskIoError();
        ctx.emitTrace({
          type: "DISK_IO_ERROR",
          componentId: this.id,
          requestId,
          causalParentEventId: event.eventId,
          failureReason: "DISK_IO_ERROR",
          details: { operation: "READ" }
        });
        sendOverLink(ctx, this.links, {
          messageId: ctx.nextEntityId("msg"),
          kind: "DB_RESPONSE",
          requestId: op.envelope.requestId,
          operation: "READ",
          sourceNodeId: this.id,
          targetNodeId: op.envelope.replyToNodeId,
          replyToNodeId: this.id,
          correlationTag: op.envelope.correlationTag,
          ok: false,
          failureReason: "DISK_IO_ERROR",
          causalParentEventId: event.eventId
        });
        if (this.availability === "HEALTHY" && this.activeReads.size < this.maxConnections && this.readQueue.length > 0) {
          const next = this.readQueue.shift()!;
          this.startRead(next, event.eventId, ctx);
        } else {
          this.reportMetrics(ctx);
        }
        return;
      }
    }

    const key = op.envelope.meta?.key ?? "k1";
    const entry = this.kv.get(key);
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "DB_RESPONSE",
      requestId: op.envelope.requestId,
      operation: "READ",
      sourceNodeId: this.id,
      targetNodeId: op.envelope.replyToNodeId,
      replyToNodeId: this.id,
      correlationTag: op.envelope.correlationTag,
      ok: true,
      meta: {
        key,
        value: entry?.value,
        epoch: this.appliedEpoch,
        lsn: this.appliedLsn,
        version: entry?.version ?? 0,
        replicaId: this.id
      },
      causalParentEventId: event.eventId
    });

    if (this.availability === "HEALTHY" && this.activeReads.size < this.maxConnections && this.readQueue.length > 0) {
      const next = this.readQueue.shift()!;
      this.startRead(next, event.eventId, ctx);
    } else {
      this.reportMetrics(ctx);
    }
  }

  private handleAppendReq(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    const meta = envelope.meta;
    if (!meta) return;
    const msgEpoch = meta.epoch ?? 0;

    if (msgEpoch < this.knownPrimaryEpoch) {
      this.staleMessagesRejected += 1;
      this.monitor?.recordStaleMessageRejected();
      ctx.emitTrace({
        type: "REPL_STALE_MESSAGE_REJECTED",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId: event.causalParentEventId,
        details: { msgEpoch, knownPrimaryEpoch: this.knownPrimaryEpoch }
      });
      return;
    }

    if (msgEpoch > this.knownPrimaryEpoch) {
      this.knownPrimaryEpoch = msgEpoch;
      // Purge stale out-of-order entries from older epochs cleanly
      for (const [oooLsn, oooEntry] of this.outOfOrderBuffer.entries()) {
        if (oooEntry.epoch < msgEpoch) {
          this.outOfOrderBuffer.delete(oooLsn);
        }
      }
    }

    if (this.localClockUsed || meta.senderLocalTimeUs !== undefined) {
      const localNowUs = this.ensureLocalClock().nowUs(ctx.virtualTimeUs);
      if (
        (this.lastLocalReplicaClockUs !== null && localNowUs < this.lastLocalReplicaClockUs) ||
        (meta.senderLocalTimeUs !== undefined && localNowUs < meta.senderLocalTimeUs)
      ) {
        this.resilienceMonitor?.recordClockSkewAnomaly();
        ctx.emitTrace({
          type: "CLOCK_SKEW_ANOMALY",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: event.eventId,
          details: {
            replicaLocalTimeUs: localNowUs,
            senderLocalTimeUs: meta.senderLocalTimeUs,
            prevReplicaLocalTimeUs: this.lastLocalReplicaClockUs,
            canonicalTimeUs: ctx.virtualTimeUs
          }
        });
      }
      this.lastLocalReplicaClockUs = localNowUs;
    }

    const prevLsn = meta.prevLsn ?? 0;
    const prevEpoch = meta.prevEpoch ?? 0;
    const incoming = meta.entries ?? [];

    if (incoming.length > 0 && this.crashPersistence === "PERSISTENT_KV" && this.diskModelUsed && this.diskModel) {
      const ioEval = this.diskModel.evaluateIoOperation("WRITE", ctx.getPrng(`${this.id}:disk`));
      if (!ioEval.ok) {
        this.resilienceMonitor?.recordDiskIoError();
        ctx.emitTrace({
          type: "REPL_DISK_WRITE_FAILED",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: event.eventId,
          failureReason: "REPL_DISK_WRITE_FAILED",
          details: { epoch: msgEpoch, currentReceivedLsn: this.receivedLsn }
        });
        sendOverLink(ctx, this.links, {
          messageId: ctx.nextEntityId("msg"),
          kind: "REPL_APPEND_ACK",
          requestId: `nack-disk-${this.id}-${String(msgEpoch)}-${String(this.receivedLsn)}`,
          operation: "WRITE",
          sourceNodeId: this.id,
          targetNodeId: this.primaryId,
          replyToNodeId: this.id,
          ok: false,
          failureReason: "REPL_DISK_WRITE_FAILED",
          meta: {
            epoch: msgEpoch,
            replicaId: this.id,
            ackStage: "LOG_RECEIVED",
            receivedEpoch: this.receivedEpoch,
            receivedLsn: this.receivedLsn,
            appliedEpoch: this.appliedEpoch,
            appliedLsn: this.appliedLsn,
            durable: false
          },
          causalParentEventId: event.eventId
        });
        return;
      }
    }

    // Empty heartbeat/reconciliation after Primary recovery checks whether Replica has orphan volatile suffix ahead of Primary
    if (incoming.length === 0) {
      const primaryHead = meta.expectedLsn ?? prevLsn;
      if (this.receivedLsn > primaryHead) {
        this.truncateDivergentTail(primaryHead, ctx);
      } else if (prevLsn > 0 && prevLsn <= this.receivedLsn && this.log[prevLsn - 1]?.epoch !== prevEpoch) {
        const truncateTo = Math.max(0, prevLsn - 1);
        this.truncateDivergentTail(truncateTo, ctx);
      }
      this.sendAck("LOG_RECEIVED", msgEpoch, event.eventId, ctx);
      return;
    }

    // Gap ahead of receivedLsn -> buffer out-of-order entries & request missing entries via REPL_NACK_GAP
    if (prevLsn > this.receivedLsn) {
      for (const item of incoming) {
        if (this.outOfOrderBuffer.has(item.lsn)) {
          const existing = this.outOfOrderBuffer.get(item.lsn)!;
          if (existing.epoch === item.epoch) {
            this.duplicateEntriesIgnored += 1;
            this.monitor?.recordDuplicateIgnored();
            ctx.emitTrace({
              type: "REPL_DUPLICATE_IGNORED",
              componentId: this.id,
              causalParentEventId: event.eventId,
              details: { epoch: item.epoch, lsn: item.lsn }
            });
            continue;
          }
          if (item.epoch < existing.epoch) {
            continue;
          }
        }
        if (this.outOfOrderBuffer.size >= this.maxOutOfOrderBuffer) {
          ctx.emitTrace({
            type: "REPL_OOO_BUFFER_FULL",
            componentId: this.id,
            causalParentEventId: event.eventId,
            failureReason: "REPL_BUFFER_FULL",
            details: { maxOutOfOrderBuffer: this.maxOutOfOrderBuffer, droppedLsn: item.lsn }
          });
          continue;
        }
        this.outOfOrderBuffer.set(item.lsn, {
          epoch: item.epoch,
          lsn: item.lsn,
          key: item.key,
          value: item.value,
          createdAtUs: item.writtenAtUs,
          causalParentEventId: event.eventId,
          primaryDurableAtWrite: false,
          durableOnPrimaryNow: false
        });
        this.outOfOrderEntriesBuffered += 1;
        this.monitor?.recordOutOfOrderBuffered();
        ctx.emitTrace({
          type: "REPL_OUT_OF_ORDER_BUFFERED",
          componentId: this.id,
          causalParentEventId: event.eventId,
          details: { epoch: item.epoch, lsn: item.lsn, receivedLsn: this.receivedLsn }
        });
      }

      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "REPL_NACK_GAP",
        requestId: envelope.requestId,
        operation: "WRITE",
        sourceNodeId: this.id,
        targetNodeId: this.primaryId,
        replyToNodeId: this.id,
        meta: {
          epoch: msgEpoch,
          replicaId: this.id,
          expectedLsn: this.receivedLsn + 1,
          receivedLsn: this.receivedLsn,
          appliedLsn: this.appliedLsn
        },
        causalParentEventId: event.eventId
      });
      return;
    }

    // Check matching epoch anchor at prevLsn
    if (prevLsn > 0) {
      const existingAtPrev = this.log[prevLsn - 1];
      if (!existingAtPrev || existingAtPrev.epoch !== prevEpoch) {
        const truncateTo = Math.max(0, prevLsn - 1);
        this.truncateDivergentTail(truncateTo, ctx);
        sendOverLink(ctx, this.links, {
          messageId: ctx.nextEntityId("msg"),
          kind: "REPL_NACK_GAP",
          requestId: envelope.requestId,
          operation: "WRITE",
          sourceNodeId: this.id,
          targetNodeId: this.primaryId,
          replyToNodeId: this.id,
          meta: {
            epoch: msgEpoch,
            replicaId: this.id,
            mismatch: true,
            expectedLsn: this.receivedLsn + 1,
            receivedLsn: this.receivedLsn,
            appliedLsn: this.appliedLsn
          },
          causalParentEventId: event.eventId
        });
        return;
      }
    }

    let appendedNew = false;
    for (const item of incoming) {
      if (item.lsn <= this.receivedLsn) {
        const existing = this.log[item.lsn - 1];
        if (existing && existing.epoch === item.epoch) {
          this.duplicateEntriesIgnored += 1;
          this.monitor?.recordDuplicateIgnored();
          ctx.emitTrace({
            type: "REPL_DUPLICATE_IGNORED",
            componentId: this.id,
            causalParentEventId: event.eventId,
            details: { epoch: item.epoch, lsn: item.lsn }
          });
          continue;
        }
        if (existing && item.epoch > existing.epoch) {
          // Newer recovery epoch overrides conflicting uncommitted tail from earlier crashed epoch
          this.truncateDivergentTail(item.lsn - 1, ctx);
        } else {
          continue;
        }
      }

      if (item.lsn === this.receivedLsn + 1) {
        this.appendReceivedEntry({
          epoch: item.epoch,
          lsn: item.lsn,
          key: item.key,
          value: item.value,
          createdAtUs: item.writtenAtUs,
          causalParentEventId: event.eventId,
          primaryDurableAtWrite: false,
          durableOnPrimaryNow: false
        });
        appendedNew = true;

        // Drain contiguous entries from out-of-order buffer cleanly
        while (this.outOfOrderBuffer.has(this.receivedLsn + 1)) {
          const nextBuffered = this.outOfOrderBuffer.get(this.receivedLsn + 1)!;
          this.outOfOrderBuffer.delete(this.receivedLsn + 1);
          if (nextBuffered.epoch >= this.knownPrimaryEpoch) {
            this.appendReceivedEntry(nextBuffered);
          }
        }
      } else if (item.lsn > this.receivedLsn + 1) {
        if (!this.outOfOrderBuffer.has(item.lsn) && this.outOfOrderBuffer.size < this.maxOutOfOrderBuffer) {
          this.outOfOrderBuffer.set(item.lsn, {
            epoch: item.epoch,
            lsn: item.lsn,
            key: item.key,
            value: item.value,
            createdAtUs: item.writtenAtUs,
            causalParentEventId: event.eventId,
            primaryDurableAtWrite: false,
            durableOnPrimaryNow: false
          });
          this.outOfOrderEntriesBuffered += 1;
          this.monitor?.recordOutOfOrderBuffered();
        }
      }
    }

    if (appendedNew) {
      ctx.emitTrace({
        type: "REPL_LOG_RECEIVED",
        componentId: this.id,
        causalParentEventId: event.eventId,
        details: {
          epoch: this.receivedEpoch,
          receivedLsn: this.receivedLsn,
          appliedLsn: this.appliedLsn,
          durable: this.crashPersistence === "PERSISTENT_KV"
        }
      });
    }

    this.sendAck("LOG_RECEIVED", msgEpoch, event.eventId, ctx);
    this.ensureApplierScheduled(ctx);
  }

  private appendReceivedEntry(entry: ReplicationLogEntry): void {
    this.log.push(entry);
    this.receivedLsn = entry.lsn;
    this.receivedEpoch = entry.epoch;
  }

  private truncateDivergentTail(keepThroughLsn: number, ctx: SimulationContext): void {
    const cleanTarget = Math.max(0, Math.min(keepThroughLsn, this.log.length));
    this.log = this.log.slice(0, cleanTarget);
    this.receivedLsn = cleanTarget > 0 ? this.log[cleanTarget - 1]!.lsn : 0;
    this.receivedEpoch = cleanTarget > 0 ? this.log[cleanTarget - 1]!.epoch : 0;

    for (const lsnKey of this.outOfOrderBuffer.keys()) {
      if (lsnKey > this.receivedLsn) {
        this.outOfOrderBuffer.delete(lsnKey);
      }
    }

    if (this.appliedLsn > this.receivedLsn) {
      this.appliedLsn = this.receivedLsn;
      this.appliedEpoch = this.receivedEpoch;
      this.rebuildKvThroughApplied();
    }

    this.divergentTailsTruncated += 1;
    this.monitor?.recordDivergentTailReconciled();
    ctx.emitTrace({
      type: "REPL_DIVERGENT_TAIL_TRUNCATED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      details: { truncatedToLsn: this.receivedLsn, knownPrimaryEpoch: this.knownPrimaryEpoch }
    });
  }

  private rebuildKvThroughApplied(): void {
    this.kv.clear();
    const versionMap = new Map<string, number>();
    for (const entry of this.log) {
      if (entry.lsn > this.appliedLsn) break;
      const ver = (versionMap.get(entry.key) ?? 0) + 1;
      versionMap.set(entry.key, ver);
      this.kv.set(entry.key, {
        key: entry.key,
        value: entry.value,
        epoch: entry.epoch,
        lsn: entry.lsn,
        version: ver,
        writtenAtUs: entry.createdAtUs
      });
    }
  }

  private ensureApplierScheduled(ctx: SimulationContext): void {
    if (this.availability !== "HEALTHY" || this.activeApplyTimerId !== null || this.appliedLsn >= this.receivedLsn) {
      return;
    }
    const jitter =
      this.applyJitterUs > 0 ? ctx.getPrng(`${this.id}:apply`).nextInt(0, this.applyJitterUs + 1) : 0;
    let diskExtraUs = 0;
    if (this.diskModelUsed && this.diskModel) {
      const slowEval = this.diskModel.evaluateSlowDelay("WRITE", ctx.getPrng(`${this.id}:disk`));
      if (slowEval.slowed && slowEval.extraDelayUs > 0) {
        diskExtraUs = slowEval.extraDelayUs;
        this.resilienceMonitor?.recordDiskSlowIo(diskExtraUs);
      }
    }
    this.activeApplyTimerId = ctx.schedule({
      timestampUs: addSimTimeUs(ctx.virtualTimeUs, this.applyLatencyUs + jitter + diskExtraUs),
      priority: EventPriority.COMPONENT_WORK,
      kind: REPLICA_APPLY_DONE_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId,
      payload: { generation: this.generation }
    });
  }

  private handleApplyDone(generation: number, event: SimulationEvent, ctx: SimulationContext): void {
    if (this.availability !== "HEALTHY" || generation !== this.generation) return;
    if (this.appliedLsn >= this.receivedLsn) return;

    const nextIdx = this.appliedLsn; // 0-indexed into 1-indexed log
    const entry = this.log[nextIdx];
    if (!entry) return;

    this.monitor?.checkReplicaPrefixApply(this.id, this.appliedLsn, entry, ctx);

    const prevVer = this.kv.get(entry.key)?.version ?? 0;
    this.kv.set(entry.key, {
      key: entry.key,
      value: entry.value,
      epoch: entry.epoch,
      lsn: entry.lsn,
      version: prevVer + 1,
      writtenAtUs: entry.createdAtUs
    });
    this.appliedLsn = entry.lsn;
    this.appliedEpoch = entry.epoch;

    ctx.emitTrace({
      type: "REPL_ENTRY_APPLIED",
      componentId: this.id,
      causalParentEventId: event.eventId,
      details: {
        epoch: entry.epoch,
        lsn: entry.lsn,
        key: entry.key,
        value: entry.value,
        appliedLsn: this.appliedLsn,
        receivedLsn: this.receivedLsn
      }
    });

    // Release any WAIT_FOR_LSN consistency waiters satisfied by new applied position
    const currentPos = { epoch: this.appliedEpoch, lsn: this.appliedLsn };
    const satisfiedIds: string[] = [];
    for (const w of this.pendingWaiters.values()) {
      if (isAtLeastLogId(currentPos, { epoch: w.minEpoch, lsn: w.minLsn })) {
        satisfiedIds.push(w.requestId);
      }
    }
    for (const reqId of satisfiedIds) {
      const w = this.pendingWaiters.get(reqId);
      if (!w) continue;
      this.pendingWaiters.delete(reqId);
      ctx.cancel(w.timeoutEventId);
      ctx.emitTrace({
        type: "REPL_CONSISTENCY_WAITER_RESOLVED",
        componentId: this.id,
        requestId: w.requestId,
        causalParentEventId: event.eventId,
        details: { appliedPos: currentPos }
      });
      this.admitOrQueueRead(w.envelope, event.eventId, ctx);
    }

    this.sendAck("APPLIED", this.knownPrimaryEpoch, event.eventId, ctx);
    if (this.appliedLsn < this.receivedLsn) {
      this.ensureApplierScheduled(ctx);
    }
  }

  private sendAck(
    ackStage: "LOG_RECEIVED" | "APPLIED",
    epoch: number,
    causalEventId: string,
    ctx: SimulationContext
  ): void {
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "REPL_APPEND_ACK",
      requestId: `ack-${this.id}-${String(epoch)}-${String(this.receivedLsn)}-${String(this.appliedLsn)}`,
      operation: "WRITE",
      sourceNodeId: this.id,
      targetNodeId: this.primaryId,
      replyToNodeId: this.id,
      ok: true,
      meta: {
        epoch,
        replicaId: this.id,
        ackStage,
        receivedEpoch: this.receivedEpoch,
        receivedLsn: this.receivedLsn,
        appliedEpoch: this.appliedEpoch,
        appliedLsn: this.appliedLsn,
        durable:
          this.crashPersistence === "PERSISTENT_KV" &&
          !(this.diskModelUsed && this.diskModel !== undefined && this.diskModel.getFailureMode() !== "NONE")
      },
      causalParentEventId: causalEventId
    });
  }

  private drainActiveAndQueued(reason: string, activeType: string, ctx: SimulationContext): void {
    if (this.activeApplyTimerId !== null) {
      ctx.cancel(this.activeApplyTimerId);
      this.activeApplyTimerId = null;
    }
    for (const op of this.activeReads.values()) {
      ctx.cancel(op.timerId);
      ctx.emitTrace({
        type: activeType,
        componentId: this.id,
        requestId: op.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.activeReads.clear();

    for (const w of this.pendingWaiters.values()) {
      ctx.cancel(w.timeoutEventId);
      ctx.emitTrace({
        type: activeType,
        componentId: this.id,
        requestId: w.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.pendingWaiters.clear();

    for (const q of this.readQueue) {
      ctx.emitTrace({
        type: "REQUEST_LOST_IN_CRASH",
        componentId: this.id,
        requestId: q.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.readQueue = [];
    for (const timeoutId of this.forwardedTimeouts.values()) {
      ctx.cancel(timeoutId);
    }
    this.forwardedTimeouts.clear();
    this.forwardedReads.clear();
    this.outOfOrderBuffer.clear();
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
      this.drainActiveAndQueued("NODE_CRASHED_DROP", "OPERATION_ABORTED_CRASH", ctx);

      if (this.crashPersistence === "VOLATILE_RESET") {
        this.log = [];
        this.kv.clear();
        this.receivedEpoch = 0;
        this.receivedLsn = 0;
        this.appliedEpoch = 0;
        this.appliedLsn = 0;
      }

      ctx.emitTrace({
        type: "NODE_CRASHED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "HEALTHY" },
        stateAfter: {
          availability: "CRASHED",
          crashPersistence: this.crashPersistence,
          survivingAppliedLsn: this.appliedLsn
        },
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
        stateAfter: {
          availability: "HEALTHY",
          generation: this.generation,
          appliedLsn: this.appliedLsn,
          receivedLsn: this.receivedLsn
        },
        details: { faultId: payload.faultId }
      });

      this.ensureApplierScheduled(ctx);
      if (this.links.getLinkId(this.id, this.primaryId)) {
        sendOverLink(ctx, this.links, {
          messageId: ctx.nextEntityId("msg"),
          kind: "REPL_NACK_GAP",
          requestId: `recover-${this.id}-${String(this.generation)}`,
          operation: "WRITE",
          sourceNodeId: this.id,
          targetNodeId: this.primaryId,
          replyToNodeId: this.id,
          meta: {
            epoch: this.knownPrimaryEpoch,
            replicaId: this.id,
            expectedLsn: this.receivedLsn + 1,
            receivedLsn: this.receivedLsn,
            appliedLsn: this.appliedLsn
          },
          causalParentEventId: ctx.currentEventId
        });
      }
    }
  }

  private reportMetrics(ctx: SimulationContext): void {
    this.metricsSink?.recordComponentState(
      this.id,
      ctx.virtualTimeUs,
      this.activeReads.size,
      this.maxConnections,
      this.readQueue.length
    );
  }
}
