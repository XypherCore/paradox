import { ParadoxError, type SimTimeUs } from "@paradox/core";
import type { ReplicationConsistencyMode } from "@paradox/components";

export interface LogIdentity {
  readonly epoch: number;
  readonly lsn: number;
}

export type ReplicationMode = "ASYNC" | "SEMI_SYNC" | "SYNC_ALL";
export type WriteAckPolicy = "LEADER_ONLY" | "SYNC_QUORUM" | "SYNC_ALL";
export type StandbyAckStage = "LOG_RECEIVED" | "APPLIED";
export type WriteTimeoutBehavior = "RETURN_TIMEOUT_KEEP_LOCAL";
export type CrashDurabilityMode = "DURABLE_WAL" | "VOLATILE_TAIL_LOSS";
export type PrimaryRecoveryPolicy = "FIXED_LEADER_LOG_RECONCILE";
export type ReplicaCrashPersistence = "PERSISTENT_KV" | "VOLATILE_RESET";
export type ConsistencyViolationBehavior =
  | "SERVE_ANYWAY"
  | "FAIL_UNMET_503"
  | "WAIT_FOR_LSN"
  | "FORWARD_TO_PRIMARY";

export interface ReplicationLogEntry {
  readonly epoch: number;
  readonly lsn: number;
  readonly key: string;
  readonly value: string;
  readonly createdAtUs: SimTimeUs;
  readonly causalParentEventId: string | null;
  readonly primaryDurableAtWrite: boolean;
  readonly durableOnPrimaryNow: boolean;
}

export interface VersionedKvEntry {
  readonly key: string;
  readonly value: string;
  readonly epoch: number;
  readonly lsn: number;
  readonly version: number;
  readonly writtenAtUs: SimTimeUs;
}

export interface ReplicaProgressState {
  replicaId: string;
  nextSendLsn: number;
  lastSentLsn: number;
  lastSeenEpoch: number;
  lastReceivedEpoch: number;
  lastReceivedLsn: number;
  lastAppliedEpoch: number;
  lastAppliedLsn: number;
  lastDurableEpoch: number;
  lastDurableLsn: number;
  lastAckAtUs: SimTimeUs;
  lagEntries: number;
}

export interface ReplicationPolicyValidationInput {
  readonly replicaIds: readonly string[];
  readonly replicationMode: ReplicationMode;
  readonly writeAckPolicy: WriteAckPolicy;
  readonly requiredSyncReplicas?: number | undefined;
  readonly standbyAckStage: StandbyAckStage;
  readonly writeAckTimeoutMs?: number | undefined;
  readonly writeTimeoutBehavior?: string | undefined;
  readonly crashDurabilityMode: CrashDurabilityMode;
  readonly recoveryPolicy?: string | undefined;
  readonly replicationDelayMs?: number | undefined;
  readonly replicationBatchSize?: number | undefined;
  readonly catchupIntervalMs?: number | undefined;
  readonly maxLogEntries?: number | undefined;
  readonly walFlushIntervalMs?: number | undefined;
}

export function compareLogId(a: LogIdentity, b: LogIdentity): number {
  if (a.epoch !== b.epoch) {
    return a.epoch < b.epoch ? -1 : 1;
  }
  if (a.lsn !== b.lsn) {
    return a.lsn < b.lsn ? -1 : 1;
  }
  return 0;
}

export function isAtLeastLogId(actual: LogIdentity, minimum: LogIdentity): boolean {
  return compareLogId(actual, minimum) >= 0;
}

export function formatLogId(id: LogIdentity): string {
  return `${String(id.epoch)}:${String(id.lsn)}`;
}

/**
 * Enforces mathematically coherent combinations of replication modes, ack policies, timeout rules, and non-consensus recovery bounds.
 */
