import { describe, expect, it } from "vitest";
import {
  EventPriority,
  ParadoxError,
  SimulationEngine,
  asSimTimeUs,
  type RecordedCommand,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import {
  FAULT_EVENT_KIND,
  FaultSchedulerComponent,
  externalCommandToFaultPayload,
  faultInputToExternalCommand,
  type FaultDispatchPayload
} from "../src/index.js";

class FaultReceiver implements SimulationComponent {
  public readonly id: string;
  public readonly kind: string;
  public readonly log: Array<{ atUs: number; payload: FaultDispatchPayload; duringWork?: boolean }> = [];

  public constructor(id: string, kind: string) {
    this.id = id;
    this.kind = kind;
  }

  public init(ctx: SimulationContext): void {
    if (this.id === "link-1") {
      // Schedule a work event at exact same 5_000_000us as fault to prove SYSTEM_FAULT (0) fires first
      ctx.schedule({
        timestampUs: asSimTimeUs(5_000_000),
        priority: EventPriority.NETWORK_DELIVERY,
        kind: "PACKET",
        targetComponentId: this.id
      });
    }
  }

  public onEvent(event: SimulationEvent): void {
    if (event.kind === FAULT_EVENT_KIND) {
      this.log.push({
        atUs: event.timestampUs,
        payload: event.payload as FaultDispatchPayload
      });
    } else if (event.kind === "PACKET") {
      this.log.push({
        atUs: event.timestampUs,
        payload: { faultId: "packet", type: "LINK_RECONNECT", targetId: this.id, direction: "BOTH" },
        duringWork: true
      });
    }
  }

  public onExternalCommand(command: RecordedCommand): void {
    this.log.push({
      atUs: command.atTimeUs,
      payload: externalCommandToFaultPayload(command)
    });
  }

  public snapshot(): unknown {
    return { log: [...this.log] };
  }

  public restore(state: unknown): void {
    const s = state as { log: Array<{ atUs: number; payload: FaultDispatchPayload; duringWork?: boolean }> };
    this.log.length = 0;
    this.log.push(...s.log);
  }
}

describe("@paradox/faults scheduler and directional payloads", () => {
  it("dispatches scheduled faults ahead of simultaneous deliveries and auto-restores bounded faults", () => {
    const link = new FaultReceiver("link-1", "network_link");
    const app = new FaultReceiver("app-1", "app_server");
    const scheduler = new FaultSchedulerComponent([
      {
        id: "f-spike",
        atTimeMs: 5000,
        type: "LINK_LATENCY_SPIKE",
        targetId: "link-1",
        direction: "REVERSE",
        addedLatencyMs: 250,
        durationMs: 2000
      },
      {
        id: "f-crash",
        atTimeMs: 6000,
        type: "NODE_CRASH",
        targetId: "app-1"
      }
    ]);

    const engine = new SimulationEngine({
      engineVersion: "0.1.0",
      experimentSchemaVersion: "1.0.0",
      masterSeed: "fault-test"
    });
    engine.registerComponent(link);
    engine.registerComponent(app);
    engine.registerComponent(scheduler);

    const out = engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    expect(scheduler.getAppliedFaultsCount()).toBe(3);

    // At 5000ms (5_000_000us), fault fired before PACKET delivery; at 7000ms auto-restore fired
    expect(
      link.log.map((entry) => [
        entry.atUs,
        entry.payload.type,
        "direction" in entry.payload ? entry.payload.direction : "NONE",
        entry.duringWork ?? false
      ])
    ).toEqual([
      [5_000_000, "LINK_LATENCY_SPIKE", "REVERSE", false],
      [5_000_000, "LINK_RECONNECT", "BOTH", true],
      [7_000_000, "LINK_LATENCY_RESTORE", "REVERSE", false]
    ]);
    expect(app.log).toEqual([
      {
        atUs: 6_000_000,
        payload: { faultId: "f-crash", type: "NODE_CRASH", targetId: "app-1" }
      }
    ]);
  });

  it("throws structured error when fault target is missing", () => {
    const scheduler = new FaultSchedulerComponent([
      { id: "missing", atTimeMs: 100, type: "LINK_DISCONNECT", targetId: "no-such-link", direction: "FORWARD" }
    ]);
    const engine = new SimulationEngine({
      engineVersion: "0.1.0",
      experimentSchemaVersion: "1.0.0",
      masterSeed: 1
    });
    engine.registerComponent(scheduler);
    expect(() => engine.initialize()).toThrowError(ParadoxError);
  });

  it("round-trips live directional fault commands through engine replay", () => {
    const action = faultInputToExternalCommand({
      type: "LINK_PACKET_LOSS",
      targetId: "link-1",
      direction: "FORWARD",
      packetLossRate: 0.35,
      durationMs: 1000
    });
    const payload = externalCommandToFaultPayload({
      commandSeq: 7,
      atTimeUs: asSimTimeUs(123_000),
      afterSeq: 3,
      action
    });
    expect(payload).toEqual({
      faultId: "cmd-7",
      type: "LINK_PACKET_LOSS",
      targetId: "link-1",
      direction: "FORWARD",
      packetLossRate: 0.35,
      durationMs: 1000
    });
  });
});
