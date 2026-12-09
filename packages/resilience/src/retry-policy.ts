import {
  ParadoxError,
  assertSafeJsonStructure,
  msToUs,
  type Sfc32Prng,
  type SimTimeUs
} from "@paradox/core";
import { RESILIENCE_LIMIT_CEILINGS } from "./resource-budgets.js";

export type BackoffStrategy = "FIXED" | "EXPONENTIAL";
export type BackoffJitterMode = "NONE" | "FULL" | "EQUAL" | "DECORRELATED";
export type StaleAttemptPolicy = "IGNORE_STALE_ATTEMPT";

export interface RetryBudgetConfig {
  readonly enabled: boolean;
  readonly windowMs: number;
  readonly maxRetryRatio: number;
  readonly minRetriesInWindow: number;
}

export interface RetryPolicyConfig {
  readonly maxAttempts: number;
  readonly perAttemptTimeoutMs?: number | undefined;
  readonly backoffStrategy: BackoffStrategy;
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly jitterMode: BackoffJitterMode;
  readonly staleAttemptPolicy?: StaleAttemptPolicy | undefined;
  readonly allowNonIdempotentWriteRetries?: boolean | undefined;
  readonly retryOnUncertainTimeout?: boolean | undefined;
  readonly retryableFailureReasons?: readonly string[] | undefined;
  readonly retryBudget?: RetryBudgetConfig | undefined;
}

export interface RetryBudgetSnapshot {
  readonly enabled: boolean;
  readonly bucketDurationUs: number;
  readonly maxRetryRatio: number;
  readonly minRetriesInWindow: number;
  readonly currentBucketIndex: number;
  readonly currentBucketId: number;
  readonly firstAttemptsBuckets: readonly number[];
  readonly retryAttemptsBuckets: readonly number[];
  readonly allowedCount: number;
  readonly suppressedCount: number;
}

export const DEFAULT_RETRYABLE_FAILURE_REASONS: readonly string[] = [
  "FAILED_TIMEOUT",
  "ATTEMPT_TIMEOUT",
  "QUEUE_FULL_503",
  "NO_HEALTHY_BACKENDS_503",
  "DB_SATURATED_503",
  "DOWNSTREAM_TIMEOUT_504",
  "RATE_LIMITED_429",
  "CIRCUIT_OPEN_REJECTED",
  "CIRCUIT_HALF_OPEN_FULL",
  "DISK_IO_ERROR",
  "REPL_DISK_WRITE_FAILED",
  "REPL_WRITE_ACK_TIMEOUT"
] as const;

export const UNCERTAIN_TIMEOUT_FAILURE_REASONS = new Set<string>([
  "FAILED_TIMEOUT",
  "ATTEMPT_TIMEOUT",
  "DOWNSTREAM_TIMEOUT_504",
  "REPL_WRITE_ACK_TIMEOUT"
]);

export type RetryDecision =
  | {
      readonly shouldRetry: true;
      readonly nextAttemptNumber: number;
      readonly backoffDelayUs: number;
      readonly nextAttemptAtUs: SimTimeUs;
      readonly clampedAttemptTimeoutUs: number;
    }
  | {
      readonly shouldRetry: false;
      readonly stopReason:
        | "MAX_ATTEMPTS_REACHED"
        | "NON_RETRYABLE_FAILURE"
        | "UNCERTAIN_WRITE_OUTCOME_NOT_RETRYABLE"
        | "NON_IDEMPOTENT_WRITE_RETRY_BLOCKED"
        | "LOGICAL_DEADLINE_EXHAUSTED"
        | "RETRY_BUDGET_EXHAUSTED";
    };

const NUM_BUCKETS = RESILIENCE_LIMIT_CEILINGS.maxRetryBudgetSubBuckets;

/**
 * Deterministic O(1) sliding-window retry budget tracker split into 10 sub-buckets.
 */
export class RetryBudgetTracker {
  private enabled: boolean;
  private bucketDurationUs: number;
  private maxRetryRatio: number;
  private minRetriesInWindow: number;
  private currentBucketIndex = 0;
  private currentBucketId = 0;
  private firstAttemptsBuckets: number[] = new Array<number>(NUM_BUCKETS).fill(0);
  private retryAttemptsBuckets: number[] = new Array<number>(NUM_BUCKETS).fill(0);
  private allowedCount = 0;
  private suppressedCount = 0;

