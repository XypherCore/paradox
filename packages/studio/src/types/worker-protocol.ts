import type { InFlightMessageTelemetry, LinkTelemetrySnapshot, NodeTelemetrySnapshot } from "@paradox/components";
import type { ParadoxErrorCode, RecordedCommand, RunStatus, SimTimeUs } from "@paradox/core";
import type { LiveFaultInput } from "@paradox/faults";
import type { MetricsSnapshot } from "@paradox/metrics";
import type { ExperimentDefinitionV1, ValidationIssue } from "@paradox/schema";
import type { TraceEvent, TraceFilter } from "@paradox/trace";

export type PlaybackSpeed = "0.25x" | "0.5x" | "1x" | "2x" | "5x" | "MAX";

export const PLAYBACK_SPEED_OPTIONS: readonly PlaybackSpeed[] = [
  "0.25x",
  "0.5x",
  "1x",
  "2x",
  "5x",
  "MAX"
] as const;

export function playbackSpeedToMultiplier(speed: PlaybackSpeed): number {
  switch (speed) {
    case "0.25x":
      return 0.25;
    case "0.5x":
      return 0.5;
    case "1x":
      return 1;
    case "2x":
      return 2;
    case "5x":
      return 5;
    case "MAX":
      return Number.POSITIVE_INFINITY;
  }
}

export interface FaultTimelineMarker {
  readonly id: string;
  readonly timestampUs: SimTimeUs;
  readonly faultType: string;
  readonly targetId: string;
  readonly direction?: string | undefined;
  readonly source: "SCHEDULED" | "LIVE_COMMAND";
}

export interface WorkerErrorInfo {
  readonly code: ParadoxErrorCode | "WORKER_CRASH" | "VALIDATION_ERROR" | "UNKNOWN_ERROR";
  readonly message: string;
  readonly details?: unknown;
  readonly issues?: readonly ValidationIssue[] | undefined;
}

export interface SimulationTelemetrySnapshot {
  readonly runStatus: RunStatus;
  readonly virtualTimeUs: SimTimeUs;
  readonly eventsProcessed: number;
  readonly pendingEventsCount: number;
  readonly recordedCommands: readonly RecordedCommand[];
  readonly nodeTelemetry: readonly NodeTelemetrySnapshot[];
  readonly linkTelemetry: readonly LinkTelemetrySnapshot[];
  readonly metrics: MetricsSnapshot | null;
  readonly faultMarkers: readonly FaultTimelineMarker[];
  readonly traceDelta: readonly TraceEvent[];
  readonly traceReset: boolean;
  readonly traceTotalSize: number;
  readonly traceMaxEvents: number;
  readonly traceTruncated: boolean;
  readonly traceEvictedCount: number;
  readonly canonicalStateHash?: string | undefined;
  readonly error?: WorkerErrorInfo | undefined;
  readonly networkLockdownActive: boolean;
}

export type WorkerCommand =
  | {
      readonly type: "INIT";
      readonly requestId: string;
      readonly experiment: ExperimentDefinitionV1;
    }
  | {
      readonly type: "RUN";
      readonly requestId: string;
      readonly playbackSpeed: PlaybackSpeed;
    }
  | {
      readonly type: "PAUSE";
      readonly requestId: string;
    }
  | {
      readonly type: "STEP";
      readonly requestId: string;
    }
  | {
      readonly type: "SET_SPEED";
      readonly requestId: string;
      readonly playbackSpeed: PlaybackSpeed;
    }
  | {
      readonly type: "INJECT_FAULT";
      readonly requestId: string;
      readonly fault: LiveFaultInput;
    }
  | {
      readonly type: "RESET";
      readonly requestId: string;
    }
  | {
      readonly type: "QUERY_TRACE";
      readonly requestId: string;
      readonly filter: TraceFilter;
      readonly offset?: number | undefined;
      readonly limit?: number | undefined;
    }
  | {
      readonly type: "GET_CAUSAL_CHAIN";
      readonly requestId: string;
      readonly traceId: string;
    }
  | {
      readonly type: "PING";
      readonly requestId: string;
    };

export type WorkerOutboundMessage =
  | {
      readonly type: "ACK";
      readonly requestId: string;
    }
  | {
      readonly type: "ERROR";
      readonly requestId?: string | undefined;
      readonly error: WorkerErrorInfo;
    }
  | {
      readonly type: "TELEMETRY";
      readonly immediate: boolean;
      readonly snapshot: SimulationTelemetrySnapshot;
    }
  | {
      readonly type: "TRACE_QUERY_RESULT";
      readonly requestId: string;
      readonly totalMatched: number;
      readonly events: readonly TraceEvent[];
      readonly traceTruncated: boolean;
      readonly evictedCount: number;
    }
  | {
      readonly type: "CAUSAL_CHAIN_RESULT";
      readonly requestId: string;
      readonly targetEvent: TraceEvent | null;
      readonly ancestors: readonly TraceEvent[];
      readonly descendants: readonly TraceEvent[];
    }
  | {
      readonly type: "PONG";
      readonly requestId: string;
      readonly lockdownActive: boolean;
    };

export type { InFlightMessageTelemetry, LinkTelemetrySnapshot, NodeTelemetrySnapshot };
