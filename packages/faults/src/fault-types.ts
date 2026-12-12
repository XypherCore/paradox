import { ParadoxError, type ExternalCommandAction, type RecordedCommand } from "@paradox/core";

export type FaultDirection = "BOTH" | "FORWARD" | "REVERSE";

export type NodeFaultType =
  | "NODE_CRASH"
  | "NODE_RECOVER"
  | "CLOCK_SKEW"
  | "CLOCK_SKEW_RESET"
  | "DISK_SLOW_IO"
  | "DISK_SLOW_IO_RESTORE"
  | "DISK_FAILURE"
  | "DISK_RECOVER";

export type DiskIoFaultScope = "WRITES_ONLY" | "ALL_IO";
export type DiskFailureFaultMode = "FAIL_WRITES" | "FAIL_ALL_IO";

export type LinkFaultType =
  | "LINK_DISCONNECT"
  | "LINK_RECONNECT"
  | "LINK_LATENCY_SPIKE"
  | "LINK_PACKET_LOSS";

export type FaultType = NodeFaultType | LinkFaultType;

export type FaultTargetScope = "node" | "link";

export const FAULT_TARGET_SCOPE_BY_TYPE: Readonly<Record<string, FaultTargetScope>> = {
  NODE_CRASH: "node",
  NODE_RECOVER: "node",
  CLOCK_SKEW: "node",
  CLOCK_SKEW_RESET: "node",
  DISK_SLOW_IO: "node",
  DISK_SLOW_IO_RESTORE: "node",
  DISK_FAILURE: "node",
  DISK_RECOVER: "node",
  LINK_DISCONNECT: "link",
  LINK_RECONNECT: "link",
  LINK_LATENCY_SPIKE: "link",
  LINK_PACKET_LOSS: "link"
};

/**
 * Resolves whether a scheduled fault or live command kind targets a node component or network link.
 */
export function classifyFaultTargetScope(kind: string): FaultTargetScope | null {
  return FAULT_TARGET_SCOPE_BY_TYPE[kind] ?? null;
}

export const FAULT_EVENT_KIND = "paradox.fault" as const;

export interface NodeCrashFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "NODE_CRASH";
  readonly targetId: string;
}

export interface NodeRecoverFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "NODE_RECOVER";
  readonly targetId: string;
}

export interface LinkDisconnectFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "LINK_DISCONNECT";
  readonly targetId: string;
  readonly direction?: FaultDirection | undefined;
}

export interface LinkReconnectFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "LINK_RECONNECT";
  readonly targetId: string;
  readonly direction?: FaultDirection | undefined;
}

export interface LinkLatencySpikeFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "LINK_LATENCY_SPIKE";
  readonly targetId: string;
  readonly direction?: FaultDirection | undefined;
  readonly addedLatencyMs: number;
  readonly durationMs?: number | undefined;
}

export interface LinkPacketLossFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "LINK_PACKET_LOSS";
  readonly targetId: string;
  readonly direction?: FaultDirection | undefined;
  readonly packetLossRate: number;
  readonly durationMs?: number | undefined;
}

export interface ClockSkewFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "CLOCK_SKEW";
  readonly targetId: string;
  readonly offsetMs: number;
  readonly driftPpm?: number | undefined;
  readonly durationMs?: number | undefined;
}

export interface ClockSkewResetFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "CLOCK_SKEW_RESET";
  readonly targetId: string;
}

export interface DiskSlowIoFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "DISK_SLOW_IO";
  readonly targetId: string;
  readonly addedLatencyMs: number;
  readonly jitterMs?: number | undefined;
  readonly ioScope?: DiskIoFaultScope | undefined;
  readonly durationMs?: number | undefined;
}

export interface DiskSlowIoRestoreFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "DISK_SLOW_IO_RESTORE";
  readonly targetId: string;
}

export interface DiskFailureFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "DISK_FAILURE";
  readonly targetId: string;
  readonly mode?: DiskFailureFaultMode | undefined;
  readonly durationMs?: number | undefined;
}

