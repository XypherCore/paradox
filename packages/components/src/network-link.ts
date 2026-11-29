import {
  EventPriority,
  ParadoxError,
  addSimTimeUs,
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

interface LatencySpikeEntry {
  faultId: string;
  addedLatencyUs: number;
}

interface PacketLossOverrideEntry {
  faultId: string;
  rate: number;
}

interface InFlightPacket {
  deliveryEventId: string;
  direction: "FORWARD" | "REVERSE";
  sentAtUs: SimTimeUs;
  deliverAtUs: SimTimeUs;
  envelope: NetworkEnvelope;
}

interface DirectionRuntimeState {
  connectivity: "CONNECTED" | "DISCONNECTED";
  baseLatencyUs: number;
  jitterUs: number;
  basePacketLossRate: number;
  preserveFifoOrder: boolean;
  lastDeliverAtUs: SimTimeUs;
  latencySpikes: LatencySpikeEntry[];
  packetLossOverrides: PacketLossOverrideEntry[];
}

interface LinkSerializedSnapshot {
  forward: DirectionRuntimeState;
  reverse: DirectionRuntimeState;
  inFlight: InFlightPacket[];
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
    scheduleCommandRestoreIfNeeded(payload, ctx);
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

  public snapshot(): LinkSerializedSnapshot {
    return {
      forward: {
        ...this.forward,
        latencySpikes: this.forward.latencySpikes.map((s) => ({ ...s })),
        packetLossOverrides: this.forward.packetLossOverrides.map((o) => ({ ...o }))
      },
      reverse: {
        ...this.reverse,
        latencySpikes: this.reverse.latencySpikes.map((s) => ({ ...s })),
        packetLossOverrides: this.reverse.packetLossOverrides.map((o) => ({ ...o }))
      },
      inFlight: [...this.inFlight.values()]
        .sort((a, b) => a.envelope.messageId.localeCompare(b.envelope.messageId))
        .map((pkt) => ({ ...pkt, envelope: { ...pkt.envelope } }))
    };
  }

  public restore(state: unknown): void {
    const s = state as LinkSerializedSnapshot;
    if (!s || !s.forward || !s.reverse || !Array.isArray(s.inFlight)) {
      throw new ParadoxError("INVALID_STATE", `Invalid NetworkLink snapshot for ${this.id}`);
    }
    this.forward = {
      ...s.forward,
      latencySpikes: s.forward.latencySpikes.map((x) => ({ ...x })),
      packetLossOverrides: s.forward.packetLossOverrides.map((x) => ({ ...x }))
    };
    this.reverse = {
      ...s.reverse,
      latencySpikes: s.reverse.latencySpikes.map((x) => ({ ...x })),
      packetLossOverrides: s.reverse.packetLossOverrides.map((x) => ({ ...x }))
    };
    this.inFlight.clear();
    for (const pkt of s.inFlight) {
      this.inFlight.set(pkt.envelope.messageId, { ...pkt, envelope: { ...pkt.envelope } });
    }
  }

  public isIdle(): boolean {
    return this.inFlight.size === 0;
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

  private applyFault(payload: FaultDispatchPayload, ctx: SimulationContext): void {
    const direction: FaultDirection = "direction" in payload ? payload.direction : "BOTH";
    const targets: ("FORWARD" | "REVERSE")[] =
      direction === "BOTH" ? ["FORWARD", "REVERSE"] : [direction];

    for (const dir of targets) {
      const dirState = dir === "FORWARD" ? this.forward : this.reverse;
      switch (payload.type) {
        case "LINK_DISCONNECT": {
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
                details: { direction: dir, faultId: payload.faultId, inFlightAborted: true }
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
            details: { faultId: payload.faultId, droppedInFlightCount: droppedIds.length }
          });
          break;
        }
        case "LINK_RECONNECT": {
          const prev = dirState.connectivity;
          dirState.connectivity = "CONNECTED";
          ctx.emitTrace({
            type: "LINK_RECONNECTED",
            componentId: this.id,
            causalParentEventId: ctx.currentEventId,
            stateBefore: { direction: dir, connectivity: prev },
            stateAfter: { direction: dir, connectivity: "CONNECTED" },
            details: { faultId: payload.faultId }
          });
          break;
        }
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
