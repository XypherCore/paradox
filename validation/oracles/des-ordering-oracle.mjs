import { OUTCOME, makeFinding, makeResult, safeExecuteCheck } from "./outcomes.mjs";

const ORACLE_ID = "des-ordering-oracle";
const MAX_VIRTUAL_TIME_US = 86_400_000_000;

export const EXPECTED_PRIORITY_ORDER = Object.freeze({
  SYSTEM_FAULT: 0,
  EXTERNAL_COMMAND: 5,
  LIFECYCLE_HEALTHCHECK: 10,
  NETWORK_DELIVERY: 20,
  COMPONENT_WORK: 30,
  WORKLOAD_ARRIVAL: 40,
  METRICS_SAMPLE: 50
});

/**
 * Verifies discrete-event execution order `(timestampUs, priority, seq)`,
 * virtual-time monotonicity, integer SimTimeUs bounds, and zero-time cycle guard behavior.
 */
export function verifyEventOrdering(events, options = {}) {
  return safeExecuteCheck(ORACLE_ID, "event-total-order-and-clock", true, () => {
    const maxSameTimestampEvents = options.maxSameTimestampEvents ?? 10_000;
    const maxVirtualTimeUs = options.maxVirtualTimeUs ?? MAX_VIRTUAL_TIME_US;

    if (!Array.isArray(events)) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "event-total-order-and-clock",
        outcome: OUTCOME.ERROR,
        summary: "Event history must be an array",
        findings: [makeFinding("INVALID_INPUT", "Expected array of executed event records")]
      });
    }
    if (events.length === 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "event-total-order-and-clock",
        outcome: OUTCOME.INCONCLUSIVE,
        summary: "Zero executed events available to verify ordering",
        findings: [makeFinding("EMPTY_EVENT_STREAM", "Provide at least one executed event")]
      });
    }

    const findings = [];
    const seenSeqs = new Set();
    let prev = null;
    let sameTsCount = 0;
    let maxObservedSameTs = 0;

    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (
        !ev ||
        typeof ev !== "object" ||
        !Number.isSafeInteger(ev.timestampUs) ||
        !Number.isSafeInteger(ev.priority) ||
        !Number.isSafeInteger(ev.seq)
      ) {
        findings.push(makeFinding("MALFORMED_EVENT", `Event at index ${String(i)} lacks integer (timestampUs, priority, seq)`));
        break;
      }

      if (ev.timestampUs < 0 || ev.timestampUs > maxVirtualTimeUs) {
        findings.push(
          makeFinding("VIRTUAL_TIME_OUT_OF_BOUNDS", `Event seq=${String(ev.seq)} timestampUs=${String(ev.timestampUs)} outside [0, ${String(maxVirtualTimeUs)}]`)
        );
      }

      if (ev.seq < 1 || seenSeqs.has(ev.seq)) {
        findings.push(makeFinding("DUPLICATE_OR_INVALID_SEQ", `Event at index ${String(i)} has invalid/duplicate seq=${String(ev.seq)}`));
      }
      seenSeqs.add(ev.seq);

      if (ev.scheduledAtUs !== undefined) {
        if (!Number.isSafeInteger(ev.scheduledAtUs) || ev.timestampUs < ev.scheduledAtUs) {
          findings.push(
            makeFinding("PAST_EVENT_SCHEDULED", `Event seq=${String(ev.seq)} executes at ${String(ev.timestampUs)} before scheduledAtUs=${String(ev.scheduledAtUs)}`)
          );
        }
      }

      if (prev !== null) {
        if (ev.timestampUs < prev.timestampUs) {
          findings.push(
            makeFinding("VIRTUAL_TIME_REGRESSION", `Event seq=${String(ev.seq)} regressed time from ${String(prev.timestampUs)} to ${String(ev.timestampUs)}`)
          );
        } else if (ev.timestampUs === prev.timestampUs) {
          sameTsCount += 1;
          // At equal timestamp, priority is strictly non-decreasing; if priority ties, seq must increase.
          // Note: dynamically enqueued immediate causal events (priority SYSTEM_FAULT/EXTERNAL_COMMAND inserted after prev)
          // only violate ordering when BOTH already existed in the FEL (flagged via `insertedBeforePrevPop === true`).
          const strictQueueCheck = ev.insertedBeforePrevPop !== false;
          if (strictQueueCheck) {
            if (ev.priority < prev.priority) {
              findings.push(
                makeFinding("PRIORITY_ORDER_VIOLATION", `At t=${String(ev.timestampUs)}, seq=${String(ev.seq)} priority=${String(ev.priority)} executed after priority=${String(prev.priority)}`)
              );
            } else if (ev.priority === prev.priority && ev.seq <= prev.seq) {
              findings.push(
                makeFinding("SEQ_ORDER_VIOLATION", `At t=${String(ev.timestampUs)} priority=${String(ev.priority)}, seq=${String(ev.seq)} executed after seq=${String(prev.seq)}`)
              );
            }
          }
        } else {
          sameTsCount = 1;
        }
      } else {
        sameTsCount = 1;
      }

      if (sameTsCount > maxObservedSameTs) {
        maxObservedSameTs = sameTsCount;
      }
      if (sameTsCount > maxSameTimestampEvents) {
        findings.push(
          makeFinding(
            "ZERO_TIME_CYCLE_GUARD_BREACHED",
            `Executed ${String(sameTsCount)} consecutive events at t=${String(ev.timestampUs)} (> limit ${String(maxSameTimestampEvents)})`
          )
        );
      }

      prev = ev;
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "event-total-order-and-clock",
        outcome: OUTCOME.FAIL,
        summary: `Event ordering check detected ${String(findings.length)} violation(s) across ${String(events.length)} events`,
        findings,
        metrics: { eventsChecked: events.length, maxObservedSameTs }
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "event-total-order-and-clock",
      outcome: OUTCOME.PASS,
      summary: `All ${String(events.length)} events satisfied SimTimeUs bounds, monotonicity, (timestampUs, priority, seq) order, and cycle guard`,
      metrics: { eventsChecked: events.length, maxObservedSameTs }
    });
  });
}

