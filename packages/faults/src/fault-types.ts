import type { ExternalCommandAction, RecordedCommand } from "@paradox/core";

export type FaultDirection = "BOTH" | "FORWARD" | "REVERSE";

export type NodeFaultType = "NODE_CRASH" | "NODE_RECOVER";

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

export type ScheduledFault =
  | NodeCrashFault
  | NodeRecoverFault
  | LinkDisconnectFault
  | LinkReconnectFault
  | LinkLatencySpikeFault
  | LinkPacketLossFault;

export type LiveFaultInput =
  | Omit<NodeCrashFault, "id" | "atTimeMs">
  | Omit<NodeRecoverFault, "id" | "atTimeMs">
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
 * Converts a live fault UI/API command into an engine ExternalCommandAction.
 */
export function faultInputToExternalCommand(input: LiveFaultInput): ExternalCommandAction {
  switch (input.type) {
    case "NODE_CRASH":
    case "NODE_RECOVER":
      return {
        kind: input.type,
        targetId: input.targetId,
        params: {}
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
      throw new Error(`Unsupported fault command kind: ${kind}`);
  }
}