export function validateReplicationPolicyConfig(input: ReplicationPolicyValidationInput): number {
  const uniqueReplicas = new Set(input.replicaIds);
  if (uniqueReplicas.size !== input.replicaIds.length) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "replicaIds must contain unique replica IDs", {
      reasonCode: "INVALID_REPLICATION_CONFIG"
    });
  }

  if (input.recoveryPolicy !== undefined && input.recoveryPolicy !== "FIXED_LEADER_LOG_RECONCILE") {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `Unsupported primary recoveryPolicy "${input.recoveryPolicy}": failover/replica-promotion requires consensus (deferred to v0.5.0).`,
      { reasonCode: "CONSENSUS_REQUIRED_FOR_RECOVERY", recoveryPolicy: input.recoveryPolicy }
    );
  }

  if (input.writeTimeoutBehavior !== undefined && input.writeTimeoutBehavior !== "RETURN_TIMEOUT_KEEP_LOCAL") {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `Unsupported writeTimeoutBehavior "${input.writeTimeoutBehavior}". Only "RETURN_TIMEOUT_KEEP_LOCAL" is supported; rollback models such as ABORT_UNAPPLIED are excluded.`,
      { reasonCode: "INVALID_REPLICATION_CONFIG", writeTimeoutBehavior: input.writeTimeoutBehavior }
    );
  }

  if (input.writeAckTimeoutMs !== undefined && (!Number.isFinite(input.writeAckTimeoutMs) || input.writeAckTimeoutMs <= 0)) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "writeAckTimeoutMs must be finite and > 0", {
      reasonCode: "INVALID_REPLICATION_CONFIG"
    });
  }
  if (input.replicationDelayMs !== undefined && (!Number.isFinite(input.replicationDelayMs) || input.replicationDelayMs < 0)) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "replicationDelayMs must be finite and >= 0", {
      reasonCode: "INVALID_REPLICATION_CONFIG"
    });
  }
  if (
    input.replicationBatchSize !== undefined &&
    (!Number.isSafeInteger(input.replicationBatchSize) || input.replicationBatchSize < 1)
  ) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "replicationBatchSize must be integer >= 1", {
      reasonCode: "INVALID_REPLICATION_CONFIG"
    });
  }
  if (input.catchupIntervalMs !== undefined && (!Number.isFinite(input.catchupIntervalMs) || input.catchupIntervalMs <= 0)) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "catchupIntervalMs must be finite and > 0", {
      reasonCode: "INVALID_REPLICATION_CONFIG"
    });
  }
  if (input.maxLogEntries !== undefined && (!Number.isSafeInteger(input.maxLogEntries) || input.maxLogEntries < 1)) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "maxLogEntries must be integer >= 1", {
      reasonCode: "INVALID_REPLICATION_CONFIG"
    });
  }
  if (input.walFlushIntervalMs !== undefined && (!Number.isFinite(input.walFlushIntervalMs) || input.walFlushIntervalMs <= 0)) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "walFlushIntervalMs must be finite and > 0", {
      reasonCode: "INVALID_REPLICATION_CONFIG"
    });
  }

  let effectiveRequiredSyncReplicas = 0;

  if (input.replicationMode === "ASYNC") {
    if (input.writeAckPolicy !== "LEADER_ONLY") {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `Contradictory replication config: replicationMode "ASYNC" cannot pair with writeAckPolicy "${input.writeAckPolicy}" (expected "LEADER_ONLY").`,
        { reasonCode: "INVALID_REPLICATION_CONFIG", replicationMode: input.replicationMode, writeAckPolicy: input.writeAckPolicy }
      );
    }
    if (input.requiredSyncReplicas !== undefined && input.requiredSyncReplicas !== 0) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `Contradictory replication config: ASYNC mode cannot require requiredSyncReplicas=${String(input.requiredSyncReplicas)} (> 0).`,
        { reasonCode: "INVALID_REPLICATION_CONFIG" }
      );
    }
    effectiveRequiredSyncReplicas = 0;
  } else if (input.replicationMode === "SEMI_SYNC") {
    if (input.writeAckPolicy !== "SYNC_QUORUM") {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `Contradictory replication config: replicationMode "SEMI_SYNC" must pair with writeAckPolicy "SYNC_QUORUM" (got "${input.writeAckPolicy}").`,
        { reasonCode: "INVALID_REPLICATION_CONFIG" }
      );
    }
    if (input.replicaIds.length < 1) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `SEMI_SYNC replication requires at least 1 replica in replicaIds.`,
        { reasonCode: "INVALID_REPLICATION_CONFIG" }
      );
    }
    const req = input.requiredSyncReplicas ?? 1;
    if (!Number.isSafeInteger(req) || req < 1 || req > input.replicaIds.length) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `SEMI_SYNC requiredSyncReplicas (${String(req)}) must fall within [1, ${String(input.replicaIds.length)}].`,
        { reasonCode: "INVALID_REPLICATION_CONFIG" }
      );
    }
    effectiveRequiredSyncReplicas = req;
  } else if (input.replicationMode === "SYNC_ALL") {
    if (input.writeAckPolicy !== "SYNC_ALL") {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `Contradictory replication config: replicationMode "SYNC_ALL" must pair with writeAckPolicy "SYNC_ALL" (got "${input.writeAckPolicy}").`,
        { reasonCode: "INVALID_REPLICATION_CONFIG" }
      );
    }
    if (input.replicaIds.length < 1) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `SYNC_ALL replication requires at least 1 replica in replicaIds.`,
        { reasonCode: "INVALID_REPLICATION_CONFIG" }
      );
    }
    const req = input.requiredSyncReplicas ?? input.replicaIds.length;
    if (req !== input.replicaIds.length) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `SYNC_ALL requiredSyncReplicas (${String(req)}) must equal replicaIds.length (${String(input.replicaIds.length)}).`,
        { reasonCode: "INVALID_REPLICATION_CONFIG" }
      );
    }
    effectiveRequiredSyncReplicas = req;
  }

  // Synchronous standby durability cannot survive primary volatile tail loss soundly without consensus failover (v0.5.0).
  if (input.crashDurabilityMode === "VOLATILE_TAIL_LOSS" && input.replicationMode !== "ASYNC") {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `Unsupported recovery configuration: "${input.replicationMode}" paired with crashDurabilityMode="VOLATILE_TAIL_LOSS" cannot guarantee commit preservation on fixed-primary restart without consensus leader failover (v0.5.0). Use "DURABLE_WAL" with ${input.replicationMode}, or "ASYNC" with "VOLATILE_TAIL_LOSS".`,
      { reasonCode: "CONSENSUS_REQUIRED_FOR_RECOVERY" }
    );
  }

  return effectiveRequiredSyncReplicas;
}

export interface ReplicationConsistencySummary {
  readonly writesCommitted: number;
  readonly writesAcknowledged: number;
  readonly writeAckTimeouts: number;
  readonly readsCompleted: number;
  readonly expectedStaleReads: number;
  readonly observedSessionAnomalies: {
    readonly readYourWrites: number;
    readonly monotonicReads: number;
  };
  readonly enforcedViolations: {
    readonly readYourWrites: number;
    readonly monotonicReads: number;
    readonly primaryLocalRead: number;
    readonly consistentPrefix: number;
  };
  readonly ackedWritesLost: number;
  readonly uncertainTimeoutsTotal: number;
  readonly duplicateEntriesIgnored: number;
  readonly outOfOrderBufferedTotal: number;
  readonly staleMessagesRejected: number;
  readonly divergentTailsReconciled: number;
}

export type ProtocolConsistencyMode = ReplicationConsistencyMode;
