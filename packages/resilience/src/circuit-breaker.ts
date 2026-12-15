import {
  MAX_VIRTUAL_TIME_US,
  ParadoxError,
  assertSafeJsonStructure,
  msToUs,
  type SimTimeUs
} from "@paradox/core";
import type { LocalClockModel } from "./clock.js";
import { RESILIENCE_LIMIT_CEILINGS } from "./resource-budgets.js";

export type CircuitBreakerState = "CLOSED" | "OPEN" | "HALF_OPEN";
export type CircuitCooldownClockMode = "CANONICAL" | "LOCAL_CLOCK";

export interface CircuitBreakerConfig {
  readonly enabled: boolean;
  readonly slidingWindowSize: number;
  readonly minimumNumberOfCalls: number;
  readonly failureRateThreshold: number;
  readonly consecutiveFailureThreshold?: number | undefined;
  readonly openDurationMs: number;
  readonly halfOpenMaxCalls: number;
  readonly halfOpenSuccessThreshold?: number | undefined;
  readonly resetOnCrash?: boolean | undefined;
  readonly cooldownClockMode?: CircuitCooldownClockMode | undefined;
  readonly countRateLimitAsFailure?: boolean | undefined;
}

export interface CircuitTransitionEvent {
  readonly from: CircuitBreakerState;
  readonly to: CircuitBreakerState;
  readonly newGeneration: number;
  readonly openUntilClockUs?: number | undefined;
  readonly nextCooldownCanonicalUs?: SimTimeUs | undefined;
}

export type CircuitPermitResult =
  | {
      readonly allowed: true;
      readonly state: "CLOSED" | "HALF_OPEN";
      readonly probeGeneration: number;
      readonly isProbe: boolean;
      readonly transitioned?: CircuitTransitionEvent | undefined;
    }
  | {
      readonly allowed: false;
      readonly state: "OPEN" | "HALF_OPEN";
      readonly failureReason: "CIRCUIT_OPEN_REJECTED" | "CIRCUIT_HALF_OPEN_FULL";
      readonly currentGeneration: number;
      readonly retryAfterUs: number;
    };

export interface CircuitOutcomeResult {
  readonly accepted: boolean;
  readonly staleIgnored: boolean;
  readonly staleReason?: "OBSOLETE_BREAKER_GENERATION" | undefined;
  readonly permitGeneration: number;
  readonly currentGeneration: number;
  readonly currentState: CircuitBreakerState;
  readonly transitioned?: CircuitTransitionEvent | undefined;
}

export interface CircuitBreakerSnapshot {
  readonly config: {
    readonly enabled: boolean;
    readonly slidingWindowSize: number;
    readonly minimumNumberOfCalls: number;
    readonly failureRateThreshold: number;
    readonly consecutiveFailureThreshold: number | null;
    readonly openDurationMs: number;
    readonly halfOpenMaxCalls: number;
    readonly halfOpenSuccessThreshold: number;
    readonly resetOnCrash: boolean;
    readonly cooldownClockMode: CircuitCooldownClockMode;
    readonly countRateLimitAsFailure: boolean;
  };
  readonly state: CircuitBreakerState;
  readonly generation: number;
  readonly openUntilClockUs: number;
  readonly ringBuffer: readonly (0 | 1)[];
  readonly ringCursor: number;
  readonly ringCount: number;
  readonly ringFailureCount: number;
  readonly consecutiveFailures: number;
  readonly halfOpenInFlight: number;
  readonly halfOpenCompleted: number;
  readonly halfOpenSuccesses: number;
  readonly rejectionsCount: number;
  readonly staleOutcomesIgnored: number;
}

export interface ValidatedCircuitBreakerConfig {
  readonly enabled: boolean;
  readonly slidingWindowSize: number;
  readonly minimumNumberOfCalls: number;
  readonly failureRateThreshold: number;
  readonly consecutiveFailureThreshold: number | null;
  readonly openDurationMs: number;
  readonly halfOpenMaxCalls: number;
  readonly halfOpenSuccessThreshold: number;
  readonly resetOnCrash: boolean;
  readonly cooldownClockMode: CircuitCooldownClockMode;
  readonly countRateLimitAsFailure: boolean;
}

