import { ParadoxError } from "@paradox/core";

/**
 * Deterministic per-component and aggregate experiment-wide resource limits for resilience features.
 */
export const RESILIENCE_LIMIT_CEILINGS = {
  maxQueueDepthPerNode: 10_000,
  maxInFlightDeliveriesPerQueue: 1_000,
  maxDlqDepthPerQueue: 10_000,
  maxIdempotencyEntriesPerNode: 20_000,
  maxBreakerWindowSize: 500,
  maxHalfOpenCalls: 16,
  maxRetryAttempts: 16,
  maxRetryBudgetSubBuckets: 10,
  maxRetryBudgetWindowMs: 60_000,
  maxTokenBucketCapacity: 100_000,
  maxRateLimiterQueueDepth: 2_000,
  maxAggregateQueuedMessages: 25_000,
  maxAggregateDlqMessages: 25_000,
  maxAggregateRateLimiterQueueDepth: 10_000,
  maxAggregateIdempotencyEntries: 50_000,
  maxAggregateAuditWriteKeys: 20_000,
  maxEstimatedResilienceSnapshotBytes: 4 * 1024 * 1024
} as const;

export interface AggregateResilienceUsage {
  readonly totalMaxQueueDepth: number;
  readonly totalMaxDlqDepth: number;
  readonly totalMaxRateLimiterQueueDepth: number;
  readonly totalMaxIdempotencyEntries: number;
}

export interface AggregateBudgetAssessment {
  readonly withinBudget: boolean;
  readonly estimatedWorstCaseBytes: number;
  readonly violations: readonly string[];
}

const ESTIMATED_BYTES_PER_QUEUE_MESSAGE = 180;
const ESTIMATED_BYTES_PER_IDEMPOTENCY_ENTRY = 220;
const ESTIMATED_BYTES_PER_RATE_LIMITER_WAIT_ITEM = 120;

/**
 * Evaluates aggregate resilience memory/snapshot capacity across all configured components
 * so multi-node topologies cannot bypass per-node caps into multi-megabyte snapshot allocation.
 */
export function assessAggregateResilienceBudget(
  usage: AggregateResilienceUsage
): AggregateBudgetAssessment {
  const violations: string[] = [];

  if (usage.totalMaxQueueDepth > RESILIENCE_LIMIT_CEILINGS.maxAggregateQueuedMessages) {
    violations.push(
      `Aggregate queue capacity (${String(usage.totalMaxQueueDepth)}) exceeds limit (${String(RESILIENCE_LIMIT_CEILINGS.maxAggregateQueuedMessages)})`
    );
  }
  if (usage.totalMaxDlqDepth > RESILIENCE_LIMIT_CEILINGS.maxAggregateDlqMessages) {
    violations.push(
      `Aggregate DLQ capacity (${String(usage.totalMaxDlqDepth)}) exceeds limit (${String(RESILIENCE_LIMIT_CEILINGS.maxAggregateDlqMessages)})`
    );
  }
  if (
    usage.totalMaxRateLimiterQueueDepth > RESILIENCE_LIMIT_CEILINGS.maxAggregateRateLimiterQueueDepth
  ) {
    violations.push(
      `Aggregate rate-limiter queue capacity (${String(usage.totalMaxRateLimiterQueueDepth)}) exceeds limit (${String(RESILIENCE_LIMIT_CEILINGS.maxAggregateRateLimiterQueueDepth)})`
    );
  }
  if (usage.totalMaxIdempotencyEntries > RESILIENCE_LIMIT_CEILINGS.maxAggregateIdempotencyEntries) {
    violations.push(
      `Aggregate idempotency cache capacity (${String(usage.totalMaxIdempotencyEntries)}) exceeds limit (${String(RESILIENCE_LIMIT_CEILINGS.maxAggregateIdempotencyEntries)})`
    );
  }

  const estimatedWorstCaseBytes =
    usage.totalMaxQueueDepth * ESTIMATED_BYTES_PER_QUEUE_MESSAGE +
    usage.totalMaxDlqDepth * ESTIMATED_BYTES_PER_QUEUE_MESSAGE +
    usage.totalMaxRateLimiterQueueDepth * ESTIMATED_BYTES_PER_RATE_LIMITER_WAIT_ITEM +
    usage.totalMaxIdempotencyEntries * ESTIMATED_BYTES_PER_IDEMPOTENCY_ENTRY;

  if (estimatedWorstCaseBytes > RESILIENCE_LIMIT_CEILINGS.maxEstimatedResilienceSnapshotBytes) {
    violations.push(
      `Estimated worst-case resilience state footprint (${String(estimatedWorstCaseBytes)} B) exceeds ${String(RESILIENCE_LIMIT_CEILINGS.maxEstimatedResilienceSnapshotBytes)} B budget`
    );
  }

  return {
    withinBudget: violations.length === 0,
    estimatedWorstCaseBytes,
    violations
  };
}

/**
 * Throws deterministic RESOURCE_LIMIT_EXCEEDED if aggregate resilience allocations exceed safety ceilings.
 */
export function assertAggregateResilienceBudget(usage: AggregateResilienceUsage): number {
  const result = assessAggregateResilienceBudget(usage);
  if (!result.withinBudget) {
    throw new ParadoxError("RESOURCE_LIMIT_EXCEEDED", result.violations.join("; "), {
      estimatedWorstCaseBytes: result.estimatedWorstCaseBytes,
      violations: result.violations
    });
  }
  return result.estimatedWorstCaseBytes;
}
