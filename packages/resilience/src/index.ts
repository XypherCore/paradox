export {
  applyNodeResilienceFault,
  type NodeResilienceFaultHandlers
} from "./fault-adapter.js";
export {
  LocalClockModel,
  MAX_CLOCK_DRIFT_PPM,
  MAX_CLOCK_OFFSET_MS,
  MIN_CLOCK_DRIFT_PPM,
  MIN_CLOCK_OFFSET_MS,
  validateClockSkewParams,
  type ClockRestoreResult,
  type ClockSkewParams,
  type ClockSkewTransitionResult,
  type LocalClockSnapshot,
  type PendingLocalTimer,
  type RescheduledLocalTimer
} from "./clock.js";
export {
  CircuitBreaker,
  type CircuitBreakerConfig,
  type CircuitBreakerSnapshot,
  type CircuitBreakerState,
  type CircuitCooldownClockMode,
  type CircuitOutcomeResult,
  type CircuitPermitResult,
  type CircuitTransitionEvent,
  type ValidatedCircuitBreakerConfig
} from "./circuit-breaker.js";
export {
  DiskIoFaultModel,
  type DiskFailureMode,
  type DiskIoEvaluation,
  type DiskIoFaultSnapshot,
  type DiskIoScope,
  type DiskSlowIoConfig
} from "./disk.js";
export {
  BoundedIdempotencyCache,
  type IdempotencyBeginResult,
  type IdempotencyCacheConfig,
  type IdempotencyCacheSnapshot,
  type IdempotencyDurability,
  type IdempotencyEntry,
  type IdempotencyInFlightPolicy,
  type IdempotencyWaiter
} from "./idempotency.js";
export {
  RESILIENCE_MODEL_DOCS,
  type ResilienceModelDocEntry
} from "./model-docs.js";
export {
  RESILIENCE_MONITOR_ID,
  ResilienceMonitor,
  type ResilienceCountersSummary,
  type ResilienceMonitorOptions,
  type ResilienceMonitorSnapshot
} from "./monitor.js";
export {
  TokenBucketRateLimiter,
  type QueuedRateLimitEntry,
  type RateLimitAcquireResult,
  type RateLimitExceededPolicy,
  type TokenBucketConfig,
  type TokenBucketSnapshot
} from "./rate-limiter.js";
export {
  RESILIENCE_LIMIT_CEILINGS,
  assessAggregateResilienceBudget,
  assertAggregateResilienceBudget,
  type AggregateBudgetAssessment,
  type AggregateResilienceUsage
} from "./resource-budgets.js";
export {
  DEFAULT_RETRYABLE_FAILURE_REASONS,
  RetryBudgetTracker,
  UNCERTAIN_TIMEOUT_FAILURE_REASONS,
  computeBackoffDelayUs,
  evaluateRetryDecision,
  validateRetryPolicyConfig,
  type BackoffJitterMode,
  type BackoffStrategy,
  type RetryBudgetConfig,
  type RetryBudgetSnapshot,
  type RetryDecision,
  type RetryPolicyConfig,
  type StaleAttemptPolicy
} from "./retry-policy.js";

export const RESILIENCE_PACKAGE_INFO = {
  packageName: "@paradox/resilience",
  version: "0.6.0",
  zeroExternalDependencies: true
} as const;
