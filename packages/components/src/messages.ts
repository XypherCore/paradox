import type { SimTimeUs, SimulationContext } from "@paradox/core";

export type OperationKind = "READ" | "WRITE";

export type MessageKind =
  | "CLIENT_REQUEST"
  | "CLIENT_RESPONSE"
  | "DB_REQUEST"
  | "DB_RESPONSE"
  | "HEALTH_PROBE"
  | "HEALTH_PROBE_ACK";

export interface NetworkEnvelope {
  readonly messageId: string;
  readonly kind: MessageKind;
  readonly requestId: string;
  readonly operation: OperationKind;
  readonly sourceNodeId: string;
  readonly targetNodeId: string;
  readonly replyToNodeId: string;
  readonly correlationTag?: string | undefined;
  readonly ok?: boolean | undefined;
  readonly failureReason?: string | undefined;
  readonly causalParentEventId: string | null;
}

export interface SimulationMetricsSink {
  recordRequestGenerated(requestId: string, sentAtUs: SimTimeUs): void;
  recordRequestCompleted(requestId: string, completedAtUs: SimTimeUs): boolean;
  recordRequestFailed(requestId: string, failedAtUs: SimTimeUs, reason: string): boolean;
  recordComponentState(
    componentId: string,
    atTimeUs: SimTimeUs,
    activeSlots: number,
    maxConcurrency: number,
    queueDepth: number
  ): void;
}

export interface NodeTelemetrySnapshot {
  readonly id: string;
  readonly kind: "client" | "load_balancer" | "app_server" | "database";
  readonly availability: "HEALTHY" | "CRASHED";
  readonly activeSlots: number;
  readonly maxSlots: number;
  readonly queueDepth: number;
  readonly maxQueueDepth: number;
  readonly extra?: Readonly<Record<string, unknown>> | undefined;
}

export interface LinkDirectionTelemetry {
  readonly connectivity: "CONNECTED" | "DISCONNECTED";
  readonly effectiveLatencyMs: number;
  readonly effectivePacketLossRate: number;
  readonly inFlightCount: number;
}

export interface InFlightMessageTelemetry {
  readonly messageId: string;
  readonly linkId: string;
  readonly direction: "FORWARD" | "REVERSE";
  readonly kind: MessageKind;
  readonly requestId: string;
  readonly sentAtUs: SimTimeUs;
  readonly deliverAtUs: SimTimeUs;
}

export interface LinkTelemetrySnapshot {
  readonly id: string;
  readonly sourceId: string;
  readonly targetId: string;
  readonly forward: LinkDirectionTelemetry;
  readonly reverse: LinkDirectionTelemetry;
  readonly inFlightMessages: readonly InFlightMessageTelemetry[];
}

export interface NetworkTransmitter {
  transmit(envelope: NetworkEnvelope, ctx: SimulationContext): void;
  getLinkTelemetry(): LinkTelemetrySnapshot;
}

/**
 * Maps unordered node pairs (nodeA, nodeB) deterministically to their bidirectional link ID.
 */
export class LinkDirectory {
  private readonly pairToLinkId = new Map<string, string>();

  public register(linkId: string, nodeA: string, nodeB: string): void {
    this.pairToLinkId.set(this.pairKey(nodeA, nodeB), linkId);
  }

  public getLinkId(nodeA: string, nodeB: string): string | undefined {
    return this.pairToLinkId.get(this.pairKey(nodeA, nodeB));
  }

  private pairKey(a: string, b: string): string {
    return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
  }
}

export const NODE_DELIVERY_EVENT_KIND = "paradox.node.deliver_message" as const;

export function sendOverLink(
  ctx: SimulationContext,
  links: LinkDirectory,
  envelope: NetworkEnvelope
): void {
  const linkId = links.getLinkId(envelope.sourceNodeId, envelope.targetNodeId);
  if (!linkId) {
    throw new Error(
      `No bidirectional link registered between "${envelope.sourceNodeId}" and "${envelope.targetNodeId}"`
    );
  }
  const comp = ctx.getComponent(linkId) as (NetworkTransmitter & { kind: string }) | undefined;
  if (!comp || typeof comp.transmit !== "function") {
    throw new Error(`Link component "${linkId}" does not implement NetworkTransmitter`);
  }
  comp.transmit(envelope, ctx);
}
