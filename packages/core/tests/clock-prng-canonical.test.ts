import { describe, expect, it } from "vitest";
import {
  IncrementalSha256,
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

  it("matches NIST FIPS 180-4 vectors, sha256Hex, canonical JSON, Unicode, and chunk splits in IncrementalSha256", () => {
    // NIST FIPS 180-4 SHA-256 Known-Answer Vectors
    const nistVectors: readonly [string, string][] = [
      ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
      ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
      [
        "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
      ],
      [
        "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
        "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
      ]
    ];

    for (const [msg, expected] of nistVectors) {
      expect(sha256Hex(msg)).toBe(expected);
      expect(new IncrementalSha256().updateUtf8(msg).digestHex()).toBe(expected);
      const byteHasher = new IncrementalSha256();
      for (let i = 0; i < msg.length; i += 3) {
        byteHasher.updateUtf8(msg.slice(i, i + 3));
      }
      expect(byteHasher.digestHex()).toBe(expected);
    }

    // NIST FIPS 180-4 long-message vector: 1,000,000 repetitions of 'a'
    const longHasher = new IncrementalSha256();
    const blockA = "a".repeat(1000);
    for (let i = 0; i < 1000; i++) {
      longHasher.updateUtf8(blockA);
    }
    expect(longHasher.digestHex()).toBe("cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");

    // 55/56/63/64/65-byte block padding boundary parity
    for (const len of [1, 54, 55, 56, 57, 63, 64, 65, 127, 128, 129]) {
      const s = "x".repeat(len);
      const h = new IncrementalSha256().updateUtf8(s);
      expect(h.digestHex()).toBe(sha256Hex(s));
    }

    // Unicode BMP + astral surrogate pairs split across UTF-16 code unit boundaries + updateBytes parity
    const unicodeSample = "PARADOX-😀-αβγ-漢字-𐐷-🚀";
    const fullExpected = sha256Hex(unicodeSample);
    for (const splitAt of [1, 8, 9, 10, 15, 20, 21]) {
      // Split right inside surrogate pairs too (e.g. indices 8->9 and 20->21)
      const h = new IncrementalSha256();
      h.updateUtf8(unicodeSample.slice(0, splitAt));
      // Verify non-destructive prefix digest does not corrupt subsequent chunks
      const prefixSnapshot = h.digestHex();
      expect(prefixSnapshot).toMatch(/^[0-9a-f]{64}$/);
      h.updateUtf8(unicodeSample.slice(splitAt));
      expect(h.digestHex()).toBe(fullExpected);
    }

    // Arbitrary Uint8Array chunking & clone() parity (pure ES2022 UTF-8 encoding under "types": [])
    const rawByteList: number[] = [];
    for (let idx = 0; idx < unicodeSample.length; idx++) {
      let cp = unicodeSample.charCodeAt(idx);
      if (cp >= 0xd800 && cp <= 0xdbff && idx + 1 < unicodeSample.length) {
        const low = unicodeSample.charCodeAt(idx + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
          idx += 1;
        }
      }
      if (cp < 0x80) {
        rawByteList.push(cp);
      } else if (cp < 0x800) {
        rawByteList.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      } else if (cp < 0x10000) {
        rawByteList.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else {
        rawByteList.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      }
    }
    const rawBytes = new Uint8Array(rawByteList);
    const bytesHasher = new IncrementalSha256();
    let clonedPrefix: IncrementalSha256 | null = null;
    for (let offset = 0; offset < rawBytes.length; offset += 5) {
      bytesHasher.updateBytes(rawBytes.subarray(offset, offset + 5));
      if (offset === 10) {
        clonedPrefix = bytesHasher.clone();
      }
    }
    expect(bytesHasher.digestHex()).toBe(fullExpected);
    expect(clonedPrefix).not.toBeNull();
    clonedPrefix!.updateBytes(rawBytes.subarray(15));
    expect(clonedPrefix!.digestHex()).toBe(fullExpected);

    // Canonical JSON streaming parity
    const sampleObj = { z: [1, true, "é😀"], a: { nested: 42, flag: null } };
    const serialized = canonicalStringify(sampleObj);
    const jsonChunks = new IncrementalSha256();
    for (let i = 0; i < serialized.length; i += 7) {
      jsonChunks.updateUtf8(serialized.slice(i, i + 7));
    }
    expect(jsonChunks.digestHex()).toBe(sha256Hex(serialized));
  });

  it("encodes unpaired UTF-16 surrogates as standard U+FFFD (EF BF BD) across chunk boundaries (D-14c)", () => {
    const fffdSha = sha256Hex("\uFFFD");
    const fffdBytesHash = new IncrementalSha256()
      .updateBytes(new Uint8Array([0xef, 0xbf, 0xbd]))
      .digestHex();
    expect(fffdSha).toBe(fffdBytesHash);
    expect(sha256Hex("\uD800")).toBe(fffdBytesHash);
    expect(sha256Hex("\uDC00")).toBe(fffdBytesHash);
    expect(sha256Hex("\uDBFF")).toBe(fffdBytesHash);
    expect(sha256Hex("\uDFFF")).toBe(fffdBytesHash);

    // Lone high followed by ASCII, lone high followed by lone high, and reversed pair
    expect(sha256Hex("\uD800a")).toBe(sha256Hex("\uFFFDa"));
    expect(sha256Hex("\uD800\uD800")).toBe(sha256Hex("\uFFFD\uFFFD"));
    expect(sha256Hex("\uDC00\uD800")).toBe(sha256Hex("\uFFFD\uFFFD"));

    // Split across empty string, empty Uint8Array, non-low continuation, and updateBytes boundary
    const splitPair = new IncrementalSha256()
      .updateUtf8("\uD83D")
      .updateUtf8("")
      .updateBytes(new Uint8Array(0));
    expect(splitPair.digestHex()).toBe(fffdBytesHash); // non-destructive preview flushes copy only
    splitPair.updateUtf8("\uDE00");
    expect(splitPair.digestHex()).toBe(sha256Hex("😀"));

    const splitHighThenByte = new IncrementalSha256()
      .updateUtf8("\uD83D")
      .updateBytes(new Uint8Array([0x61])); // 'a'
    expect(splitHighThenByte.digestHex()).toBe(sha256Hex("\uFFFDa"));

    const splitHighThenHighThenLow = new IncrementalSha256()
      .updateUtf8("\uD83D")
      .updateUtf8("\uD83D")
      .updateUtf8("\uDE00");
    expect(splitHighThenHighThenLow.digestHex()).toBe(sha256Hex("\uFFFD😀"));
  });
});
