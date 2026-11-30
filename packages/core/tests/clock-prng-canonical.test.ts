import { describe, expect, it } from "vitest";
import {
  MAX_VIRTUAL_TIME_US,
  ParadoxError,
  PrngRegistry,
  Sfc32Prng,
  addSimTimeUs,
  asSimTimeUs,
  canonicalStringify,
  deriveStreamSeed,
  msToUs,
  sha256Hex,
  usToMs
} from "../src/index.js";

describe("@paradox/core clock, PRNG & canonical hashing", () => {
  it("quantizes milliseconds deterministically and enforces bounds", () => {
    const us = msToUs(12.345);
    expect(us).toBe(12_345);
    expect(usToMs(us)).toBe(12.345);
    expect(addSimTimeUs(us, 655)).toBe(13_000);

    expect(() => msToUs(-0.1)).toThrowError(ParadoxError);
    expect(() => msToUs(Number.NaN)).toThrowError(ParadoxError);
    expect(() => asSimTimeUs(MAX_VIRTUAL_TIME_US + 1)).toThrowError(ParadoxError);
    expect(() => addSimTimeUs(us, -1)).toThrowError(ParadoxError);
  });

  it("computes FIPS 180-4 SHA-256 vectors and canonical sorted JSON", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
    expect(sha256Hex("paradox-λ-🚀")).toBe(
      "eeea2f11f854e6b15cd7f90c2bd8b34cf28740e2a6ff47caa769b613df699f9b"
    );

    const a = canonicalStringify({ b: 2, a: 1, nested: { z: true, m: [3, 2, 1] } });
    const b = canonicalStringify({ nested: { m: [3, 2, 1], z: true }, a: 1, b: 2 });
    expect(a).toBe(b);
    expect(sha256Hex(a)).toBe(sha256Hex(b));
  });

  it("isolates PRNG streams and restores SFC32 state bit-exactly", () => {
    const reg1 = new PrngRegistry("seed-alpha");
    const reg2 = new PrngRegistry("seed-alpha");

    const s1a = reg1.getStream("client-1");
    const s2a = reg2.getStream("client-1");
    const s2b = reg2.getStream("link-9:reverse");

    for (let i = 0; i < 500; i++) {
      s2b.nextUint32();
    }

    for (let i = 0; i < 50; i++) {
      expect(s1a.nextUint32()).toBe(s2a.nextUint32());
    }

    const saved = s1a.snapshot();
    const expectedNext = Array.from({ length: 20 }, () => s1a.nextFloat());
    const clone = new Sfc32Prng(deriveStreamSeed("unused", "unused"));
    clone.restore(saved);
    const actualNext = Array.from({ length: 20 }, () => clone.nextFloat());
    expect(actualNext).toEqual(expectedNext);
  });

  it("generates bounded positive exponential intervals", () => {
    const prng = Sfc32Prng.fromSeed(42, "workload");
    for (let i = 0; i < 200; i++) {
      const dt = prng.nextExponentialUs(100);
      expect(Number.isSafeInteger(dt)).toBe(true);
      expect(dt).toBeGreaterThanOrEqual(1);
    }
  });
});
