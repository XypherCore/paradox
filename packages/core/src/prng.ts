import { ParadoxError } from "./errors.js";

/**
 * 128-bit JSON-serializable state tuple for SFC32.
 */
export type PrngStateTuple = readonly [number, number, number, number];

/**
 * Deterministic 32-bit FNV-1a hash over UTF-16 code units.
 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * SplitMix32 integer diffuser producing well-mixed 32-bit unsigned integers from a 32-bit state.
 */
export function splitMix32(initialSeed: number): () => number {
  let state = initialSeed >>> 0;
  return (): number => {
    state = (state + 0x9e3779b9) | 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
    return (z ^ (z >>> 16)) >>> 0;
  };
}

/**
 * Derives an isolated 128-bit SFC32 initial state for a named stream from a master seed.
 */
export function deriveStreamSeed(masterSeed: string | number, streamKey: string): PrngStateTuple {
  const composite = `${String(masterSeed)}\u0000${streamKey}`;
  const baseHash = fnv1a32(composite);
  const nextWord = splitMix32(baseHash);
  return [nextWord(), nextWord(), nextWord(), nextWord()];
}

/**
 * Deterministic Small Fast Chaotic 32-bit (SFC32) PRNG with full state snapshot/restore.
 */
export class Sfc32Prng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;

  public constructor(initialState: PrngStateTuple) {
    this.a = initialState[0] >>> 0;
    this.b = initialState[1] >>> 0;
    this.c = initialState[2] >>> 0;
    this.d = initialState[3] >>> 0;
  }

  public static fromSeed(masterSeed: string | number, streamKey: string): Sfc32Prng {
    const prng = new Sfc32Prng(deriveStreamSeed(masterSeed, streamKey));
    // Warm up 12 rounds so initial low-entropy states diffuse completely.
    for (let i = 0; i < 12; i++) {
      prng.nextUint32();
    }
    return prng;
  }

  public nextUint32(): number {
    const t = (((this.a + this.b) | 0) + this.d) | 0;
    this.d = (this.d + 1) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = ((this.c << 21) | (this.c >>> 11)) + t | 0;
    return t >>> 0;
  }

  /**
   * Returns a uniform floating-point value in [0, 1).
   */
  public nextFloat(): number {
    return this.nextUint32() / 4_294_967_296;
  }

  /**
   * Returns a uniform integer in [minInclusive, maxExclusive).
   */
  public nextInt(minInclusive: number, maxExclusive: number): number {
    if (!Number.isSafeInteger(minInclusive) || !Number.isSafeInteger(maxExclusive) || maxExclusive <= minInclusive) {
      throw new ParadoxError("INVALID_STATE", `Invalid nextInt range [${String(minInclusive)}, ${String(maxExclusive)})`);
    }
    const span = maxExclusive - minInclusive;
    return minInclusive + Math.floor(this.nextFloat() * span);
  }

  /**
   * Returns a uniform floating-point number in [min, max].
   */
  public nextUniform(min: number, max: number): number {
    if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) {
      throw new ParadoxError("INVALID_STATE", `Invalid nextUniform range [${String(min)}, ${String(max)}]`);
    }
    if (max === min) {
      return min;
    }
    return min + this.nextFloat() * (max - min);
  }

  /**
   * Samples an exponential inter-arrival interval in integer microseconds for a Poisson process.
   */
  public nextExponentialUs(ratePerSec: number): number {
    if (!Number.isFinite(ratePerSec) || ratePerSec <= 0) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `Rate must be positive, got ${String(ratePerSec)}`);
    }
    // Avoid log(0) deterministically by mapping uint32 to (0, 1].
    const uOpen = (this.nextUint32() + 1) / 4_294_967_297;
    const ratePerUs = ratePerSec / 1_000_000;
    return Math.max(1, Math.round(-Math.log(uOpen) / ratePerUs));
  }

  public snapshot(): PrngStateTuple {
    return [this.a >>> 0, this.b >>> 0, this.c >>> 0, this.d >>> 0];
  }

  public restore(state: PrngStateTuple): void {
    if (state.length !== 4 || state.some((word) => !Number.isInteger(word) || word < 0 || word > 0xffffffff)) {
      throw new ParadoxError("INVALID_STATE", "Invalid SFC32 state tuple");
    }
    this.a = state[0] >>> 0;
    this.b = state[1] >>> 0;
    this.c = state[2] >>> 0;
    this.d = state[3] >>> 0;
  }
}

/**
 * Manages named per-entity deterministic PRNG streams with canonical sorted snapshot serialization.
 */
export class PrngRegistry {
  private readonly masterSeed: string | number;
  private readonly streams = new Map<string, Sfc32Prng>();

  public constructor(masterSeed: string | number) {
    this.masterSeed = masterSeed;
  }

  public getStream(streamKey: string): Sfc32Prng {
    let stream = this.streams.get(streamKey);
    if (!stream) {
      stream = Sfc32Prng.fromSeed(this.masterSeed, streamKey);
      this.streams.set(streamKey, stream);
    }
    return stream;
  }

  public snapshot(): Record<string, PrngStateTuple> {
    const out: Record<string, PrngStateTuple> = {};
    const keys = [...this.streams.keys()].sort();
    for (const key of keys) {
      const stream = this.streams.get(key);
      if (stream) {
        out[key] = stream.snapshot();
      }
    }
    return out;
  }

  public restore(states: Readonly<Record<string, PrngStateTuple>>): void {
    this.streams.clear();
    const keys = Object.keys(states).sort();
    for (const key of keys) {
      const state = states[key];
      if (state) {
        const stream = new Sfc32Prng(state);
        stream.restore(state);
        this.streams.set(key, stream);
      }
    }
  }
}
