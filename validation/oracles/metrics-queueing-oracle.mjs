import { OUTCOME, makeFinding, makeResult, safeExecuteCheck } from "./outcomes.mjs";

const ORACLE_ID = "metrics-queueing-oracle";

function exactNearestRank(sortedAsc, p) {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx] / 1000;
}

/**
 * Verifies exact request conservation, bounds on utilization/availability,
 * D-11 truncated percentile invalidation, exact nearest-rank recomputation when untruncated,
 * and timeSeries stride-decimation disclosure.
 */
export function verifyMetricsAccounting({ summary, rawCompletedLatenciesUs = null, expectedDecimated = null }) {
  return safeExecuteCheck(ORACLE_ID, "request-conservation-and-metrics-honesty", true, () => {
    if (!summary || typeof summary !== "object") {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "request-conservation-and-metrics-honesty",
        outcome: OUTCOME.ERROR,
        summary: "Missing metrics summary object",
        findings: [makeFinding("INVALID_INPUT", "Expected MetricsSnapshot object")]
      });
    }

    const findings = [];
    const {
      generatedRequests,
      completedRequests,
      failedRequests,
      pendingRequests,
      failedByReason = {},
      completedLatency,
      components = {},
      timeSeriesTruncated,
      timeSeriesDecimatedCount
    } = summary;

    if (
      !Number.isSafeInteger(generatedRequests) ||
      !Number.isSafeInteger(completedRequests) ||
      !Number.isSafeInteger(failedRequests) ||
      !Number.isSafeInteger(pendingRequests) ||
      generatedRequests < 0 ||
      completedRequests < 0 ||
      failedRequests < 0 ||
      pendingRequests < 0
    ) {
      findings.push(makeFinding("INVALID_REQUEST_COUNTERS", "Request counters must be non-negative safe integers"));
    } else if (completedRequests + failedRequests + pendingRequests !== generatedRequests) {
      findings.push(
        makeFinding(
          "REQUEST_CONSERVATION_VIOLATION",
          `completed(${String(completedRequests)}) + failed(${String(failedRequests)}) + pending(${String(pendingRequests)}) != generated(${String(generatedRequests)})`
        )
      );
    }

    const reasonSum = Object.values(failedByReason).reduce((acc, v) => acc + v, 0);
    if (reasonSum !== failedRequests) {
      findings.push(
        makeFinding("FAILURE_REASON_SUM_MISMATCH", `sum(failedByReason)=${String(reasonSum)} != failedRequests=${String(failedRequests)}`)
      );
    }

    if (!completedLatency || typeof completedLatency !== "object") {
      findings.push(makeFinding("MISSING_LATENCY_SUMMARY", "completedLatency summary missing"));
    } else {
      if (completedLatency.count !== completedRequests) {
        findings.push(
          makeFinding("LATENCY_COUNT_MISMATCH", `completedLatency.count=${String(completedLatency.count)} != completedRequests=${String(completedRequests)}`)
        );
      }
      if (completedLatency.sampleTruncated === true) {
        if (
          completedLatency.p50Ms !== null ||
          completedLatency.p95Ms !== null ||
          completedLatency.p99Ms !== null ||
          completedLatency.percentilesValid === true
        ) {
          findings.push(
            makeFinding(
              "BIASED_TRUNCATED_PERCENTILES_EXPOSED",
              "Truncated latency summary MUST mark p50Ms/p95Ms/p99Ms null and percentilesValid=false"
            )
          );
        }
      } else if (completedRequests > 0) {
        if (
          completedLatency.minMs !== null &&
          completedLatency.maxMs !== null &&
          completedLatency.minMs > completedLatency.maxMs
        ) {
          findings.push(makeFinding("LATENCY_MIN_GT_MAX", `minMs(${String(completedLatency.minMs)}) > maxMs(${String(completedLatency.maxMs)})`));
        }
        if (Array.isArray(rawCompletedLatenciesUs) && rawCompletedLatenciesUs.length === completedRequests) {
          const sorted = [...rawCompletedLatenciesUs].sort((a, b) => a - b);
          const expP50 = exactNearestRank(sorted, 50);
          const expP95 = exactNearestRank(sorted, 95);
          const expP99 = exactNearestRank(sorted, 99);
          const expMin = sorted[0] / 1000;
          const expMax = sorted[sorted.length - 1] / 1000;
          const expMean = sorted.reduce((a, b) => a + b, 0) / sorted.length / 1000;
          const tol = 1e-6;
          if (
            Math.abs((completedLatency.p50Ms ?? -1) - expP50) > tol ||
            Math.abs((completedLatency.p95Ms ?? -1) - expP95) > tol ||
            Math.abs((completedLatency.p99Ms ?? -1) - expP99) > tol ||
            Math.abs((completedLatency.minMs ?? -1) - expMin) > tol ||
            Math.abs((completedLatency.maxMs ?? -1) - expMax) > tol ||
            Math.abs((completedLatency.meanMs ?? -1) - expMean) > tol
          ) {
            findings.push(
              makeFinding("PERCENTILE_MATH_MISMATCH", "Independent nearest-rank latency stats disagreed with MetricsCollector", {
                expected: { expMin, expMean, expP50, expP95, expP99, expMax },
                actual: completedLatency
              })
            );
          }
        }
      }
    }

    for (const [compId, comp] of Object.entries(components)) {
      if (comp.activeSlots < 0 || comp.queueDepth < 0 || comp.maxQueueDepth < 0 || comp.downtimeMs < 0) {
        findings.push(makeFinding("NEGATIVE_COMPONENT_METRIC", `Component "${compId}" has negative counter`));
      }
      if (!Number.isFinite(comp.utilization) || comp.utilization < 0) {
        findings.push(makeFinding("INVALID_UTILIZATION", `Component "${compId}" utilization=${String(comp.utilization)} invalid`));
      }
      if (!Number.isFinite(comp.availabilityPct) || comp.availabilityPct < 0 || comp.availabilityPct > 1 + 1e-12) {
        findings.push(makeFinding("INVALID_AVAILABILITY", `Component "${compId}" availabilityPct=${String(comp.availabilityPct)} outside [0, 1]`));
      }
    }

    if (expectedDecimated === true && timeSeriesTruncated !== true) {
      findings.push(makeFinding("UNDISCLOSED_TIMESERIES_DECIMATION", "Expected timeSeriesTruncated=true after exceeding maxTimeSeriesPoints"));
    }
    if (timeSeriesTruncated === true && (!Number.isSafeInteger(timeSeriesDecimatedCount) || timeSeriesDecimatedCount <= 0)) {
      findings.push(makeFinding("INVALID_DECIMATION_COUNT", "timeSeriesTruncated=true requires timeSeriesDecimatedCount > 0"));
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "request-conservation-and-metrics-honesty",
        outcome: OUTCOME.FAIL,
        summary: `Metrics conservation/honesty check failed (${String(findings.length)} finding(s))`,
        findings
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "request-conservation-and-metrics-honesty",
      outcome: OUTCOME.PASS,
      summary: `Conservation, latency bounds, truncation honesty, and component metrics passed (gen=${String(generatedRequests)}, comp=${String(completedRequests)}, fail=${String(failedRequests)}, pend=${String(pendingRequests)})`,
      metrics: { generatedRequests, completedRequests, failedRequests, pendingRequests }
    });
  });
}

