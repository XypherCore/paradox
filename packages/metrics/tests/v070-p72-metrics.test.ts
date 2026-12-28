import { describe, expect, it } from "vitest";
import { ParadoxError, asSimTimeUs } from "@paradox/core";
import { MetricsCollector } from "../src/index.js";

describe("v0.7.0 P7.2 MetricsCollector integrity (D-11a/b/c/d)", () => {
  it("D-11a: marks full-run percentiles unavailable (null) when latency samples truncate", () => {
    const collector = new MetricsCollector({ maxTrackedRequestLatencies: 3 });
    // Early fast requests (10 ms each)
    for (let i = 1; i <= 3; i += 1) {
      collector.recordRequestGenerated(`r-${String(i)}`, asSimTimeUs(0));
      collector.recordRequestCompleted(`r-${String(i)}`, asSimTimeUs(10_000));
    }
    // Untruncated percentiles are valid and exact
    const before = collector.getSummary(asSimTimeUs(10_000));
    expect(before.completedLatency.sampleTruncated).toBe(false);
    expect(before.completedLatency.percentilesValid).toBe(true);
    expect(before.completedLatency.p95Ms).toBe(10);

    // Late extreme spike (1000 ms) overflows tracked sample cap
    collector.recordRequestGenerated("r-4", asSimTimeUs(20_000));
    collector.recordRequestCompleted("r-4", asSimTimeUs(1_020_000));
    const after = collector.getSummary(asSimTimeUs(1_020_000));
    expect(after.completedLatency.count).toBe(4);
    expect(after.completedLatency.minMs).toBe(10);
    expect(after.completedLatency.maxMs).toBe(1000);
    expect(after.completedLatency.meanMs).toBeCloseTo(257.5, 6);
    expect(after.completedLatency.sampleTruncated).toBe(true);
    expect(after.completedLatency.percentilesValid).toBe(false);
    expect(after.completedLatency.p50Ms).toBeNull();
    expect(after.completedLatency.p95Ms).toBeNull();
    expect(after.completedLatency.p99Ms).toBeNull();
  });

  it("D-11b: rejects non-rewindable historical getSummary(atTimeUs < currentTimeUs)", () => {
    const collector = new MetricsCollector();
    collector.recordRequestGenerated("r-1", asSimTimeUs(10_000));
    collector.recordRequestCompleted("r-1", asSimTimeUs(100_000));
    expect(() => collector.getSummary(asSimTimeUs(50_000))).toThrowError(ParadoxError);
    expect(collector.getSummary(asSimTimeUs(100_000)).completedRequests).toBe(1);
  });

  it("D-11c: discloses timeSeries stride decimation and preserves across snapshot/restore", () => {
    const collector = new MetricsCollector({ maxTimeSeriesPoints: 4 });
    for (let i = 1; i <= 5; i += 1) {
      collector.sample(asSimTimeUs(i * 10_000));
    }
    const summary = collector.getSummary(asSimTimeUs(50_000));
    expect(summary.timeSeriesTruncated).toBe(true);
    expect(summary.timeSeriesDecimatedCount).toBe(2);
    expect(summary.timeSeries.length).toBe(3);

    const restored = new MetricsCollector({ maxTimeSeriesPoints: 4 });
    restored.restore(collector.snapshot());
    expect(restored.getSummary(asSimTimeUs(50_000)).timeSeriesTruncated).toBe(true);
    expect(restored.getSummary(asSimTimeUs(50_000)).timeSeriesDecimatedCount).toBe(2);
  });

  it("D-11d: rejects negative completion latency and validates restore() bounds", () => {
    const collector = new MetricsCollector({ maxTrackedRequestLatencies: 2 });
    collector.recordRequestGenerated("r-1", asSimTimeUs(100_000));
    expect(() => collector.recordRequestCompleted("r-1", asSimTimeUs(50_000))).toThrowError(ParadoxError);

    const validSnap = collector.snapshot();
    expect(() =>
      collector.restore({ ...validSnap, completedLatenciesUs: [1, 2, 3] })
    ).toThrowError(ParadoxError);
    expect(() =>
      collector.restore({ ...validSnap, minLatencyUs: 500, maxLatencyUs: 100 })
    ).toThrowError(ParadoxError);
    expect(() =>
      collector.restore({ ...validSnap, timeSeries: [{ bad: true }] as never })
    ).toThrowError(ParadoxError);
  });
});
