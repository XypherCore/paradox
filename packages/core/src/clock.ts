import { ParadoxError } from "./errors.js";

/**
 * Branded safe-integer virtual timestamp in microseconds.
 */
export type SimTimeUs = number & { readonly __brand: "SimTimeUs" };

export const MIN_VIRTUAL_TIME_US = 0 as SimTimeUs;
export const MAX_VIRTUAL_TIME_US = 86_400_000_000 as SimTimeUs; // 24 virtual hours

/**
 * Validates and casts an integer microsecond value into SimTimeUs.
 */
export function asSimTimeUs(value: number): SimTimeUs {
  if (!Number.isSafeInteger(value) || value < MIN_VIRTUAL_TIME_US) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `Invalid virtual time (us): ${String(value)}`, {
      value
    });
  }
  if (value > MAX_VIRTUAL_TIME_US) {
    throw new ParadoxError(
      "RESOURCE_LIMIT_EXCEEDED",
      `Virtual time ${String(value)}us exceeds ceiling ${String(MAX_VIRTUAL_TIME_US)}us`,
      { value, ceilingUs: MAX_VIRTUAL_TIME_US }
    );
  }
  return value as SimTimeUs;
}

/**
 * Deterministically quantizes a non-negative millisecond value to integer microseconds.
 */
export function msToUs(ms: number): SimTimeUs {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `Millisecond duration must be finite and >= 0, got ${String(ms)}`, {
      ms
    });
  }
  const us = Math.round(ms * 1000);
  return asSimTimeUs(us);
}

/**
 * Converts integer microseconds to floating-point milliseconds for presentation only.
 */
export function usToMs(us: SimTimeUs): number {
  return us / 1000;
}

/**
 * Adds a non-negative integer microsecond delta while enforcing ceiling bounds.
 */
export function addSimTimeUs(base: SimTimeUs, deltaUs: number): SimTimeUs {
  if (!Number.isSafeInteger(deltaUs) || deltaUs < 0) {
    throw new ParadoxError("CAUSAL_TIME_VIOLATION", `Time delta must be a non-negative integer (us), got ${String(deltaUs)}`, {
      base,
      deltaUs
    });
  }
  return asSimTimeUs(base + deltaUs);
}