/**
 * Verifies Poisson inter-arrival mean (within +-3%) and coefficient of variation ([0.95, 1.05]).
 */
export function verifyPoissonArrivals(interArrivalsUs, targetRateRps) {
  return safeExecuteCheck(ORACLE_ID, "poisson-arrival-statistics", true, () => {
    if (!Array.isArray(interArrivalsUs) || interArrivalsUs.length < 20_000) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "poisson-arrival-statistics",
        outcome: OUTCOME.INCONCLUSIVE,
        summary: `Poisson sample size ${String(interArrivalsUs?.length ?? 0)} < pre-registered minimum 20,000`,
        findings: [makeFinding("SAMPLE_TOO_SMALL", "Need >= 20,000 inter-arrival intervals")]
      });
    }
    const expectedMeanUs = 1_000_000 / targetRateRps;
    const n = interArrivalsUs.length;
    const mean = interArrivalsUs.reduce((a, b) => a + b, 0) / n;
    const variance = interArrivalsUs.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1);
    const cv = Math.sqrt(variance) / mean;
    const relErr = Math.abs(mean - expectedMeanUs) / expectedMeanUs;
    const findings = [];
    if (relErr > 0.03) {
      findings.push(makeFinding("POISSON_MEAN_OUT_OF_RANGE", `Mean inter-arrival relErr=${(relErr * 100).toFixed(2)}% > 3%`));
    }
    if (cv < 0.95 || cv > 1.05) {
      findings.push(makeFinding("POISSON_CV_OUT_OF_RANGE", `Inter-arrival CV=${cv.toFixed(4)} outside [0.95, 1.05]`));
    }
    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "poisson-arrival-statistics",
        outcome: OUTCOME.FAIL,
        summary: "Poisson arrival distribution breached pre-registered margins",
        findings,
        metrics: { n, meanUs: Number(mean.toFixed(2)), expectedMeanUs: Number(expectedMeanUs.toFixed(2)), relErr, cv: Number(cv.toFixed(4)) }
      });
    }
    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "poisson-arrival-statistics",
      outcome: OUTCOME.PASS,
      summary: `Poisson arrivals within +-3% mean (err=${(relErr * 100).toFixed(2)}%) and CV=${cv.toFixed(4)}`,
      metrics: { n, meanUs: Number(mean.toFixed(2)), expectedMeanUs: Number(expectedMeanUs.toFixed(2)), cv: Number(cv.toFixed(4)) }
    });
  });
}

