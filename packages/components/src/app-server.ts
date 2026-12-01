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

export interface ApplicationServerOptions {
  readonly id: string;
  readonly serviceTimeMs: number;
  readonly serviceJitterMs?: number | undefined;
  readonly maxConcurrency: number;
  readonly maxQueueDepth: number;
  readonly downstreamTargetId?: string | undefined;
  readonly downstreamTimeoutMs?: number | undefined;
  readonly links: LinkDirectory;
  readonly metricsSink?: SimulationMetricsSink | undefined;
}

interface ActiveWorkerSlot {
  requestId: string;
  phase: "LOCAL_WORK" | "AWAITING_DB";
  generation: number;
  workTimerId?: string | undefined;
  downstreamTimeoutId?: string | undefined;
  envelope: NetworkEnvelope;
}

interface AppServerSerializedSnapshot {
  availability: "HEALTHY" | "CRASHED";
  generation: number;
  activeSlots: ActiveWorkerSlot[];
  queue: NetworkEnvelope[];
}

const APP_LOCAL_DONE_EVENT = "paradox.app.local_done" as const;
const APP_DOWNSTREAM_TIMEOUT_EVENT = "paradox.app.downstream_timeout" as const;

/**
 * Stateful request processor with worker pool, bounded FIFO queue, downstream blocking, and generation-guarded recovery.
 */
