export { PROTOCOL_MODEL_DOCS, type ProtocolModelDoc } from "./protocol-docs.js";
export {
  REPLICATION_MONITOR_ID,
  ReplicationConsistencyMonitor
} from "./replication-monitor.js";
export {
  ReplicatedPrimaryComponent,
  type ReplicatedPrimaryOptions
} from "./replicated-primary.js";
export {
  ReplicatedReplicaComponent,
  type ReplicatedReplicaOptions
} from "./replicated-replica.js";
export {
  compareLogId,
  formatLogId,
  isAtLeastLogId,
  validateReplicationPolicyConfig,
  type ConsistencyViolationBehavior,
  type CrashDurabilityMode,
  type LogIdentity,
  type PrimaryRecoveryPolicy,
  type ProtocolConsistencyMode,
  type ReplicaCrashPersistence,
  type ReplicaProgressState,
  type ReplicationConsistencySummary,
  type ReplicationLogEntry,
  type ReplicationMode,
  type ReplicationPolicyValidationInput,
  type StandbyAckStage,
  type VersionedKvEntry,
  type WriteAckPolicy,
  type WriteTimeoutBehavior
} from "./types.js";

export const PROTOCOLS_PACKAGE_INFO = {
  packageName: "@paradox/protocols",
  version: "0.4.0"
} as const;
