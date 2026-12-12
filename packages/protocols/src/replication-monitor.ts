import {
  ParadoxError,
  assertSafeJsonStructure,
  deepCloneJson,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import type { ClientReplicationObservation, ClientReplicationSink } from "@paradox/components";
import {
  compareLogId,
  formatLogId,
  type LogIdentity,
  type ReplicationConsistencySummary,
  type ReplicationLogEntry
} from "./types.js";

export const REPLICATION_MONITOR_ID = "__paradox_repl_monitor__" as const;

export interface TrackedWriteRecord {
  id: string;
  key: string;
  value: string;
  epoch: number;
  lsn: number;
  ackedToClient: boolean;
  uncertainTimeout: boolean;
  lostOnCrash: boolean;
}

export interface MonitorSerializedSnapshot {
  primaryIds?: string[];
  latestByKey: Record<string, { value: string; epoch: number; lsn: number }>;
  writeRecords: TrackedWriteRecord[];
  writesCommitted: number;
  writesAcknowledged: number;
  writeAckTimeouts: number;
  readsCompleted: number;
  expectedStaleReads: number;
  rywAnomaliesObserved: number;
  monotonicAnomaliesObserved: number;
  enforcedRywViolations: number;
  enforcedMonotonicViolations: number;
  enforcedPrimaryLocalReadViolations: number;
  consistentPrefixViolations: number;
  ackedWritesLost: number;
  duplicateEntriesIgnored: number;
  outOfOrderBufferedTotal: number;
  staleMessagesRejected: number;
  divergentTailsReconciled: number;
}

/**
 * Ground-truth replication invariant & anomaly detector separating expected stale reads,
 * weak-mode session anomalies, enforced contract violations, prefix safety, and crash ack loss.
 */
export class ReplicationConsistencyMonitor implements SimulationComponent, ClientReplicationSink {
  public readonly id: string;
  public readonly kind = "replication_monitor";

  private readonly primaryIds = new Set<string>();
  private readonly latestByKey = new Map<string, { value: string; epoch: number; lsn: number }>();
  private readonly writeRecords = new Map<string, TrackedWriteRecord>();

  private writesCommitted = 0;
  private writesAcknowledged = 0;
  private writeAckTimeouts = 0;
  private readsCompleted = 0;
  private expectedStaleReads = 0;
  private rywAnomaliesObserved = 0;
  private monotonicAnomaliesObserved = 0;
  private enforcedRywViolations = 0;
  private enforcedMonotonicViolations = 0;
  private enforcedPrimaryLocalReadViolations = 0;
  private consistentPrefixViolations = 0;
  private ackedWritesLost = 0;
  private duplicateEntriesIgnored = 0;
  private outOfOrderBufferedTotal = 0;
  private staleMessagesRejected = 0;
  private divergentTailsReconciled = 0;

  public constructor(id: string = REPLICATION_MONITOR_ID) {
    this.id = id;
  }

  public init(_ctx: SimulationContext): void {
    // Passive deterministic observer updated synchronously during protocol transitions.
  }

  public onEvent(_event: SimulationEvent, _ctx: SimulationContext): void {
    // Monitor does not schedule asynchronous engine events.
  }

  public registerPrimary(primaryId: string): void {
    this.primaryIds.add(primaryId);
  }

  public onPrimaryWriteCommitted(entry: ReplicationLogEntry): void {
    this.writesCommitted += 1;
    const id = formatLogId(entry);
    this.writeRecords.set(id, {
      id,
      key: entry.key,
      value: entry.value,
      epoch: entry.epoch,
      lsn: entry.lsn,
      ackedToClient: false,
      uncertainTimeout: false,
      lostOnCrash: false
    });
    this.latestByKey.set(entry.key, {
      value: entry.value,
      epoch: entry.epoch,
      lsn: entry.lsn
    });
  }

  public onPrimaryWriteAcknowledged(epoch: number, lsn: number, ackedOk: boolean, uncertainTimeout: boolean): void {
    const id = formatLogId({ epoch, lsn });
    const rec = this.writeRecords.get(id);
    if (ackedOk) {
      this.writesAcknowledged += 1;
      if (rec) rec.ackedToClient = true;
    } else if (uncertainTimeout) {
      this.writeAckTimeouts += 1;
      if (rec) rec.uncertainTimeout = true;
    }
  }

  public onPrimaryCrashRecovered(
    primaryId: string,
    newEpoch: number,
    survivingLog: readonly ReplicationLogEntry[],
    ctx: SimulationContext
  ): void {
    this.primaryIds.add(primaryId);
    const survivingIds = new Set(survivingLog.map((e) => formatLogId(e)));

    // Rebuild ground-truth per-key latest authoritative state from surviving primary WAL
    this.latestByKey.clear();
    for (const entry of survivingLog) {
      this.latestByKey.set(entry.key, {
        value: entry.value,
        epoch: entry.epoch,
        lsn: entry.lsn
      });
    }

    for (const rec of this.writeRecords.values()) {
      if (rec.ackedToClient && !rec.lostOnCrash && !survivingIds.has(rec.id)) {
        rec.lostOnCrash = true;
        this.ackedWritesLost += 1;
        ctx.emitTrace({
          type: "ACKED_WRITE_LOST",
          componentId: primaryId,
          causalParentEventId: ctx.currentEventId,
          failureReason: "ACKED_WRITE_LOST",
          details: {
            key: rec.key,
            lostEpoch: rec.epoch,
            lostLsn: rec.lsn,
            value: rec.value,
            newEpoch
          }
        });
      }
    }
  }

  public checkReplicaPrefixApply(
    replicaId: string,
    prevAppliedLsn: number,
    entry: ReplicationLogEntry,
    ctx: SimulationContext
  ): void {
    if (entry.lsn !== prevAppliedLsn + 1) {
      this.consistentPrefixViolations += 1;
      ctx.emitTrace({
        type: "CONSISTENT_PREFIX_VIOLATION",
        componentId: replicaId,
        causalParentEventId: ctx.currentEventId,
        failureReason: "CONSISTENT_PREFIX_VIOLATION",
        details: { prevAppliedLsn, appliedLsn: entry.lsn, epoch: entry.epoch }
      });
    }
  }

  public recordDuplicateIgnored(): void {
    this.duplicateEntriesIgnored += 1;
  }

  public recordOutOfOrderBuffered(): void {
    this.outOfOrderBufferedTotal += 1;
  }

  public recordStaleMessageRejected(): void {
    this.staleMessagesRejected += 1;
  }

  public recordDivergentTailReconciled(): void {
    this.divergentTailsReconciled += 1;
  }

  public recordClientResponse(obs: ClientReplicationObservation, ctx: SimulationContext): void {
    if (!obs.ok || obs.operation !== "READ") {
      return;
    }

    this.readsCompleted += 1;
    const obsPos: LogIdentity = {
      epoch: obs.observedEpoch ?? 0,
      lsn: obs.observedLsn ?? 0
    };
    const minWritePos: LogIdentity = {
      epoch: obs.requiredMinWriteEpoch,
      lsn: obs.requiredMinWriteLsn
    };
    const minReadPos: LogIdentity = {
      epoch: obs.requiredMinReadEpoch,
      lsn: obs.requiredMinReadLsn
    };

    const authoritative = this.latestByKey.get(obs.key);
    const isStaleVsAuthoritative =
      authoritative !== undefined &&
      (compareLogId(obsPos, { epoch: authoritative.epoch, lsn: authoritative.lsn }) < 0 ||
        obs.observedValue !== authoritative.value);
    const servedByPrimary =
      obs.servedByNodeId !== undefined && this.primaryIds.has(obs.servedByNodeId);

    const rywFailed =
      (obs.requiredMinWriteEpoch > 0 || obs.requiredMinWriteLsn > 0) &&
      compareLogId(obsPos, minWritePos) < 0;

    const monotonicFailed =
      (obs.requiredMinReadEpoch > 0 || obs.requiredMinReadLsn > 0) &&
      compareLogId(obsPos, minReadPos) < 0;

    if (obs.consistency === "PRIMARY_LOCAL_READ") {
      const violated =
        this.primaryIds.size > 0
          ? !servedByPrimary
          : isStaleVsAuthoritative;
      if (violated) {
        this.enforcedPrimaryLocalReadViolations += 1;
        this.emitReadObservation(ctx, obs, "PRIMARY_LOCAL_READ_VIOLATION", {
          key: obs.key,
          observed: obsPos,
          servedByNodeId: obs.servedByNodeId ?? null,
          latestAuthoritative: authoritative ? { epoch: authoritative.epoch, lsn: authoritative.lsn } : null
        }, "PRIMARY_LOCAL_READ_STALE");
      }
    } else if (isStaleVsAuthoritative && !servedByPrimary) {
      this.expectedStaleReads += 1;
      this.emitReadObservation(ctx, obs, "STALE_READ_OBSERVED", {
        expectedUnderModel: true,
        consistency: obs.consistency,
        key: obs.key,
        observed: obsPos,
        latestAuthoritative: { epoch: authoritative.epoch, lsn: authoritative.lsn }
      });
    }

    if (rywFailed) {
      if (obs.consistency === "READ_YOUR_WRITES" || obs.consistency === "PRIMARY_LOCAL_READ") {
        this.enforcedRywViolations += 1;
        this.emitReadObservation(ctx, obs, "READ_YOUR_WRITES_VIOLATION", {
          key: obs.key,
          sessionId: obs.sessionId,
          observed: obsPos,
          requiredMinWrite: minWritePos
        }, "READ_YOUR_WRITES_VIOLATION");
      } else {
        this.rywAnomaliesObserved += 1;
        this.emitReadObservation(ctx, obs, "RYW_ANOMALY_OBSERVED", {
          expectedUnderModel: true,
          consistency: obs.consistency,
          sessionId: obs.sessionId,
          observed: obsPos,
          requiredMinWrite: minWritePos
        });
      }
    }

    if (monotonicFailed) {
      if (obs.consistency === "MONOTONIC_READS" || obs.consistency === "PRIMARY_LOCAL_READ") {
        this.enforcedMonotonicViolations += 1;
        this.emitReadObservation(ctx, obs, "MONOTONIC_READS_VIOLATION", {
          key: obs.key,
          sessionId: obs.sessionId,
          observed: obsPos,
          requiredMinRead: minReadPos
        }, "MONOTONIC_READS_VIOLATION");
      } else {
        this.monotonicAnomaliesObserved += 1;
        this.emitReadObservation(ctx, obs, "MONOTONIC_ANOMALY_OBSERVED", {
          expectedUnderModel: true,
          consistency: obs.consistency,
          sessionId: obs.sessionId,
          observed: obsPos,
          requiredMinRead: minReadPos
        });
      }
    }
  }

  private emitReadObservation(
    ctx: SimulationContext,
    obs: ClientReplicationObservation,
    type: string,
    details: Record<string, unknown>,
    failureReason?: string
  ): void {
    ctx.emitTrace({
      type,
      componentId: obs.clientId,
      ...(obs.servedByNodeId !== undefined ? { targetId: obs.servedByNodeId } : {}),
      requestId: obs.requestId,
      causalParentEventId: ctx.currentEventId,
      ...(failureReason !== undefined ? { failureReason } : {}),
      details
    });
  }

  public getSummary(): ReplicationConsistencySummary {
    return {
      writesCommitted: this.writesCommitted,
      writesAcknowledged: this.writesAcknowledged,
      writeAckTimeouts: this.writeAckTimeouts,
      readsCompleted: this.readsCompleted,
      expectedStaleReads: this.expectedStaleReads,
      observedSessionAnomalies: {
        readYourWrites: this.rywAnomaliesObserved,
        monotonicReads: this.monotonicAnomaliesObserved
      },
      enforcedViolations: {
        readYourWrites: this.enforcedRywViolations,
        monotonicReads: this.enforcedMonotonicViolations,
        primaryLocalRead: this.enforcedPrimaryLocalReadViolations,
        consistentPrefix: this.consistentPrefixViolations
      },
      ackedWritesLost: this.ackedWritesLost,
      uncertainTimeoutsTotal: this.writeAckTimeouts,
      duplicateEntriesIgnored: this.duplicateEntriesIgnored,
      outOfOrderBufferedTotal: this.outOfOrderBufferedTotal,
      staleMessagesRejected: this.staleMessagesRejected,
      divergentTailsReconciled: this.divergentTailsReconciled
    };
  }

  public snapshot(): MonitorSerializedSnapshot {
    const latestOut: Record<string, { value: string; epoch: number; lsn: number }> = {};
    for (const k of [...this.latestByKey.keys()].sort()) {
      latestOut[k] = deepCloneJson(this.latestByKey.get(k)!);
    }
    return {
      primaryIds: [...this.primaryIds].sort(),
      latestByKey: latestOut,
      writeRecords: [...this.writeRecords.values()]
        .sort((a, b) => a.epoch - b.epoch || a.lsn - b.lsn)
        .map((r) => deepCloneJson(r)),
      writesCommitted: this.writesCommitted,
      writesAcknowledged: this.writesAcknowledged,
      writeAckTimeouts: this.writeAckTimeouts,
      readsCompleted: this.readsCompleted,
      expectedStaleReads: this.expectedStaleReads,
      rywAnomaliesObserved: this.rywAnomaliesObserved,
      monotonicAnomaliesObserved: this.monotonicAnomaliesObserved,
      enforcedRywViolations: this.enforcedRywViolations,
      enforcedMonotonicViolations: this.enforcedMonotonicViolations,
      enforcedPrimaryLocalReadViolations: this.enforcedPrimaryLocalReadViolations,
      consistentPrefixViolations: this.consistentPrefixViolations,
      ackedWritesLost: this.ackedWritesLost,
      duplicateEntriesIgnored: this.duplicateEntriesIgnored,
      outOfOrderBufferedTotal: this.outOfOrderBufferedTotal,
      staleMessagesRejected: this.staleMessagesRejected,
      divergentTailsReconciled: this.divergentTailsReconciled
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid ReplicationConsistencyMonitor snapshot for ${this.id}`);
    }
    const s = state as Partial<MonitorSerializedSnapshot>;
    if (!s.latestByKey || typeof s.latestByKey !== "object" || !Array.isArray(s.writeRecords)) {
      throw new ParadoxError("INVALID_STATE", `Malformed ReplicationConsistencyMonitor fields for ${this.id}`);
    }

    const counters = [
      s.writesCommitted,
      s.writesAcknowledged,
      s.writeAckTimeouts,
      s.readsCompleted,
      s.expectedStaleReads,
      s.rywAnomaliesObserved,
      s.monotonicAnomaliesObserved,
      s.enforcedRywViolations,
      s.enforcedMonotonicViolations,
      s.enforcedPrimaryLocalReadViolations,
      s.consistentPrefixViolations,
      s.ackedWritesLost,
      s.duplicateEntriesIgnored,
      s.outOfOrderBufferedTotal,
      s.staleMessagesRejected,
      s.divergentTailsReconciled
    ];
    for (const c of counters) {
      if (!Number.isSafeInteger(c) || (c as number) < 0) {
        throw new ParadoxError("INVALID_STATE", `Malformed counter in ReplicationConsistencyMonitor snapshot`);
      }
    }

    this.primaryIds.clear();
    if (s.primaryIds !== undefined) {
      if (!Array.isArray(s.primaryIds)) {
        throw new ParadoxError("INVALID_STATE", `Malformed primaryIds in ReplicationConsistencyMonitor snapshot`);
      }
      for (const p of s.primaryIds) {
        if (typeof p !== "string" || p.length === 0) {
          throw new ParadoxError("INVALID_STATE", `Invalid primaryId in monitor snapshot`);
        }
        this.primaryIds.add(p);
      }
    }

    this.latestByKey.clear();
    for (const [k, raw] of Object.entries(s.latestByKey)) {
      const v = deepCloneJson(raw);
      if (
        !v ||
        typeof v !== "object" ||
        typeof v.value !== "string" ||
        !Number.isSafeInteger(v.epoch) ||
        !Number.isSafeInteger(v.lsn)
      ) {
        throw new ParadoxError("INVALID_STATE", `Malformed latestByKey entry for "${k}"`);
      }
      this.latestByKey.set(k, v);
    }

    this.writeRecords.clear();
    for (const raw of s.writeRecords) {
      const rec = deepCloneJson(raw);
      if (!rec || typeof rec !== "object" || typeof rec.id !== "string" || typeof rec.key !== "string") {
        throw new ParadoxError("INVALID_STATE", `Malformed TrackedWriteRecord in monitor snapshot`);
      }
      this.writeRecords.set(rec.id, rec);
    }

    this.writesCommitted = s.writesCommitted!;
    this.writesAcknowledged = s.writesAcknowledged!;
    this.writeAckTimeouts = s.writeAckTimeouts!;
    this.readsCompleted = s.readsCompleted!;
    this.expectedStaleReads = s.expectedStaleReads!;
    this.rywAnomaliesObserved = s.rywAnomaliesObserved!;
    this.monotonicAnomaliesObserved = s.monotonicAnomaliesObserved!;
    this.enforcedRywViolations = s.enforcedRywViolations!;
    this.enforcedMonotonicViolations = s.enforcedMonotonicViolations!;
    this.enforcedPrimaryLocalReadViolations = s.enforcedPrimaryLocalReadViolations!;
    this.consistentPrefixViolations = s.consistentPrefixViolations!;
    this.ackedWritesLost = s.ackedWritesLost!;
    this.duplicateEntriesIgnored = s.duplicateEntriesIgnored!;
    this.outOfOrderBufferedTotal = s.outOfOrderBufferedTotal!;
    this.staleMessagesRejected = s.staleMessagesRejected!;
    this.divergentTailsReconciled = s.divergentTailsReconciled!;
  }
}
