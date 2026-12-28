import { HARD_RESOURCE_CEILINGS, usToMs } from "@paradox/core";
import { RAFT_RESOURCE_CEILINGS } from "@paradox/protocols";
import {
  MAX_CLOCK_DRIFT_PPM,
  MAX_CLOCK_OFFSET_MS,
  MIN_CLOCK_DRIFT_PPM,
  MIN_CLOCK_OFFSET_MS,
  RESILIENCE_LIMIT_CEILINGS
} from "@paradox/resilience";
import { z } from "zod";

// Disable Zod v4 JIT Function("") probing so strict script-src 'self' CSP triggers zero violations.
z.config({ jitless: true });

export const EXPERIMENT_SCHEMA_VERSION = "1.0.0" as const;
export const EXPERIMENT_SCHEMA_VERSION_1_1 = "1.1.0" as const;
export const EXPERIMENT_SCHEMA_VERSION_1_2 = "1.2.0" as const;
export const EXPERIMENT_SCHEMA_VERSION_1_3 = "1.3.0" as const;
export const EXPERIMENT_SCHEMA_VERSIONS = [
  EXPERIMENT_SCHEMA_VERSION,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  EXPERIMENT_SCHEMA_VERSION_1_2,
  EXPERIMENT_SCHEMA_VERSION_1_3
] as const;
export type ExperimentSchemaVersion = (typeof EXPERIMENT_SCHEMA_VERSIONS)[number];
export const SUPPORTED_ENGINE_COMPATIBILITY = ">=0.1.0 <0.9.0" as const;
export const REPLICATION_ENGINE_COMPATIBILITY = ">=0.3.0 <0.9.0" as const;
export const RESILIENCE_ENGINE_COMPATIBILITY = ">=0.4.0 <0.9.0" as const;
export const CONSENSUS_ENGINE_COMPATIBILITY = ">=0.5.0 <0.9.0" as const;

export const RaftReadConsistencyPolicySchema = z.enum([
  "READ_AS_LOG_ENTRY",
  "STALE_LOCAL_READ"
]);

export const ReplicationConsistencyModeSchema = z.enum([
  "EVENTUAL",
  "MONOTONIC_READS",
  "READ_YOUR_WRITES",
  "PRIMARY_LOCAL_READ"
]);

export const AppReadRoutingPolicySchema = z.enum([
  "PRIMARY_ONLY",
  "REPLICAS_ROUND_ROBIN",
  "PRIMARY_AND_REPLICAS_RR",
  "SESSION_STICKY_REPLICA"
]);

const NonEmptyId = z.string().trim().min(1).max(128);
const FiniteNonNegative = z.number().finite().min(0);
const FinitePositive = z.number().finite().gt(0);

export const PositionSchema = z.strictObject({
  x: z.number().finite().min(-1_000_000).max(1_000_000),
  y: z.number().finite().min(-1_000_000).max(1_000_000)
});

export const ExperimentMetadataSchema = z.strictObject({
  id: NonEmptyId,
  name: z.string().trim().min(1).max(160),
  description: z.string().max(2000).optional(),
  author: z.string().max(120).optional(),
  tags: z.array(z.string().trim().min(1).max(48)).max(24).optional()
});

export const ResourceLimitsOverrideSchema = z.strictObject({
  maxNodes: z.number().int().min(1).max(HARD_RESOURCE_CEILINGS.maxNodes).optional(),
  maxLinks: z.number().int().min(1).max(HARD_RESOURCE_CEILINGS.maxLinks).optional(),
  maxVirtualTimeMs: FinitePositive.max(usToMs(HARD_RESOURCE_CEILINGS.maxVirtualTimeUs)).optional(),
  maxPendingEvents: z.number().int().min(1).max(HARD_RESOURCE_CEILINGS.maxPendingEvents).optional(),
  maxSimulationEvents: z.number().int().min(1).max(HARD_RESOURCE_CEILINGS.maxSimulationEvents).optional(),
  maxSameTimestampEvents: z.number().int().min(1).max(HARD_RESOURCE_CEILINGS.maxSameTimestampEvents).optional(),
  maxQueueDepthPerComponent: z
    .number()
    .int()
    .min(1)
    .max(HARD_RESOURCE_CEILINGS.maxQueueDepthPerComponent)
    .optional(),
  maxTraceEvents: z.number().int().min(1).max(HARD_RESOURCE_CEILINGS.maxTraceEvents).optional(),
  maxTrackedRequestLatencies: z
    .number()
    .int()
    .min(1)
    .max(HARD_RESOURCE_CEILINGS.maxTrackedRequestLatencies)
    .optional()
});