export class ApplicationServerComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "app_server";

  private serviceTimeUs: number;
  private serviceJitterUs: number;
  private maxConcurrency: number;
  private maxQueueDepth: number;
  private downstreamTargetId: string | undefined;
  private downstreamTimeoutUs: number | undefined;
  private readonly links: LinkDirectory;
  private readonly metricsSink: SimulationMetricsSink | undefined;

  private availability: "HEALTHY" | "CRASHED" = "HEALTHY";
  private generation = 1;
  private readonly activeSlots = new Map<string, ActiveWorkerSlot>();
  private queue: NetworkEnvelope[] = [];

  public constructor(options: ApplicationServerOptions) {
    this.id = options.id;
    this.serviceTimeUs = msToUs(options.serviceTimeMs);
    this.serviceJitterUs = options.serviceJitterMs !== undefined ? msToUs(options.serviceJitterMs) : 0;
    this.maxConcurrency = options.maxConcurrency;
    this.maxQueueDepth = options.maxQueueDepth;
    this.downstreamTargetId = options.downstreamTargetId;
    this.downstreamTimeoutUs =
      options.downstreamTimeoutMs !== undefined ? msToUs(options.downstreamTimeoutMs) : undefined;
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
    if (event.kind === APP_LOCAL_DONE_EVENT) {
      const payload = event.payload as { requestId: string; generation: number };
      this.handleLocalDone(payload.requestId, payload.generation, event, ctx);
      return;
    }
    if (event.kind === APP_DOWNSTREAM_TIMEOUT_EVENT) {
      const payload = event.payload as { requestId: string; generation: number };
      this.handleDownstreamTimeout(payload.requestId, payload.generation, event, ctx);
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
      kind: "app_server",
      availability: this.availability,
      activeSlots: this.activeSlots.size,
      maxSlots: this.maxConcurrency,
      queueDepth: this.queue.length,
      maxQueueDepth: this.maxQueueDepth,
      extra: { generation: this.generation }
    };
  }

  public getPendingTimerEventIds(): readonly string[] {
    const ids: string[] = [];
    for (const slot of this.activeSlots.values()) {
      if (slot.workTimerId !== undefined) ids.push(slot.workTimerId);
      if (slot.downstreamTimeoutId !== undefined) ids.push(slot.downstreamTimeoutId);
    }
    return ids;
  }

  public snapshot(): AppServerSerializedSnapshot {
    return {
      availability: this.availability,
      generation: this.generation,
      activeSlots: [...this.activeSlots.values()]
        .sort((a, b) => a.requestId.localeCompare(b.requestId))
        .map((slot) => deepCloneJson(slot)),
      queue: this.queue.map((env) => deepCloneJson(env))
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid ApplicationServer snapshot for ${this.id}`);
    }
    const s = state as Partial<AppServerSerializedSnapshot>;
    if (
      (s.availability !== "HEALTHY" && s.availability !== "CRASHED") ||
      !Number.isSafeInteger(s.generation) ||
      (s.generation as number) < 1 ||
      !Array.isArray(s.activeSlots) ||
      !Array.isArray(s.queue)
    ) {
      throw new ParadoxError("INVALID_STATE", `Malformed ApplicationServer snapshot fields for ${this.id}`);
    }

    const nextSlots = new Map<string, ActiveWorkerSlot>();
    for (const raw of s.activeSlots) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParadoxError("INVALID_STATE", `Malformed activeSlot in ApplicationServer snapshot for ${this.id}`);
      }
      const slot = deepCloneJson(raw) as Partial<ActiveWorkerSlot>;
      if (
        typeof slot.requestId !== "string" ||
        slot.requestId.length === 0 ||
        (slot.phase !== "LOCAL_WORK" && slot.phase !== "AWAITING_DB") ||
        !Number.isSafeInteger(slot.generation) ||
        (slot.generation as number) < 1 ||
        (slot.workTimerId !== undefined && typeof slot.workTimerId !== "string") ||
        (slot.downstreamTimeoutId !== undefined && typeof slot.downstreamTimeoutId !== "string")
      ) {
        throw new ParadoxError("INVALID_STATE", `Invalid activeSlot fields in ApplicationServer snapshot for ${this.id}`);
      }
      const envelope = cloneAndValidateEnvelope(slot.envelope, this.id);
      nextSlots.set(slot.requestId, {
        ...(slot as ActiveWorkerSlot),
        envelope
      });
    }

    const nextQueue = s.queue.map((raw) => cloneAndValidateEnvelope(raw, this.id));

    this.availability = s.availability;
    this.generation = s.generation as number;
    this.activeSlots.clear();
    for (const [k, v] of nextSlots) {
      this.activeSlots.set(k, v);
    }
    this.queue = nextQueue;
  }

  public isIdle(): boolean {
    return this.activeSlots.size === 0 && this.queue.length === 0;
  }

  /**
   * Scales concurrency/queue limits: scale-up admits FIFO queue items; scale-down drains active slots naturally.
   */
  public reconfigureCapacity(
    patch: { readonly maxConcurrency?: number | undefined; readonly maxQueueDepth?: number | undefined },
    ctx: SimulationContext
  ): void {
    if (patch.maxQueueDepth !== undefined) {
      this.maxQueueDepth = patch.maxQueueDepth;
    }
    if (patch.maxConcurrency !== undefined) {
      this.maxConcurrency = patch.maxConcurrency;
      while (this.availability === "HEALTHY" && this.activeSlots.size < this.maxConcurrency && this.queue.length > 0) {
        const nextEnvelope = this.queue.shift()!;
        this.startWorkerSlot(nextEnvelope, ctx.currentEventId, ctx);
      }
    }
    this.reportMetrics(ctx);
  }

  /**
   * Updates processing/downstream defaults for future invocations without invalidating active worker slots.
   */
  public reconfigureProcessing(patch: {
    readonly serviceTimeMs?: number | undefined;
    readonly serviceJitterMs?: number | undefined;
    readonly downstreamTargetId?: string | undefined;
    readonly hasDownstreamTargetId?: boolean | undefined;
    readonly downstreamTimeoutMs?: number | undefined;
    readonly hasDownstreamTimeoutMs?: boolean | undefined;
  }): void {
    if (patch.serviceTimeMs !== undefined) {
      this.serviceTimeUs = msToUs(patch.serviceTimeMs);
    }
    if (patch.serviceJitterMs !== undefined) {
      this.serviceJitterUs = msToUs(patch.serviceJitterMs);
    }
    if (patch.hasDownstreamTargetId) {
      this.downstreamTargetId = patch.downstreamTargetId;
    }
    if (patch.hasDownstreamTimeoutMs) {
      this.downstreamTimeoutUs =
        patch.downstreamTimeoutMs !== undefined ? msToUs(patch.downstreamTimeoutMs) : undefined;
    }
  }

  /**
   * Cancels internal timers, drains queued requests with removal trace events, and freezes component metrics.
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

    if (envelope.kind === "HEALTH_PROBE") {
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "HEALTH_PROBE_ACK",
        requestId: envelope.requestId,
        operation: "READ",
        sourceNodeId: this.id,
        targetNodeId: envelope.replyToNodeId,
        replyToNodeId: this.id,
        correlationTag: envelope.correlationTag,
        ok: true,
        causalParentEventId: event.eventId
      });
      return;
    }

    if (envelope.kind === "DB_RESPONSE") {
      this.handleDatabaseResponse(envelope, event, ctx);
      return;
    }

    if (envelope.kind === "CLIENT_REQUEST") {
      if (this.activeSlots.size < this.maxConcurrency) {
        this.startWorkerSlot(envelope, event.eventId, ctx);
        return;
      }

      if (this.queue.length < this.maxQueueDepth) {
        this.queue.push(envelope);
        this.reportMetrics(ctx);
        ctx.emitTrace({
          type: "REQUEST_QUEUED",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: event.causalParentEventId,
          stateAfter: { queueDepth: this.queue.length, activeSlots: this.activeSlots.size }
        });
        return;
      }

      ctx.emitTrace({
        type: "QUEUE_FULL_503",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId: event.causalParentEventId,
        failureReason: "QUEUE_FULL_503",
        stateAfter: { queueDepth: this.queue.length, maxQueueDepth: this.maxQueueDepth }
      });

      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "CLIENT_RESPONSE",
        requestId: envelope.requestId,
        operation: envelope.operation,
        sourceNodeId: this.id,
        targetNodeId: envelope.replyToNodeId,
        replyToNodeId: this.id,
        ok: false,
        failureReason: "QUEUE_FULL_503",
        causalParentEventId: event.eventId
      });
    }
  }

  private startWorkerSlot(envelope: NetworkEnvelope, causalEventId: string | null, ctx: SimulationContext): void {
    const jitterDelta =
      this.serviceJitterUs > 0 ? ctx.getPrng(this.id).nextInt(0, this.serviceJitterUs + 1) : 0;
    const doneAtUs = addSimTimeUs(ctx.virtualTimeUs, this.serviceTimeUs + jitterDelta);
    const currentGen = this.generation;

    const timerId = ctx.schedule({
      timestampUs: doneAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: APP_LOCAL_DONE_EVENT,
      targetComponentId: this.id,
      causalParentEventId: causalEventId,
      payload: { requestId: envelope.requestId, generation: currentGen }
    });

    this.activeSlots.set(envelope.requestId, {
      requestId: envelope.requestId,
      phase: "LOCAL_WORK",
      generation: currentGen,
      workTimerId: timerId,
      envelope
    });
    this.reportMetrics(ctx);

    ctx.emitTrace({
      type: "APP_PROCESSING_STARTED",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId: ctx.currentCausalParentEventId,
      stateAfter: { activeSlots: this.activeSlots.size, queueDepth: this.queue.length }
    });
  }

  private handleLocalDone(
    requestId: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) {
      return;
    }
    const slot = this.activeSlots.get(requestId);
    if (!slot) {
      return;
    }
    slot.workTimerId = undefined;

    if (this.downstreamTargetId !== undefined) {
      slot.phase = "AWAITING_DB";
      if (this.downstreamTimeoutUs !== undefined) {
        slot.downstreamTimeoutId = ctx.schedule({
          timestampUs: addSimTimeUs(ctx.virtualTimeUs, this.downstreamTimeoutUs),
          priority: EventPriority.COMPONENT_WORK,
          kind: APP_DOWNSTREAM_TIMEOUT_EVENT,
          targetComponentId: this.id,
          causalParentEventId: event.eventId,
          payload: { requestId, generation }
        });
      }

      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "DB_REQUEST",
        requestId,
        operation: slot.envelope.operation,
        sourceNodeId: this.id,
        targetNodeId: this.downstreamTargetId,
        replyToNodeId: this.id,
        correlationTag: String(this.generation),
        causalParentEventId: event.eventId
      });
      return;
    }

    this.finishAndReleaseSlot(slot, true, undefined, event.eventId, ctx);
  }

  private handleDatabaseResponse(
    envelope: NetworkEnvelope,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (envelope.correlationTag !== String(this.generation)) {
      ctx.emitTrace({
        type: "ORPHANED_RESPONSE_IGNORED",
        componentId: this.id,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: event.causalParentEventId,
        details: {
          responseGeneration: envelope.correlationTag,
          currentGeneration: this.generation
        }
      });
      return;
    }

    const slot = this.activeSlots.get(envelope.requestId);
    if (!slot) {
      return;
    }
    if (slot.downstreamTimeoutId !== undefined) {
      ctx.cancel(slot.downstreamTimeoutId);
      slot.downstreamTimeoutId = undefined;
    }
    this.finishAndReleaseSlot(slot, envelope.ok ?? false, envelope.failureReason, event.eventId, ctx);
  }

  private handleDownstreamTimeout(
    requestId: string,
    generation: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (this.availability === "CRASHED" || generation !== this.generation) {
      return;
    }
    const slot = this.activeSlots.get(requestId);
    if (!slot || slot.phase !== "AWAITING_DB") {
      return;
    }
    slot.downstreamTimeoutId = undefined;
    this.finishAndReleaseSlot(slot, false, "DOWNSTREAM_TIMEOUT_504", event.eventId, ctx);
  }

  private finishAndReleaseSlot(
    slot: ActiveWorkerSlot,
    ok: boolean,
    failureReason: string | undefined,
    causalEventId: string,
    ctx: SimulationContext
  ): void {
    this.activeSlots.delete(slot.requestId);

    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "CLIENT_RESPONSE",
      requestId: slot.requestId,
      operation: slot.envelope.operation,
      sourceNodeId: this.id,
      targetNodeId: slot.envelope.replyToNodeId,
      replyToNodeId: this.id,
      ok,
      failureReason,
      causalParentEventId: causalEventId
    });

    if (this.queue.length > 0 && this.availability === "HEALTHY" && this.activeSlots.size < this.maxConcurrency) {
      const nextEnvelope = this.queue.shift()!;
      this.startWorkerSlot(nextEnvelope, causalEventId, ctx);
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
    for (const slot of this.activeSlots.values()) {
      if (slot.workTimerId !== undefined) ctx.cancel(slot.workTimerId);
      if (slot.downstreamTimeoutId !== undefined) ctx.cancel(slot.downstreamTimeoutId);
      ctx.emitTrace({
        type: activeTraceType,
        componentId: this.id,
        requestId: slot.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: reason
      });
    }
    this.activeSlots.clear();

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
        stateAfter: { availability: "CRASHED", activeSlots: 0, queueDepth: 0 },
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
      this.activeSlots.size,
      this.maxConcurrency,
      this.queue.length
    );
  }
}