function validateCircuitBreakerConfig(cfg: CircuitBreakerConfig): ValidatedCircuitBreakerConfig {
  if (
    !Number.isInteger(cfg.slidingWindowSize) ||
    cfg.slidingWindowSize < 1 ||
    cfg.slidingWindowSize > RESILIENCE_LIMIT_CEILINGS.maxBreakerWindowSize
  ) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `CircuitBreaker slidingWindowSize must be an integer in [1, ${String(RESILIENCE_LIMIT_CEILINGS.maxBreakerWindowSize)}]`
    );
  }
  if (!Number.isInteger(cfg.minimumNumberOfCalls) || cfg.minimumNumberOfCalls < 1) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "CircuitBreaker minimumNumberOfCalls must be >= 1");
  }
  if (
    typeof cfg.failureRateThreshold !== "number" ||
    !Number.isFinite(cfg.failureRateThreshold) ||
    cfg.failureRateThreshold <= 0 ||
    cfg.failureRateThreshold > 1
  ) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "CircuitBreaker failureRateThreshold must be in (0, 1]");
  }
  if (!Number.isFinite(cfg.openDurationMs) || cfg.openDurationMs <= 0) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "CircuitBreaker openDurationMs must be > 0");
  }
  if (
    !Number.isInteger(cfg.halfOpenMaxCalls) ||
    cfg.halfOpenMaxCalls < 1 ||
    cfg.halfOpenMaxCalls > RESILIENCE_LIMIT_CEILINGS.maxHalfOpenCalls
  ) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `CircuitBreaker halfOpenMaxCalls must be an integer in [1, ${String(RESILIENCE_LIMIT_CEILINGS.maxHalfOpenCalls)}]`
    );
  }
  const halfOpenSuccessThreshold = cfg.halfOpenSuccessThreshold ?? cfg.halfOpenMaxCalls;
  if (
    !Number.isInteger(halfOpenSuccessThreshold) ||
    halfOpenSuccessThreshold < 1 ||
    halfOpenSuccessThreshold > cfg.halfOpenMaxCalls
  ) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      "CircuitBreaker halfOpenSuccessThreshold must be in [1, halfOpenMaxCalls]"
    );
  }
  const consecutiveFailureThreshold = cfg.consecutiveFailureThreshold ?? null;
  if (
    consecutiveFailureThreshold !== null &&
    (!Number.isInteger(consecutiveFailureThreshold) || consecutiveFailureThreshold < 1)
  ) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "CircuitBreaker consecutiveFailureThreshold must be >= 1");
  }
  return {
    enabled: cfg.enabled,
    slidingWindowSize: cfg.slidingWindowSize,
    minimumNumberOfCalls: Math.min(cfg.minimumNumberOfCalls, cfg.slidingWindowSize),
    failureRateThreshold: cfg.failureRateThreshold,
    consecutiveFailureThreshold,
    openDurationMs: cfg.openDurationMs,
    halfOpenMaxCalls: cfg.halfOpenMaxCalls,
    halfOpenSuccessThreshold,
    resetOnCrash: cfg.resetOnCrash ?? true,
    cooldownClockMode: cfg.cooldownClockMode ?? "CANONICAL",
    countRateLimitAsFailure: cfg.countRateLimitAsFailure ?? false
  };
}

/**
 * Deterministic generation-aware Circuit Breaker implementing CLOSED, OPEN, and HALF_OPEN state transitions.
 * Every state transition increments generation so late responses from prior breaker states never corrupt new cycles.
 */
export class CircuitBreaker {
  private config: ValidatedCircuitBreakerConfig;
  private state: CircuitBreakerState = "CLOSED";
  private generation = 1;
  private openUntilClockUs = 0;
  private ringBuffer: (0 | 1)[] = [];
  private ringCursor = 0;
  private ringCount = 0;
  private ringFailureCount = 0;
  private consecutiveFailures = 0;
  private halfOpenInFlight = 0;
  private halfOpenCompleted = 0;
  private halfOpenSuccesses = 0;
  private rejectionsCount = 0;
  private staleOutcomesIgnored = 0;

  public constructor(config: CircuitBreakerConfig) {
    this.config = validateCircuitBreakerConfig(config);
  }

  private clockNowUs(canonicalNowUs: SimTimeUs, localClock?: LocalClockModel): number {
    return this.config.cooldownClockMode === "LOCAL_CLOCK" && localClock
      ? localClock.nowUs(canonicalNowUs)
      : canonicalNowUs;
  }

  private resolveCooldownCanonicalUs(
    targetClockUs: number,
    canonicalNowUs: SimTimeUs,
    localClock?: LocalClockModel
  ): SimTimeUs {
    if (this.config.cooldownClockMode === "LOCAL_CLOCK" && localClock) {
      return localClock.canonicalTimeForLocalDeadline(targetClockUs, canonicalNowUs).canonicalUs;
    }
    return Math.min(MAX_VIRTUAL_TIME_US, Math.max(canonicalNowUs, targetClockUs)) as SimTimeUs;
  }