export const TerminationSchema = z.strictObject({
  maxVirtualTimeMs: FinitePositive.max(usToMs(HARD_RESOURCE_CEILINGS.maxVirtualTimeUs)).optional(),
  maxEventsProcessed: z.number().int().min(1).max(HARD_RESOURCE_CEILINGS.maxSimulationEvents).optional(),
  maxGeneratedRequests: z.number().int().min(1).max(HARD_RESOURCE_CEILINGS.maxSimulationEvents).optional(),
  stopWhenIdle: z.boolean().optional()
});

export const RetryBudgetConfigSchema = z.strictObject({
  enabled: z.boolean(),
  windowMs: FinitePositive.max(RESILIENCE_LIMIT_CEILINGS.maxRetryBudgetWindowMs),
  maxRetryRatio: z.number().finite().min(0),
  minRetriesInWindow: z.number().int().min(0)
});

export const RetryPolicyConfigSchema = z.strictObject({
  maxAttempts: z.number().int().min(1).max(RESILIENCE_LIMIT_CEILINGS.maxRetryAttempts),
  perAttemptTimeoutMs: FinitePositive.optional(),
  backoffStrategy: z.enum(["FIXED", "EXPONENTIAL"]),
  baseBackoffMs: z.number().finite().min(0).max(HARD_RESOURCE_CEILINGS.maxVirtualTimeUs / 1000),
  maxBackoffMs: z.number().finite().min(0).max(HARD_RESOURCE_CEILINGS.maxVirtualTimeUs / 1000),
  jitterMode: z.enum(["NONE", "FULL", "EQUAL", "DECORRELATED"]),
  staleAttemptPolicy: z.literal("IGNORE_STALE_ATTEMPT").optional(),
  allowNonIdempotentWriteRetries: z.boolean().optional(),
  retryOnUncertainTimeout: z.boolean().optional(),
  retryableFailureReasons: z.array(z.string().trim().min(1).max(80)).max(32).optional(),
  retryBudget: RetryBudgetConfigSchema.optional()
});

export const CircuitBreakerConfigSchema = z.strictObject({
  enabled: z.boolean(),
  slidingWindowSize: z.number().int().min(1).max(RESILIENCE_LIMIT_CEILINGS.maxBreakerWindowSize),
  minimumNumberOfCalls: z.number().int().min(1).max(RESILIENCE_LIMIT_CEILINGS.maxBreakerWindowSize),
  failureRateThreshold: z.number().finite().gt(0).max(1),
  consecutiveFailureThreshold: z.number().int().min(1).optional(),
  openDurationMs: FinitePositive,
  halfOpenMaxCalls: z.number().int().min(1).max(RESILIENCE_LIMIT_CEILINGS.maxHalfOpenCalls),
  halfOpenSuccessThreshold: z.number().int().min(1).max(RESILIENCE_LIMIT_CEILINGS.maxHalfOpenCalls).optional(),
  resetOnCrash: z.boolean().optional(),
  cooldownClockMode: z.enum(["CANONICAL", "LOCAL_CLOCK"]).optional(),
  countRateLimitAsFailure: z.boolean().optional()
});

