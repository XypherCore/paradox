import {
  MAX_VIRTUAL_TIME_US,
  ParadoxError,
  assertSafeJsonStructure,
  type SimTimeUs
} from "@paradox/core";

export const MIN_CLOCK_OFFSET_MS = -3_600_000;
export const MAX_CLOCK_OFFSET_MS = 3_600_000;
export const MIN_CLOCK_DRIFT_PPM = -50_000;
export const MAX_CLOCK_DRIFT_PPM = 50_000;

const PPM_SCALE = 1_000_000n;

export interface ClockSkewParams {
  readonly offsetMs: number;
  readonly driftPpm?: number | undefined;
}

export interface LocalClockSnapshot {
  readonly baseCanonicalUs: number;
  readonly baseLocalUs: number;
  readonly driftRemainder: number;
  readonly offsetMs: number;
  readonly driftPpm: number;
  readonly generation: number;
  readonly skewAppliedCount: number;
  readonly rescheduledTimersCount: number;
  readonly activeAutoRestoreFaultId?: string | null | undefined;
}

export interface ClockSkewTransitionResult {
  readonly appliedGeneration: number;
  readonly previousLocalUs: number;
  readonly newLocalUs: number;
  readonly jumpUs: number;
  readonly direction: "FORWARD" | "BACKWARD" | "DRIFT_ONLY";
}

export interface ClockRestoreResult {
  readonly applied: boolean;
  readonly reason: "RESTORED" | "SUPERSEDED";
  readonly currentGeneration: number;
  readonly previousLocalUs: number;
  readonly newLocalUs: number;
}

export interface PendingLocalTimer {
  readonly timerId: string;
  readonly currentEventId: string;
  readonly targetLocalUs: number;
}

export interface RescheduledLocalTimer {
  readonly timerId: string;
  readonly previousEventId: string;
  readonly targetLocalUs: number;
  readonly nextCanonicalFireUs: SimTimeUs;
  readonly expiredImmediately: boolean;
}

/**
 * Validates signed clock offset (ms) and continuous drift (parts-per-million) parameters.
 */
export function validateClockSkewParams(params: ClockSkewParams): {
  readonly offsetUs: number;
  readonly driftPpm: number;
} {
  if (
    typeof params.offsetMs !== "number" ||
    !Number.isFinite(params.offsetMs) ||
    params.offsetMs < MIN_CLOCK_OFFSET_MS ||
    params.offsetMs > MAX_CLOCK_OFFSET_MS
  ) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `CLOCK_SKEW offsetMs (${String(params.offsetMs)}) must be within [${String(MIN_CLOCK_OFFSET_MS)}, ${String(MAX_CLOCK_OFFSET_MS)}]`
    );
  }
  const driftPpm = params.driftPpm ?? 0;
  if (
    typeof driftPpm !== "number" ||
    !Number.isFinite(driftPpm) ||
    !Number.isInteger(driftPpm) ||
    driftPpm < MIN_CLOCK_DRIFT_PPM ||
    driftPpm > MAX_CLOCK_DRIFT_PPM
  ) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `CLOCK_SKEW driftPpm (${String(driftPpm)}) must be an integer within [${String(MIN_CLOCK_DRIFT_PPM)}, ${String(MAX_CLOCK_DRIFT_PPM)}]`
    );
  }
  return {
    offsetUs: Math.round(params.offsetMs * 1000),
    driftPpm
  };
}

/**
 * Component-local piecewise-linear wall clock strictly decoupled from engine canonical SimTimeUs.
 * Uses BigInt exact scaling with fractional remainder preservation and generation-guarded resets.
 */
export class LocalClockModel {
  private baseCanonicalUs = 0;
  private baseLocalUs = 0;
  private driftRemainder = 0;
  private offsetMs = 0;
  private driftPpm = 0;
  private generation = 0;
  private skewAppliedCount = 0;
  private rescheduledTimersCount = 0;
  private activeAutoRestoreFaultId: string | null = null;

  private computeRawAt(canonicalUs: number): { readonly localUs: number; readonly rem: number } {
    const deltaCanonical = Math.max(0, Math.trunc(canonicalUs) - this.baseCanonicalUs);
    if (deltaCanonical === 0) {
      return { localUs: this.baseLocalUs, rem: this.driftRemainder };
    }
    const slopeNum = 1_000_000n + BigInt(this.driftPpm);
    const total = BigInt(this.driftRemainder) + BigInt(deltaCanonical) * slopeNum;
    const localDeltaUs = total / PPM_SCALE;
    const nextRem = Number(total % PPM_SCALE);
    const nextLocal = Math.max(0, this.baseLocalUs + Number(localDeltaUs));
    return { localUs: nextLocal, rem: nextRem };
  }