  public constructor(config?: RetryBudgetConfig) {
    const windowMs = config?.windowMs ?? 10_000;
    if (
      !Number.isFinite(windowMs) ||
      windowMs <= 0 ||
      windowMs > RESILIENCE_LIMIT_CEILINGS.maxRetryBudgetWindowMs
    ) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `RetryBudget windowMs must be in (0, ${String(RESILIENCE_LIMIT_CEILINGS.maxRetryBudgetWindowMs)}]`
      );
    }
    const ratio = config?.maxRetryRatio ?? 0.25;
    if (!Number.isFinite(ratio) || ratio < 0) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "RetryBudget maxRetryRatio must be >= 0");
    }
    const minRetries = config?.minRetriesInWindow ?? 5;
    if (!Number.isInteger(minRetries) || minRetries < 0) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "RetryBudget minRetriesInWindow must be an integer >= 0");
    }
    this.enabled = config?.enabled ?? false;
    this.bucketDurationUs = Math.max(1, Math.floor(msToUs(windowMs) / NUM_BUCKETS));
    this.maxRetryRatio = ratio;
    this.minRetriesInWindow = minRetries;
  }

  private advanceTo(nowUs: SimTimeUs): void {
    const targetBucketId = Math.floor(Math.max(0, nowUs) / this.bucketDurationUs);
    if (targetBucketId <= this.currentBucketId) return;
    const steps = targetBucketId - this.currentBucketId;
    if (steps >= NUM_BUCKETS) {
      this.firstAttemptsBuckets.fill(0);
      this.retryAttemptsBuckets.fill(0);
      this.currentBucketId = targetBucketId;
      this.currentBucketIndex = targetBucketId % NUM_BUCKETS;
      return;
    }
    for (let s = 1; s <= steps; s += 1) {
      const idx = (this.currentBucketIndex + s) % NUM_BUCKETS;
      this.firstAttemptsBuckets[idx] = 0;
      this.retryAttemptsBuckets[idx] = 0;
    }
    this.currentBucketId = targetBucketId;
    this.currentBucketIndex = (this.currentBucketIndex + steps) % NUM_BUCKETS;
  }

  public recordFirstAttempt(nowUs: SimTimeUs): void {
    this.advanceTo(nowUs);
    this.firstAttemptsBuckets[this.currentBucketIndex] =
      (this.firstAttemptsBuckets[this.currentBucketIndex] ?? 0) + 1;
  }

  public getWindowCounts(nowUs?: SimTimeUs): {
    readonly firstAttempts: number;
    readonly retryAttempts: number;
    readonly maxAllowedRetries: number;
  } {
    if (nowUs !== undefined) {
      this.advanceTo(nowUs);
    }
    let first = 0;
    let retries = 0;
    for (let i = 0; i < NUM_BUCKETS; i += 1) {
      first += this.firstAttemptsBuckets[i] ?? 0;
      retries += this.retryAttemptsBuckets[i] ?? 0;
    }
    const maxAllowedRetries =
      this.minRetriesInWindow + Math.floor(first * this.maxRetryRatio);
    return { firstAttempts: first, retryAttempts: retries, maxAllowedRetries };
  }

  public canRetryAndConsume(nowUs: SimTimeUs): boolean {
    this.advanceTo(nowUs);
    if (!this.enabled) {
      this.allowedCount += 1;
      return true;
    }
    const counts = this.getWindowCounts();
    if (counts.retryAttempts < counts.maxAllowedRetries) {
      this.retryAttemptsBuckets[this.currentBucketIndex] =
        (this.retryAttemptsBuckets[this.currentBucketIndex] ?? 0) + 1;
      this.allowedCount += 1;
      return true;
    }
    this.suppressedCount += 1;
    return false;
  }

  public getAllowedCount(): number {
    return this.allowedCount;
  }

  public getSuppressedCount(): number {
    return this.suppressedCount;
  }

  public updateConfig(config?: RetryBudgetConfig, nowUs?: SimTimeUs): void {
    const windowMs = config?.windowMs ?? 10_000;
    if (
      !Number.isFinite(windowMs) ||
      windowMs <= 0 ||
      windowMs > RESILIENCE_LIMIT_CEILINGS.maxRetryBudgetWindowMs
    ) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `RetryBudget windowMs must be in (0, ${String(RESILIENCE_LIMIT_CEILINGS.maxRetryBudgetWindowMs)}]`
      );
    }
    const ratio = config?.maxRetryRatio ?? 0.25;
    if (!Number.isFinite(ratio) || ratio < 0) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "RetryBudget maxRetryRatio must be >= 0");
    }
    const minRetries = config?.minRetriesInWindow ?? 5;
    if (!Number.isInteger(minRetries) || minRetries < 0) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "RetryBudget minRetriesInWindow must be an integer >= 0");
    }
    if (nowUs !== undefined) {
      this.advanceTo(nowUs);
    }
    const newBucketDurationUs = Math.max(1, Math.floor(msToUs(windowMs) / NUM_BUCKETS));
    const oldBucketDurationUs = this.bucketDurationUs;
    if (newBucketDurationUs !== oldBucketDurationUs) {
      const refUs = nowUs !== undefined ? Math.max(0, nowUs) : this.currentBucketId * oldBucketDurationUs;
      const newCurrentBucketId = Math.floor(refUs / newBucketDurationUs);
      const newCurrentBucketIndex = newCurrentBucketId % NUM_BUCKETS;
      const nextFirst = new Array<number>(NUM_BUCKETS).fill(0);
      const nextRetry = new Array<number>(NUM_BUCKETS).fill(0);
      for (let age = 0; age < NUM_BUCKETS; age += 1) {
        const oldBucketId = this.currentBucketId - age;
        if (oldBucketId < 0) {
          break;
        }
        const oldIdx = ((this.currentBucketIndex - age) % NUM_BUCKETS + NUM_BUCKETS) % NUM_BUCKETS;
        const firstCount = this.firstAttemptsBuckets[oldIdx] ?? 0;
        const retryCount = this.retryAttemptsBuckets[oldIdx] ?? 0;
        if (firstCount === 0 && retryCount === 0) {
          continue;
        }
        const approxBucketUs = Math.min(
          refUs,
          oldBucketId * oldBucketDurationUs + Math.floor(oldBucketDurationUs / 2)
        );
        const mappedBucketId = Math.floor(approxBucketUs / newBucketDurationUs);
        const newAge = newCurrentBucketId - mappedBucketId;
        if (newAge >= 0 && newAge < NUM_BUCKETS) {
          const targetIdx = ((newCurrentBucketIndex - newAge) % NUM_BUCKETS + NUM_BUCKETS) % NUM_BUCKETS;
          nextFirst[targetIdx] = (nextFirst[targetIdx] ?? 0) + firstCount;
          nextRetry[targetIdx] = (nextRetry[targetIdx] ?? 0) + retryCount;
        }
      }
      this.bucketDurationUs = newBucketDurationUs;
      this.currentBucketId = newCurrentBucketId;
      this.currentBucketIndex = newCurrentBucketIndex;
      this.firstAttemptsBuckets = nextFirst;
      this.retryAttemptsBuckets = nextRetry;
    }
    this.enabled = config?.enabled ?? false;
    this.maxRetryRatio = ratio;
    this.minRetriesInWindow = minRetries;
  }

  public snapshot(): RetryBudgetSnapshot {
    return {
      enabled: this.enabled,
      bucketDurationUs: this.bucketDurationUs,
      maxRetryRatio: this.maxRetryRatio,
      minRetriesInWindow: this.minRetriesInWindow,
      currentBucketIndex: this.currentBucketIndex,
      currentBucketId: this.currentBucketId,
      firstAttemptsBuckets: [...this.firstAttemptsBuckets],
      retryAttemptsBuckets: [...this.retryAttemptsBuckets],
      allowedCount: this.allowedCount,
      suppressedCount: this.suppressedCount
    };
  }

  public restore(raw: unknown): void {
    assertSafeJsonStructure(raw);
    const snap = raw as Partial<RetryBudgetSnapshot>;
    if (
      typeof snap.enabled !== "boolean" ||
      typeof snap.bucketDurationUs !== "number" ||
      typeof snap.maxRetryRatio !== "number" ||
      typeof snap.minRetriesInWindow !== "number" ||
      typeof snap.currentBucketIndex !== "number" ||
      typeof snap.currentBucketId !== "number" ||
      !Array.isArray(snap.firstAttemptsBuckets) ||
      snap.firstAttemptsBuckets.length !== NUM_BUCKETS ||
      !Array.isArray(snap.retryAttemptsBuckets) ||
      snap.retryAttemptsBuckets.length !== NUM_BUCKETS ||
      typeof snap.allowedCount !== "number" ||
      typeof snap.suppressedCount !== "number"
    ) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted RetryBudgetSnapshot");
    }
    this.enabled = snap.enabled;
    this.bucketDurationUs = snap.bucketDurationUs;
    this.maxRetryRatio = snap.maxRetryRatio;
    this.minRetriesInWindow = snap.minRetriesInWindow;
    this.currentBucketIndex = snap.currentBucketIndex;
    this.currentBucketId = snap.currentBucketId;
    this.firstAttemptsBuckets = snap.firstAttemptsBuckets.map((n) => Math.max(0, Number(n)));
    this.retryAttemptsBuckets = snap.retryAttemptsBuckets.map((n) => Math.max(0, Number(n)));
    this.allowedCount = snap.allowedCount;
    this.suppressedCount = snap.suppressedCount;
  }
}

