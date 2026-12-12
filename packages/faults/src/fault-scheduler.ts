import {
  EventPriority,
  ParadoxError,
  addSimTimeUs,
  assertSafeJsonStructure,
  deepCloneJson,
  msToUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import {
  FAULT_EVENT_KIND,
  buildTimedRestorePayload,
  isRestoreFaultDispatch,
  type FaultDispatchPayload,
  type ScheduledFault
} from "./fault-types.js";

export const FAULT_SCHEDULER_ID = "__paradox_fault_scheduler__" as const;
const FAULT_DISPATCH_EVENT = "paradox.fault_scheduler.dispatch" as const;

export interface FaultSchedulerSnapshot {
  appliedFaults: number;
  faults: readonly ScheduledFault[];
  scheduledDispatchIds: readonly (readonly [string, string])[];
  firedFaultIds: readonly string[];
  pendingRestoreIds: readonly (readonly [string, string])[];
}

function toFaultDispatchPayload(fault: ScheduledFault): FaultDispatchPayload {
  switch (fault.type) {
    case "NODE_CRASH":
      return { faultId: fault.id, type: "NODE_CRASH", targetId: fault.targetId };
    case "NODE_RECOVER":
      return { faultId: fault.id, type: "NODE_RECOVER", targetId: fault.targetId };
    case "CLOCK_SKEW":
      return {
        faultId: fault.id,
        type: "CLOCK_SKEW",
        targetId: fault.targetId,
        offsetMs: fault.offsetMs,
        driftPpm: fault.driftPpm ?? 0,
        durationMs: fault.durationMs
      };
    case "CLOCK_SKEW_RESET":
      return { faultId: fault.id, type: "CLOCK_SKEW_RESET", targetId: fault.targetId };
    case "DISK_SLOW_IO":
      return {
        faultId: fault.id,
        type: "DISK_SLOW_IO",
        targetId: fault.targetId,
        addedLatencyMs: fault.addedLatencyMs,
        jitterMs: fault.jitterMs ?? 0,
        ioScope: fault.ioScope ?? "ALL_IO",
        durationMs: fault.durationMs
      };
    case "DISK_SLOW_IO_RESTORE":
      return { faultId: fault.id, type: "DISK_SLOW_IO_RESTORE", targetId: fault.targetId };
    case "DISK_FAILURE":
      return {
        faultId: fault.id,
        type: "DISK_FAILURE",
        targetId: fault.targetId,
        mode: fault.mode ?? "FAIL_WRITES",
        durationMs: fault.durationMs
      };
    case "DISK_RECOVER":
      return { faultId: fault.id, type: "DISK_RECOVER", targetId: fault.targetId };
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
 * Deterministic fault scheduler registering declarative faults, tracking dispatch/restore timers,
 * and supporting future-only branch mutations.
 */
export class FaultSchedulerComponent implements SimulationComponent {
  public readonly id = FAULT_SCHEDULER_ID;
  public readonly kind = "fault_scheduler";
  private faults: ScheduledFault[];
  private appliedFaults = 0;
  private readonly scheduledDispatchIds = new Map<string, string>();
  private readonly firedFaultIds = new Set<string>();
  private readonly pendingRestoreIds = new Map<string, string>();

  public constructor(faults: readonly ScheduledFault[] = []) {
    this.faults = faults.map((f) => deepCloneJson(f));
  }

  public init(ctx: SimulationContext): void {
    for (const fault of this.faults) {
      this.scheduleFaultDispatch(fault, ctx);
    }
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind !== FAULT_DISPATCH_EVENT) {
      return;
    }

    const payload = event.payload as FaultDispatchPayload;
    const isRestoreDispatch = isRestoreFaultDispatch(payload);
    if (isRestoreDispatch) {
      this.pendingRestoreIds.delete(payload.faultId);
    } else {
      this.scheduledDispatchIds.delete(payload.faultId);
      this.firedFaultIds.add(payload.faultId);
    }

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

    const restorePayload = buildTimedRestorePayload(payload);
    if (restorePayload && "durationMs" in payload && payload.durationMs !== undefined && payload.durationMs > 0) {
      const restoreAtUs = addSimTimeUs(ctx.virtualTimeUs, msToUs(payload.durationMs));
      const restoreEventId = ctx.schedule({
        timestampUs: restoreAtUs,
        priority: EventPriority.SYSTEM_FAULT,
        kind: FAULT_DISPATCH_EVENT,
        targetComponentId: this.id,
        causalParentEventId: event.eventId,
        payload: restorePayload
      });
      this.pendingRestoreIds.set(payload.faultId, restoreEventId);
    }
  }

  public addFutureFault(fault: ScheduledFault, ctx: SimulationContext): void {
    const atTimeUs = msToUs(fault.atTimeMs);
    if (atTimeUs < ctx.virtualTimeUs) {
      throw new ParadoxError(
        "PAST_MUTATION_REJECTED",
        `Cannot schedule fault "${fault.id}" at ${String(fault.atTimeMs)}ms before virtualTimeUs=${String(ctx.virtualTimeUs)}us`
      );
    }
    if (this.faults.some((f) => f.id === fault.id) || this.firedFaultIds.has(fault.id)) {
      throw new ParadoxError("INVALID_BRANCH_MUTATION", `Duplicate fault id "${fault.id}"`);
    }
    const copy = deepCloneJson(fault);
    this.scheduleFaultDispatch(copy, ctx);
    this.faults.push(copy);
  }

  public removeFutureFault(faultId: string, ctx: SimulationContext): ScheduledFault {
    if (this.firedFaultIds.has(faultId)) {
      throw new ParadoxError(
        "PAST_MUTATION_REJECTED",
        `Cannot remove fault "${faultId}" because it has already fired`
      );
    }
    const idx = this.faults.findIndex((f) => f.id === faultId);
    if (idx === -1) {
      throw new ParadoxError("INVALID_BRANCH_MUTATION", `Scheduled fault "${faultId}" not found`);
    }
    const existing = this.faults[idx]!;
    if (msToUs(existing.atTimeMs) < ctx.virtualTimeUs) {
      throw new ParadoxError(
        "PAST_MUTATION_REJECTED",
        `Cannot remove fault "${faultId}" scheduled in the past`
      );
    }
    const dispatchEventId = this.scheduledDispatchIds.get(faultId);
    if (dispatchEventId) {
      ctx.cancel(dispatchEventId);
      this.scheduledDispatchIds.delete(faultId);
    }
    this.faults.splice(idx, 1);
    return deepCloneJson(existing);
  }

  public removeFaultsForTarget(targetId: string, ctx: SimulationContext): number {
    let cancelled = 0;
    const retained: ScheduledFault[] = [];
    for (const fault of this.faults) {
      if (fault.targetId === targetId) {
        const dispatchId = this.scheduledDispatchIds.get(fault.id);
        if (dispatchId) {
          ctx.cancel(dispatchId);
          this.scheduledDispatchIds.delete(fault.id);
          cancelled += 1;
        }
        const restoreId = this.pendingRestoreIds.get(fault.id);
        if (restoreId) {
          ctx.cancel(restoreId);
          this.pendingRestoreIds.delete(fault.id);
          cancelled += 1;
        }
        if (!this.firedFaultIds.has(fault.id)) {
          continue;
        }
      }
      retained.push(fault);
    }
    this.faults = retained;
    return cancelled;
  }

  public hasFired(faultId: string): boolean {
    return this.firedFaultIds.has(faultId);
  }

  public getFaults(): readonly ScheduledFault[] {
    return this.faults.map((f) => deepCloneJson(f));
  }

  public getPendingTimerEventIds(): readonly string[] {
    return [
      ...this.scheduledDispatchIds.values(),
      ...this.pendingRestoreIds.values()
    ];
  }

  public snapshot(): FaultSchedulerSnapshot {
    return {
      appliedFaults: this.appliedFaults,
      faults: this.faults.map((f) => deepCloneJson(f)),
      scheduledDispatchIds: [...this.scheduledDispatchIds.entries()].sort((a, b) => a[0].localeCompare(b[0])),
      firedFaultIds: [...this.firedFaultIds].sort(),
      pendingRestoreIds: [...this.pendingRestoreIds.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", "Invalid FaultScheduler snapshot");
    }
    const s = state as Partial<FaultSchedulerSnapshot>;
    if (
      !Number.isSafeInteger(s.appliedFaults) ||
      (s.appliedFaults as number) < 0 ||
      !Array.isArray(s.faults) ||
      !Array.isArray(s.scheduledDispatchIds) ||
      !Array.isArray(s.firedFaultIds) ||
      !Array.isArray(s.pendingRestoreIds)
    ) {
      throw new ParadoxError("INVALID_STATE", "Invalid FaultScheduler snapshot fields");
    }
    this.appliedFaults = s.appliedFaults as number;
    this.faults = (s.faults as readonly ScheduledFault[]).map((f) => deepCloneJson(f));
    this.scheduledDispatchIds.clear();
    for (const entry of s.scheduledDispatchIds) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") {
        throw new ParadoxError("INVALID_STATE", "Malformed scheduledDispatchIds entry in FaultScheduler snapshot");
      }
      this.scheduledDispatchIds.set(entry[0], entry[1]);
    }
    this.firedFaultIds.clear();
    for (const id of s.firedFaultIds) {
      if (typeof id !== "string") {
        throw new ParadoxError("INVALID_STATE", "Malformed firedFaultIds entry in FaultScheduler snapshot");
      }
      this.firedFaultIds.add(id);
    }
    this.pendingRestoreIds.clear();
    for (const entry of s.pendingRestoreIds) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") {
        throw new ParadoxError("INVALID_STATE", "Malformed pendingRestoreIds entry in FaultScheduler snapshot");
      }
      this.pendingRestoreIds.set(entry[0], entry[1]);
    }
  }

  public isIdle(): boolean {
    return true;
  }

  public getAppliedFaultsCount(): number {
    return this.appliedFaults;
  }

  private scheduleFaultDispatch(fault: ScheduledFault, ctx: SimulationContext): void {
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
    const eventId = ctx.schedule({
      timestampUs: msToUs(fault.atTimeMs),
      priority: EventPriority.SYSTEM_FAULT,
      kind: FAULT_DISPATCH_EVENT,
      targetComponentId: this.id,
      causalParentEventId: null,
      payload
    });
    this.scheduledDispatchIds.set(fault.id, eventId);
  }
}

/**
 * Helper for components receiving live ExternalCommand faults that carry a finite durationMs.
 */
export function scheduleCommandRestoreIfNeeded(
  payload: FaultDispatchPayload,
  ctx: SimulationContext
): string | null {
  const restorePayload = buildTimedRestorePayload(payload);
  if (restorePayload && "durationMs" in payload && payload.durationMs !== undefined && payload.durationMs > 0) {
    const restoreAtUs = addSimTimeUs(ctx.virtualTimeUs, msToUs(payload.durationMs));
    return ctx.schedule({
      timestampUs: restoreAtUs,
      priority: EventPriority.SYSTEM_FAULT,
      kind: FAULT_EVENT_KIND,
      targetComponentId: payload.targetId,
      causalParentEventId: ctx.currentEventId,
      payload: restorePayload
    });
  }
  return null;
}
