import { describe, expect, it } from "vitest";
import { ParadoxError, asSimTimeUs } from "@paradox/core";
import { TraceStore, computeTraceDigest } from "../src/index.js";

describe("@paradox/trace causal ledger & ring buffer", () => {
  it("indexes multi-record simulation events and reconstructs causal chains", () => {
    const trace = new TraceStore();
    const t1 = trace.record({
      eventId: "ev-1",
      seq: 1,
      virtualTimeUs: asSimTimeUs(100),
      type: "CLIENT_SEND",
      componentId: "client-1",
      requestId: "req-1",
      causalParentEventId: null
    });
    const t2 = trace.record({
      eventId: "ev-2",
      seq: 2,
      virtualTimeUs: asSimTimeUs(200),
      type: "LINK_DELIVER",
      componentId: "link-1",
      requestId: "req-1",
      causalParentEventId: "ev-1"
    });
    const t3 = trace.record({
      eventId: "ev-3",
      seq: 3,
      virtualTimeUs: asSimTimeUs(200),
      type: "SERVER_RECV",
      componentId: "app-1",
      requestId: "req-1",
      causalParentEventId: "ev-2"
    });
    const t4 = trace.record({
      eventId: "ev-3",
      seq: 3,
      virtualTimeUs: asSimTimeUs(200),
      type: "QUEUE_FULL_503",
      componentId: "app-1",
      requestId: "req-1",
      causalParentEventId: "ev-2",
      failureReason: "QUEUE_FULL_503"
    });

    expect(trace.getCausalAncestors(t4.traceId).map((e) => e.traceId)).toEqual([t1.traceId, t2.traceId]);
    expect(trace.getCausalDescendants(t1.traceId).map((e) => e.traceId)).toEqual([
      t2.traceId,
      t3.traceId,
      t4.traceId
    ]);
    expect(trace.getRequestTrace("req-1")).toHaveLength(4);
    expect(trace.query({ failuresOnly: true }).map((e) => e.traceId)).toEqual([t4.traceId]);
    expect(trace.query({ searchText: "link_deliver" }).map((e) => e.traceId)).toEqual([t2.traceId]);
  });

  it("evicts oldest entries under RING_BUFFER policy and preserves snapshot parity", () => {
    const trace = new TraceStore({ maxTraceEvents: 3, overflowPolicy: "RING_BUFFER" });
    for (let i = 1; i <= 5; i++) {
      trace.record({
        eventId: `ev-${String(i)}`,
        seq: i,
        virtualTimeUs: asSimTimeUs(i * 100),
        type: "STEP",
        componentId: "node-1",
        requestId: `req-${String(i)}`,
        causalParentEventId: null
      });
    }

    expect(trace.size).toBe(3);
    expect(trace.isTruncated).toBe(true);
    expect(trace.evictedCount).toBe(2);
    expect(trace.getById("tr-1")).toBeUndefined();
    expect(trace.getRequestTrace("req-1")).toHaveLength(0);
    expect(trace.getAll().map((e) => e.traceId)).toEqual(["tr-3", "tr-4", "tr-5"]);

    const copy = new TraceStore({ maxTraceEvents: 3, overflowPolicy: "RING_BUFFER" });
    copy.restore(trace.snapshot());
    expect(computeTraceDigest(copy)).toBe(computeTraceDigest(trace));
  });

  it("halts with RESOURCE_LIMIT_EXCEEDED under HALT_ON_LIMIT policy", () => {
    const strictTrace = new TraceStore({ maxTraceEvents: 2, overflowPolicy: "HALT_ON_LIMIT" });
    strictTrace.record({
      eventId: "ev-1",
      seq: 1,
      virtualTimeUs: asSimTimeUs(0),
      type: "A",
      componentId: "c",
      causalParentEventId: null
    });
    strictTrace.record({
      eventId: "ev-2",
      seq: 2,
      virtualTimeUs: asSimTimeUs(10),
      type: "B",
      componentId: "c",
      causalParentEventId: null
    });
    expect(() =>
      strictTrace.record({
        eventId: "ev-3",
        seq: 3,
        virtualTimeUs: asSimTimeUs(20),
        type: "C",
        componentId: "c",
        causalParentEventId: null
      })
    ).toThrowError(ParadoxError);
  });
});