export const TokenBucketConfigSchema = z.strictObject({
  enabled: z.boolean(),
  bucketCapacity: z.number().finite().min(1).max(RESILIENCE_LIMIT_CEILINGS.maxTokenBucketCapacity),
  refillRatePerSec: z.number().finite().gt(0).max(100_000),
  tokensPerRequest: z.number().finite().min(1).max(RESILIENCE_LIMIT_CEILINGS.maxTokenBucketCapacity).optional(),
  exceededPolicy: z.enum(["REJECT_429", "QUEUE_UP_TO_CAPACITY"]).optional(),
  maxQueueDepth: z.number().int().min(0).max(RESILIENCE_LIMIT_CEILINGS.maxRateLimiterQueueDepth).optional()
});

export const IdempotencyCacheConfigSchema = z.strictObject({
  enabled: z.boolean(),
  ttlMs: FinitePositive,
  maxEntries: z.number().int().min(1).max(RESILIENCE_LIMIT_CEILINGS.maxIdempotencyEntriesPerNode),
  inFlightPolicy: z.enum(["REJECT_IN_FLIGHT_409", "COALESCE_WAITERS"]).optional(),
  durability: z.enum(["PERSISTENT", "VOLATILE"]).optional(),
  maxWaitersPerKey: z.number().int().min(1).max(1024).optional()
});

export const MessageQueueConfigSchema = z.strictObject({
  consumerIds: z.array(NonEmptyId).min(1).max(HARD_RESOURCE_CEILINGS.maxNodes),
  deliveryGuarantee: z.enum(["AT_MOST_ONCE", "AT_LEAST_ONCE", "EXACTLY_ONCE"]),
  producerAckMode: z.enum(["ON_ENQUEUE", "ON_CONSUMER_ACK"]).optional(),
  maxQueueDepth: z.number().int().min(1).max(RESILIENCE_LIMIT_CEILINGS.maxQueueDepthPerNode),
  maxInFlightDeliveries: z
    .number()
    .int()
    .min(1)
    .max(RESILIENCE_LIMIT_CEILINGS.maxInFlightDeliveriesPerQueue),
  maxDeliveries: z.number().int().min(1).max(32),
  ackTimeoutMs: FinitePositive,
  redeliveryDelayMs: FiniteNonNegative.optional(),
  messageTtlMs: FinitePositive.optional(),
  highWatermarkRatio: z.number().finite().gt(0).max(1).optional(),
  maxDlqDepth: z.number().int().min(0).max(RESILIENCE_LIMIT_CEILINGS.maxDlqDepthPerQueue),
  dlqRetentionPolicy: z.enum(["DROP_OLDEST_DLQ", "REJECT_WHEN_FULL"]).optional(),
  overflowPolicy: z.enum(["REJECT_NEW", "DROP_OLDEST", "DEAD_LETTER_NEW"]),
  durabilityMode: z.enum(["IN_MEMORY", "DURABLE_LOG"]),
  rateLimiter: TokenBucketConfigSchema.optional(),
  idempotency: IdempotencyCacheConfigSchema.optional()
});

export const ClientConfigSchema = z.strictObject({
  targetId: NonEmptyId,
  arrivalPattern: z.enum(["constant", "poisson", "burst", "finite_batch"]),
  rateRps: FinitePositive.max(100_000),
  burstConfig: z
    .strictObject({
      burstRateRps: FinitePositive.max(100_000),
      burstDurationMs: FinitePositive,
      quietDurationMs: FinitePositive
    })
    .optional(),
  maxRequests: z.number().int().min(1).max(HARD_RESOURCE_CEILINGS.maxSimulationEvents).optional(),
  requestTimeoutMs: FinitePositive,
  readRatio: z.number().finite().min(0).max(1).default(0.8),
  keySpaceSize: z.number().int().min(1).max(10_000).optional(),
  sessionCount: z.number().int().min(1).max(1_000).optional(),
  operationConsistency: ReplicationConsistencyModeSchema.optional(),
  retryPolicy: RetryPolicyConfigSchema.optional(),
  circuitBreaker: CircuitBreakerConfigSchema.optional(),
  attachIdempotencyKey: z.boolean().optional(),
  consensusPeerIds: z.array(NonEmptyId).min(1).max(RAFT_RESOURCE_CEILINGS.maxClusterSize).optional(),
  raftReadConsistency: RaftReadConsistencyPolicySchema.optional()
});