  private resetClosedWindow(): void {
    this.ringBuffer = [];
    this.ringCursor = 0;
    this.ringCount = 0;
    this.ringFailureCount = 0;
    this.consecutiveFailures = 0;
  }

  private enterOpen(canonicalNowUs: SimTimeUs, localClock?: LocalClockModel): CircuitTransitionEvent {
    const from = this.state;
    const nowClockUs = this.clockNowUs(canonicalNowUs, localClock);
    const openDurationUs = msToUs(this.config.openDurationMs);
    this.openUntilClockUs = nowClockUs + openDurationUs;
    this.state = "OPEN";
    this.generation += 1;
    this.resetClosedWindow();
    this.halfOpenInFlight = 0;
    this.halfOpenCompleted = 0;
    this.halfOpenSuccesses = 0;
    return {
      from,
      to: "OPEN",
      newGeneration: this.generation,
      openUntilClockUs: this.openUntilClockUs,
      nextCooldownCanonicalUs: this.resolveCooldownCanonicalUs(
        this.openUntilClockUs,
        canonicalNowUs,
        localClock
      )
    };
  }

  private enterHalfOpen(): CircuitTransitionEvent {
    const from = this.state;
    this.state = "HALF_OPEN";
    this.generation += 1;
    this.halfOpenInFlight = 0;
    this.halfOpenCompleted = 0;
    this.halfOpenSuccesses = 0;
    return {
      from,
      to: "HALF_OPEN",
      newGeneration: this.generation
    };
  }

  private enterClosed(): CircuitTransitionEvent {
    const from = this.state;
    this.state = "CLOSED";
    this.generation += 1;
    this.openUntilClockUs = 0;
    this.resetClosedWindow();
    this.halfOpenInFlight = 0;
    this.halfOpenCompleted = 0;
    this.halfOpenSuccesses = 0;
    return {
      from,
      to: "CLOSED",
      newGeneration: this.generation
    };
  }

  public getState(): CircuitBreakerState {
    return this.state;
  }

  public getGeneration(): number {
    return this.generation;
  }

  public getConfig(): Readonly<ValidatedCircuitBreakerConfig> {
    return { ...this.config };
  }

  public getFailureRate(): number {
    return this.ringCount === 0 ? 0 : this.ringFailureCount / this.ringCount;
  }

  public getRejectionsCount(): number {
    return this.rejectionsCount;
  }

  public getStaleOutcomesIgnored(): number {
    return this.staleOutcomesIgnored;
  }

  /**
   * Advances OPEN -> HALF_OPEN if the cooldown timer fires or clock has passed openUntilClockUs.
   */
  public tryAdvanceCooldown(
    canonicalNowUs: SimTimeUs,
    expectedGeneration?: number,
    localClock?: LocalClockModel
  ): CircuitTransitionEvent | null {
    if (!this.config.enabled || this.state !== "OPEN") {
      return null;
    }
    if (expectedGeneration !== undefined && expectedGeneration !== this.generation) {
      return null;
    }
    const nowClock = this.clockNowUs(canonicalNowUs, localClock);
    if (nowClock < this.openUntilClockUs) {
      return null;
    }
    return this.enterHalfOpen();
  }

  /**
   * Recomputes OPEN cooldown wakeup when node local clock changes under LOCAL_CLOCK mode.
   */
  public recomputeCooldownWakeup(
    canonicalNowUs: SimTimeUs,
    localClock: LocalClockModel
  ): { readonly canonicalFireUs: SimTimeUs; readonly expiredImmediately: boolean } | null {
    if (this.state !== "OPEN" || this.config.cooldownClockMode !== "LOCAL_CLOCK") {
      return null;
    }
    const resolved = localClock.canonicalTimeForLocalDeadline(this.openUntilClockUs, canonicalNowUs);
    return {
      canonicalFireUs: resolved.canonicalUs,
      expiredImmediately: resolved.expiredImmediately
    };
  }

