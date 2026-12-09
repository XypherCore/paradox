import { describe, expect, it } from "vitest";
import { Sfc32Prng, asSimTimeUs, deriveStreamSeed, msToUs } from "@paradox/core";
import {
  BoundedIdempotencyCache,
  DiskIoFaultModel,
  LocalClockModel,
  RESILIENCE_LIMIT_CEILINGS,
  ResilienceMonitor,
  RetryBudgetTracker,
  assessAggregateResilienceBudget,
  assertAggregateResilienceBudget,
  computeBackoffDelayUs,
  evaluateRetryDecision,
  validateRetryPolicyConfig
} from "../src/index.js";

describe("RetryPolicyEngine, RetryBudgetTracker & uncertain write safety", () => {
  it("computes deterministic jittered backoffs and enforces O(1) retry budget ratios", () => {
    const seed = deriveStreamSeed("test-seed", "client-1:retry");
    const prngA = new Sfc32Prng(seed);
    const prngB = new Sfc32Prng(seed);

    const delaysA = [1, 2, 3].map((a) =>
      computeBackoffDelayUs({
        backoffStrategy: "EXPONENTIAL",
        baseBackoffUs: msToUs(10),
        maxBackoffUs: msToUs(100),
        jitterMode: "FULL",
        attemptNumber: a,
        prevDelayUs: 10_000,
        prng: prngA
      })
    );
    const delaysB = [1, 2, 3].map((a) =>
      computeBackoffDelayUs({
        backoffStrategy: "EXPONENTIAL",
        baseBackoffUs: msToUs(10),
        maxBackoffUs: msToUs(100),
        jitterMode: "FULL",
        attemptNumber: a,
        prevDelayUs: 10_000,
        prng: prngB
      })
    );
    expect(delaysA).toEqual(delaysB);
    expect(delaysA[0]).toBeLessThanOrEqual(msToUs(10));
    expect(delaysA[1]).toBeLessThanOrEqual(msToUs(20));
    expect(delaysA[2]).toBeLessThanOrEqual(msToUs(40));

    const budget = new RetryBudgetTracker({
      enabled: true,
      windowMs: 1000,
      maxRetryRatio: 0.2,
      minRetriesInWindow: 1
    });
    for (let i = 0; i < 5; i += 1) budget.recordFirstAttempt(asSimTimeUs(msToUs(100)));
    // maxAllowed = 1 + floor(5 * 0.2) = 2 retries
    expect(budget.canRetryAndConsume(asSimTimeUs(msToUs(100)))).toBe(true);
    expect(budget.canRetryAndConsume(asSimTimeUs(msToUs(100)))).toBe(true);
    expect(budget.canRetryAndConsume(asSimTimeUs(msToUs(100)))).toBe(false);
    expect(budget.getSuppressedCount()).toBe(1);

    // Advance window > 1000ms clears sub-buckets cleanly
    expect(budget.getWindowCounts(asSimTimeUs(msToUs(1500))).retryAttempts).toBe(0);
  });

  it("blocks retries on uncertain write timeouts unless explicitly opted in or idempotent", () => {
    const safePolicy = validateRetryPolicyConfig({
      maxAttempts: 3,
      backoffStrategy: "FIXED",
      baseBackoffMs: 10,
      maxBackoffMs: 10,
      jitterMode: "NONE"
    });
    const budget = new RetryBudgetTracker();
    const prng = new Sfc32Prng(deriveStreamSeed("seed", "r"));

    // Non-idempotent write + uncertain timeout -> BLOCKED
    const blocked = evaluateRetryDecision({
      policy: safePolicy,
      budget,
      operation: "WRITE",
      hasIdempotencyKey: false,
      isUncertainOutcomeAfterLocalWrite: true,
      attemptNumber: 1,
      failureReason: "REPL_WRITE_ACK_TIMEOUT",
      logicalDeadlineUs: asSimTimeUs(msToUs(5000)),
      nowUs: asSimTimeUs(msToUs(100)),
      prevDelayUs: 0,
      prng
    });
    expect(blocked.shouldRetry).toBe(false);
    if (!blocked.shouldRetry) {
      expect(blocked.stopReason).toBe("UNCERTAIN_WRITE_OUTCOME_NOT_RETRYABLE");
    }

    // Same write WITH idempotency key -> ALLOWED
    const idempotentRetry = evaluateRetryDecision({
      policy: safePolicy,
      budget,
      operation: "WRITE",
      hasIdempotencyKey: true,
      isUncertainOutcomeAfterLocalWrite: true,
      attemptNumber: 1,
      failureReason: "REPL_WRITE_ACK_TIMEOUT",
      logicalDeadlineUs: asSimTimeUs(msToUs(5000)),
      nowUs: asSimTimeUs(msToUs(100)),
      prevDelayUs: 0,
      prng
    });
    expect(idempotentRetry.shouldRetry).toBe(true);

    // Explicitly opted-in non-idempotent write retry -> ALLOWED when both opt-in flags set
    const optInPolicy = validateRetryPolicyConfig({
      maxAttempts: 3,
      backoffStrategy: "FIXED",
      baseBackoffMs: 10,
      maxBackoffMs: 10,
      jitterMode: "NONE",
      allowNonIdempotentWriteRetries: true,
      retryOnUncertainTimeout: true
    });
    const allowedOptIn = evaluateRetryDecision({
      policy: optInPolicy,
      budget,
      operation: "WRITE",
      hasIdempotencyKey: false,
      isUncertainOutcomeAfterLocalWrite: true,
      attemptNumber: 1,
      failureReason: "REPL_WRITE_ACK_TIMEOUT",
      logicalDeadlineUs: asSimTimeUs(msToUs(5000)),
      nowUs: asSimTimeUs(msToUs(100)),
      prevDelayUs: 0,
      prng
    });
    expect(allowedOptIn.shouldRetry).toBe(true);
  });
});

