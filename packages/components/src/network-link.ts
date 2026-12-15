import {
  EventPriority,
  ParadoxError,
  addSimTimeUs,
  assertSafeJsonStructure,
  deepCloneJson,
  msToUs,
  usToMs,
  type RecordedCommand,
  type SimTimeUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import {
  FAULT_EVENT_KIND,
  externalCommandToFaultPayload,
  scheduleCommandRestoreIfNeeded,
  type FaultDirection,
  type FaultDispatchPayload
} from "@paradox/faults";
import {
  NODE_DELIVERY_EVENT_KIND,
  cloneAndValidateEnvelope,
  type InFlightMessageTelemetry,
  type LinkDirectionTelemetry,
  type LinkTelemetrySnapshot,
  type NetworkEnvelope,
  type NetworkTransmitter
} from "./messages.js";

export interface LinkDirectionOptions {
  readonly baseLatencyMs: number;
  readonly jitterMs: number;
  readonly packetLossRate: number;
  readonly connectivity: "CONNECTED" | "DISCONNECTED";
  readonly preserveFifoOrder: boolean;
}

export interface BidirectionalNetworkLinkOptions {
  readonly id: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly forward: LinkDirectionOptions;
  readonly reverse: LinkDirectionOptions;
}

export interface LatencySpikeEntry {
  faultId: string;
  addedLatencyUs: number;
}

export interface PacketLossOverrideEntry {
  faultId: string;
  rate: number;
}

export interface InFlightPacket {
  deliveryEventId: string;
  direction: "FORWARD" | "REVERSE";
  sentAtUs: SimTimeUs;
  deliverAtUs: SimTimeUs;
  envelope: NetworkEnvelope;
}

export interface DirectionRuntimeState {
  connectivity: "CONNECTED" | "DISCONNECTED";
  baseLatencyUs: number;
  jitterUs: number;
  basePacketLossRate: number;
  preserveFifoOrder: boolean;
  lastDeliverAtUs: SimTimeUs;
  latencySpikes: LatencySpikeEntry[];
  packetLossOverrides: PacketLossOverrideEntry[];
}

export interface LinkSerializedSnapshot {
  forward: DirectionRuntimeState;
  reverse: DirectionRuntimeState;
  inFlight: InFlightPacket[];
  pendingCommandRestoreIds: string[];
}

function validateDirectionState(raw: unknown, label: string): DirectionRuntimeState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ParadoxError("INVALID_STATE", `Malformed direction state in snapshot for ${label}`);
  }
  const d = deepCloneJson(raw) as Partial<DirectionRuntimeState>;
  if (
    (d.connectivity !== "CONNECTED" && d.connectivity !== "DISCONNECTED") ||
    typeof d.baseLatencyUs !== "number" ||
    !Number.isFinite(d.baseLatencyUs) ||
    d.baseLatencyUs < 0 ||
    typeof d.jitterUs !== "number" ||
    !Number.isFinite(d.jitterUs) ||
    d.jitterUs < 0 ||
    typeof d.basePacketLossRate !== "number" ||
    !Number.isFinite(d.basePacketLossRate) ||
    d.basePacketLossRate < 0 ||
    d.basePacketLossRate > 1 ||
    typeof d.preserveFifoOrder !== "boolean" ||
    !Number.isSafeInteger(d.lastDeliverAtUs) ||
    (d.lastDeliverAtUs as number) < 0 ||
    !Array.isArray(d.latencySpikes) ||
    !Array.isArray(d.packetLossOverrides)
  ) {
    throw new ParadoxError("INVALID_STATE", `Invalid direction fields in snapshot for ${label}`);
  }
  return d as DirectionRuntimeState;
}

const LINK_DELIVER_EVENT = "paradox.link.deliver_packet" as const;

