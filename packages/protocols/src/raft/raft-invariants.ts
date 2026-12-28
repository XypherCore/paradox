import { ParadoxError, assertSafeJsonStructure, deepCloneJson, type SimTimeUs, type SimulationComponent } from "@paradox/core";
import {
  RAFT_RESOURCE_CEILINGS,
  type RaftInvariantId,
  type RaftInvariantObservation,
  type RaftInvariantViolation,
  type RaftLogEntry
} from "./raft-types.js";

export const CONSENSUS_INVARIANT_MONITOR_ID = "__paradox_consensus_monitor__" as const;
const MAX_ELECTION_HISTORY_PREVIEW = 32;

export interface ConsensusElectionEventRecord {
  readonly term: number;
  readonly leaderId: string;
  readonly voterIds: readonly string[];
  readonly quorumSize?: number | undefined;
  readonly electedAtUs: SimTimeUs;
  readonly eventSeq: number;
}

export interface CommittedEntryRecord {
  readonly index: number;
  readonly entryTerm: number;
  readonly commitTerm: number;
  readonly commandDigest: string;
  readonly commitEventSeq: number;
  readonly commitNodeId: string;
  readonly indirectViaIndex?: number | undefined;
}

export interface AppliedEntryRecord {
  readonly index: number;
  readonly term: number;
  readonly commandDigest: string;
  readonly resultDigest: string;
  readonly firstNodeId: string;
  readonly eventSeq: number;
}

export interface PersistenceOpRecord {
  readonly persistId: string;
  readonly nodeId: string;
  readonly persistKind: "VOTE" | "TERM_FENCE" | "LOG_APPEND" | "LOG_TRUNCATE_APPEND";
  readonly term: number;
  readonly crashGeneration: number;
  readonly votedFor: string | null | undefined;
  readonly log: readonly RaftLogEntry[] | undefined;
  readonly logLength?: number | undefined;
  readonly startedEventSeq: number;
  readonly completed: boolean;
  readonly success: boolean | undefined;
}

export interface DurableNodeBaseline {
  readonly currentTerm: number;
  readonly votedFor: string | null;
  readonly log: readonly RaftLogEntry[];
  readonly hasTermRecord: boolean;
  readonly hasVoteRecord: boolean;
  readonly hasLogRecord: boolean;
}

export interface ClusterInvariantReport {
  readonly clusterId: string;
  readonly branchId: string;
  readonly observationCount: number;
  readonly violationCount: number;
  readonly violationsTruncated: boolean;
  readonly violationsDroppedCount: number;
  readonly incompleteEvidence: boolean;
  readonly evidenceGaps: readonly string[];
  readonly leadersByTerm: Readonly<Record<string, string>>;
  readonly electionHistory: readonly ConsensusElectionEventRecord[];
  readonly committedCount: number;
  readonly appliedCount: number;
  readonly violations: readonly RaftInvariantViolation[];
}

export interface RaftInvariantReport {
  readonly totalObservations: number;
  readonly totalViolations: number;
  readonly anyIncompleteEvidence: boolean;
  readonly violationsByInvariant: Readonly<Record<RaftInvariantId, number>>;
  readonly clusters: readonly ClusterInvariantReport[];
}

interface SerializedNodeRuntimeTracker {
  readonly nodeId: string;
  readonly storageMode: string;
  readonly currentTerm: number;
  readonly crashGeneration: number;
  readonly lastAppliedIndex: number;
  readonly durable: DurableNodeBaseline;
  readonly votedForByTerm?: ReadonlyArray<readonly [number, string]> | undefined;
  readonly persistenceOps: readonly PersistenceOpRecord[];
}

interface SerializedLeaderLogEntry {
  readonly term: number;
  readonly nodeId: string;
  readonly log: readonly RaftLogEntry[];
}

export interface SerializedClusterLedger {
  readonly clusterId: string;
  readonly branchId: string;
  readonly observationCount: number;
  readonly violationsTruncated: boolean;
  readonly violationsDroppedCount: number;
  readonly incompleteEvidence: boolean;
  readonly evidenceGaps: readonly string[];
  readonly leadersByTerm: ReadonlyArray<readonly [number, string]>;
  readonly leaderLogs: readonly SerializedLeaderLogEntry[];
  readonly latestNodeLogs: ReadonlyArray<readonly [string, readonly RaftLogEntry[]]>;
  readonly committedEntries: readonly CommittedEntryRecord[];
  readonly evictedCommittedUpTo?: number | undefined;
  readonly appliedEntries: readonly AppliedEntryRecord[];
  readonly nodeTrackers: readonly SerializedNodeRuntimeTracker[];
  readonly violations: readonly RaftInvariantViolation[];
  readonly electionHistory?: readonly ConsensusElectionEventRecord[] | undefined;
}

export interface RaftInvariantMonitorSnapshot {
  readonly formatVersion: 1;
  readonly maxHistoryEntries: number;
  readonly maxViolationsPerLedger: number;
  readonly totalObservations: number;
  readonly ledgers: readonly SerializedClusterLedger[];
}

export interface RaftInvariantMonitorOptions {
  readonly maxHistoryEntries?: number | undefined;
  readonly maxViolationsPerLedger?: number | undefined;
}

interface MutableNodeRuntimeTracker {
  readonly nodeId: string;
  storageMode: string;
  currentTerm: number;
  crashGeneration: number;
  lastAppliedIndex: number;
  durable: {
    currentTerm: number;
    votedFor: string | null;
    log: RaftLogEntry[];
    hasTermRecord: boolean;
    hasVoteRecord: boolean;
    hasLogRecord: boolean;
  };
  votedForByTerm: Map<number, string>;
  persistenceOps: Map<string, {
    readonly persistId: string;
    readonly nodeId: string;
    readonly persistKind: "VOTE" | "TERM_FENCE" | "LOG_APPEND" | "LOG_TRUNCATE_APPEND";
    readonly term: number;
    readonly crashGeneration: number;
    readonly votedFor: string | null | undefined;
    log: RaftLogEntry[] | undefined;
    logLength: number | undefined;
    readonly startedEventSeq: number;
    completed: boolean;
    success: boolean | undefined;
  }>;
}

interface MutableClusterLedger {
  readonly clusterId: string;
  readonly branchId: string;
  observationCount: number;
  violationsTruncated: boolean;
  violationsDroppedCount: number;
  incompleteEvidence: boolean;
  evidenceGaps: string[];
  leadersByTerm: Map<number, string>;
  leaderLogs: Map<string, RaftLogEntry[]>;
  latestNodeLogs: Map<string, RaftLogEntry[]>;
  committedEntries: Map<number, CommittedEntryRecord>;
  evictedCommittedUpTo: number;
  appliedEntries: Map<number, AppliedEntryRecord>;
  nodeTrackers: Map<string, MutableNodeRuntimeTracker>;
  violations: RaftInvariantViolation[];
  electionHistory: ConsensusElectionEventRecord[];
}

function encodeClusterBranchKey(clusterId: string, branchId: string): string {
  return `${String(clusterId.length)}:${clusterId}:${branchId}`;
}

function leaderTermNodeKey(term: number, nodeId: string): string {
  return `${String(term)}:${String(nodeId.length)}:${nodeId}`;
}

function zeroInvariantCounts(): Record<RaftInvariantId, number> {
  return {
    ELECTION_SAFETY: 0,
    LEADER_APPEND_ONLY: 0,
    LOG_MATCHING: 0,
    LEADER_COMPLETENESS: 0,
    STATE_MACHINE_SAFETY: 0,
    PERSISTENCE_BOUNDARY: 0,
    FOLLOWER_COMMIT_SAFETY: 0
  };
}

