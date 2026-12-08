import {
  RESILIENCE_LIMIT_CEILINGS,
  type CircuitBreakerConfig,
  type CircuitCooldownClockMode,
  type IdempotencyCacheConfig,
  type IdempotencyDurability,
  type IdempotencyInFlightPolicy,
  type RateLimitExceededPolicy,
  type RetryPolicyConfig,
  type TokenBucketConfig
} from "@paradox/resilience";
import {
  createDefaultCircuitBreaker,
  createDefaultIdempotencyCache,
  createDefaultRetryPolicy,
  createDefaultTokenBucket,
  parseFiniteNumber,
  parseIntClamped
} from "./resilience-defaults.js";

interface RetryPolicyEditorProps {
  readonly idPrefix: string;
  readonly legend: string;
  readonly value: RetryPolicyConfig | undefined;
  readonly allowDisable?: boolean;
  readonly attachIdempotencyKey?: boolean | undefined;
  readonly onChangeAttachIdempotencyKey?: ((enabled: boolean) => void) | undefined;
  readonly disabled: boolean;
  readonly onChange: (next: RetryPolicyConfig | undefined) => void;
}

export function RetryPolicyEditor({
  idPrefix,
  legend,
  value,
  allowDisable = true,
  attachIdempotencyKey,
  onChangeAttachIdempotencyKey,
  disabled,
  onChange
}: RetryPolicyEditorProps) {
  const effective = value ?? createDefaultRetryPolicy();
  const budget = effective.retryBudget ?? {
    enabled: false,
    windowMs: 1000,
    maxRetryRatio: 0.2,
    minRetriesInWindow: 1
  };

  return (
    <fieldset className="fieldset-panel">
      <legend className="form-label">{legend}</legend>
      {allowDisable && (
        <label className="checkbox-row mb-6">
          <input
            id={`${idPrefix}-retry-enabled`}
            type="checkbox"
            disabled={disabled}
            checked={value !== undefined}
            onChange={(e) => {
              onChange(e.target.checked ? createDefaultRetryPolicy() : undefined);
            }}
          />
          Enable retry policy
        </label>
      )}

      {onChangeAttachIdempotencyKey && (
        <label className="checkbox-row mb-6">
          <input
            id={`${idPrefix}-attach-idem-key`}
            type="checkbox"
            disabled={disabled}
            checked={attachIdempotencyKey ?? false}
            onChange={(e) => {
              onChangeAttachIdempotencyKey(e.target.checked);
            }}
          />
          Attach logical idempotency key on writes
        </label>
      )}

      {(value !== undefined || !allowDisable) && (
        <>
          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor={`${idPrefix}-retry-attempts`} className="form-label">
                Max Attempts
              </label>
              <input
                id={`${idPrefix}-retry-attempts`}
                type="number"
                min={1}
                max={RESILIENCE_LIMIT_CEILINGS.maxRetryAttempts}
                className="input-field mono"
                disabled={disabled}
                value={effective.maxAttempts}
                onChange={(e) => {
                  const maxAttempts = parseIntClamped(
                    e.target.value,
                    effective.maxAttempts,
                    1,
                    RESILIENCE_LIMIT_CEILINGS.maxRetryAttempts
                  );
                  onChange({ ...effective, maxAttempts });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-retry-timeout`} className="form-label">
                Per-Attempt Timeout (ms)
              </label>
              <input
                id={`${idPrefix}-retry-timeout`}
                type="number"
                min={1}
                className="input-field mono"
                disabled={disabled}
                value={effective.perAttemptTimeoutMs ?? ""}
                onChange={(e) => {
                  const trimmed = e.target.value.trim();
                  const { perAttemptTimeoutMs: _omit, ...rest } = effective;
                  if (!trimmed) {
                    onChange(rest);
                    return;
                  }
                  const ms = parseFiniteNumber(trimmed, effective.perAttemptTimeoutMs ?? 250, 1);
                  onChange({ ...rest, perAttemptTimeoutMs: ms });
                }}
              />
            </div>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor={`${idPrefix}-retry-backoff`} className="form-label">
                Backoff Strategy
              </label>
              <select
                id={`${idPrefix}-retry-backoff`}
                className="select-field mono"
                disabled={disabled}
                value={effective.backoffStrategy}
                onChange={(e) => {
                  onChange({ ...effective, backoffStrategy: e.target.value as "FIXED" | "EXPONENTIAL" });
                }}
              >
                <option value="EXPONENTIAL">EXPONENTIAL</option>
                <option value="FIXED">FIXED</option>
              </select>
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-retry-jitter`} className="form-label">
                Jitter Mode
              </label>
              <select
                id={`${idPrefix}-retry-jitter`}
                className="select-field mono"
                disabled={disabled}
                value={effective.jitterMode}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    jitterMode: e.target.value as "NONE" | "FULL" | "EQUAL" | "DECORRELATED"
                  });
                }}
              >
                <option value="NONE">NONE</option>
                <option value="FULL">FULL</option>
                <option value="EQUAL">EQUAL</option>
                <option value="DECORRELATED">DECORRELATED</option>
              </select>
            </div>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor={`${idPrefix}-retry-base-ms`} className="form-label">
                Base Backoff (ms)
              </label>
              <input
                id={`${idPrefix}-retry-base-ms`}
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={effective.baseBackoffMs}
                onChange={(e) => {
                  const baseBackoffMs = parseFiniteNumber(e.target.value, effective.baseBackoffMs, 0);
                  onChange({
                    ...effective,
                    baseBackoffMs,
                    maxBackoffMs: Math.max(effective.maxBackoffMs, baseBackoffMs)
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-retry-max-ms`} className="form-label">
                Max Backoff (ms)
              </label>
              <input
                id={`${idPrefix}-retry-max-ms`}
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={effective.maxBackoffMs}
                onChange={(e) => {
                  const maxBackoffMs = parseFiniteNumber(
                    e.target.value,
                    effective.maxBackoffMs,
                    effective.baseBackoffMs
                  );
                  onChange({ ...effective, maxBackoffMs });
                }}
              />
            </div>
          </div>

          <label className="checkbox-row mt-6">
            <input
              id={`${idPrefix}-retry-nonidem`}
              type="checkbox"
              disabled={disabled}
              checked={effective.allowNonIdempotentWriteRetries ?? false}
              onChange={(e) => {
                onChange({ ...effective, allowNonIdempotentWriteRetries: e.target.checked });
              }}
            />
            Allow non-idempotent write retries (unsafe duplicate risk)
          </label>

          <label className="checkbox-row">
            <input
              id={`${idPrefix}-retry-uncertain`}
              type="checkbox"
              disabled={disabled}
              checked={effective.retryOnUncertainTimeout ?? false}
              onChange={(e) => {
                onChange({ ...effective, retryOnUncertainTimeout: e.target.checked });
              }}
            />
            Retry on uncertain write timeout
          </label>

          <label className="checkbox-row">
            <input
              id={`${idPrefix}-budget-enabled`}
              type="checkbox"
              disabled={disabled}
              checked={budget.enabled}
              onChange={(e) => {
                onChange({
                  ...effective,
                  retryBudget: { ...budget, enabled: e.target.checked }
                });
              }}
            />
            Enforce sliding retry budget
          </label>

          {budget.enabled && (
            <div className="form-row-2col">
              <div className="form-row">
                <label htmlFor={`${idPrefix}-budget-window`} className="form-label">
                  Budget Window (ms)
                </label>
                <input
                  id={`${idPrefix}-budget-window`}
                  type="number"
                  min={1}
                  max={RESILIENCE_LIMIT_CEILINGS.maxRetryBudgetWindowMs}
                  className="input-field mono"
                  disabled={disabled}
                  value={budget.windowMs}
                  onChange={(e) => {
                    onChange({
                      ...effective,
                      retryBudget: {
                        ...budget,
                        windowMs: parseFiniteNumber(
                          e.target.value,
                          budget.windowMs,
                          1,
                          RESILIENCE_LIMIT_CEILINGS.maxRetryBudgetWindowMs
                        )
                      }
                    });
                  }}
                />
              </div>

              <div className="form-row">
                <label htmlFor={`${idPrefix}-budget-ratio`} className="form-label">
                  Max Retry Ratio
                </label>
                <input
                  id={`${idPrefix}-budget-ratio`}
                  type="number"
                  min={0}
                  step={0.05}
                  className="input-field mono"
                  disabled={disabled}
                  value={budget.maxRetryRatio}
                  onChange={(e) => {
                    onChange({
                      ...effective,
                      retryBudget: {
                        ...budget,
                        maxRetryRatio: parseFiniteNumber(e.target.value, budget.maxRetryRatio, 0, 10)
                      }
                    });
                  }}
                />
              </div>

              <div className="form-row">
                <label htmlFor={`${idPrefix}-budget-min`} className="form-label">
                  Min Retries Floor
                </label>
                <input
                  id={`${idPrefix}-budget-min`}
                  type="number"
                  min={0}
                  className="input-field mono"
                  disabled={disabled}
                  value={budget.minRetriesInWindow}
                  onChange={(e) => {
                    onChange({
                      ...effective,
                      retryBudget: {
                        ...budget,
                        minRetriesInWindow: parseIntClamped(e.target.value, budget.minRetriesInWindow, 0)
                      }
                    });
                  }}
                />
              </div>
            </div>
          )}
        </>
      )}
    </fieldset>
  );
}

interface CircuitBreakerEditorProps {
  readonly idPrefix: string;
  readonly legend: string;
  readonly value: CircuitBreakerConfig | undefined;
  readonly allowDisable?: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: CircuitBreakerConfig | undefined) => void;
}

export function CircuitBreakerEditor({
  idPrefix,
  legend,
  value,
  allowDisable = true,
  disabled,
  onChange
}: CircuitBreakerEditorProps) {
  const effective = value ?? createDefaultCircuitBreaker();
  const isEnabled = value?.enabled ?? false;

  return (
    <fieldset className="fieldset-panel">
      <legend className="form-label">{legend}</legend>
      {allowDisable && (
        <label className="checkbox-row mb-6">
          <input
            id={`${idPrefix}-cb-enabled`}
            type="checkbox"
            disabled={disabled}
            checked={value !== undefined && isEnabled}
            onChange={(e) => {
              onChange(e.target.checked ? { ...effective, enabled: true } : undefined);
            }}
          />
          Enable circuit breaker
        </label>
      )}

      {((allowDisable && value !== undefined && isEnabled) || !allowDisable) && (
        <>
          {!allowDisable && (
            <label className="checkbox-row mb-6">
              <input
                id={`${idPrefix}-cb-active`}
                type="checkbox"
                disabled={disabled}
                checked={effective.enabled}
                onChange={(e) => {
                  onChange({ ...effective, enabled: e.target.checked });
                }}
              />
              Circuit breaker enabled
            </label>
          )}
          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor={`${idPrefix}-cb-win`} className="form-label">
                Window Size
              </label>
              <input
                id={`${idPrefix}-cb-win`}
                type="number"
                min={1}
                max={RESILIENCE_LIMIT_CEILINGS.maxBreakerWindowSize}
                className="input-field mono"
                disabled={disabled}
                value={effective.slidingWindowSize}
                onChange={(e) => {
                  const slidingWindowSize = parseIntClamped(
                    e.target.value,
                    effective.slidingWindowSize,
                    1,
                    RESILIENCE_LIMIT_CEILINGS.maxBreakerWindowSize
                  );
                  onChange({
                    ...effective,
                    slidingWindowSize,
                    minimumNumberOfCalls: Math.min(effective.minimumNumberOfCalls, slidingWindowSize)
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-cb-min-calls`} className="form-label">
                Min Calls in Window
              </label>
              <input
                id={`${idPrefix}-cb-min-calls`}
                type="number"
                min={1}
                max={effective.slidingWindowSize}
                className="input-field mono"
                disabled={disabled}
                value={effective.minimumNumberOfCalls}
                onChange={(e) => {
                  const minimumNumberOfCalls = parseIntClamped(
                    e.target.value,
                    effective.minimumNumberOfCalls,
                    1,
                    effective.slidingWindowSize
                  );
                  onChange({ ...effective, minimumNumberOfCalls });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-cb-fail-rate`} className="form-label">
                Failure Rate (0..1]
              </label>
              <input
                id={`${idPrefix}-cb-fail-rate`}
                type="number"
                min={0.01}
                max={1}
                step={0.05}
                className="input-field mono"
                disabled={disabled}
                value={effective.failureRateThreshold}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    failureRateThreshold: parseFiniteNumber(e.target.value, effective.failureRateThreshold, 0.01, 1)
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-cb-consec`} className="form-label">
                Consecutive Fails
              </label>
              <input
                id={`${idPrefix}-cb-consec`}
                type="number"
                min={1}
                className="input-field mono"
                disabled={disabled}
                value={effective.consecutiveFailureThreshold ?? ""}
                onChange={(e) => {
                  const trimmed = e.target.value.trim();
                  const { consecutiveFailureThreshold: _omit, ...rest } = effective;
                  if (!trimmed) {
                    onChange(rest);
                    return;
                  }
                  onChange({
                    ...rest,
                    consecutiveFailureThreshold: parseIntClamped(trimmed, 3, 1)
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-cb-open-ms`} className="form-label">
                Open Duration (ms)
              </label>
              <input
                id={`${idPrefix}-cb-open-ms`}
                type="number"
                min={1}
                className="input-field mono"
                disabled={disabled}
                value={effective.openDurationMs}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    openDurationMs: parseFiniteNumber(e.target.value, effective.openDurationMs, 1)
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-cb-half-calls`} className="form-label">
                Half-Open Max Probes
              </label>
              <input
                id={`${idPrefix}-cb-half-calls`}
                type="number"
                min={1}
                max={RESILIENCE_LIMIT_CEILINGS.maxHalfOpenCalls}
                className="input-field mono"
                disabled={disabled}
                value={effective.halfOpenMaxCalls}
                onChange={(e) => {
                  const halfOpenMaxCalls = parseIntClamped(
                    e.target.value,
                    effective.halfOpenMaxCalls,
                    1,
                    RESILIENCE_LIMIT_CEILINGS.maxHalfOpenCalls
                  );
                  onChange({
                    ...effective,
                    halfOpenMaxCalls,
                    halfOpenSuccessThreshold: Math.min(effective.halfOpenSuccessThreshold ?? halfOpenMaxCalls, halfOpenMaxCalls)
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-cb-half-succ`} className="form-label">
                Half-Open Successes
              </label>
              <input
                id={`${idPrefix}-cb-half-succ`}
                type="number"
                min={1}
                max={effective.halfOpenMaxCalls}
                className="input-field mono"
                disabled={disabled}
                value={effective.halfOpenSuccessThreshold ?? effective.halfOpenMaxCalls}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    halfOpenSuccessThreshold: parseIntClamped(
                      e.target.value,
                      effective.halfOpenMaxCalls,
                      1,
                      effective.halfOpenMaxCalls
                    )
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-cb-clock`} className="form-label">
                Cooldown Clock
              </label>
              <select
                id={`${idPrefix}-cb-clock`}
                className="select-field mono"
                disabled={disabled}
                value={effective.cooldownClockMode ?? "CANONICAL"}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    cooldownClockMode: e.target.value as CircuitCooldownClockMode
                  });
                }}
              >
                <option value="CANONICAL">CANONICAL</option>
                <option value="LOCAL_CLOCK">LOCAL_CLOCK</option>
              </select>
            </div>
          </div>

          <label className="checkbox-row mt-6">
            <input
              id={`${idPrefix}-cb-count-429`}
              type="checkbox"
              disabled={disabled}
              checked={effective.countRateLimitAsFailure ?? false}
              onChange={(e) => {
                onChange({ ...effective, countRateLimitAsFailure: e.target.checked });
              }}
            />
            Count HTTP 429 rate-limit rejections as breaker failures
          </label>
        </>
      )}
    </fieldset>
  );
}

interface TokenBucketEditorProps {
  readonly idPrefix: string;
  readonly legend: string;
  readonly value: TokenBucketConfig | undefined;
  readonly allowDisable?: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: TokenBucketConfig | undefined) => void;
}

export function TokenBucketEditor({
  idPrefix,
  legend,
  value,
  allowDisable = true,
  disabled,
  onChange
}: TokenBucketEditorProps) {
  const effective = value ?? createDefaultTokenBucket();

  return (
    <fieldset className="fieldset-panel">
      <legend className="form-label">{legend}</legend>
      {allowDisable && (
        <label className="checkbox-row mb-6">
          <input
            id={`${idPrefix}-rl-enabled`}
            type="checkbox"
            disabled={disabled}
            checked={value !== undefined && value.enabled}
            onChange={(e) => {
              onChange(e.target.checked ? { ...effective, enabled: true } : undefined);
            }}
          />
          Enable token-bucket rate limiter
        </label>
      )}

      {((allowDisable && value !== undefined && value.enabled) || !allowDisable) && (
        <>
          {!allowDisable && (
            <label className="checkbox-row mb-6">
              <input
                id={`${idPrefix}-rl-active`}
                type="checkbox"
                disabled={disabled}
                checked={effective.enabled}
                onChange={(e) => {
                  onChange({ ...effective, enabled: e.target.checked });
                }}
              />
              Rate limiter enabled
            </label>
          )}
          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor={`${idPrefix}-rl-cap`} className="form-label">
                Bucket Capacity
              </label>
              <input
                id={`${idPrefix}-rl-cap`}
                type="number"
                min={1}
                max={RESILIENCE_LIMIT_CEILINGS.maxTokenBucketCapacity}
                className="input-field mono"
                disabled={disabled}
                value={effective.bucketCapacity}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    bucketCapacity: parseFiniteNumber(
                      e.target.value,
                      effective.bucketCapacity,
                      1,
                      RESILIENCE_LIMIT_CEILINGS.maxTokenBucketCapacity
                    )
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-rl-rate`} className="form-label">
                Refill Rate (tok/s)
              </label>
              <input
                id={`${idPrefix}-rl-rate`}
                type="number"
                min={0.1}
                max={100_000}
                step={1}
                className="input-field mono"
                disabled={disabled}
                value={effective.refillRatePerSec}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    refillRatePerSec: parseFiniteNumber(e.target.value, effective.refillRatePerSec, 0.1, 100_000)
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-rl-policy`} className="form-label">
                Exceeded Policy
              </label>
              <select
                id={`${idPrefix}-rl-policy`}
                className="select-field mono"
                disabled={disabled}
                value={effective.exceededPolicy ?? "REJECT_429"}
                onChange={(e) => {
                  const policy = e.target.value as RateLimitExceededPolicy;
                  onChange({
                    ...effective,
                    exceededPolicy: policy,
                    maxQueueDepth:
                      policy === "QUEUE_UP_TO_CAPACITY" ? Math.max(1, effective.maxQueueDepth ?? 16) : 0
                  });
                }}
              >
                <option value="REJECT_429">REJECT_429</option>
                <option value="QUEUE_UP_TO_CAPACITY">QUEUE_UP_TO_CAPACITY</option>
              </select>
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-rl-queue`} className="form-label">
                Wait Queue Depth
              </label>
              <input
                id={`${idPrefix}-rl-queue`}
                type="number"
                min={0}
                max={RESILIENCE_LIMIT_CEILINGS.maxRateLimiterQueueDepth}
                className="input-field mono"
                disabled={disabled || (effective.exceededPolicy ?? "REJECT_429") !== "QUEUE_UP_TO_CAPACITY"}
                value={effective.maxQueueDepth ?? 0}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    maxQueueDepth: parseIntClamped(
                      e.target.value,
                      effective.maxQueueDepth ?? 0,
                      0,
                      RESILIENCE_LIMIT_CEILINGS.maxRateLimiterQueueDepth
                    )
                  });
                }}
              />
            </div>
          </div>
        </>
      )}
    </fieldset>
  );
}

interface IdempotencyEditorProps {
  readonly idPrefix: string;
  readonly legend: string;
  readonly value: IdempotencyCacheConfig | undefined;
  readonly allowDisable?: boolean;
  readonly disabled: boolean;
  readonly onChange: (next: IdempotencyCacheConfig | undefined) => void;
}

export function IdempotencyEditor({
  idPrefix,
  legend,
  value,
  allowDisable = true,
  disabled,
  onChange
}: IdempotencyEditorProps) {
  const effective = value ?? createDefaultIdempotencyCache();

  return (
    <fieldset className="fieldset-panel">
      <legend className="form-label">{legend}</legend>
      {allowDisable && (
        <label className="checkbox-row mb-6">
          <input
            id={`${idPrefix}-idem-enabled`}
            type="checkbox"
            disabled={disabled}
            checked={value !== undefined && value.enabled}
            onChange={(e) => {
              onChange(e.target.checked ? { ...effective, enabled: true } : undefined);
            }}
          />
          Enable idempotency deduplication cache
        </label>
      )}

      {((allowDisable && value !== undefined && value.enabled) || !allowDisable) && (
        <>
          {!allowDisable && (
            <label className="checkbox-row mb-6">
              <input
                id={`${idPrefix}-idem-active`}
                type="checkbox"
                disabled={disabled}
                checked={effective.enabled}
                onChange={(e) => {
                  onChange({ ...effective, enabled: e.target.checked });
                }}
              />
              Idempotency cache enabled
            </label>
          )}
          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor={`${idPrefix}-idem-ttl`} className="form-label">
                Entry TTL (ms)
              </label>
              <input
                id={`${idPrefix}-idem-ttl`}
                type="number"
                min={1}
                className="input-field mono"
                disabled={disabled}
                value={effective.ttlMs}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    ttlMs: parseFiniteNumber(e.target.value, effective.ttlMs, 1)
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-idem-max`} className="form-label">
                Max Cache Entries
              </label>
              <input
                id={`${idPrefix}-idem-max`}
                type="number"
                min={1}
                max={RESILIENCE_LIMIT_CEILINGS.maxIdempotencyEntriesPerNode}
                className="input-field mono"
                disabled={disabled}
                value={effective.maxEntries}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    maxEntries: parseIntClamped(
                      e.target.value,
                      effective.maxEntries,
                      1,
                      RESILIENCE_LIMIT_CEILINGS.maxIdempotencyEntriesPerNode
                    )
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-idem-inflight`} className="form-label">
                In-Flight Policy
              </label>
              <select
                id={`${idPrefix}-idem-inflight`}
                className="select-field mono"
                disabled={disabled}
                value={effective.inFlightPolicy ?? "REJECT_IN_FLIGHT_409"}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    inFlightPolicy: e.target.value as IdempotencyInFlightPolicy
                  });
                }}
              >
                <option value="REJECT_IN_FLIGHT_409">REJECT_IN_FLIGHT_409</option>
                <option value="COALESCE_WAITERS">COALESCE_WAITERS</option>
              </select>
            </div>

            <div className="form-row">
              <label htmlFor={`${idPrefix}-idem-dur`} className="form-label">
                Crash Durability
              </label>
              <select
                id={`${idPrefix}-idem-dur`}
                className="select-field mono"
                disabled={disabled}
                value={effective.durability ?? "PERSISTENT"}
                onChange={(e) => {
                  onChange({
                    ...effective,
                    durability: e.target.value as IdempotencyDurability
                  });
                }}
              >
                <option value="PERSISTENT">PERSISTENT</option>
                <option value="VOLATILE">VOLATILE</option>
              </select>
            </div>
          </div>
        </>
      )}
    </fieldset>
  );
}