function createDirectionState(opts: LinkDirectionOptions): DirectionRuntimeState {
  return {
    connectivity: opts.connectivity,
    baseLatencyUs: msToUs(opts.baseLatencyMs),
    jitterUs: msToUs(opts.jitterMs),
    basePacketLossRate: opts.packetLossRate,
    preserveFifoOrder: opts.preserveFifoOrder,
    lastDeliverAtUs: 0 as SimTimeUs,
    latencySpikes: [],
    packetLossOverrides: []
  };
}

function effectiveLatencyUs(dir: DirectionRuntimeState): number {
  let added = 0;
  for (const spike of dir.latencySpikes) {
    added += spike.addedLatencyUs;
  }
  return dir.baseLatencyUs + added;
}

function effectivePacketLossRate(dir: DirectionRuntimeState): number {
  const latest = dir.packetLossOverrides[dir.packetLossOverrides.length - 1];
  return latest !== undefined ? latest.rate : dir.basePacketLossRate;
}

/**
 * Bidirectional network channel with independently configurable forward/reverse behavior.
 */
export class BidirectionalNetworkLinkComponent implements SimulationComponent, NetworkTransmitter {
  public readonly id: string;
  public readonly kind = "network_link";
  public readonly sourceId: string;
  public readonly targetId: string;

  private forward: DirectionRuntimeState;
  private reverse: DirectionRuntimeState;
  private readonly inFlight = new Map<string, InFlightPacket>();
  private readonly pendingCommandRestoreIds = new Set<string>();

  public constructor(options: BidirectionalNetworkLinkOptions) {
    this.id = options.id;
    this.sourceId = options.sourceId;
    this.targetId = options.targetId;
    this.forward = createDirectionState(options.forward);
    this.reverse = createDirectionState(options.reverse);
  }

  public init(_ctx: SimulationContext): void {
    // Links are passive until messages or faults arrive.
  }