/**
 * Verifies Little's Law (L = lambda * W) ONLY when stationarity, rho <= 0.7, zero drops/crashes, and N >= 5,000 hold.
 */
export function verifyLittlesLaw(obs, mandatory = false) {
  return safeExecuteCheck(ORACLE_ID, "littles-law-applicability", mandatory, () => {
    if (!obs || typeof obs !== "object") {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "littles-law-applicability",
        mandatory,
        outcome: OUTCOME.ERROR,
        summary: "Missing Little's Law observation",
        findings: [makeFinding("INVALID_INPUT", "Expected observation object")]
      });
    }
    if (obs.stationary !== true || obs.drops > 0 || obs.crashes > 0 || obs.utilization > 0.7) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "littles-law-applicability",
        mandatory,
        outcome: OUTCOME.NOT_APPLICABLE,
        summary: `Little's Law assumptions unmet (stationary=${String(obs.stationary)}, drops=${String(obs.drops)}, crashes=${String(obs.crashes)}, rho=${String(obs.utilization)})`,
        findings: [makeFinding("ASSUMPTIONS_UNMET", "Queueing law only applied when stationary, rho<=0.7, and zero drops/crashes")]
      });
    }
    if (obs.completedCount < 5_000 || obs.windowSec <= 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "littles-law-applicability",
        mandatory,
        outcome: OUTCOME.INCONCLUSIVE,
        summary: `Sample count ${String(obs.completedCount)} < 5,000`,
        findings: [makeFinding("SAMPLE_TOO_SMALL", "Need >= 5,000 completed requests in steady-state window")]
      });
    }
    const lambdaEff = obs.completedCount / obs.windowSec;
    const expectedL = lambdaEff * obs.meanResponseTimeSec;
    const relErr = Math.abs(obs.observedAvgInSystem - expectedL) / Math.max(1, obs.observedAvgInSystem);
    if (relErr > 0.05) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "littles-law-applicability",
        mandatory,
        outcome: OUTCOME.FAIL,
        summary: `Little's Law relErr=${(relErr * 100).toFixed(2)}% > 5%`,
        findings: [makeFinding("LITTLES_LAW_MISMATCH", `observedL=${obs.observedAvgInSystem.toFixed(4)} vs lambda*W=${expectedL.toFixed(4)}`)],
        metrics: { observedL: obs.observedAvgInSystem, expectedL, relErr }
      });
    }
    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "littles-law-applicability",
      mandatory,
      outcome: OUTCOME.PASS,
      summary: `Little's Law satisfied (L=${obs.observedAvgInSystem.toFixed(3)}, lambda*W=${expectedL.toFixed(3)}, err=${(relErr * 100).toFixed(2)}%)`,
      metrics: { observedL: obs.observedAvgInSystem, expectedL, relErr }
    });
  });
}

/**
 * Verifies deterministic D/D/1 exact latency (+-1 us quantization) and Pollaczek-Khinchine M/D/1
 * formula strictly when service distribution matches model assumptions.
 */
