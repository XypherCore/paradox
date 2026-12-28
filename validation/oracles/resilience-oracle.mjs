import { OUTCOME, makeFinding, makeResult, safeExecuteCheck } from "./outcomes.mjs";

const ORACLE_ID = "resilience-oracle";

const LEGAL_BREAKER_TRANSITIONS = new Set([
  "CLOSED->OPEN",
  "OPEN->HALF_OPEN",
  "HALF_OPEN->CLOSED",
  "HALF_OPEN->OPEN",
  "OPEN->CLOSED"
]);

/**
 * Verifies exact BigInt token-bucket conservation without floating-point drift.
 */
export function verifyTokenBucketConservation(trace) {
  return safeExecuteCheck(ORACLE_ID, "token-bucket-bigint-conservation", true, () => {
    if (!trace || !Array.isArray(trace.steps) || trace.steps.length === 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "token-bucket-bigint-conservation",
        outcome: OUTCOME.INCONCLUSIVE,
        summary: "No token-bucket steps provided",
        findings: [makeFinding("EMPTY_TRACE", "Provide at least one token-bucket step")]
      });
    }
    const SCALE = 1_000_000n;
    const capMicro = BigInt(Math.round(trace.bucketCapacity)) * SCALE;
    const refillRate = BigInt(Math.round(trace.refillRatePerSec));
    const costMicro = BigInt(Math.round(trace.tokensPerRequest ?? 1)) * SCALE;

    let tokensMicro = capMicro;
    let lastUs = 0n;
    const findings = [];

    for (let i = 0; i < trace.steps.length; i += 1) {
      const s = trace.steps[i];
      const nowUs = BigInt(s.atTimeUs);
      const dtUs = nowUs > lastUs ? nowUs - lastUs : 0n;
      lastUs = nowUs;

      // refillRate tokens/sec * 1e6 microTokens/token / 1e6 us/sec = refillRate microTokens/us (exact integer)
      const refilled = dtUs * refillRate;
      tokensMicro += refilled;
      if (tokensMicro > capMicro) tokensMicro = capMicro;

      const expectAllow = tokensMicro >= costMicro;
      if (s.allowed !== expectAllow) {
        findings.push(
          makeFinding(
            "TOKEN_DECISION_MISMATCH",
            `Step ${String(i)} at ${String(nowUs)}us: actual allowed=${String(s.allowed)}, expected=${String(expectAllow)}`
          )
        );
      }
      if (expectAllow) tokensMicro -= costMicro;
      if (tokensMicro < 0n) {
        findings.push(makeFinding("NEGATIVE_TOKENS", `Tokens went negative at step ${String(i)}`));
      }
      if (s.reportedRemainingMicro !== undefined) {
        const reported = BigInt(s.reportedRemainingMicro);
        if (reported !== tokensMicro) {
          findings.push(
            makeFinding(
              "TOKEN_CONSERVATION_DRIFT",
              `Step ${String(i)}: reported=${reported.toString()} micro-tokens != reference=${tokensMicro.toString()}`
            )
          );
        }
      }
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "token-bucket-bigint-conservation",
        outcome: OUTCOME.FAIL,
        summary: `Token-bucket conservation failed (${String(findings.length)} finding(s))`,
        findings
      });
    }
    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "token-bucket-bigint-conservation",
      outcome: OUTCOME.PASS,
      summary: `Exact BigInt token-bucket conservation matched across ${String(trace.steps.length)} step(s)`,
      metrics: { stepsChecked: trace.steps.length }
    });
  });
}

/**
 * Verifies circuit-breaker state transitions, generation monotonicity, retry/timeout safety,
 * queue delivery/durability/slow-disk ACK (D-12e), idempotency, and clock-skew isolation.
 */
