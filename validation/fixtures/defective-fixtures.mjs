import { verifyCheckpointAndBranchInvariants } from "../oracles/checkpoint-branch-oracle.mjs";
import { verifyEventOrdering, verifyZeroTimeCycleGuard } from "../oracles/des-ordering-oracle.mjs";
import {
  independentCanonicalStringify,
  independentSha256Hex,
  verifyCanonicalObjectDigest,
  verifyDigestSamples
} from "../oracles/digest-oracle.mjs";
import { verifyFaultsAndResources } from "../oracles/fault-resource-oracle.mjs";
import { OUTCOME, makeResult, rollupResults } from "../oracles/outcomes.mjs";
import { createRefSfc32, verifyPrngBehavior } from "../oracles/prng-oracle.mjs";
import { verifyAnchorAndSegmentIntegrity, verifyTraceIntegrity } from "../oracles/trace-oracle.mjs";

function makeValidSnapshot(engineVersion, bodyOverrides = {}) {
  const body = {
    snapshotFormatVersion: 2,
    engineVersion,
    kernelSnapshot: { runStatus: "PAUSED" },
    branchMutationsApplied: [],
    payload: { v: 1 },
    ...bodyOverrides
  };
  return {
    ...body,
    integrity: {
      algorithm: "SHA-256",
      snapshotDigest: independentSha256Hex(independentCanonicalStringify(body))
    }
  };
}

/**
 * Runs deliberately defective synthetic fixtures against every oracle to prove
 * each oracle detects broken behavior and fails closed rather than emitting false PASS.
 */
