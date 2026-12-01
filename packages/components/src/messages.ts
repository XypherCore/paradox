import { ParadoxError, deepCloneJson, type SimTimeUs, type SimulationContext } from "@paradox/core";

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
  recordComponentAvailability?(
    componentId: string,
    atTimeUs: SimTimeUs,
    availability: "HEALTHY" | "CRASHED"
  ): void;
  markComponentRemoved?(componentId: string, atTimeUs: SimTimeUs): void;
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
  private readonly removedPairs = new Set<string>();

  public register(linkId: string, nodeA: string, nodeB: string): void {
    const key = this.pairKey(nodeA, nodeB);
    this.removedPairs.delete(key);
    this.pairToLinkId.set(key, linkId);
  }

  public getLinkId(nodeA: string, nodeB: string): string | undefined {
    return this.pairToLinkId.get(this.pairKey(nodeA, nodeB));
  }

  public unregisterLink(nodeA: string, nodeB: string): boolean {
    const key = this.pairKey(nodeA, nodeB);
    const deleted = this.pairToLinkId.delete(key);
    if (deleted) {
      this.removedPairs.add(key);
    }
    return deleted;
  }

  public wasRemoved(nodeA: string, nodeB: string): boolean {
    return this.removedPairs.has(this.pairKey(nodeA, nodeB));
  }

  private pairKey(a: string, b: string): string {
    return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
  }
}

const VALID_MESSAGE_KINDS: ReadonlySet<string> = new Set([
  "CLIENT_REQUEST",
  "CLIENT_RESPONSE",
  "DB_REQUEST",
  "DB_RESPONSE",
  "HEALTH_PROBE",
  "HEALTH_PROBE_ACK"
]);

/**
 * Validates and deep-clones a serialized NetworkEnvelope during snapshot restoration.
 */
export function cloneAndValidateEnvelope(raw: unknown, componentLabel: string): NetworkEnvelope {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ParadoxError("INVALID_STATE", `Malformed NetworkEnvelope in snapshot for ${componentLabel}`);
  }
  const env = deepCloneJson(raw) as Partial<NetworkEnvelope>;
  if (
    typeof env.messageId !== "string" ||
    env.messageId.length === 0 ||
    typeof env.kind !== "string" ||
    !VALID_MESSAGE_KINDS.has(env.kind) ||
    typeof env.requestId !== "string" ||
    env.requestId.length === 0 ||
    (env.operation !== "READ" && env.operation !== "WRITE") ||
    typeof env.sourceNodeId !== "string" ||
    env.sourceNodeId.length === 0 ||
    typeof env.targetNodeId !== "string" ||
    env.targetNodeId.length === 0 ||
    typeof env.replyToNodeId !== "string" ||
    env.replyToNodeId.length === 0
  ) {
    throw new ParadoxError("INVALID_STATE", `Invalid NetworkEnvelope fields in snapshot for ${componentLabel}`);
  }
  return env as NetworkEnvelope;
}

export const NODE_DELIVERY_EVENT_KIND = "paradox.node.deliver_message" as const;

export function sendOverLink(
  ctx: SimulationContext,
  links: LinkDirectory,
  envelope: NetworkEnvelope
): void {
  const linkId = links.getLinkId(envelope.sourceNodeId, envelope.targetNodeId);
  if (!linkId) {
    const isReplyPacket =
      envelope.kind === "CLIENT_RESPONSE" ||
      envelope.kind === "DB_RESPONSE" ||
      envelope.kind === "HEALTH_PROBE_ACK";
    if (
      links.wasRemoved(envelope.sourceNodeId, envelope.targetNodeId) ||
      isReplyPacket ||
      !ctx.getComponent(envelope.targetNodeId)
    ) {
      ctx.emitTrace({
        type: "BRANCH_MUTATION_PACKET_DROPPED",
        componentId: envelope.sourceNodeId,
        targetId: envelope.targetNodeId,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: envelope.causalParentEventId,
        failureReason: "LINK_REMOVED_DROP",
        details: { messageKind: envelope.kind }
      });
      return;
    }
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
