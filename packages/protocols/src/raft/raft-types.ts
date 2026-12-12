import { ParadoxError, canonicalStringify, sha256Hex, type SimTimeUs } from "@paradox/core";
import type { ConsensusSummaryView } from "@paradox/metrics";

export type RaftRole = "FOLLOWER" | "CANDIDATE" | "LEADER";

export type RaftReadConsistencyPolicy = "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ";

export type RaftPersistenceMode = "DURABLE_ATOMIC_FSYNC";

export type RaftEntryKind = "NOOP" | "WRITE" | "READ";

export type RaftClientOutcomeKind =
  | "ADMITTED"
  | "REJECTED_NOT_LEADER"
  | "TIMED_OUT_UNCERTAIN"
  | "COMMITTED"
  | "APPLIED"
  | "DISK_ABORTED";

export interface RaftLogEntry {
  readonly index: number;
  readonly term: number;
  readonly entryKind: RaftEntryKind;
  readonly commandDigest: string;
  readonly requestId?: string | undefined;
  readonly key?: string | undefined;
  readonly value?: string | undefined;
}

export interface RequestVoteRequest {
  readonly kind: "RAFT_REQUEST_VOTE";
  readonly rpcId: string;
  readonly rpcSeq: number;
  readonly clusterId: string;
  readonly senderId: string;
  readonly targetId: string;
  readonly term: number;
  readonly candidateId: string;
  readonly lastLogIndex: number;
  readonly lastLogTerm: number;
  readonly leaderTenureGen: number;
}

export interface RequestVoteResponse {
  readonly kind: "RAFT_REQUEST_VOTE_RESPONSE";
  readonly rpcId: string;
  readonly rpcSeq: number;
  readonly clusterId: string;
  readonly senderId: string;
  readonly targetId: string;
  readonly term: number;
  readonly voteGranted: boolean;
  readonly leaderTenureGen: number;
}

export interface AppendEntriesRequest {
  readonly kind: "RAFT_APPEND_ENTRIES";
  readonly rpcId: string;
  readonly rpcSeq: number;
  readonly clusterId: string;
  readonly senderId: string;
  readonly targetId: string;
  readonly term: number;
  readonly leaderId: string;
  readonly prevLogIndex: number;
  readonly prevLogTerm: number;
  readonly entries: readonly RaftLogEntry[];
  readonly leaderCommit: number;
  readonly leaderTenureGen: number;
}

export interface AppendEntriesResponse {
  readonly kind: "RAFT_APPEND_ENTRIES_RESPONSE";
  readonly rpcId: string;
  readonly rpcSeq: number;
  readonly clusterId: string;
  readonly senderId: string;
  readonly targetId: string;
  readonly term: number;
  readonly success: boolean;
  readonly matchIndex: number;
  readonly leaderTenureGen: number;
  readonly conflictTerm?: number | undefined;
  readonly conflictIndex?: number | undefined;
}

export const RAFT_RESOURCE_CEILINGS = {
  allowedClusterSizes: [3, 5, 7] as const,
  minClusterSize: 3,
  maxClusterSize: 7,
  defaultMaxLogEntries: 5_000,
  hardMaxLogEntries: 10_000,
  maxEntriesPerAppendRpc: 64,
  maxCommandPayloadBytes: 256,
  defaultMaxPendingAppendEntriesPerPeer: 32,
  hardMaxPendingAppendEntriesPerPeer: 64,
  defaultMaxPendingPersistenceOpsPerNode: 16,
  hardMaxPendingPersistenceOpsPerNode: 32,
  defaultMaxInvariantHistoryEntries: 5_000,
  hardMaxInvariantHistoryEntries: 10_000,
  maxViolationsRetainedPerLedger: 1_000,
  maxConsensusSnapshotBytes: 2_097_152,
  maxAggregateLogEntries: 35_000,
  maxAggregatePendingAppendRpcs: 1_500,
  maxAggregatePendingPersistOps: 256,
  maxConsensusClusters: 4
} as const;

export interface ConsensusClusterBudgetInput {
  readonly clusterId: string;
  readonly nodeCount: number;
  readonly maxLogEntries?: number | undefined;
  readonly maxPendingAppendEntriesPerPeer?: number | undefined;
  readonly maxPendingPersistenceOpsPerNode?: number | undefined;
}

export interface AggregateConsensusBudgetAssessment {
  readonly withinBudget: boolean;
  readonly totalMaxLogEntries: number;
  readonly totalMaxPendingAppendRpcs: number;
  readonly totalMaxPendingPersistOps: number;
  readonly violations: readonly string[];
}

