import { ParadoxError, assertSafeJsonStructure, deepCloneJson, type SimTimeUs, type SimulationContext } from "@paradox/core";

export type OperationKind = "READ" | "WRITE";

export type ReplicationConsistencyMode =
  | "EVENTUAL"
  | "MONOTONIC_READS"
  | "READ_YOUR_WRITES"
  | "PRIMARY_LOCAL_READ";

export interface ReplicationLogEntryMeta {
  readonly epoch: number;
  readonly lsn: number;
  readonly key: string;
  readonly value: string;
  readonly writtenAtUs: SimTimeUs;
}

export interface ReplicationEnvelopeMeta {
  readonly key?: string | undefined;
  readonly value?: string | undefined;
  readonly epoch?: number | undefined;
  readonly lsn?: number | undefined;
  readonly prevEpoch?: number | undefined;
  readonly prevLsn?: number | undefined;
  readonly version?: number | undefined;
  readonly sessionId?: string | undefined;
  readonly clientRequestSeq?: number | undefined;
  readonly minWriteEpoch?: number | undefined;
  readonly minWriteLsn?: number | undefined;
  readonly minReadEpoch?: number | undefined;
  readonly minReadLsn?: number | undefined;
  readonly consistency?: ReplicationConsistencyMode | undefined;
  readonly replicaId?: string | undefined;
  readonly receivedEpoch?: number | undefined;
  readonly receivedLsn?: number | undefined;
  readonly appliedEpoch?: number | undefined;
  readonly appliedLsn?: number | undefined;
  readonly durable?: boolean | undefined;
  readonly acked?: boolean | undefined;
  readonly ackStage?: "LOG_RECEIVED" | "APPLIED" | undefined;
  readonly entries?: readonly ReplicationLogEntryMeta[] | undefined;
  readonly expectedLsn?: number | undefined;
  readonly mismatch?: boolean | undefined;
  readonly staleRejected?: boolean | undefined;
  readonly uncertainTimeout?: boolean | undefined;
  readonly attemptNumber?: number | undefined;
  readonly maxAttempts?: number | undefined;
  readonly attemptTag?: string | undefined;
  readonly logicalDeadlineUs?: SimTimeUs | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly idempotencyFingerprint?: string | undefined;
  readonly idempotentReplay?: boolean | undefined;
  readonly queueSeq?: number | undefined;
  readonly queueItemId?: string | undefined;
  readonly deliveryAttempt?: number | undefined;
  readonly deliveryAttemptId?: string | undefined;
  readonly enqueuedAtLocalUs?: number | undefined;
  readonly senderLocalTimeUs?: number | undefined;
  readonly uncertainOutcome?: boolean | undefined;
}

export type MessageKind =
  | "CLIENT_REQUEST"
  | "CLIENT_RESPONSE"
  | "DB_REQUEST"
  | "DB_RESPONSE"
  | "HEALTH_PROBE"
  | "HEALTH_PROBE_ACK"
  | "REPL_APPEND_REQ"
  | "REPL_APPEND_ACK"
  | "REPL_NACK_GAP"
  | "REPL_FORWARD_READ"
  | "REPL_FORWARD_RESP"
  | "MQ_ENQUEUE"
  | "MQ_ENQUEUE_ACK"
  | "MQ_DELIVER"
  | "MQ_ACK"
  | "MQ_NACK"
  | "RAFT_REQUEST_VOTE"
  | "RAFT_REQUEST_VOTE_RESP"
  | "RAFT_APPEND_ENTRIES"
  | "RAFT_APPEND_ENTRIES_RESP";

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
  readonly meta?: ReplicationEnvelopeMeta | undefined;
  readonly protocolPayload?: Readonly<Record<string, unknown>> | undefined;
  readonly causalParentEventId: string | null;
}

export interface ClientReplicationObservation {
  readonly clientId: string;
  readonly requestId: string;
  readonly operation: OperationKind;
  readonly sessionId: string;
  readonly key: string;
  readonly clientRequestSeq: number;
  readonly consistency: ReplicationConsistencyMode;
  readonly sentAtUs: SimTimeUs;
  readonly respondedAtUs: SimTimeUs;
  readonly ok: boolean;
  readonly failureReason?: string | undefined;
  readonly requiredMinWriteEpoch: number;
  readonly requiredMinWriteLsn: number;
  readonly requiredMinReadEpoch: number;
  readonly requiredMinReadLsn: number;
  readonly observedEpoch?: number | undefined;
  readonly observedLsn?: number | undefined;
  readonly observedValue?: string | undefined;
  readonly servedByNodeId?: string | undefined;
  readonly uncertainTimeout?: boolean | undefined;
}