  public transmit(envelope: NetworkEnvelope, ctx: SimulationContext): void {
    const direction = this.resolveDirection(envelope.sourceNodeId, envelope.targetNodeId);
    const dirState = direction === "FORWARD" ? this.forward : this.reverse;

    if (dirState.connectivity === "DISCONNECTED") {
      ctx.emitTrace({
        type: "MESSAGE_DROPPED_LINK_DOWN",
        componentId: this.id,
        targetId: envelope.targetNodeId,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: ctx.currentCausalParentEventId,
        failureReason: "LINK_DOWN_DROP",
        details: { direction, messageKind: envelope.kind }
      });
      return;
    }

    const lossRate = effectivePacketLossRate(dirState);
    if (lossRate > 0) {
      const prng = ctx.getPrng(`${this.id}:${direction.toLowerCase()}`);
      if (prng.nextFloat() < lossRate) {
        ctx.emitTrace({
          type: "MESSAGE_DROPPED_PACKET_LOSS",
          componentId: this.id,
          targetId: envelope.targetNodeId,
          requestId: envelope.requestId,
          messageId: envelope.messageId,
          causalParentEventId: ctx.currentCausalParentEventId,
          failureReason: "PACKET_LOSS_DROP",
          details: { direction, lossRate, messageKind: envelope.kind }
        });
        return;
      }
    }

    const prng = ctx.getPrng(`${this.id}:${direction.toLowerCase()}`);
    const baseUs = effectiveLatencyUs(dirState);
    const jitterDeltaUs = dirState.jitterUs > 0 ? prng.nextInt(0, dirState.jitterUs + 1) : 0;
    let deliverAtUs = addSimTimeUs(ctx.virtualTimeUs, baseUs + jitterDeltaUs);
    if (dirState.preserveFifoOrder && deliverAtUs < dirState.lastDeliverAtUs) {
      deliverAtUs = dirState.lastDeliverAtUs;
    }
    dirState.lastDeliverAtUs = deliverAtUs;

    const deliveryEventId = ctx.schedule({
      timestampUs: deliverAtUs,
      priority: EventPriority.NETWORK_DELIVERY,
      kind: LINK_DELIVER_EVENT,
      targetComponentId: this.id,
      causalParentEventId: envelope.causalParentEventId,
      payload: envelope.messageId
    });

    this.inFlight.set(envelope.messageId, {
      deliveryEventId,
      direction,
      sentAtUs: ctx.virtualTimeUs,
      deliverAtUs,
      envelope
    });

    ctx.emitTrace({
      type: "MESSAGE_SENT",
      componentId: this.id,
      targetId: envelope.targetNodeId,
      requestId: envelope.requestId,
      messageId: envelope.messageId,
      causalParentEventId: ctx.currentCausalParentEventId,
      details: {
        direction,
        messageKind: envelope.kind,
        deliverAtUs
      }
    });
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === FAULT_EVENT_KIND) {
      this.pendingCommandRestoreIds.delete(event.eventId);
      this.applyFault(event.payload as FaultDispatchPayload, ctx);
      return;
    }
    if (event.kind === LINK_DELIVER_EVENT) {
      const messageId = event.payload as string;
      const packet = this.inFlight.get(messageId);
      if (!packet) {
        return;
      }
      this.inFlight.delete(messageId);

      ctx.emitTrace({
        type: "MESSAGE_DELIVERED",
        componentId: this.id,
        targetId: packet.envelope.targetNodeId,
        requestId: packet.envelope.requestId,
        messageId: packet.envelope.messageId,
        causalParentEventId: event.causalParentEventId,
        details: {
          direction: packet.direction,
          messageKind: packet.envelope.kind
        }
      });

      ctx.dispatchToComponent(packet.envelope.targetNodeId, {
        eventId: event.eventId,
        seq: event.seq,
        timestampUs: event.timestampUs,
        priority: EventPriority.NETWORK_DELIVERY,
        kind: NODE_DELIVERY_EVENT_KIND,
        targetComponentId: packet.envelope.targetNodeId,
        causalParentEventId: event.causalParentEventId,
        payload: {
          ...packet.envelope,
          causalParentEventId: event.causalParentEventId
        } satisfies NetworkEnvelope
      });
    }
  }

  public onExternalCommand(command: RecordedCommand, ctx: SimulationContext): void {
    const payload = externalCommandToFaultPayload(command);
    this.applyFault(payload, ctx);
    const restoreEventId = scheduleCommandRestoreIfNeeded(payload, ctx);
    if (restoreEventId !== null) {
      this.pendingCommandRestoreIds.add(restoreEventId);
    }
  }

  public getLinkTelemetry(): LinkTelemetrySnapshot {
    const forwardInFlight: InFlightMessageTelemetry[] = [];
    let fwdCount = 0;
    let revCount = 0;
    for (const pkt of this.inFlight.values()) {
      if (pkt.direction === "FORWARD") fwdCount += 1;
      else revCount += 1;
      forwardInFlight.push({
        messageId: pkt.envelope.messageId,
        linkId: this.id,
        direction: pkt.direction,
        kind: pkt.envelope.kind,
        requestId: pkt.envelope.requestId,
        sentAtUs: pkt.sentAtUs,
        deliverAtUs: pkt.deliverAtUs
      });
    }
    forwardInFlight.sort((a, b) => a.sentAtUs - b.sentAtUs || a.messageId.localeCompare(b.messageId));

    const fwdTelemetry: LinkDirectionTelemetry = {
      connectivity: this.forward.connectivity,
      effectiveLatencyMs: usToMs(effectiveLatencyUs(this.forward) as SimTimeUs),
      effectivePacketLossRate: effectivePacketLossRate(this.forward),
      inFlightCount: fwdCount
    };
    const revTelemetry: LinkDirectionTelemetry = {
      connectivity: this.reverse.connectivity,
      effectiveLatencyMs: usToMs(effectiveLatencyUs(this.reverse) as SimTimeUs),
      effectivePacketLossRate: effectivePacketLossRate(this.reverse),
      inFlightCount: revCount
    };

    return {
      id: this.id,
      sourceId: this.sourceId,
      targetId: this.targetId,
      forward: fwdTelemetry,
      reverse: revTelemetry,
      inFlightMessages: forwardInFlight
    };
  }

  public getPendingTimerEventIds(): readonly string[] {
    const ids: string[] = [];
    for (const pkt of this.inFlight.values()) {
      ids.push(pkt.deliveryEventId);
    }
    for (const restoreId of this.pendingCommandRestoreIds) {
      ids.push(restoreId);
    }
    return ids;
  }

  public snapshot(): LinkSerializedSnapshot {
    return {
      forward: deepCloneJson(this.forward),
      reverse: deepCloneJson(this.reverse),
      inFlight: [...this.inFlight.values()]
        .sort((a, b) => a.envelope.messageId.localeCompare(b.envelope.messageId))
        .map((pkt) => deepCloneJson(pkt)),
      pendingCommandRestoreIds: [...this.pendingCommandRestoreIds].sort()
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid NetworkLink snapshot for ${this.id}`);
    }
    const s = state as Partial<LinkSerializedSnapshot>;
    if (!Array.isArray(s.inFlight) || !Array.isArray(s.pendingCommandRestoreIds)) {
      throw new ParadoxError("INVALID_STATE", `Malformed NetworkLink snapshot fields for ${this.id}`);
    }

    const nextForward = validateDirectionState(s.forward, `${this.id}:forward`);
    const nextReverse = validateDirectionState(s.reverse, `${this.id}:reverse`);

    const nextInFlight = new Map<string, InFlightPacket>();
    for (const raw of s.inFlight) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParadoxError("INVALID_STATE", `Malformed inFlight packet in NetworkLink snapshot for ${this.id}`);
      }
      const pkt = deepCloneJson(raw) as Partial<InFlightPacket>;
      if (
        typeof pkt.deliveryEventId !== "string" ||
        pkt.deliveryEventId.length === 0 ||
        (pkt.direction !== "FORWARD" && pkt.direction !== "REVERSE") ||
        !Number.isSafeInteger(pkt.sentAtUs) ||
        (pkt.sentAtUs as number) < 0 ||
        !Number.isSafeInteger(pkt.deliverAtUs) ||
        (pkt.deliverAtUs as number) < 0
      ) {
        throw new ParadoxError("INVALID_STATE", `Invalid inFlight packet fields in snapshot for ${this.id}`);
      }
      const envelope = cloneAndValidateEnvelope(pkt.envelope, this.id);
      nextInFlight.set(envelope.messageId, {
        ...(pkt as InFlightPacket),
        envelope
      });
    }

    const nextRestores = new Set<string>();
    for (const restoreId of s.pendingCommandRestoreIds) {
      if (typeof restoreId !== "string" || restoreId.length === 0) {
        throw new ParadoxError("INVALID_STATE", `Malformed pendingCommandRestoreId in snapshot for ${this.id}`);
      }
      nextRestores.add(restoreId);
    }

    this.forward = nextForward;
    this.reverse = nextReverse;
    this.inFlight.clear();
    for (const [k, v] of nextInFlight) {
      this.inFlight.set(k, v);
    }
    this.pendingCommandRestoreIds.clear();
    for (const id of nextRestores) {
      this.pendingCommandRestoreIds.add(id);
    }
  }

  public isIdle(): boolean {
    return this.inFlight.size === 0;
  }

  /**
   * Updates directional latency/jitter/loss/FIFO/connectivity parameters atomically on a forked branch.
   * Existing in-flight deliveries remain scheduled unless connectivity transitions to DISCONNECTED.
   */
  public reconfigureDirectionParams(
    patch: {
      readonly direction: FaultDirection;
      readonly baseLatencyMs?: number | undefined;
      readonly jitterMs?: number | undefined;
      readonly packetLossRate?: number | undefined;
      readonly preserveFifoOrder?: boolean | undefined;
      readonly connectivity?: "CONNECTED" | "DISCONNECTED" | undefined;
    },
    ctx: SimulationContext
  ): void {
    const targets: ("FORWARD" | "REVERSE")[] =
      patch.direction === "BOTH" ? ["FORWARD", "REVERSE"] : [patch.direction];

    for (const dir of targets) {
      const dirState = dir === "FORWARD" ? this.forward : this.reverse;
      if (patch.baseLatencyMs !== undefined) {
        dirState.baseLatencyUs = msToUs(patch.baseLatencyMs);
      }
      if (patch.jitterMs !== undefined) {
        dirState.jitterUs = msToUs(patch.jitterMs);
      }
      if (patch.packetLossRate !== undefined) {
        dirState.basePacketLossRate = patch.packetLossRate;
      }
      if (patch.preserveFifoOrder !== undefined) {
        dirState.preserveFifoOrder = patch.preserveFifoOrder;
      }
      if (patch.connectivity === "DISCONNECTED") {
        this.disconnectDirection(dir, dirState, "branch-mutation", ctx);
      } else if (patch.connectivity === "CONNECTED" && dirState.connectivity !== "CONNECTED") {
        this.reconnectDirection(dir, dirState, "branch-mutation", ctx);
      }
    }
  }

  /**
   * Cancels all in-flight deliveries and pending command restores, marking packets dropped on link removal.
   */
  public onRemoved(ctx: SimulationContext): void {
    this.forward.connectivity = "DISCONNECTED";
    this.reverse.connectivity = "DISCONNECTED";
    for (const pkt of this.inFlight.values()) {
      ctx.cancel(pkt.deliveryEventId);
      ctx.emitTrace({
        type: "BRANCH_MUTATION_PACKET_DROPPED",
        componentId: this.id,
        targetId: pkt.envelope.targetNodeId,
        requestId: pkt.envelope.requestId,
        messageId: pkt.envelope.messageId,
        causalParentEventId: ctx.currentEventId,
        failureReason: "LINK_REMOVED_DROP",
        details: { direction: pkt.direction }
      });
    }
    this.inFlight.clear();
    for (const restoreId of this.pendingCommandRestoreIds) {
      ctx.cancel(restoreId);
    }
    this.pendingCommandRestoreIds.clear();
    ctx.emitTrace({
      type: "BRANCH_MUTATION_ENTITY_REMOVED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateAfter: { removed: true }
    });
  }

  private resolveDirection(sourceNodeId: string, targetNodeId: string): "FORWARD" | "REVERSE" {
    if (sourceNodeId === this.sourceId && targetNodeId === this.targetId) {
      return "FORWARD";
    }
    if (sourceNodeId === this.targetId && targetNodeId === this.sourceId) {
      return "REVERSE";
    }
    throw new ParadoxError(
      "INVALID_TOPOLOGY",
      `Link "${this.id}" (${this.sourceId} <-> ${this.targetId}) cannot transmit ${sourceNodeId} -> ${targetNodeId}`
    );
  }

  private disconnectDirection(
    dir: "FORWARD" | "REVERSE",
    dirState: DirectionRuntimeState,
    faultId: string,
    ctx: SimulationContext
  ): void {
    const prev = dirState.connectivity;
    dirState.connectivity = "DISCONNECTED";
    const droppedIds: string[] = [];
    for (const [msgId, pkt] of this.inFlight.entries()) {
      if (pkt.direction === dir) {
        ctx.cancel(pkt.deliveryEventId);
        droppedIds.push(msgId);
        ctx.emitTrace({
          type: "MESSAGE_DROPPED_LINK_DOWN",
          componentId: this.id,
          targetId: pkt.envelope.targetNodeId,
          requestId: pkt.envelope.requestId,
          messageId: msgId,
          causalParentEventId: ctx.currentEventId,
          failureReason: "LINK_DOWN_DROP",
          details: { direction: dir, faultId, inFlightAborted: true }
        });
      }
    }
    for (const id of droppedIds) {
      this.inFlight.delete(id);
    }
    ctx.emitTrace({
      type: "LINK_DISCONNECTED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateBefore: { direction: dir, connectivity: prev },
      stateAfter: { direction: dir, connectivity: "DISCONNECTED" },
      details: { faultId, droppedInFlightCount: droppedIds.length }
    });
  }

  private reconnectDirection(
    dir: "FORWARD" | "REVERSE",
    dirState: DirectionRuntimeState,
    faultId: string,
    ctx: SimulationContext
  ): void {
    const prev = dirState.connectivity;
    dirState.connectivity = "CONNECTED";
    ctx.emitTrace({
      type: "LINK_RECONNECTED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateBefore: { direction: dir, connectivity: prev },
      stateAfter: { direction: dir, connectivity: "CONNECTED" },
      details: { faultId }
    });
  }

  private applyFault(payload: FaultDispatchPayload, ctx: SimulationContext): void {
    const direction: FaultDirection = "direction" in payload ? payload.direction : "BOTH";
    const targets: ("FORWARD" | "REVERSE")[] =
      direction === "BOTH" ? ["FORWARD", "REVERSE"] : [direction];

    for (const dir of targets) {
      const dirState = dir === "FORWARD" ? this.forward : this.reverse;
      switch (payload.type) {
        case "LINK_DISCONNECT":
          this.disconnectDirection(dir, dirState, payload.faultId, ctx);
          break;
        case "LINK_RECONNECT":
          this.reconnectDirection(dir, dirState, payload.faultId, ctx);
          break;
        case "LINK_LATENCY_SPIKE": {
          const addedLatencyUs = msToUs(payload.addedLatencyMs);
          dirState.latencySpikes.push({ faultId: payload.faultId, addedLatencyUs });
          ctx.emitTrace({
            type: "LINK_LATENCY_SPIKED",
            componentId: this.id,
            causalParentEventId: ctx.currentEventId,
            stateAfter: {
              direction: dir,
              effectiveLatencyMs: usToMs(effectiveLatencyUs(dirState) as SimTimeUs)
            },
            details: { faultId: payload.faultId, addedLatencyMs: payload.addedLatencyMs }
          });
          break;
        }
        case "LINK_LATENCY_RESTORE": {
          dirState.latencySpikes = dirState.latencySpikes.filter((s) => s.faultId !== payload.faultId);
          ctx.emitTrace({
            type: "LINK_LATENCY_RESTORED",
            componentId: this.id,
            causalParentEventId: ctx.currentEventId,
            stateAfter: {
              direction: dir,
              effectiveLatencyMs: usToMs(effectiveLatencyUs(dirState) as SimTimeUs)
            },
            details: { faultId: payload.faultId }
          });
          break;
        }
        case "LINK_PACKET_LOSS": {
          dirState.packetLossOverrides.push({
            faultId: payload.faultId,
            rate: payload.packetLossRate
          });
          ctx.emitTrace({
            type: "LINK_PACKET_LOSS_SET",
            componentId: this.id,
            causalParentEventId: ctx.currentEventId,
            stateAfter: { direction: dir, packetLossRate: effectivePacketLossRate(dirState) },
            details: { faultId: payload.faultId }
          });
          break;
        }
        case "LINK_PACKET_LOSS_RESTORE": {
          dirState.packetLossOverrides = dirState.packetLossOverrides.filter(
            (o) => o.faultId !== payload.faultId
          );
          ctx.emitTrace({
            type: "LINK_PACKET_LOSS_RESTORED",
            componentId: this.id,
            causalParentEventId: ctx.currentEventId,
            stateAfter: { direction: dir, packetLossRate: effectivePacketLossRate(dirState) },
            details: { faultId: payload.faultId }
          });
          break;
        }
        default:
          break;
      }
    }
  }
}
