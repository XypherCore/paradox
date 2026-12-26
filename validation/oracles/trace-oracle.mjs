import { independentCanonicalStringify, independentSha256Hex } from "./digest-oracle.mjs";
import { OUTCOME, makeFinding, makeResult, safeExecuteCheck } from "./outcomes.mjs";

const ORACLE_ID = "trace-oracle";

/**
 * Independently verifies trace contiguity, traceId binding, truncation disclosure,
 * causal parent existence & acyclicity, and virtual-time monotonicity.
 */
export function verifyTraceIntegrity(snapshot) {
  return safeExecuteCheck(ORACLE_ID, "trace-ledger-integrity", true, () => {
    if (!snapshot || typeof snapshot !== "object" || !Array.isArray(snapshot.events)) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "trace-ledger-integrity",
        outcome: OUTCOME.ERROR,
        summary: "Malformed trace snapshot input",
        findings: [makeFinding("INVALID_INPUT", "Expected object with events array")]
      });
    }

    const {
      events,
      nextTraceSeq,
      traceTruncated,
      truncatedCount,
      maxTraceEvents
    } = snapshot;
    const findings = [];

    if (!Number.isSafeInteger(nextTraceSeq) || nextTraceSeq < 1) {
      findings.push(makeFinding("INVALID_NEXT_SEQ", `Invalid nextTraceSeq: ${String(nextTraceSeq)}`));
    }
    if (typeof traceTruncated !== "boolean" || !Number.isSafeInteger(truncatedCount) || truncatedCount < 0) {
      findings.push(makeFinding("INVALID_TRUNCATION_META", "traceTruncated must be boolean and truncatedCount non-negative integer"));
    }
    if (Number.isSafeInteger(maxTraceEvents) && events.length > maxTraceEvents) {
      findings.push(makeFinding("TRACE_BUFFER_OVERFLOW", `events.length (${String(events.length)}) > maxTraceEvents (${String(maxTraceEvents)})`));
    }
    if (traceTruncated === true && truncatedCount === 0) {
      findings.push(makeFinding("INCONSISTENT_TRUNCATION_COUNT", "traceTruncated=true requires truncatedCount > 0"));
    }
    if (traceTruncated === false && truncatedCount > 0) {
      findings.push(makeFinding("UNDISCLOSED_TRUNCATION", `truncatedCount=${String(truncatedCount)} while traceTruncated=false`));
    }

    const expectedTotal = events.length + truncatedCount + 1;
    if (Number.isSafeInteger(nextTraceSeq) && nextTraceSeq !== expectedTotal) {
      findings.push(
        makeFinding(
          "SEQ_ACCOUNTING_MISMATCH",
          `nextTraceSeq=${String(nextTraceSeq)} != events.length(${String(events.length)}) + truncatedCount(${String(truncatedCount)}) + 1`
        )
      );
    }

    const seenSeq = new Set();
    const seenEventIds = new Set();
    let prevSeq = 0;
    let prevTime = -1;

    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (!ev || typeof ev !== "object") {
        findings.push(makeFinding("MALFORMED_TRACE_EVENT", `Event at index ${String(i)} is not an object`));
        continue;
      }
      if (!Number.isSafeInteger(ev.traceSeq) || ev.traceSeq < 1) {
        findings.push(makeFinding("INVALID_TRACE_SEQ", `Invalid traceSeq at index ${String(i)}: ${String(ev.traceSeq)}`));
        continue;
      }
      if (ev.traceId !== `tr-${String(ev.traceSeq)}`) {
        findings.push(makeFinding("TRACE_ID_MISMATCH", `Expected tr-${String(ev.traceSeq)}, got ${String(ev.traceId)}`));
      }
      if (seenSeq.has(ev.traceSeq)) {
        findings.push(makeFinding("DUPLICATE_TRACE_SEQ", `Duplicate traceSeq ${String(ev.traceSeq)}`));
      }
      seenSeq.add(ev.traceSeq);

      if (prevSeq > 0 && ev.traceSeq !== prevSeq + 1) {
        findings.push(makeFinding("NON_CONTIGUOUS_TRACE_SEQ", `Gap/reorder between traceSeq ${String(prevSeq)} and ${String(ev.traceSeq)}`));
      }
      prevSeq = ev.traceSeq;

      if (!Number.isSafeInteger(ev.virtualTimeUs) || ev.virtualTimeUs < 0) {
        findings.push(makeFinding("INVALID_TRACE_TIME", `Invalid virtualTimeUs on tr-${String(ev.traceSeq)}: ${String(ev.virtualTimeUs)}`));
      } else if (ev.virtualTimeUs < prevTime) {
        findings.push(makeFinding("TRACE_TIME_REGRESSION", `tr-${String(ev.traceSeq)} time ${String(ev.virtualTimeUs)} < previous ${String(prevTime)}`));
      } else {
        prevTime = ev.virtualTimeUs;
      }

      if (typeof ev.eventId === "string" && ev.eventId.length > 0) {
        seenEventIds.add(ev.eventId);
      } else {
        findings.push(makeFinding("MISSING_EVENT_ID", `tr-${String(ev.traceSeq)} lacks eventId`));
      }
    }

    // Check causal parent references & detect self-loops / cycles
    const parentEdges = new Map();
    let missingEvictedParents = 0;
    for (const ev of events) {
      if (!ev || ev.causalParentEventId === null || ev.causalParentEventId === undefined) continue;
      if (ev.causalParentEventId === ev.eventId) {
        findings.push(makeFinding("CAUSAL_SELF_LOOP", `tr-${String(ev.traceSeq)} references itself (${ev.eventId}) as causalParentEventId`));
        continue;
      }
      if (!seenEventIds.has(ev.causalParentEventId)) {
        if (traceTruncated) {
          missingEvictedParents += 1;
        } else {
          findings.push(
            makeFinding(
              "DANGLING_CAUSAL_PARENT",
              `tr-${String(ev.traceSeq)} references unknown causalParentEventId "${ev.causalParentEventId}" with traceTruncated=false`
            )
          );
        }
      } else {
        parentEdges.set(ev.eventId, ev.causalParentEventId);
      }
    }

    for (const startId of parentEdges.keys()) {
      const visited = new Set([startId]);
      let cur = parentEdges.get(startId);
      while (cur !== undefined) {
        if (visited.has(cur)) {
          findings.push(makeFinding("CAUSAL_CYCLE_DETECTED", `Causal parent cycle detected involving eventId "${cur}"`));
          break;
        }
        visited.add(cur);
        cur = parentEdges.get(cur);
      }
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "trace-ledger-integrity",
        outcome: OUTCOME.FAIL,
        summary: `Trace integrity failed with ${String(findings.length)} finding(s)`,
        findings,
        metrics: { events: events.length, truncatedCount, missingEvictedParents }
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "trace-ledger-integrity",
      outcome: OUTCOME.PASS,
      summary: `Trace ledger intact (${String(events.length)} events, truncated=${String(traceTruncated)}, evicted=${String(truncatedCount)})`,
      metrics: { events: events.length, truncatedCount, missingEvictedParents }
    });
  });
}