export function validateRetryPolicyConfig(cfg: RetryPolicyConfig): {
  readonly maxAttempts: number;
  readonly perAttemptTimeoutUs: number | null;
  readonly backoffStrategy: BackoffStrategy;
  readonly baseBackoffUs: number;
  readonly maxBackoffUs: number;
  readonly jitterMode: BackoffJitterMode;
  readonly staleAttemptPolicy: StaleAttemptPolicy;
  readonly allowNonIdempotentWriteRetries: boolean;
  readonly retryOnUncertainTimeout: boolean;
  readonly retryableReasons: ReadonlySet<string>;
} {
  if (
    !Number.isInteger(cfg.maxAttempts) ||
    cfg.maxAttempts < 1 ||
    cfg.maxAttempts > RESILIENCE_LIMIT_CEILINGS.maxRetryAttempts
  ) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `RetryPolicy maxAttempts must be an integer in [1, ${String(RESILIENCE_LIMIT_CEILINGS.maxRetryAttempts)}]`
    );
  }
  if (cfg.perAttemptTimeoutMs !== undefined && (!Number.isFinite(cfg.perAttemptTimeoutMs) || cfg.perAttemptTimeoutMs <= 0)) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "RetryPolicy perAttemptTimeoutMs must be > 0");
  }
  const minBase = cfg.maxAttempts > 1 ? 0.1 : 0;
  if (!Number.isFinite(cfg.baseBackoffMs) || cfg.baseBackoffMs < minBase) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `RetryPolicy baseBackoffMs must be >= ${String(minBase)} when maxAttempts = ${String(cfg.maxAttempts)}`
    );
  }
  if (!Number.isFinite(cfg.maxBackoffMs) || cfg.maxBackoffMs < cfg.baseBackoffMs) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "RetryPolicy maxBackoffMs must be >= baseBackoffMs");
  }
  return {
    maxAttempts: cfg.maxAttempts,
    perAttemptTimeoutUs: cfg.perAttemptTimeoutMs !== undefined ? msToUs(cfg.perAttemptTimeoutMs) : null,
    backoffStrategy: cfg.backoffStrategy,
    baseBackoffUs: msToUs(cfg.baseBackoffMs),
    maxBackoffUs: msToUs(cfg.maxBackoffMs),
    jitterMode: cfg.jitterMode,
    staleAttemptPolicy: cfg.staleAttemptPolicy ?? "IGNORE_STALE_ATTEMPT",
    allowNonIdempotentWriteRetries: cfg.allowNonIdempotentWriteRetries ?? false,
    retryOnUncertainTimeout: cfg.retryOnUncertainTimeout ?? false,
    retryableReasons: new Set(cfg.retryableFailureReasons ?? DEFAULT_RETRYABLE_FAILURE_REASONS)
  };
}