export const LoadBalancerConfigSchema = z.strictObject({
  targets: z.array(NonEmptyId).min(1).max(HARD_RESOURCE_CEILINGS.maxNodes),
  routingPolicy: z.literal("round_robin"),
  healthCheck: z.strictObject({
    enabled: z.boolean(),
    intervalMs: FinitePositive,
    timeoutMs: FinitePositive,
    unhealthyThreshold: z.number().int().min(1).max(100),
    healthyThreshold: z.number().int().min(1).max(100)
  }),
  noHealthyBackendPolicy: z.literal("FAIL_FAST_503").default("FAIL_FAST_503")
});

export const ApplicationServerConfigSchema = z.strictObject({
  serviceTimeMs: FiniteNonNegative,
  serviceJitterMs: FiniteNonNegative.optional(),
  maxConcurrency: z.number().int().min(1).max(10_000),
  maxQueueDepth: z.number().int().min(0).max(HARD_RESOURCE_CEILINGS.maxQueueDepthPerComponent),
  downstreamTargetId: NonEmptyId.optional(),
  downstreamTimeoutMs: FinitePositive.optional(),
  downstreamWriteTargetId: NonEmptyId.optional(),
  downstreamReadTargets: z.array(NonEmptyId).min(1).max(HARD_RESOURCE_CEILINGS.maxNodes).optional(),
  downstreamConsensusTargets: z.array(NonEmptyId).min(1).max(RAFT_RESOURCE_CEILINGS.maxClusterSize).optional(),
  raftReadConsistency: RaftReadConsistencyPolicySchema.optional(),
  readRoutingPolicy: AppReadRoutingPolicySchema.optional(),
  rateLimiter: TokenBucketConfigSchema.optional(),
  downstreamCircuitBreaker: CircuitBreakerConfigSchema.optional(),
  downstreamRetryPolicy: RetryPolicyConfigSchema.optional(),
  attachIdempotencyKey: z.boolean().optional(),
  downstreamQueueTarget: z.boolean().optional()
});

export const DatabaseConfigSchema = z.strictObject({
  readLatencyMs: FiniteNonNegative,
  writeLatencyMs: FiniteNonNegative,
  latencyJitterMs: FiniteNonNegative.optional(),
  maxConnections: z.number().int().min(1).max(10_000),
  maxQueueDepth: z.number().int().min(0).max(HARD_RESOURCE_CEILINGS.maxQueueDepthPerComponent),
  rateLimiter: TokenBucketConfigSchema.optional(),
  idempotency: IdempotencyCacheConfigSchema.optional()
});