  /**
   * Evaluates whether a downstream call may dispatch right now and tags it with probeGeneration.
   */
  public evaluateDispatch(
    canonicalNowUs: SimTimeUs,
    localClock?: LocalClockModel
  ): CircuitPermitResult {
    if (!this.config.enabled) {
      return {
        allowed: true,
        state: "CLOSED",
        probeGeneration: this.generation,
        isProbe: false
      };
    }

    let transitioned: CircuitTransitionEvent | undefined;
    if (this.state === "OPEN") {
      const adv = this.tryAdvanceCooldown(canonicalNowUs, this.generation, localClock);
      if (adv) {
        transitioned = adv;
      } else {
        const nowClock = this.clockNowUs(canonicalNowUs, localClock);
        this.rejectionsCount += 1;
        return {
          allowed: false,
          state: "OPEN",
          failureReason: "CIRCUIT_OPEN_REJECTED",
          currentGeneration: this.generation,
          retryAfterUs: Math.max(1, this.openUntilClockUs - nowClock)
        };
      }
    }

    if (this.state === "HALF_OPEN") {
      if (this.halfOpenInFlight + this.halfOpenCompleted >= this.config.halfOpenMaxCalls) {
        this.rejectionsCount += 1;
        return {
          allowed: false,
          state: "HALF_OPEN",
          failureReason: "CIRCUIT_HALF_OPEN_FULL",
          currentGeneration: this.generation,
          retryAfterUs: 0
        };
      }
      this.halfOpenInFlight += 1;
      return {
        allowed: true,
        state: "HALF_OPEN",
        probeGeneration: this.generation,
        isProbe: true,
        ...(transitioned !== undefined ? { transitioned } : {})
      };
    }

    return {
      allowed: true,
      state: "CLOSED",
      probeGeneration: this.generation,
      isProbe: false,
      ...(transitioned !== undefined ? { transitioned } : {})
    };
  }

  /**
   * Records completion/failure for an earlier permit. Outcomes carrying an obsolete generation
   * are ignored without corrupting the active breaker state or recovery probes.
   */
  public recordOutcome(input: {
    readonly ok: boolean;
    readonly probeGeneration: number;
    readonly canonicalNowUs: SimTimeUs;
    readonly localClock?: LocalClockModel | undefined;
    readonly failureReason?: string | undefined;
  }): CircuitOutcomeResult {
    if (!this.config.enabled) {
      return {
        accepted: true,
        staleIgnored: false,
        permitGeneration: input.probeGeneration,
        currentGeneration: this.generation,
        currentState: this.state
      };
    }

    if (input.probeGeneration !== this.generation) {
      this.staleOutcomesIgnored += 1;
      return {
        accepted: false,
        staleIgnored: true,
        staleReason: "OBSOLETE_BREAKER_GENERATION",
        permitGeneration: input.probeGeneration,
        currentGeneration: this.generation,
        currentState: this.state
      };
    }

    const isIgnoredRateLimit =
      !input.ok && input.failureReason === "RATE_LIMITED_429" && !this.config.countRateLimitAsFailure;
    const effectiveFailure = !input.ok && !isIgnoredRateLimit;

    if (this.state === "HALF_OPEN") {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      if (isIgnoredRateLimit) {
        return {
          accepted: true,
          staleIgnored: false,
          permitGeneration: input.probeGeneration,
          currentGeneration: this.generation,
          currentState: this.state
        };
      }
      this.halfOpenCompleted += 1;
      if (effectiveFailure) {
        const trans = this.enterOpen(input.canonicalNowUs, input.localClock);
        return {
          accepted: true,
          staleIgnored: false,
          permitGeneration: input.probeGeneration,
          currentGeneration: this.generation,
          currentState: this.state,
          transitioned: trans
        };
      }
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.config.halfOpenSuccessThreshold) {
        const trans = this.enterClosed();
        return {
          accepted: true,
          staleIgnored: false,
          permitGeneration: input.probeGeneration,
          currentGeneration: this.generation,
          currentState: this.state,
          transitioned: trans
        };
      }
      return {
        accepted: true,
        staleIgnored: false,
        permitGeneration: input.probeGeneration,
        currentGeneration: this.generation,
        currentState: this.state
      };
    }