/**
 * Computes deterministic backoff delay (in integer SimTimeUs) using closed-form formula
 * and an isolated seeded SFC32 stream.
 */
export function computeBackoffDelayUs(input: {
  readonly backoffStrategy: BackoffStrategy;
  readonly baseBackoffUs: number;
  readonly maxBackoffUs: number;
  readonly jitterMode: BackoffJitterMode;
  readonly attemptNumber: number;
  readonly prevDelayUs: number;
  readonly prng: Sfc32Prng;
}): number {
  const baseUs = Math.max(1, Math.trunc(input.baseBackoffUs));
  const maxUs = Math.max(baseUs, Math.trunc(input.maxBackoffUs));
  const exponent = Math.min(30, Math.max(0, input.attemptNumber - 1));
  const capUs =
    input.backoffStrategy === "FIXED" ? baseUs : Math.min(maxUs, baseUs * 2 ** exponent);

  switch (input.jitterMode) {
    case "NONE":
      return capUs;
    case "FULL":
      return Math.max(1, input.prng.nextInt(0, capUs + 1));
    case "EQUAL": {
      const half = Math.floor(capUs / 2);
      return Math.max(1, half + input.prng.nextInt(0, capUs - half + 1));
    }
    case "DECORRELATED": {
      const upper = Math.max(baseUs, Math.trunc(input.prevDelayUs) * 3);
      return Math.min(maxUs, input.prng.nextInt(baseUs, upper + 1));
    }
  }
}