  public nowUs(canonicalUs: SimTimeUs): number {
    return this.computeRawAt(canonicalUs).localUs;
  }

  public getGeneration(): number {
    return this.generation;
  }

  public getOffsetMs(): number {
    return this.offsetMs;
  }

  public getDriftPpm(): number {
    return this.driftPpm;
  }

  public getSkewAppliedCount(): number {
    return this.skewAppliedCount;
  }

  public getRescheduledTimersCount(): number {
    return this.rescheduledTimersCount;
  }

  public isSkewed(): boolean {
    return this.baseLocalUs !== this.baseCanonicalUs || this.driftPpm !== 0 || this.offsetMs !== 0;
  }

  /**
   * Applies an offset step jump and/or frequency drift rate at canonicalUs, advancing generation.
   */
  public applySkew(
    params: ClockSkewParams,
    canonicalUs: SimTimeUs,
    timedFaultId?: string | null
  ): ClockSkewTransitionResult {
    const validated = validateClockSkewParams(params);
    const current = this.computeRawAt(canonicalUs);
    const unclamped = current.localUs + validated.offsetUs;
    const newBaseLocalUs = Math.max(0, unclamped);

    this.baseCanonicalUs = Math.trunc(canonicalUs);
    this.baseLocalUs = newBaseLocalUs;
    this.driftRemainder = unclamped <= 0 ? 0 : current.rem;
    this.offsetMs = (newBaseLocalUs - Math.trunc(canonicalUs)) / 1000;
    this.driftPpm = validated.driftPpm;
    this.generation += 1;
    this.skewAppliedCount += 1;
    this.activeAutoRestoreFaultId = timedFaultId ?? null;

    const jumpUs = newBaseLocalUs - current.localUs;
    const direction: "FORWARD" | "BACKWARD" | "DRIFT_ONLY" =
      jumpUs > 0 ? "FORWARD" : jumpUs < 0 ? "BACKWARD" : "DRIFT_ONLY";

    return {
      appliedGeneration: this.generation,
      previousLocalUs: current.localUs,
      newLocalUs: newBaseLocalUs,
      jumpUs,
      direction
    };
  }

  /**
   * Unconditionally resets the local clock back to exact canonical simulation time and increments generation,
   * superseding any previously scheduled fault auto-restores.
   */
  public reset(canonicalUs: SimTimeUs): ClockRestoreResult {
    const prev = this.computeRawAt(canonicalUs).localUs;
    const canon = Math.max(0, Math.trunc(canonicalUs));
    this.baseCanonicalUs = canon;
    this.baseLocalUs = canon;
    this.driftRemainder = 0;
    this.offsetMs = 0;
    this.driftPpm = 0;
    this.generation += 1;
    this.activeAutoRestoreFaultId = null;
    return {
      applied: true,
      reason: "RESTORED",
      currentGeneration: this.generation,
      previousLocalUs: prev,
      newLocalUs: canon
    };
  }

  /**
   * Timed auto-restore guard: restores only if this fault ID remains the active timed fault.
   */
  public restoreFromAutoFault(faultId: string, canonicalUs: SimTimeUs): ClockRestoreResult {
    const prev = this.computeRawAt(canonicalUs).localUs;
    if (this.activeAutoRestoreFaultId !== faultId) {
      return {
        applied: false,
        reason: "SUPERSEDED",
        currentGeneration: this.generation,
        previousLocalUs: prev,
        newLocalUs: prev
      };
    }
    return this.reset(canonicalUs);
  }

  /**
   * Generation-guarded auto-restore: restores to canonical time only if no overlapping
   * clock fault or manual reset has incremented generation since this fault took effect.
   */
  public restoreFromFault(expectedGeneration: number, canonicalUs: SimTimeUs): ClockRestoreResult {
    const prev = this.computeRawAt(canonicalUs).localUs;
    if (expectedGeneration !== this.generation) {
      return {
        applied: false,
        reason: "SUPERSEDED",
        currentGeneration: this.generation,
        previousLocalUs: prev,
        newLocalUs: prev
      };
    }
    return this.reset(canonicalUs);
  }

