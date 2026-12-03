import { describe, expect, it } from "vitest";
import { asSimTimeUs } from "@paradox/core";
import { METRIC_DEFINITIONS, MetricsCollector } from "../src/index.js";

describe("@paradox/metrics collector", () => {
  it("maintains request conservation invariant and excludes pending/failed requests from completion latencies", () => {
    const collector = new MetricsCollector({ windowUs: asSimTimeUs(1_000_000) });

    collector.recordRequestGenerated("req-1", asSimTimeUs(100_000));
    collector.recordRequestGenerated("req-2", asSimTimeUs(200_000));
    collector.recordRequestGenerated("req-3", asSimTimeUs(300_000));
    collector.recordRequestGenerated("req-4", asSimTimeUs(1_500_000));

    // req-1 completes in 10ms, req-2 fails timeout, req-3 completes in 30ms, req-4 remains pending
    expect(collector.recordRequestCompleted("req-1", asSimTimeUs(110_000))).toBe(true);
    expect(collector.recordRequestFailed("req-2", asSimTimeUs(700_000), "FAILED_TIMEOUT")).toBe(true);
    expect(collector.recordRequestCompleted("req-3", asSimTimeUs(330_000))).toBe(true);
    // Late completion after timeout ignored
    expect(collector.recordRequestCompleted("req-2", asSimTimeUs(800_000))).toBe(false);

    const summary = collector.getSummary(asSimTimeUs(1_600_000));
    expect(summary.generatedRequests).toBe(4);
    expect(summary.completedRequests).toBe(2);
    expect(summary.failedRequests).toBe(1);
    expect(summary.pendingRequests).toBe(1);
    expect(summary.completedRequests + summary.failedRequests + summary.pendingRequests).toBe(
      summary.generatedRequests
    );
    expect(summary.failedByReason).toEqual({ FAILED_TIMEOUT: 1 });
    expect(summary.completedLatency.minMs).toBe(10);
    expect(summary.completedLatency.maxMs).toBe(30);
    expect(summary.completedLatency.meanMs).toBe(20);
    // Window (600_000us, 1_600_000us] contains only req-2 (failed) and zero completed
    expect(summary.windowCompletedRps).toBe(0);
    expect(summary.windowFailedRps).toBe(1);
    expect(METRIC_DEFINITIONS.length).toBeGreaterThanOrEqual(7);
  });

  it("integrates time-weighted component utilization exactly and restores snapshots cleanly", () => {
    const collector = new MetricsCollector();
    // 0 -> 1000ms: 1/2 slots busy (50%)
    collector.recordComponentState("app-1", asSimTimeUs(0), 1, 2, 0);
    // 1000ms -> 2000ms: 2/2 slots busy (100%)
    collector.recordComponentState("app-1", asSimTimeUs(1_000_000), 2, 2, 3);
    collector.sample(asSimTimeUs(2_000_000));

    const summary = collector.getSummary(asSimTimeUs(2_000_000));
    expect(summary.components["app-1"]?.utilization).toBeCloseTo(0.75, 6);
    expect(summary.components["app-1"]?.maxQueueDepth).toBe(3);
    expect(summary.components["app-1"]?.availability).toBe("HEALTHY");
    expect(summary.components["app-1"]?.availabilityPct).toBe(1);

    const restored = new MetricsCollector();
    restored.restore(collector.snapshot());
    expect(restored.getSummary(asSimTimeUs(2_000_000))).toEqual(summary);
  });

  it("tracks node downtimeUs, availabilityPct, and frozen removal bounds deterministically", () => {
    const collector = new MetricsCollector();
    collector.recordComponentAvailability("app-1", asSimTimeUs(0), "HEALTHY");
    collector.recordComponentState("app-1", asSimTimeUs(0), 1, 2, 0);
    // Crash from 1000ms to 1500ms (500ms down out of 2000ms => 75% availability)
    collector.recordComponentAvailability("app-1", asSimTimeUs(1_000_000), "CRASHED");
    collector.recordComponentState("app-1", asSimTimeUs(1_000_000), 0, 2, 0);
    collector.recordComponentAvailability("app-1", asSimTimeUs(1_500_000), "HEALTHY");

    const summary = collector.getSummary(asSimTimeUs(2_000_000));
    expect(summary.components["app-1"]?.downtimeMs).toBe(500);
    expect(summary.components["app-1"]?.availabilityPct).toBeCloseTo(0.75, 6);

    // Removing component at 2000ms freezes integration cleanly when observed later at 4000ms
    collector.markComponentRemoved("app-1", asSimTimeUs(2_000_000));
    const afterRemoval = collector.getSummary(asSimTimeUs(4_000_000));
    expect(afterRemoval.components["app-1"]?.availability).toBe("REMOVED");
    expect(afterRemoval.components["app-1"]?.downtimeMs).toBe(500);
    expect(afterRemoval.components["app-1"]?.availabilityPct).toBeCloseTo(0.75, 6);

    // Pure getSummary() must never mutate internal collector snapshot state
    const beforeSnap = collector.snapshot();
    collector.getSummary(asSimTimeUs(10_000_000));
    expect(collector.snapshot()).toEqual(beforeSnap);
  });
});
