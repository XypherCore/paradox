import {
  EventPriority,
  ParadoxError,
  addSimTimeUs,
  msToUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import {
  FAULT_EVENT_KIND,
  type FaultDispatchPayload,
  type ScheduledFault
} from "./fault-types.js";

export const FAULT_SCHEDULER_ID = "__paradox_fault_scheduler__" as const;
const FAULT_DISPATCH_EVENT = "paradox.fault_scheduler.dispatch" as const;

interface FaultSchedulerSnapshot {
  appliedFaults: number;
}

function toFaultDispatchPayload(fault: ScheduledFault): FaultDispatchPayload {
  switch (fault.type) {
    case "NODE_CRASH":
      return { faultId: fault.id, type: "NODE_CRASH", targetId: fault.targetId };
    case "NODE_RECOVER":
      return { faultId: fault.id, type: "NODE_RECOVER", targetId: fault.targetId };
    case "LINK_DISCONNECT":
      return {
        faultId: fault.id,
        type: "LINK_DISCONNECT",
        targetId: fault.targetId,
        direction: fault.direction ?? "BOTH"
      };
    case "LINK_RECONNECT":
      return {
        faultId: fault.id,
        type: "LINK_RECONNECT",
        targetId: fault.targetId,
        direction: fault.direction ?? "BOTH"
      };
    case "LINK_LATENCY_SPIKE":
      return {
        faultId: fault.id,
        type: "LINK_LATENCY_SPIKE",
        targetId: fault.targetId,
        direction: fault.direction ?? "BOTH",
        addedLatencyMs: fault.addedLatencyMs,
        durationMs: fault.durationMs
      };
    case "LINK_PACKET_LOSS":
      return {
        faultId: fault.id,
        type: "LINK_PACKET_LOSS",
        targetId: fault.targetId,
        direction: fault.direction ?? "BOTH",
        packetLossRate: fault.packetLossRate,
        durationMs: fault.durationMs
      };
  }
}

/**
 * Deterministic fault scheduler registering declarative faults and handling duration-bounded auto-restoration.
 */
export class FaultSchedulerComponent implements SimulationComponent {
  public readonly id = FAULT_SCHEDULER_ID;
  public readonly kind = "fault_scheduler";
  private readonly faults: readonly ScheduledFault[];
  private appliedFaults = 0;

  public constructor(faults: readonly ScheduledFault[] = []) {
    this.faults = faults;
  }

  public init(ctx: SimulationContext): void {
    for (const fault of this.faults) {
      const target = ctx.getComponent(fault.targetId);
      if (!target) {
        const isLink = fault.type.startsWith("LINK_");
        throw new ParadoxError(
          isLink ? "UNKNOWN_LINK" : "UNKNOWN_COMPONENT",
          `Scheduled fault ${fault.id} references missing target: ${fault.targetId}`,
          { faultId: fault.id, targetId: fault.targetId }
        );
      }

      const payload = toFaultDispatchPayload(fault);
      ctx.schedule({
        timestampUs: msToUs(fault.atTimeMs),
        priority: EventPriority.SYSTEM_FAULT,
        kind: FAULT_DISPATCH_EVENT,
        targetComponentId: this.id,
        causalParentEventId: null,
        payload
      });
    }
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind !== FAULT_DISPATCH_EVENT) {
      return;
    }

    const payload = event.payload as FaultDispatchPayload;
    const target = ctx.getComponent(payload.targetId);
    if (!target) {
      throw new ParadoxError("UNKNOWN_COMPONENT", `Fault target missing during execution: ${payload.targetId}`);
    }

    this.appliedFaults += 1;
    ctx.dispatchToComponent(payload.targetId, {
      eventId: event.eventId,
      seq: event.seq,
      timestampUs: event.timestampUs,
      priority: EventPriority.SYSTEM_FAULT,
      kind: FAULT_EVENT_KIND,
      targetComponentId: payload.targetId,
      causalParentEventId: event.eventId,
      payload
    });

    if (
      (payload.type === "LINK_LATENCY_SPIKE" || payload.type === "LINK_PACKET_LOSS") &&
      payload.durationMs !== undefined &&
      payload.durationMs > 0
    ) {
      const restoreAtUs = addSimTimeUs(ctx.virtualTimeUs, msToUs(payload.durationMs));
      const restorePayload: FaultDispatchPayload =
        payload.type === "LINK_LATENCY_SPIKE"
          ? {
              faultId: payload.faultId,
              type: "LINK_LATENCY_RESTORE",
              targetId: payload.targetId,
              direction: payload.direction
            }
          : {
              faultId: payload.faultId,
              type: "LINK_PACKET_LOSS_RESTORE",
              targetId: payload.targetId,
              direction: payload.direction
            };

      ctx.schedule({
        timestampUs: restoreAtUs,
        priority: EventPriority.SYSTEM_FAULT,
        kind: FAULT_DISPATCH_EVENT,
        targetComponentId: this.id,
        causalParentEventId: event.eventId,
        payload: restorePayload
      });
    }
  }

  public snapshot(): FaultSchedulerSnapshot {
    return { appliedFaults: this.appliedFaults };
  }

  public restore(state: unknown): void {
    const s = state as FaultSchedulerSnapshot;
    if (!s || typeof s.appliedFaults !== "number") {
      throw new ParadoxError("INVALID_STATE", "Invalid FaultScheduler snapshot");
    }
    this.appliedFaults = s.appliedFaults;
  }

  public isIdle(): boolean {
    return true;
  }

  public getAppliedFaultsCount(): number {
    return this.appliedFaults;
  }
}

/**
 * Helper for components receiving live ExternalCommand faults that carry a finite durationMs.
 */
export function scheduleCommandRestoreIfNeeded(
  payload: FaultDispatchPayload,
  ctx: SimulationContext
): void {
  if (
    (payload.type === "LINK_LATENCY_SPIKE" || payload.type === "LINK_PACKET_LOSS") &&
    payload.durationMs !== undefined &&
    payload.durationMs > 0
  ) {
    const restoreAtUs = addSimTimeUs(ctx.virtualTimeUs, msToUs(payload.durationMs));
    const restorePayload: FaultDispatchPayload =
      payload.type === "LINK_LATENCY_SPIKE"
        ? {
            faultId: payload.faultId,
            type: "LINK_LATENCY_RESTORE",
            targetId: payload.targetId,
            direction: payload.direction
          }
        : {
            faultId: payload.faultId,
            type: "LINK_PACKET_LOSS_RESTORE",
            targetId: payload.targetId,
            direction: payload.direction
          };
    ctx.schedule({
      timestampUs: restoreAtUs,
      priority: EventPriority.SYSTEM_FAULT,
      kind: FAULT_EVENT_KIND,
      targetComponentId: payload.targetId,
      causalParentEventId: ctx.currentEventId,
      payload: restorePayload
    });
  }
}