  /**
   * Solves the earliest canonical SimTimeUs >= currentCanonicalUs at which localClock.nowUs(t) >= targetLocalUs.
   */
  public canonicalTimeForLocalDeadline(
    targetLocalUs: number,
    currentCanonicalUs: SimTimeUs
  ): { readonly canonicalUs: SimTimeUs; readonly expiredImmediately: boolean } {
    const current = this.computeRawAt(currentCanonicalUs);
    if (targetLocalUs <= current.localUs) {
      return { canonicalUs: currentCanonicalUs, expiredImmediately: true };
    }

    const neededLocalUs = BigInt(Math.ceil(targetLocalUs)) - BigInt(this.baseLocalUs);
    const neededScaled = neededLocalUs * PPM_SCALE - BigInt(this.driftRemainder);
    if (neededScaled <= 0n) {
      return { canonicalUs: currentCanonicalUs, expiredImmediately: true };
    }

    const slope = PPM_SCALE + BigInt(this.driftPpm);
    const deltaCanonical = (neededScaled + slope - 1n) / slope;
    const rawTarget = BigInt(this.baseCanonicalUs) + deltaCanonical;
    const clamped =
      rawTarget > BigInt(MAX_VIRTUAL_TIME_US)
        ? MAX_VIRTUAL_TIME_US
        : Math.max(currentCanonicalUs, Number(rawTarget));

    return {
      canonicalUs: clamped as SimTimeUs,
      expiredImmediately: false
    };
  }

  /**
   * Recomputes canonical wakeups for all active local-clock timers after a clock offset/drift change.
   */
  public recomputeLocalTimers(
    timers: readonly PendingLocalTimer[],
    currentCanonicalUs: SimTimeUs
  ): readonly RescheduledLocalTimer[] {
    if (timers.length === 0) return [];
    const results: RescheduledLocalTimer[] = [];
    for (const timer of timers) {
      const resolved = this.canonicalTimeForLocalDeadline(timer.targetLocalUs, currentCanonicalUs);
      results.push({
        timerId: timer.timerId,
        previousEventId: timer.currentEventId,
        targetLocalUs: timer.targetLocalUs,
        nextCanonicalFireUs: resolved.canonicalUs,
        expiredImmediately: resolved.expiredImmediately
      });
    }
    this.rescheduledTimersCount += results.length;
    return results;
  }

  public snapshot(): LocalClockSnapshot {
    return {
      baseCanonicalUs: this.baseCanonicalUs,
      baseLocalUs: this.baseLocalUs,
      driftRemainder: this.driftRemainder,
      offsetMs: this.offsetMs,
      driftPpm: this.driftPpm,
      generation: this.generation,
      skewAppliedCount: this.skewAppliedCount,
      rescheduledTimersCount: this.rescheduledTimersCount,
      ...(this.activeAutoRestoreFaultId !== null ? { activeAutoRestoreFaultId: this.activeAutoRestoreFaultId } : {})
    };
  }

  public restore(raw: unknown): void {
    assertSafeJsonStructure(raw);
    const snap = raw as Partial<LocalClockSnapshot>;
    if (
      typeof snap.baseCanonicalUs !== "number" ||
      typeof snap.baseLocalUs !== "number" ||
      typeof snap.driftRemainder !== "number" ||
      typeof snap.offsetMs !== "number" ||
      typeof snap.driftPpm !== "number" ||
      typeof snap.generation !== "number" ||
      typeof snap.skewAppliedCount !== "number" ||
      typeof snap.rescheduledTimersCount !== "number"
    ) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted LocalClockSnapshot");
    }
    validateClockSkewParams({ offsetMs: snap.offsetMs, driftPpm: snap.driftPpm });
    if (
      snap.baseCanonicalUs < 0 ||
      snap.baseLocalUs < 0 ||
      snap.driftRemainder < 0 ||
      snap.driftRemainder >= 1_000_000
    ) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "LocalClockSnapshot invariants violated");
    }
    this.baseCanonicalUs = snap.baseCanonicalUs;
    this.baseLocalUs = snap.baseLocalUs;
    this.driftRemainder = snap.driftRemainder;
    this.offsetMs = snap.offsetMs;
    this.driftPpm = snap.driftPpm;
    this.generation = snap.generation;
    this.skewAppliedCount = snap.skewAppliedCount;
    this.rescheduledTimersCount = snap.rescheduledTimersCount;
    this.activeAutoRestoreFaultId = snap.activeAutoRestoreFaultId ?? null;
  }
}