export function runDefectiveFixtureSuite() {
  const cases = [
    {
      name: "des-time-regression",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "VIRTUAL_TIME_REGRESSION",
      run: () =>
        verifyEventOrdering([
          { timestampUs: 100, priority: 20, seq: 1 },
          { timestampUs: 99, priority: 20, seq: 2 }
        ])
    },
    {
      name: "des-priority-inversion",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "PRIORITY_ORDER_VIOLATION",
      run: () =>
        verifyEventOrdering([
          { timestampUs: 100, priority: 30, seq: 1 },
          { timestampUs: 100, priority: 20, seq: 2, insertedBeforePrevPop: true }
        ])
    },
    {
      name: "des-seq-inversion",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "SEQ_ORDER_VIOLATION",
      run: () =>
        verifyEventOrdering([
          { timestampUs: 100, priority: 20, seq: 5 },
          { timestampUs: 100, priority: 20, seq: 4, insertedBeforePrevPop: true }
        ])
    },
    {
      name: "des-cycle-guard-breach",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "ZERO_TIME_CYCLE_GUARD_BREACHED",
      run: () =>
        verifyEventOrdering(
          [
            { timestampUs: 50, priority: 30, seq: 1 },
            { timestampUs: 50, priority: 30, seq: 2 },
            { timestampUs: 50, priority: 30, seq: 3 }
          ],
          { maxSameTimestampEvents: 2 }
        )
    },
    {
      name: "des-cycle-guard-wrong-status",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "WRONG_TERMINATION_STATUS",
      run: () =>
        verifyZeroTimeCycleGuard({
          status: "ABORTED_SAFETY_TIMEOUT",
          deterministic: false,
          errorCode: "ZERO_TIME_CYCLE_LIMIT_EXCEEDED",
          eventsProcessed: 10,
          maxSameTimestampEvents: 10
        })
    },
    {
      name: "prng-corrupted-draw",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "PRNG_SEQUENCE_DIVERGENCE",
      run: () => {
        const ref = createRefSfc32("seed-x", "stream-a");
        const draws = [ref.nextUint32(), ref.nextUint32() ^ 1];
        return verifyPrngBehavior({ masterSeed: "seed-x", streamKey: "stream-a", observedUint32: draws });
      }
    },
    {
      name: "prng-isolation-breach",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "STREAM_ISOLATION_BREACH",
      run: () => {
        const ref = createRefSfc32("seed-x", "stream-a");
        const draws = [ref.nextUint32(), ref.nextUint32()];
        return verifyPrngBehavior({
          masterSeed: "seed-x",
          streamKey: "stream-a",
          observedUint32: draws,
          isolatedBaselineUint32: draws,
          isolatedAfterPerturbUint32: [draws[0], draws[1] + 1]
        });
      }
    },
    {
      name: "prng-biased-uniformity",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "UNIFORMITY_CHI_SQUARE_FAIL",
      run: () => {
        const ref = createRefSfc32("seed-x", "stream-a");
        const draws = [ref.nextUint32()];
        return verifyPrngBehavior({
          masterSeed: "seed-x",
          streamKey: "stream-a",
          observedUint32: draws,
          uniformityFloats: new Array(2_000).fill(0.05)
        });
      }
    },
    {
      name: "prng-small-sample-inconclusive",
      expectedOutcome: OUTCOME.INCONCLUSIVE,
      expectedCode: "SAMPLE_TOO_SMALL",
      run: () => {
        const ref = createRefSfc32("seed-x", "stream-a");
        return verifyPrngBehavior({
          masterSeed: "seed-x",
          streamKey: "stream-a",
          observedUint32: [ref.nextUint32()],
          uniformityFloats: [0.1, 0.2]
        });
      }
    },
    {
      name: "digest-wtf8-unpaired-surrogate-mismatch",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "DIGEST_MISMATCH",
      run: () =>
        verifyDigestSamples([
          {
            label: "wtf8-lone-high",
            input: "\uD800",
            // Known wrong WTF-8 SHA-256 of [0xED, 0xA0, 0x80]
            actualDigest: independentSha256Hex(new Uint8Array([0xed, 0xa0, 0x80]))
          }
        ])
    },
    {
      name: "digest-canonical-key-order-mismatch",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "CANONICAL_STRING_MISMATCH",
      run: () =>
        verifyCanonicalObjectDigest(
          "unsorted-obj",
          { b: 1, a: 2 },
          '{"b":1,"a":2}',
          independentSha256Hex('{"b":1,"a":2}')
        )
    },
    {
      name: "trace-dangling-causal-parent-untruncated",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "DANGLING_CAUSAL_PARENT",
      run: () =>
        verifyTraceIntegrity({
          nextTraceSeq: 2,
          traceTruncated: false,
          truncatedCount: 0,
          maxTraceEvents: 10,
          events: [
            {
              traceId: "tr-1",
              traceSeq: 1,
              eventId: "ev-1",
              virtualTimeUs: 10,
              causalParentEventId: "ev-missing"
            }
          ]
        })
    },
    {
      name: "trace-causal-cycle",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "CAUSAL_CYCLE_DETECTED",
      run: () =>
        verifyTraceIntegrity({
          nextTraceSeq: 3,
          traceTruncated: false,
          truncatedCount: 0,
          maxTraceEvents: 10,
          events: [
            { traceId: "tr-1", traceSeq: 1, eventId: "a", virtualTimeUs: 1, causalParentEventId: "b" },
            { traceId: "tr-2", traceSeq: 2, eventId: "b", virtualTimeUs: 2, causalParentEventId: "a" }
          ]
        })
    },
    {
      name: "trace-undisclosed-truncation",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "UNDISCLOSED_TRUNCATION",
      run: () =>
        verifyTraceIntegrity({
          nextTraceSeq: 3,
          traceTruncated: false,
          truncatedCount: 2,
          maxTraceEvents: 10,
          events: []
        })
    },
    {
      name: "trace-anchor-not-idempotent",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "ANCHOR_RESTORE_NOT_IDEMPOTENT",
      run: () =>
        verifyAnchorAndSegmentIntegrity({
          anchorBefore: { nextTraceSeq: 5, evictedCount: 0, traceTruncated: false, tracePrefixDigest: "a".repeat(64) },
          anchorAfterImmediateGet: { nextTraceSeq: 5, evictedCount: 0, traceTruncated: false, tracePrefixDigest: "b".repeat(64) }
        })
    },
    {
      name: "trace-dropped-ancestor-truncation",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "DROPPED_ANCESTOR_TRUNCATION",
      run: () => {
        const segEvents = [];
        const digest = independentSha256Hex(
          independentCanonicalStringify({
            events: segEvents,
            overflowPolicy: "RING_BUFFER",
            traceTruncated: true,
            truncatedCount: 4
          })
        );
        return verifyAnchorAndSegmentIntegrity({
          segments: [
            {
              segmentId: "seg-1",
              events: segEvents,
              overflowPolicy: "RING_BUFFER",
              traceTruncated: true,
              truncatedCount: 4,
              eventsDigest: digest
            }
          ],
          collectedTrace: { traceTruncated: false, truncatedCount: 0 }
        });
      }
    },
    {
      name: "fault-wrong-direction-expansion",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "DIRECTIONAL_FAULT_MISMATCH",
      run: () =>
        verifyFaultsAndResources({
          links: [{ id: "l1" }],
          faults: [{ id: "f1", type: "LINK_DISCONNECT", targetId: "l1", direction: "FORWARD" }],
          directionObservations: [{ faultId: "f1", declaredDirection: "FORWARD", affectedDirections: ["FORWARD", "REVERSE"] }]
        })
    },
    {
      name: "fault-superseded-autorestore",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "SUPERSEDED_AUTO_RESTORE_APPLIED",
      run: () =>
        verifyFaultsAndResources({
          autoRestoreEvents: [{ faultId: "f-old", superseded: true, applied: true }]
        })
    },
    {
      name: "fault-resource-ceiling-exceeded",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "RESOURCE_CEILING_EXCEEDED",
      run: () =>
        verifyFaultsAndResources({
          limits: { maxPendingEvents: 10 },
          observedUsage: { maxPendingEventsSeen: 11 }
        })
    },
    {
      name: "ckpt-tampered-digest",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "SNAPSHOT_INTEGRITY_MISMATCH",
      run: () => {
        const snap = makeValidSnapshot("0.7.0");
        const tampered = { ...snap, payload: { v: 2 } };
        return verifyCheckpointAndBranchInvariants({
          expectedEngineVersion: "0.7.0",
          checkpoints: [{ checkpointId: "c1", snapshot: tampered }]
        });
      }
    },
    {
      name: "ckpt-aborted-capture-forbidden",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "FORBIDDEN_ABORTED_CHECKPOINT",
      run: () =>
        verifyCheckpointAndBranchInvariants({
          expectedEngineVersion: "0.7.0",
          checkpoints: [{ checkpointId: "c1", snapshot: makeValidSnapshot("0.7.0", { kernelSnapshot: { runStatus: "ABORTED_USER_CANCEL" } }) }]
        })
    },
    {
      name: "ckpt-digest-conflated-with-canonical-hash",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "DIGEST_CONFLATION",
      run: () => {
        const snap = makeValidSnapshot("0.7.0");
        return verifyCheckpointAndBranchInvariants({
          expectedEngineVersion: "0.7.0",
          canonicalStateHash: snap.integrity.snapshotDigest,
          checkpoints: [{ checkpointId: "c1", snapshot: snap }]
        });
      }
    },
    {
      name: "branch-missing-grandparent-mutation",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "ANCESTRY_MUTATIONS_MISMATCH",
      run: () => {
        const m1 = { seq: 1, kind: "UPDATE_NODE_CAPACITY" };
        const m2 = { seq: 2, kind: "UPDATE_LINK_PARAMS" };
        const cHead = makeValidSnapshot("0.7.0", { branchMutationsApplied: [m2] });
        return verifyCheckpointAndBranchInvariants({
          expectedEngineVersion: "0.7.0",
          checkpoints: [{ checkpointId: "c-head", snapshot: cHead }],
          branches: [
            { branchId: "trunk", parentBranchId: null, forkCheckpointId: null, appliedMutations: [] },
            { branchId: "b1", parentBranchId: "trunk", forkCheckpointId: null, appliedMutations: [m1] },
            { branchId: "b2", parentBranchId: "b1", forkCheckpointId: null, headCheckpointId: "c-head", appliedMutations: [m2] }
          ]
        });
      }
    },
    {
      name: "branch-parent-immutability-broken",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "PARENT_CHECKPOINT_MUTATED",
      run: () =>
        verifyCheckpointAndBranchInvariants({
          expectedEngineVersion: "0.7.0",
          checkpoints: [{ checkpointId: "c1", snapshot: makeValidSnapshot("0.7.0") }],
          parentImmutabilityChecks: [{ checkpointId: "c1", digestBefore: "1".repeat(64), digestAfter: "2".repeat(64) }]
        })
    },
    {
      name: "rollup-mandatory-inconclusive-fails-closed",
      expectedOutcome: OUTCOME.INCONCLUSIVE,
      expectedCode: "MANDATORY_FAIL_CLOSED",
      run: () => {
        const r = rollupResults([
          makeResult({ oracleId: "t", checkId: "opt-na", mandatory: false, outcome: OUTCOME.NOT_APPLICABLE, summary: "n/a" }),
          makeResult({ oracleId: "t", checkId: "req-inc", mandatory: true, outcome: OUTCOME.INCONCLUSIVE, summary: "missing" })
        ]);
        if (r.allMandatoryPassed !== false || r.outcome !== OUTCOME.INCONCLUSIVE) {
          throw new Error("Rollup failed to fail closed on mandatory INCONCLUSIVE");
        }
        return makeResult({
          oracleId: "rollup",
          checkId: "mandatory-fail-closed",
          mandatory: true,
          outcome: OUTCOME.INCONCLUSIVE,
          summary: "Confirmed mandatory INCONCLUSIVE fails closed",
          findings: [{ code: "MANDATORY_FAIL_CLOSED", message: "allMandatoryPassed=false verified" }]
        });
      }
    },
    {
      name: "rollup-error-beats-fail",
      expectedOutcome: OUTCOME.ERROR,
      expectedCode: "ORACLE_EXCEPTION",
      run: () =>
        verifyEventOrdering("not-an-array")
    }
  ];

  const results = [];
  for (const c of cases) {
    const res = c.run();
    const codeMatched =
      c.expectedCode === "ORACLE_EXCEPTION"
        ? res.outcome === OUTCOME.ERROR
        : res.findings.some((f) => f.code === c.expectedCode);
    const detected = res.outcome === c.expectedOutcome && res.passed === false && codeMatched;
    results.push({
      name: c.name,
      expectedOutcome: c.expectedOutcome,
      actualOutcome: res.outcome,
      expectedCode: c.expectedCode,
      detected,
      findingsCount: res.findings.length
    });
  }

  return {
    totalFixtures: results.length,
    detectedCount: results.filter((r) => r.detected).length,
    allDetected: results.every((r) => r.detected),
    results
  };
}