export function verifyResilienceSemantics(payload) {
  return safeExecuteCheck(ORACLE_ID, "resilience-state-and-durability", true, () => {
    if (!payload || typeof payload !== "object") {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "resilience-state-and-durability",
        outcome: OUTCOME.ERROR,
        summary: "Missing resilience payload",
        findings: [makeFinding("INVALID_INPUT", "Expected object payload")]
      });
    }

    const {
      breakerTransitions = [],
      retryChecks = [],
      queueChecks = [],
      idempotencyChecks = [],
      clockChecks = []
    } = payload;
    const findings = [];

    let prevGen = -1;
    for (const tr of breakerTransitions) {
      const edge = `${tr.from}->${tr.to}`;
      if (!LEGAL_BREAKER_TRANSITIONS.has(edge)) {
        findings.push(makeFinding("ILLEGAL_BREAKER_TRANSITION", `Illegal circuit-breaker transition ${edge}`));
      }
      if (prevGen >= 0 && tr.generation <= prevGen) {
        findings.push(
          makeFinding("BREAKER_GENERATION_NOT_MONOTONIC", `Generation ${String(tr.generation)} <= previous ${String(prevGen)}`)
        );
      }
      if (tr.triggeredByStaleGeneration === true) {
        findings.push(makeFinding("STALE_OUTCOME_TRIPPED_BREAKER", `Stale generation triggered ${edge}`));
      }
      prevGen = tr.generation;
    }

    for (const rc of retryChecks) {
      if (rc.attemptsSent > rc.maxAttempts) {
        findings.push(
          makeFinding("RETRY_EXCEEDED_MAX_ATTEMPTS", `${rc.label}: sent ${String(rc.attemptsSent)} > max ${String(rc.maxAttempts)}`)
        );
      }
      if (rc.nonIdempotentUncertainWriteRetried === true && rc.explicitlyAllowed !== true) {
        findings.push(
          makeFinding("UNSAFE_WRITE_RETRY", `${rc.label}: retried non-idempotent uncertain-timeout write without explicit opt-in`)
        );
      }
      if (rc.retryAttemptAfterDeadline === true) {
        findings.push(makeFinding("RETRY_PAST_DEADLINE", `${rc.label}: dispatched retry past logical deadline`));
      }
    }

    for (const qc of queueChecks) {
      if (qc.deliveryGuarantee === "AT_MOST_ONCE" && qc.maxObservedDeliveries > 1) {
        findings.push(
          makeFinding("AT_MOST_ONCE_REDELIVERED", `${qc.label}: AT_MOST_ONCE delivered ${String(qc.maxObservedDeliveries)} times`)
        );
      }
      if (qc.maxObservedDeliveries > qc.maxDeliveries) {
        findings.push(
          makeFinding("MAX_DELIVERIES_EXCEEDED", `${qc.label}: delivered ${String(qc.maxObservedDeliveries)} > maxDeliveries ${String(qc.maxDeliveries)}`)
        );
      }
      if (qc.durabilityMode === "DURABLE_LOG" && qc.slowDiskAddedUs > 0 && qc.ackElapsedUs < qc.slowDiskAddedUs) {
        findings.push(
          makeFinding(
            "MQ_SLOW_DISK_ACK_BYPASSED",
            `${qc.label}: durable ACK settled in ${String(qc.ackElapsedUs)}us < slowDiskAddedUs ${String(qc.slowDiskAddedUs)}us`
          )
        );
      }
      if (qc.durabilityMode === "DURABLE_LOG" && qc.lostDurableMessagesOnCrash > 0) {
        findings.push(
          makeFinding("DURABLE_QUEUE_LOST_ON_CRASH", `${qc.label}: DURABLE_LOG lost ${String(qc.lostDurableMessagesOnCrash)} message(s)`)
        );
      }
    }

    for (const ic of idempotencyChecks) {
      if (ic.expectedReplay === true && ic.duplicateMutations > 0) {
        findings.push(makeFinding("IDEMPOTENCY_DUPLICATE_MUTATION", `${ic.label}: executed ${String(ic.duplicateMutations)} duplicate mutation(s)`));
      }
      if (ic.fingerprintConflictRejected === false) {
        findings.push(makeFinding("IDEMPOTENCY_CONFLICT_ALLOWED", `${ic.label}: mismatched payload fingerprint was not rejected`));
      }
    }

    for (const cc of clockChecks) {
      if (cc.canonicalTimeMonotonic !== true) {
        findings.push(makeFinding("CLOCK_SKEW_CORRUPTED_CANONICAL_CLOCK", `${cc.label}: LocalClockModel skew broke canonical SimTimeUs monotonicity`));
      }
      if (Math.abs(cc.reportedOffsetMs - cc.expectedCumulativeOffsetMs) > 1e-6) {
        findings.push(
          makeFinding(
            "CLOCK_OFFSET_MISMATCH",
            `${cc.label}: reportedOffsetMs=${String(cc.reportedOffsetMs)} != expected=${String(cc.expectedCumulativeOffsetMs)}`
          )
        );
      }
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "resilience-state-and-durability",
        outcome: OUTCOME.FAIL,
        summary: `Resilience semantics check failed (${String(findings.length)} finding(s))`,
        findings
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "resilience-state-and-durability",
      outcome: OUTCOME.PASS,
      summary: "Circuit breaker, retry/timeout, MQ durability/slow-disk ACK, idempotency, and clock-skew isolation verified",
      metrics: {
        breakerTransitions: breakerTransitions.length,
        retryChecks: retryChecks.length,
        queueChecks: queueChecks.length,
        idempotencyChecks: idempotencyChecks.length,
        clockChecks: clockChecks.length
      }
    });
  });
}
