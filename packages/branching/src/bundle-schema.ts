import { PARADOX_CORE_VERSION, PARADOX_SNAPSHOT_FORMAT_VERSION, ParadoxError } from "@paradox/core";
import { RESILIENCE_LIMIT_CEILINGS } from "@paradox/resilience";
import {
  AppReadRoutingPolicySchema,
  CircuitBreakerConfigSchema,
  EXPERIMENT_SCHEMA_VERSIONS,
  ExperimentDefinitionV1Schema,
  FaultDirectionSchema,
  IdempotencyCacheConfigSchema,
  LinkDirectionConfigSchema,
  NetworkLinkSchema,
  NodeSchema,
  RaftReadConsistencyPolicySchema,
  ReplicationConsistencyModeSchema,
  RetryPolicyConfigSchema,
  ScheduledFaultSchema,
  TokenBucketConfigSchema,
  safeParseExperimentJson,
  validateExperiment,
  type ValidationIssue
} from "@paradox/schema";
import { computeTraceEventsDigest } from "@paradox/trace";
import { z } from "zod";
import { computeSnapshotV2Digest } from "./snapshot-v2.js";
import {
  BRANCHING_LIMITS,
  type ExperimentWorkspaceBundleV2
} from "./types.js";

z.config({ jitless: true });

