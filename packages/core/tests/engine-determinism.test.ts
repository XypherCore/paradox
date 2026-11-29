import { describe, expect, it } from "vitest";
import {
  EventPriority,
  ParadoxError,
  SimulationEngine,
  asSimTimeUs,
  canonicalStringify,
  sha256Hex,
  type MetricsHook,
  type RecordedCommand,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent,
  type TraceEventInput,
  type TraceRecorder
} from "../src/index.js";

class LocalTraceRecorder implements TraceRecorder {
  public entries: TraceEventInput[] = [];
  public record(entry: TraceEventInput): void {
    this.entries.push(entry);
  }
  public snapshot(): unknown {
    return [...this.entries];
  }
  public restore(state: unknown): void {
    this.entries = [...(state as TraceEventInput[])];
  }
  public digest(): string {
    return sha256Hex(canonicalStringify(this.entries));
  }
}

class LocalMetricsHook implements MetricsHook {
  public samples: number[] = [];
  public sample(atTimeUs: ReturnType<typeof asSimTimeUs>): void {
    this.samples.push(atTimeUs);
  }
  public snapshot(): unknown {
    return [...this.samples];
  }
  public restore(state: unknown): void {
    this.samples = [...(state as number[])];
  }
}

class MockPipelineNode implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "mock_pipeline";
  private generated = 0;
  private active = 0;
  private faulted = false;

  public constructor(id: string) {
    this.id = id;
  }

  public init(ctx: SimulationContext): void {
    ctx.schedule({
      timestampUs: asSimTimeUs(1_000),
      priority: EventPriority.WORKLOAD_ARRIVAL,
      kind: "ARRIVAL",
      targetComponentId: this.id,
      payload: { idx: 1 }
    });
    ctx.schedule({
      timestampUs: asSimTimeUs(500),
      priority: EventPriority.LIFECYCLE_HEALTHCHECK,
      kind: "PROBE",
      targetComponentId: this.id
    });
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === "PROBE") {
      if (this.generated < 10) {
        ctx.schedule({
          timestampUs: asSimTimeUs(ctx.virtualTimeUs + 1_000),
          priority: EventPriority.LIFECYCLE_HEALTHCHECK,
          kind: "PROBE",
          targetComponentId: this.id
        });
      }
      return;
    }

    if (event.kind === "ARRIVAL") {
      this.generated += 1;
      const reqId = `req-${String(this.generated)}`;
      const delayUs = ctx.getPrng(this.id).nextInt(200, 900);
      this.active += 1;
      ctx.emitTrace({
        type: "REQ_START",
        componentId: this.id,
        requestId: reqId,
        causalParentEventId: event.causalParentEventId,
        stateAfter: { faulted: this.faulted, active: this.active }
      });

      if (!this.faulted) {
        ctx.schedule({
          timestampUs: asSimTimeUs(ctx.virtualTimeUs + delayUs),
          priority: EventPriority.COMPONENT_WORK,
          kind: "FINISH",
          targetComponentId: this.id,
          payload: { reqId }
        });
      } else {
        this.active -= 1;
        ctx.emitTrace({
          type: "REQ_DROPPED",
          componentId: this.id,
          requestId: reqId,
          causalParentEventId: event.eventId,
          failureReason: "NODE_CRASHED_DROP"
        });
      }

      if (this.generated < 10) {
        ctx.schedule({
          timestampUs: asSimTimeUs(ctx.virtualTimeUs + 1_000),
          priority: EventPriority.WORKLOAD_ARRIVAL,
          kind: "ARRIVAL",
          targetComponentId: this.id
        });
      }
      return;
    }

    if (event.kind === "FINISH") {
      this.active = Math.max(0, this.active - 1);
      const payload = event.payload as { reqId: string };
      ctx.emitTrace({
        type: "REQ_DONE",
        componentId: this.id,
        requestId: payload.reqId,
        causalParentEventId: event.causalParentEventId,
        stateAfter: { active: this.active }
      });
    }
  }

  public onExternalCommand(command: RecordedCommand, ctx: SimulationContext): void {
    this.faulted = command.action.kind === "CRASH";
    ctx.emitTrace({
      type: "FAULT_APPLIED",
      componentId: this.id,
      causalParentEventId: null,
      stateAfter: { faulted: this.faulted }
    });
  }

  public snapshot(): unknown {
    return { generated: this.generated, active: this.active, faulted: this.faulted };
  }

  public restore(state: unknown): void {
    const s = state as { generated: number; active: number; faulted: boolean };
    this.generated = s.generated;
    this.active = s.active;
    this.faulted = s.faulted;
  }

  public getGeneratedRequestsCount(): number {
    return this.generated;
  }

  public isIdle(): boolean {
    return this.active === 0;
  }
}

function buildEngine(recordedCommands: readonly RecordedCommand[] = []): {
  engine: SimulationEngine;
  trace: LocalTraceRecorder;
} {
  const trace = new LocalTraceRecorder();
  const metrics = new LocalMetricsHook();
  const engine = new SimulationEngine({
    engineVersion: "0.1.0",
    experimentSchemaVersion: "1.0.0",
    masterSeed: "determinism-seed",
    termination: {
      maxGeneratedRequests: 10,
      stopWhenIdle: true
    },
    recordedCommands,
    traceRecorder: trace,
    metricsHook: metrics
  });
  engine.registerComponent(new MockPipelineNode("pipeline-1"));
  return { engine, trace };
}