function logsEqual(a: readonly RaftLogEntry[], b: readonly RaftLogEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ea = a[i]!;
    const eb = b[i]!;
    if (
      ea.index !== eb.index ||
      ea.term !== eb.term ||
      ea.entryKind !== eb.entryKind ||
      ea.commandDigest !== eb.commandDigest
    ) {
      return false;
    }
  }
  return true;
}

function entriesEqual(a: RaftLogEntry, b: RaftLogEntry): boolean {
  return (
    a.index === b.index &&
    a.term === b.term &&
    a.entryKind === b.entryKind &&
    a.commandDigest === b.commandDigest
  );
}

/**
 * Independent verifier checking Ongaro/Ousterhout Raft safety invariants,
 * matchedThrough follower commitment safety, durability boundaries, and checkpoint evidence continuity.
 * Scoped strictly per (clusterId, branchId) and decoupled from RaftNodeComponent internals.
 */
export class RaftInvariantMonitor implements SimulationComponent {
  public readonly id = CONSENSUS_INVARIANT_MONITOR_ID;
  public readonly kind = "consensus_monitor";

  private readonly maxHistoryEntries: number;
  private readonly maxViolationsPerLedger: number;
  private totalObservations = 0;
  private readonly ledgers = new Map<string, MutableClusterLedger>();