export const ReplicatedPrimaryConfigSchema = z.strictObject({
  replicaIds: z.array(NonEmptyId).max(HARD_RESOURCE_CEILINGS.maxNodes),
  replicationMode: z.enum(["ASYNC", "SEMI_SYNC", "SYNC_ALL"]),
  writeAckPolicy: z.enum(["LEADER_ONLY", "SYNC_QUORUM", "SYNC_ALL"]),
  requiredSyncReplicas: z.number().int().min(0).max(HARD_RESOURCE_CEILINGS.maxNodes).optional(),
  standbyAckStage: z.enum(["LOG_RECEIVED", "APPLIED"]).default("APPLIED"),
  writeAckTimeoutMs: FinitePositive.optional(),
  writeTimeoutBehavior: z.string().trim().min(1).max(64).default("RETURN_TIMEOUT_KEEP_LOCAL"),
  crashDurabilityMode: z.enum(["DURABLE_WAL", "VOLATILE_TAIL_LOSS"]).default("DURABLE_WAL"),
  recoveryPolicy: z.string().trim().min(1).max(64).default("FIXED_LEADER_LOG_RECONCILE"),
  readLatencyMs: FiniteNonNegative,
  writeLatencyMs: FiniteNonNegative,
  latencyJitterMs: FiniteNonNegative.optional(),
  maxConnections: z.number().int().min(1).max(10_000),
  maxQueueDepth: z.number().int().min(0).max(HARD_RESOURCE_CEILINGS.maxQueueDepthPerComponent),
  replicationDelayMs: FiniteNonNegative.optional(),
  replicationBatchSize: z.number().int().min(1).max(1_000).optional(),
  catchupIntervalMs: FinitePositive.optional(),
  maxLogEntries: z.number().int().min(1).max(200_000).optional(),
  walFlushIntervalMs: FinitePositive.optional(),
  rateLimiter: TokenBucketConfigSchema.optional(),
  idempotency: IdempotencyCacheConfigSchema.optional()
});

export const ReplicatedReplicaConfigSchema = z.strictObject({
  primaryId: NonEmptyId,
  applyLatencyMs: FiniteNonNegative,
  applyJitterMs: FiniteNonNegative.optional(),
  readLatencyMs: FiniteNonNegative,
  maxConnections: z.number().int().min(1).max(10_000),
  maxQueueDepth: z.number().int().min(0).max(HARD_RESOURCE_CEILINGS.maxQueueDepthPerComponent),
  maxOutOfOrderBuffer: z.number().int().min(1).max(10_000).optional(),
  crashPersistence: z.enum(["PERSISTENT_KV", "VOLATILE_RESET"]).default("PERSISTENT_KV"),
  defaultReadConsistency: ReplicationConsistencyModeSchema.default("EVENTUAL"),
  consistencyViolationBehavior: z
    .enum(["SERVE_ANYWAY", "FAIL_UNMET_503", "WAIT_FOR_LSN", "FORWARD_TO_PRIMARY"])
    .default("SERVE_ANYWAY"),
  waitForLsnTimeoutMs: FinitePositive.optional()
});

export const RaftNodeConfigSchema = z.strictObject({
  clusterId: NonEmptyId,
  clusterNodeIds: z.array(NonEmptyId).min(1).max(HARD_RESOURCE_CEILINGS.maxNodes),
  storageMode: z.string().trim().min(1).max(64).default("DURABLE_ATOMIC_FSYNC"),
  readConsistency: z.string().trim().min(1).max(64).default("READ_AS_LOG_ENTRY"),
  enablePreVote: z.boolean().optional(),
  heartbeatIntervalMs: FinitePositive,
  electionTimeoutMinMs: FinitePositive,
  electionTimeoutMaxMs: FinitePositive,
  diskFlushLatencyMs: FiniteNonNegative.default(1),
  maxLogEntries: z.number().int().min(1).optional(),
  maxPendingAppendEntriesPerPeer: z.number().int().min(1).optional(),
  maxPendingPersistenceOpsPerNode: z.number().int().min(1).optional()
});

export const ClientNodeSchema = z.strictObject({
  id: NonEmptyId,
  kind: z.literal("client"),
  label: z.string().trim().min(1).max(120),
  position: PositionSchema,
  config: ClientConfigSchema
});

export const LoadBalancerNodeSchema = z.strictObject({
  id: NonEmptyId,
  kind: z.literal("load_balancer"),
  label: z.string().trim().min(1).max(120),
  position: PositionSchema,
  config: LoadBalancerConfigSchema
});

export const ApplicationServerNodeSchema = z.strictObject({
  id: NonEmptyId,
  kind: z.literal("app_server"),
  label: z.string().trim().min(1).max(120),
  position: PositionSchema,
  config: ApplicationServerConfigSchema
});