export interface DiskRecoverFault {
  readonly id: string;
  readonly atTimeMs: number;
  readonly type: "DISK_RECOVER";
  readonly targetId: string;
}

export type ScheduledFault =
  | NodeCrashFault
  | NodeRecoverFault
  | ClockSkewFault
  | ClockSkewResetFault
  | DiskSlowIoFault
  | DiskSlowIoRestoreFault
  | DiskFailureFault
  | DiskRecoverFault
  | LinkDisconnectFault
  | LinkReconnectFault
  | LinkLatencySpikeFault
  | LinkPacketLossFault;

export type LiveFaultInput =
  | Omit<NodeCrashFault, "id" | "atTimeMs">
  | Omit<NodeRecoverFault, "id" | "atTimeMs">
  | Omit<ClockSkewFault, "id" | "atTimeMs">
  | Omit<ClockSkewResetFault, "id" | "atTimeMs">
  | Omit<DiskSlowIoFault, "id" | "atTimeMs">
  | Omit<DiskSlowIoRestoreFault, "id" | "atTimeMs">
  | Omit<DiskFailureFault, "id" | "atTimeMs">
  | Omit<DiskRecoverFault, "id" | "atTimeMs">
  | Omit<LinkDisconnectFault, "id" | "atTimeMs">
  | Omit<LinkReconnectFault, "id" | "atTimeMs">
  | Omit<LinkLatencySpikeFault, "id" | "atTimeMs">
  | Omit<LinkPacketLossFault, "id" | "atTimeMs">;

export type FaultDispatchPayload =
  | {
      readonly faultId: string;
      readonly type: "NODE_CRASH";
      readonly targetId: string;
    }
  | {
      readonly faultId: string;
      readonly type: "NODE_RECOVER";
      readonly targetId: string;
    }
  | {
      readonly faultId: string;
      readonly type: "CLOCK_SKEW";
      readonly targetId: string;
      readonly offsetMs: number;
      readonly driftPpm: number;
      readonly durationMs?: number | undefined;
    }
  | {
      readonly faultId: string;
      readonly type: "CLOCK_SKEW_RESET";
      readonly targetId: string;
      readonly autoRestoreForFaultId?: string | undefined;
    }
  | {
      readonly faultId: string;
      readonly type: "DISK_SLOW_IO";
      readonly targetId: string;
      readonly addedLatencyMs: number;
      readonly jitterMs: number;
      readonly ioScope: DiskIoFaultScope;
      readonly durationMs?: number | undefined;
    }
  | {
      readonly faultId: string;
      readonly type: "DISK_SLOW_IO_RESTORE";
      readonly targetId: string;
      readonly autoRestoreForFaultId?: string | undefined;
    }
  | {
      readonly faultId: string;
      readonly type: "DISK_FAILURE";
      readonly targetId: string;
      readonly mode: DiskFailureFaultMode;
      readonly durationMs?: number | undefined;
    }
  | {
      readonly faultId: string;
      readonly type: "DISK_RECOVER";
      readonly targetId: string;
      readonly autoRestoreForFaultId?: string | undefined;
    }
  | {
      readonly faultId: string;
      readonly type: "LINK_DISCONNECT";
      readonly targetId: string;
      readonly direction: FaultDirection;
    }
  | {
      readonly faultId: string;
      readonly type: "LINK_RECONNECT";
      readonly targetId: string;
      readonly direction: FaultDirection;
    }
  | {
      readonly faultId: string;
      readonly type: "LINK_LATENCY_SPIKE";
      readonly targetId: string;
      readonly direction: FaultDirection;
      readonly addedLatencyMs: number;
      readonly durationMs?: number | undefined;
    }
  | {
      readonly faultId: string;
      readonly type: "LINK_LATENCY_RESTORE";
      readonly targetId: string;
      readonly direction: FaultDirection;
    }
  | {
      readonly faultId: string;
      readonly type: "LINK_PACKET_LOSS";
      readonly targetId: string;
      readonly direction: FaultDirection;
      readonly packetLossRate: number;
      readonly durationMs?: number | undefined;
    }
  | {
      readonly faultId: string;
      readonly type: "LINK_PACKET_LOSS_RESTORE";
      readonly targetId: string;
      readonly direction: FaultDirection;
    };

