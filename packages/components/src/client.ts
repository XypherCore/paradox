import {
  EventPriority,
  MAX_VIRTUAL_TIME_US,
  ParadoxError,
  addSimTimeUs,
  assertSafeJsonStructure,
  deepCloneJson,
  msToUs,
  type SimTimeUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import {
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink,
  type LinkDirectory,
  type NetworkEnvelope,
  type NodeTelemetrySnapshot,
  type OperationKind,
  type SimulationMetricsSink
} from "./messages.js";

export interface ClientWorkloadOptions {
  readonly id: string;
  readonly targetId: string;
  readonly arrivalPattern: "constant" | "poisson" | "burst" | "finite_batch";
  readonly rateRps: number;
  readonly burstConfig?:
    | {
        readonly burstRateRps: number;
        readonly burstDurationMs: number;
        readonly quietDurationMs: number;
      }
    | undefined;
  readonly maxRequests?: number | undefined;
  readonly requestTimeoutMs: number;
  readonly readRatio: number;
  readonly links: LinkDirectory;
  readonly metricsSink?: SimulationMetricsSink | undefined;
}

interface PendingRequestEntry {
  requestId: string;
  sentAtUs: SimTimeUs;
  timeoutEventId: string;
}

interface ClientSerializedSnapshot {
  generated: number;
  completed: number;
  failed: number;
  arrivalsStopped: boolean;
  nextArrivalEventId: string | null;
  pending: PendingRequestEntry[];
}

const CLIENT_ARRIVAL_EVENT = "paradox.client.arrival" as const;
const CLIENT_TIMEOUT_EVENT = "paradox.client.timeout" as const;

/**
 * Single-attempt client workload generator with deterministic/seeded arrival patterns and timeout handling.
 */
export class ClientWorkloadComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "client";

  private readonly targetId: string;
  private arrivalPattern: "constant" | "poisson" | "burst" | "finite_batch";
  private rateRps: number;
  private burstConfig:
    | {
        readonly burstRateUs: number;
        readonly quietRateUs: number;
        readonly burstDurationUs: number;
        readonly cycleUs: number;
        readonly burstRateRps: number;
      }
    | undefined;
  private maxRequests: number | undefined;
  private timeoutUs: SimTimeUs;
  private readRatio: number;
  private readonly links: LinkDirectory;
  private readonly metricsSink: SimulationMetricsSink | undefined;

  private generated = 0;
  private completed = 0;
  private failed = 0;
  private arrivalsStopped = false;
  private nextArrivalEventId: string | null = null;
  private readonly pending = new Map<string, PendingRequestEntry>();

  public constructor(options: ClientWorkloadOptions) {
    this.id = options.id;
    this.targetId = options.targetId;
    this.arrivalPattern = options.arrivalPattern;
    this.rateRps = options.rateRps;
    if (options.burstConfig) {
      this.burstConfig = this.computeBurstParams(options.burstConfig, options.rateRps);
    }
    this.maxRequests = options.maxRequests;
    this.timeoutUs = msToUs(options.requestTimeoutMs);
    this.readRatio = options.readRatio;
    this.links = options.links;
    this.metricsSink = options.metricsSink;
  }

  private computeBurstParams(
    burstCfg: { readonly burstRateRps: number; readonly burstDurationMs: number; readonly quietDurationMs: number },
    quietRateRps: number
  ): NonNullable<ClientWorkloadComponent["burstConfig"]> {
    const burstDurationUs = msToUs(burstCfg.burstDurationMs);
    const quietDurationUs = msToUs(burstCfg.quietDurationMs);
    return {
      burstRateRps: burstCfg.burstRateRps,
      burstRateUs: Math.max(1, Math.round(1_000_000 / burstCfg.burstRateRps)),
      quietRateUs: Math.max(1, Math.round(1_000_000 / quietRateRps)),
      burstDurationUs,
      cycleUs: burstDurationUs + quietDurationUs
    };
  }

  public init(ctx: SimulationContext): void {
    if (this.maxRequests !== undefined && this.maxRequests <= 0) {
      this.arrivalsStopped = true;
      this.nextArrivalEventId = null;
      return;
    }
    const deltaUs =
      this.arrivalPattern === "poisson"
        ? ctx.getPrng(this.id).nextExponentialUs(this.rateRps)
        : 0;

    if (ctx.virtualTimeUs + deltaUs > MAX_VIRTUAL_TIME_US) {
      this.arrivalsStopped = true;
      this.nextArrivalEventId = null;
      return;
    }

    this.nextArrivalEventId = ctx.schedule({
      timestampUs: addSimTimeUs(ctx.virtualTimeUs, deltaUs),
      priority: EventPriority.WORKLOAD_ARRIVAL,
      kind: CLIENT_ARRIVAL_EVENT,
      targetComponentId: this.id,
      causalParentEventId: null
    });
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === CLIENT_ARRIVAL_EVENT) {
      this.handleArrival(event, ctx);
      return;
    }
    if (event.kind === CLIENT_TIMEOUT_EVENT) {
      this.handleTimeout(event.payload as string, event, ctx);
      return;
    }
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.handleResponse(event.payload as NetworkEnvelope, event, ctx);
    }
  }

  public getTelemetry(): NodeTelemetrySnapshot {
    return {
      id: this.id,
      kind: "client",
      availability: "HEALTHY",
      activeSlots: this.pending.size,
      maxSlots: 0,
      queueDepth: 0,
      maxQueueDepth: 0,
      extra: {
        generated: this.generated,
        completed: this.completed,
        failed: this.failed
      }
    };
  }

  public getPendingTimerEventIds(): readonly string[] {
    const ids: string[] = [];
    if (this.nextArrivalEventId !== null) {
      ids.push(this.nextArrivalEventId);
    }
    for (const entry of this.pending.values()) {
      ids.push(entry.timeoutEventId);
    }
    return ids;
  }

  public snapshot(): ClientSerializedSnapshot {
    return {
      generated: this.generated,
      completed: this.completed,
      failed: this.failed,
      arrivalsStopped: this.arrivalsStopped,
      nextArrivalEventId: this.nextArrivalEventId,
      pending: [...this.pending.values()]
        .sort((a, b) => a.requestId.localeCompare(b.requestId))
        .map((p) => deepCloneJson(p))
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid Client snapshot for ${this.id}`);
    }
    const s = state as Partial<ClientSerializedSnapshot>;
    if (
      !Number.isSafeInteger(s.generated) ||
      (s.generated as number) < 0 ||
      !Number.isSafeInteger(s.completed) ||
      (s.completed as number) < 0 ||
      !Number.isSafeInteger(s.failed) ||
      (s.failed as number) < 0 ||
      typeof s.arrivalsStopped !== "boolean" ||
      (s.nextArrivalEventId !== null && typeof s.nextArrivalEventId !== "string") ||
      !Array.isArray(s.pending)
    ) {
      throw new ParadoxError("INVALID_STATE", `Malformed Client snapshot fields for ${this.id}`);
    }
    const nextPending = new Map<string, PendingRequestEntry>();
    for (const raw of s.pending) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParadoxError("INVALID_STATE", `Malformed pending request entry for ${this.id}`);
      }
      const p = deepCloneJson(raw) as Partial<PendingRequestEntry>;
      if (
        typeof p.requestId !== "string" ||
        p.requestId.length === 0 ||
        !Number.isSafeInteger(p.sentAtUs) ||
        (p.sentAtUs as number) < 0 ||
        typeof p.timeoutEventId !== "string" ||
        p.timeoutEventId.length === 0
      ) {
        throw new ParadoxError("INVALID_STATE", `Invalid pending entry in Client snapshot for ${this.id}`);
      }
      nextPending.set(p.requestId, p as PendingRequestEntry);
    }
    this.generated = s.generated as number;
    this.completed = s.completed as number;
    this.failed = s.failed as number;
    this.arrivalsStopped = s.arrivalsStopped;
    this.nextArrivalEventId = s.nextArrivalEventId;
    this.pending.clear();
    for (const [k, v] of nextPending) {
      this.pending.set(k, v);
    }
  }

  public getGeneratedRequestsCount(): number {
    return this.generated;
  }

  public isIdle(): boolean {
    return this.pending.size === 0 && this.arrivalsStopped;
  }

  /**
   * Applies explicit branch-fork workload changes while leaving already in-flight request timeouts intact.
   */
  public reconfigureWorkload(
    patch: {
      readonly arrivalPattern?: "constant" | "poisson" | "burst" | "finite_batch" | undefined;
      readonly rateRps?: number | undefined;
      readonly burstConfig?:
        | {
            readonly burstRateRps: number;
            readonly burstDurationMs: number;
            readonly quietDurationMs: number;
          }
        | undefined;
      readonly maxRequests?: number | undefined;
      readonly requestTimeoutMs?: number | undefined;
      readonly readRatio?: number | undefined;
    },
    ctx: SimulationContext
  ): void {
    if (patch.arrivalPattern !== undefined) {
      this.arrivalPattern = patch.arrivalPattern;
    }
    if (patch.rateRps !== undefined) {
      this.rateRps = patch.rateRps;
    }
    if (patch.burstConfig !== undefined) {
      this.burstConfig = this.computeBurstParams(patch.burstConfig, this.rateRps);
    } else if (patch.rateRps !== undefined && this.burstConfig) {
      this.burstConfig = {
        ...this.burstConfig,
        quietRateUs: Math.max(1, Math.round(1_000_000 / this.rateRps))
      };
    }
    if (patch.maxRequests !== undefined) {
      this.maxRequests = patch.maxRequests;
    }
    if (patch.requestTimeoutMs !== undefined) {
      this.timeoutUs = msToUs(patch.requestTimeoutMs);
    }
    if (patch.readRatio !== undefined) {
      this.readRatio = patch.readRatio;
    }

    if (this.nextArrivalEventId !== null) {
      ctx.cancel(this.nextArrivalEventId);
      this.nextArrivalEventId = null;
    }

    if (this.maxRequests !== undefined && this.generated >= this.maxRequests) {
      this.arrivalsStopped = true;
      return;
    }

    this.arrivalsStopped = false;
    const nextDeltaUs = this.computeNextInterArrivalUs(ctx);
    if (ctx.virtualTimeUs + nextDeltaUs > MAX_VIRTUAL_TIME_US) {
      this.arrivalsStopped = true;
      this.nextArrivalEventId = null;
      return;
    }
    this.nextArrivalEventId = ctx.schedule({
      timestampUs: addSimTimeUs(ctx.virtualTimeUs, nextDeltaUs),
      priority: EventPriority.WORKLOAD_ARRIVAL,
      kind: CLIENT_ARRIVAL_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId
    });
  }

  /**
   * Cancels pending arrivals/timeouts and marks active client requests aborted upon causal node removal.
   */
  public onRemoved(ctx: SimulationContext): void {
    if (this.nextArrivalEventId !== null) {
      ctx.cancel(this.nextArrivalEventId);
      this.nextArrivalEventId = null;
    }
    this.arrivalsStopped = true;
    for (const entry of this.pending.values()) {
      ctx.cancel(entry.timeoutEventId);
      this.failed += 1;
      this.metricsSink?.recordRequestFailed(entry.requestId, ctx.virtualTimeUs, "ENTITY_REMOVED");
      ctx.emitTrace({
        type: "BRANCH_MUTATION_ENTITY_REMOVED",
        componentId: this.id,
        requestId: entry.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: "ENTITY_REMOVED"
      });
    }
    this.pending.clear();
    ctx.emitTrace({
      type: "BRANCH_MUTATION_ENTITY_REMOVED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateAfter: { removed: true }
    });
  }

  private handleArrival(event: SimulationEvent, ctx: SimulationContext): void {
    this.nextArrivalEventId = null;
    if (this.maxRequests !== undefined && this.generated >= this.maxRequests) {
      this.arrivalsStopped = true;
      return;
    }

    this.generated += 1;
    const requestId = `${this.id}-req-${String(this.generated)}`;
    const prng = ctx.getPrng(this.id);
    const operation: OperationKind = prng.nextFloat() < this.readRatio ? "READ" : "WRITE";

    const timeoutAtUs = addSimTimeUs(ctx.virtualTimeUs, this.timeoutUs);
    const timeoutEventId = ctx.schedule({
      timestampUs: timeoutAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: CLIENT_TIMEOUT_EVENT,
      targetComponentId: this.id,
      causalParentEventId: event.eventId,
      payload: requestId
    });

    this.pending.set(requestId, {
      requestId,
      sentAtUs: ctx.virtualTimeUs,
      timeoutEventId
    });
    this.metricsSink?.recordRequestGenerated(requestId, ctx.virtualTimeUs);

    ctx.emitTrace({
      type: "REQUEST_GENERATED",
      componentId: this.id,
      targetId: this.targetId,
      requestId,
      causalParentEventId: event.causalParentEventId,
      details: { operation, timeoutAtUs }
    });

    const messageId = ctx.nextEntityId("msg");
    sendOverLink(ctx, this.links, {
      messageId,
      kind: "CLIENT_REQUEST",
      requestId,
      operation,
      sourceNodeId: this.id,
      targetNodeId: this.targetId,
      replyToNodeId: this.id,
      causalParentEventId: event.eventId
    });

    if (this.maxRequests !== undefined && this.generated >= this.maxRequests) {
      this.arrivalsStopped = true;
      return;
    }

    const nextDeltaUs = this.computeNextInterArrivalUs(ctx);
    if (ctx.virtualTimeUs + nextDeltaUs > MAX_VIRTUAL_TIME_US) {
      this.arrivalsStopped = true;
      this.nextArrivalEventId = null;
      return;
    }
    this.nextArrivalEventId = ctx.schedule({
      timestampUs: addSimTimeUs(ctx.virtualTimeUs, nextDeltaUs),
      priority: EventPriority.WORKLOAD_ARRIVAL,
      kind: CLIENT_ARRIVAL_EVENT,
      targetComponentId: this.id,
      causalParentEventId: event.eventId
    });
  }

  private handleResponse(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    const entry = this.pending.get(envelope.requestId);
    if (!entry) {
      ctx.emitTrace({
        type: "LATE_RESPONSE_IGNORED",
        componentId: this.id,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: event.causalParentEventId
      });
      return;
    }

    this.pending.delete(envelope.requestId);
    ctx.cancel(entry.timeoutEventId);

    if (envelope.ok) {
      this.completed += 1;
      this.metricsSink?.recordRequestCompleted(envelope.requestId, ctx.virtualTimeUs);
      ctx.emitTrace({
        type: "REQUEST_COMPLETED",
        componentId: this.id,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: event.causalParentEventId,
        details: { latencyUs: ctx.virtualTimeUs - entry.sentAtUs }
      });
    } else {
      const reason = envelope.failureReason ?? "REJECTED";
      this.failed += 1;
      this.metricsSink?.recordRequestFailed(envelope.requestId, ctx.virtualTimeUs, reason);
      ctx.emitTrace({
        type: "REQUEST_FAILED",
        componentId: this.id,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: event.causalParentEventId,
        failureReason: reason
      });
    }
  }

  private handleTimeout(requestId: string, event: SimulationEvent, ctx: SimulationContext): void {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return;
    }
    this.pending.delete(requestId);
    this.failed += 1;
    this.metricsSink?.recordRequestFailed(requestId, ctx.virtualTimeUs, "FAILED_TIMEOUT");
    ctx.emitTrace({
      type: "REQUEST_TIMED_OUT",
      componentId: this.id,
      requestId,
      causalParentEventId: event.causalParentEventId,
      failureReason: "FAILED_TIMEOUT"
    });
  }

  private computeNextInterArrivalUs(ctx: SimulationContext): number {
    if (this.arrivalPattern === "poisson") {
      return ctx.getPrng(this.id).nextExponentialUs(this.rateRps);
    }
    if (this.arrivalPattern === "burst" && this.burstConfig && this.burstConfig.cycleUs > 0) {
      const inCycle = ctx.virtualTimeUs % this.burstConfig.cycleUs;
      return inCycle < this.burstConfig.burstDurationUs
        ? this.burstConfig.burstRateUs
        : this.burstConfig.quietRateUs;
    }
    return Math.max(1, Math.round(1_000_000 / this.rateRps));
  }
}