export const DatabaseNodeSchema = z.strictObject({
  id: NonEmptyId,
  kind: z.literal("database"),
  label: z.string().trim().min(1).max(120),
  position: PositionSchema,
  config: DatabaseConfigSchema
});

export const ReplicatedPrimaryNodeSchema = z.strictObject({
  id: NonEmptyId,
  kind: z.literal("replicated_primary"),
  label: z.string().trim().min(1).max(120),
  position: PositionSchema,
  config: ReplicatedPrimaryConfigSchema
});

export const ReplicatedReplicaNodeSchema = z.strictObject({
  id: NonEmptyId,
  kind: z.literal("replicated_replica"),
  label: z.string().trim().min(1).max(120),
  position: PositionSchema,
  config: ReplicatedReplicaConfigSchema
});

export const MessageQueueNodeSchema = z.strictObject({
  id: NonEmptyId,
  kind: z.literal("message_queue"),
  label: z.string().trim().min(1).max(120),
  position: PositionSchema,
  config: MessageQueueConfigSchema
});

export const RaftNodeSchema = z.strictObject({
  id: NonEmptyId,
  kind: z.literal("raft_node"),
  label: z.string().trim().min(1).max(120),
  position: PositionSchema,
  config: RaftNodeConfigSchema
});

export const NodeSchema = z.discriminatedUnion("kind", [
  ClientNodeSchema,
  LoadBalancerNodeSchema,
  ApplicationServerNodeSchema,
  DatabaseNodeSchema,
  ReplicatedPrimaryNodeSchema,
  ReplicatedReplicaNodeSchema,
  MessageQueueNodeSchema,
  RaftNodeSchema
]);

export const LinkDirectionConfigSchema = z.strictObject({
  baseLatencyMs: FiniteNonNegative,
  jitterMs: FiniteNonNegative,
  packetLossRate: z.number().finite().min(0).max(1),
  connectivity: z.enum(["CONNECTED", "DISCONNECTED"]),
  preserveFifoOrder: z.boolean()
});

export const NetworkLinkSchema = z.strictObject({
  id: NonEmptyId,
  sourceId: NonEmptyId,
  targetId: NonEmptyId,
  label: z.string().trim().max(120).optional(),
  forward: LinkDirectionConfigSchema,
  reverse: LinkDirectionConfigSchema
});

export const FaultDirectionSchema = z.enum(["BOTH", "FORWARD", "REVERSE"]);

export const ScheduledFaultSchema = z.discriminatedUnion("type", [
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("NODE_CRASH"),
    targetId: NonEmptyId
  }),
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("NODE_RECOVER"),
    targetId: NonEmptyId
  }),
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("LINK_DISCONNECT"),
    targetId: NonEmptyId,
    direction: FaultDirectionSchema.optional()
  }),
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("LINK_RECONNECT"),
    targetId: NonEmptyId,
    direction: FaultDirectionSchema.optional()
  }),
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("LINK_LATENCY_SPIKE"),
    targetId: NonEmptyId,
    direction: FaultDirectionSchema.optional(),
    addedLatencyMs: FiniteNonNegative,
    durationMs: FinitePositive.optional()
  }),
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("LINK_PACKET_LOSS"),
    targetId: NonEmptyId,
    direction: FaultDirectionSchema.optional(),
    packetLossRate: z.number().finite().min(0).max(1),
    durationMs: FinitePositive.optional()
  }),
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("CLOCK_SKEW"),
    targetId: NonEmptyId,
    offsetMs: z.number().finite().min(MIN_CLOCK_OFFSET_MS).max(MAX_CLOCK_OFFSET_MS),
    driftPpm: z.number().int().min(MIN_CLOCK_DRIFT_PPM).max(MAX_CLOCK_DRIFT_PPM).optional(),
    durationMs: FinitePositive.optional()
  }),
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("CLOCK_SKEW_RESET"),
    targetId: NonEmptyId
  }),
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("DISK_SLOW_IO"),
    targetId: NonEmptyId,
    addedLatencyMs: FiniteNonNegative,
    jitterMs: FiniteNonNegative.optional(),
    ioScope: z.enum(["WRITES_ONLY", "ALL_IO"]).optional(),
    durationMs: FinitePositive.optional()
  }),
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("DISK_SLOW_IO_RESTORE"),
    targetId: NonEmptyId
  }),
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("DISK_FAILURE"),
    targetId: NonEmptyId,
    mode: z.enum(["FAIL_WRITES", "FAIL_ALL_IO"]).optional(),
    durationMs: FinitePositive.optional()
  }),
  z.strictObject({
    id: NonEmptyId,
    atTimeMs: FiniteNonNegative,
    type: z.literal("DISK_RECOVER"),
    targetId: NonEmptyId
  })
]);