/**
 * Returns the scheduled restoration payload when a timed fault finishes, or null if permanent/non-timed.
 */
export function buildTimedRestorePayload(payload: FaultDispatchPayload): FaultDispatchPayload | null {
  if (!("durationMs" in payload) || payload.durationMs === undefined || payload.durationMs <= 0) {
    return null;
  }
  switch (payload.type) {
    case "LINK_LATENCY_SPIKE":
      return {
        faultId: payload.faultId,
        type: "LINK_LATENCY_RESTORE",
        targetId: payload.targetId,
        direction: payload.direction
      };
    case "LINK_PACKET_LOSS":
      return {
        faultId: payload.faultId,
        type: "LINK_PACKET_LOSS_RESTORE",
        targetId: payload.targetId,
        direction: payload.direction
      };
    case "CLOCK_SKEW":
      return {
        faultId: payload.faultId,
        type: "CLOCK_SKEW_RESET",
        targetId: payload.targetId,
        autoRestoreForFaultId: payload.faultId
      };
    case "DISK_SLOW_IO":
      return {
        faultId: payload.faultId,
        type: "DISK_SLOW_IO_RESTORE",
        targetId: payload.targetId,
        autoRestoreForFaultId: payload.faultId
      };
    case "DISK_FAILURE":
      return {
        faultId: payload.faultId,
        type: "DISK_RECOVER",
        targetId: payload.targetId,
        autoRestoreForFaultId: payload.faultId
      };
  }
}

export function isRestoreFaultDispatch(payload: FaultDispatchPayload): boolean {
  return (
    payload.type === "LINK_LATENCY_RESTORE" ||
    payload.type === "LINK_PACKET_LOSS_RESTORE" ||
    (payload.type === "CLOCK_SKEW_RESET" && payload.autoRestoreForFaultId !== undefined) ||
    (payload.type === "DISK_SLOW_IO_RESTORE" && payload.autoRestoreForFaultId !== undefined) ||
    (payload.type === "DISK_RECOVER" && payload.autoRestoreForFaultId !== undefined)
  );
}

/**
 * Converts a live fault UI/API command into an engine ExternalCommandAction.
 */
export function faultInputToExternalCommand(input: LiveFaultInput): ExternalCommandAction {
  switch (input.type) {
    case "NODE_CRASH":
    case "NODE_RECOVER":
    case "CLOCK_SKEW_RESET":
    case "DISK_SLOW_IO_RESTORE":
    case "DISK_RECOVER":
      return {
        kind: input.type,
        targetId: input.targetId,
        params: {}
      };
    case "CLOCK_SKEW":
      return {
        kind: input.type,
        targetId: input.targetId,
        params: {
          offsetMs: input.offsetMs,
          driftPpm: input.driftPpm ?? 0,
          ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {})
        }
      };
    case "DISK_SLOW_IO":
      return {
        kind: input.type,
        targetId: input.targetId,
        params: {
          addedLatencyMs: input.addedLatencyMs,
          jitterMs: input.jitterMs ?? 0,
          ioScope: input.ioScope ?? "ALL_IO",
          ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {})
        }
      };
    case "DISK_FAILURE":
      return {
        kind: input.type,
        targetId: input.targetId,
        params: {
          mode: input.mode ?? "FAIL_WRITES",
          ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {})
        }
      };
    case "LINK_DISCONNECT":
    case "LINK_RECONNECT":
      return {
        kind: input.type,
        targetId: input.targetId,
        params: {
          direction: input.direction ?? "BOTH"
        }
      };
    case "LINK_LATENCY_SPIKE":
      return {
        kind: input.type,
        targetId: input.targetId,
        params: {
          direction: input.direction ?? "BOTH",
          addedLatencyMs: input.addedLatencyMs,
          ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {})
        }
      };
    case "LINK_PACKET_LOSS":
      return {
        kind: input.type,
        targetId: input.targetId,
        params: {
          direction: input.direction ?? "BOTH",
          packetLossRate: input.packetLossRate,
          ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {})
        }
      };
  }
}