    if (this.state === "CLOSED") {
      if (isIgnoredRateLimit) {
        return {
          accepted: true,
          staleIgnored: false,
          permitGeneration: input.probeGeneration,
          currentGeneration: this.generation,
          currentState: this.state
        };
      }
      const val: 0 | 1 = effectiveFailure ? 1 : 0;
      if (this.ringCount < this.config.slidingWindowSize) {
        this.ringBuffer.push(val);
        this.ringCount += 1;
        this.ringFailureCount += val;
      } else {
        const prev = this.ringBuffer[this.ringCursor] ?? 0;
        this.ringBuffer[this.ringCursor] = val;
        this.ringFailureCount = this.ringFailureCount - prev + val;
        this.ringCursor = (this.ringCursor + 1) % this.config.slidingWindowSize;
      }

      this.consecutiveFailures = val === 1 ? this.consecutiveFailures + 1 : 0;

      const rateTriggered =
        this.ringCount >= this.config.minimumNumberOfCalls &&
        this.ringFailureCount / this.ringCount >= this.config.failureRateThreshold;
      const consecutiveTriggered =
        this.config.consecutiveFailureThreshold !== null &&
        this.consecutiveFailures >= this.config.consecutiveFailureThreshold;

      if (rateTriggered || consecutiveTriggered) {
        const trans = this.enterOpen(input.canonicalNowUs, input.localClock);
        return {
          accepted: true,
          staleIgnored: false,
          permitGeneration: input.probeGeneration,
          currentGeneration: this.generation,
          currentState: this.state,
          transitioned: trans
        };
      }
    }

    return {
      accepted: true,
      staleIgnored: false,
      permitGeneration: input.probeGeneration,
      currentGeneration: this.generation,
      currentState: this.state
    };
  }

  public forceReset(): CircuitTransitionEvent | null {
    if (this.state === "CLOSED" && this.ringCount === 0) {
      this.generation += 1;
      return null;
    }
    return this.enterClosed();
  }

  public onNodeCrashRecover(): CircuitTransitionEvent | null {
    if (!this.config.resetOnCrash) return null;
    return this.enterClosed();
  }

  public updateConfig(nextConfig: CircuitBreakerConfig, forceReset?: boolean): CircuitTransitionEvent | null {
    const validated = validateCircuitBreakerConfig(nextConfig);
    this.config = validated;
    if (!validated.enabled || forceReset) {
      return this.enterClosed();
    }
    if (this.ringCount > validated.slidingWindowSize) {
      this.resetClosedWindow();
    }
    return null;
  }

  public snapshot(): CircuitBreakerSnapshot {
    return {
      config: { ...this.config },
      state: this.state,
      generation: this.generation,
      openUntilClockUs: this.openUntilClockUs,
      ringBuffer: [...this.ringBuffer],
      ringCursor: this.ringCursor,
      ringCount: this.ringCount,
      ringFailureCount: this.ringFailureCount,
      consecutiveFailures: this.consecutiveFailures,
      halfOpenInFlight: this.halfOpenInFlight,
      halfOpenCompleted: this.halfOpenCompleted,
      halfOpenSuccesses: this.halfOpenSuccesses,
      rejectionsCount: this.rejectionsCount,
      staleOutcomesIgnored: this.staleOutcomesIgnored
    };
  }

  public restore(raw: unknown): void {
    assertSafeJsonStructure(raw);
    const snap = raw as Partial<CircuitBreakerSnapshot>;
    if (
      !snap.config ||
      (snap.state !== "CLOSED" && snap.state !== "OPEN" && snap.state !== "HALF_OPEN") ||
      typeof snap.generation !== "number" ||
      typeof snap.openUntilClockUs !== "number" ||
      !Array.isArray(snap.ringBuffer) ||
      typeof snap.ringCursor !== "number" ||
      typeof snap.ringCount !== "number" ||
      typeof snap.ringFailureCount !== "number" ||
      typeof snap.consecutiveFailures !== "number" ||
      typeof snap.halfOpenInFlight !== "number" ||
      typeof snap.halfOpenCompleted !== "number" ||
      typeof snap.halfOpenSuccesses !== "number" ||
      typeof snap.rejectionsCount !== "number" ||
      typeof snap.staleOutcomesIgnored !== "number"
    ) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted CircuitBreakerSnapshot");
    }
    const validated = validateCircuitBreakerConfig({
      ...snap.config,
      consecutiveFailureThreshold: snap.config.consecutiveFailureThreshold ?? undefined
    });
    this.config = validated;
    this.state = snap.state;
    this.generation = snap.generation;
    this.openUntilClockUs = snap.openUntilClockUs;
    this.ringBuffer = snap.ringBuffer.map((v) => (v === 1 ? 1 : 0));
    this.ringCursor = snap.ringCursor;
    this.ringCount = snap.ringCount;
    this.ringFailureCount = snap.ringFailureCount;
    this.consecutiveFailures = snap.consecutiveFailures;
    this.halfOpenInFlight = snap.halfOpenInFlight;
    this.halfOpenCompleted = snap.halfOpenCompleted;
    this.halfOpenSuccesses = snap.halfOpenSuccesses;
    this.rejectionsCount = snap.rejectionsCount;
    this.staleOutcomesIgnored = snap.staleOutcomesIgnored;
  }
}