/**
 * Verifies a zero-time cycle scenario halted deterministically at the exact configured limit.
 */
export function verifyZeroTimeCycleGuard(report) {
  return safeExecuteCheck(ORACLE_ID, "zero-time-cycle-guard", true, () => {
    if (!report || typeof report !== "object") {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "zero-time-cycle-guard",
        outcome: OUTCOME.ERROR,
        summary: "Missing zero-time cycle guard report",
        findings: [makeFinding("INVALID_INPUT", "Report object required")]
      });
    }
    const findings = [];
    if (report.status !== "ABORTED_LIMIT_EXCEEDED") {
      findings.push(makeFinding("WRONG_TERMINATION_STATUS", `Expected ABORTED_LIMIT_EXCEEDED, got ${String(report.status)}`));
    }
    if (report.deterministic !== true) {
      findings.push(makeFinding("NONDETERMINISTIC_CYCLE_ABORT", "Zero-time cycle guard must report deterministic=true"));
    }
    if (report.errorCode !== "ZERO_TIME_CYCLE_LIMIT_EXCEEDED") {
      findings.push(makeFinding("WRONG_ERROR_CODE", `Expected ZERO_TIME_CYCLE_LIMIT_EXCEEDED, got ${String(report.errorCode)}`));
    }
    if (report.eventsProcessed !== report.maxSameTimestampEvents) {
      findings.push(
        makeFinding(
          "CYCLE_COUNT_MISMATCH",
          `Expected exact halt at ${String(report.maxSameTimestampEvents)} events, observed ${String(report.eventsProcessed)}`
        )
      );
    }
    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "zero-time-cycle-guard",
        outcome: OUTCOME.FAIL,
        summary: "Zero-time cycle guard did not halt deterministically at configured boundary",
        findings
      });
    }
    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "zero-time-cycle-guard",
      outcome: OUTCOME.PASS,
      summary: `Zero-time cycle halted deterministically at exactly ${String(report.eventsProcessed)} events`,
      metrics: { eventsProcessed: report.eventsProcessed }
    });
  });
}
