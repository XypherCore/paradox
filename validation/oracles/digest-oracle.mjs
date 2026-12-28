import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { TextEncoder } from "node:util";
import { OUTCOME, makeFinding, makeResult, safeExecuteCheck } from "./outcomes.mjs";

const ORACLE_ID = "digest-oracle";
const utf8Encoder = new TextEncoder();

/**
 * Independent RFC 3629 UTF-8 + FIPS 180-4 SHA-256 reference using Node crypto + TextEncoder.
 */
export function independentSha256Hex(input) {
  if (typeof input === "string") {
    return createHash("sha256").update(utf8Encoder.encode(input)).digest("hex");
  }
  return createHash("sha256").update(Buffer.from(input)).digest("hex");
}

/**
 * Independent lexicographic canonical JSON serializer matching RFC/spec rules.
 */
export function independentCanonicalStringify(value) {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : independentCanonicalStringify(item))).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const key of keys) {
    const v = value[key];
    if (v !== undefined) {
      pairs.push(`${JSON.stringify(key)}:${independentCanonicalStringify(v)}`);
    }
  }
  return `{${pairs.join(",")}}`;
}

export const NIST_FIPS_180_4_VECTORS = Object.freeze([
  { label: "empty", input: "", expected: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
  { label: "abc", input: "abc", expected: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" },
  {
    label: "448-bit-two-block",
    input: "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
    expected: "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
  },
  {
    label: "896-bit-multi-block",
    input: "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
    expected: "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
  },
  {
    label: "one-million-a",
    input: "a".repeat(1_000_000),
    expected: "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
  }
]);

export function verifyDigestSamples(samples) {
  return safeExecuteCheck(ORACLE_ID, "sha256-and-unicode-conformance", true, () => {
    if (!Array.isArray(samples) || samples.length === 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "sha256-and-unicode-conformance",
        outcome: OUTCOME.INCONCLUSIVE,
        summary: "No digest samples supplied for verification",
        findings: [makeFinding("EMPTY_SAMPLES", "At least one digest sample is required")]
      });
    }

    const findings = [];
    for (const s of samples) {
      if (!s || typeof s.label !== "string" || typeof s.actualDigest !== "string") {
        findings.push(makeFinding("MALFORMED_SAMPLE", `Malformed digest sample: ${JSON.stringify(s)}`));
        continue;
      }
      const expected =
        typeof s.expectedDigest === "string"
          ? s.expectedDigest
          : s.canonicalValue !== undefined
            ? independentSha256Hex(independentCanonicalStringify(s.canonicalValue))
            : independentSha256Hex(s.input);
      if (!/^[0-9a-f]{64}$/.test(s.actualDigest)) {
        findings.push(
          makeFinding("INVALID_DIGEST_FORMAT", `Sample "${s.label}" returned non-SHA-256 hex: ${s.actualDigest}`)
        );
      } else if (s.actualDigest !== expected) {
        findings.push(
          makeFinding("DIGEST_MISMATCH", `Sample "${s.label}" mismatch: actual=${s.actualDigest}, expected=${expected}`, {
            label: s.label,
            actual: s.actualDigest,
            expected
          })
        );
      }
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "sha256-and-unicode-conformance",
        outcome: OUTCOME.FAIL,
        summary: `${String(findings.length)}/${String(samples.length)} digest conformance check(s) failed`,
        findings,
        metrics: { checked: samples.length, failed: findings.length }
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "sha256-and-unicode-conformance",
      outcome: OUTCOME.PASS,
      summary: `All ${String(samples.length)} SHA-256 / UTF-8 / canonical-JSON samples matched node:crypto + TextEncoder`,
      metrics: { checked: samples.length, failed: 0 }
    });
  });
}

export function verifyCanonicalObjectDigest(label, rawObject, actualCanonicalString, actualDigest) {
  return safeExecuteCheck(ORACLE_ID, "canonical-json-equivalence", true, () => {
    const expectedCanonical = independentCanonicalStringify(rawObject);
    const expectedDigest = independentSha256Hex(expectedCanonical);
    const findings = [];
    if (actualCanonicalString !== expectedCanonical) {
      findings.push(
        makeFinding("CANONICAL_STRING_MISMATCH", `Canonical serialization mismatch for "${label}"`, {
          expectedLength: expectedCanonical.length,
          actualLength: typeof actualCanonicalString === "string" ? actualCanonicalString.length : -1
        })
      );
    }
    if (actualDigest !== expectedDigest) {
      findings.push(
        makeFinding("CANONICAL_DIGEST_MISMATCH", `Canonical digest mismatch for "${label}"`, {
          expected: expectedDigest,
          actual: actualDigest
        })
      );
    }
    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "canonical-json-equivalence",
        outcome: OUTCOME.FAIL,
        summary: `Canonical JSON check failed for "${label}"`,
        findings
      });
    }
    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "canonical-json-equivalence",
      outcome: OUTCOME.PASS,
      summary: `Canonical JSON serialization and SHA-256 digest matched for "${label}"`,
      metrics: { serializedBytes: Buffer.byteLength(expectedCanonical, "utf8") }
    });
  });
}