/**
 * Evaluates aggregate schema-level memory/resource budgets across all Raft clusters so
 * multi-node or multi-cluster configurations cannot combine per-node ceilings into OOM snapshots (UQ-023, Correction #9).
 */
export function assessAggregateConsensusBudget(
  nodes: readonly {
    readonly clusterId: string;
    readonly peerCount: number;
    readonly maxLogEntries: number;
    readonly maxPendingAppendEntriesPerPeer: number;
    readonly maxPendingPersistenceOpsPerNode: number;
  }[]
): AggregateConsensusBudgetAssessment {
  const violations: string[] = [];
  const clusters = new Set<string>();
  let totalMaxLogEntries = 0;
  let totalMaxPendingAppendRpcs = 0;
  let totalMaxPendingPersistOps = 0;

  for (const n of nodes) {
    clusters.add(n.clusterId);
    totalMaxLogEntries += n.maxLogEntries;
    totalMaxPendingAppendRpcs += n.peerCount * n.maxPendingAppendEntriesPerPeer;
    totalMaxPendingPersistOps += n.maxPendingPersistenceOpsPerNode;
  }

  if (clusters.size > RAFT_RESOURCE_CEILINGS.maxConsensusClusters) {
    violations.push(
      `Consensus cluster count (${String(clusters.size)}) exceeds limit (${String(RAFT_RESOURCE_CEILINGS.maxConsensusClusters)})`
    );
  }
  if (totalMaxLogEntries > RAFT_RESOURCE_CEILINGS.maxAggregateLogEntries) {
    violations.push(
      `Aggregate Raft maxLogEntries (${String(totalMaxLogEntries)}) exceeds limit (${String(RAFT_RESOURCE_CEILINGS.maxAggregateLogEntries)})`
    );
  }
  if (totalMaxPendingAppendRpcs > RAFT_RESOURCE_CEILINGS.maxAggregatePendingAppendRpcs) {
    violations.push(
      `Aggregate pending AppendEntries RPC slots (${String(totalMaxPendingAppendRpcs)}) exceed limit (${String(RAFT_RESOURCE_CEILINGS.maxAggregatePendingAppendRpcs)})`
    );
  }
  if (totalMaxPendingPersistOps > RAFT_RESOURCE_CEILINGS.maxAggregatePendingPersistOps) {
    violations.push(
      `Aggregate pending persistence ops (${String(totalMaxPendingPersistOps)}) exceed limit (${String(RAFT_RESOURCE_CEILINGS.maxAggregatePendingPersistOps)})`
    );
  }

  return {
    withinBudget: violations.length === 0,
    totalMaxLogEntries,
    totalMaxPendingAppendRpcs,
    totalMaxPendingPersistOps,
    violations
  };
}

/**
 * Throws deterministic RESOURCE_LIMIT_EXCEEDED if aggregate consensus allocations exceed safety ceilings.
 */
export function assertAggregateConsensusBudget(
  nodes: readonly {
    readonly clusterId: string;
    readonly peerCount: number;
    readonly maxLogEntries: number;
    readonly maxPendingAppendEntriesPerPeer: number;
    readonly maxPendingPersistenceOpsPerNode: number;
  }[]
): AggregateConsensusBudgetAssessment {
  const assessment = assessAggregateConsensusBudget(nodes);
  if (!assessment.withinBudget) {
    throw new ParadoxError("RESOURCE_LIMIT_EXCEEDED", assessment.violations.join("; "), {
      assessment
    });
  }
  return assessment;
}

export type { ConsensusSummaryView };

export interface ConsensusConfigValidationInput {
  readonly clusterId: string;
  readonly nodeIds: readonly string[];
  readonly storageMode: string;
  readonly readConsistency?: string | undefined;
  readonly enablePreVote?: boolean | undefined;
  readonly heartbeatIntervalMs: number;
  readonly electionTimeoutMinMs: number;
  readonly electionTimeoutMaxMs: number;
  readonly maxLogEntries?: number | undefined;
  readonly maxPendingAppendEntriesPerPeer?: number | undefined;
  readonly maxPendingPersistenceOpsPerNode?: number | undefined;
}

/**
 * Mandatory Correction #1: computes the verified prefix index matched by an AppendEntries RPC.
 * Followers must bound commitIndex by matchedThrough rather than local lastLogIndex.
 */
export function computeMatchedThrough(prevLogIndex: number, entriesLength: number): number {
  if (!Number.isSafeInteger(prevLogIndex) || prevLogIndex < 0) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `Invalid prevLogIndex: ${String(prevLogIndex)}`);
  }
  if (!Number.isSafeInteger(entriesLength) || entriesLength < 0) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `Invalid entriesLength: ${String(entriesLength)}`);
  }
  return prevLogIndex + entriesLength;
}