export function normalizeFaultDirection(raw: unknown): FaultDirection {
  if (raw === "FORWARD" || raw === "REVERSE" || raw === "BOTH") {
    return raw;
  }
  return "BOTH";
}

export function externalCommandToFaultPayload(command: RecordedCommand): FaultDispatchPayload {
  const faultId = `cmd-${String(command.commandSeq)}`;
  const kind = command.action.kind;
  const params = command.action.params;
  const targetId = command.action.targetId;

  switch (kind) {
    case "NODE_CRASH":
      return { faultId, type: "NODE_CRASH", targetId };
    case "NODE_RECOVER":
      return { faultId, type: "NODE_RECOVER", targetId };
    case "CLOCK_SKEW":
      return {
        faultId,
        type: "CLOCK_SKEW",
        targetId,
        offsetMs: typeof params.offsetMs === "number" ? params.offsetMs : 0,
        driftPpm: typeof params.driftPpm === "number" ? params.driftPpm : 0,
        ...(typeof params.durationMs === "number" ? { durationMs: params.durationMs } : {})
      };
    case "CLOCK_SKEW_RESET":
      return { faultId, type: "CLOCK_SKEW_RESET", targetId };
    case "DISK_SLOW_IO":
      return {
        faultId,
        type: "DISK_SLOW_IO",
        targetId,
        addedLatencyMs: typeof params.addedLatencyMs === "number" ? params.addedLatencyMs : 0,
        jitterMs: typeof params.jitterMs === "number" ? params.jitterMs : 0,
        ioScope: params.ioScope === "WRITES_ONLY" ? "WRITES_ONLY" : "ALL_IO",
        ...(typeof params.durationMs === "number" ? { durationMs: params.durationMs } : {})
      };
    case "DISK_SLOW_IO_RESTORE":
      return { faultId, type: "DISK_SLOW_IO_RESTORE", targetId };
    case "DISK_FAILURE":
      return {
        faultId,
        type: "DISK_FAILURE",
        targetId,
        mode: params.mode === "FAIL_ALL_IO" ? "FAIL_ALL_IO" : "FAIL_WRITES",
        ...(typeof params.durationMs === "number" ? { durationMs: params.durationMs } : {})
      };
    case "DISK_RECOVER":
      return { faultId, type: "DISK_RECOVER", targetId };
    case "LINK_DISCONNECT":
      return {
        faultId,
        type: "LINK_DISCONNECT",
        targetId,
        direction: normalizeFaultDirection(params.direction)
      };
    case "LINK_RECONNECT":
      return {
        faultId,
        type: "LINK_RECONNECT",
        targetId,
        direction: normalizeFaultDirection(params.direction)
      };
    case "LINK_LATENCY_SPIKE":
      return {
        faultId,
        type: "LINK_LATENCY_SPIKE",
        targetId,
        direction: normalizeFaultDirection(params.direction),
        addedLatencyMs: typeof params.addedLatencyMs === "number" ? params.addedLatencyMs : 0,
        ...(typeof params.durationMs === "number" ? { durationMs: params.durationMs } : {})
      };
    case "LINK_PACKET_LOSS":
      return {
        faultId,
        type: "LINK_PACKET_LOSS",
        targetId,
        direction: normalizeFaultDirection(params.direction),
        packetLossRate: typeof params.packetLossRate === "number" ? params.packetLossRate : 0,
        ...(typeof params.durationMs === "number" ? { durationMs: params.durationMs } : {})
      };
    default:
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `Unsupported fault command kind: ${kind}`);
  }
}