const NonEmptyId = z.string().trim().min(1).max(128);
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const BranchMutationSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("UPDATE_NODE_CAPACITY"),
    targetId: NonEmptyId,
    maxConcurrency: z.number().int().min(1).max(10_000).optional(),
    maxConnections: z.number().int().min(1).max(10_000).optional(),
    maxQueueDepth: z.number().int().min(0).max(10_000).optional()
  }),
  z.strictObject({
    kind: z.literal("UPDATE_NODE_PROCESSING"),
    targetId: NonEmptyId,
    serviceTimeMs: z.number().finite().min(0).optional(),
    serviceJitterMs: z.number().finite().min(0).optional(),
    downstreamTargetId: NonEmptyId.optional(),
    clearDownstreamTarget: z.boolean().optional(),
    downstreamTimeoutMs: z.number().finite().gt(0).optional(),
    readLatencyMs: z.number().finite().min(0).optional(),
    writeLatencyMs: z.number().finite().min(0).optional(),
    latencyJitterMs: z.number().finite().min(0).optional()
  }),
  z.strictObject({
    kind: z.literal("UPDATE_LB_CONFIG"),
    targetId: NonEmptyId,
    targets: z.array(NonEmptyId).min(1).max(64).optional(),
    healthCheck: z
      .strictObject({
        enabled: z.boolean(),
        intervalMs: z.number().finite().gt(0),
        timeoutMs: z.number().finite().gt(0),
        unhealthyThreshold: z.number().int().min(1).max(100),
        healthyThreshold: z.number().int().min(1).max(100)
      })
      .optional()
  }),
  z.strictObject({
    kind: z.literal("UPDATE_WORKLOAD_CONFIG"),
    targetId: NonEmptyId,
    arrivalPattern: z.enum(["constant", "poisson", "burst", "finite_batch"]).optional(),
    rateRps: z.number().finite().gt(0).max(100_000).optional(),
    burstConfig: z
      .strictObject({
        burstRateRps: z.number().finite().gt(0).max(100_000),
        burstDurationMs: z.number().finite().gt(0),
        quietDurationMs: z.number().finite().gt(0)
      })
      .optional(),
    maxRequests: z.number().int().min(1).max(1_000_000).optional(),
    requestTimeoutMs: z.number().finite().gt(0).optional(),
    readRatio: z.number().finite().min(0).max(1).optional()
  }),
  z.strictObject({
    kind: z.literal("UPDATE_LINK_PARAMS"),
    targetId: NonEmptyId,
    direction: FaultDirectionSchema,
    baseLatencyMs: LinkDirectionConfigSchema.shape.baseLatencyMs.optional(),
    jitterMs: LinkDirectionConfigSchema.shape.jitterMs.optional(),
    packetLossRate: LinkDirectionConfigSchema.shape.packetLossRate.optional(),
    preserveFifoOrder: z.boolean().optional(),
    connectivity: z.enum(["CONNECTED", "DISCONNECTED"]).optional()
  }),
  z.strictObject({
    kind: z.literal("ADD_FUTURE_FAULT"),
    fault: ScheduledFaultSchema
  }),
  z.strictObject({
    kind: z.literal("REMOVE_FUTURE_FAULT"),
    faultId: NonEmptyId
  }),
  z.strictObject({
    kind: z.literal("MODIFY_FUTURE_FAULT"),
    faultId: NonEmptyId,
    fault: ScheduledFaultSchema
  }),
  z.strictObject({
    kind: z.literal("ADD_NODE"),
    node: NodeSchema
  }),
  z.strictObject({
    kind: z.literal("ADD_LINK"),
    link: NetworkLinkSchema
  }),
  z.strictObject({
    kind: z.literal("REMOVE_NODE"),
    targetId: NonEmptyId
  }),
  z.strictObject({
    kind: z.literal("REMOVE_LINK"),
    targetId: NonEmptyId
  }),
  z.strictObject({
    kind: z.literal("UPDATE_REPLICATION_POLICY"),
    targetId: NonEmptyId,
    replicationMode: z.enum(["ASYNC", "SEMI_SYNC", "SYNC_ALL"]).optional(),
    writeAckPolicy: z.enum(["LEADER_ONLY", "SYNC_QUORUM", "SYNC_ALL"]).optional(),
    requiredSyncReplicas: z.number().int().min(0).max(1_000).optional(),
    standbyAckStage: z.enum(["LOG_RECEIVED", "APPLIED"]).optional(),
    writeAckTimeoutMs: z.number().finite().gt(0).optional(),
    replicationDelayMs: z.number().finite().min(0).optional()
  }),
  z.strictObject({
    kind: z.literal("UPDATE_READ_CONSISTENCY"),
    targetId: NonEmptyId,
    defaultReadConsistency: ReplicationConsistencyModeSchema.optional(),
    consistencyViolationBehavior: z
      .enum(["SERVE_ANYWAY", "FAIL_UNMET_503", "WAIT_FOR_LSN", "FORWARD_TO_PRIMARY"])
      .optional(),
    operationConsistency: ReplicationConsistencyModeSchema.optional(),
    readRoutingPolicy: AppReadRoutingPolicySchema.optional(),
    downstreamWriteTargetId: NonEmptyId.optional(),
    downstreamReadTargets: z.array(NonEmptyId).min(1).max(1_000).optional()
  }),
  z.strictObject({
    kind: z.literal("UPDATE_RETRY_POLICY"),
    targetId: NonEmptyId,
    retryPolicy: RetryPolicyConfigSchema.optional(),
    downstreamRetryPolicy: RetryPolicyConfigSchema.optional(),
    attachIdempotencyKey: z.boolean().optional()
  }),
  z.strictObject({
    kind: z.literal("UPDATE_CIRCUIT_BREAKER"),
    targetId: NonEmptyId,
    circuitBreaker: CircuitBreakerConfigSchema.optional(),
    downstreamCircuitBreaker: CircuitBreakerConfigSchema.optional(),
    forceResetCircuitBreaker: z.boolean().optional()
  }),
  z.strictObject({
    kind: z.literal("UPDATE_RATE_LIMITER"),
    targetId: NonEmptyId,
    rateLimiter: TokenBucketConfigSchema
  }),
  z.strictObject({
    kind: z.literal("UPDATE_QUEUE_CONFIG"),
    targetId: NonEmptyId,
    maxQueueDepth: z.number().int().min(1).max(RESILIENCE_LIMIT_CEILINGS.maxQueueDepthPerNode).optional(),
    maxInFlightDeliveries: z
      .number()
      .int()
      .min(1)
      .max(RESILIENCE_LIMIT_CEILINGS.maxInFlightDeliveriesPerQueue)
      .optional(),
    maxDeliveries: z.number().int().min(1).max(32).optional(),
    ackTimeoutMs: z.number().finite().gt(0).optional(),
    overflowPolicy: z.enum(["REJECT_NEW", "DROP_OLDEST", "DEAD_LETTER_NEW"]).optional(),
    consumerIds: z.array(NonEmptyId).min(1).max(64).optional()
  }),
  z.strictObject({
    kind: z.literal("UPDATE_IDEMPOTENCY_POLICY"),
    targetId: NonEmptyId,
    idempotency: IdempotencyCacheConfigSchema
  }),
  z.strictObject({
    kind: z.literal("UPDATE_CONSENSUS_CONFIG"),
    targetId: NonEmptyId,
    applyToCluster: z.boolean().optional(),
    readConsistency: RaftReadConsistencyPolicySchema.optional(),
    heartbeatIntervalMs: z.number().finite().gt(0).optional(),
    electionTimeoutMinMs: z.number().finite().gt(0).optional(),
    electionTimeoutMaxMs: z.number().finite().gt(0).optional(),
    diskFlushLatencyMs: z.number().finite().min(0).optional()
  })
]);