describe("SimulationEngine determinism, cycle guard, commands & snapshots", () => {
  it("produces identical canonical state and trace hashes across continuous, step, and snapshot-restore runs", () => {
    const runA = buildEngine();
    const outA = runA.engine.runToCompletion();
    expect(outA.status).toBe("COMPLETED_BY_CONDITION");

    const runB = buildEngine();
    const outB = runB.engine.runToCompletion();
    expect(outB.canonicalStateHash).toBe(outA.canonicalStateHash);
    expect(runB.trace.digest()).toBe(runA.trace.digest());

    // Step-by-step parity
    const stepRun = buildEngine();
    stepRun.engine.initialize();
    while (stepRun.engine.step().executed) {
      // step loop
    }
    expect(stepRun.engine.getCanonicalStateHash()).toBe(outA.canonicalStateHash);
    expect(stepRun.trace.digest()).toBe(runA.trace.digest());

    // Mid-run snapshot & restore parity
    const splitRun = buildEngine();
    splitRun.engine.initialize();
    for (let i = 0; i < 8; i++) {
      splitRun.engine.step();
    }
    const midSnap = splitRun.engine.snapshot();

    const resumed = buildEngine();
    resumed.engine.restore(midSnap);
    const outResumed = resumed.engine.runToCompletion();
    expect(outResumed.canonicalStateHash).toBe(outA.canonicalStateHash);
    expect(resumed.trace.digest()).toBe(runA.trace.digest());
  });

  it("records live external commands at exact (atTimeUs, afterSeq) and replays identically", () => {
    const live = buildEngine();
    live.engine.initialize();
    for (let i = 0; i < 6; i++) {
      live.engine.step();
    }
    live.engine.enqueueLiveCommand({
      kind: "CRASH",
      targetId: "pipeline-1",
      params: {}
    });
    const liveOutcome = live.engine.runToCompletion();
    const commands = live.engine.getRecordedCommands();
    expect(commands).toHaveLength(1);

    const replay = buildEngine(commands);
    const replayOutcome = replay.engine.runToCompletion();
    expect(replayOutcome.canonicalStateHash).toBe(liveOutcome.canonicalStateHash);
    expect(replay.trace.digest()).toBe(live.trace.digest());
  });

  it("halts deterministically on infinite zero-time self-scheduling loops", () => {
    class ZeroTimeLoop implements SimulationComponent {
      public readonly id = "looper";
      public readonly kind = "looper";
      public init(ctx: SimulationContext): void {
        ctx.schedule({
          timestampUs: ctx.virtualTimeUs,
          priority: EventPriority.COMPONENT_WORK,
          kind: "SPIN",
          targetComponentId: this.id
        });
      }
      public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
        ctx.schedule({
          timestampUs: event.timestampUs,
          priority: EventPriority.COMPONENT_WORK,
          kind: "SPIN",
          targetComponentId: this.id
        });
      }
      public snapshot(): unknown {
        return {};
      }
      public restore(): void {}
    }

    const run = (): { status: string; code: string | undefined; seq: number } => {
      const engine = new SimulationEngine({
        engineVersion: "0.1.0",
        experimentSchemaVersion: "1.0.0",
        masterSeed: 1,
        limits: { maxSameTimestampEvents: 25 }
      });
      engine.registerComponent(new ZeroTimeLoop());
      const out = engine.runToCompletion();
      return {
        status: out.status,
        code: out.error?.code,
        seq: engine.getLastProcessedSeq()
      };
    };

    const r1 = run();
    const r2 = run();
    expect(r1).toEqual({
      status: "ABORTED_LIMIT_EXCEEDED",
      code: "ZERO_TIME_CYCLE_LIMIT_EXCEEDED",
      seq: 25
    });
    expect(r2).toEqual(r1);
  });

  it("rejects past-time scheduling and incompatible snapshot versions, and separates safety abort", () => {
    class PastScheduler implements SimulationComponent {
      public readonly id = "past";
      public readonly kind = "past";
      public init(ctx: SimulationContext): void {
        ctx.schedule({
          timestampUs: asSimTimeUs(1000),
          priority: EventPriority.COMPONENT_WORK,
          kind: "TRIGGER",
          targetComponentId: this.id
        });
      }
      public onEvent(_e: SimulationEvent, ctx: SimulationContext): void {
        ctx.schedule({
          timestampUs: asSimTimeUs(500),
          priority: EventPriority.COMPONENT_WORK,
          kind: "INVALID",
          targetComponentId: this.id
        });
      }
      public snapshot(): unknown {
        return {};
      }
      public restore(): void {}
    }

    const errEngine = new SimulationEngine({
      engineVersion: "0.1.0",
      experimentSchemaVersion: "1.0.0",
      masterSeed: 1
    });
    errEngine.registerComponent(new PastScheduler());
    expect(() => errEngine.step()).toThrowError(ParadoxError);

    const { engine } = buildEngine();
    engine.initialize();
    const snap = engine.snapshot();
    const mismatched = { ...snap, engineVersion: "0.2.0" };
    expect(() => engine.restore(mismatched)).toThrowError(ParadoxError);

    // Cooperative slice budget & nondeterministic abort
    const sliced = buildEngine();
    let ticks = 0;
    const batch = sliced.engine.stepBatch({
      maxWallClockMs: 5,
      nowMs: () => {
        ticks += 2;
        return ticks;
      }
    });
    expect(batch.yieldedReason).toBe("SLICE_BUDGET");
    sliced.engine.abortNonDeterministic("ABORTED_SAFETY_TIMEOUT", "watchdog triggered");
    expect(sliced.engine.getRunStatus()).toBe("ABORTED_SAFETY_TIMEOUT");
  });
});