describe("BoundedIdempotencyCache concurrency, fingerprinting, TTL & crash durability", () => {
  it("coalesces concurrent IN_FLIGHT duplicates, rejects fingerprint mismatches, and differentiates VOLATILE vs PERSISTENT crash", () => {
    const cache = new BoundedIdempotencyCache({
      enabled: true,
      ttlMs: 1000,
      maxEntries: 2,
      inFlightPolicy: "COALESCE_WAITERS",
      durability: "PERSISTENT"
    });

    expect(
      cache.beginOrLookup({
        key: "k1",
        fingerprint: "SET:x=1",
        attemptTag: "req-1#a1",
        localNowUs: 0
      }).status
    ).toBe("ACQUIRED_NEW");

    // Concurrent identical request while IN_FLIGHT gets coalesced (no second mutation!)
    expect(
      cache.beginOrLookup({
        key: "k1",
        fingerprint: "SET:x=1",
        attemptTag: "req-1#a2",
        waiterRequestId: "req-1-dup",
        localNowUs: 5_000
      }).status
    ).toBe("COALESCED_IN_FLIGHT");

    // Different payload reusing same idempotency key fails with IDEMPOTENCY_CONFLICT_409
    const conflict = cache.beginOrLookup({
      key: "k1",
      fingerprint: "SET:x=999",
      attemptTag: "req-bad#a1",
      localNowUs: 6_000
    });
    expect(conflict.status).toBe("FINGERPRINT_CONFLICT");

    // Atomic settlement returns coalesced waiter list & turns subsequent lookups into cached replays
    const waiters = cache.commit("k1", "SET:x=1", { lsn: 42 }, 10_000);
    expect(waiters).toHaveLength(1);
    expect(waiters[0]?.waiterRequestId).toBe("req-1-dup");

    const replay = cache.beginOrLookup({
      key: "k1",
      fingerprint: "SET:x=1",
      attemptTag: "req-1#a3",
      localNowUs: 50_000
    });
    expect(replay.status).toBe("REPLAY_COMMITTED");
    if (replay.status === "REPLAY_COMMITTED") {
      expect(replay.cachedResponse).toEqual({ lsn: 42 });
    }

    // Start in-flight k2, trigger PERSISTENT crash -> k1 stays COMMITTED while k2 lock clears
    cache.beginOrLookup({ key: "k2", fingerprint: "SET:y=2", attemptTag: "req-2#a1", localNowUs: 60_000 });
    const crashRes = cache.onNodeCrash();
    expect(crashRes.clearedCommittedCount).toBe(0);
    expect(
      cache.beginOrLookup({ key: "k1", fingerprint: "SET:x=1", attemptTag: "req-1#a4", localNowUs: 70_000 }).status
    ).toBe("REPLAY_COMMITTED");

    // TTL expiration via localNowUs evicts k1 after 1000ms
    expect(
      cache.beginOrLookup({ key: "k1", fingerprint: "SET:x=1", attemptTag: "req-1#a5", localNowUs: msToUs(1200) }).status
    ).toBe("ACQUIRED_NEW");

    // VOLATILE cache clears everything on crash
    const volatileCache = new BoundedIdempotencyCache({
      enabled: true,
      ttlMs: 1000,
      maxEntries: 4,
      durability: "VOLATILE"
    });
    volatileCache.beginOrLookup({ key: "vk1", fingerprint: "SET:a=1", attemptTag: "t1", localNowUs: 0 });
    volatileCache.commit("vk1", "SET:a=1", { ok: true }, 10);
    expect(volatileCache.onNodeCrash().clearedCommittedCount).toBe(1);
    expect(volatileCache.size()).toBe(0);
  });
});