const BranchMutationRecordSchema = z.strictObject({
  mutationSeq: z.number().int().min(1),
  atTimeUs: z.number().int().min(0),
  afterSeq: z.number().int().min(0),
  mutation: BranchMutationSchema,
  summary: z.string().min(1).max(400)
});

const SimulationSnapshotV2Schema = z.strictObject({
  snapshotFormatVersion: z.literal(PARADOX_SNAPSHOT_FORMAT_VERSION),
  engineVersion: z.string().min(1),
  experimentSchemaVersion: z.enum(EXPERIMENT_SCHEMA_VERSIONS),
  integrity: z.strictObject({
    algorithm: z.literal("SHA-256"),
    snapshotDigest: Sha256HexSchema
  }),
  identity: z.strictObject({
    experimentId: NonEmptyId,
    masterSeed: z.union([z.string().min(1), z.number().int()]),
    branchId: NonEmptyId,
    parentCheckpointId: z.string().nullable()
  }),
  effectiveConfig: ExperimentDefinitionV1Schema,
  branchMutationsApplied: z.array(BranchMutationRecordSchema).max(BRANCHING_LIMITS.maxCumulativeBranchMutations),
  kernelSnapshot: z.record(z.string(), z.unknown())
});

const CheckpointRecordSchema = z.strictObject({
  checkpointId: NonEmptyId,
  experimentId: NonEmptyId,
  branchId: NonEmptyId,
  parentCheckpointId: z.string().nullable(),
  kind: z.enum(["MANUAL", "AUTO", "BRANCH_BASE"]),
  label: z.string().min(1).max(160),
  createdAtIso: z.string(),
  pinned: z.boolean(),
  virtualTimeUs: z.number().int().min(0),
  lastProcessedSeq: z.number().int().min(0),
  eventsProcessed: z.number().int().min(0),
  atTimestampBoundary: z.boolean(),
  canonicalStateHash: Sha256HexSchema,
  snapshotDigest: Sha256HexSchema,
  traceCutoffSeq: z.number().int().min(0),
  traceSegmentIds: z.array(NonEmptyId),
  snapshotByteSize: z.number().int().min(1).max(BRANCHING_LIMITS.maxSnapshotJsonBytes),
  metricsSummary: z.unknown(),
  snapshot: SimulationSnapshotV2Schema
});

const TraceSegmentSchema = z.strictObject({
  segmentId: NonEmptyId,
  experimentId: NonEmptyId,
  branchId: NonEmptyId,
  startSeq: z.number().int().min(1),
  endSeq: z.number().int().min(1),
  overflowPolicy: z.enum(["RING_BUFFER", "HALT_ON_LIMIT"]),
  traceTruncated: z.boolean(),
  truncatedCount: z.number().int().min(0),
  eventsDigest: Sha256HexSchema,
  events: z.array(z.record(z.string(), z.unknown())).max(BRANCHING_LIMITS.hardMaxTraceEventsPerBranch)
});

const ExperimentBranchSchema = z.strictObject({
  branchId: NonEmptyId,
  experimentId: NonEmptyId,
  name: z.string().min(1).max(120),
  parentBranchId: z.string().nullable(),
  forkCheckpointId: z.string().nullable(),
  forkVirtualTimeUs: z.number().int().min(0),
  forkAfterSeq: z.number().int().min(0),
  forkTraceSeq: z.number().int().min(0),
  appliedMutations: z.array(BranchMutationRecordSchema),
  ancestorTraceSegmentIds: z.array(NonEmptyId),
  branchTraceSegmentIds: z.array(NonEmptyId),
  headCheckpointId: z.string().nullable(),
  status: z.string().min(1),
  lastVirtualTimeUs: z.number().int().min(0),
  lastEventsProcessed: z.number().int().min(0),
  outcomeSummary: z.record(z.string(), z.unknown()).optional()
});

