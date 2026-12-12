import { describe, expect, it } from "vitest";
import { MAX_VIRTUAL_TIME_US, asSimTimeUs, msToUs } from "@paradox/core";
import {
  CircuitBreaker,
  LocalClockModel,
  TokenBucketRateLimiter
} from "../src/index.js";

describe("TokenBucketRateLimiter exact arithmetic & queue gating", () => {
  it("preserves fractional BigInt remainders across 1-us steps vs single jumps without cumulative truncation drift", () => {
    const stepped = new TokenBucketRateLimiter({
      enabled: true,
      bucketCapacity: 10,
      refillRatePerSec: 0.001, // 1 micro-token per 1,000 us -> sub-micro-token per 1 us
      exceededPolicy: "REJECT_429"
    });
    const singleJump = new TokenBucketRateLimiter({
      enabled: true,
      bucketCapacity: 10,
      refillRatePerSec: 0.001,
      exceededPolicy: "REJECT_429"
    });

    // Drain initial capacity cleanly
    for (let i = 0; i < 10; i += 1) {
      expect(stepped.tryAcquireOrEnqueue(asSimTimeUs(0), `r-${String(i)}`, null).outcome).toBe("ALLOWED");
      expect(singleJump.tryAcquireOrEnqueue(asSimTimeUs(0), `r-${String(i)}`, null).outcome).toBe("ALLOWED");
    }
    expect(stepped.getRemainingTokens()).toBe(0);

    // Step in 17-microsecond increments over 2,000,000 microseconds (2 seconds -> 0.002 tokens exact)
    for (let t = 17; t <= 2_000_000; t += 17) {
      stepped.refillTo(asSimTimeUs(t));
    }
    stepped.refillTo(asSimTimeUs(2_000_000));
    singleJump.refillTo(asSimTimeUs(2_000_000));

    expect(stepped.snapshot().tokensMicro).toBe(singleJump.snapshot().tokensMicro);
    expect(stepped.snapshot().remainderNumerator).toBe(singleJump.snapshot().remainderNumerator);
    expect(stepped.snapshot().tokensMicro).toBe("2000");

    // Advance across full 24h ceiling without integer overflow
    singleJump.refillTo(MAX_VIRTUAL_TIME_US);
    expect(singleJump.getRemainingTokens()).toBe(10);
  });

  it("forces queued requests to acquire tokens on dequeue and restores BigInt state cleanly", () => {
    const limiter = new TokenBucketRateLimiter<string>({
      enabled: true,
      bucketCapacity: 2,
      refillRatePerSec: 2, // 1 token per 500ms
      exceededPolicy: "QUEUE_UP_TO_CAPACITY",
      maxQueueDepth: 2
    });

    expect(limiter.tryAcquireOrEnqueue(asSimTimeUs(0), "r1", "p1").outcome).toBe("ALLOWED");
    expect(limiter.tryAcquireOrEnqueue(asSimTimeUs(0), "r2", "p2").outcome).toBe("ALLOWED");

    const q1 = limiter.tryAcquireOrEnqueue(asSimTimeUs(0), "r3", "p3");
    const q2 = limiter.tryAcquireOrEnqueue(asSimTimeUs(0), "r4", "p4");
    const qFull = limiter.tryAcquireOrEnqueue(asSimTimeUs(0), "r5", "p5");
    expect(q1.outcome).toBe("QUEUED");
    expect(q2.outcome).toBe("QUEUED");
    expect(qFull.outcome).toBe("REJECTED_429");

    // Before 500ms has elapsed, queued items CANNOT bypass token consumption
    expect(limiter.tryDequeueReadyForExecution(asSimTimeUs(msToUs(250)))).toBeNull();
    expect(limiter.getQueueLength()).toBe(2);

    // At 500ms, only 1 item acquires tokens cleanly; second must wait until 1000ms
    const snapBeforeDequeue = limiter.snapshot();
    const restored = new TokenBucketRateLimiter<string>({
      enabled: true,
      bucketCapacity: 1,
      refillRatePerSec: 1
    });
    restored.restore(snapBeforeDequeue);

    expect(restored.tryDequeueReadyForExecution(asSimTimeUs(msToUs(500)))?.requestId).toBe("r3");
    expect(restored.tryDequeueReadyForExecution(asSimTimeUs(msToUs(500)))).toBeNull();
    expect(restored.tryDequeueReadyForExecution(asSimTimeUs(msToUs(1000)))?.requestId).toBe("r4");
  });
});

