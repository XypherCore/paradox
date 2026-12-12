import type { SimTimeUs } from "./clock.js";
import { MAX_VIRTUAL_TIME_US } from "./clock.js";
import type { PrngStateTuple, Sfc32Prng } from "./prng.js";

export enum EventPriority {
  SYSTEM_FAULT = 0,
  EXTERNAL_COMMAND = 5,
  LIFECYCLE_HEALTHCHECK = 10,
  NETWORK_DELIVERY = 20,
  COMPONENT_WORK = 30,
  WORKLOAD_ARRIVAL = 40,
  METRICS_SAMPLE = 50
}

export type RunStatus =
  | "IDLE"
  | "RUNNING"
  | "PAUSED"
  | "COMPLETED_BY_CONDITION"
  | "ABORTED_LIMIT_EXCEEDED"
  | "ABORTED_SAFETY_TIMEOUT"
  | "ABORTED_USER_CANCEL"
  | "FAILED_INTERNAL";

export interface ResourceLimits {
  readonly maxNodes: number;
  readonly maxLinks: number;
  readonly maxVirtualTimeUs: SimTimeUs;
  readonly maxPendingEvents: number;
  readonly maxSimulationEvents: number;
  readonly maxSameTimestampEvents: number;
  readonly maxQueueDepthPerComponent: number;
  readonly maxTraceEvents: number;
  readonly maxTrackedRequestLatencies: number;
}

export const MAX_SYSTEM_COMPONENTS = 16 as const;

export const HARD_RESOURCE_CEILINGS: ResourceLimits = {
  maxNodes: 64,
  maxLinks: 128,
  maxVirtualTimeUs: MAX_VIRTUAL_TIME_US,
  maxPendingEvents: 100_000,
  maxSimulationEvents: 1_000_000,
  maxSameTimestampEvents: 10_000,
  maxQueueDepthPerComponent: 10_000,
  maxTraceEvents: 100_000,
  maxTrackedRequestLatencies: 100_000
} as const;

export const DEFAULT_RESOURCE_LIMITS: ResourceLimits = {
  maxNodes: 32,
  maxLinks: 64,
  maxVirtualTimeUs: (300_000_000 as SimTimeUs),
  maxPendingEvents: 50_000,
  maxSimulationEvents: 250_000,
  maxSameTimestampEvents: 10_000,
  maxQueueDepthPerComponent: 1_000,
  maxTraceEvents: 50_000,
  maxTrackedRequestLatencies: 50_000
} as const;

export interface TerminationCondition {
  readonly maxVirtualTimeUs?: SimTimeUs;
  readonly maxEventsProcessed?: number;
  readonly maxGeneratedRequests?: number;
  readonly stopWhenIdle?: boolean;
}

export interface SimulationEvent {
  readonly eventId: string;
  readonly seq: number;
  readonly timestampUs: SimTimeUs;
  readonly priority: EventPriority;
  readonly kind: string;
  readonly targetComponentId: string;
  readonly causalParentEventId: string | null;
  readonly payload: unknown;
}

export interface ScheduleEventInput {
  readonly timestampUs: SimTimeUs;
  readonly priority: EventPriority;
  readonly kind: string;
  readonly targetComponentId: string;
  readonly causalParentEventId?: string | null;
  readonly payload?: unknown;
}

export interface ExternalCommandAction {
  readonly kind: string;
  readonly targetId: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export interface RecordedCommand {
  readonly commandSeq: number;
  readonly atTimeUs: SimTimeUs;
  readonly afterSeq: number;
  readonly action: ExternalCommandAction;
}

export interface TraceEventInput {
  readonly eventId: string;
  readonly seq: number;
  readonly virtualTimeUs: SimTimeUs;
  readonly type: string;
  readonly componentId: string;
  readonly targetId?: string;
  readonly requestId?: string;
  readonly messageId?: string;
  readonly causalParentEventId: string | null;
  readonly stateBefore?: unknown;
  readonly stateAfter?: unknown;
  readonly failureReason?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface TraceRecorder {
  record(entry: TraceEventInput): void;
  getAnchor?(): TraceAnchor;
  restoreAnchor?(anchor: TraceAnchor): void;
  snapshot(): unknown;
  restore(state: unknown): void;
}

export interface TraceAnchor {
  readonly nextTraceSeq: number;
  readonly evictedCount: number;
  readonly traceTruncated: boolean;
  readonly tracePrefixDigest: string;
}

export interface MetricsHook {
  onBeforeSnapshot?(): void;
  sample?(atTimeUs: SimTimeUs): void;
  snapshot(): unknown;
  restore(state: unknown): void;
  reset?(): void;
}

export interface SimulationContext {
  readonly virtualTimeUs: SimTimeUs;
  readonly currentEventId: string | null;
  readonly currentCausalParentEventId: string | null;
  readonly currentSeq: number;
  schedule(input: ScheduleEventInput): string;
  cancel(eventId: string): boolean;
  nextEntityId(prefix: string): string;
  getPrng(streamKey: string): Sfc32Prng;
  emitTrace(entry: Omit<TraceEventInput, "eventId" | "seq" | "virtualTimeUs"> & { readonly eventId?: string }): void;
  dispatchToComponent(componentId: string, event: SimulationEvent): void;
  getComponent(componentId: string): SimulationComponent | undefined;
}

export interface SimulationComponent {
  readonly id: string;
  readonly kind: string;
  init(ctx: SimulationContext): void;
  onEvent(event: SimulationEvent, ctx: SimulationContext): void;
  onExternalCommand?(command: RecordedCommand, ctx: SimulationContext): void;
  snapshot(): unknown;
  restore(state: unknown): void;
  getPendingTimerEventIds?(): readonly string[];
  getGeneratedRequestsCount?(): number;
  isIdle?(): boolean;
}

export interface SnapshotIntegrity {
  readonly algorithm: "SHA-256";
  readonly snapshotDigest: string;
}

export interface SimulationSnapshot {
  readonly snapshotFormatVersion: 2;
  readonly engineVersion: string;
  readonly experimentSchemaVersion: string;
  readonly masterSeed: string | number;
  readonly integrity: SnapshotIntegrity;
  readonly virtualTimeUs: SimTimeUs;
  readonly lastProcessedSeq: number;
  readonly nextEventSeq: number;
  readonly nextEntitySeq: number;
  readonly nextCommandSeq: number;
  readonly eventsProcessed: number;
  readonly sameTimestampEventCount: number;
  readonly atTimestampBoundary: boolean;
  readonly runStatus: RunStatus;
  readonly prngStates: Readonly<Record<string, PrngStateTuple>>;
  readonly pendingEvents: readonly SimulationEvent[];
  readonly componentsState: Readonly<Record<string, unknown>>;
  readonly recordedCommands: readonly RecordedCommand[];
  readonly replayCursor: number;
  readonly traceAnchor: TraceAnchor;
  readonly metricsState: unknown;
}
