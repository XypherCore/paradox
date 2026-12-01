import { describe, expect, it } from "vitest";
import {
  EventPriority,
  SimulationEngine,
  asSimTimeUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import { TraceStore, computeStitchedTraceDigest, computeTraceDigest } from "@paradox/trace";
import { MetricsCollector } from "../src/index.js";

class IntegratedNode implements SimulationComponent {
  public readonly id = "sim-node";
  public readonly kind = "integrated";
  private readonly metrics: MetricsCollector;
  private count = 0;
  private pending = 0;

  public constructor(metrics: MetricsCollector) {
    this.metrics = metrics;
  }

  public init(ctx: SimulationContext): void {
    ctx.schedule({
      timestampUs: asSimTimeUs(10_000),
      priority: EventPriority.WORKLOAD_ARRIVAL,
      kind: "GEN",
      targetComponentId: this.id
    });
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === "GEN") {
      this.count += 1;
      this.pending += 1;
      const reqId = `req-${String(this.count)}`;
      this.metrics.recordRequestGenerated(reqId, ctx.virtualTimeUs);
      this.metrics.recordComponentState(this.id, ctx.virtualTimeUs, this.pending, 4, 0);
      ctx.emitTrace({
        type: "REQ_GENERATED",
        componentId: this.id,
        requestId: reqId,
        causalParentEventId: event.causalParentEventId
      });

      const workUs = ctx.getPrng(this.id).nextInt(5_000, 15_000);
      ctx.schedule({
        timestampUs: asSimTimeUs(ctx.virtualTimeUs + workUs),
        priority: EventPriority.COMPONENT_WORK,
        kind: "DONE",
        targetComponentId: this.id,
        payload: { reqId }
      });

      if (this.count < 12) {
        ctx.schedule({
          timestampUs: asSimTimeUs(ctx.virtualTimeUs + 10_000),
          priority: EventPriority.WORKLOAD_ARRIVAL,
          kind: "GEN",
          targetComponentId: this.id
        });
      }
      return;
    }

    if (event.kind === "DONE") {
      const payload = event.payload as { reqId: string };
      this.pending = Math.max(0, this.pending - 1);
      this.metrics.recordRequestCompleted(payload.reqId, ctx.virtualTimeUs);
      this.metrics.recordComponentState(this.id, ctx.virtualTimeUs, this.pending, 4, 0);
      this.metrics.sample(ctx.virtualTimeUs);
      ctx.emitTrace({
        type: "REQ_COMPLETED",
        componentId: this.id,
        requestId: payload.reqId,
        causalParentEventId: event.causalParentEventId
      });
    }
  }

  public snapshot(): unknown {
    return { count: this.count, pending: this.pending };
  }

  public restore(state: unknown): void {
    const s = state as { count: number; pending: number };
    this.count = s.count;
    this.pending = s.pending;
  }

  public getGeneratedRequestsCount(): number {
    return this.count;
  }

  public isIdle(): boolean {
    return this.pending === 0;
  }
}

function setupIntegrated() {
  const trace = new TraceStore();
  const metrics = new MetricsCollector();
  const engine = new SimulationEngine({
    engineVersion: "0.1.0",
    experimentSchemaVersion: "1.0.0",
    masterSeed: "integrated-seed",
    termination: { maxGeneratedRequests: 12, stopWhenIdle: true },
    traceRecorder: trace,
    metricsHook: metrics
  });
  engine.registerComponent(new IntegratedNode(metrics));
  return { engine, trace, metrics };
}

describe("core + trace + metrics integration", () => {
  it("preserves exact metrics, causal trace digest, and snapshot parity across split runs", () => {
    const full = setupIntegrated();
    const outFull = full.engine.runToCompletion();
    const summaryFull = full.metrics.getSummary(outFull.virtualTimeUs);
    expect(summaryFull.generatedRequests).toBe(12);
    expect(summaryFull.completedRequests).toBe(12);
    expect(summaryFull.pendingRequests).toBe(0);

    const split = setupIntegrated();
    split.engine.initialize();
    for (let i = 0; i < 10; i++) {
      split.engine.step();
    }
    const snap = split.engine.snapshot();
    const splitPrefix = split.trace.exportEvents(1, snap.traceAnchor.nextTraceSeq - 1);

    const resumed = setupIntegrated();
    resumed.engine.restore(snap);
    const outResumed = resumed.engine.runToCompletion();

    expect(outResumed.canonicalStateHash).toBe(outFull.canonicalStateHash);
    expect(computeStitchedTraceDigest(splitPrefix, resumed.trace)).toBe(computeTraceDigest(full.trace));
    expect(resumed.metrics.getSummary(outResumed.virtualTimeUs)).toEqual(summaryFull);
  });
});