describe("CircuitBreaker state transitions & generation-aware probe isolation", () => {
  it("transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED and ignores stale outcomes from obsolete generations", () => {
    const cb = new CircuitBreaker({
      enabled: true,
      slidingWindowSize: 4,
      minimumNumberOfCalls: 2,
      failureRateThreshold: 0.5,
      openDurationMs: 1000,
      halfOpenMaxCalls: 2,
      halfOpenSuccessThreshold: 2
    });

    // Gen 1 (CLOSED): dispatch one slow call that will finish late in a later generation
    const staleClosedCall = cb.evaluateDispatch(asSimTimeUs(0));
    expect(staleClosedCall.allowed).toBe(true);
    const call2 = cb.evaluateDispatch(asSimTimeUs(10_000));
    const call3 = cb.evaluateDispatch(asSimTimeUs(20_000));
    expect(call2.allowed && call3.allowed).toBe(true);

    // 2 failures trip CLOSED (gen=1) -> OPEN (gen=2)
    cb.recordOutcome({ ok: false, probeGeneration: call2.allowed ? call2.probeGeneration : 0, canonicalNowUs: asSimTimeUs(30_000) });
    const tripRes = cb.recordOutcome({
      ok: false,
      probeGeneration: call3.allowed ? call3.probeGeneration : 0,
      canonicalNowUs: asSimTimeUs(40_000)
    });
    expect(tripRes.currentState).toBe("OPEN");
    expect(cb.getGeneration()).toBe(2);

    // Zero downstream dispatches allowed while OPEN
    const blocked = cb.evaluateDispatch(asSimTimeUs(msToUs(500)));
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) expect(blocked.failureReason).toBe("CIRCUIT_OPEN_REJECTED");

    // Advance past openDurationMs (40ms + 1000ms = 1040ms) -> HALF_OPEN (gen=3)
    const probe1 = cb.evaluateDispatch(asSimTimeUs(msToUs(1100)));
    expect(probe1.allowed).toBe(true);
    if (probe1.allowed) {
      expect(probe1.state).toBe("HALF_OPEN");
      expect(probe1.isProbe).toBe(true);
      expect(probe1.probeGeneration).toBe(3);
    }

    // Stale CLOSED failure (gen=1) arriving NOW during HALF_OPEN (gen=3) MUST NOT trip HALF_OPEN back to OPEN!
    const staleRes = cb.recordOutcome({
      ok: false,
      probeGeneration: staleClosedCall.allowed ? staleClosedCall.probeGeneration : 0,
      canonicalNowUs: asSimTimeUs(msToUs(1110))
    });
    expect(staleRes.staleIgnored).toBe(true);
    expect(staleRes.staleReason).toBe("OBSOLETE_BREAKER_GENERATION");
    expect(cb.getState()).toBe("HALF_OPEN");
    expect(cb.getStaleOutcomesIgnored()).toBe(1);

    // Second probe fills halfOpenMaxCalls=2; 3rd concurrent request rejected with CIRCUIT_HALF_OPEN_FULL
    const probe2 = cb.evaluateDispatch(asSimTimeUs(msToUs(1120)));
    const excess = cb.evaluateDispatch(asSimTimeUs(msToUs(1125)));
    expect(probe2.allowed).toBe(true);
    expect(excess.allowed).toBe(false);
    if (!excess.allowed) expect(excess.failureReason).toBe("CIRCUIT_HALF_OPEN_FULL");

    // Both HALF_OPEN gen=3 probes succeed -> CLOSED (gen=4)
    cb.recordOutcome({ ok: true, probeGeneration: 3, canonicalNowUs: asSimTimeUs(msToUs(1150)) });
    const closeRes = cb.recordOutcome({ ok: true, probeGeneration: 3, canonicalNowUs: asSimTimeUs(msToUs(1160)) });
    expect(closeRes.currentState).toBe("CLOSED");
    expect(cb.getGeneration()).toBe(4);
  });

  it("supports LOCAL_CLOCK cooldown rescheduling and deterministic 3x snapshot/restore", () => {
    const clock = new LocalClockModel();
    const cb = new CircuitBreaker({
      enabled: true,
      slidingWindowSize: 2,
      minimumNumberOfCalls: 1,
      failureRateThreshold: 0.5,
      openDurationMs: 1000,
      halfOpenMaxCalls: 1,
      cooldownClockMode: "LOCAL_CLOCK"
    });
    const p1 = cb.evaluateDispatch(asSimTimeUs(0), clock);
    expect(p1.allowed).toBe(true);
    cb.recordOutcome({ ok: false, probeGeneration: 1, canonicalNowUs: asSimTimeUs(100_000), localClock: clock });
    expect(cb.getState()).toBe("OPEN");

    // Skew clock forward by +2000ms -> OPEN cooldown immediately expires under LOCAL_CLOCK mode
    clock.applySkew({ offsetMs: 2000 }, asSimTimeUs(200_000));
    const wakeup = cb.recomputeCooldownWakeup(asSimTimeUs(200_000), clock);
    expect(wakeup?.expiredImmediately).toBe(true);

    // Snapshot & 3x restore equivalence
    const snap = cb.snapshot();
    for (let i = 0; i < 3; i += 1) {
      const clone = new CircuitBreaker({
        enabled: true,
        slidingWindowSize: 2,
        minimumNumberOfCalls: 1,
        failureRateThreshold: 0.5,
        openDurationMs: 1000,
        halfOpenMaxCalls: 1
      });
      clone.restore(snap);
      expect(clone.snapshot()).toEqual(snap);
    }
  });

  it("does not treat RATE_LIMITED_429 as success when countRateLimitAsFailure is false in CLOSED or HALF_OPEN", () => {
    const cb = new CircuitBreaker({
      enabled: true,
      slidingWindowSize: 4,
      minimumNumberOfCalls: 2,
      failureRateThreshold: 0.5,
      consecutiveFailureThreshold: 2,
      openDurationMs: 1000,
      halfOpenMaxCalls: 1,
      halfOpenSuccessThreshold: 1,
      countRateLimitAsFailure: false
    });

    // CLOSED: 1 real failure followed by a non-counted 429 must NOT reset consecutiveFailures or dilute window with a fake success
    const c1 = cb.evaluateDispatch(asSimTimeUs(0));
    expect(c1.allowed).toBe(true);
    cb.recordOutcome({ ok: false, probeGeneration: 1, canonicalNowUs: asSimTimeUs(10_000), failureReason: "TIMEOUT" });

    const c429 = cb.evaluateDispatch(asSimTimeUs(20_000));
    expect(c429.allowed).toBe(true);
    const r429Closed = cb.recordOutcome({
      ok: false,
      probeGeneration: 1,
      canonicalNowUs: asSimTimeUs(30_000),
      failureReason: "RATE_LIMITED_429"
    });
    expect(r429Closed.currentState).toBe("CLOSED");

    // Second real failure opens immediately because consecutiveFailures was preserved (1 -> 2)
    const c2 = cb.evaluateDispatch(asSimTimeUs(40_000));
    expect(c2.allowed).toBe(true);
    const opened = cb.recordOutcome({
      ok: false,
      probeGeneration: 1,
      canonicalNowUs: asSimTimeUs(50_000),
      failureReason: "DB_ERROR"
    });
    expect(opened.currentState).toBe("OPEN");

    // HALF_OPEN: a RATE_LIMITED_429 probe must neither transition to CLOSED nor wedge halfOpenCompleted
    const probe429 = cb.evaluateDispatch(asSimTimeUs(msToUs(1051)));
    expect(probe429.allowed).toBe(true);
    expect(probe429.state).toBe("HALF_OPEN");
    const r429HalfOpen = cb.recordOutcome({
      ok: false,
      probeGeneration: cb.getGeneration(),
      canonicalNowUs: asSimTimeUs(msToUs(1060)),
      failureReason: "RATE_LIMITED_429"
    });
    expect(r429HalfOpen.currentState).toBe("HALF_OPEN");

    // A genuine probe can still execute and close the breaker cleanly
    const realProbe = cb.evaluateDispatch(asSimTimeUs(msToUs(1070)));
    expect(realProbe.allowed).toBe(true);
    const closed = cb.recordOutcome({
      ok: true,
      probeGeneration: cb.getGeneration(),
      canonicalNowUs: asSimTimeUs(msToUs(1080))
    });
    expect(closed.currentState).toBe("CLOSED");
  });

  it("returns defensive clones from TokenBucketRateLimiter.peekQueue() (B4-1d)", () => {
    const limiter = new TokenBucketRateLimiter<string>({
      enabled: true,
      bucketCapacity: 1,
      refillRatePerSec: 1,
      exceededPolicy: "QUEUE_UP_TO_CAPACITY",
      maxQueueDepth: 4
    });
    expect(limiter.tryAcquireOrEnqueue(asSimTimeUs(0), "ok", "p1").outcome).toBe("ALLOWED");
    expect(limiter.tryAcquireOrEnqueue(asSimTimeUs(0), "queued-item", "p2").outcome).toBe("QUEUED");

    const peek = limiter.peekQueue();
    expect(peek).toHaveLength(1);
    (peek as unknown[]).pop();
    expect(limiter.peekQueue()).toHaveLength(1);
  });
});