export interface ClientReplicationSink {
  recordClientResponse?(observation: ClientReplicationObservation, ctx: SimulationContext): void;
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
  readonly kind:
    | "client"
    | "load_balancer"
    | "app_server"
    | "database"
    | "replicated_primary"
    | "replicated_replica"
    | "message_queue"
    | "raft_node";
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
  "HEALTH_PROBE_ACK",
  "REPL_APPEND_REQ",
  "REPL_APPEND_ACK",
  "REPL_NACK_GAP",
  "REPL_FORWARD_READ",
  "REPL_FORWARD_RESP",
  "MQ_ENQUEUE",
  "MQ_ENQUEUE_ACK",
  "MQ_DELIVER",
  "MQ_ACK",
  "MQ_NACK",
  "RAFT_REQUEST_VOTE",
  "RAFT_REQUEST_VOTE_RESP",
  "RAFT_APPEND_ENTRIES",
  "RAFT_APPEND_ENTRIES_RESP"
]);

/**
 * Validates and deep-clones a serialized NetworkEnvelope during snapshot restoration.
 */
export function cloneAndValidateEnvelope(raw: unknown, componentLabel: string): NetworkEnvelope {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ParadoxError("INVALID_STATE", `Malformed NetworkEnvelope in snapshot for ${componentLabel}`);
  }
  const env = deepCloneJson(raw) as Partial<NetworkEnvelope>;
  if (env.meta !== undefined) {
    assertSafeJsonStructure(env.meta);
  }
  if (env.protocolPayload !== undefined) {
    assertSafeJsonStructure(env.protocolPayload);
  }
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
      envelope.kind === "HEALTH_PROBE_ACK" ||
      envelope.kind === "REPL_APPEND_ACK" ||
      envelope.kind === "REPL_NACK_GAP" ||
      envelope.kind === "REPL_FORWARD_RESP" ||
      envelope.kind === "MQ_ENQUEUE_ACK" ||
      envelope.kind === "MQ_ACK" ||
      envelope.kind === "MQ_NACK" ||
      envelope.kind === "RAFT_REQUEST_VOTE_RESP" ||
      envelope.kind === "RAFT_APPEND_ENTRIES_RESP";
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
    throw new ParadoxError(
      "UNKNOWN_LINK",
      `No bidirectional link registered between "${envelope.sourceNodeId}" and "${envelope.targetNodeId}"`
    );
  }
  const comp = ctx.getComponent(linkId) as (NetworkTransmitter & { kind: string }) | undefined;
  if (!comp || typeof comp.transmit !== "function") {
    throw new ParadoxError("INVALID_STATE", `Link component "${linkId}" does not implement NetworkTransmitter`);
  }
  comp.transmit(envelope, ctx);
}

/**
 * Selects the next reachable Raft peer without global oracle access, using only
 * explicitly configured peer identities, optional leaderIdHint from prior replies, and registered links.
 */
export function selectConsensusRedirectPeer(input: {
  readonly ownerId: string;
  readonly peers: readonly string[];
  readonly previousTargetId: string | undefined;
  readonly leaderHint: unknown;
  readonly cursor: number;
  readonly links: LinkDirectory;
}): { readonly targetId: string | undefined; readonly nextCursor: number } {
  const { ownerId, peers, previousTargetId, leaderHint, cursor, links } = input;
  if (
    typeof leaderHint === "string" &&
    leaderHint !== previousTargetId &&
    peers.includes(leaderHint) &&
    links.getLinkId(ownerId, leaderHint) !== undefined
  ) {
    return { targetId: leaderHint, nextCursor: cursor };
  }
  const len = peers.length;
  for (let step = 0; step < len; step++) {
    const idx = (cursor + step) % len;
    const candidate = peers[idx]!;
    if (candidate !== previousTargetId && links.getLinkId(ownerId, candidate) !== undefined) {
      return { targetId: candidate, nextCursor: (idx + 1) % len };
    }
  }
  if (
    previousTargetId &&
    peers.includes(previousTargetId) &&
    links.getLinkId(ownerId, previousTargetId) !== undefined
  ) {
    return { targetId: previousTargetId, nextCursor: cursor };
  }
  return { targetId: undefined, nextCursor: cursor };
}