/**
 * Computes the monotonic follower commitIndex update bounded strictly by leaderCommit and matchedThrough.
 */
export function computeSafeFollowerCommitIndex(
  currentCommitIndex: number,
  leaderCommit: number,
  prevLogIndex: number,
  entriesLength: number
): number {
  const matchedThrough = computeMatchedThrough(prevLogIndex, entriesLength);
  const candidate = Math.min(leaderCommit, matchedThrough);
  return candidate > currentCommitIndex ? candidate : currentCommitIndex;
}

/**
 * Computes deterministic SHA-256 canonical command digests for Raft log comparison across checkers.
 */
export function computeRaftCommandDigest(
  entryKind: RaftEntryKind,
  key?: string,
  value?: string,
  requestId?: string
): string {
  return sha256Hex(
    canonicalStringify({
      entryKind,
      key: key ?? null,
      value: value ?? null,
      requestId: requestId ?? null
    })
  );
}

/**
 * Validates fixed-membership Raft configuration against v0.5.0 normative boundaries (UQ-018, UQ-019, UQ-021, UQ-023).
 */
export function validateConsensusConfig(input: ConsensusConfigValidationInput): number {
  if (input.clusterId.trim().length === 0) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "Consensus clusterId must be non-empty");
  }

  const uniqueNodes = new Set(input.nodeIds);
  if (uniqueNodes.size !== input.nodeIds.length) {
    throw new ParadoxError("INVALID_TOPOLOGY", `Consensus cluster "${input.clusterId}" contains duplicate node IDs`);
  }

  const allowedSizes: readonly number[] = RAFT_RESOURCE_CEILINGS.allowedClusterSizes;
  if (!allowedSizes.includes(input.nodeIds.length)) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `Consensus cluster "${input.clusterId}" size ${String(input.nodeIds.length)} is unsupported; expected 3, 5, or 7`
    );
  }

  if (input.storageMode !== "DURABLE_ATOMIC_FSYNC") {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `CONSENSUS_REQUIRES_DURABLE_STORAGE: Raft supports DURABLE_ATOMIC_FSYNC only (received "${input.storageMode}")`
    );
  }

  if (input.enablePreVote === true) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      "PRE_VOTE_NOT_SUPPORTED: PARADOX v0.5.0 implements canonical Figure 2 Raft without Pre-Vote"
    );
  }

  if (
    input.readConsistency !== undefined &&
    input.readConsistency !== "READ_AS_LOG_ENTRY" &&
    input.readConsistency !== "STALE_LOCAL_READ"
  ) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `UNSUPPORTED_CONSENSUS_READ_POLICY: "${input.readConsistency}" is excluded (use READ_AS_LOG_ENTRY or STALE_LOCAL_READ)`
    );
  }

  if (!Number.isFinite(input.heartbeatIntervalMs) || input.heartbeatIntervalMs <= 0) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "Raft heartbeatIntervalMs must be finite and > 0");
  }
  if (
    !Number.isFinite(input.electionTimeoutMinMs) ||
    !Number.isFinite(input.electionTimeoutMaxMs) ||
    input.electionTimeoutMinMs <= input.heartbeatIntervalMs ||
    input.electionTimeoutMaxMs < input.electionTimeoutMinMs
  ) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      "Raft requires heartbeatIntervalMs < electionTimeoutMinMs <= electionTimeoutMaxMs"
    );
  }

  if (
    input.maxLogEntries !== undefined &&
    (!Number.isSafeInteger(input.maxLogEntries) ||
      input.maxLogEntries < 1 ||
      input.maxLogEntries > RAFT_RESOURCE_CEILINGS.hardMaxLogEntries)
  ) {
    throw new ParadoxError(
      "RESOURCE_LIMIT_EXCEEDED",
      `Raft maxLogEntries (${String(input.maxLogEntries)}) exceeds hard ceiling ${String(RAFT_RESOURCE_CEILINGS.hardMaxLogEntries)}`
    );
  }

  if (
    input.maxPendingAppendEntriesPerPeer !== undefined &&
    (!Number.isSafeInteger(input.maxPendingAppendEntriesPerPeer) ||
      input.maxPendingAppendEntriesPerPeer < 1 ||
      input.maxPendingAppendEntriesPerPeer > RAFT_RESOURCE_CEILINGS.hardMaxPendingAppendEntriesPerPeer)
  ) {
    throw new ParadoxError(
      "RESOURCE_LIMIT_EXCEEDED",
      `Raft maxPendingAppendEntriesPerPeer exceeds hard ceiling ${String(RAFT_RESOURCE_CEILINGS.hardMaxPendingAppendEntriesPerPeer)}`
    );
  }

  if (
    input.maxPendingPersistenceOpsPerNode !== undefined &&
    (!Number.isSafeInteger(input.maxPendingPersistenceOpsPerNode) ||
      input.maxPendingPersistenceOpsPerNode < 1 ||
      input.maxPendingPersistenceOpsPerNode > RAFT_RESOURCE_CEILINGS.hardMaxPendingPersistenceOpsPerNode)
  ) {
    throw new ParadoxError(
      "RESOURCE_LIMIT_EXCEEDED",
      `Raft maxPendingPersistenceOpsPerNode exceeds hard ceiling ${String(RAFT_RESOURCE_CEILINGS.hardMaxPendingPersistenceOpsPerNode)}`
    );
  }

  return Math.floor(input.nodeIds.length / 2) + 1;
}

