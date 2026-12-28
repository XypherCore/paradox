import {
  EventPriority,
  ParadoxError,
  addSimTimeUs,
  assertSafeJsonStructure,
  canonicalStringify,
  deepCloneJson,
  msToUs,
  sha256Hex,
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
  type FaultDispatchPayload
} from "@paradox/faults";
import {
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink,
  type LinkDirectory,
  type NetworkEnvelope,
  type NodeTelemetrySnapshot,
  type ReplicationEnvelopeMeta,
  type SimulationMetricsSink
} from "@paradox/components";
import {
  DiskIoFaultModel,
  LocalClockModel,
  applyNodeResilienceFault,
  type DiskIoFaultSnapshot,
  type LocalClockSnapshot,
  type PendingLocalTimer
} from "@paradox/resilience";
import type { ConsensusSummaryView } from "@paradox/metrics";
import type { VersionedKvEntry } from "../types.js";
import type { RaftInvariantMonitor } from "./raft-invariants.js";
import {
  RAFT_RESOURCE_CEILINGS,
  computeRaftCommandDigest,
  computeSafeFollowerCommitIndex,
  validateConsensusConfig,
  type AppendEntriesRequest,
  type AppendEntriesResponse,
  type RaftEntryKind,
  type RaftLogEntry,
  type RaftPersistenceMode,
  type RaftReadConsistencyPolicy,
  type RaftRole,
  type RequestVoteRequest,
  type RequestVoteResponse
} from "./raft-types.js";

const RAFT_ELECTION_TIMEOUT_EVENT = "paradox.raft.election_timeout" as const;
const RAFT_HEARTBEAT_TICK_EVENT = "paradox.raft.heartbeat_tick" as const;
const RAFT_PERSIST_DONE_EVENT = "paradox.raft.persist_done" as const;

export interface RaftConsensusReconfigurePatch {
  readonly readConsistency?: string | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly electionTimeoutMinMs?: number | undefined;
  readonly electionTimeoutMaxMs?: number | undefined;
  readonly diskFlushLatencyMs?: number | undefined;
}

export interface RaftLogEntryPreview {
  readonly index: number;
  readonly term: number;
  readonly entryKind: RaftEntryKind;
  readonly key?: string | undefined;
  readonly value?: string | undefined;
  readonly requestId?: string | undefined;
  readonly committed: boolean;
  readonly applied: boolean;
}

export interface RaftKvEntryPreview {
  readonly key: string;
  readonly value: string;
  readonly appliedTerm: number;
  readonly appliedIndex: number;
  readonly version: number;
}

export interface RaftPeerProgressView {
  readonly peerId: string;
  readonly nextIndex: number;
  readonly matchIndex: number;
  readonly lagEntries: number;
}

export interface RaftPendingClientOpPreview {
  readonly logIndex: number;
  readonly term: number;
  readonly entryKind: RaftEntryKind;
  readonly requestId: string;
  readonly key: string;
  readonly replyToNodeId: string;
  readonly admittedAtUs: SimTimeUs;
}

export interface RaftNodeInspectionSnapshot {
  readonly nodeId: string;
  readonly clusterId: string;
  readonly branchId: string;
  readonly availability: "HEALTHY" | "CRASHED";
  readonly role: RaftRole;
  readonly currentTerm: number;
  readonly durableTerm: number;
  readonly votedFor: string | null;
  readonly durableVotedFor: string | null;
  readonly leaderIdHint: string | null;
  readonly clusterNodeIds: readonly string[];
  readonly quorumSize: number;
  readonly commitIndex: number;
  readonly lastApplied: number;
  readonly durableLogLength: number;
  readonly volatileLogLength: number;
  readonly haltedByDiskFailure: boolean;
  readonly diskFailureMode: string;
  readonly diskSlowActive: boolean;
  readonly clockOffsetMs: number;
  readonly readConsistency: RaftReadConsistencyPolicy;
  readonly storageMode: RaftPersistenceMode;
  readonly crashGeneration: number;
  readonly leaderTenureGen: number;
  readonly pendingPersistCount: number;
  readonly outboundRpcCount: number;
  readonly totalKvKeys: number;
  readonly logTruncatedCount: number;
  readonly logPreview: readonly RaftLogEntryPreview[];
  readonly kvPreview: readonly RaftKvEntryPreview[];
  readonly peerProgress: readonly RaftPeerProgressView[];
  readonly pendingClientOpsPreview: readonly RaftPendingClientOpPreview[];
}

export interface RaftNodeOptions {
  readonly id: string;
  readonly clusterId: string;
  readonly branchId?: string | undefined;
  readonly clusterNodeIds: readonly string[];
  readonly storageMode?: string | undefined;
  readonly readConsistency?: string | undefined;
  readonly enablePreVote?: boolean | undefined;
  readonly heartbeatIntervalMs: number;
  readonly electionTimeoutMinMs: number;
  readonly electionTimeoutMaxMs: number;
  readonly diskFlushLatencyMs?: number | undefined;
  readonly maxLogEntries?: number | undefined;
  readonly maxPendingAppendEntriesPerPeer?: number | undefined;
  readonly maxPendingPersistenceOpsPerNode?: number | undefined;
  readonly links: LinkDirectory;
  readonly metricsSink?: SimulationMetricsSink | undefined;
  readonly invariantMonitor?: RaftInvariantMonitor | undefined;
}

export interface DurableRaftState {
  currentTerm: number;
  votedFor: string | null;
  log: RaftLogEntry[];
}

export type PersistAction =
  | { readonly kind: "NONE" }
  | { readonly kind: "CANDIDATE_SELF_VOTE_AND_BROADCAST"; readonly tenureGen: number }
  | {
      readonly kind: "REPLY_REQUEST_VOTE";
      readonly req: RequestVoteRequest;
      readonly replyToNodeId: string;
      readonly grantVote: boolean;
      readonly causalEventId: string | null;
    }
  | {
      readonly kind: "REPLY_APPEND_ENTRIES";
      readonly req: AppendEntriesRequest;
      readonly replyToNodeId: string;
      readonly success: boolean;
      readonly matchIndex: number;
      readonly conflictTerm?: number | undefined;
      readonly conflictIndex?: number | undefined;
      readonly causalEventId: string | null;
    }
  | { readonly kind: "LEADER_NOOP_SELF_MATCH"; readonly tenureGen: number; readonly noopIndex: number }
  | {
      readonly kind: "LEADER_ENTRY_SELF_MATCH";
      readonly tenureGen: number;
      readonly entryIndex: number;
      readonly term: number;
    };

export interface PersistQueueItem {
  readonly persistId: string;
  readonly persistKind: "VOTE" | "TERM_FENCE" | "LOG_APPEND" | "LOG_TRUNCATE_APPEND";
  readonly term: number;
  readonly crashGeneration: number;
  readonly targetVotedFor: string | null;
  readonly targetLog?: readonly RaftLogEntry[] | undefined;
  readonly onDurableAction: PersistAction;
}

export interface PendingOutboundRpc {
  readonly rpcId: string;
  readonly rpcSeq: number;
  readonly kind: "REQUEST_VOTE" | "APPEND_ENTRIES";
  readonly targetPeerId: string;
  readonly term: number;
  readonly leaderTenureGen: number;
  readonly sentAtUs: SimTimeUs;
  readonly prevLogIndex: number;
  readonly expectedMatchEnd: number;
}

export interface PendingRaftClientOp {
  readonly logIndex: number;
  readonly term: number;
  readonly leaderTenureGen: number;
  readonly entryKind: RaftEntryKind;
  readonly requestId: string;
  readonly replyToNodeId: string;
  readonly originKind: "CLIENT_REQUEST" | "DB_REQUEST";
  readonly correlationTag?: string | undefined;
  readonly key: string;
  readonly value?: string | undefined;
  readonly envelopeMeta?: ReplicationEnvelopeMeta | undefined;
  readonly causalEventId: string | null;
  readonly admittedAtUs: SimTimeUs;
}

export interface RaftNodeSerializedSnapshot {
  readonly availability: "HEALTHY" | "CRASHED";
  readonly role: RaftRole;
  readonly clusterId: string;
  readonly branchId: string;
  readonly crashGeneration: number;
  readonly persistGeneration: number;
  readonly leaderTenureGen: number;
  readonly nextRpcSeq: number;
  readonly nextPersistSeq: number;
  readonly volatileTerm: number;
  readonly volatileVotedFor: string | null;
  readonly volatileLog: readonly RaftLogEntry[];
  readonly durableState: DurableRaftState;
  readonly kv: ReadonlyArray<readonly [string, VersionedKvEntry]>;
  readonly pendingClientOps: readonly PendingRaftClientOp[];
  readonly lastVotePersistId: string | null;
  readonly leaderIdHint: string | null;
  readonly commitIndex: number;
  readonly lastApplied: number;
  readonly votersGrantedThisElection: readonly string[];
  readonly nextIndex: ReadonlyArray<readonly [string, number]>;
  readonly matchIndex: ReadonlyArray<readonly [string, number]>;
  readonly outboundRpcs: readonly PendingOutboundRpc[];
  readonly inFlightPersist: PersistQueueItem | null;
  readonly inFlightPersistTimerId: string | null;
  readonly pendingPersistQueue: readonly PersistQueueItem[];
  readonly electionTimerEventId: string | null;
  readonly electionTargetLocalUs: number | null;
  readonly heartbeatTimerEventId: string | null;
  readonly heartbeatTargetLocalUs: number | null;
  readonly electionWins: number;
  readonly electionsStarted: number;
  readonly votesGrantedCount: number;
  readonly staleRpcsIgnored: number;
  readonly stalePersistencesIgnored: number;
  readonly diskIoErrors: number;
  readonly clientWritesAdmitted: number;
  readonly clientLoggedReadsAdmitted: number;
  readonly staleLocalReadsServed: number;
  readonly nonLeaderRejections: number;
  readonly diskAbortedClientOps: number;
  readonly committedEntriesCount: number;
  readonly appliedEntriesCount: number;
  readonly appliedClientOpsCount: number;
  readonly readConsistency?: RaftReadConsistencyPolicy | undefined;
  readonly heartbeatIntervalUs?: number | undefined;
  readonly electionTimeoutMinUs?: number | undefined;
  readonly electionTimeoutMaxUs?: number | undefined;
  readonly diskFlushLatencyUs?: number | undefined;
  readonly localClock: LocalClockSnapshot;
  readonly diskModel: DiskIoFaultSnapshot;
  readonly pendingCommandRestoreIds?: readonly string[] | undefined;
}

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function validateLogEntries(entries: readonly RaftLogEntry[], label: string): RaftLogEntry[] {
  const result: RaftLogEntry[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (
      !e ||
      typeof e !== "object" ||
      !Number.isSafeInteger(e.index) ||
      e.index !== i + 1 ||
      !Number.isSafeInteger(e.term) ||
      e.term < 1 ||
      (e.entryKind !== "NOOP" && e.entryKind !== "WRITE" && e.entryKind !== "READ") ||
      typeof e.commandDigest !== "string"
    ) {
      throw new ParadoxError("INVALID_STATE", `Malformed RaftLogEntry at ${label}[${String(i)}]`);
    }
    result.push(deepCloneJson(e));
  }
  return result;
}

/**
 * Phase P5.2 canonical Figure 2 fixed-membership Raft protocol component inside @paradox/protocols:
 * - DURABLE_ATOMIC_FSYNC serialized single-flight persistence pipeline coupled with DiskIoFaultModel
 * - Term/crash-generation fencing of obsolete persistence continuations and RPCs
 * - Randomized Sfc32Prng election timeouts on LocalClockModel (reschedulable under CLOCK_SKEW)
 * - Log-freshness RequestVote restrictions and unique-voter majority tracking
 * - Leader heartbeats and term-fenced AppendEntries communication over BidirectionalNetworkLinkComponent
 */
