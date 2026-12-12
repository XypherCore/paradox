import { describe, expect, it } from "vitest";
import {
  EventPriority,
  PARADOX_CORE_VERSION,
  ParadoxError,
  SimulationEngine,
  asSimTimeUs,
  type MetricsHook,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "../src/index.js";

class FaultyComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "faulty_test";
  public throwOnEvent = true;
  public abortMidStep = false;
  public throwOnRestore = false;
  public onAbortRef?: (() => void) | undefined;
  public counter = 0;

  public constructor(id: string) {
    this.id = id;
  }

  public init(ctx: SimulationContext): void {
    ctx.schedule({
      timestampUs: asSimTimeUs(1_000),
      priority: EventPriority.WORKLOAD_ARRIVAL,
      kind: "TRIGGER",
      targetComponentId: this.id
    });
  }

  public onEvent(_event: SimulationEvent, _ctx: SimulationContext): void {
    if (this.abortMidStep && this.onAbortRef) {
      this.onAbortRef();
    }
    if (this.throwOnEvent) {
      throw new ParadoxError("UNKNOWN_COMPONENT", "Simulated missing downstream component");
    }
    this.counter += 1;
  }

  public snapshot(): unknown {
    return { counter: this.counter };
  }

  public restore(state: unknown): void {
    if (this.throwOnRestore) {
      throw new ParadoxError("INVALID_STATE", "Simulated restore corruption");
    }
    const s = state as { readonly counter?: number };
    this.counter = s.counter ?? 0;
  }
}

class ResettableMetricsHook implements MetricsHook {
  public count = 0;
  public restoredWithNull = false;

  public snapshot(): unknown {
    return { count: this.count };
  }

  public restore(state: unknown): void {
    const s = state as { readonly count?: number };
    this.count = s.count ?? 0;
  }

  public reset(): void {
    this.count = 0;
    this.restoredWithNull = true;
  }
}

describe("@paradox/core P6.0 baseline remediation regressions", () => {
  it("maps fatal non-limit errors to FAILED_INTERNAL instead of leaving runStatus as RUNNING (B3-1 / Correction #2)", () => {
    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.0.0",
      masterSeed: "seed-fatal-status"
    });
    engine.registerComponent(new FaultyComponent("node-a"));

    const outcome = engine.runToCompletion();
    expect(outcome.error).toBeInstanceOf(ParadoxError);
    expect(outcome.error?.code).toBe("UNKNOWN_COMPONENT");
    expect(outcome.status as string).toBe("FAILED_INTERNAL");
    expect(engine.getRunStatus() as string).toBe("FAILED_INTERNAL");
    expect(engine.getLastError()?.code).toBe("UNKNOWN_COMPONENT");
  });

  it("rejects re-entrant abortNonDeterministic during an active event step (B3-1b)", () => {
    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.0.0",
      masterSeed: "seed-abort-reentrant"
    });
    const comp = new FaultyComponent("node-a");
    comp.throwOnEvent = false;
    comp.abortMidStep = true;
    comp.onAbortRef = () => {
      engine.abortNonDeterministic("ABORTED_USER_CANCEL", "mid-step");
    };
    engine.registerComponent(comp);

    const outcome = engine.runToCompletion();
    expect(outcome.status as string).toBe("FAILED_INTERNAL");
    expect(outcome.error?.code).toBe("INVALID_STATE");
  });

  it("avoids infinite rollback recursion on nested restore failure and clears metricsHook when metricsState is null (B3-2)", () => {
    const engineA = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.0.0",
      masterSeed: "seed-restore-null"
    });
    const compA = new FaultyComponent("node-a");
    compA.throwOnEvent = false;
    engineA.registerComponent(compA);
    engineA.initialize();
    const nullMetricsSnap = engineA.snapshot();
    expect(nullMetricsSnap.metricsState).toBeNull();

    const hook = new ResettableMetricsHook();
    hook.count = 42;
    const engineB = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.0.0",
      masterSeed: "seed-restore-null",
      metricsHook: hook
    });
    const compB = new FaultyComponent("node-a");
    compB.throwOnEvent = false;
    engineB.registerComponent(compB);
    engineB.restore(nullMetricsSnap);
    expect(hook.count).toBe(0);
    expect(hook.restoredWithNull).toBe(true);

    // Rollback recursion check: if both target restore and backup restore throw, must surface INVALID_STATE cleanly (not RangeError)
    compB.throwOnRestore = true;
    try {
      engineB.restore(nullMetricsSnap);
      expect.unreachable("Expected ParadoxError on restore failure");
    } catch (err) {
      expect(err).toBeInstanceOf(ParadoxError);
      expect((err as ParadoxError).code).toBe("INVALID_STATE");
    }
  });

  it("returns defensive clones from getRecordedCommands() (B4-1a)", () => {
    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.0.0",
      masterSeed: "seed-cmd-clone"
    });
    const comp = new FaultyComponent("node-a");
    comp.throwOnEvent = false;
    engine.registerComponent(comp);
    engine.initialize();
    engine.enqueueLiveCommand({
      kind: "NODE_CRASH",
      targetId: "node-a",
      params: { reason: "test" }
    });

    const cmds = engine.getRecordedCommands();
    expect(cmds).toHaveLength(1);
    (cmds as unknown as unknown[]).push({ forged: true });
    expect(engine.getRecordedCommands()).toHaveLength(1);
  });

  it("transitions cleanly to FAILED_INTERNAL on markFailedInternal without masking limits", () => {
    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.0.0",
      masterSeed: "seed-fail-internal"
    });
    const comp = new FaultyComponent("node-a");
    comp.throwOnEvent = false;
    engine.registerComponent(comp);
    engine.initialize();

    const normalized = engine.markFailedInternal(new ParadoxError("RESOURCE_LIMIT_EXCEEDED", "host callback spoof"));
    expect(engine.getRunStatus()).toBe("FAILED_INTERNAL");
    expect(normalized.code).toBe("INVALID_STATE");
    expect(engine.getLastError()?.code).toBe("INVALID_STATE");

    // Subsequent call does not overwrite existing terminal status or lastError
    engine.markFailedInternal(new Error("later noise"));
    expect(engine.getRunStatus()).toBe("FAILED_INTERNAL");
    expect(engine.getLastError()?.message).toContain("host callback spoof");
  });
});
