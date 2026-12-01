import {
  EventPriority,
  ParadoxError,
  addSimTimeUs,
  assertSafeJsonStructure,
  deepCloneJson,
  msToUs,
  type RecordedCommand,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import {
  FAULT_EVENT_KIND,
  externalCommandToFaultPayload,
  type FaultDispatchPayload
} from "@paradox/faults";
import {
  NODE_DELIVERY_EVENT_KIND,
  cloneAndValidateEnvelope,
  sendOverLink,
  type LinkDirectory,
  type NetworkEnvelope,
  type NodeTelemetrySnapshot,
  type SimulationMetricsSink
} from "./messages.js";

export interface DatabaseOptions {
  readonly id: string;
  readonly readLatencyMs: number;
  readonly writeLatencyMs: number;
  readonly latencyJitterMs?: number | undefined;
  readonly maxConnections: number;
  readonly maxQueueDepth: number;
  readonly links: LinkDirectory;
  readonly metricsSink?: SimulationMetricsSink | undefined;
}

interface ActiveDbOp {
  requestId: string;
  generation: number;
  timerId: string;
  envelope: NetworkEnvelope;
}

interface DatabaseSerializedSnapshot {
  availability: "HEALTHY" | "CRASHED";
  generation: number;
  activeOps: ActiveDbOp[];
  queue: NetworkEnvelope[];
}

const DB_OP_DONE_EVENT = "paradox.db.op_done" as const;

/**
 * Abstract single-node request-processing store (explicitly does not model commercial DB internals).
 */
export class DatabaseComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "database";

  private readLatencyUs: number;
  private writeLatencyUs: number;
  private jitterUs: number;
  private maxConnections: number;
  private maxQueueDepth: number;
  private readonly links: LinkDirectory;
  private readonly metricsSink: SimulationMetricsSink | undefined;

  private availability: "HEALTHY" | "CRASHED" = "HEALTHY";
  private generation = 1;
  private readonly activeOps = new Map<string, ActiveDbOp>();
  private queue: NetworkEnvelope[] = [];

  public constructor(options: DatabaseOptions) {
    this.id = options.id;
    this.readLatencyUs = msToUs(options.readLatencyMs);
    this.writeLatencyUs = msToUs(options.writeLatencyMs);
    this.jitterUs = options.latencyJitterMs !== undefined ? msToUs(options.latencyJitterMs) : 0;
    this.maxConnections = options.maxConnections;
    this.maxQueueDepth = options.maxQueueDepth;
    this.links = options.links;
    this.metricsSink = options.metricsSink;
  }

  public init(ctx: SimulationContext): void {
    this.reportMetrics(ctx);
    this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, this.availability);
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === FAULT_EVENT_KIND) {
      this.applyFault(event.payload as FaultDispatchPayload, ctx);
      return;
    }
    if (event.kind === DB_OP_DONE_EVENT) {
      const payload = event.payload as { requestId: string; generation: number };
      this.handleOpDone(payload.requestId, payload.generation, event, ctx);
      return;
    }
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.handleNetworkMessage(event.payload as NetworkEnvelope, event, ctx);
    }
  }

  public onExternalCommand(command: RecordedCommand, ctx: SimulationContext): void {
    this.applyFault(externalCommandToFaultPayload(command), ctx);
  }

  public getTelemetry(): NodeTelemetrySnapshot {
    return {
      id: this.id,
      kind: "database",
      availability: this.availability,
      activeSlots: this.activeOps.size,
      maxSlots: this.maxConnections,
      queueDepth: this.queue.length,
      maxQueueDepth: this.maxQueueDepth,
      extra: { generation: this.generation }
    };
  }

  public getPendingTimerEventIds(): readonly string[] {
    return [...this.activeOps.values()].map((op) => op.timerId);
  }

  public snapshot(): DatabaseSerializedSnapshot {
    return {
      availability: this.availability,
      generation: this.generation,
      activeOps: [...this.activeOps.values()]
        .sort((a, b) => a.requestId.localeCompare(b.requestId))
        .map((op) => deepCloneJson(op)),
      queue: this.queue.map((env) => deepCloneJson(env))
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid Database snapshot for ${this.id}`);
    }
    const s = state as Partial<DatabaseSerializedSnapshot>;
    if (
      (s.availability !== "HEALTHY" && s.availability !== "CRASHED") ||
      !Number.isSafeInteger(s.generation) ||
      (s.generation as number) < 1 ||
      !Array.isArray(s.activeOps) ||
      !Array.isArray(s.queue)
    ) {
      throw new ParadoxError("INVALID_STATE", `Malformed Database snapshot fields for ${this.id}`);
    }

    const nextOps = new Map<string, ActiveDbOp>();
    for (const raw of s.activeOps) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParadoxError("INVALID_STATE", `Malformed activeOp in Database snapshot for ${this.id}`);
      }
      const op = deepCloneJson(raw) as Partial<ActiveDbOp>;
      if (
        typeof op.requestId !== "string" ||
        op.requestId.length === 0 ||
        !Number.isSafeInteger(op.generation) ||
        (op.generation as number) < 1 ||
        typeof op.timerId !== "string" ||
        op.timerId.length === 0
      ) {
        throw new ParadoxError("INVALID_STATE", `Invalid activeOp fields in Database snapshot for ${this.id}`);
      }
      const envelope = cloneAndValidateEnvelope(op.envelope, this.id);
      nextOps.set(op.requestId, {
        ...(op as ActiveDbOp),
        envelope
      });
    }

    const nextQueue = s.queue.map((raw) => cloneAndValidateEnvelope(raw, this.id));

    this.availability = s.availability;
    this.generation = s.generation as number;
    this.activeOps.clear();
    for (const [k, v] of nextOps) {
      this.activeOps.set(k, v);
    }
    this.queue = nextQueue;
  }

  public isIdle(): boolean {
    return this.activeOps.size === 0 && this.queue.length === 0;
  }

  /**
   * Scales DB connections/queue depth: scale-up admits FIFO queue items; scale-down drains naturally.
   */
  public reconfigureCapacity(
    patch: { readonly maxConnections?: number | undefined; readonly maxQueueDepth?: number | undefined },
    ctx: SimulationContext
  ): void {
    if (patch.maxQueueDepth !== undefined) {
      this.maxQueueDepth = patch.maxQueueDepth;
    }
    if (patch.maxConnections !== undefined) {
      this.maxConnections = patch.maxConnections;
      while (this.availability === "HEALTHY" && this.activeOps.size < this.maxConnections && this.queue.length > 0) {
        const next = this.queue.shift()!;
        this.startOp(next, ctx.currentEventId, ctx);
      }
    }
    this.reportMetrics(ctx);
  }

  /**
   * Updates DB latency/jitter settings for subsequent operations.
   */
  public reconfigureProcessing(patch: {
    readonly readLatencyMs?: number | undefined;
    readonly writeLatencyMs?: number | undefined;
    readonly latencyJitterMs?: number | undefined;
  }): void {
    if (patch.readLatencyMs !== undefined) {
      this.readLatencyUs = msToUs(patch.readLatencyMs);
    }
    if (patch.writeLatencyMs !== undefined) {
      this.writeLatencyUs = msToUs(patch.writeLatencyMs);
    }
    if (patch.latencyJitterMs !== undefined) {
      this.jitterUs = msToUs(patch.latencyJitterMs);
    }
  }

  /**
   * Cancels active DB op timers, clears queue with causal removal trace events, and freezes component metrics.
   */
  public onRemoved(ctx: SimulationContext): void {
    this.drainActiveAndQueued("ENTITY_REMOVED", "BRANCH_MUTATION_ENTITY_REMOVED", "BRANCH_MUTATION_ENTITY_REMOVED", ctx);
    this.metricsSink?.markComponentRemoved?.(this.id, ctx.virtualTimeUs);
    ctx.emitTrace({
      type: "BRANCH_MUTATION_ENTITY_REMOVED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateAfter: { removed: true }
    });
  }

  private handleNetworkMessage(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    if (this.availability === "CRASHED") {
      ctx.emitTrace({
        type: "NODE_UNAVAILABLE_DROPPED",
        componentId: this.id,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: event.causalParentEventId,
        failureReason: "NODE_CRASHED_DROP"
      });
      return;
    }

    if (envelope.kind !== "DB_REQUEST") {
      return;
    }

    if (this.activeOps.size < this.maxConnections) {
      this.startOp(envelope, event.eventId, ctx);
      return;
    }

    if (this.queue.length < this.maxQueueDepth) {
      this.queue.push(envelope);
      this.reportMetrics(ctx);
      ctx.emitTrace({
        type: "DB_QUERY_QUEUED",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId: event.causalParentEventId,
        stateAfter: { queueDepth: this.queue.length, activeConnections: this.activeOps.size }
      });
      return;
    }

    ctx.emitTrace({
      type: "DB_SATURATED_503",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId: event.causalParentEventId,
      failureReason: "DB_SATURATED_503",
      stateAfter: { activeConnections: this.activeOps.size, queueDepth: this.queue.length }
    });

    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "DB_RESPONSE",
      requestId: envelope.requestId,
      operation: envelope.operation,
      sourceNodeId: this.id,
      targetNodeId: envelope.replyToNodeId,
      replyToNodeId: this.id,
      correlationTag: envelope.correlationTag,
      ok: false,
      failureReason: "DB_SATURATED_503",
      causalParentEventId: event.eventId
    });
  }

  private startOp(envelope: NetworkEnvelope, causalEventId: string | null, ctx: SimulationContext): void {
    const baseUs = envelope.operation === "READ" ? this.readLatencyUs : this.writeLatencyUs;
    const jitterDelta = this.jitterUs > 0 ? ctx.getPrng(this.id).nextInt(0, this.jitterUs + 1) : 0;
    const doneAtUs = addSimTimeUs(ctx.virtualTimeUs, baseUs + jitterDelta);
    const currentGen = this.generation;

    const timerId = ctx.schedule({
      timestampUs: doneAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: DB_OP_DONE_EVENT,
      targetComponentId: this.id,
      causalParentEventId: causalEventId,
      payload: { requestId: envelope.requestId, generation: currentGen }
    });

    this.activeOps.set(envelope.requestId, {
      requestId: envelope.requestId,
      generation: currentGen,
      timerId,
      envelope
    });
    this.reportMetrics(ctx);

    ctx.emitTrace({
      type: "DB_OP_STARTED",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId: ctx.currentCausalParentEventId,
      details: { operation: envelope.operation, activeConnections: this.activeOps.size }
    });
  }

  private handleOpDone(
    requestId: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) {
      return;
    }
    const op = this.activeOps.get(requestId);
    if (!op) {
      return;
    }
    this.activeOps.delete(requestId);

    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "DB_RESPONSE",
      requestId,
      operation: op.envelope.operation,
      sourceNodeId: this.id,
      targetNodeId: op.envelope.replyToNodeId,
      replyToNodeId: this.id,
      correlationTag: op.envelope.correlationTag,
      ok: true,
      causalParentEventId: event.eventId
    });

    if (this.queue.length > 0 && this.availability === "HEALTHY" && this.activeOps.size < this.maxConnections) {
      const next = this.queue.shift()!;
      this.startOp(next, event.eventId, ctx);
    } else {
      this.reportMetrics(ctx);
    }
  }

  private drainActiveAndQueued(
    reason: string,
    activeTraceType: string,
    queuedTraceType: string,
    ctx: SimulationContext
  ): void {
    for (const op of this.activeOps.values()) {
      ctx.cancel(op.timerId);
      ctx.emitTrace({
        type: activeTraceType,
        componentId: this.id,
        requestId: op.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.activeOps.clear();

    for (const queued of this.queue) {
      ctx.emitTrace({
        type: queuedTraceType,
        componentId: this.id,
        requestId: queued.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.queue = [];
    this.reportMetrics(ctx);
  }

  private applyFault(payload: FaultDispatchPayload, ctx: SimulationContext): void {
    if (payload.type === "NODE_CRASH" && this.availability !== "CRASHED") {
      this.availability = "CRASHED";
      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "CRASHED");
      this.drainActiveAndQueued("NODE_CRASHED_DROP", "OPERATION_ABORTED_CRASH", "REQUEST_LOST_IN_CRASH", ctx);

      ctx.emitTrace({
        type: "NODE_CRASHED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "HEALTHY" },
        stateAfter: { availability: "CRASHED" },
        details: { faultId: payload.faultId }
      });
    } else if (payload.type === "NODE_RECOVER" && this.availability !== "HEALTHY") {
      this.availability = "HEALTHY";
      this.generation += 1;
      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "HEALTHY");
      this.reportMetrics(ctx);
      ctx.emitTrace({
        type: "NODE_RECOVERED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "CRASHED" },
        stateAfter: { availability: "HEALTHY", generation: this.generation },
        details: { faultId: payload.faultId }
      });
    }
  }

  private reportMetrics(ctx: SimulationContext): void {
    this.metricsSink?.recordComponentState(
      this.id,
      ctx.virtualTimeUs,
      this.activeOps.size,
      this.maxConnections,
      this.queue.length
    );
  }
}
