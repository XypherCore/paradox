import type { SimulationContext } from "@paradox/core";
import type { FaultDispatchPayload } from "@paradox/faults";
import type { LocalClockModel } from "./clock.js";
import type { DiskIoFaultModel } from "./disk.js";
import type { ResilienceMonitor } from "./monitor.js";

export interface NodeResilienceFaultHandlers {
  readonly componentId: string;
  readonly localClock?: LocalClockModel | undefined;
  readonly diskModel?: DiskIoFaultModel | undefined;
  readonly monitor?: ResilienceMonitor | undefined;
  readonly onClockUpdated?: (ctx: SimulationContext) => void;
}

/**
 * Shared deterministic fault dispatcher for node-scoped CLOCK_SKEW and DISK_* faults.
 * Enforces generation/fault-ID precedence across timed auto-restores, overlapping faults, and resets.
 * Returns true if the fault was a clock or disk fault handled by this helper.
 */
export function applyNodeResilienceFault(
  payload: FaultDispatchPayload,
  ctx: SimulationContext,
  handlers: NodeResilienceFaultHandlers
): boolean {
  switch (payload.type) {
    case "CLOCK_SKEW": {
      if (!handlers.localClock) return true;
      const timedId = payload.durationMs !== undefined && payload.durationMs > 0 ? payload.faultId : null;
      const trans = handlers.localClock.applySkew(
        { offsetMs: payload.offsetMs, driftPpm: payload.driftPpm },
        ctx.virtualTimeUs,
        timedId
      );
      handlers.monitor?.recordClockSkewEvent(0);
      ctx.emitTrace({
        type: "CLOCK_SKEW_APPLIED",
        componentId: handlers.componentId,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { localTimeUs: trans.previousLocalUs },
        stateAfter: {
          localTimeUs: trans.newLocalUs,
          offsetMs: payload.offsetMs,
          driftPpm: payload.driftPpm,
          generation: trans.appliedGeneration
        },
        details: { faultId: payload.faultId, direction: trans.direction, jumpUs: trans.jumpUs }
      });
      handlers.onClockUpdated?.(ctx);
      return true;
    }

    case "CLOCK_SKEW_RESET": {
      if (!handlers.localClock) return true;
      const res =
        payload.autoRestoreForFaultId !== undefined
          ? handlers.localClock.restoreFromAutoFault(payload.autoRestoreForFaultId, ctx.virtualTimeUs)
          : handlers.localClock.reset(ctx.virtualTimeUs);
      ctx.emitTrace({
        type: res.applied ? "CLOCK_SKEW_RESET" : "CLOCK_SKEW_RESTORE_SUPERSEDED",
        componentId: handlers.componentId,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { localTimeUs: res.previousLocalUs },
        stateAfter: { localTimeUs: res.newLocalUs, generation: res.currentGeneration },
        details: { faultId: payload.faultId, applied: res.applied, reason: res.reason }
      });
      if (res.applied) {
        handlers.onClockUpdated?.(ctx);
      }
      return true;
    }

    case "DISK_SLOW_IO": {
      if (!handlers.diskModel) return true;
      const timedId = payload.durationMs !== undefined && payload.durationMs > 0 ? payload.faultId : null;
      const gen = handlers.diskModel.applySlowIo(
        { addedLatencyMs: payload.addedLatencyMs, jitterMs: payload.jitterMs, ioScope: payload.ioScope },
        timedId
      );
      ctx.emitTrace({
        type: "DISK_SLOW_IO_APPLIED",
        componentId: handlers.componentId,
        causalParentEventId: ctx.currentEventId,
        stateAfter: {
          addedLatencyMs: payload.addedLatencyMs,
          jitterMs: payload.jitterMs,
          ioScope: payload.ioScope,
          slowGeneration: gen
        },
        details: { faultId: payload.faultId }
      });
      return true;
    }

    case "DISK_SLOW_IO_RESTORE": {
      if (!handlers.diskModel) return true;
      const applied =
        payload.autoRestoreForFaultId !== undefined
          ? handlers.diskModel.restoreSlowIoByAutoFault(payload.autoRestoreForFaultId)
          : handlers.diskModel.restoreSlowIo();
      ctx.emitTrace({
        type: applied ? "DISK_SLOW_IO_RESTORED" : "DISK_SLOW_RESTORE_SUPERSEDED",
        componentId: handlers.componentId,
        causalParentEventId: ctx.currentEventId,
        details: { faultId: payload.faultId, applied }
      });
      return true;
    }

    case "DISK_FAILURE": {
      if (!handlers.diskModel) return true;
      const timedId = payload.durationMs !== undefined && payload.durationMs > 0 ? payload.faultId : null;
      const gen = handlers.diskModel.applyFailure(payload.mode, timedId);
      ctx.emitTrace({
        type: "DISK_FAILURE_APPLIED",
        componentId: handlers.componentId,
        causalParentEventId: ctx.currentEventId,
        stateAfter: { failureMode: payload.mode, failureGeneration: gen },
        details: { faultId: payload.faultId }
      });
      return true;
    }

    case "DISK_RECOVER": {
      if (!handlers.diskModel) return true;
      const applied =
        payload.autoRestoreForFaultId !== undefined
          ? handlers.diskModel.recoverFailureByAutoFault(payload.autoRestoreForFaultId)
          : handlers.diskModel.recoverFailure();
      ctx.emitTrace({
        type: applied ? "DISK_RECOVERED" : "DISK_RECOVER_SUPERSEDED",
        componentId: handlers.componentId,
        causalParentEventId: ctx.currentEventId,
        stateAfter: { failureMode: handlers.diskModel.getFailureMode() },
        details: { faultId: payload.faultId, applied }
      });
      return true;
    }

    default:
      return false;
  }
}
