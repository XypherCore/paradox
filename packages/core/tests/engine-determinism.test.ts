import { describe, expect, it } from "vitest";
import {
  EventPriority,
  MAX_SYSTEM_COMPONENTS,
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
  type SimulationSnapshot,
  type TraceAnchor,
  type TraceEventInput,
  type TraceRecorder
} from "../src/index.js";

class LocalTraceRecorder implements TraceRecorder {
  public entries: TraceEventInput[] = [];
  public nextSeq = 1;
  public record(entry: TraceEventInput): void {
    this.entries.push(entry);
    this.nextSeq += 1;
  }
  public getAnchor(): TraceAnchor {
    return {
      nextTraceSeq: this.nextSeq,
      evictedCount: 0,
      traceTruncated: false,
      tracePrefixDigest: sha256Hex(canonicalStringify(this.entries))
    };
  }
  public restoreAnchor(anchor: TraceAnchor): void {
    this.entries = [];
    this.nextSeq = anchor.nextTraceSeq;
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

    // Mid-run snapshot & restore parity (stitched trace prefix + resumed tail)
    const splitRun = buildEngine();
    splitRun.engine.initialize();
    for (let i = 0; i < 8; i++) {
      splitRun.engine.step();
    }
    const midSnap = splitRun.engine.snapshot();
    expect(midSnap.snapshotFormatVersion).toBe(2);
    expect(midSnap.integrity.algorithm).toBe("SHA-256");
    const prefixEntries = [...splitRun.trace.entries];

    const resumed = buildEngine();
    resumed.engine.restore(midSnap);
    const outResumed = resumed.engine.runToCompletion();
    expect(outResumed.canonicalStateHash).toBe(outA.canonicalStateHash);
    expect(sha256Hex(canonicalStringify([...prefixEntries, ...resumed.trace.entries]))).toBe(runA.trace.digest());

    // Repeated 3x deterministic restoration + zero snapshot source aliasing
    for (let repeat = 0; repeat < 3; repeat++) {
      const snapClone = JSON.parse(JSON.stringify(midSnap)) as SimulationSnapshot;
      const repeatRun = buildEngine();
      repeatRun.engine.restore(snapClone);
      (snapClone.recordedCommands as RecordedCommand[]).push({
        commandSeq: 999,
        atTimeUs: asSimTimeUs(1000),
        afterSeq: 0,
        action: { kind: "MUTATED", targetId: "pipeline-1", params: { nested: 1 } }
      });
      const outRepeat = repeatRun.engine.runToCompletion();
      expect(outRepeat.canonicalStateHash).toBe(outA.canonicalStateHash);
    }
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

    const legacyV1 = { ...snap, snapshotFormatVersion: 1 } as unknown as SimulationSnapshot;
    expect(() => engine.restore(legacyV1)).toThrowError(/INCOMPATIBLE_SNAPSHOT_VERSION|Snapshot format/);

    const tampered = { ...snap, virtualTimeUs: asSimTimeUs(snap.virtualTimeUs + 1) };
    let tamperErr: unknown;
    try {
      engine.restore(tampered);
    } catch (err) {
      tamperErr = err;
    }
    expect(tamperErr).toBeInstanceOf(ParadoxError);
    expect((tamperErr as ParadoxError).code).toBe("SNAPSHOT_INTEGRITY_FAILED");

    // Verify invalid restore did not corrupt active engine state
    expect(engine.getVirtualTimeUs()).toBe(snap.virtualTimeUs);

    // Same-timestamp simultaneous event mid-batch checkpoint & cancelWhere check
    const simultaneous = buildEngine();
    simultaneous.engine.initialize();
    simultaneous.engine.enqueueLiveCommand({ kind: "CRASH", targetId: "pipeline-1", params: {} });
    // Advance only until timestamp matches 1000us simultaneous burst, capture mid-timestamp snapshot
    simultaneous.engine.step(); // PROBE at 500
    simultaneous.engine.step(); // CRASH at 0..500 or queued boundary
    const midBurstSnap = simultaneous.engine.snapshot();
    const restoredMidBurst = buildEngine();
    restoredMidBurst.engine.restore(midBurstSnap);
    expect(restoredMidBurst.engine.runToCompletion().canonicalStateHash).toBe(
      simultaneous.engine.runToCompletion().canonicalStateHash
    );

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

  it("bounds system components separately from topology limits, preserves future replay commands, and sets ABORTED_LIMIT_EXCEEDED on dispatch overflow", () => {
    const noopComponent = (id: string): SimulationComponent => ({
      id,
      kind: "noop",
      init() {},
      onEvent() {},
      snapshot() {
        return {};
      },
      restore() {}
    });

    const bounded = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.2.0",
      masterSeed: 9,
      limits: { maxNodes: 1, maxLinks: 1 }
    });
    bounded.registerComponent(noopComponent("n1"));
    bounded.registerComponent(noopComponent("l1"));
    bounded.registerSystemComponent(noopComponent("sys-monitor"));
    bounded.registerSystemComponent(noopComponent("sys-scheduler"));
    expect(bounded.isSystemComponent("sys-monitor")).toBe(true);
    expect(bounded.isSystemComponent("n1")).toBe(false);
    expect(() => bounded.registerComponent(noopComponent("n2"))).toThrowError(ParadoxError);

    bounded.initialize();
    expect(() => bounded.unregisterDynamicComponent("sys-monitor")).toThrowError(ParadoxError);

    const sysOverflow = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.2.0",
      masterSeed: 10
    });
    for (let i = 0; i < MAX_SYSTEM_COMPONENTS; i++) {
      sysOverflow.registerSystemComponent(noopComponent(`sys-${String(i)}`));
    }
    expect(() => sysOverflow.registerSystemComponent(noopComponent("sys-over"))).toThrowError(ParadoxError);

    // Mid-event enqueueLiveCommand rejection + preserving future un-flushed recordedCommands
    const receivedCommands: string[] = [];
    const cmdEngine = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.2.0",
      masterSeed: 11,
      recordedCommands: [
        {
          commandSeq: 1,
          atTimeUs: asSimTimeUs(150),
          afterSeq: 2,
          action: { kind: "PING", targetId: "c1", params: { label: "future" } }
        }
      ]
    });
    cmdEngine.registerComponent({
      id: "c1",
      kind: "cmd_target",
      init(ctx) {
        ctx.schedule({
          timestampUs: asSimTimeUs(50),
          priority: EventPriority.COMPONENT_WORK,
          kind: "WORK",
          targetComponentId: "c1"
        });
      },
      onEvent(ev, ctx) {
        if (ev.kind === "WORK") {
          expect(() => cmdEngine.enqueueLiveCommand({ kind: "MID", targetId: "c1", params: {} })).toThrowError(ParadoxError);
          ctx.schedule({
            timestampUs: asSimTimeUs(150),
            priority: EventPriority.COMPONENT_WORK,
            kind: "DONE",
            targetComponentId: "c1"
          });
        }
      },
      onExternalCommand(cmd) {
        receivedCommands.push(
          typeof cmd.action.params.label === "string" ? cmd.action.params.label : cmd.action.kind
        );
      },
      snapshot() {
        return {};
      },
      restore() {}
    });
    cmdEngine.initialize();
    cmdEngine.step(); // WORK executes (afterSeq becomes 1; future cmd at afterSeq=2 still un-flushed)
    cmdEngine.enqueueLiveCommand({ kind: "LIVE", targetId: "c1", params: { label: "live" } });
    cmdEngine.runToCompletion();
    expect(receivedCommands).toEqual(["live", "future"]);

    // Resource limit failure inside onEvent transitions status to ABORTED_LIMIT_EXCEEDED
    const floodEngine = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.2.0",
      masterSeed: 12,
      limits: { maxPendingEvents: 3 }
    });
    floodEngine.registerComponent({
      id: "flooder",
      kind: "flooder",
      init(ctx) {
        ctx.schedule({
          timestampUs: asSimTimeUs(10),
          priority: EventPriority.COMPONENT_WORK,
          kind: "FLOOD",
          targetComponentId: "flooder"
        });
      },
      onEvent(_ev, ctx) {
        for (let i = 0; i < 5; i++) {
          ctx.schedule({
            timestampUs: asSimTimeUs(20 + i),
            priority: EventPriority.COMPONENT_WORK,
            kind: "NOOP",
            targetComponentId: "flooder"
          });
        }
      },
      snapshot() {
        return {};
      },
      restore() {}
    });
    const floodOutcome = floodEngine.runToCompletion();
    expect(floodOutcome.status).toBe("ABORTED_LIMIT_EXCEEDED");
    expect(floodOutcome.error?.code).toBe("RESOURCE_LIMIT_EXCEEDED");
    expect(floodEngine.getRunStatus()).toBe("ABORTED_LIMIT_EXCEEDED");
    expect(floodEngine.getLastError()?.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });
});