export function verifyQueueingFormula(spec, mandatory = false) {
  return safeExecuteCheck(ORACLE_ID, `queueing-${String(spec?.model ?? "unknown")}`, mandatory, () => {
    if (!spec || typeof spec !== "object") {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "queueing-unknown",
        mandatory,
        outcome: OUTCOME.ERROR,
        summary: "Missing queueing spec",
        findings: [makeFinding("INVALID_INPUT", "Expected queueing specification")]
      });
    }

    if (spec.model === "M/M/1" && spec.serviceDistribution !== "EXPONENTIAL") {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "queueing-M/M/1",
        mandatory,
        outcome: OUTCOME.NOT_APPLICABLE,
        summary: `M/M/1 rejected: implemented service distribution is "${String(spec.serviceDistribution)}" (requires EXPONENTIAL)`,
        findings: [makeFinding("DISTRIBUTION_ASSUMPTION_MISMATCH", "Do not apply M/M/1 to deterministic service times")]
      });
    }

    if (spec.model === "D/D/1") {
      if (
        spec.arrivalPattern !== "constant" ||
        spec.serviceDistribution !== "DETERMINISTIC" ||
        spec.servers !== 1 ||
        spec.jitterUs !== 0 ||
        spec.drops > 0 ||
        spec.lambda >= spec.mu
      ) {
        return makeResult({
          oracleId: ORACLE_ID,
          checkId: "queueing-D/D/1",
          mandatory,
          outcome: OUTCOME.NOT_APPLICABLE,
          summary: "D/D/1 assumptions not satisfied",
          findings: [makeFinding("ASSUMPTIONS_UNMET", "Requires constant arrival, deterministic service, c=1, jitter=0, drops=0, rho<1")]
        });
      }
      if (!Array.isArray(spec.observedLatenciesUs) || spec.observedLatenciesUs.length === 0) {
        return makeResult({
          oracleId: ORACLE_ID,
          checkId: "queueing-D/D/1",
          mandatory,
          outcome: OUTCOME.INCONCLUSIVE,
          summary: "D/D/1 check received zero latency observations",
          findings: [makeFinding("EMPTY_SAMPLE", "Need >= 1 completed request latency observation for D/D/1")]
        });
      }
      const expectedUs = Math.round(spec.expectedLatencyUs);
      const maxDiff = Math.max(...spec.observedLatenciesUs.map((x) => Math.abs(x - expectedUs)));
      if (maxDiff > 1) {
        return makeResult({
          oracleId: ORACLE_ID,
          checkId: "queueing-D/D/1",
          mandatory,
          outcome: OUTCOME.FAIL,
          summary: `D/D/1 exact latency deviated by ${String(maxDiff)}us (> 1us quantization)`,
          findings: [makeFinding("DD1_LATENCY_MISMATCH", `expected=${String(expectedUs)}us, maxDiff=${String(maxDiff)}us`)],
          metrics: { expectedUs, maxDiff }
        });
      }
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "queueing-D/D/1",
        mandatory,
        outcome: OUTCOME.PASS,
        summary: `D/D/1 matched exact latency (${String(expectedUs)}us +-1us) across ${String(spec.observedLatenciesUs.length)} requests`,
        metrics: { expectedUs, maxDiff, count: spec.observedLatenciesUs.length }
      });
    }

    if (spec.model === "M/D/1") {
      const rho = spec.lambda / spec.mu;
      if (
        spec.arrivalPattern !== "poisson" ||
        spec.serviceDistribution !== "DETERMINISTIC" ||
        spec.servers !== 1 ||
        spec.drops > 0 ||
        rho >= 1 ||
        rho > 0.7
      ) {
        return makeResult({
          oracleId: ORACLE_ID,
          checkId: "queueing-M/D/1",
          mandatory,
          outcome: OUTCOME.NOT_APPLICABLE,
          summary: `M/D/1 assumptions unmet (rho=${rho.toFixed(3)})`,
          findings: [makeFinding("ASSUMPTIONS_UNMET", "Requires Poisson arrival, deterministic service, c=1, drops=0, rho<=0.7")]
        });
      }
      if (spec.sampleCount < 10_000) {
        return makeResult({
          oracleId: ORACLE_ID,
          checkId: "queueing-M/D/1",
          mandatory,
          outcome: OUTCOME.INCONCLUSIVE,
          summary: `M/D/1 sample size ${String(spec.sampleCount)} < 10,000`,
          findings: [makeFinding("SAMPLE_TOO_SMALL", "Need >= 10,000 steady-state completed requests")]
        });
      }
      // Pollaczek-Khinchine mean response time in seconds: W = 1/mu + rho / (2 * mu * (1 - rho))
      const expectedW = 1 / spec.mu + rho / (2 * spec.mu * (1 - rho));
      const relErr = Math.abs(spec.observedMeanResponseSec - expectedW) / expectedW;
      if (relErr > 0.1) {
        return makeResult({
          oracleId: ORACLE_ID,
          checkId: "queueing-M/D/1",
          mandatory,
          outcome: OUTCOME.FAIL,
          summary: `M/D/1 relErr=${(relErr * 100).toFixed(2)}% > 10%`,
          findings: [makeFinding("MD1_FORMULA_MISMATCH", `observedW=${spec.observedMeanResponseSec.toFixed(6)}s vs expectedW=${expectedW.toFixed(6)}s`)],
          metrics: { rho, observedW: spec.observedMeanResponseSec, expectedW, relErr }
        });
      }
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "queueing-M/D/1",
        mandatory,
        outcome: OUTCOME.PASS,
        summary: `M/D/1 Pollaczek-Khinchine within +-10% (err=${(relErr * 100).toFixed(2)}%, rho=${rho.toFixed(3)})`,
        metrics: { rho, observedW: spec.observedMeanResponseSec, expectedW, relErr }
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: `queueing-${String(spec.model)}`,
      mandatory,
      outcome: OUTCOME.ERROR,
      summary: `Unsupported queueing model "${String(spec.model)}"`,
      findings: [makeFinding("UNSUPPORTED_MODEL", `Unknown queueing model "${String(spec.model)}"`)]
    });
  });
}