  public constructor(options?: RaftInvariantMonitorOptions) {
    const requestedHistory =
      options?.maxHistoryEntries ?? RAFT_RESOURCE_CEILINGS.defaultMaxInvariantHistoryEntries;
    if (
      !Number.isSafeInteger(requestedHistory) ||
      requestedHistory < 1 ||
      requestedHistory > RAFT_RESOURCE_CEILINGS.hardMaxInvariantHistoryEntries
    ) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Invariant maxHistoryEntries (${String(requestedHistory)}) must be in [1, ${String(RAFT_RESOURCE_CEILINGS.hardMaxInvariantHistoryEntries)}]`
      );
    }

    const requestedViolations =
      options?.maxViolationsPerLedger ?? RAFT_RESOURCE_CEILINGS.maxViolationsRetainedPerLedger;
    if (
      !Number.isSafeInteger(requestedViolations) ||
      requestedViolations < 1 ||
      requestedViolations > RAFT_RESOURCE_CEILINGS.maxViolationsRetainedPerLedger
    ) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Invariant maxViolationsPerLedger (${String(requestedViolations)}) must be in [1, ${String(RAFT_RESOURCE_CEILINGS.maxViolationsRetainedPerLedger)}]`
      );
    }

    this.maxHistoryEntries = requestedHistory;
    this.maxViolationsPerLedger = requestedViolations;
  }

  public init(): void {
    // Passive system monitor receives synchronous observations from RaftNodeComponent
  }

  public onEvent(): void {
    // Passive system monitor does not consume scheduled events
  }

  /**
   * Explicitly records incomplete verification coverage (e.g., attaching mid-run or missing genesis history).
   */
  public markIncompleteEvidence(clusterId: string, branchId: string, reason: string): void {
    const ledger = this.getOrCreateLedger(clusterId, branchId);
    ledger.incompleteEvidence = true;
    if (!ledger.evidenceGaps.includes(reason)) {
      ledger.evidenceGaps.push(reason);
    }
  }

  /**
   * Deep-clones historical cluster evidence onto a newly forked counterfactual branch without aliasing parent history.
   */
  public forkClusterLedger(clusterId: string, sourceBranchId: string, targetBranchId: string): void {
    const srcKey = encodeClusterBranchKey(clusterId, sourceBranchId);
    const dstKey = encodeClusterBranchKey(clusterId, targetBranchId);
    if (srcKey === dstKey) {
      throw new ParadoxError("INVALID_BRANCH_MUTATION", `Cannot fork ledger onto identical branch "${targetBranchId}"`);
    }
    const src = this.ledgers.get(srcKey);
    if (!src) {
      const created = this.getOrCreateLedger(clusterId, targetBranchId);
      created.incompleteEvidence = true;
      created.evidenceGaps.push(`FORK_WITHOUT_SOURCE_LEDGER:${sourceBranchId}`);
      return;
    }

    const serialized = this.serializeLedger(src);
    const forked = this.deserializeLedger({
      ...serialized,
      branchId: targetBranchId
    });
    this.ledgers.set(dstKey, forked);
  }

  /**
   * Feeds a single protocol/cluster observation into the scoped ledger and returns any newly detected violations.
   */
  public recordObservation(obs: RaftInvariantObservation): readonly RaftInvariantViolation[] {
    this.totalObservations += 1;
    const ledger = this.getOrCreateLedger(obs.clusterId, obs.branchId);
    ledger.observationCount += 1;
    const stepViolations: RaftInvariantViolation[] = [];

    switch (obs.kind) {
      case "NODE_REGISTERED": {
        const tracker = this.getOrCreateNodeTracker(ledger, obs.nodeId);
        tracker.storageMode = obs.storageMode;
        if (obs.storageMode !== "DURABLE_ATOMIC_FSYNC") {
          this.pushViolation(ledger, stepViolations, {
            invariant: "PERSISTENCE_BOUNDARY",
            code: "CONSENSUS_VOLATILE_STORAGE_REJECTED",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            message: `Node "${obs.nodeId}" attempted to register with unsupported storageMode "${obs.storageMode}" (DURABLE_ATOMIC_FSYNC required)`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        }
        break;
      }

      case "TERM_OBSERVED": {
        const tracker = this.getOrCreateNodeTracker(ledger, obs.nodeId);
        if (obs.term < tracker.currentTerm) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "PERSISTENCE_BOUNDARY",
            code: "NON_MONOTONIC_TERM_REGRESSION",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            term: obs.term,
            message: `Node "${obs.nodeId}" term regressed from ${String(tracker.currentTerm)} to ${String(obs.term)}`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        } else {
          tracker.currentTerm = obs.term;
        }
        break;
      }

      case "PERSISTENCE_STARTED": {
        const tracker = this.getOrCreateNodeTracker(ledger, obs.nodeId);
        this.enforceTrackerMapCap(ledger, tracker.persistenceOps);
        if (obs.term > tracker.currentTerm) {
          tracker.currentTerm = obs.term;
        }
        tracker.persistenceOps.set(obs.persistId, {
          persistId: obs.persistId,
          nodeId: obs.nodeId,
          persistKind: obs.persistKind,
          term: obs.term,
          crashGeneration: obs.crashGeneration,
          votedFor: obs.votedFor,
          log: obs.log ? [...obs.log] : undefined,
          logLength: obs.log ? obs.log.length : undefined,
          startedEventSeq: obs.eventSeq,
          completed: false,
          success: undefined
        });
        break;
      }

      case "PERSISTENCE_COMPLETED": {
        const tracker = this.getOrCreateNodeTracker(ledger, obs.nodeId);
        const rec = tracker.persistenceOps.get(obs.persistId);
        if (!rec) {
          this.markIncompleteEvidence(obs.clusterId, obs.branchId, `MISSING_PERSIST_START:${obs.persistId}`);
          break;
        }
        rec.completed = true;
        rec.success = obs.success;

        const isCurrentGen = rec.crashGeneration === tracker.crashGeneration && obs.crashGeneration === tracker.crashGeneration;
        const isNotFenced = rec.term >= tracker.currentTerm && rec.term >= tracker.durable.currentTerm;
        if (obs.success && isCurrentGen && isNotFenced) {
          if (rec.term > tracker.durable.currentTerm) {
            tracker.durable.currentTerm = rec.term;
            tracker.durable.votedFor = null;
            tracker.durable.hasTermRecord = true;
          }
          if (rec.persistKind === "TERM_FENCE") {
            tracker.durable.currentTerm = rec.term;
            tracker.durable.votedFor = rec.votedFor ?? null;
            tracker.durable.hasTermRecord = true;
            tracker.durable.hasVoteRecord = true;
          } else if (rec.persistKind === "VOTE") {
            if (rec.votedFor !== null && rec.votedFor !== undefined) {
              const priorVote = tracker.votedForByTerm.get(rec.term);
              if (priorVote !== undefined && priorVote !== rec.votedFor) {
                this.pushViolation(ledger, stepViolations, {
                  invariant: "PERSISTENCE_BOUNDARY",
                  code: "DOUBLE_VOTE_IN_TERM",
                  clusterId: obs.clusterId,
                  branchId: obs.branchId,
                  nodeId: obs.nodeId,
                  term: rec.term,
                  peerNodeId: rec.votedFor,
                  message: `Node "${obs.nodeId}" durably voted for both "${priorVote}" and "${rec.votedFor}" in term ${String(rec.term)}`,
                  timestampUs: obs.timestampUs,
                  eventSeq: obs.eventSeq
                });
              } else {
                tracker.votedForByTerm.set(rec.term, rec.votedFor);
              }
            }
            tracker.durable.currentTerm = rec.term;
            tracker.durable.votedFor = rec.votedFor ?? null;
            tracker.durable.hasTermRecord = true;
            tracker.durable.hasVoteRecord = true;
          } else if (rec.log !== undefined) {
            tracker.durable.log = [...rec.log];
            tracker.durable.hasLogRecord = true;
          }
        }
        if (rec.log !== undefined && rec.logLength === undefined) {
          rec.logLength = rec.log.length;
        }
        rec.log = undefined;
        break;
      }

      case "DURABLE_ACTION_EMITTED": {
        const tracker = this.getOrCreateNodeTracker(ledger, obs.nodeId);
        const rec = tracker.persistenceOps.get(obs.persistId);
        if (!rec) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "PERSISTENCE_BOUNDARY",
            code: "AFFIRMATIVE_ACTION_WITHOUT_PERSISTENCE",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            term: obs.term,
            ...(obs.logIndex !== undefined ? { index: obs.logIndex } : {}),
            ...(obs.targetPeerId !== undefined ? { peerNodeId: obs.targetPeerId } : {}),
            message: `Node "${obs.nodeId}" emitted ${obs.actionKind} without a tracked persistence record "${obs.persistId}"`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
          break;
        }
        if (!rec.completed || rec.success !== true) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "PERSISTENCE_BOUNDARY",
            code: "PERSISTENCE_BEFORE_DURABLE_COMPLETION",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            term: obs.term,
            ...(obs.logIndex !== undefined ? { index: obs.logIndex } : {}),
            message: `Node "${obs.nodeId}" emitted ${obs.actionKind} before "${obs.persistId}" completed durably (completed=${String(rec.completed)}, success=${String(rec.success)})`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        }
        if (
          obs.crashGeneration !== tracker.crashGeneration ||
          rec.crashGeneration !== tracker.crashGeneration ||
          rec.term !== obs.term ||
          obs.term < tracker.currentTerm
        ) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "PERSISTENCE_BOUNDARY",
            code: "PERSISTENCE_STALE_ACTION_EMITTED",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            term: obs.term,
            ...(obs.targetPeerId !== undefined ? { peerNodeId: obs.targetPeerId } : {}),
            message: `Node "${obs.nodeId}" emitted obsolete ${obs.actionKind} across crash/term fence (actionTerm=${String(obs.term)}, persistTerm=${String(rec.term)}, currentTerm=${String(tracker.currentTerm)})`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        }
        if (
          obs.actionKind === "APPEND_ENTRIES_ACK" &&
          obs.logIndex !== undefined &&
          obs.logIndex > (rec.logLength ?? tracker.durable.log.length)
        ) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "PERSISTENCE_BOUNDARY",
            code: "PERSISTENCE_BEFORE_DURABLE_COMPLETION",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            term: obs.term,
            index: obs.logIndex,
            message: `Node "${obs.nodeId}" ACKed logIndex=${String(obs.logIndex)} beyond persisted durable log length=${String(rec.logLength ?? tracker.durable.log.length)}`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        }
        if (
          obs.actionKind === "GRANT_VOTE" &&
          obs.targetPeerId !== undefined &&
          rec.votedFor !== undefined &&
          rec.votedFor !== obs.targetPeerId
        ) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "PERSISTENCE_BOUNDARY",
            code: "PERSISTENCE_STALE_ACTION_EMITTED",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            term: obs.term,
            peerNodeId: obs.targetPeerId,
            message: `Node "${obs.nodeId}" granted vote to "${obs.targetPeerId}" using persistence record for "${String(rec.votedFor)}"`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        }
        break;
      }

      case "LEADERSHIP_ACQUIRED": {
        const tracker = this.getOrCreateNodeTracker(ledger, obs.leaderId);
        if (obs.term > tracker.currentTerm) {
          tracker.currentTerm = obs.term;
        }
        ledger.electionHistory.push({
          term: obs.term,
          leaderId: obs.leaderId,
          voterIds: obs.voterIds ? [...obs.voterIds] : [],
          ...(obs.quorumSize !== undefined ? { quorumSize: obs.quorumSize } : {}),
          electedAtUs: obs.timestampUs,
          eventSeq: obs.eventSeq
        });
        if (ledger.electionHistory.length > MAX_ELECTION_HISTORY_PREVIEW) {
          ledger.electionHistory.splice(0, ledger.electionHistory.length - MAX_ELECTION_HISTORY_PREVIEW);
        }
        this.checkElectionSafety(ledger, stepViolations, obs);
        this.checkQuorumVoters(ledger, stepViolations, obs);
        this.recordAndCheckLog(ledger, stepViolations, obs.leaderId, obs.log, obs.timestampUs, obs.eventSeq);
        this.recordLeaderBaseline(ledger, stepViolations, obs.leaderId, obs.term, obs.log, obs.timestampUs, obs.eventSeq);
        this.checkLeaderCompletenessOnTransition(ledger, stepViolations, obs);
        break;
      }

      case "LEADER_LOG_OBSERVED": {
        this.recordLeaderBaseline(ledger, stepViolations, obs.nodeId, obs.term, obs.log, obs.timestampUs, obs.eventSeq);
        this.recordAndCheckLog(ledger, stepViolations, obs.nodeId, obs.log, obs.timestampUs, obs.eventSeq);
        break;
      }

      case "NODE_LOG_OBSERVED": {
        this.recordAndCheckLog(ledger, stepViolations, obs.nodeId, obs.log, obs.timestampUs, obs.eventSeq);
        if (obs.role === "LEADER") {
          this.recordLeaderBaseline(ledger, stepViolations, obs.nodeId, obs.term, obs.log, obs.timestampUs, obs.eventSeq);
        }
        break;
      }

      case "FOLLOWER_COMMIT_UPDATED": {
        const matchedThrough = obs.rpcPrevLogIndex + obs.rpcEntriesLength;
        const safeMax = Math.max(obs.prevCommitIndex, Math.min(obs.rpcLeaderCommit, matchedThrough));
        if (obs.newCommitIndex < obs.prevCommitIndex) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "FOLLOWER_COMMIT_SAFETY",
            code: "FOLLOWER_COMMIT_INDEX_REGRESSED",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            term: obs.term,
            index: obs.newCommitIndex,
            message: `Follower "${obs.nodeId}" commitIndex regressed from ${String(obs.prevCommitIndex)} to ${String(obs.newCommitIndex)}`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        } else if (obs.newCommitIndex > safeMax) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "FOLLOWER_COMMIT_SAFETY",
            code: "UNSAFE_FOLLOWER_COMMIT_BEYOND_MATCHED_PREFIX",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            term: obs.term,
            index: obs.newCommitIndex,
            message: `Follower "${obs.nodeId}" set commitIndex=${String(obs.newCommitIndex)} exceeding matchedThrough=${String(obs.rpcPrevLogIndex + obs.rpcEntriesLength)} / safeMax=${String(safeMax)} (localLastLogIndex=${String(obs.localLastLogIndex)})`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        }
        break;
      }

      case "ENTRY_COMMITTED": {
        this.checkEntryCommitted(ledger, stepViolations, obs);
        break;
      }

      case "ENTRY_APPLIED": {
        this.checkEntryApplied(ledger, stepViolations, obs);
        break;
      }

      case "NODE_CRASHED": {
        const tracker = this.getOrCreateNodeTracker(ledger, obs.nodeId);
        tracker.crashGeneration = Math.max(tracker.crashGeneration, obs.crashGeneration);
        tracker.lastAppliedIndex = 0;
        break;
      }

      case "NODE_RESTARTED": {
        const tracker = this.getOrCreateNodeTracker(ledger, obs.nodeId);
        this.checkNodeRestarted(ledger, tracker, stepViolations, obs);
        break;
      }
    }

    return stepViolations;
  }

  public verifyBatch(
    observations: readonly RaftInvariantObservation[],
    options?: {
      readonly attachedMidRun?: boolean | undefined;
      readonly clusterId?: string | undefined;
      readonly branchId?: string | undefined;
    }
  ): RaftInvariantReport {
    if (options?.attachedMidRun && options.clusterId && options.branchId) {
      this.markIncompleteEvidence(options.clusterId, options.branchId, "ATTACHED_MID_RUN");
    }
    for (const obs of observations) {
      if (options?.attachedMidRun) {
        this.markIncompleteEvidence(obs.clusterId, obs.branchId, "ATTACHED_MID_RUN");
      }
      this.recordObservation(obs);
    }
    return this.getReport();
  }

  public getLedgerReport(clusterId: string, branchId: string): ClusterInvariantReport {
    const ledger = this.getOrCreateLedger(clusterId, branchId);
    return this.buildClusterReport(ledger);
  }

  public summarizeLedgers(
    clusterBranches: ReadonlyArray<readonly [string, string]>
  ): { readonly totalViolations: number; readonly anyIncompleteEvidence: boolean } {
    let totalViolations = 0;
    let anyIncompleteEvidence = false;
    const seenKeys = new Set<string>();
    for (const [clusterId, branchId] of clusterBranches) {
      const key = encodeClusterBranchKey(clusterId, branchId);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const ledger = this.ledgers.get(key);
      if (!ledger) continue;
      totalViolations += ledger.violations.length + ledger.violationsDroppedCount;
      if (ledger.incompleteEvidence) {
        anyIncompleteEvidence = true;
      }
    }
    return { totalViolations, anyIncompleteEvidence };
  }

  public getReport(): RaftInvariantReport {
    const counts = zeroInvariantCounts();
    const clusters: ClusterInvariantReport[] = [];
    let totalViolations = 0;
    let anyIncompleteEvidence = false;

    const sortedKeys = [...this.ledgers.keys()].sort();
    for (const key of sortedKeys) {
      const ledger = this.ledgers.get(key)!;
      const report = this.buildClusterReport(ledger);
      clusters.push(report);
      totalViolations += report.violationCount;
      if (report.incompleteEvidence) {
        anyIncompleteEvidence = true;
      }
      for (const v of ledger.violations) {
        counts[v.invariant] += 1;
      }
    }

    return {
      totalObservations: this.totalObservations,
      totalViolations,
      anyIncompleteEvidence,
      violationsByInvariant: counts,
      clusters
    };
  }

  public snapshot(): RaftInvariantMonitorSnapshot {
    const sortedKeys = [...this.ledgers.keys()].sort();
    return {
      formatVersion: 1,
      maxHistoryEntries: this.maxHistoryEntries,
      maxViolationsPerLedger: this.maxViolationsPerLedger,
      totalObservations: this.totalObservations,
      ledgers: sortedKeys.map((key) => this.serializeLedger(this.ledgers.get(key)!))
    };
  }

  public restore(rawSnapshot: unknown): void {
    assertSafeJsonStructure(rawSnapshot);
    if (
      typeof rawSnapshot !== "object" ||
      rawSnapshot === null ||
      (rawSnapshot as { formatVersion?: unknown }).formatVersion !== 1 ||
      !Array.isArray((rawSnapshot as { ledgers?: unknown }).ledgers)
    ) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Invalid RaftInvariantMonitor snapshot");
    }
    const snap = rawSnapshot as RaftInvariantMonitorSnapshot;
    if (
      !Number.isSafeInteger(snap.maxHistoryEntries) ||
      snap.maxHistoryEntries < 1 ||
      snap.maxHistoryEntries > RAFT_RESOURCE_CEILINGS.hardMaxInvariantHistoryEntries
    ) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Invalid maxHistoryEntries in RaftInvariantMonitor snapshot");
    }

    this.ledgers.clear();
    this.totalObservations = snap.totalObservations;
    for (const ledgerSnap of snap.ledgers) {
      const ledger = this.deserializeLedger(ledgerSnap);
      this.ledgers.set(encodeClusterBranchKey(ledger.clusterId, ledger.branchId), ledger);
    }
  }

  private checkElectionSafety(
    ledger: MutableClusterLedger,
    stepViolations: RaftInvariantViolation[],
    obs: Extract<RaftInvariantObservation, { readonly kind: "LEADERSHIP_ACQUIRED" }>
  ): void {
    const existing = ledger.leadersByTerm.get(obs.term);
    if (existing !== undefined && existing !== obs.leaderId) {
      this.pushViolation(ledger, stepViolations, {
        invariant: "ELECTION_SAFETY",
        code: "MULTIPLE_LEADERS_IN_TERM",
        clusterId: obs.clusterId,
        branchId: obs.branchId,
        term: obs.term,
        nodeId: obs.leaderId,
        peerNodeId: existing,
        message: `ElectionSafety violated in term ${String(obs.term)}: "${obs.leaderId}" acquired leadership after "${existing}"`,
        timestampUs: obs.timestampUs,
        eventSeq: obs.eventSeq
      });
      return;
    }
    ledger.leadersByTerm.set(obs.term, obs.leaderId);
  }

  private checkQuorumVoters(
    ledger: MutableClusterLedger,
    stepViolations: RaftInvariantViolation[],
    obs: Extract<RaftInvariantObservation, { readonly kind: "LEADERSHIP_ACQUIRED" }>
  ): void {
    if (obs.voterIds === undefined || obs.quorumSize === undefined) {
      return;
    }
    const minMajority =
      ledger.nodeTrackers.size >= 3 ? Math.floor(ledger.nodeTrackers.size / 2) + 1 : obs.quorumSize;
    if (obs.quorumSize < minMajority) {
      this.pushViolation(ledger, stepViolations, {
        invariant: "ELECTION_SAFETY",
        code: "FORGED_QUORUM_SIZE",
        clusterId: obs.clusterId,
        branchId: obs.branchId,
        term: obs.term,
        nodeId: obs.leaderId,
        message: `Leader "${obs.leaderId}" claimed quorumSize=${String(obs.quorumSize)} < majority ${String(minMajority)} for ${String(ledger.nodeTrackers.size)}-node cluster`,
        timestampUs: obs.timestampUs,
        eventSeq: obs.eventSeq
      });
    }
    const uniqueVoters = new Set(obs.voterIds);
    for (const voterId of uniqueVoters) {
      const voterTracker = ledger.nodeTrackers.get(voterId);
      if (voterTracker?.durable.hasVoteRecord === true) {
        const durableVote = voterTracker.votedForByTerm.get(obs.term);
        if (durableVote !== obs.leaderId) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "ELECTION_SAFETY",
            code: "UNVERIFIED_QUORUM_VOTER",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            term: obs.term,
            nodeId: obs.leaderId,
            peerNodeId: voterId,
            message: `Leader "${obs.leaderId}" claimed voter "${voterId}" in term ${String(obs.term)}, but durable vote ledger shows "${String(durableVote ?? "NONE")}"`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        }
      }
    }
    if (uniqueVoters.size < Math.max(obs.quorumSize, minMajority)) {
      this.pushViolation(ledger, stepViolations, {
        invariant: "ELECTION_SAFETY",
        code: "NON_MAJORITY_QUORUM_ELECTION",
        clusterId: obs.clusterId,
        branchId: obs.branchId,
        term: obs.term,
        nodeId: obs.leaderId,
        message: `Leader "${obs.leaderId}" elected in term ${String(obs.term)} with ${String(uniqueVoters.size)} unique voters (< quorum ${String(Math.max(obs.quorumSize, minMajority))})`,
        timestampUs: obs.timestampUs,
        eventSeq: obs.eventSeq
      });
    }
  }

  private recordLeaderBaseline(
    ledger: MutableClusterLedger,
    stepViolations: RaftInvariantViolation[],
    nodeId: string,
    term: number,
    log: readonly RaftLogEntry[],
    timestampUs: SimTimeUs,
    eventSeq: number
  ): void {
    const key = leaderTermNodeKey(term, nodeId);
    const prev = ledger.leaderLogs.get(key);
    const cloned = [...log];

    if (prev !== undefined) {
      if (cloned.length < prev.length) {
        this.pushViolation(ledger, stepViolations, {
          invariant: "LEADER_APPEND_ONLY",
          code: "LEADER_LOG_SHRUNK",
          clusterId: ledger.clusterId,
          branchId: ledger.branchId,
          term,
          nodeId,
          index: prev.length,
          message: `Leader "${nodeId}" log shrunk in term ${String(term)} from ${String(prev.length)} to ${String(cloned.length)}`,
          timestampUs,
          eventSeq
        });
      } else {
        for (let i = 0; i < prev.length; i++) {
          const prevEntry = prev[i]!;
          const nextEntry = cloned[i]!;
          if (!entriesEqual(prevEntry, nextEntry)) {
            this.pushViolation(ledger, stepViolations, {
              invariant: "LEADER_APPEND_ONLY",
              code: "LEADER_LOG_OVERWRITTEN",
              clusterId: ledger.clusterId,
              branchId: ledger.branchId,
              term,
              nodeId,
              index: prevEntry.index,
              message: `Leader "${nodeId}" overwrote entry ${String(prevEntry.index)} during term ${String(term)}`,
              timestampUs,
              eventSeq
            });
            break;
          }
        }
      }
    }

    ledger.leaderLogs.set(key, cloned);
  }

  private recordAndCheckLog(
    ledger: MutableClusterLedger,
    stepViolations: RaftInvariantViolation[],
    nodeId: string,
    log: readonly RaftLogEntry[],
    timestampUs: SimTimeUs,
    eventSeq: number
  ): void {
    const cloned = [...log];

    for (let i = 0; i < cloned.length; i++) {
      const e = cloned[i]!;
      const expectedIndex = i + 1;
      if (e.index !== expectedIndex || (i > 0 && e.term < cloned[i - 1]!.term)) {
        this.pushViolation(ledger, stepViolations, {
          invariant: "LOG_MATCHING",
          code: "MALFORMED_LOCAL_LOG",
          clusterId: ledger.clusterId,
          branchId: ledger.branchId,
          nodeId,
          index: expectedIndex,
          term: e.term,
          message: `Node "${nodeId}" has non-contiguous index or decreasing term at slot ${String(expectedIndex)} (entry.index=${String(e.index)}, term=${String(e.term)})`,
          timestampUs,
          eventSeq
        });
        break;
      }
    }

    for (const [peerId, peerLog] of ledger.latestNodeLogs.entries()) {
      if (peerId === nodeId) continue;
      const maxShared = Math.min(cloned.length, peerLog.length);
      for (let idx = maxShared - 1; idx >= 0; idx--) {
        const a = cloned[idx]!;
        const b = peerLog[idx]!;
        if (a.term === b.term) {
          for (let prefix = 0; prefix <= idx; prefix++) {
            const pa = cloned[prefix]!;
            const pb = peerLog[prefix]!;
            if (!entriesEqual(pa, pb)) {
              this.pushViolation(ledger, stepViolations, {
                invariant: "LOG_MATCHING",
                code: "LOG_MATCHING_PREFIX_DIVERGED",
                clusterId: ledger.clusterId,
                branchId: ledger.branchId,
                nodeId,
                peerNodeId: peerId,
                term: a.term,
                index: prefix + 1,
                message: `LogMatching violated: "${nodeId}" and "${peerId}" share (index=${String(idx + 1)}, term=${String(a.term)}) yet differ at index ${String(prefix + 1)}`,
                timestampUs,
                eventSeq
              });
              break;
            }
          }
          break;
        }
      }
    }

    ledger.latestNodeLogs.set(nodeId, cloned);
  }

  private checkEntryCommitted(
    ledger: MutableClusterLedger,
    stepViolations: RaftInvariantViolation[],
    obs: Extract<RaftInvariantObservation, { readonly kind: "ENTRY_COMMITTED" }>
  ): void {
    const existing = ledger.committedEntries.get(obs.index);
    if (existing !== undefined) {
      if (existing.entryTerm !== obs.entryTerm || existing.commandDigest !== obs.commandDigest) {
        this.pushViolation(ledger, stepViolations, {
          invariant: "LEADER_COMPLETENESS",
          code: "CONFLICTING_COMMIT_AT_INDEX",
          clusterId: obs.clusterId,
          branchId: obs.branchId,
          nodeId: obs.nodeId,
          index: obs.index,
          term: obs.commitTerm,
          message: `Conflicting entry committed at index ${String(obs.index)}: existing (term=${String(existing.entryTerm)}) vs new (term=${String(obs.entryTerm)})`,
          timestampUs: obs.timestampUs,
          eventSeq: obs.eventSeq
        });
      }
      return;
    }

    if (obs.indirectViaIndex !== undefined) {
      if (obs.indirectViaIndex <= obs.index) {
        this.pushViolation(ledger, stepViolations, {
          invariant: "LEADER_COMPLETENESS",
          code: "INVALID_INDIRECT_COMMIT_ANCHOR",
          clusterId: obs.clusterId,
          branchId: obs.branchId,
          nodeId: obs.nodeId,
          index: obs.index,
          term: obs.commitTerm,
          message: `Indirect commit of index ${String(obs.index)} references non-later anchor index ${String(obs.indirectViaIndex)}`,
          timestampUs: obs.timestampUs,
          eventSeq: obs.eventSeq
        });
      } else {
        const anchor = ledger.committedEntries.get(obs.indirectViaIndex);
        if (anchor === undefined || anchor.entryTerm !== obs.commitTerm) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "LEADER_COMPLETENESS",
            code: "INVALID_INDIRECT_COMMIT_ANCHOR",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            index: obs.index,
            term: obs.commitTerm,
            message: `Indirect commit of index ${String(obs.index)} lacks a committed term-${String(obs.commitTerm)} anchor at index ${String(obs.indirectViaIndex)}`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        }
      }
    } else if (obs.matchedNodeIds !== undefined) {
      if (obs.entryTerm !== obs.commitTerm) {
        this.pushViolation(ledger, stepViolations, {
          invariant: "LEADER_COMPLETENESS",
          code: "DIRECT_COMMIT_OF_PRIOR_TERM_ENTRY",
          clusterId: obs.clusterId,
          branchId: obs.branchId,
          nodeId: obs.nodeId,
          index: obs.index,
          term: obs.commitTerm,
          message: `Figure 8 violation: prior-term entry (index=${String(obs.index)}, entryTerm=${String(obs.entryTerm)}) committed directly in term ${String(obs.commitTerm)} without a current-term quorum anchor`,
          timestampUs: obs.timestampUs,
          eventSeq: obs.eventSeq
        });
      } else {
        const minMajority =
          ledger.nodeTrackers.size >= 3 ? Math.floor(ledger.nodeTrackers.size / 2) + 1 : obs.quorumSize;
        if (obs.quorumSize !== undefined && minMajority !== undefined && obs.quorumSize < minMajority) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "LEADER_COMPLETENESS",
            code: "FORGED_QUORUM_SIZE",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            index: obs.index,
            term: obs.commitTerm,
            message: `Commit of index ${String(obs.index)} claimed quorumSize=${String(obs.quorumSize)} < majority ${String(minMajority)}`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        }
        const uniqueMatched = new Set(obs.matchedNodeIds);
        for (const peerId of uniqueMatched) {
          const peerTracker = ledger.nodeTrackers.get(peerId);
          if (peerTracker?.durable.hasLogRecord === true) {
            const peerEntry = peerTracker.durable.log[obs.index - 1];
            if (
              !peerEntry ||
              peerEntry.term !== obs.entryTerm ||
              peerEntry.commandDigest !== obs.commandDigest
            ) {
              this.pushViolation(ledger, stepViolations, {
                invariant: "LEADER_COMPLETENESS",
                code: "UNVERIFIED_COMMIT_MATCH",
                clusterId: obs.clusterId,
                branchId: obs.branchId,
                nodeId: obs.nodeId,
                peerNodeId: peerId,
                index: obs.index,
                term: obs.commitTerm,
                message: `Commit of index ${String(obs.index)} claimed peer "${peerId}" matched (term=${String(obs.entryTerm)}), but durable log disagrees`,
                timestampUs: obs.timestampUs,
                eventSeq: obs.eventSeq
              });
            }
          }
        }
        const requiredQ = minMajority ?? obs.quorumSize;
        if (requiredQ !== undefined && uniqueMatched.size < requiredQ) {
          this.pushViolation(ledger, stepViolations, {
            invariant: "LEADER_COMPLETENESS",
            code: "COMMIT_WITHOUT_MAJORITY_QUORUM",
            clusterId: obs.clusterId,
            branchId: obs.branchId,
            nodeId: obs.nodeId,
            index: obs.index,
            term: obs.commitTerm,
            message: `Entry index ${String(obs.index)} committed in term ${String(obs.commitTerm)} without quorum (${String(uniqueMatched.size)} < ${String(requiredQ)})`,
            timestampUs: obs.timestampUs,
            eventSeq: obs.eventSeq
          });
        }
      }
    }

    if (ledger.committedEntries.size >= this.maxHistoryEntries) {
      const oldestKey = ledger.committedEntries.keys().next().value;
      if (oldestKey !== undefined) {
        ledger.committedEntries.delete(oldestKey);
        ledger.evictedCommittedUpTo = Math.max(ledger.evictedCommittedUpTo, oldestKey);
      }
      this.markIncompleteEvidence(obs.clusterId, obs.branchId, "COMMIT_HISTORY_CAP_EXCEEDED");
    }

    ledger.committedEntries.set(obs.index, {
      index: obs.index,
      entryTerm: obs.entryTerm,
      commitTerm: obs.commitTerm,
      commandDigest: obs.commandDigest,
      commitEventSeq: obs.eventSeq,
      commitNodeId: obs.nodeId,
      indirectViaIndex: obs.indirectViaIndex
    });
  }

  private checkLeaderCompletenessOnTransition(
    ledger: MutableClusterLedger,
    stepViolations: RaftInvariantViolation[],
    obs: Extract<RaftInvariantObservation, { readonly kind: "LEADERSHIP_ACQUIRED" }>
  ): void {
    for (const committed of ledger.committedEntries.values()) {
      // Mandatory Correction #4: check actual prior commitment events against subsequent leadership transitions
      // regardless of whether entryTerm < commitTerm (Figure 8 indirect commits).
      if (committed.commitEventSeq >= obs.eventSeq) {
        continue;
      }
      const entry = obs.log[committed.index - 1];
      if (
        !entry ||
        entry.index !== committed.index ||
        entry.term !== committed.entryTerm ||
        entry.commandDigest !== committed.commandDigest
      ) {
        this.pushViolation(ledger, stepViolations, {
          invariant: "LEADER_COMPLETENESS",
          code: "COMMITTED_ENTRY_MISSING_IN_NEW_LEADER",
          clusterId: obs.clusterId,
          branchId: obs.branchId,
          nodeId: obs.leaderId,
          term: obs.term,
          index: committed.index,
          message: `LeaderCompleteness violated: leader "${obs.leaderId}" in term ${String(obs.term)} lacks previously committed index ${String(committed.index)} (entryTerm=${String(committed.entryTerm)}, committedInTerm=${String(committed.commitTerm)})`,
          timestampUs: obs.timestampUs,
          eventSeq: obs.eventSeq
        });
      }
    }
  }

  private checkEntryApplied(
    ledger: MutableClusterLedger,
    stepViolations: RaftInvariantViolation[],
    obs: Extract<RaftInvariantObservation, { readonly kind: "ENTRY_APPLIED" }>
  ): void {
    const tracker = this.getOrCreateNodeTracker(ledger, obs.nodeId);
    const expectedNext = tracker.lastAppliedIndex + 1;
    if (obs.index !== expectedNext) {
      this.pushViolation(ledger, stepViolations, {
        invariant: "STATE_MACHINE_SAFETY",
        code: "NON_SEQUENTIAL_STATE_MACHINE_APPLY",
        clusterId: obs.clusterId,
        branchId: obs.branchId,
        nodeId: obs.nodeId,
        index: obs.index,
        term: obs.term,
        message: `Node "${obs.nodeId}" applied index ${String(obs.index)} out of strict sequential order (expected ${String(expectedNext)})`,
        timestampUs: obs.timestampUs,
        eventSeq: obs.eventSeq
      });
    }
    tracker.lastAppliedIndex = obs.index;

    const committed = ledger.committedEntries.get(obs.index);
    if (committed === undefined) {
      if (ledger.evictedCommittedUpTo > 0 && obs.index <= ledger.evictedCommittedUpTo) {
        this.markIncompleteEvidence(obs.clusterId, obs.branchId, "COMMIT_HISTORY_EVICTED_FOR_APPLY");
      } else {
        this.pushViolation(ledger, stepViolations, {
          invariant: "STATE_MACHINE_SAFETY",
          code: "UNCOMMITTED_ENTRY_APPLIED",
          clusterId: obs.clusterId,
          branchId: obs.branchId,
          nodeId: obs.nodeId,
          index: obs.index,
          term: obs.term,
          message: `Node "${obs.nodeId}" applied uncommitted index ${String(obs.index)} (term=${String(obs.term)})`,
          timestampUs: obs.timestampUs,
          eventSeq: obs.eventSeq
        });
      }
    } else if (committed.commandDigest !== obs.commandDigest) {
      this.pushViolation(ledger, stepViolations, {
        invariant: "STATE_MACHINE_SAFETY",
        code: "APPLIED_COMMAND_DIFFERS_FROM_COMMITTED",
        clusterId: obs.clusterId,
        branchId: obs.branchId,
        nodeId: obs.nodeId,
        index: obs.index,
        term: obs.term,
        message: `Node "${obs.nodeId}" applied command differing from committed log entry at index ${String(obs.index)}`,
        timestampUs: obs.timestampUs,
        eventSeq: obs.eventSeq
      });
    }

    const existingApplied = ledger.appliedEntries.get(obs.index);
    if (existingApplied !== undefined) {
      if (
        existingApplied.term !== obs.term ||
        existingApplied.commandDigest !== obs.commandDigest ||
        existingApplied.resultDigest !== obs.resultDigest
      ) {
        this.pushViolation(ledger, stepViolations, {
          invariant: "STATE_MACHINE_SAFETY",
          code: "CONFLICTING_STATE_MACHINE_APPLICATION",
          clusterId: obs.clusterId,
          branchId: obs.branchId,
          nodeId: obs.nodeId,
          peerNodeId: existingApplied.firstNodeId,
          index: obs.index,
          term: obs.term,
          message: `StateMachineSafety violated at index ${String(obs.index)}: "${obs.nodeId}" applied divergent command/result relative to "${existingApplied.firstNodeId}"`,
          timestampUs: obs.timestampUs,
          eventSeq: obs.eventSeq
        });
      }
      return;
    }

    if (ledger.appliedEntries.size >= this.maxHistoryEntries) {
      const oldestKey = ledger.appliedEntries.keys().next().value;
      if (oldestKey !== undefined) {
        ledger.appliedEntries.delete(oldestKey);
      }
      this.markIncompleteEvidence(obs.clusterId, obs.branchId, "APPLY_HISTORY_CAP_EXCEEDED");
    }

    ledger.appliedEntries.set(obs.index, {
      index: obs.index,
      term: obs.term,
      commandDigest: obs.commandDigest,
      resultDigest: obs.resultDigest,
      firstNodeId: obs.nodeId,
      eventSeq: obs.eventSeq
    });
  }

  private checkNodeRestarted(
    ledger: MutableClusterLedger,
    tracker: MutableNodeRuntimeTracker,
    stepViolations: RaftInvariantViolation[],
    obs: Extract<RaftInvariantObservation, { readonly kind: "NODE_RESTARTED" }>
  ): void {
    tracker.crashGeneration = obs.newCrashGeneration;
    tracker.lastAppliedIndex = obs.volatileLastApplied;

    if (obs.storageMode !== "DURABLE_ATOMIC_FSYNC") {
      this.pushViolation(ledger, stepViolations, {
        invariant: "PERSISTENCE_BOUNDARY",
        code: "CONSENSUS_VOLATILE_STORAGE_REJECTED",
        clusterId: obs.clusterId,
        branchId: obs.branchId,
        nodeId: obs.nodeId,
        term: obs.restoredTerm,
        message: `Node "${obs.nodeId}" restarted with prohibited storageMode "${obs.storageMode}"`,
        timestampUs: obs.timestampUs,
        eventSeq: obs.eventSeq
      });
    }

    if (obs.volatileCommitIndex !== 0 || obs.volatileLastApplied !== 0) {
      this.pushViolation(ledger, stepViolations, {
        invariant: "PERSISTENCE_BOUNDARY",
        code: "VOLATILE_INDEX_NOT_RESET_ON_RESTART",
        clusterId: obs.clusterId,
        branchId: obs.branchId,
        nodeId: obs.nodeId,
        term: obs.restoredTerm,
        message: `Node "${obs.nodeId}" failed to reset volatile commitIndex/lastApplied to 0 on restart (commitIndex=${String(obs.volatileCommitIndex)}, lastApplied=${String(obs.volatileLastApplied)})`,
        timestampUs: obs.timestampUs,
        eventSeq: obs.eventSeq
      });
    }

    if (tracker.durable.hasTermRecord && obs.restoredTerm !== tracker.durable.currentTerm) {
      this.pushViolation(ledger, stepViolations, {
        invariant: "PERSISTENCE_BOUNDARY",
        code: "DURABLE_TERM_MISMATCH_ON_RESTART",
        clusterId: obs.clusterId,
        branchId: obs.branchId,
        nodeId: obs.nodeId,
        term: obs.restoredTerm,
        message: `Node "${obs.nodeId}" restored term=${String(obs.restoredTerm)} instead of durably fsynced term=${String(tracker.durable.currentTerm)}`,
        timestampUs: obs.timestampUs,
        eventSeq: obs.eventSeq
      });
    }

    if (tracker.durable.hasVoteRecord && obs.restoredVotedFor !== tracker.durable.votedFor) {
      this.pushViolation(ledger, stepViolations, {
        invariant: "PERSISTENCE_BOUNDARY",
        code: "DURABLE_VOTE_LOST_OR_MODIFIED_ON_RESTART",
        clusterId: obs.clusterId,
        branchId: obs.branchId,
        nodeId: obs.nodeId,
        term: obs.restoredTerm,
        message: `Node "${obs.nodeId}" restored votedFor=${String(obs.restoredVotedFor)} instead of durable votedFor=${String(tracker.durable.votedFor)}`,
        timestampUs: obs.timestampUs,
        eventSeq: obs.eventSeq
      });
    }

    if (tracker.durable.hasLogRecord && !logsEqual(obs.restoredLog, tracker.durable.log)) {
      this.pushViolation(ledger, stepViolations, {
        invariant: "PERSISTENCE_BOUNDARY",
        code: "DURABLE_LOG_CORRUPTED_ON_RESTART",
        clusterId: obs.clusterId,
        branchId: obs.branchId,
        nodeId: obs.nodeId,
        term: obs.restoredTerm,
        message: `Node "${obs.nodeId}" restored log (len=${String(obs.restoredLog.length)}) differs from durably fsynced log (len=${String(tracker.durable.log.length)})`,
        timestampUs: obs.timestampUs,
        eventSeq: obs.eventSeq
      });
    }

    tracker.currentTerm = obs.restoredTerm;
    ledger.latestNodeLogs.set(obs.nodeId, deepCloneJson([...obs.restoredLog]));
  }

  private pushViolation(
    ledger: MutableClusterLedger,
    stepViolations: RaftInvariantViolation[],
    violation: RaftInvariantViolation
  ): void {
    stepViolations.push(violation);
    if (ledger.violations.length >= this.maxViolationsPerLedger) {
      ledger.violationsTruncated = true;
      ledger.violationsDroppedCount += 1;
      return;
    }
    ledger.violations.push(violation);
  }

  private getOrCreateLedger(clusterId: string, branchId: string): MutableClusterLedger {
    const key = encodeClusterBranchKey(clusterId, branchId);
    const existing = this.ledgers.get(key);
    if (existing) return existing;
    const created: MutableClusterLedger = {
      clusterId,
      branchId,
      observationCount: 0,
      violationsTruncated: false,
      violationsDroppedCount: 0,
      incompleteEvidence: false,
      evidenceGaps: [],
      leadersByTerm: new Map<number, string>(),
      leaderLogs: new Map<string, RaftLogEntry[]>(),
      latestNodeLogs: new Map<string, RaftLogEntry[]>(),
      committedEntries: new Map<number, CommittedEntryRecord>(),
      evictedCommittedUpTo: 0,
      appliedEntries: new Map<number, AppliedEntryRecord>(),
      nodeTrackers: new Map<string, MutableNodeRuntimeTracker>(),
      violations: [],
      electionHistory: []
    };
    this.ledgers.set(key, created);
    return created;
  }

  private getOrCreateNodeTracker(ledger: MutableClusterLedger, nodeId: string): MutableNodeRuntimeTracker {
    const existing = ledger.nodeTrackers.get(nodeId);
    if (existing) return existing;
    const created: MutableNodeRuntimeTracker = {
      nodeId,
      storageMode: "DURABLE_ATOMIC_FSYNC",
      currentTerm: 0,
      crashGeneration: 1,
      lastAppliedIndex: 0,
      durable: {
        currentTerm: 0,
        votedFor: null,
        log: [],
        hasTermRecord: false,
        hasVoteRecord: false,
        hasLogRecord: false
      },
      votedForByTerm: new Map(),
      persistenceOps: new Map()
    };
    ledger.nodeTrackers.set(nodeId, created);
    return created;
  }

  private enforceTrackerMapCap(ledger: MutableClusterLedger, map: Map<string, unknown>): void {
    if (map.size < this.maxHistoryEntries) return;
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
    this.markIncompleteEvidence(ledger.clusterId, ledger.branchId, "PERSISTENCE_HISTORY_CAP_EXCEEDED");
  }

  private buildClusterReport(ledger: MutableClusterLedger): ClusterInvariantReport {
    const leadersByTerm: Record<string, string> = {};
    for (const [term, leaderId] of [...ledger.leadersByTerm.entries()].sort((a, b) => a[0] - b[0])) {
      leadersByTerm[String(term)] = leaderId;
    }
    return {
      clusterId: ledger.clusterId,
      branchId: ledger.branchId,
      observationCount: ledger.observationCount,
      violationCount: ledger.violations.length + ledger.violationsDroppedCount,
      violationsTruncated: ledger.violationsTruncated,
      violationsDroppedCount: ledger.violationsDroppedCount,
      incompleteEvidence: ledger.incompleteEvidence,
      evidenceGaps: [...ledger.evidenceGaps],
      leadersByTerm,
      electionHistory: deepCloneJson(ledger.electionHistory),
      committedCount: ledger.committedEntries.size,
      appliedCount: ledger.appliedEntries.size,
      violations: deepCloneJson(ledger.violations)
    };
  }

  private serializeLedger(ledger: MutableClusterLedger): SerializedClusterLedger {
    const leaderLogs: SerializedLeaderLogEntry[] = [];
    for (const [compoundKey, entries] of ledger.leaderLogs.entries()) {
      const firstColon = compoundKey.indexOf(":");
      const secondColon = compoundKey.indexOf(":", firstColon + 1);
      const term = Number(compoundKey.slice(0, firstColon));
      const len = Number(compoundKey.slice(firstColon + 1, secondColon));
      const nodeId = compoundKey.slice(secondColon + 1, secondColon + 1 + len);
      leaderLogs.push({ term, nodeId, log: deepCloneJson(entries) });
    }

    const nodeTrackers: SerializedNodeRuntimeTracker[] = [];
    for (const tracker of [...ledger.nodeTrackers.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId))) {
      nodeTrackers.push({
        nodeId: tracker.nodeId,
        storageMode: tracker.storageMode,
        currentTerm: tracker.currentTerm,
        crashGeneration: tracker.crashGeneration,
        lastAppliedIndex: tracker.lastAppliedIndex,
        durable: {
          currentTerm: tracker.durable.currentTerm,
          votedFor: tracker.durable.votedFor,
          log: tracker.durable.log.map((e) => ({ ...e })),
          hasTermRecord: tracker.durable.hasTermRecord,
          hasVoteRecord: tracker.durable.hasVoteRecord,
          hasLogRecord: tracker.durable.hasLogRecord
        },
        votedForByTerm: [...tracker.votedForByTerm.entries()].sort((a, b) => a[0] - b[0]),
        persistenceOps: [...tracker.persistenceOps.values()].map((p) => ({
          persistId: p.persistId,
          nodeId: p.nodeId,
          persistKind: p.persistKind,
          term: p.term,
          crashGeneration: p.crashGeneration,
          votedFor: p.votedFor,
          log: p.log !== undefined ? p.log.map((e) => ({ ...e })) : undefined,
          logLength: p.logLength,
          startedEventSeq: p.startedEventSeq,
          completed: p.completed,
          success: p.success
        }))
      });
    }

    return {
      clusterId: ledger.clusterId,
      branchId: ledger.branchId,
      observationCount: ledger.observationCount,
      violationsTruncated: ledger.violationsTruncated,
      violationsDroppedCount: ledger.violationsDroppedCount,
      incompleteEvidence: ledger.incompleteEvidence,
      evidenceGaps: [...ledger.evidenceGaps],
      leadersByTerm: [...ledger.leadersByTerm.entries()],
      leaderLogs,
      latestNodeLogs: [...ledger.latestNodeLogs.entries()].map(([n, log]) => [n, deepCloneJson(log)] as const),
      committedEntries: deepCloneJson([...ledger.committedEntries.values()]),
      ...(ledger.evictedCommittedUpTo > 0 ? { evictedCommittedUpTo: ledger.evictedCommittedUpTo } : {}),
      appliedEntries: deepCloneJson([...ledger.appliedEntries.values()]),
      nodeTrackers,
      violations: deepCloneJson(ledger.violations),
      ...(ledger.electionHistory.length > 0
        ? { electionHistory: deepCloneJson(ledger.electionHistory) }
        : {})
    };
  }

  private deserializeLedger(raw: SerializedClusterLedger): MutableClusterLedger {
    const ledger: MutableClusterLedger = {
      clusterId: raw.clusterId,
      branchId: raw.branchId,
      observationCount: raw.observationCount,
      violationsTruncated: raw.violationsTruncated,
      violationsDroppedCount: raw.violationsDroppedCount,
      incompleteEvidence: raw.incompleteEvidence,
      evidenceGaps: [...raw.evidenceGaps],
      leadersByTerm: new Map(raw.leadersByTerm),
      leaderLogs: new Map(
        raw.leaderLogs.map((l) => [leaderTermNodeKey(l.term, l.nodeId), deepCloneJson([...l.log])])
      ),
      latestNodeLogs: new Map(
        raw.latestNodeLogs.map(([nodeId, log]) => [nodeId, deepCloneJson([...log])])
      ),
      committedEntries: new Map(raw.committedEntries.map((c) => [c.index, deepCloneJson(c)])),
      evictedCommittedUpTo: raw.evictedCommittedUpTo ?? 0,
      appliedEntries: new Map(raw.appliedEntries.map((a) => [a.index, deepCloneJson(a)])),
      nodeTrackers: new Map(),
      violations: deepCloneJson([...raw.violations]),
      electionHistory: deepCloneJson([...(raw.electionHistory ?? [])])
    };

    for (const nt of raw.nodeTrackers) {
      const ops = new Map<string, {
        readonly persistId: string;
        readonly nodeId: string;
        readonly persistKind: "VOTE" | "TERM_FENCE" | "LOG_APPEND" | "LOG_TRUNCATE_APPEND";
        readonly term: number;
        readonly crashGeneration: number;
        readonly votedFor: string | null | undefined;
        log: RaftLogEntry[] | undefined;
        logLength: number | undefined;
        readonly startedEventSeq: number;
        completed: boolean;
        success: boolean | undefined;
      }>();
      for (const p of nt.persistenceOps) {
        ops.set(p.persistId, {
          ...p,
          log: p.log ? deepCloneJson([...p.log]) : undefined,
          logLength: p.logLength ?? (p.log ? p.log.length : undefined)
        });
      }
      ledger.nodeTrackers.set(nt.nodeId, {
        nodeId: nt.nodeId,
        storageMode: nt.storageMode,
        currentTerm: nt.currentTerm,
        crashGeneration: nt.crashGeneration,
        lastAppliedIndex: nt.lastAppliedIndex,
        durable: {
          currentTerm: nt.durable.currentTerm,
          votedFor: nt.durable.votedFor,
          log: deepCloneJson([...nt.durable.log]),
          hasTermRecord: nt.durable.hasTermRecord,
          hasVoteRecord: nt.durable.hasVoteRecord,
          hasLogRecord: nt.durable.hasLogRecord
        },
        votedForByTerm: new Map(nt.votedForByTerm ?? []),
        persistenceOps: ops
      });
    }

    return ledger;
  }
}
