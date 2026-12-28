import { describe, expect, it } from "vitest";
import { evaluateAssertions } from "../src/index.js";

describe("v0.7.0 P7.2 truncated percentile assertion honesty (D-11a)", () => {
  it("returns INCONCLUSIVE for required percentile assertions when sampleTruncated=true", () => {
    const fakeRun = {
      complete: true,
      canonicalStateHash: "a".repeat(64),
      termination: {
        status: "COMPLETED_BY_CONDITION" as const,
        deterministic: true,
        virtualTimeUs: 100_000,
        eventsProcessed: 12
      },
      traceDigest: {
        digest: "b".repeat(64),
        traceEventCount: 0,
        traceTruncated: false,
        traceEvictedCount: 0
      },
      metrics: {
        atTimeUs: 100_000,
        windowUs: 1_000_000,
        generatedRequests: 4,
        completedRequests: 4,
        failedRequests: 0,
        pendingRequests: 0,
        failedByReason: {},
        cumulativeThroughputRps: 40,
        windowCompletedRps: 40,
        windowFailedRps: 0,
        completedLatency: {
          count: 4,
          minMs: 10,
          meanMs: 257.5,
          p50Ms: null,
          p95Ms: null,
          p99Ms: null,
          maxMs: 1000,
          sampleTruncated: true,
          percentilesValid: false
        },
        components: {},
        timeSeries: []
      },
      replicationSummary: null,
      replicationMaxLagEntries: null,
      consensusReports: []
    };

    const report = evaluateAssertions(fakeRun, [
      { id: "p50", target: { kind: "METRIC", metric: "latencyP50Ms" }, when: { op: "lte", value: 50 } },
      { id: "p95", target: { kind: "METRIC", metric: "latencyP95Ms" }, when: { op: "lte", value: 50 } },
      { id: "p99", target: { kind: "METRIC", metric: "latencyP99Ms" }, when: { op: "lte", value: 50 } },
      { id: "mean", target: { kind: "METRIC", metric: "latencyMeanMs" }, when: { op: "lte", value: 300 } }
    ]);

    expect(report.allPassed).toBe(false);
    expect(report.rollupOutcome).toBe("INCONCLUSIVE");
    expect(report.evaluations.find((e) => e.id === "p50")?.outcome).toBe("INCONCLUSIVE");
    expect(report.evaluations.find((e) => e.id === "p95")?.reasonCode).toBe("LATENCY_SAMPLE_TRUNCATED");
    expect(report.evaluations.find((e) => e.id === "p99")?.outcome).toBe("INCONCLUSIVE");
    // Exact full-run mean remains valid even when percentile samples truncate
    expect(report.evaluations.find((e) => e.id === "mean")?.outcome).toBe("PASS");
  });
});
