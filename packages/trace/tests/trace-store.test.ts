import { describe, expect, it } from "vitest";
import { ParadoxError, asSimTimeUs } from "@paradox/core";
import {
  TraceStore,
  computeStitchedTraceDigest,
  computeTraceDigest,
  computeTraceEventsDigest,
  createIncrementalTraceDigestRunner
} from "../src/index.js";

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
    expect(copy.getAnchor()).toEqual(trace.getAnchor());

    const postRestoreEvent = {
      eventId: "ev-6",
      seq: 6,
      virtualTimeUs: asSimTimeUs(600),
      type: "STEP",
      componentId: "node-1",
      requestId: "req-6",
      causalParentEventId: null
    };
    trace.record(postRestoreEvent);
    copy.record(postRestoreEvent);
    expect(copy.getAnchor()).toEqual(trace.getAnchor());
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

  it("deep-clones restored events, enforces maxTraceEvents overflow, and stitches anchor segments identically", () => {
    const full = new TraceStore({ maxTraceEvents: 10 });
    for (let i = 1; i <= 5; i++) {
      full.record({
        eventId: `ev-${String(i)}`,
        seq: i,
        virtualTimeUs: asSimTimeUs(i * 100),
        type: "EVENT",
        componentId: "app-1",
        causalParentEventId: null,
        details: { step: i }
      });
    }

    const snap = full.snapshot();
    // Mutate snapshot object in-place — restored copy must stay completely isolated
    const restored = new TraceStore({ maxTraceEvents: 10 });
    restored.restore(snap);
    (snap.events[0]!.details as Record<string, unknown>).step = 999;
    expect(restored.getById("tr-1")?.details?.step).toBe(1);

    // Enforces overflow limit during restore
    const tiny = new TraceStore({ maxTraceEvents: 2, overflowPolicy: "RING_BUFFER" });
    tiny.restore({ ...snap, maxTraceEvents: 2 });
    expect(tiny.size).toBe(2);
    expect(tiny.isTruncated).toBe(true);

    // Anchor continuation + segment stitching matches full digest identically
    const prefix = full.exportEvents(1, 3);
    const delta = new TraceStore({ maxTraceEvents: 10 });
    delta.restoreAnchor({
      nextTraceSeq: 4,
      evictedCount: 0,
      traceTruncated: false,
      tracePrefixDigest: full.getAnchor().tracePrefixDigest
    });
    for (let i = 4; i <= 5; i++) {
      delta.record({
        eventId: `ev-${String(i)}`,
        seq: i,
        virtualTimeUs: asSimTimeUs(i * 100),
        type: "EVENT",
        componentId: "app-1",
        causalParentEventId: null,
        details: { step: i }
      });
    }
    expect(delta.getAll().map((e) => e.traceSeq)).toEqual([4, 5]);
    expect(computeStitchedTraceDigest(prefix, delta)).toBe(computeTraceDigest(full));

    // Sliced IncrementalSha256 trace digest matches synchronous computeTraceEventsDigest identically
    const allEvents = full.getAll();
    const emptyDigest = computeTraceEventsDigest([], "RING_BUFFER", false, 0);
    const emptyRunner = createIncrementalTraceDigestRunner({
      events: [],
      overflowPolicy: "RING_BUFFER",
      traceTruncated: false,
      truncatedCount: 0
    });
    expect(emptyRunner.stepSlice().digest).toBe(emptyDigest);

    const slicedRunner = createIncrementalTraceDigestRunner({
      events: allEvents,
      overflowPolicy: "HALT_ON_LIMIT",
      traceTruncated: true,
      truncatedCount: 2,
      batchCheckSize: 2
    });
    let fakeMs = 0;
    const fakeNow = (): number => {
      fakeMs += 1;
      return fakeMs;
    };
    let sliceCount = 0;
    let sliceRes = slicedRunner.stepSlice(0, fakeNow);
    sliceCount += 1;
    while (!sliceRes.done) {
      sliceRes = slicedRunner.stepSlice(0, fakeNow);
      sliceCount += 1;
    }
    expect(sliceCount).toBe(3);
    expect(sliceRes.digest).toBe(computeTraceEventsDigest(allEvents, "HALT_ON_LIMIT", true, 2));
  });

  it("returns defensive clones from trace query getters so external mutations cannot corrupt stored events (B4-1b)", () => {
    const store = new TraceStore();
    store.record({
      eventId: "ev-mut",
      seq: 1,
      virtualTimeUs: asSimTimeUs(100),
      type: "CLIENT_SEND",
      componentId: "c1",
      requestId: "req-mut",
      causalParentEventId: null,
      details: { nested: "original" }
    });

    const byEvent = store.getBySimEventId("ev-mut");
    (byEvent as unknown[]).push({ forged: true });
    expect(store.getBySimEventId("ev-mut")).toHaveLength(1);

    const reqEvents = store.getRequestTrace("req-mut");
    (reqEvents[0]!.details as Record<string, unknown>).nested = "corrupted";
    expect((store.getRequestTrace("req-mut")[0]!.details as Record<string, unknown>).nested).toBe("original");
  });

  it("enforces tracePrefixDigest hex format, digest-only restore idempotence, and duplicate/out-of-range traceSeq rejection", () => {
    const validHex = "a".repeat(64);
    const ts = new TraceStore({ maxTraceEvents: 10 });
    expect(() =>
      ts.restoreAnchor({
        nextTraceSeq: 5,
        evictedCount: 0,
        traceTruncated: false,
        tracePrefixDigest: "not-hex"
      })
    ).toThrowError(ParadoxError);

    // Digest-only snapshot restore (without inheritedPrefixDigest/mixWords) stays idempotent across getAnchor()
    ts.restore({
      maxTraceEvents: 10,
      overflowPolicy: "RING_BUFFER",
      nextTraceSeq: 2,
      traceTruncated: false,
      truncatedCount: 0,
      tracePrefixDigest: validHex,
      events: [
        {
          traceId: "tr-1",
          traceSeq: 1,
          eventId: "ev-1",
          seq: 1,
          virtualTimeUs: asSimTimeUs(10),
          type: "STEP",
          componentId: "n1",
          causalParentEventId: null
        }
      ]
    });
    expect(ts.getAnchor().tracePrefixDigest).toBe(validHex);

    // Invalid hex tracePrefixDigest rejected
    expect(() =>
      ts.restore({
        maxTraceEvents: 10,
        overflowPolicy: "RING_BUFFER",
        nextTraceSeq: 1,
        traceTruncated: false,
        truncatedCount: 0,
        tracePrefixDigest: "bad-digest",
        events: []
      })
    ).toThrowError(ParadoxError);

    // Duplicate traceSeq rejected
    expect(() =>
      ts.restore({
        maxTraceEvents: 10,
        overflowPolicy: "RING_BUFFER",
        nextTraceSeq: 5,
        traceTruncated: false,
        truncatedCount: 0,
        events: [
          { traceId: "tr-1", traceSeq: 1, eventId: "e1", seq: 1, virtualTimeUs: asSimTimeUs(0), type: "A", componentId: "n", causalParentEventId: null },
          { traceId: "tr-1", traceSeq: 1, eventId: "e2", seq: 2, virtualTimeUs: asSimTimeUs(1), type: "B", componentId: "n", causalParentEventId: null }
        ]
      })
    ).toThrowError(ParadoxError);

    // Out-of-range traceSeq >= nextTraceSeq rejected
    expect(() =>
      ts.restore({
        maxTraceEvents: 10,
        overflowPolicy: "RING_BUFFER",
        nextTraceSeq: 2,
        traceTruncated: false,
        truncatedCount: 0,
        events: [
          { traceId: "tr-2", traceSeq: 2, eventId: "e2", seq: 2, virtualTimeUs: asSimTimeUs(1), type: "B", componentId: "n", causalParentEventId: null }
        ]
      })
    ).toThrowError(ParadoxError);

    // Mismatched traceId vs traceSeq rejected
    expect(() =>
      ts.restore({
        maxTraceEvents: 10,
        overflowPolicy: "RING_BUFFER",
        nextTraceSeq: 5,
        traceTruncated: false,
        truncatedCount: 0,
        events: [
          { traceId: "tr-99", traceSeq: 1, eventId: "e1", seq: 1, virtualTimeUs: asSimTimeUs(1), type: "A", componentId: "n", causalParentEventId: null }
        ]
      })
    ).toThrowError(ParadoxError);
  });
});