export type RaftInvariantId =
  | "ELECTION_SAFETY"
  | "LEADER_APPEND_ONLY"
  | "LOG_MATCHING"
  | "LEADER_COMPLETENESS"
  | "STATE_MACHINE_SAFETY"
  | "PERSISTENCE_BOUNDARY"
  | "FOLLOWER_COMMIT_SAFETY";

export interface RaftInvariantViolation {
  readonly invariant: RaftInvariantId;
  readonly code: string;
  readonly clusterId: string;
  readonly branchId: string;
  readonly message: string;
  readonly term?: number | undefined;
  readonly index?: number | undefined;
  readonly nodeId?: string | undefined;
  readonly peerNodeId?: string | undefined;
  readonly timestampUs: SimTimeUs;
  readonly eventSeq: number;
}

export type RaftInvariantObservation =
  | {
      readonly kind: "NODE_REGISTERED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly storageMode: string;
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "TERM_OBSERVED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly term: number;
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "PERSISTENCE_STARTED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly persistId: string;
      readonly persistKind: "VOTE" | "TERM_FENCE" | "LOG_APPEND" | "LOG_TRUNCATE_APPEND";
      readonly term: number;
      readonly crashGeneration: number;
      readonly votedFor?: string | null | undefined;
      readonly log?: readonly RaftLogEntry[] | undefined;
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "PERSISTENCE_COMPLETED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly persistId: string;
      readonly success: boolean;
      readonly crashGeneration: number;
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "DURABLE_ACTION_EMITTED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly actionKind: "GRANT_VOTE" | "APPEND_ENTRIES_ACK" | "LEADER_SELF_MATCH";
      readonly term: number;
      readonly persistId: string;
      readonly crashGeneration: number;
      readonly targetPeerId?: string | undefined;
      readonly logIndex?: number | undefined;
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "LEADERSHIP_ACQUIRED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly leaderId: string;
      readonly term: number;
      readonly log: readonly RaftLogEntry[];
      readonly voterIds?: readonly string[] | undefined;
      readonly quorumSize?: number | undefined;
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "LEADER_LOG_OBSERVED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly term: number;
      readonly log: readonly RaftLogEntry[];
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "NODE_LOG_OBSERVED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly term: number;
      readonly role: RaftRole;
      readonly commitIndex: number;
      readonly log: readonly RaftLogEntry[];
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "FOLLOWER_COMMIT_UPDATED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly term: number;
      readonly prevCommitIndex: number;
      readonly newCommitIndex: number;
      readonly rpcPrevLogIndex: number;
      readonly rpcEntriesLength: number;
      readonly rpcLeaderCommit: number;
      readonly localLastLogIndex: number;
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "ENTRY_COMMITTED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly index: number;
      readonly entryTerm: number;
      readonly commitTerm: number;
      readonly commandDigest: string;
      readonly indirectViaIndex?: number | undefined;
      readonly matchedNodeIds?: readonly string[] | undefined;
      readonly quorumSize?: number | undefined;
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "ENTRY_APPLIED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly index: number;
      readonly term: number;
      readonly commandDigest: string;
      readonly resultDigest: string;
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "NODE_CRASHED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly crashGeneration: number;
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    }
  | {
      readonly kind: "NODE_RESTARTED";
      readonly clusterId: string;
      readonly branchId: string;
      readonly nodeId: string;
      readonly newCrashGeneration: number;
      readonly storageMode: string;
      readonly restoredTerm: number;
      readonly restoredVotedFor: string | null;
      readonly restoredLog: readonly RaftLogEntry[];
      readonly volatileCommitIndex: number;
      readonly volatileLastApplied: number;
      readonly timestampUs: SimTimeUs;
      readonly eventSeq: number;
    };