export const ExperimentWorkspaceBundleV2Schema = z.strictObject({
  bundleVersion: z.literal("2.0.0"),
  exportedAtIso: z.string(),
  baseExperiment: ExperimentDefinitionV1Schema,
  checkpoints: z.array(CheckpointRecordSchema).max(BRANCHING_LIMITS.hardMaxCheckpointsPerExperiment),
  branches: z.array(ExperimentBranchSchema).max(BRANCHING_LIMITS.hardMaxBranchesPerExperiment),
  traceSegments: z.array(TraceSegmentSchema)
});

export interface WorkspaceBundleValidationResult {
  readonly valid: boolean;
  readonly issues: readonly ValidationIssue[];
  readonly bundle?: ExperimentWorkspaceBundleV2;
}

/**
 * Validates and verifies cryptographic digests of an imported declarative ExperimentWorkspaceBundleV2 payload.
 */
export function parseAndValidateWorkspaceBundleJson(rawJson: string): WorkspaceBundleValidationResult {
  let parsed: unknown;
  try {
    parsed = safeParseExperimentJson(rawJson, BRANCHING_LIMITS.maxWorkspaceBundleBytes);
  } catch (error) {
    if (error instanceof ParadoxError) {
      return {
        valid: false,
        issues: [{ code: error.code, severity: "error", message: error.message }]
      };
    }
    throw error;
  }

  const struct = ExperimentWorkspaceBundleV2Schema.safeParse(parsed);
  if (!struct.success) {
    return {
      valid: false,
      issues: struct.error.issues.map((issue) => ({
        code: "INVALID_EXPERIMENT_SCHEMA",
        severity: "error" as const,
        message: issue.message,
        fieldPath: issue.path.join(".")
      }))
    };
  }

  const bundle = struct.data as unknown as ExperimentWorkspaceBundleV2;
  const baseCheck = validateExperiment(bundle.baseExperiment);
  if (!baseCheck.valid) {
    return { valid: false, issues: baseCheck.issues };
  }

  const issues: ValidationIssue[] = [];
  for (const ckpt of bundle.checkpoints) {
    if (ckpt.snapshot.engineVersion !== PARADOX_CORE_VERSION) {
      issues.push({
        code: "INCOMPATIBLE_SNAPSHOT_VERSION",
        severity: "error",
        message: `Checkpoint "${ckpt.checkpointId}" targets engine ${ckpt.snapshot.engineVersion} (current ${PARADOX_CORE_VERSION})`,
        entityId: ckpt.checkpointId
      });
      continue;
    }
    const { integrity, ...body } = ckpt.snapshot;
    const expected = computeSnapshotV2Digest(body);
    if (expected !== integrity.snapshotDigest || ckpt.snapshotDigest !== integrity.snapshotDigest) {
      issues.push({
        code: "SNAPSHOT_INTEGRITY_FAILED",
        severity: "error",
        message: `Checkpoint "${ckpt.checkpointId}" failed SHA-256 integrity verification`,
        entityId: ckpt.checkpointId
      });
    }
  }

  for (const seg of bundle.traceSegments) {
    const expectedSegDigest = computeTraceEventsDigest(
      seg.events,
      seg.overflowPolicy,
      seg.traceTruncated,
      seg.truncatedCount
    );
    if (expectedSegDigest !== seg.eventsDigest) {
      issues.push({
        code: "SNAPSHOT_INTEGRITY_FAILED",
        severity: "error",
        message: `Trace segment "${seg.segmentId}" failed SHA-256 digest verification`,
        entityId: seg.segmentId
      });
    }
  }

  if (issues.length > 0) {
    return { valid: false, issues };
  }
  return { valid: true, issues: [], bundle };
}

export function serializeWorkspaceBundle(bundle: ExperimentWorkspaceBundleV2): string {
  const checked = ExperimentWorkspaceBundleV2Schema.safeParse(bundle);
  if (!checked.success) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "Cannot serialize invalid ExperimentWorkspaceBundleV2");
  }
  return `${JSON.stringify(bundle, null, 2)}\n`;
}
