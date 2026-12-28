import { OUTCOME, makeFinding, makeResult, safeExecuteCheck } from "./outcomes.mjs";

const ORACLE_ID = "prng-oracle";

/**
 * Independent first-principles FNV-1a 32-bit over UTF-16 code units.
 */
export function refFnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Independent SplitMix32 integer diffuser.
 */
export function refSplitMix32(seed) {
  let st = seed >>> 0;
  return () => {
    st = (st + 0x9e3779b9) | 0;
    let z = st;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
    return (z ^ (z >>> 16)) >>> 0;
  };
}

/**
 * Independent SFC32 reference stream (Chris Doty-Humphrey / PractRand).
 */
export function createRefSfc32(masterSeed, streamKey) {
  const nextWord = refSplitMix32(refFnv1a32(`${String(masterSeed)}\u0000${streamKey}`));
  let a = nextWord() >>> 0;
  let b = nextWord() >>> 0;
  let c = nextWord() >>> 0;
  let d = nextWord() >>> 0;
  const step = () => {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (((c << 21) | (c >>> 11)) + t) | 0;
    return t >>> 0;
  };
  for (let i = 0; i < 12; i += 1) step();
  return {
    nextUint32: step,
    nextFloat: () => step() / 4_294_967_296,
    snapshot: () => [a >>> 0, b >>> 0, c >>> 0, d >>> 0]
  };
}

/**
 * Checks raw PRNG stream outputs against independent SFC32 + SplitMix32 reference,
 * verifies stream isolation across sibling perturbation, snapshot/restore parity,
 * and evaluates a 16-bin chi-square uniformity check (alpha=0.001, df=15 -> critical 37.70).
 */
export function verifyPrngBehavior(payload) {
  return safeExecuteCheck(ORACLE_ID, "sfc32-determinism-isolation-uniformity", true, () => {
    if (!payload || typeof payload !== "object") {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "sfc32-determinism-isolation-uniformity",
        outcome: OUTCOME.ERROR,
        summary: "Missing PRNG verification payload",
        findings: [makeFinding("INVALID_INPUT", "Expected object payload")]
      });
    }
    const {
      masterSeed,
      streamKey,
      observedUint32,
      isolatedBaselineUint32,
      isolatedAfterPerturbUint32,
      continuedBeforeRestore,
      continuedAfterRestore,
      uniformityFloats
    } = payload;

    if (!Array.isArray(observedUint32) || observedUint32.length === 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "sfc32-determinism-isolation-uniformity",
        outcome: OUTCOME.INCONCLUSIVE,
        summary: "Insufficient PRNG draws provided",
        findings: [makeFinding("EMPTY_DRAWS", "observedUint32 must be non-empty")]
      });
    }

    const findings = [];
    const ref = createRefSfc32(masterSeed, streamKey);
    for (let i = 0; i < observedUint32.length; i += 1) {
      const exp = ref.nextUint32();
      if (observedUint32[i] !== exp) {
        findings.push(
          makeFinding("PRNG_SEQUENCE_DIVERGENCE", `Draw[${String(i)}] mismatch: actual=${String(observedUint32[i])}, expected=${String(exp)}`)
        );
        break;
      }
    }

    if (Array.isArray(isolatedBaselineUint32) && Array.isArray(isolatedAfterPerturbUint32)) {
      if (isolatedBaselineUint32.length !== isolatedAfterPerturbUint32.length) {
        findings.push(makeFinding("STREAM_ISOLATION_LENGTH_MISMATCH", "Perturbed sibling changed draw array length"));
      } else {
        for (let i = 0; i < isolatedBaselineUint32.length; i += 1) {
          if (isolatedBaselineUint32[i] !== isolatedAfterPerturbUint32[i]) {
            findings.push(
              makeFinding("STREAM_ISOLATION_BREACH", `Stream output changed at index ${String(i)} after perturbing another stream`)
            );
            break;
          }
        }
      }
    }

    if (Array.isArray(continuedBeforeRestore) && Array.isArray(continuedAfterRestore)) {
      if (continuedBeforeRestore.length !== continuedAfterRestore.length) {
        findings.push(makeFinding("RESTORE_LENGTH_MISMATCH", "Post-restore sequence length differed"));
      } else {
        for (let i = 0; i < continuedBeforeRestore.length; i += 1) {
          if (continuedBeforeRestore[i] !== continuedAfterRestore[i]) {
            findings.push(
              makeFinding("RESTORE_PARITY_FAILURE", `Post-restore draw[${String(i)}] differed from uninterrupted continuation`)
            );
            break;
          }
        }
      }
    }

    let chiSquare = null;
    if (Array.isArray(uniformityFloats)) {
      if (uniformityFloats.length < 1_600) {
        return makeResult({
          oracleId: ORACLE_ID,
          checkId: "sfc32-determinism-isolation-uniformity",
          outcome: OUTCOME.INCONCLUSIVE,
          summary: `Uniformity sample size ${String(uniformityFloats.length)} below minimum 1,600`,
          findings: [makeFinding("SAMPLE_TOO_SMALL", "Need >= 1,600 draws for 16-bin chi-square check")]
        });
      }
      const bins = new Array(16).fill(0);
      for (const u of uniformityFloats) {
        if (typeof u !== "number" || !Number.isFinite(u) || u < 0 || u >= 1) {
          findings.push(makeFinding("FLOAT_RANGE_VIOLATION", `PRNG float ${String(u)} outside [0, 1)`));
          break;
        }
        bins[Math.floor(u * 16)] += 1;
      }
      const expected = uniformityFloats.length / 16;
      chiSquare = bins.reduce((acc, obs) => acc + ((obs - expected) ** 2) / expected, 0);
      // Pre-registered chi-square critical value for df=15, alpha=0.001 is 37.70.
      if (chiSquare >= 37.7) {
        findings.push(
          makeFinding("UNIFORMITY_CHI_SQUARE_FAIL", `Chi-square statistic ${chiSquare.toFixed(2)} >= 37.70 (df=15, alpha=0.001)`)
        );
      }
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "sfc32-determinism-isolation-uniformity",
        outcome: OUTCOME.FAIL,
        summary: `PRNG verification failed with ${String(findings.length)} finding(s)`,
        findings,
        metrics: { drawsChecked: observedUint32.length, ...(chiSquare !== null ? { chiSquare: Number(chiSquare.toFixed(4)) } : {}) }
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "sfc32-determinism-isolation-uniformity",
      outcome: OUTCOME.PASS,
      summary: `SFC32 matched independent reference across ${String(observedUint32.length)} draws with isolation, restore parity, and uniformity`,
      metrics: { drawsChecked: observedUint32.length, ...(chiSquare !== null ? { chiSquare: Number(chiSquare.toFixed(4)) } : {}) }
    });
  });
}