/**
 * Evaluates whether a failed transport attempt should schedule a deterministic retry.
 * Explicitly enforces uncertain-write-timeout & non-idempotent write safety rules.
 */
export function evaluateRetryDecision(input: {
  readonly policy: ReturnType<typeof validateRetryPolicyConfig>;
  readonly budget: RetryBudgetTracker;
  readonly operation: "READ" | "WRITE";
  readonly hasIdempotencyKey: boolean;
  readonly isUncertainOutcomeAfterLocalWrite?: boolean | undefined;
  readonly attemptNumber: number;
  readonly failureReason: string;
  readonly logicalDeadlineUs: SimTimeUs;
  readonly nowUs: SimTimeUs;
  readonly prevDelayUs: number;
  readonly prng: Sfc32Prng;
}): RetryDecision {
  if (input.attemptNumber >= input.policy.maxAttempts) {
    return { shouldRetry: false, stopReason: "MAX_ATTEMPTS_REACHED" };
  }
  if (!input.policy.retryableReasons.has(input.failureReason)) {
    return { shouldRetry: false, stopReason: "NON_RETRYABLE_FAILURE" };
  }

  // Uncertain timeout after local write NEVER guarantees rollback; block unsafe retries unless explicitly opted in or idempotent
  const isUncertainReason =
    input.isUncertainOutcomeAfterLocalWrite === true ||
    UNCERTAIN_TIMEOUT_FAILURE_REASONS.has(input.failureReason);

  if (input.operation === "WRITE" && !input.hasIdempotencyKey) {
    if (isUncertainReason && !(input.policy.allowNonIdempotentWriteRetries && input.policy.retryOnUncertainTimeout)) {
      return {
        shouldRetry: false,
        stopReason:
          input.isUncertainOutcomeAfterLocalWrite === true
            ? "UNCERTAIN_WRITE_OUTCOME_NOT_RETRYABLE"
            : "NON_IDEMPOTENT_WRITE_RETRY_BLOCKED"
      };
    }
  }

  const backoffDelayUs = computeBackoffDelayUs({
    backoffStrategy: input.policy.backoffStrategy,
    baseBackoffUs: input.policy.baseBackoffUs,
    maxBackoffUs: input.policy.maxBackoffUs,
    jitterMode: input.policy.jitterMode,
    attemptNumber: input.attemptNumber,
    prevDelayUs: input.prevDelayUs,
    prng: input.prng
  });

  const nextAttemptAtUs = (input.nowUs + backoffDelayUs) as SimTimeUs;
  const remainingLogicalUs = input.logicalDeadlineUs - nextAttemptAtUs;
  if (remainingLogicalUs <= 0) {
    return { shouldRetry: false, stopReason: "LOGICAL_DEADLINE_EXHAUSTED" };
  }

  if (!input.budget.canRetryAndConsume(input.nowUs)) {
    return { shouldRetry: false, stopReason: "RETRY_BUDGET_EXHAUSTED" };
  }

  const desiredAttemptTimeout = input.policy.perAttemptTimeoutUs ?? remainingLogicalUs;
  return {
    shouldRetry: true,
    nextAttemptNumber: input.attemptNumber + 1,
    backoffDelayUs,
    nextAttemptAtUs,
    clampedAttemptTimeoutUs: Math.min(desiredAttemptTimeout, remainingLogicalUs)
  };
}