export class RaftNodeComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "raft_node";

  private readonly clusterId: string;
  private branchId: string;
  private readonly clusterNodeIds: readonly string[];
  private readonly peerIds: readonly string[];
  private readonly quorumSize: number;
  private readonly storageMode: RaftPersistenceMode = "DURABLE_ATOMIC_FSYNC";
  private readConsistency: RaftReadConsistencyPolicy;

  private heartbeatIntervalUs: number;
  private electionTimeoutMinUs: number;
  private electionTimeoutMaxUs: number;
  private diskFlushLatencyUs: number;
  private readonly maxLogEntries: number;
  private readonly maxPendingAppendEntriesPerPeer: number;
  private readonly maxPendingPersistenceOpsPerNode: number;

  private readonly links: LinkDirectory;
  private readonly metricsSink: SimulationMetricsSink | undefined;
  private readonly invariantMonitor: RaftInvariantMonitor | undefined;

  private readonly localClock = new LocalClockModel();
  private readonly diskModel = new DiskIoFaultModel();

  private availability: "HEALTHY" | "CRASHED" = "HEALTHY";
  private role: RaftRole = "FOLLOWER";
  private crashGeneration = 1;
  private persistGeneration = 0;
  private leaderTenureGen = 0;
  private nextRpcSeq = 1;
  private nextPersistSeq = 1;

  private volatileTerm = 0;
  private volatileVotedFor: string | null = null;
  private volatileLog: RaftLogEntry[] = [];
  private durableState: DurableRaftState = {
    currentTerm: 0,
    votedFor: null,
    log: []
  };
  private lastVotePersistId: string | null = null;

  private leaderIdHint: string | null = null;
  private commitIndex = 0;
  private lastApplied = 0;

  private readonly votersGrantedThisElection = new Set<string>();
  private readonly nextIndex = new Map<string, number>();
  private readonly matchIndex = new Map<string, number>();
  private readonly outboundRpcs = new Map<string, PendingOutboundRpc>();
  private readonly kv = new Map<string, VersionedKvEntry>();
  private readonly pendingClientOps = new Map<number, PendingRaftClientOp>();

  private inFlightPersist: PersistQueueItem | null = null;
  private inFlightPersistTimerId: string | null = null;
  private pendingPersistQueue: PersistQueueItem[] = [];

  private electionTimerEventId: string | null = null;
  private electionTargetLocalUs: number | null = null;
  private heartbeatTimerEventId: string | null = null;
  private heartbeatTargetLocalUs: number | null = null;

  private electionWins = 0;
  private electionsStarted = 0;
  private votesGrantedCount = 0;
  private staleRpcsIgnored = 0;
  private stalePersistencesIgnored = 0;
  private diskIoErrors = 0;
  private clientWritesAdmitted = 0;
  private clientLoggedReadsAdmitted = 0;
  private staleLocalReadsServed = 0;
  private nonLeaderRejections = 0;
  private diskAbortedClientOps = 0;
  private committedEntriesCount = 0;
  private appliedEntriesCount = 0;
  private appliedClientOpsCount = 0;
  private readonly pendingCommandRestoreIds = new Set<string>();

  public constructor(options: RaftNodeOptions) {
    if (!options.clusterNodeIds.includes(options.id)) {
      throw new ParadoxError(
        "INVALID_TOPOLOGY",
        `RaftNode "${options.id}" is missing from clusterNodeIds for cluster "${options.clusterId}"`
      );
    }

    const quorum = validateConsensusConfig({
      clusterId: options.clusterId,
      nodeIds: options.clusterNodeIds,
      storageMode: options.storageMode ?? "DURABLE_ATOMIC_FSYNC",
      readConsistency: options.readConsistency,
      enablePreVote: options.enablePreVote,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      electionTimeoutMinMs: options.electionTimeoutMinMs,
      electionTimeoutMaxMs: options.electionTimeoutMaxMs,
      maxLogEntries: options.maxLogEntries,
      maxPendingAppendEntriesPerPeer: options.maxPendingAppendEntriesPerPeer,
      maxPendingPersistenceOpsPerNode: options.maxPendingPersistenceOpsPerNode
    });

    this.id = options.id;
    this.clusterId = options.clusterId;
    this.branchId = options.branchId ?? "trunk";
    this.clusterNodeIds = [...options.clusterNodeIds];
    this.peerIds = options.clusterNodeIds.filter((pid) => pid !== options.id);
    this.quorumSize = quorum;
    this.readConsistency = (options.readConsistency ?? "READ_AS_LOG_ENTRY") as RaftReadConsistencyPolicy;

    this.heartbeatIntervalUs = msToUs(options.heartbeatIntervalMs);
    this.electionTimeoutMinUs = msToUs(options.electionTimeoutMinMs);
    this.electionTimeoutMaxUs = msToUs(options.electionTimeoutMaxMs);
    this.diskFlushLatencyUs = msToUs(options.diskFlushLatencyMs ?? 1);
    this.maxLogEntries = options.maxLogEntries ?? RAFT_RESOURCE_CEILINGS.defaultMaxLogEntries;
    this.maxPendingAppendEntriesPerPeer =
      options.maxPendingAppendEntriesPerPeer ?? RAFT_RESOURCE_CEILINGS.defaultMaxPendingAppendEntriesPerPeer;
    this.maxPendingPersistenceOpsPerNode =
      options.maxPendingPersistenceOpsPerNode ?? RAFT_RESOURCE_CEILINGS.defaultMaxPendingPersistenceOpsPerNode;

    this.links = options.links;
    this.metricsSink = options.metricsSink;
    this.invariantMonitor = options.invariantMonitor;
  }

  public init(ctx: SimulationContext): void {
    this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, this.availability);
    this.reportMetrics(ctx);

    this.invariantMonitor?.recordObservation({
      kind: "NODE_REGISTERED",
      clusterId: this.clusterId,
      branchId: this.branchId,
      nodeId: this.id,
      storageMode: this.storageMode,
      timestampUs: ctx.virtualTimeUs,
      eventSeq: ctx.currentSeq
    });

    if (this.availability === "HEALTHY" && this.role !== "LEADER" && this.electionTimerEventId === null) {
      this.scheduleElectionTimer(ctx);
    }
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === FAULT_EVENT_KIND) {
      this.pendingCommandRestoreIds.delete(event.eventId);
      this.applyFault(event.payload as FaultDispatchPayload, ctx);
      return;
    }

    if (event.kind === RAFT_ELECTION_TIMEOUT_EVENT) {
      if (event.eventId !== this.electionTimerEventId) return;
      this.electionTimerEventId = null;
      this.electionTargetLocalUs = null;
      if (this.availability === "HEALTHY" && this.role !== "LEADER") {
        this.startElection(ctx);
      }
      return;
    }

    if (event.kind === RAFT_HEARTBEAT_TICK_EVENT) {
      if (event.eventId !== this.heartbeatTimerEventId) return;
      this.heartbeatTimerEventId = null;
      this.heartbeatTargetLocalUs = null;
      if (this.availability === "HEALTHY" && this.role === "LEADER") {
        // D-12d: Retry current-term election NOOP on heartbeat tick if a prior transient DISK_FAILURE rolled it back.
        const hasCurrentTermEntry = this.volatileLog.some((e) => e.term === this.volatileTerm);
        const hasPendingNoop =
          (this.inFlightPersist?.term === this.volatileTerm &&
            this.inFlightPersist.onDurableAction.kind === "LEADER_NOOP_SELF_MATCH") ||
          this.pendingPersistQueue.some(
            (q) => q.term === this.volatileTerm && q.onDurableAction.kind === "LEADER_NOOP_SELF_MATCH"
          );
        if (!hasCurrentTermEntry && !hasPendingNoop && this.volatileLog.length < this.maxLogEntries) {
          const noopIdx = this.volatileLog.length + 1;
          this.volatileLog.push({
            index: noopIdx,
            term: this.volatileTerm,
            entryKind: "NOOP",
            commandDigest: computeRaftCommandDigest("NOOP")
          });
          this.enqueuePersistence(
            {
              persistKind: "LOG_APPEND",
              term: this.volatileTerm,
              targetVotedFor: this.durableState.votedFor,
              targetLog: this.volatileLog,
              onDurableAction: {
                kind: "LEADER_NOOP_SELF_MATCH",
                tenureGen: this.leaderTenureGen,
                noopIndex: noopIdx
              }
            },
            ctx
          );
        }
        this.broadcastAppendEntriesToAllPeers(ctx);
        this.scheduleHeartbeatTimer(ctx);
      }
      return;
    }

    if (event.kind === RAFT_PERSIST_DONE_EVENT) {
      const p = event.payload as { persistId: string; crashGeneration: number };
      this.handlePersistDone(p.persistId, p.crashGeneration, event, ctx);
      return;
    }

    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.handleNetworkMessage(event.payload as NetworkEnvelope, event, ctx);
    }
  }

  public onExternalCommand(command: RecordedCommand, ctx: SimulationContext): void {
    const payload = externalCommandToFaultPayload(command);
    const restoreEventId = scheduleCommandRestoreIfNeeded(payload, ctx);
    if (restoreEventId !== null) {
      this.pendingCommandRestoreIds.add(restoreEventId);
    }
    this.applyFault(payload, ctx);
  }

  public onRemoved(ctx: SimulationContext): void {
    this.availability = "CRASHED";
    this.cancelAllTimers(ctx);
    this.pendingPersistQueue = [];
    this.inFlightPersist = null;
    this.outboundRpcs.clear();
    this.votersGrantedThisElection.clear();
  }

  public getPendingTimerEventIds(): readonly string[] {
    const ids: string[] = [];
    if (this.electionTimerEventId !== null) ids.push(this.electionTimerEventId);
    if (this.heartbeatTimerEventId !== null) ids.push(this.heartbeatTimerEventId);
    if (this.inFlightPersistTimerId !== null) ids.push(this.inFlightPersistTimerId);
    for (const restoreId of this.pendingCommandRestoreIds) {
      ids.push(restoreId);
    }
    return ids;
  }

  public isIdle(): boolean {
    return (
      this.inFlightPersist === null &&
      this.pendingPersistQueue.length === 0 &&
      this.outboundRpcs.size === 0 &&
      this.pendingClientOps.size === 0
    );
  }

  public getClusterId(): string {
    return this.clusterId;
  }

  public getBranchId(): string {
    return this.branchId;
  }

  public getClusterNodeIds(): readonly string[] {
    return [...this.clusterNodeIds];
  }

  /**
   * Returns a strictly bounded, read-only snapshot of live Raft node logs, KV state,
   * replication indices, and pending client ops derived exclusively from runtime state.
   */
  public getConsensusInspection(maxEntries = 24): RaftNodeInspectionSnapshot {
    const cap = Math.max(1, Math.min(64, Math.trunc(maxEntries)));
    const logLen = this.durableState.log.length;
    const logSliceStart = Math.max(0, logLen - cap);
    const logPreview: RaftLogEntryPreview[] = this.durableState.log
      .slice(logSliceStart)
      .map((entry) => ({
        index: entry.index,
        term: entry.term,
        entryKind: entry.entryKind,
        ...(entry.key !== undefined ? { key: entry.key } : {}),
        ...(entry.value !== undefined ? { value: entry.value } : {}),
        ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}),
        committed: entry.index <= this.commitIndex,
        applied: entry.index <= this.lastApplied
      }));

    const sortedKvKeys = [...this.kv.keys()].sort();
    const kvPreview: RaftKvEntryPreview[] = sortedKvKeys.slice(0, cap).map((key) => {
      const entry = this.kv.get(key)!;
      return {
        key: entry.key,
        value: entry.value,
        appliedTerm: entry.epoch,
        appliedIndex: entry.lsn,
        version: entry.version
      };
    });

    const peerProgress: RaftPeerProgressView[] =
      this.role === "LEADER"
        ? this.peerIds.map((peerId) => {
            const matchIdx = this.matchIndex.get(peerId) ?? 0;
            const nextIdx = this.nextIndex.get(peerId) ?? logLen + 1;
            return {
              peerId,
              nextIndex: nextIdx,
              matchIndex: matchIdx,
              lagEntries: Math.max(0, logLen - matchIdx)
            };
          })
        : [];

    const pendingClientOpsPreview: RaftPendingClientOpPreview[] = [...this.pendingClientOps.values()]
      .sort((a, b) => a.logIndex - b.logIndex)
      .slice(0, cap)
      .map((op) => ({
        logIndex: op.logIndex,
        term: op.term,
        entryKind: op.entryKind,
        requestId: op.requestId,
        key: op.key,
        replyToNodeId: op.replyToNodeId,
        admittedAtUs: op.admittedAtUs
      }));

    const diskFailureMode = this.diskModel.getFailureMode();
    return {
      nodeId: this.id,
      clusterId: this.clusterId,
      branchId: this.branchId,
      availability: this.availability,
      role: this.role,
      currentTerm: this.volatileTerm,
      durableTerm: this.durableState.currentTerm,
      votedFor: this.volatileVotedFor,
      durableVotedFor: this.durableState.votedFor,
      leaderIdHint: this.leaderIdHint,
      clusterNodeIds: [...this.clusterNodeIds],
      quorumSize: this.quorumSize,
      commitIndex: this.commitIndex,
      lastApplied: this.lastApplied,
      durableLogLength: logLen,
      volatileLogLength: this.volatileLog.length,
      haltedByDiskFailure: diskFailureMode === "FAIL_ALL_IO",
      diskFailureMode,
      diskSlowActive: this.diskModel.isSlowActive(),
      clockOffsetMs: this.localClock.getOffsetMs(),
      readConsistency: this.readConsistency,
      storageMode: this.storageMode,
      crashGeneration: this.crashGeneration,
      leaderTenureGen: this.leaderTenureGen,
      pendingPersistCount: this.pendingPersistQueue.length,
      outboundRpcCount: this.outboundRpcs.size,
      totalKvKeys: sortedKvKeys.length,
      logTruncatedCount: logSliceStart,
      logPreview,
      kvPreview,
      peerProgress,
      pendingClientOpsPreview
    };
  }

  public setBranchId(nextBranchId: string): void {
    if (nextBranchId.trim().length === 0) {
      throw new ParadoxError("INVALID_BRANCH_MUTATION", "Consensus branchId must be non-empty");
    }
    this.branchId = nextBranchId;
  }

  /**
   * Reconfigures consensus timing and read consistency deterministically from current fork point onward
   * without retroactively invalidating durable logs, committed indices, or in-flight RPC history.
   */
  public reconfigureConsensusConfig(patch: RaftConsensusReconfigurePatch, ctx: SimulationContext): void {
    const nextReadConsistency = patch.readConsistency ?? this.readConsistency;
    const nextHbMs = patch.heartbeatIntervalMs ?? this.heartbeatIntervalUs / 1000;
    const nextMinMs = patch.electionTimeoutMinMs ?? this.electionTimeoutMinUs / 1000;
    const nextMaxMs = patch.electionTimeoutMaxMs ?? this.electionTimeoutMaxUs / 1000;
    const nextDiskMs = patch.diskFlushLatencyMs ?? this.diskFlushLatencyUs / 1000;

    validateConsensusConfig({
      clusterId: this.clusterId,
      nodeIds: this.clusterNodeIds,
      storageMode: this.storageMode,
      readConsistency: nextReadConsistency,
      heartbeatIntervalMs: nextHbMs,
      electionTimeoutMinMs: nextMinMs,
      electionTimeoutMaxMs: nextMaxMs,
      maxLogEntries: this.maxLogEntries,
      maxPendingAppendEntriesPerPeer: this.maxPendingAppendEntriesPerPeer,
      maxPendingPersistenceOpsPerNode: this.maxPendingPersistenceOpsPerNode
    });

    if (!Number.isFinite(nextDiskMs) || nextDiskMs < 0) {
      throw new ParadoxError("INVALID_BRANCH_MUTATION", "Raft diskFlushLatencyMs must be finite >= 0");
    }

    this.readConsistency = nextReadConsistency as RaftReadConsistencyPolicy;
    this.heartbeatIntervalUs = msToUs(nextHbMs);
    this.electionTimeoutMinUs = msToUs(nextMinMs);
    this.electionTimeoutMaxUs = msToUs(nextMaxMs);
    this.diskFlushLatencyUs = msToUs(nextDiskMs);

    if (this.availability === "HEALTHY") {
      if (this.role === "LEADER") {
        this.scheduleHeartbeatTimer(ctx);
      } else {
        this.scheduleElectionTimer(ctx);
      }
    }

    ctx.emitTrace({
      type: "RAFT_CONFIG_UPDATED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      details: {
        clusterId: this.clusterId,
        branchId: this.branchId,
        readConsistency: this.readConsistency,
        heartbeatIntervalMs: nextHbMs,
        electionTimeoutMinMs: nextMinMs,
        electionTimeoutMaxMs: nextMaxMs,
        diskFlushLatencyMs: nextDiskMs
      }
    });
  }

  public getRole(): RaftRole {
    return this.role;
  }

  public getCurrentTerm(): number {
    return this.volatileTerm;
  }

  public getDurableTerm(): number {
    return this.durableState.currentTerm;
  }

  public getVotedFor(): string | null {
    return this.volatileVotedFor;
  }

  public getDurableVotedFor(): string | null {
    return this.durableState.votedFor;
  }

  public getDurableLog(): readonly RaftLogEntry[] {
    return this.durableState.log.map((e) => ({ ...e }));
  }

  public getLeaderIdHint(): string | null {
    return this.leaderIdHint;
  }

  public getMatchIndex(peerId: string): number {
    return this.matchIndex.get(peerId) ?? 0;
  }

  public getNextIndex(peerId: string): number {
    return this.nextIndex.get(peerId) ?? 1;
  }

  public getCommitIndex(): number {
    return this.commitIndex;
  }

  public getLastApplied(): number {
    return this.lastApplied;
  }

  public getKvEntry(key: string): VersionedKvEntry | undefined {
    const entry = this.kv.get(key);
    return entry ? { ...entry } : undefined;
  }

  public getAllKvEntries(): readonly VersionedKvEntry[] {
    return [...this.kv.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((entry) => ({ ...entry }));
  }

  public getTelemetry(): NodeTelemetrySnapshot {
    return {
      id: this.id,
      kind: "raft_node",
      availability: this.availability,
      activeSlots: this.inFlightPersist !== null ? 1 : 0,
      maxSlots: 1,
      queueDepth: this.pendingPersistQueue.length,
      maxQueueDepth: this.maxPendingPersistenceOpsPerNode,
      extra: {
        clusterId: this.clusterId,
        branchId: this.branchId,
        role: this.role,
        currentTerm: this.volatileTerm,
        durableTerm: this.durableState.currentTerm,
        votedFor: this.volatileVotedFor,
        durableVotedFor: this.durableState.votedFor,
        leaderIdHint: this.leaderIdHint,
        commitIndex: this.commitIndex,
        lastApplied: this.lastApplied,
        durableLogLength: this.durableState.log.length,
        kvKeyCount: this.kv.size,
        pendingClientOpsCount: this.pendingClientOps.size,
        readConsistency: this.readConsistency,
        storageMode: this.storageMode,
        crashGeneration: this.crashGeneration,
        leaderTenureGen: this.leaderTenureGen,
        electionsStarted: this.electionsStarted,
        electionWins: this.electionWins,
        votesGrantedCount: this.votesGrantedCount,
        staleRpcsIgnored: this.staleRpcsIgnored,
        stalePersistencesIgnored: this.stalePersistencesIgnored,
        diskIoErrors: this.diskIoErrors,
        clientWritesAdmitted: this.clientWritesAdmitted,
        clientLoggedReadsAdmitted: this.clientLoggedReadsAdmitted,
        staleLocalReadsServed: this.staleLocalReadsServed,
        nonLeaderRejections: this.nonLeaderRejections,
        diskAbortedClientOps: this.diskAbortedClientOps,
        committedEntriesCount: this.committedEntriesCount,
        appliedEntriesCount: this.appliedEntriesCount,
        appliedClientOpsCount: this.appliedClientOpsCount,
        diskFailureMode: this.diskModel.getFailureMode(),
        diskSlowActive: this.diskModel.isSlowActive(),
        clockOffsetMs: this.localClock.getOffsetMs()
      }
    };
  }

  public snapshot(): RaftNodeSerializedSnapshot {
    return {
      availability: this.availability,
      role: this.role,
      clusterId: this.clusterId,
      branchId: this.branchId,
      crashGeneration: this.crashGeneration,
      persistGeneration: this.persistGeneration,
      leaderTenureGen: this.leaderTenureGen,
      nextRpcSeq: this.nextRpcSeq,
      nextPersistSeq: this.nextPersistSeq,
      volatileTerm: this.volatileTerm,
      volatileVotedFor: this.volatileVotedFor,
      volatileLog: this.volatileLog.map((e) => ({ ...e })),
      durableState: {
        currentTerm: this.durableState.currentTerm,
        votedFor: this.durableState.votedFor,
        log: this.durableState.log.map((e) => ({ ...e }))
      },
      kv: [...this.kv.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, v]) => [k, { ...v }] as const),
      pendingClientOps: [...this.pendingClientOps.values()]
        .sort((a, b) => a.logIndex - b.logIndex)
        .map((op) => deepCloneJson(op)),
      lastVotePersistId: this.lastVotePersistId,
      leaderIdHint: this.leaderIdHint,
      commitIndex: this.commitIndex,
      lastApplied: this.lastApplied,
      votersGrantedThisElection: [...this.votersGrantedThisElection].sort(),
      nextIndex: [...this.nextIndex.entries()].sort((a, b) => a[0].localeCompare(b[0])),
      matchIndex: [...this.matchIndex.entries()].sort((a, b) => a[0].localeCompare(b[0])),
      outboundRpcs: [...this.outboundRpcs.values()]
        .sort((a, b) => a.rpcSeq - b.rpcSeq)
        .map((r) => ({ ...r })),
      inFlightPersist: this.inFlightPersist ? deepCloneJson(this.inFlightPersist) : null,
      inFlightPersistTimerId: this.inFlightPersistTimerId,
      pendingPersistQueue: deepCloneJson(this.pendingPersistQueue),
      electionTimerEventId: this.electionTimerEventId,
      electionTargetLocalUs: this.electionTargetLocalUs,
      heartbeatTimerEventId: this.heartbeatTimerEventId,
      heartbeatTargetLocalUs: this.heartbeatTargetLocalUs,
      electionWins: this.electionWins,
      electionsStarted: this.electionsStarted,
      votesGrantedCount: this.votesGrantedCount,
      staleRpcsIgnored: this.staleRpcsIgnored,
      stalePersistencesIgnored: this.stalePersistencesIgnored,
      diskIoErrors: this.diskIoErrors,
      clientWritesAdmitted: this.clientWritesAdmitted,
      clientLoggedReadsAdmitted: this.clientLoggedReadsAdmitted,
      staleLocalReadsServed: this.staleLocalReadsServed,
      nonLeaderRejections: this.nonLeaderRejections,
      diskAbortedClientOps: this.diskAbortedClientOps,
      committedEntriesCount: this.committedEntriesCount,
      appliedEntriesCount: this.appliedEntriesCount,
      appliedClientOpsCount: this.appliedClientOpsCount,
      readConsistency: this.readConsistency,
      heartbeatIntervalUs: this.heartbeatIntervalUs,
      electionTimeoutMinUs: this.electionTimeoutMinUs,
      electionTimeoutMaxUs: this.electionTimeoutMaxUs,
      diskFlushLatencyUs: this.diskFlushLatencyUs,
      localClock: this.localClock.snapshot(),
      diskModel: this.diskModel.snapshot(),
      ...(this.pendingCommandRestoreIds.size > 0
        ? { pendingCommandRestoreIds: [...this.pendingCommandRestoreIds].sort() }
        : {})
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid RaftNode snapshot for "${this.id}"`);
    }
    const s = state as Partial<RaftNodeSerializedSnapshot>;
    if (
      (s.availability !== "HEALTHY" && s.availability !== "CRASHED") ||
      (s.role !== "FOLLOWER" && s.role !== "CANDIDATE" && s.role !== "LEADER") ||
      typeof s.clusterId !== "string" ||
      s.clusterId !== this.clusterId ||
      typeof s.branchId !== "string" ||
      !Number.isSafeInteger(s.crashGeneration) ||
      !Number.isSafeInteger(s.persistGeneration) ||
      !Number.isSafeInteger(s.leaderTenureGen) ||
      !Number.isSafeInteger(s.nextRpcSeq) ||
      !Number.isSafeInteger(s.nextPersistSeq) ||
      !Number.isSafeInteger(s.volatileTerm) ||
      !Array.isArray(s.volatileLog) ||
      !s.durableState ||
      typeof s.durableState !== "object" ||
      !Number.isSafeInteger(s.durableState.currentTerm) ||
      !Array.isArray(s.durableState.log) ||
      !Number.isSafeInteger(s.commitIndex) ||
      !Number.isSafeInteger(s.lastApplied) ||
      !Array.isArray(s.votersGrantedThisElection) ||
      !Array.isArray(s.nextIndex) ||
      !Array.isArray(s.matchIndex) ||
      !Array.isArray(s.outboundRpcs) ||
      !Array.isArray(s.pendingPersistQueue) ||
      !Array.isArray(s.kv) ||
      !Array.isArray(s.pendingClientOps)
    ) {
      throw new ParadoxError("INVALID_STATE", `Corrupted RaftNode snapshot fields for "${this.id}"`);
    }

    this.localClock.restore(s.localClock);
    this.diskModel.restore(s.diskModel);

    const verified = s as RaftNodeSerializedSnapshot;

    this.availability = verified.availability;
    this.role = verified.role;
    this.branchId = verified.branchId;
    this.crashGeneration = verified.crashGeneration;
    this.persistGeneration = verified.persistGeneration;
    this.leaderTenureGen = verified.leaderTenureGen;
    this.nextRpcSeq = verified.nextRpcSeq;
    this.nextPersistSeq = verified.nextPersistSeq;
    this.volatileTerm = verified.volatileTerm;
    this.volatileVotedFor = verified.volatileVotedFor ?? null;
    this.volatileLog = validateLogEntries(verified.volatileLog, `${this.id}.volatileLog`);
    this.durableState = {
      currentTerm: verified.durableState.currentTerm,
      votedFor: verified.durableState.votedFor ?? null,
      log: validateLogEntries(verified.durableState.log, `${this.id}.durableLog`)
    };
    this.lastVotePersistId = verified.lastVotePersistId ?? null;
    this.leaderIdHint = verified.leaderIdHint ?? null;
    this.commitIndex = verified.commitIndex;
    this.lastApplied = verified.lastApplied;

    this.kv.clear();
    for (const pair of verified.kv as readonly unknown[]) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !pair[1] || typeof pair[1] !== "object") {
        throw new ParadoxError("INVALID_STATE", `Malformed kv entry in RaftNode snapshot for "${this.id}"`);
      }
      this.kv.set(pair[0], { ...(pair[1] as VersionedKvEntry) });
    }
    this.pendingClientOps.clear();
    for (const op of verified.pendingClientOps as readonly unknown[]) {
      if (
        !op ||
        typeof op !== "object" ||
        !Number.isSafeInteger((op as PendingRaftClientOp).logIndex) ||
        typeof (op as PendingRaftClientOp).requestId !== "string" ||
        typeof (op as PendingRaftClientOp).replyToNodeId !== "string"
      ) {
        throw new ParadoxError("INVALID_STATE", `Malformed pendingClientOp in RaftNode snapshot for "${this.id}"`);
      }
      const typedOp = op as PendingRaftClientOp;
      this.pendingClientOps.set(typedOp.logIndex, deepCloneJson(typedOp));
    }

    this.votersGrantedThisElection.clear();
    for (const v of verified.votersGrantedThisElection) {
      if (typeof v !== "string") {
        throw new ParadoxError("INVALID_STATE", `Malformed voter entry in RaftNode snapshot for "${this.id}"`);
      }
      this.votersGrantedThisElection.add(v);
    }
    this.nextIndex.clear();
    for (const pair of verified.nextIndex as readonly unknown[]) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !Number.isSafeInteger(pair[1])) {
        throw new ParadoxError("INVALID_STATE", `Malformed nextIndex tuple in RaftNode snapshot for "${this.id}"`);
      }
      this.nextIndex.set(pair[0], pair[1] as number);
    }
    this.matchIndex.clear();
    for (const pair of verified.matchIndex as readonly unknown[]) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !Number.isSafeInteger(pair[1])) {
        throw new ParadoxError("INVALID_STATE", `Malformed matchIndex tuple in RaftNode snapshot for "${this.id}"`);
      }
      this.matchIndex.set(pair[0], pair[1] as number);
    }
    this.outboundRpcs.clear();
    for (const rpc of verified.outboundRpcs as readonly unknown[]) {
      if (
        !rpc ||
        typeof rpc !== "object" ||
        typeof (rpc as PendingOutboundRpc).rpcId !== "string" ||
        typeof (rpc as PendingOutboundRpc).targetPeerId !== "string"
      ) {
        throw new ParadoxError("INVALID_STATE", `Malformed outboundRpc in RaftNode snapshot for "${this.id}"`);
      }
      const typedRpc = rpc as PendingOutboundRpc;
      this.outboundRpcs.set(typedRpc.rpcId, { ...typedRpc });
    }

    this.inFlightPersist = verified.inFlightPersist ? deepCloneJson(verified.inFlightPersist) : null;
    this.inFlightPersistTimerId = verified.inFlightPersistTimerId ?? null;
    this.pendingPersistQueue = deepCloneJson([...verified.pendingPersistQueue]);
    this.electionTimerEventId = verified.electionTimerEventId ?? null;
    this.electionTargetLocalUs = verified.electionTargetLocalUs ?? null;
    this.heartbeatTimerEventId = verified.heartbeatTimerEventId ?? null;
    this.heartbeatTargetLocalUs = verified.heartbeatTargetLocalUs ?? null;

    this.electionWins = s.electionWins ?? 0;
    this.electionsStarted = s.electionsStarted ?? 0;
    this.votesGrantedCount = s.votesGrantedCount ?? 0;
    this.staleRpcsIgnored = s.staleRpcsIgnored ?? 0;
    this.stalePersistencesIgnored = s.stalePersistencesIgnored ?? 0;
    this.diskIoErrors = s.diskIoErrors ?? 0;
    this.clientWritesAdmitted = s.clientWritesAdmitted ?? 0;
    this.clientLoggedReadsAdmitted = s.clientLoggedReadsAdmitted ?? 0;
    this.staleLocalReadsServed = s.staleLocalReadsServed ?? 0;
    this.nonLeaderRejections = s.nonLeaderRejections ?? 0;
    this.diskAbortedClientOps = s.diskAbortedClientOps ?? 0;
    this.committedEntriesCount = s.committedEntriesCount ?? 0;
    this.appliedEntriesCount = s.appliedEntriesCount ?? 0;
    this.appliedClientOpsCount = s.appliedClientOpsCount ?? 0;
    if (s.readConsistency === "READ_AS_LOG_ENTRY" || s.readConsistency === "STALE_LOCAL_READ") {
      this.readConsistency = s.readConsistency;
    }
    if (typeof s.heartbeatIntervalUs === "number" && Number.isSafeInteger(s.heartbeatIntervalUs) && s.heartbeatIntervalUs > 0) {
      this.heartbeatIntervalUs = s.heartbeatIntervalUs;
    }
    if (typeof s.electionTimeoutMinUs === "number" && Number.isSafeInteger(s.electionTimeoutMinUs) && s.electionTimeoutMinUs > 0) {
      this.electionTimeoutMinUs = s.electionTimeoutMinUs;
    }
    if (typeof s.electionTimeoutMaxUs === "number" && Number.isSafeInteger(s.electionTimeoutMaxUs) && s.electionTimeoutMaxUs > 0) {
      this.electionTimeoutMaxUs = s.electionTimeoutMaxUs;
    }
    if (typeof s.diskFlushLatencyUs === "number" && Number.isSafeInteger(s.diskFlushLatencyUs) && s.diskFlushLatencyUs >= 0) {
      this.diskFlushLatencyUs = s.diskFlushLatencyUs;
    }

    this.pendingCommandRestoreIds.clear();
    for (const id of s.pendingCommandRestoreIds ?? []) {
      this.pendingCommandRestoreIds.add(id);
    }
  }

  private scheduleElectionTimer(ctx: SimulationContext): void {
    if (this.electionTimerEventId !== null) {
      ctx.cancel(this.electionTimerEventId);
      this.electionTimerEventId = null;
      this.electionTargetLocalUs = null;
    }
    if (this.availability === "CRASHED" || this.role === "LEADER") return;

    const prng = ctx.getPrng(`${this.id}:raft`);
    const span = this.electionTimeoutMaxUs - this.electionTimeoutMinUs;
    const timeoutUs =
      span > 0 ? this.electionTimeoutMinUs + prng.nextInt(0, span + 1) : this.electionTimeoutMinUs;
    const targetLocalUs = this.localClock.nowUs(ctx.virtualTimeUs) + timeoutUs;
    const resolved = this.localClock.canonicalTimeForLocalDeadline(targetLocalUs, ctx.virtualTimeUs);

    this.electionTargetLocalUs = targetLocalUs;
    this.electionTimerEventId = ctx.schedule({
      timestampUs: resolved.canonicalUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: RAFT_ELECTION_TIMEOUT_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId
    });
  }

  private scheduleHeartbeatTimer(ctx: SimulationContext): void {
    if (this.heartbeatTimerEventId !== null) {
      ctx.cancel(this.heartbeatTimerEventId);
      this.heartbeatTimerEventId = null;
      this.heartbeatTargetLocalUs = null;
    }
    if (this.availability === "CRASHED" || this.role !== "LEADER") return;

    const targetLocalUs = this.localClock.nowUs(ctx.virtualTimeUs) + this.heartbeatIntervalUs;
    const resolved = this.localClock.canonicalTimeForLocalDeadline(targetLocalUs, ctx.virtualTimeUs);
    this.heartbeatTargetLocalUs = targetLocalUs;
    this.heartbeatTimerEventId = ctx.schedule({
      timestampUs: resolved.canonicalUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: RAFT_HEARTBEAT_TICK_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId
    });
  }

  private rescheduleConsensusTimers(ctx: SimulationContext): void {
    if (this.availability === "CRASHED") return;
    const pendingTimers: PendingLocalTimer[] = [];
    if (this.electionTimerEventId !== null && this.electionTargetLocalUs !== null) {
      pendingTimers.push({
        timerId: "raft-election",
        currentEventId: this.electionTimerEventId,
        targetLocalUs: this.electionTargetLocalUs
      });
    }
    if (this.heartbeatTimerEventId !== null && this.heartbeatTargetLocalUs !== null) {
      pendingTimers.push({
        timerId: "raft-heartbeat",
        currentEventId: this.heartbeatTimerEventId,
        targetLocalUs: this.heartbeatTargetLocalUs
      });
    }
    if (pendingTimers.length === 0) return;

    const rescheduled = this.localClock.recomputeLocalTimers(pendingTimers, ctx.virtualTimeUs);
    for (const item of rescheduled) {
      ctx.cancel(item.previousEventId);
      const fireAt = item.expiredImmediately ? ctx.virtualTimeUs : item.nextCanonicalFireUs;
      if (item.timerId === "raft-election") {
        this.electionTimerEventId = ctx.schedule({
          timestampUs: fireAt,
          priority: EventPriority.COMPONENT_WORK,
          kind: RAFT_ELECTION_TIMEOUT_EVENT,
          targetComponentId: this.id,
          causalParentEventId: ctx.currentEventId
        });
      } else if (item.timerId === "raft-heartbeat") {
        this.heartbeatTimerEventId = ctx.schedule({
          timestampUs: fireAt,
          priority: EventPriority.COMPONENT_WORK,
          kind: RAFT_HEARTBEAT_TICK_EVENT,
          targetComponentId: this.id,
          causalParentEventId: ctx.currentEventId
        });
      }
    }

    ctx.emitTrace({
      type: "RAFT_CLOCK_TIMERS_RESCHEDULED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      details: {
        rescheduledCount: rescheduled.length,
        timers: rescheduled.map((r) => ({
          timerId: r.timerId,
          nextCanonicalFireUs: r.nextCanonicalFireUs,
          expiredImmediately: r.expiredImmediately
        }))
      }
    });
  }

  private startElection(ctx: SimulationContext): void {
    this.volatileTerm += 1;
    this.role = "CANDIDATE";
    this.volatileVotedFor = this.id;
    this.leaderIdHint = null;
    this.leaderTenureGen += 1;
    this.votersGrantedThisElection.clear();
    this.electionsStarted += 1;
    // Revert any unpersisted volatile tail so superseded-term LOG_APPEND completions
    // can never leave volatileLog diverged from durableState.log across an election (p73-deep-seed-44).
    this.volatileLog = deepCloneJson(this.durableState.log);

    this.invariantMonitor?.recordObservation({
      kind: "TERM_OBSERVED",
      clusterId: this.clusterId,
      branchId: this.branchId,
      nodeId: this.id,
      term: this.volatileTerm,
      timestampUs: ctx.virtualTimeUs,
      eventSeq: ctx.currentSeq
    });

    this.scheduleElectionTimer(ctx);
    ctx.emitTrace({
      type: "RAFT_ELECTION_STARTED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateAfter: {
        clusterId: this.clusterId,
        term: this.volatileTerm,
        role: this.role,
        leaderTenureGen: this.leaderTenureGen
      }
    });

    // Mandatory Correction #2: Candidate must durably persist (currentTerm, votedFor = self)
    // BEFORE self-counting quorum or broadcasting RequestVote RPCs.
    this.enqueuePersistence(
      {
        persistKind: "VOTE",
        term: this.volatileTerm,
        targetVotedFor: this.id,
        onDurableAction: {
          kind: "CANDIDATE_SELF_VOTE_AND_BROADCAST",
          tenureGen: this.leaderTenureGen
        }
      },
      ctx
    );
  }

  private stepDownToFollower(newTerm: number, ctx: SimulationContext): void {
    const prevRole = this.role;
    const prevTerm = this.volatileTerm;
    this.volatileTerm = newTerm;
    this.role = "FOLLOWER";
    this.volatileVotedFor = null;
    this.leaderIdHint = null;
    this.leaderTenureGen += 1;
    this.votersGrantedThisElection.clear();
    this.nextIndex.clear();
    this.matchIndex.clear();
    this.lastVotePersistId = null;
    // Any pending admitted client entries on a stepped-down leader will either time out (TIMED_OUT_UNCERTAIN)
    // on the client without falsely asserting leadership after step-down.
    this.pendingClientOps.clear();
    // Revert any unpersisted tail if stepping down during a pending leader append flush
    this.volatileLog = deepCloneJson(this.durableState.log);

    if (this.heartbeatTimerEventId !== null) {
      ctx.cancel(this.heartbeatTimerEventId);
      this.heartbeatTimerEventId = null;
      this.heartbeatTargetLocalUs = null;
    }

    this.invariantMonitor?.recordObservation({
      kind: "TERM_OBSERVED",
      clusterId: this.clusterId,
      branchId: this.branchId,
      nodeId: this.id,
      term: newTerm,
      timestampUs: ctx.virtualTimeUs,
      eventSeq: ctx.currentSeq
    });

    ctx.emitTrace({
      type: "RAFT_STEPPED_DOWN",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateBefore: { role: prevRole, term: prevTerm },
      stateAfter: { role: this.role, term: this.volatileTerm, leaderTenureGen: this.leaderTenureGen }
    });

    this.scheduleElectionTimer(ctx);
  }

  private enqueuePersistence(
    input: {
      readonly persistKind: "VOTE" | "TERM_FENCE" | "LOG_APPEND" | "LOG_TRUNCATE_APPEND";
      readonly term: number;
      readonly targetVotedFor: string | null;
      readonly targetLog?: readonly RaftLogEntry[] | undefined;
      readonly onDurableAction: PersistAction;
    },
    ctx: SimulationContext
  ): string {
    // Prune already-superseded queued VOTE / TERM_FENCE items from lower terms before bounds check
    // so sustained election timeouts during slow disk I/O never leak stale vote queues.
    this.pendingPersistQueue = this.pendingPersistQueue.filter((queued) => {
      if (queued.term < this.volatileTerm && (queued.persistKind === "VOTE" || queued.persistKind === "TERM_FENCE")) {
        this.stalePersistencesIgnored += 1;
        ctx.emitTrace({
          type: "RAFT_STALE_PERSISTENCE_PRUNED",
          componentId: this.id,
          causalParentEventId: ctx.currentEventId,
          details: { persistId: queued.persistId, queuedTerm: queued.term, currentTerm: this.volatileTerm }
        });
        return false;
      }
      return true;
    });

    if (this.pendingPersistQueue.length >= this.maxPendingPersistenceOpsPerNode) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `RaftNode "${this.id}" pendingPersistQueue exceeded limit (${String(this.maxPendingPersistenceOpsPerNode)})`
      );
    }

    this.persistGeneration += 1;
    const seq = this.nextPersistSeq;
    this.nextPersistSeq += 1;
    const persistId = `raft-p-${this.id}-${String(seq)}`;

    const item: PersistQueueItem = {
      persistId,
      persistKind: input.persistKind,
      term: input.term,
      crashGeneration: this.crashGeneration,
      targetVotedFor: input.targetVotedFor,
      ...(input.targetLog !== undefined ? { targetLog: [...input.targetLog] } : {}),
      onDurableAction: { ...input.onDurableAction }
    };

    this.pendingPersistQueue.push(item);
    this.reportMetrics(ctx);
    this.startNextPersistIfIdle(ctx);
    return persistId;
  }

  private startNextPersistIfIdle(ctx: SimulationContext): void {
    if (this.availability === "CRASHED" || this.inFlightPersist !== null || this.pendingPersistQueue.length === 0) {
      return;
    }

    const next = this.pendingPersistQueue.shift()!;
    this.inFlightPersist = next;

    this.invariantMonitor?.recordObservation({
      kind: "PERSISTENCE_STARTED",
      clusterId: this.clusterId,
      branchId: this.branchId,
      nodeId: this.id,
      persistId: next.persistId,
      persistKind: next.persistKind,
      term: next.term,
      crashGeneration: next.crashGeneration,
      votedFor: next.targetVotedFor,
      log: next.targetLog,
      timestampUs: ctx.virtualTimeUs,
      eventSeq: ctx.currentSeq
    });

    const slowEval = this.diskModel.evaluateSlowDelay("WRITE", ctx.getPrng(`${this.id}:disk`));
    const fireAtUs = addSimTimeUs(ctx.virtualTimeUs, this.diskFlushLatencyUs + slowEval.extraDelayUs);
    this.inFlightPersistTimerId = ctx.schedule({
      timestampUs: fireAtUs,
      priority: EventPriority.COMPONENT_WORK,
      kind: RAFT_PERSIST_DONE_EVENT,
      targetComponentId: this.id,
      causalParentEventId: ctx.currentEventId,
      payload: {
        persistId: next.persistId,
        crashGeneration: next.crashGeneration
      }
    });
    this.reportMetrics(ctx);
  }

  private handlePersistDone(
    persistId: string,
    crashGeneration: number,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (
      this.availability === "CRASHED" ||
      crashGeneration !== this.crashGeneration ||
      this.inFlightPersist === null ||
      this.inFlightPersist.persistId !== persistId
    ) {
      return;
    }

    const item = this.inFlightPersist;
    this.inFlightPersist = null;
    this.inFlightPersistTimerId = null;

    const failureEval = this.diskModel.evaluateFailure("WRITE");
    if (!failureEval.ok) {
      this.diskIoErrors += 1;
      this.invariantMonitor?.recordObservation({
        kind: "PERSISTENCE_COMPLETED",
        clusterId: this.clusterId,
        branchId: this.branchId,
        nodeId: this.id,
        persistId: item.persistId,
        success: false,
        crashGeneration: this.crashGeneration,
        timestampUs: ctx.virtualTimeUs,
        eventSeq: event.seq
      });

      ctx.emitTrace({
        type: "RAFT_DISK_IO_ERROR",
        componentId: this.id,
        causalParentEventId: event.eventId,
        failureReason: "DISK_IO_ERROR",
        details: {
          persistId: item.persistId,
          persistKind: item.persistKind,
          term: item.term
        }
      });

      this.handleFailedPersistenceAction(item, event, ctx);
      this.reportMetrics(ctx);
      this.startNextPersistIfIdle(ctx);
      return;
    }

    this.invariantMonitor?.recordObservation({
      kind: "PERSISTENCE_COMPLETED",
      clusterId: this.clusterId,
      branchId: this.branchId,
      nodeId: this.id,
      persistId: item.persistId,
      success: true,
      crashGeneration: this.crashGeneration,
      timestampUs: ctx.virtualTimeUs,
      eventSeq: event.seq
    });

    // Mandatory Correction #2: Obsolete persistence continuations from superseded terms
    // must never revert newer durable state or emit affirmative RPC grants/responses.
    if (item.term < this.volatileTerm) {
      this.stalePersistencesIgnored += 1;
      ctx.emitTrace({
        type: "RAFT_STALE_PERSISTENCE_IGNORED",
        componentId: this.id,
        causalParentEventId: event.eventId,
        details: {
          persistId: item.persistId,
          persistKind: item.persistKind,
          persistTerm: item.term,
          currentTerm: this.volatileTerm
        }
      });
      this.reportMetrics(ctx);
      this.startNextPersistIfIdle(ctx);
      return;
    }

    if (item.term > this.durableState.currentTerm) {
      this.durableState.currentTerm = item.term;
      this.durableState.votedFor = null;
    }
    if (item.persistKind === "TERM_FENCE" || item.persistKind === "VOTE") {
      this.durableState.currentTerm = item.term;
      this.durableState.votedFor = item.targetVotedFor;
      this.lastVotePersistId = item.persistId;
    } else if ((item.persistKind === "LOG_APPEND" || item.persistKind === "LOG_TRUNCATE_APPEND") && item.targetLog) {
      this.durableState.log = [...item.targetLog];
      this.volatileLog = [...item.targetLog];
    }

    this.executeDurableAction(item, event, ctx);
    this.reportMetrics(ctx);
    this.startNextPersistIfIdle(ctx);
  }

  private handleFailedPersistenceAction(
    item: PersistQueueItem,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    const action = item.onDurableAction;
    switch (action.kind) {
      case "NONE":
        break;
      case "CANDIDATE_SELF_VOTE_AND_BROADCAST": {
        if (this.role === "CANDIDATE" && this.volatileTerm === item.term && this.leaderTenureGen === action.tenureGen) {
          this.volatileVotedFor = this.durableState.votedFor;
        }
        break;
      }
      case "REPLY_REQUEST_VOTE": {
        if (item.persistKind === "VOTE" && this.volatileTerm === item.term) {
          this.volatileVotedFor = this.durableState.votedFor;
        }
        // Deny affirmatively granting vote if durable write failed
        this.sendVoteResponse(
          action.req,
          action.replyToNodeId,
          this.durableState.currentTerm,
          false,
          action.causalEventId ?? event.eventId,
          ctx
        );
        break;
      }
      case "REPLY_APPEND_ENTRIES": {
        if (item.persistKind === "LOG_APPEND" || item.persistKind === "LOG_TRUNCATE_APPEND") {
          this.rollbackVolatileLogAndDependentQueue(event, ctx);
        }
        this.sendAppendEntriesResponse(
          action.req,
          action.replyToNodeId,
          this.durableState.currentTerm,
          false,
          this.durableState.log.length,
          undefined,
          undefined,
          action.causalEventId ?? event.eventId,
          ctx
        );
        break;
      }
      case "LEADER_NOOP_SELF_MATCH": {
        this.rollbackVolatileLogAndDependentQueue(event, ctx);
        break;
      }
      case "LEADER_ENTRY_SELF_MATCH": {
        this.abortPendingClientOp(action.entryIndex, item.term, "DISK_ABORTED", event.eventId, ctx);
        this.rollbackVolatileLogAndDependentQueue(event, ctx);
        break;
      }
    }
  }

  private appendEntriesMatchesDurableLog(req: AppendEntriesRequest): boolean {
    const durable = this.durableState.log;
    if (req.prevLogIndex > durable.length) {
      return false;
    }
    if (req.prevLogIndex > 0) {
      const prevEntry = durable[req.prevLogIndex - 1];
      if (!prevEntry || prevEntry.term !== req.prevLogTerm) {
        return false;
      }
    }
    for (let i = 0; i < req.entries.length; i++) {
      const incoming = req.entries[i]!;
      const existing = durable[req.prevLogIndex + i];
      if (
        !existing ||
        existing.term !== incoming.term ||
        existing.commandDigest !== incoming.commandDigest
      ) {
        return false;
      }
    }
    return true;
  }

  private computeDurableConflict(req: AppendEntriesRequest): {
    readonly conflictTerm?: number | undefined;
    readonly conflictIndex: number;
  } {
    const durable = this.durableState.log;
    if (req.prevLogIndex > durable.length) {
      return { conflictIndex: durable.length + 1 };
    }
    if (req.prevLogIndex > 0) {
      const prevEntry = durable[req.prevLogIndex - 1];
      if (!prevEntry || prevEntry.term !== req.prevLogTerm) {
        const conflictTerm = prevEntry?.term;
        let firstIdx = req.prevLogIndex;
        if (conflictTerm !== undefined) {
          while (firstIdx > 1 && durable[firstIdx - 2]?.term === conflictTerm) {
            firstIdx -= 1;
          }
        }
        return { ...(conflictTerm !== undefined ? { conflictTerm } : {}), conflictIndex: firstIdx };
      }
    }
    for (let i = 0; i < req.entries.length; i++) {
      const incoming = req.entries[i]!;
      const pos = req.prevLogIndex + i;
      const existing = durable[pos];
      if (!existing) {
        return { conflictIndex: durable.length + 1 };
      }
      if (existing.term !== incoming.term || existing.commandDigest !== incoming.commandDigest) {
        const conflictTerm = existing.term;
        let firstIdx = pos + 1;
        while (firstIdx > 1 && durable[firstIdx - 2]?.term === conflictTerm) {
          firstIdx -= 1;
        }
        return { conflictTerm, conflictIndex: firstIdx };
      }
    }
    const fallbackIdx = Math.max(1, Math.min(req.prevLogIndex, durable.length));
    const fallbackTerm = durable[fallbackIdx - 1]?.term;
    if (fallbackTerm !== undefined) {
      let firstIdx = fallbackIdx;
      while (firstIdx > 1 && durable[firstIdx - 2]?.term === fallbackTerm) {
        firstIdx -= 1;
      }
      return { conflictTerm: fallbackTerm, conflictIndex: firstIdx };
    }
    return { conflictIndex: 1 };
  }

  private rollbackVolatileLogAndDependentQueue(event: SimulationEvent, ctx: SimulationContext): void {
    const prevVolatile = this.volatileLog;
    const durable = this.durableState.log;
    const overlapLen = Math.min(prevVolatile.length, durable.length);
    let firstDivergentIndex = overlapLen + 1;
    for (let i = 0; i < overlapLen; i++) {
      if (
        prevVolatile[i]!.term !== durable[i]!.term ||
        prevVolatile[i]!.commandDigest !== durable[i]!.commandDigest
      ) {
        firstDivergentIndex = i + 1;
        break;
      }
    }
    this.volatileLog = [...durable];
    const retained: PersistQueueItem[] = [];
    for (const queued of this.pendingPersistQueue) {
      if (queued.persistKind === "LOG_APPEND" || queued.persistKind === "LOG_TRUNCATE_APPEND") {
        if (queued.onDurableAction.kind === "REPLY_APPEND_ENTRIES") {
          this.sendAppendEntriesResponse(
            queued.onDurableAction.req,
            queued.onDurableAction.replyToNodeId,
            this.durableState.currentTerm,
            false,
            durable.length,
            undefined,
            undefined,
            queued.onDurableAction.causalEventId ?? event.eventId,
            ctx
          );
        } else if (queued.onDurableAction.kind === "LEADER_ENTRY_SELF_MATCH") {
          this.abortPendingClientOp(
            queued.onDurableAction.entryIndex,
            queued.onDurableAction.term,
            "DISK_ABORTED",
            event.eventId,
            ctx
          );
        }
        continue;
      }
      // D-01: Downgrade any queued TERM_FENCE affirmative AppendEntries ACK that relied on
      // a rolled-back speculative suffix (shorter, equal-length, or longer durable log),
      // while retaining the TERM_FENCE itself so higher-term fencing remains durable-before-response.
      if (
        queued.persistKind === "TERM_FENCE" &&
        queued.onDurableAction.kind === "REPLY_APPEND_ENTRIES" &&
        queued.onDurableAction.success &&
        (queued.onDurableAction.matchIndex > durable.length ||
          queued.onDurableAction.matchIndex >= firstDivergentIndex ||
          !this.appendEntriesMatchesDurableLog(queued.onDurableAction.req))
      ) {
        const conflict = this.computeDurableConflict(queued.onDurableAction.req);
        retained.push({
          ...queued,
          onDurableAction: {
            ...queued.onDurableAction,
            success: false,
            matchIndex: Math.min(queued.onDurableAction.req.prevLogIndex, durable.length),
            conflictTerm: conflict.conflictTerm,
            conflictIndex: conflict.conflictIndex
          }
        });
        continue;
      }
      retained.push(queued);
    }
    this.pendingPersistQueue = retained;
  }

  private abortPendingClientOp(
    logIndex: number,
    term: number,
    failureReason: string,
    causalEventId: string | null,
    ctx: SimulationContext
  ): void {
    const pending = this.pendingClientOps.get(logIndex);
    if (!pending || pending.term !== term) return;
    this.pendingClientOps.delete(logIndex);
    if (failureReason === "DISK_ABORTED") {
      this.diskAbortedClientOps += 1;
    }
    ctx.emitTrace({
      type: "RAFT_CLIENT_OUTCOME",
      componentId: this.id,
      requestId: pending.requestId,
      causalParentEventId: causalEventId,
      failureReason,
      details: {
        outcome: failureReason,
        index: logIndex,
        term,
        entryKind: pending.entryKind,
        key: pending.key
      }
    });
    this.sendClientOpReply(
      pending.originKind,
      pending.requestId,
      pending.entryKind === "READ" ? "READ" : "WRITE",
      pending.replyToNodeId,
      pending.correlationTag,
      false,
      failureReason,
      { key: pending.key, epoch: term, lsn: logIndex, replicaId: this.id },
      { outcome: failureReason, term, index: logIndex },
      causalEventId,
      ctx
    );
  }

  private executeDurableAction(item: PersistQueueItem, event: SimulationEvent, ctx: SimulationContext): void {
    const action = item.onDurableAction;
    switch (action.kind) {
      case "NONE":
        break;

      case "CANDIDATE_SELF_VOTE_AND_BROADCAST": {
        if (this.role !== "CANDIDATE" || this.volatileTerm !== item.term || this.leaderTenureGen !== action.tenureGen) {
          return;
        }
        this.votersGrantedThisElection.add(this.id);
        this.votesGrantedCount += 1;
        this.invariantMonitor?.recordObservation({
          kind: "DURABLE_ACTION_EMITTED",
          clusterId: this.clusterId,
          branchId: this.branchId,
          nodeId: this.id,
          actionKind: "GRANT_VOTE",
          term: item.term,
          persistId: item.persistId,
          crashGeneration: this.crashGeneration,
          targetPeerId: this.id,
          timestampUs: ctx.virtualTimeUs,
          eventSeq: event.seq
        });
        this.broadcastRequestVotes(event.eventId, ctx);
        break;
      }

      case "REPLY_REQUEST_VOTE": {
        const canStillGrant =
          action.grantVote &&
          this.volatileTerm === item.term &&
          this.durableState.votedFor === action.req.candidateId;
        if (canStillGrant) {
          this.votesGrantedCount += 1;
          this.scheduleElectionTimer(ctx);
          this.invariantMonitor?.recordObservation({
            kind: "DURABLE_ACTION_EMITTED",
            clusterId: this.clusterId,
            branchId: this.branchId,
            nodeId: this.id,
            actionKind: "GRANT_VOTE",
            term: item.term,
            persistId: item.persistId,
            crashGeneration: this.crashGeneration,
            targetPeerId: action.req.candidateId,
            timestampUs: ctx.virtualTimeUs,
            eventSeq: event.seq
          });
        }
        this.sendVoteResponse(
          action.req,
          action.replyToNodeId,
          this.volatileTerm,
          canStillGrant,
          action.causalEventId ?? event.eventId,
          ctx
        );
        break;
      }

      case "REPLY_APPEND_ENTRIES": {
        const currentTermMatches =
          action.success &&
          this.volatileTerm === item.term &&
          action.matchIndex <= this.durableState.log.length &&
          this.appendEntriesMatchesDurableLog(action.req);
        if (currentTermMatches) {
          if (item.persistKind === "LOG_APPEND" || item.persistKind === "LOG_TRUNCATE_APPEND") {
            this.invariantMonitor?.recordObservation({
              kind: "NODE_LOG_OBSERVED",
              clusterId: this.clusterId,
              branchId: this.branchId,
              nodeId: this.id,
              term: item.term,
              role: "FOLLOWER",
              commitIndex: this.commitIndex,
              log: this.durableState.log,
              timestampUs: ctx.virtualTimeUs,
              eventSeq: event.seq
            });
          }
          this.invariantMonitor?.recordObservation({
            kind: "DURABLE_ACTION_EMITTED",
            clusterId: this.clusterId,
            branchId: this.branchId,
            nodeId: this.id,
            actionKind: "APPEND_ENTRIES_ACK",
            term: item.term,
            persistId: item.persistId,
            crashGeneration: this.crashGeneration,
            targetPeerId: action.req.leaderId,
            logIndex: action.matchIndex,
            timestampUs: ctx.virtualTimeUs,
            eventSeq: event.seq
          });
          this.advanceFollowerCommitAndApply(action.req, event, ctx);
        }
        const durableConflict =
          !currentTermMatches && action.success ? this.computeDurableConflict(action.req) : undefined;
        this.sendAppendEntriesResponse(
          action.req,
          action.replyToNodeId,
          this.volatileTerm,
          currentTermMatches,
          currentTermMatches ? action.matchIndex : Math.min(action.req.prevLogIndex, this.durableState.log.length),
          currentTermMatches ? undefined : (durableConflict ? durableConflict.conflictTerm : action.conflictTerm),
          currentTermMatches ? undefined : (durableConflict ? durableConflict.conflictIndex : action.conflictIndex),
          action.causalEventId ?? event.eventId,
          ctx
        );
        break;
      }

      case "LEADER_NOOP_SELF_MATCH":
      case "LEADER_ENTRY_SELF_MATCH": {
        if (this.role !== "LEADER" || this.volatileTerm !== item.term || this.leaderTenureGen !== action.tenureGen) {
          return;
        }
        const durableLen = this.durableState.log.length;
        const entryIdx = action.kind === "LEADER_NOOP_SELF_MATCH" ? action.noopIndex : action.entryIndex;
        this.matchIndex.set(this.id, durableLen);
        this.nextIndex.set(this.id, durableLen + 1);
        this.invariantMonitor?.recordObservation({
          kind: "DURABLE_ACTION_EMITTED",
          clusterId: this.clusterId,
          branchId: this.branchId,
          nodeId: this.id,
          actionKind: "LEADER_SELF_MATCH",
          term: item.term,
          persistId: item.persistId,
          crashGeneration: this.crashGeneration,
          logIndex: entryIdx,
          timestampUs: ctx.virtualTimeUs,
          eventSeq: event.seq
        });
        this.invariantMonitor?.recordObservation({
          kind: "LEADER_LOG_OBSERVED",
          clusterId: this.clusterId,
          branchId: this.branchId,
          nodeId: this.id,
          term: item.term,
          log: this.durableState.log,
          timestampUs: ctx.virtualTimeUs,
          eventSeq: event.seq
        });
        const committed = this.evaluateLeaderCommit(event, ctx);
        if (!committed) {
          this.broadcastAppendEntriesToAllPeers(ctx);
        }
        break;
      }
    }
  }

  private broadcastRequestVotes(causalEventId: string | null, ctx: SimulationContext): void {
    if (this.availability === "CRASHED" || this.role !== "CANDIDATE") return;
    const lastLogIndex = this.durableState.log.length;
    const lastLogTerm = lastLogIndex > 0 ? this.durableState.log[lastLogIndex - 1]!.term : 0;

    for (const peerId of this.peerIds) {
      const rpcSeq = this.nextRpcSeq;
      this.nextRpcSeq += 1;
      const rpcId = `raft-rv-${this.id}-${String(rpcSeq)}`;
      const payload: RequestVoteRequest = {
        kind: "RAFT_REQUEST_VOTE",
        rpcId,
        rpcSeq,
        clusterId: this.clusterId,
        senderId: this.id,
        targetId: peerId,
        term: this.volatileTerm,
        candidateId: this.id,
        lastLogIndex,
        lastLogTerm,
        leaderTenureGen: this.leaderTenureGen
      };
      this.trackOutboundRpc({
        rpcId,
        rpcSeq,
        kind: "REQUEST_VOTE",
        targetPeerId: peerId,
        term: this.volatileTerm,
        leaderTenureGen: this.leaderTenureGen,
        sentAtUs: ctx.virtualTimeUs,
        prevLogIndex: 0,
        expectedMatchEnd: 0
      });

      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "RAFT_REQUEST_VOTE",
        requestId: rpcId,
        operation: "WRITE",
        sourceNodeId: this.id,
        targetNodeId: peerId,
        replyToNodeId: this.id,
        correlationTag: rpcId,
        protocolPayload: payload as unknown as Readonly<Record<string, unknown>>,
        causalParentEventId: causalEventId
      });
    }
  }

  private becomeLeader(event: SimulationEvent, ctx: SimulationContext): void {
    this.role = "LEADER";
    this.leaderIdHint = this.id;
    this.electionWins += 1;

    if (this.electionTimerEventId !== null) {
      ctx.cancel(this.electionTimerEventId);
      this.electionTimerEventId = null;
      this.electionTargetLocalUs = null;
    }

    const durableLen = this.durableState.log.length;
    for (const peerId of this.peerIds) {
      this.nextIndex.set(peerId, durableLen + 1);
      this.matchIndex.set(peerId, 0);
    }
    this.nextIndex.set(this.id, durableLen + 1);
    this.matchIndex.set(this.id, durableLen);

    this.invariantMonitor?.recordObservation({
      kind: "LEADERSHIP_ACQUIRED",
      clusterId: this.clusterId,
      branchId: this.branchId,
      leaderId: this.id,
      term: this.volatileTerm,
      log: this.durableState.log,
      voterIds: [...this.votersGrantedThisElection].sort(),
      quorumSize: this.quorumSize,
      timestampUs: ctx.virtualTimeUs,
      eventSeq: event.seq
    });

    ctx.emitTrace({
      type: "RAFT_LEADER_ELECTED",
      componentId: this.id,
      causalParentEventId: event.eventId,
      stateAfter: {
        clusterId: this.clusterId,
        term: this.volatileTerm,
        leaderId: this.id,
        voters: [...this.votersGrantedThisElection].sort(),
        quorumSize: this.quorumSize
      }
    });

    // Broadcast immediate initial authority heartbeat and persist current-term NOOP entry durably
    // before self-counting noop index or advancing leader log.
    this.broadcastAppendEntriesToAllPeers(ctx);
    this.scheduleHeartbeatTimer(ctx);

    if (this.volatileLog.length < this.maxLogEntries) {
      const noopIdx = this.volatileLog.length + 1;
      const noopEntry: RaftLogEntry = {
        index: noopIdx,
        term: this.volatileTerm,
        entryKind: "NOOP",
        commandDigest: computeRaftCommandDigest("NOOP")
      };
      this.volatileLog.push(noopEntry);
      this.enqueuePersistence(
        {
          persistKind: "LOG_APPEND",
          term: this.volatileTerm,
          targetVotedFor: this.durableState.votedFor,
          targetLog: this.volatileLog,
          onDurableAction: {
            kind: "LEADER_NOOP_SELF_MATCH",
            tenureGen: this.leaderTenureGen,
            noopIndex: noopIdx
          }
        },
        ctx
      );
    }
  }

  private broadcastAppendEntriesToAllPeers(ctx: SimulationContext): void {
    if (this.availability === "CRASHED" || this.role !== "LEADER") return;
    for (const peerId of this.peerIds) {
      this.sendAppendEntriesToPeer(peerId, ctx);
    }
  }

  private sendAppendEntriesToPeer(peerId: string, ctx: SimulationContext): void {
    if (this.availability === "CRASHED" || this.role !== "LEADER") return;
    const durableLen = this.durableState.log.length;
    const nextIdx = Math.min(this.nextIndex.get(peerId) ?? 1, durableLen + 1);
    const prevLogIndex = Math.max(0, nextIdx - 1);
    const prevLogTerm = prevLogIndex > 0 ? (this.durableState.log[prevLogIndex - 1]?.term ?? 0) : 0;
    const entries =
      nextIdx <= durableLen
        ? deepCloneJson(this.durableState.log.slice(prevLogIndex, prevLogIndex + RAFT_RESOURCE_CEILINGS.maxEntriesPerAppendRpc))
        : ([] as RaftLogEntry[]);

    const rpcSeq = this.nextRpcSeq;
    this.nextRpcSeq += 1;
    const rpcId = `raft-ae-${this.id}-${String(rpcSeq)}`;
    const expectedMatchEnd = prevLogIndex + entries.length;

    const req: AppendEntriesRequest = {
      kind: "RAFT_APPEND_ENTRIES",
      rpcId,
      rpcSeq,
      clusterId: this.clusterId,
      senderId: this.id,
      targetId: peerId,
      term: this.volatileTerm,
      leaderId: this.id,
      prevLogIndex,
      prevLogTerm,
      entries,
      leaderCommit: this.commitIndex,
      leaderTenureGen: this.leaderTenureGen
    };

    this.trackOutboundRpc({
      rpcId,
      rpcSeq,
      kind: "APPEND_ENTRIES",
      targetPeerId: peerId,
      term: this.volatileTerm,
      leaderTenureGen: this.leaderTenureGen,
      sentAtUs: ctx.virtualTimeUs,
      prevLogIndex,
      expectedMatchEnd
    });

    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "RAFT_APPEND_ENTRIES",
      requestId: rpcId,
      operation: "WRITE",
      sourceNodeId: this.id,
      targetNodeId: peerId,
      replyToNodeId: this.id,
      correlationTag: rpcId,
      protocolPayload: req as unknown as Readonly<Record<string, unknown>>,
      causalParentEventId: ctx.currentEventId
    });
  }

  private trackOutboundRpc(entry: PendingOutboundRpc): void {
    // Bound outstanding RPC correlation entries per peer cleanly (Correction #9).
    let countForPeer = 0;
    let oldestKeyForPeer: string | null = null;
    for (const [k, existing] of this.outboundRpcs.entries()) {
      if (existing.targetPeerId === entry.targetPeerId) {
        if (oldestKeyForPeer === null) oldestKeyForPeer = k;
        countForPeer += 1;
      }
    }
    if (countForPeer >= this.maxPendingAppendEntriesPerPeer && oldestKeyForPeer !== null) {
      this.outboundRpcs.delete(oldestKeyForPeer);
    }
    this.outboundRpcs.set(entry.rpcId, entry);
  }

  private handleNetworkMessage(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    if (this.availability === "CRASHED") {
      ctx.emitTrace({
        type: "RAFT_DROPPED_ON_CRASHED_NODE",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId: event.eventId
      });
      return;
    }

    if (envelope.kind === "CLIENT_REQUEST" || envelope.kind === "DB_REQUEST") {
      this.handleClientRequest(envelope, event, ctx);
      return;
    }

    const raw = envelope.protocolPayload;
    if (!raw || typeof raw !== "object") {
      this.staleRpcsIgnored += 1;
      return;
    }

    if (envelope.kind === "RAFT_REQUEST_VOTE") {
      this.handleRequestVote(raw as unknown as RequestVoteRequest, envelope, event, ctx);
    } else if (envelope.kind === "RAFT_REQUEST_VOTE_RESP") {
      this.handleRequestVoteResponse(raw as unknown as RequestVoteResponse, event, ctx);
    } else if (envelope.kind === "RAFT_APPEND_ENTRIES") {
      this.handleAppendEntries(raw as unknown as AppendEntriesRequest, envelope, event, ctx);
    } else if (envelope.kind === "RAFT_APPEND_ENTRIES_RESP") {
      this.handleAppendEntriesResponse(raw as unknown as AppendEntriesResponse, event, ctx);
    }
  }

  private handleClientRequest(
    envelope: NetworkEnvelope,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    const originKind: "CLIENT_REQUEST" | "DB_REQUEST" =
      envelope.kind === "DB_REQUEST" ? "DB_REQUEST" : "CLIENT_REQUEST";
    const key = typeof envelope.meta?.key === "string" ? envelope.meta.key : "k1";
    const value =
      envelope.operation === "WRITE"
        ? typeof envelope.meta?.value === "string"
          ? envelope.meta.value
          : `v-${envelope.requestId}`
        : undefined;

    if (
      utf8ByteLength(key) + (value !== undefined ? utf8ByteLength(value) : 0) >
      RAFT_RESOURCE_CEILINGS.maxCommandPayloadBytes
    ) {
      this.sendClientOpReply(
        originKind,
        envelope.requestId,
        envelope.operation,
        envelope.replyToNodeId,
        envelope.correlationTag,
        false,
        "INVALID_COMMAND_PAYLOAD",
        { key },
        { outcome: "REJECTED_INVALID_PAYLOAD" },
        event.eventId,
        ctx
      );
      return;
    }

    const requestedConsistency = envelope.protocolPayload?.readConsistency;
    const effectiveReadConsistency =
      requestedConsistency !== undefined ? requestedConsistency : this.readConsistency;

    if (envelope.operation === "READ") {
      if (effectiveReadConsistency !== "READ_AS_LOG_ENTRY" && effectiveReadConsistency !== "STALE_LOCAL_READ") {
        this.sendClientOpReply(
          originKind,
          envelope.requestId,
          "READ",
          envelope.replyToNodeId,
          envelope.correlationTag,
          false,
          "UNSUPPORTED_CONSENSUS_READ_POLICY",
          { key },
          { outcome: "UNSUPPORTED_CONSENSUS_READ_POLICY" },
          event.eventId,
          ctx
        );
        return;
      }

      // UQ-018: Explicitly non-linearizable local read from local state machine at lastApplied
      if (effectiveReadConsistency === "STALE_LOCAL_READ") {
        this.staleLocalReadsServed += 1;
        const cur = this.kv.get(key);
        ctx.emitTrace({
          type: "RAFT_STALE_LOCAL_READ_SERVED",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: event.eventId,
          details: {
            clusterId: this.clusterId,
            role: this.role,
            term: this.volatileTerm,
            lastApplied: this.lastApplied,
            leaderIdHint: this.leaderIdHint,
            key,
            value: cur?.value ?? null,
            staleLocalRead: true
          }
        });
        this.sendClientOpReply(
          originKind,
          envelope.requestId,
          "READ",
          envelope.replyToNodeId,
          envelope.correlationTag,
          true,
          undefined,
          {
            key,
            ...(cur?.value !== undefined ? { value: cur.value } : {}),
            epoch: cur?.epoch ?? 0,
            lsn: cur?.lsn ?? this.lastApplied,
            version: cur?.version ?? 0,
            replicaId: this.id
          },
          {
            outcome: "STALE_LOCAL_READ",
            staleLocalRead: true,
            key,
            value: cur?.value ?? null,
            version: cur?.version ?? 0,
            lastApplied: this.lastApplied,
            term: this.volatileTerm,
            leaderIdHint: this.leaderIdHint
          },
          event.eventId,
          ctx
        );
        return;
      }
    }

    if (this.role !== "LEADER") {
      this.nonLeaderRejections += 1;
      ctx.emitTrace({
        type: "RAFT_NOT_LEADER_REJECTED",
        componentId: this.id,
        requestId: envelope.requestId,
        causalParentEventId: event.eventId,
        failureReason: "REJECTED_NOT_LEADER",
        details: {
          role: this.role,
          term: this.volatileTerm,
          leaderIdHint: this.leaderIdHint,
          operation: envelope.operation
        }
      });
      this.sendClientOpReply(
        originKind,
        envelope.requestId,
        envelope.operation,
        envelope.replyToNodeId,
        envelope.correlationTag,
        false,
        "REJECTED_NOT_LEADER",
        { key, ...(this.leaderIdHint !== null ? { replicaId: this.leaderIdHint } : {}) },
        {
          outcome: "REJECTED_NOT_LEADER",
          leaderIdHint: this.leaderIdHint,
          term: this.volatileTerm
        },
        event.eventId,
        ctx
      );
      return;
    }

    if (this.volatileLog.length >= this.maxLogEntries) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `RaftNode "${this.id}" log length exceeded limit (${String(this.maxLogEntries)})`
      );
    }

    const entryKind: RaftEntryKind = envelope.operation === "READ" ? "READ" : "WRITE";
    if (entryKind === "READ") {
      this.clientLoggedReadsAdmitted += 1;
    } else {
      this.clientWritesAdmitted += 1;
    }

    const logIndex = this.volatileLog.length + 1;
    const entryTerm = this.volatileTerm;
    const commandDigest = computeRaftCommandDigest(entryKind, key, value, envelope.requestId);
    const logEntry: RaftLogEntry = {
      index: logIndex,
      term: entryTerm,
      entryKind,
      commandDigest,
      requestId: envelope.requestId,
      key,
      ...(value !== undefined ? { value } : {})
    };
    this.volatileLog.push(logEntry);
    this.pendingClientOps.set(logIndex, {
      logIndex,
      term: entryTerm,
      leaderTenureGen: this.leaderTenureGen,
      entryKind,
      requestId: envelope.requestId,
      replyToNodeId: envelope.replyToNodeId,
      originKind,
      ...(envelope.correlationTag !== undefined ? { correlationTag: envelope.correlationTag } : {}),
      key,
      ...(value !== undefined ? { value } : {}),
      ...(envelope.meta !== undefined ? { envelopeMeta: deepCloneJson(envelope.meta) } : {}),
      causalEventId: event.eventId,
      admittedAtUs: ctx.virtualTimeUs
    });

    ctx.emitTrace({
      type: "RAFT_CLIENT_ADMITTED",
      componentId: this.id,
      requestId: envelope.requestId,
      causalParentEventId: event.eventId,
      details: {
        outcome: "ADMITTED",
        index: logIndex,
        term: entryTerm,
        entryKind,
        key
      }
    });

    this.enqueuePersistence(
      {
        persistKind: "LOG_APPEND",
        term: entryTerm,
        targetVotedFor: this.durableState.votedFor,
        targetLog: this.volatileLog,
        onDurableAction: {
          kind: "LEADER_ENTRY_SELF_MATCH",
          tenureGen: this.leaderTenureGen,
          entryIndex: logIndex,
          term: entryTerm
        }
      },
      ctx
    );
  }

  private handleRequestVote(
    req: RequestVoteRequest,
    envelope: NetworkEnvelope,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (req.clusterId !== this.clusterId || !this.clusterNodeIds.includes(req.senderId)) {
      this.staleRpcsIgnored += 1;
      return;
    }

    if (req.term < this.volatileTerm) {
      this.sendVoteResponse(req, envelope.replyToNodeId, this.volatileTerm, false, event.eventId, ctx);
      return;
    }

    let termIncreased = false;
    if (req.term > this.volatileTerm) {
      this.stepDownToFollower(req.term, ctx);
      termIncreased = true;
    }

    const logUpToDate = this.isCandidateLogUpToDate(req.lastLogTerm, req.lastLogIndex);
    const voteAvailable = this.volatileVotedFor === null || this.volatileVotedFor === req.candidateId;
    const shouldGrant = req.term === this.volatileTerm && voteAvailable && logUpToDate;

    if (!logUpToDate) {
      ctx.emitTrace({
        type: "RAFT_VOTE_DENIED_STALE_LOG",
        componentId: this.id,
        targetId: req.candidateId,
        requestId: req.rpcId,
        causalParentEventId: event.eventId,
        details: {
          candidateTerm: req.term,
          candidateLastLogTerm: req.lastLogTerm,
          candidateLastLogIndex: req.lastLogIndex,
          localLastLogTerm:
            this.durableState.log.length > 0
              ? this.durableState.log[this.durableState.log.length - 1]!.term
              : 0,
          localLastLogIndex: this.durableState.log.length
        }
      });
    }

    if (shouldGrant) {
      const alreadyDurablyGranted =
        this.inFlightPersist === null &&
        this.pendingPersistQueue.length === 0 &&
        this.durableState.currentTerm === req.term &&
        this.durableState.votedFor === req.candidateId;
      if (alreadyDurablyGranted && this.lastVotePersistId !== null) {
        this.scheduleElectionTimer(ctx);
        this.invariantMonitor?.recordObservation({
          kind: "DURABLE_ACTION_EMITTED",
          clusterId: this.clusterId,
          branchId: this.branchId,
          nodeId: this.id,
          actionKind: "GRANT_VOTE",
          term: req.term,
          persistId: this.lastVotePersistId,
          crashGeneration: this.crashGeneration,
          targetPeerId: req.candidateId,
          timestampUs: ctx.virtualTimeUs,
          eventSeq: event.seq
        });
        this.sendVoteResponse(req, envelope.replyToNodeId, this.volatileTerm, true, event.eventId, ctx);
        return;
      }

      this.volatileVotedFor = req.candidateId;
      this.enqueuePersistence(
        {
          persistKind: "VOTE",
          term: req.term,
          targetVotedFor: req.candidateId,
          onDurableAction: {
            kind: "REPLY_REQUEST_VOTE",
            req,
            replyToNodeId: envelope.replyToNodeId,
            grantVote: true,
            causalEventId: event.eventId
          }
        },
        ctx
      );
      return;
    }

    if (termIncreased) {
      this.enqueuePersistence(
        {
          persistKind: "TERM_FENCE",
          term: req.term,
          targetVotedFor: null,
          onDurableAction: {
            kind: "REPLY_REQUEST_VOTE",
            req,
            replyToNodeId: envelope.replyToNodeId,
            grantVote: false,
            causalEventId: event.eventId
          }
        },
        ctx
      );
      return;
    }

    this.sendVoteResponse(req, envelope.replyToNodeId, this.volatileTerm, false, event.eventId, ctx);
  }

  private handleRequestVoteResponse(
    resp: RequestVoteResponse,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (resp.clusterId !== this.clusterId || !this.clusterNodeIds.includes(resp.senderId)) {
      this.staleRpcsIgnored += 1;
      return;
    }

    // Mandatory Correction #5: always process legitimate higher-term observation first,
    // even if rpcId or tenureGen is stale or evicted!
    if (resp.term > this.volatileTerm) {
      this.outboundRpcs.delete(resp.rpcId);
      this.stepDownToFollower(resp.term, ctx);
      this.enqueuePersistence(
        {
          persistKind: "TERM_FENCE",
          term: resp.term,
          targetVotedFor: null,
          onDurableAction: { kind: "NONE" }
        },
        ctx
      );
      return;
    }

    const tracked = this.outboundRpcs.get(resp.rpcId);
    if (
      !tracked ||
      tracked.kind !== "REQUEST_VOTE" ||
      tracked.targetPeerId !== resp.senderId ||
      this.role !== "CANDIDATE" ||
      resp.term !== this.volatileTerm ||
      resp.leaderTenureGen !== this.leaderTenureGen
    ) {
      this.staleRpcsIgnored += 1;
      ctx.emitTrace({
        type: "RAFT_STALE_RPC_IGNORED",
        componentId: this.id,
        requestId: resp.rpcId,
        causalParentEventId: event.eventId,
        details: { rpcKind: resp.kind, respTerm: resp.term, currentTerm: this.volatileTerm }
      });
      return;
    }

    this.outboundRpcs.delete(resp.rpcId);

    if (!resp.voteGranted) {
      return;
    }

    // Unique-voter check inside the current (term, leaderTenureGen)
    if (!this.votersGrantedThisElection.has(resp.senderId)) {
      this.votersGrantedThisElection.add(resp.senderId);
    }

    // Ensure self-vote persisted cleanly before counting majority
    if (
      this.durableState.currentTerm === this.volatileTerm &&
      this.durableState.votedFor === this.id &&
      this.votersGrantedThisElection.has(this.id) &&
      this.votersGrantedThisElection.size >= this.quorumSize
    ) {
      this.becomeLeader(event, ctx);
    }
  }

  private handleAppendEntries(
    req: AppendEntriesRequest,
    envelope: NetworkEnvelope,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (req.clusterId !== this.clusterId || !this.clusterNodeIds.includes(req.senderId)) {
      this.staleRpcsIgnored += 1;
      return;
    }

    if (req.term < this.volatileTerm) {
      this.sendAppendEntriesResponse(
        req,
        envelope.replyToNodeId,
        this.volatileTerm,
        false,
        0,
        undefined,
        undefined,
        event.eventId,
        ctx
      );
      return;
    }

    let termChanged = false;
    if (req.term > this.volatileTerm) {
      this.stepDownToFollower(req.term, ctx);
      termChanged = true;
    } else if (this.role === "CANDIDATE") {
      this.role = "FOLLOWER";
      this.leaderTenureGen += 1;
    }

    this.leaderIdHint = req.leaderId;
    this.scheduleElectionTimer(ctx);

    const prevOk =
      req.prevLogIndex === 0 ||
      (req.prevLogIndex <= this.volatileLog.length &&
        this.volatileLog[req.prevLogIndex - 1]?.term === req.prevLogTerm);

    if (!prevOk) {
      let conflictTerm: number | undefined;
      let conflictIndex: number;
      if (req.prevLogIndex > this.volatileLog.length) {
        conflictIndex = this.volatileLog.length + 1;
      } else {
        const mismatchEntry = this.volatileLog[req.prevLogIndex - 1]!;
        conflictTerm = mismatchEntry.term;
        let firstIdx = req.prevLogIndex;
        while (firstIdx > 1 && this.volatileLog[firstIdx - 2]?.term === conflictTerm) {
          firstIdx -= 1;
        }
        conflictIndex = firstIdx;
      }

      if (termChanged || this.inFlightPersist !== null || this.pendingPersistQueue.length > 0) {
        this.enqueuePersistence(
          {
            persistKind: "TERM_FENCE",
            term: req.term,
            targetVotedFor: this.volatileVotedFor,
            onDurableAction: {
              kind: "REPLY_APPEND_ENTRIES",
              req,
              replyToNodeId: envelope.replyToNodeId,
              success: false,
              matchIndex: this.durableState.log.length,
              conflictTerm,
              conflictIndex,
              causalEventId: event.eventId
            }
          },
          ctx
        );
      } else {
        this.sendAppendEntriesResponse(
          req,
          envelope.replyToNodeId,
          this.volatileTerm,
          false,
          this.durableState.log.length,
          conflictTerm,
          conflictIndex,
          event.eventId,
          ctx
        );
      }
      return;
    }

    // Reconcile incoming entries against existing suffix without blind prefix truncation
    let modifiedLog = false;
    let conflictingIdx = -1;
    let appendFromOffset = 0;

    for (let i = 0; i < req.entries.length; i++) {
      const targetPos = req.prevLogIndex + i;
      const incoming = req.entries[i]!;
      const existing = this.volatileLog[targetPos];
      if (existing === undefined) {
        appendFromOffset = i;
        modifiedLog = true;
        break;
      }
      if (existing.term !== incoming.term || existing.commandDigest !== incoming.commandDigest) {
        conflictingIdx = targetPos;
        appendFromOffset = i;
        modifiedLog = true;
        break;
      }
      appendFromOffset = i + 1;
    }

    const matchEnd = req.prevLogIndex + req.entries.length;

    if (modifiedLog) {
      const nextLog =
        conflictingIdx >= 0
          ? this.volatileLog.slice(0, conflictingIdx)
          : [...this.volatileLog];
      for (let i = appendFromOffset; i < req.entries.length; i++) {
        nextLog.push(deepCloneJson(req.entries[i]!));
      }
      if (nextLog.length > this.maxLogEntries) {
        throw new ParadoxError(
          "RESOURCE_LIMIT_EXCEEDED",
          `RaftNode "${this.id}" log length exceeded limit (${String(this.maxLogEntries)})`
        );
      }
      this.volatileLog = nextLog;
      this.enqueuePersistence(
        {
          persistKind: conflictingIdx >= 0 ? "LOG_TRUNCATE_APPEND" : "LOG_APPEND",
          term: req.term,
          targetVotedFor: this.volatileVotedFor,
          targetLog: this.volatileLog,
          onDurableAction: {
            kind: "REPLY_APPEND_ENTRIES",
            req,
            replyToNodeId: envelope.replyToNodeId,
            success: true,
            matchIndex: matchEnd,
            causalEventId: event.eventId
          }
        },
        ctx
      );
      return;
    }

    if (termChanged || this.inFlightPersist !== null || this.pendingPersistQueue.length > 0) {
      this.enqueuePersistence(
        {
          persistKind: "TERM_FENCE",
          term: req.term,
          targetVotedFor: this.volatileVotedFor,
          onDurableAction: {
            kind: "REPLY_APPEND_ENTRIES",
            req,
            replyToNodeId: envelope.replyToNodeId,
            success: true,
            matchIndex: matchEnd,
            causalEventId: event.eventId
          }
        },
        ctx
      );
      return;
    }

    this.advanceFollowerCommitAndApply(req, event, ctx);
    this.sendAppendEntriesResponse(
      req,
      envelope.replyToNodeId,
      this.volatileTerm,
      true,
      matchEnd,
      undefined,
      undefined,
      event.eventId,
      ctx
    );
  }

  private handleAppendEntriesResponse(
    resp: AppendEntriesResponse,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    if (resp.clusterId !== this.clusterId || !this.clusterNodeIds.includes(resp.senderId)) {
      this.staleRpcsIgnored += 1;
      return;
    }

    // Mandatory Correction #5: Always fence higher-term observations even for evicted/obsolete rpcIds
    if (resp.term > this.volatileTerm) {
      this.outboundRpcs.delete(resp.rpcId);
      this.stepDownToFollower(resp.term, ctx);
      this.enqueuePersistence(
        {
          persistKind: "TERM_FENCE",
          term: resp.term,
          targetVotedFor: null,
          onDurableAction: { kind: "NONE" }
        },
        ctx
      );
      return;
    }

    const tracked = this.outboundRpcs.get(resp.rpcId);
    if (
      !tracked ||
      tracked.kind !== "APPEND_ENTRIES" ||
      tracked.targetPeerId !== resp.senderId ||
      this.role !== "LEADER" ||
      resp.term !== this.volatileTerm ||
      resp.leaderTenureGen !== this.leaderTenureGen
    ) {
      this.staleRpcsIgnored += 1;
      ctx.emitTrace({
        type: "RAFT_STALE_RPC_IGNORED",
        componentId: this.id,
        requestId: resp.rpcId,
        causalParentEventId: event.eventId,
        details: { rpcKind: resp.kind, respTerm: resp.term, currentTerm: this.volatileTerm }
      });
      return;
    }

    this.outboundRpcs.delete(resp.rpcId);

    const prevMatch = this.matchIndex.get(resp.senderId) ?? 0;
    const prevNext = this.nextIndex.get(resp.senderId) ?? 1;

    if (resp.success) {
      const clampedMatch = Math.min(resp.matchIndex, this.durableState.log.length);
      const nextMatch = Math.max(prevMatch, clampedMatch);
      this.matchIndex.set(resp.senderId, nextMatch);
      this.nextIndex.set(resp.senderId, Math.max(prevNext, nextMatch + 1));
      if (nextMatch > prevMatch) {
        this.evaluateLeaderCommit(event, ctx);
      }
      if ((this.nextIndex.get(resp.senderId) ?? 1) <= this.durableState.log.length) {
        this.sendAppendEntriesToPeer(resp.senderId, ctx);
      }
      return;
    }

    // Mandatory Correction #5: stale failure from already-matched prefix cannot regress nextIndex
    if (tracked.prevLogIndex < prevMatch) {
      this.staleRpcsIgnored += 1;
      return;
    }

    let candidateNext = prevNext - 1;
    if (resp.conflictTerm !== undefined) {
      let lastMatchingIdx = -1;
      for (let idx = this.durableState.log.length - 1; idx >= 0; idx--) {
        if (this.durableState.log[idx]!.term === resp.conflictTerm) {
          lastMatchingIdx = idx + 1;
          break;
        }
      }
      if (lastMatchingIdx > 0) {
        candidateNext = lastMatchingIdx + 1;
      } else if (resp.conflictIndex !== undefined) {
        candidateNext = resp.conflictIndex;
      }
    } else if (resp.conflictIndex !== undefined) {
      candidateNext = resp.conflictIndex;
    }

    const floorNext = Math.max(1, prevMatch + 1);
    const safeNext = Math.min(prevNext, Math.max(floorNext, candidateNext));
    this.nextIndex.set(resp.senderId, safeNext);
    if (safeNext < prevNext || safeNext <= this.durableState.log.length) {
      this.sendAppendEntriesToPeer(resp.senderId, ctx);
    }
  }

  private advanceFollowerCommitAndApply(
    req: AppendEntriesRequest,
    event: SimulationEvent,
    ctx: SimulationContext
  ): void {
    const prevCommit = this.commitIndex;
    const boundedCandidate = computeSafeFollowerCommitIndex(
      prevCommit,
      req.leaderCommit,
      req.prevLogIndex,
      req.entries.length
    );
    const nextCommit = Math.min(boundedCandidate, this.durableState.log.length);
    if (nextCommit <= prevCommit) {
      return;
    }

    this.invariantMonitor?.recordObservation({
      kind: "FOLLOWER_COMMIT_UPDATED",
      clusterId: this.clusterId,
      branchId: this.branchId,
      nodeId: this.id,
      term: this.volatileTerm,
      prevCommitIndex: prevCommit,
      newCommitIndex: nextCommit,
      rpcPrevLogIndex: req.prevLogIndex,
      rpcEntriesLength: req.entries.length,
      rpcLeaderCommit: req.leaderCommit,
      localLastLogIndex: this.durableState.log.length,
      timestampUs: ctx.virtualTimeUs,
      eventSeq: event.seq
    });

    this.commitIndex = nextCommit;
    this.committedEntriesCount += nextCommit - prevCommit;

    ctx.emitTrace({
      type: "RAFT_COMMIT_ADVANCED",
      componentId: this.id,
      causalParentEventId: event.eventId,
      stateBefore: { commitIndex: prevCommit },
      stateAfter: {
        commitIndex: nextCommit,
        role: this.role,
        matchedThrough: req.prevLogIndex + req.entries.length
      }
    });

    this.applyCommittedEntries(event, ctx);
  }

  private evaluateLeaderCommit(event: SimulationEvent, ctx: SimulationContext): boolean {
    if (this.availability === "CRASHED" || this.role !== "LEADER") return false;
    const prevCommit = this.commitIndex;
    const durableLen = this.durableState.log.length;

    for (let n = durableLen; n > prevCommit; n--) {
      const anchor = this.durableState.log[n - 1];
      // Figure 8 rule (§5.4.2): leader only advances commitIndex via an entry from currentTerm
      if (!anchor || anchor.term !== this.volatileTerm) {
        continue;
      }

      const matchedNodeIds: string[] = [];
      for (const memberId of this.clusterNodeIds) {
        const matchVal = memberId === this.id ? durableLen : (this.matchIndex.get(memberId) ?? 0);
        if (matchVal >= n) {
          matchedNodeIds.push(memberId);
        }
      }

      if (matchedNodeIds.length >= this.quorumSize) {
        // Record direct anchor first so indirect commits reference a committed current-term anchor cleanly
        this.invariantMonitor?.recordObservation({
          kind: "ENTRY_COMMITTED",
          clusterId: this.clusterId,
          branchId: this.branchId,
          nodeId: this.id,
          index: n,
          entryTerm: anchor.term,
          commitTerm: this.volatileTerm,
          commandDigest: anchor.commandDigest,
          matchedNodeIds,
          quorumSize: this.quorumSize,
          timestampUs: ctx.virtualTimeUs,
          eventSeq: event.seq
        });

        for (let idx = prevCommit + 1; idx < n; idx++) {
          const entry = this.durableState.log[idx - 1]!;
          this.invariantMonitor?.recordObservation({
            kind: "ENTRY_COMMITTED",
            clusterId: this.clusterId,
            branchId: this.branchId,
            nodeId: this.id,
            index: idx,
            entryTerm: entry.term,
            commitTerm: this.volatileTerm,
            commandDigest: entry.commandDigest,
            indirectViaIndex: n,
            timestampUs: ctx.virtualTimeUs,
            eventSeq: event.seq
          });
          ctx.emitTrace({
            type: "RAFT_ENTRY_COMMITTED",
            componentId: this.id,
            ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}),
            causalParentEventId: event.eventId,
            details: {
              outcome: "COMMITTED",
              index: idx,
              entryTerm: entry.term,
              commitTerm: this.volatileTerm,
              indirectViaIndex: n
            }
          });
        }

        ctx.emitTrace({
          type: "RAFT_ENTRY_COMMITTED",
          componentId: this.id,
          ...(anchor.requestId !== undefined ? { requestId: anchor.requestId } : {}),
          causalParentEventId: event.eventId,
          details: {
            outcome: "COMMITTED",
            index: n,
            entryTerm: anchor.term,
            commitTerm: this.volatileTerm,
            matchedNodeIds
          }
        });

        this.commitIndex = n;
        this.committedEntriesCount += n - prevCommit;
        this.applyCommittedEntries(event, ctx);
        this.broadcastAppendEntriesToAllPeers(ctx);
        return true;
      }
    }
    return false;
  }

  private applyCommittedEntries(event: SimulationEvent, ctx: SimulationContext): void {
    while (this.lastApplied < this.commitIndex && this.lastApplied < this.durableState.log.length) {
      const nextIdx = this.lastApplied + 1;
      const entry = this.durableState.log[nextIdx - 1]!;
      let appliedVal: string | undefined;
      let appliedVer = 0;
      let resultDigest: string;

      if (entry.entryKind === "WRITE") {
        const key = entry.key ?? "k1";
        const val = entry.value ?? "";
        const prev = this.kv.get(key);
        const version = (prev?.version ?? 0) + 1;
        this.kv.set(key, {
          key,
          value: val,
          epoch: entry.term,
          lsn: entry.index,
          version,
          writtenAtUs: ctx.virtualTimeUs
        });
        appliedVal = val;
        appliedVer = version;
        resultDigest = sha256Hex(canonicalStringify({ kind: "WRITE", key, value: val, version }));
      } else if (entry.entryKind === "READ") {
        const key = entry.key ?? "k1";
        const cur = this.kv.get(key);
        appliedVal = cur?.value;
        appliedVer = cur?.version ?? 0;
        resultDigest = sha256Hex(
          canonicalStringify({ kind: "READ", key, value: cur?.value ?? null, version: appliedVer })
        );
      } else {
        resultDigest = sha256Hex(canonicalStringify({ kind: "NOOP", index: entry.index, term: entry.term }));
      }

      this.lastApplied = nextIdx;
      this.appliedEntriesCount += 1;

      this.invariantMonitor?.recordObservation({
        kind: "ENTRY_APPLIED",
        clusterId: this.clusterId,
        branchId: this.branchId,
        nodeId: this.id,
        index: nextIdx,
        term: entry.term,
        commandDigest: entry.commandDigest,
        resultDigest,
        timestampUs: ctx.virtualTimeUs,
        eventSeq: event.seq
      });

      ctx.emitTrace({
        type: "RAFT_ENTRY_APPLIED",
        componentId: this.id,
        ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}),
        causalParentEventId: event.eventId,
        details: {
          outcome: "APPLIED",
          index: nextIdx,
          term: entry.term,
          entryKind: entry.entryKind,
          ...(entry.key !== undefined ? { key: entry.key } : {}),
          ...(appliedVal !== undefined ? { value: appliedVal } : {}),
          role: this.role
        }
      });

      const pending = this.pendingClientOps.get(nextIdx);
      if (pending) {
        this.pendingClientOps.delete(nextIdx);
        // Only reply to originating client if still active leader in matching tenure & term (Correction #3)
        if (
          this.role === "LEADER" &&
          pending.term === entry.term &&
          pending.leaderTenureGen === this.leaderTenureGen
        ) {
          this.appliedClientOpsCount += 1;
          this.sendClientOpReply(
            pending.originKind,
            pending.requestId,
            entry.entryKind === "READ" ? "READ" : "WRITE",
            pending.replyToNodeId,
            pending.correlationTag,
            true,
            undefined,
            {
              key: pending.key,
              ...(appliedVal !== undefined ? { value: appliedVal } : {}),
              epoch: entry.term,
              lsn: nextIdx,
              version: appliedVer,
              acked: true,
              durable: true,
              replicaId: this.id
            },
            {
              outcome: "APPLIED",
              index: nextIdx,
              term: entry.term,
              entryKind: entry.entryKind,
              key: pending.key,
              value: appliedVal ?? null,
              version: appliedVer,
              staleLocalRead: false
            },
            pending.causalEventId ?? event.eventId,
            ctx
          );
        }
      }
    }
  }

  private sendVoteResponse(
    req: RequestVoteRequest,
    targetNodeId: string,
    term: number,
    voteGranted: boolean,
    causalEventId: string | null,
    ctx: SimulationContext
  ): void {
    const resp: RequestVoteResponse = {
      kind: "RAFT_REQUEST_VOTE_RESPONSE",
      rpcId: req.rpcId,
      rpcSeq: req.rpcSeq,
      clusterId: this.clusterId,
      senderId: this.id,
      targetId: targetNodeId,
      term,
      voteGranted,
      leaderTenureGen: req.leaderTenureGen
    };

    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "RAFT_REQUEST_VOTE_RESP",
      requestId: req.rpcId,
      operation: "WRITE",
      sourceNodeId: this.id,
      targetNodeId,
      replyToNodeId: this.id,
      correlationTag: req.rpcId,
      ok: voteGranted,
      protocolPayload: resp as unknown as Readonly<Record<string, unknown>>,
      causalParentEventId: causalEventId
    });
  }

  private sendAppendEntriesResponse(
    req: AppendEntriesRequest,
    targetNodeId: string,
    term: number,
    success: boolean,
    matchIndex: number,
    conflictTerm: number | undefined,
    conflictIndex: number | undefined,
    causalEventId: string | null,
    ctx: SimulationContext
  ): void {
    const resp: AppendEntriesResponse = {
      kind: "RAFT_APPEND_ENTRIES_RESPONSE",
      rpcId: req.rpcId,
      rpcSeq: req.rpcSeq,
      clusterId: this.clusterId,
      senderId: this.id,
      targetId: targetNodeId,
      term,
      success,
      matchIndex,
      leaderTenureGen: req.leaderTenureGen,
      ...(conflictTerm !== undefined ? { conflictTerm } : {}),
      ...(conflictIndex !== undefined ? { conflictIndex } : {})
    };

    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: "RAFT_APPEND_ENTRIES_RESP",
      requestId: req.rpcId,
      operation: "WRITE",
      sourceNodeId: this.id,
      targetNodeId,
      replyToNodeId: this.id,
      correlationTag: req.rpcId,
      ok: success,
      protocolPayload: resp as unknown as Readonly<Record<string, unknown>>,
      causalParentEventId: causalEventId
    });
  }

  private sendClientOpReply(
    originKind: "CLIENT_REQUEST" | "DB_REQUEST",
    requestId: string,
    operation: "READ" | "WRITE",
    targetNodeId: string,
    correlationTag: string | undefined,
    ok: boolean,
    failureReason: string | undefined,
    meta: ReplicationEnvelopeMeta | undefined,
    protocolPayload: Readonly<Record<string, unknown>>,
    causalEventId: string | null,
    ctx: SimulationContext
  ): void {
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: originKind === "DB_REQUEST" ? "DB_RESPONSE" : "CLIENT_RESPONSE",
      requestId,
      operation,
      sourceNodeId: this.id,
      targetNodeId,
      replyToNodeId: this.id,
      ...(correlationTag !== undefined ? { correlationTag } : {}),
      ok,
      ...(failureReason !== undefined ? { failureReason } : {}),
      ...(meta !== undefined ? { meta } : {}),
      protocolPayload,
      causalParentEventId: causalEventId
    });
  }

  private isCandidateLogUpToDate(candLastLogTerm: number, candLastLogIndex: number): boolean {
    const localLen = this.durableState.log.length;
    const localLastTerm = localLen > 0 ? this.durableState.log[localLen - 1]!.term : 0;
    return candLastLogTerm > localLastTerm || (candLastLogTerm === localLastTerm && candLastLogIndex >= localLen);
  }

  private cancelAllTimers(ctx: SimulationContext): void {
    if (this.electionTimerEventId !== null) {
      ctx.cancel(this.electionTimerEventId);
      this.electionTimerEventId = null;
      this.electionTargetLocalUs = null;
    }
    if (this.heartbeatTimerEventId !== null) {
      ctx.cancel(this.heartbeatTimerEventId);
      this.heartbeatTimerEventId = null;
      this.heartbeatTargetLocalUs = null;
    }
    if (this.inFlightPersistTimerId !== null) {
      ctx.cancel(this.inFlightPersistTimerId);
      this.inFlightPersistTimerId = null;
    }
  }

  private applyFault(payload: FaultDispatchPayload, ctx: SimulationContext): void {
    if (
      applyNodeResilienceFault(payload, ctx, {
        componentId: this.id,
        localClock: this.localClock,
        diskModel: this.diskModel,
        onClockUpdated: (c) => this.rescheduleConsensusTimers(c)
      })
    ) {
      return;
    }

    if (payload.type === "NODE_CRASH" && this.availability !== "CRASHED") {
      this.availability = "CRASHED";
      this.cancelAllTimers(ctx);
      this.pendingPersistQueue = [];
      this.inFlightPersist = null;
      this.role = "FOLLOWER";
      this.leaderIdHint = null;
      this.commitIndex = 0;
      this.lastApplied = 0;
      this.leaderTenureGen += 1;
      this.votersGrantedThisElection.clear();
      this.nextIndex.clear();
      this.matchIndex.clear();
      this.outboundRpcs.clear();
      this.kv.clear();
      this.pendingClientOps.clear();
      // Discard uncommitted volatile writes and mirror last durably fsynced state
      this.volatileTerm = this.durableState.currentTerm;
      this.volatileVotedFor = this.durableState.votedFor;
      this.volatileLog = deepCloneJson(this.durableState.log);

      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "CRASHED");
      this.reportMetrics(ctx);

      this.invariantMonitor?.recordObservation({
        kind: "NODE_CRASHED",
        clusterId: this.clusterId,
        branchId: this.branchId,
        nodeId: this.id,
        crashGeneration: this.crashGeneration,
        timestampUs: ctx.virtualTimeUs,
        eventSeq: ctx.currentSeq
      });

      ctx.emitTrace({
        type: "NODE_CRASHED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "HEALTHY", term: this.durableState.currentTerm },
        stateAfter: {
          availability: "CRASHED",
          durableTerm: this.durableState.currentTerm,
          durableVotedFor: this.durableState.votedFor,
          durableLogLength: this.durableState.log.length
        },
        details: { faultId: payload.faultId }
      });
    } else if (payload.type === "NODE_RECOVER" && this.availability !== "HEALTHY") {
      this.availability = "HEALTHY";
      this.crashGeneration += 1;
      this.role = "FOLLOWER";
      this.leaderIdHint = null;
      this.commitIndex = 0;
      this.lastApplied = 0;
      this.volatileTerm = this.durableState.currentTerm;
      this.volatileVotedFor = this.durableState.votedFor;
      this.volatileLog = deepCloneJson(this.durableState.log);

      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "HEALTHY");
      this.reportMetrics(ctx);

      this.invariantMonitor?.recordObservation({
        kind: "NODE_RESTARTED",
        clusterId: this.clusterId,
        branchId: this.branchId,
        nodeId: this.id,
        newCrashGeneration: this.crashGeneration,
        storageMode: this.storageMode,
        restoredTerm: this.volatileTerm,
        restoredVotedFor: this.volatileVotedFor,
        restoredLog: this.volatileLog,
        volatileCommitIndex: this.commitIndex,
        volatileLastApplied: this.lastApplied,
        timestampUs: ctx.virtualTimeUs,
        eventSeq: ctx.currentSeq
      });

      ctx.emitTrace({
        type: "NODE_RECOVERED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "CRASHED" },
        stateAfter: {
          availability: "HEALTHY",
          crashGeneration: this.crashGeneration,
          restoredTerm: this.volatileTerm,
          restoredVotedFor: this.volatileVotedFor,
          durableLogLength: this.durableState.log.length
        },
        details: { faultId: payload.faultId }
      });

      this.scheduleElectionTimer(ctx);
    }
  }

  private reportMetrics(ctx: SimulationContext): void {
    this.metricsSink?.recordComponentState(
      this.id,
      ctx.virtualTimeUs,
      this.inFlightPersist !== null ? 1 : 0,
      1,
      this.pendingPersistQueue.length
    );
  }
}

/**
 * Aggregates read-only consensus protocol metrics and invariant verification coverage deterministically.
 */
export function extractConsensusSummaryView(
  nodes: Iterable<RaftNodeComponent>,
  invariantMonitor?: RaftInvariantMonitor
): ConsensusSummaryView {
  const clusters = new Set<string>();
  let nodeCount = 0;
  let maxTermObserved = 0;
  let electionsStarted = 0;
  let electionWins = 0;
  let leaderCountCurrent = 0;
  let maxCommitIndex = 0;
  let maxLastApplied = 0;
  let clientWritesAdmitted = 0;
  let clientLoggedReadsAdmitted = 0;
  let staleLocalReadsServed = 0;
  let nonLeaderRejections = 0;
  let diskAbortedClientOps = 0;
  let committedEntriesTotal = 0;
  let appliedClientOpsTotal = 0;
  let staleRpcsIgnored = 0;
  let stalePersistencesIgnored = 0;
  let diskIoErrors = 0;

  const clusterBranchPairs: Array<readonly [string, string]> = [];
  for (const node of nodes) {
    nodeCount += 1;
    clusters.add(node.getClusterId());
    clusterBranchPairs.push([node.getClusterId(), node.getBranchId()]);
    const t = node.getTelemetry();
    const extra = t.extra ?? {};
    const term = typeof extra.currentTerm === "number" ? extra.currentTerm : 0;
    maxTermObserved = Math.max(maxTermObserved, term);
    if (extra.role === "LEADER" && t.availability === "HEALTHY") {
      leaderCountCurrent += 1;
    }
    maxCommitIndex = Math.max(maxCommitIndex, typeof extra.commitIndex === "number" ? extra.commitIndex : 0);
    maxLastApplied = Math.max(maxLastApplied, typeof extra.lastApplied === "number" ? extra.lastApplied : 0);
    electionsStarted += typeof extra.electionsStarted === "number" ? extra.electionsStarted : 0;
    electionWins += typeof extra.electionWins === "number" ? extra.electionWins : 0;
    clientWritesAdmitted += typeof extra.clientWritesAdmitted === "number" ? extra.clientWritesAdmitted : 0;
    clientLoggedReadsAdmitted +=
      typeof extra.clientLoggedReadsAdmitted === "number" ? extra.clientLoggedReadsAdmitted : 0;
    staleLocalReadsServed += typeof extra.staleLocalReadsServed === "number" ? extra.staleLocalReadsServed : 0;
    nonLeaderRejections += typeof extra.nonLeaderRejections === "number" ? extra.nonLeaderRejections : 0;
    diskAbortedClientOps += typeof extra.diskAbortedClientOps === "number" ? extra.diskAbortedClientOps : 0;
    committedEntriesTotal += typeof extra.committedEntriesCount === "number" ? extra.committedEntriesCount : 0;
    appliedClientOpsTotal += typeof extra.appliedClientOpsCount === "number" ? extra.appliedClientOpsCount : 0;
    staleRpcsIgnored += typeof extra.staleRpcsIgnored === "number" ? extra.staleRpcsIgnored : 0;
    stalePersistencesIgnored +=
      typeof extra.stalePersistencesIgnored === "number" ? extra.stalePersistencesIgnored : 0;
    diskIoErrors += typeof extra.diskIoErrors === "number" ? extra.diskIoErrors : 0;
  }

  const report = invariantMonitor?.summarizeLedgers(clusterBranchPairs);
  return {
    clusterCount: clusters.size,
    nodeCount,
    maxTermObserved,
    electionsStarted,
    electionWins,
    leaderCountCurrent,
    maxCommitIndex,
    maxLastApplied,
    clientWritesAdmitted,
    clientLoggedReadsAdmitted,
    staleLocalReadsServed,
    nonLeaderRejections,
    diskAbortedClientOps,
    committedEntriesTotal,
    appliedClientOpsTotal,
    staleRpcsIgnored,
    stalePersistencesIgnored,
    diskIoErrors,
    invariantViolationsTotal: report?.totalViolations ?? 0,
    anyIncompleteEvidence: report?.anyIncompleteEvidence ?? false
  };
}