/**
 * Independently verifies restoreAnchor() -> getAnchor() idempotence and stitched segment digests + truncation propagation.
 */
export function verifyAnchorAndSegmentIntegrity({
  anchorBefore,
  anchorAfterImmediateGet,
  segments = [],
  collectedTrace = null
}) {
  return safeExecuteCheck(ORACLE_ID, "trace-anchor-and-segment-integrity", true, () => {
    const findings = [];
    if (anchorBefore && anchorAfterImmediateGet) {
      if (
        anchorBefore.nextTraceSeq !== anchorAfterImmediateGet.nextTraceSeq ||
        anchorBefore.evictedCount !== anchorAfterImmediateGet.evictedCount ||
        anchorBefore.traceTruncated !== anchorAfterImmediateGet.traceTruncated ||
        anchorBefore.tracePrefixDigest !== anchorAfterImmediateGet.tracePrefixDigest
      ) {
        findings.push(
          makeFinding("ANCHOR_RESTORE_NOT_IDEMPOTENT", "getAnchor() immediately after restoreAnchor() mutated anchor fields/digest", {
            before: anchorBefore,
            after: anchorAfterImmediateGet
          })
        );
      }
      if (!/^[0-9a-f]{64}$/.test(anchorAfterImmediateGet.tracePrefixDigest ?? "")) {
        findings.push(makeFinding("INVALID_ANCHOR_DIGEST", "tracePrefixDigest is not a 64-character lowercase SHA-256 hex digest"));
      }
    }

    let anySegTruncated = false;
    let maxSegTruncCount = 0;
    for (const seg of segments) {
      const expectedPayload = independentCanonicalStringify({
        events: seg.events,
        overflowPolicy: seg.overflowPolicy,
        traceTruncated: seg.traceTruncated,
        truncatedCount: seg.truncatedCount
      });
      const expectedDigest = independentSha256Hex(expectedPayload);
      if (seg.eventsDigest !== expectedDigest) {
        findings.push(
          makeFinding("SEGMENT_DIGEST_MISMATCH", `Segment "${seg.segmentId}" eventsDigest mismatch`, {
            segmentId: seg.segmentId,
            actual: seg.eventsDigest,
            expected: expectedDigest
          })
        );
      }
      if (seg.traceTruncated) {
        anySegTruncated = true;
        maxSegTruncCount = Math.max(maxSegTruncCount, seg.truncatedCount ?? 0);
      }
    }

    if (collectedTrace !== null) {
      if (anySegTruncated && collectedTrace.traceTruncated !== true) {
        findings.push(
          makeFinding("DROPPED_ANCESTOR_TRUNCATION", "Stitched trace reported traceTruncated=false despite a truncated source segment")
        );
      }
      if (anySegTruncated && (collectedTrace.truncatedCount ?? 0) < maxSegTruncCount) {
        findings.push(
          makeFinding(
            "UNDERREPORTED_TRUNCATION_COUNT",
            `Stitched trace truncatedCount=${String(collectedTrace.truncatedCount)} < max segment count=${String(maxSegTruncCount)}`
          )
        );
      }
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "trace-anchor-and-segment-integrity",
        outcome: OUTCOME.FAIL,
        summary: `Anchor/segment check failed with ${String(findings.length)} finding(s)`,
        findings
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "trace-anchor-and-segment-integrity",
      outcome: OUTCOME.PASS,
      summary: `Anchor idempotence and ${String(segments.length)} trace segment(s) verified`,
      metrics: { segmentsVerified: segments.length, anySegTruncated }
    });
  });
}