describe("LocalClockModel, DiskIoFaultModel, ResilienceMonitor & Aggregate Budgets", () => {
  it("handles forward/backward jumps, drift precision, generation precedence, and timer rescheduling", () => {
    const clock = new LocalClockModel();
    expect(clock.nowUs(asSimTimeUs(msToUs(1000)))).toBe(msToUs(1000));

    // Apply skew fault #1: +5000ms + 10,000 ppm (+1% fast drift)
    const t1 = clock.applySkew({ offsetMs: 5000, driftPpm: 10_000 }, asSimTimeUs(msToUs(1000)));
    expect(t1.newLocalUs).toBe(msToUs(6000));
    expect(t1.direction).toBe("FORWARD");

    // After 1000 canonical ms, local advances by 1010 ms -> 7010 ms
    expect(clock.nowUs(asSimTimeUs(msToUs(2000)))).toBe(msToUs(7010));

    // Overlapping skew fault #2 advances generation to 2, superseding fault #1's auto-restore
    const t2 = clock.applySkew({ offsetMs: -2000, driftPpm: 0 }, asSimTimeUs(msToUs(2000)));
    expect(t2.appliedGeneration).toBe(2);
    expect(t2.direction).toBe("BACKWARD");
    expect(clock.restoreFromFault(t1.appliedGeneration, asSimTimeUs(msToUs(3000)))).toMatchObject({
      applied: false,
      reason: "SUPERSEDED"
    });

    // Matching generation restore works cleanly
    expect(clock.restoreFromFault(t2.appliedGeneration, asSimTimeUs(msToUs(3000)))).toMatchObject({
      applied: true,
      reason: "RESTORED",
      newLocalUs: msToUs(3000)
    });

    // Recompute timers accurately under +500ms jump + 20,000 ppm drift
    clock.applySkew({ offsetMs: 500, driftPpm: 20_000 }, asSimTimeUs(msToUs(4000)));
    const resched = clock.recomputeLocalTimers(
      [
        { timerId: "expired-lease", currentEventId: "evt-1", targetLocalUs: msToUs(4200) },
        { timerId: "future-lease", currentEventId: "evt-2", targetLocalUs: msToUs(5520) } // 1020 local ms away at 1.02x = 1000ms -> t=5000ms
      ],
      asSimTimeUs(msToUs(4000))
    );
    expect(resched[0]?.expiredImmediately).toBe(true);
    expect(resched[1]?.expiredImmediately).toBe(false);
    expect(resched[1]?.nextCanonicalFireUs).toBe(msToUs(5000));
  });

  it("enforces disk slow/failure isolation, bounded duplicate audit truncation disclosure, and aggregate budgets", () => {
    const disk = new DiskIoFaultModel();
    const slowGen = disk.applySlowIo({ addedLatencyMs: 25, ioScope: "WRITES_ONLY" });
    expect(disk.evaluateIoOperation("READ")).toEqual({ ok: true, extraDelayUs: 0, slowed: false });
    expect(disk.evaluateIoOperation("WRITE")).toEqual({ ok: true, extraDelayUs: 25_000, slowed: true });

    const failGen = disk.applyFailure("FAIL_WRITES");
    expect(disk.evaluateIoOperation("WRITE")).toEqual({ ok: false, failureReason: "DISK_IO_ERROR" });
    expect(disk.evaluateIoOperation("READ")).toEqual({ ok: true, extraDelayUs: 0, slowed: false });
    expect(disk.recoverFailure(failGen)).toBe(true);
    expect(disk.restoreSlowIo(slowGen)).toBe(true);

    // Bounded duplicate-write audit discloses truncation cleanly
    const monitor = new ResilienceMonitor({ maxAuditWriteKeys: 2 });
    expect(monitor.recordCommittedLogicalMutation("w1").isDuplicateExecution).toBe(false);
    expect(monitor.recordCommittedLogicalMutation("w1").isDuplicateExecution).toBe(true);
    monitor.recordCommittedLogicalMutation("w2");
    monitor.recordCommittedLogicalMutation("w3"); // evicts w1!
    const summary = monitor.getSummary();
    expect(summary.duplicateMutationsExecuted).toBe(1);
    expect(summary.writeAuditTruncated).toBe(true);
    expect(summary.writeAuditEvictedCount).toBe(1);

    // Aggregate multi-node capacity rejection
    const okBudget = assessAggregateResilienceBudget({
      totalMaxQueueDepth: 2_000,
      totalMaxDlqDepth: 1_000,
      totalMaxRateLimiterQueueDepth: 500,
      totalMaxIdempotencyEntries: 4_000
    });
    expect(okBudget.withinBudget).toBe(true);

    expect(() =>
      assertAggregateResilienceBudget({
        totalMaxQueueDepth: RESILIENCE_LIMIT_CEILINGS.maxAggregateQueuedMessages + 1,
        totalMaxDlqDepth: 0,
        totalMaxRateLimiterQueueDepth: 0,
        totalMaxIdempotencyEntries: 0
      })
    ).toThrow(/Aggregate queue capacity/);

    // RetryBudgetTracker rescales bucket progression cleanly across windowMs changes
    const rescaledBudget = new RetryBudgetTracker({
      enabled: true,
      windowMs: 1_000,
      maxRetryRatio: 0.2,
      minRetriesInWindow: 1
    });
    rescaledBudget.recordFirstAttempt(asSimTimeUs(msToUs(1_000)));
    rescaledBudget.updateConfig({
      enabled: true,
      windowMs: 10_000,
      maxRetryRatio: 0.2,
      minRetriesInWindow: 1
    }, asSimTimeUs(msToUs(1_000)));
    expect(rescaledBudget.getWindowCounts(asSimTimeUs(msToUs(5_000))).firstAttempts).toBe(1);
    expect(rescaledBudget.getWindowCounts(asSimTimeUs(msToUs(12_000))).firstAttempts).toBe(0);

    // Rescheduling local clock timers increments clockSkewTimersRescheduled without inflating clockSkewEvents
    monitor.recordClockSkewEvent(0);
    monitor.recordClockSkewTimersRescheduled(3);
    const skewSummary = monitor.getSummary();
    expect(skewSummary.clockSkewEvents).toBe(1);
    expect(skewSummary.clockSkewTimersRescheduled).toBe(3);
  });
});
