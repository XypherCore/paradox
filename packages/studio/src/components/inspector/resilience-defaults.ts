import type {
  CircuitBreakerConfig,
  IdempotencyCacheConfig,
  RetryPolicyConfig,
  TokenBucketConfig
} from "@paradox/resilience";

export function parseFiniteNumber(
  raw: string,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER
): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min) return fallback;
  return Math.min(max, num);
}

export function parseIntClamped(
  raw: string,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER
): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

export function createDefaultRetryPolicy(): RetryPolicyConfig {
  return {
    maxAttempts: 3,
    perAttemptTimeoutMs: 250,
    backoffStrategy: "EXPONENTIAL",
    baseBackoffMs: 25,
    maxBackoffMs: 250,
    jitterMode: "FULL",
    staleAttemptPolicy: "IGNORE_STALE_ATTEMPT",
    allowNonIdempotentWriteRetries: false,
    retryOnUncertainTimeout: false,
    retryBudget: {
      enabled: false,
      windowMs: 1000,
      maxRetryRatio: 0.2,
      minRetriesInWindow: 1
    }
  };
}

export function createDefaultCircuitBreaker(): CircuitBreakerConfig {
  return {
    enabled: true,
    slidingWindowSize: 10,
    minimumNumberOfCalls: 5,
    failureRateThreshold: 0.5,
    consecutiveFailureThreshold: 3,
    openDurationMs: 1000,
    halfOpenMaxCalls: 3,
    halfOpenSuccessThreshold: 2,
    resetOnCrash: true,
    cooldownClockMode: "CANONICAL",
    countRateLimitAsFailure: false
  };
}

export function createDefaultTokenBucket(): TokenBucketConfig {
  return {
    enabled: true,
    bucketCapacity: 20,
    refillRatePerSec: 15,
    tokensPerRequest: 1,
    exceededPolicy: "REJECT_429",
    maxQueueDepth: 0
  };
}

export function createDefaultIdempotencyCache(): IdempotencyCacheConfig {
  return {
    enabled: true,
    ttlMs: 5000,
    maxEntries: 512,
    inFlightPolicy: "REJECT_IN_FLIGHT_409",
    durability: "PERSISTENT",
    maxWaitersPerKey: 32
  };
}