export const RecordedCommandSchema = z.strictObject({
  commandSeq: z.number().int().min(1),
  atTimeUs: z.number().int().min(0).max(HARD_RESOURCE_CEILINGS.maxVirtualTimeUs),
  afterSeq: z.number().int().min(0),
  action: z.strictObject({
    kind: z.enum([
      "NODE_CRASH",
      "NODE_RECOVER",
      "CLOCK_SKEW",
      "CLOCK_SKEW_RESET",
      "DISK_SLOW_IO",
      "DISK_SLOW_IO_RESTORE",
      "DISK_FAILURE",
      "DISK_RECOVER",
      "LINK_DISCONNECT",
      "LINK_RECONNECT",
      "LINK_LATENCY_SPIKE",
      "LINK_PACKET_LOSS"
    ]),
    targetId: NonEmptyId,
    params: z
      .record(z.string().max(64), z.union([z.string().max(256), z.number().finite(), z.boolean()]))
      .refine((obj) => Object.keys(obj).length <= 32, {
        message: "recordedCommands[].action.params cannot exceed 32 keys"
      })
  })
});

export const ExperimentDefinitionV1Schema = z.strictObject({
  schemaVersion: z.enum(EXPERIMENT_SCHEMA_VERSIONS),
  engineCompatibility: z.string().trim().min(1).max(64).default(SUPPORTED_ENGINE_COMPATIBILITY),
  metadata: ExperimentMetadataSchema,
  seed: z.union([z.string().min(1).max(256), z.number().int()]),
  limits: ResourceLimitsOverrideSchema.optional(),
  termination: TerminationSchema,
  nodes: z.array(NodeSchema).min(1).max(HARD_RESOURCE_CEILINGS.maxNodes),
  links: z.array(NetworkLinkSchema).max(HARD_RESOURCE_CEILINGS.maxLinks),
  faults: z.array(ScheduledFaultSchema).max(1000).default([]),
  recordedCommands: z.array(RecordedCommandSchema).max(1000).default([])
});

export type ExperimentDefinitionV1 = z.infer<typeof ExperimentDefinitionV1Schema>;
export type ExperimentDefinition = ExperimentDefinitionV1;
export type ExperimentNode = z.infer<typeof NodeSchema>;
export type ExperimentLink = z.infer<typeof NetworkLinkSchema>;
export type LinkDirectionConfig = z.infer<typeof LinkDirectionConfigSchema>;
export type ClientNode = z.infer<typeof ClientNodeSchema>;
export type LoadBalancerNode = z.infer<typeof LoadBalancerNodeSchema>;
export type ApplicationServerNode = z.infer<typeof ApplicationServerNodeSchema>;
export type DatabaseNode = z.infer<typeof DatabaseNodeSchema>;
export type ReplicatedPrimaryNode = z.infer<typeof ReplicatedPrimaryNodeSchema>;
export type ReplicatedReplicaNode = z.infer<typeof ReplicatedReplicaNodeSchema>;
export type MessageQueueNode = z.infer<typeof MessageQueueNodeSchema>;
export type RaftNode = z.infer<typeof RaftNodeSchema>;
export type ExperimentScheduledFault = z.infer<typeof ScheduledFaultSchema>;
