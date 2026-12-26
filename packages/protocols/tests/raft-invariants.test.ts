import { asSimTimeUs, type SimTimeUs } from "@paradox/core";
import { describe, expect, it } from "vitest";
import {
  RAFT_RESOURCE_CEILINGS,
  RaftInvariantMonitor,
  computeMatchedThrough,
  computeRaftCommandDigest,
  computeSafeFollowerCommitIndex,
  validateConsensusConfig,
  type RaftInvariantObservation,
  type RaftLogEntry
} from "../src/index.js";

function tUs(ms: number): SimTimeUs {
  return asSimTimeUs(ms * 1000);
}

function makeEntry(
  index: number,
  term: number,
  entryKind: "NOOP" | "WRITE" | "READ",
  key?: string,
  value?: string,
  requestId?: string
): RaftLogEntry {
  return {
    index,
    term,
    entryKind,
    commandDigest: computeRaftCommandDigest(entryKind, key, value, requestId),
    ...(key !== undefined ? { key } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(requestId !== undefined ? { requestId } : {})
  };
}

describe("@paradox/protocols Raft consensus contract & 5-safety invariant harness", () => {
  it("enforces UQ-018, UQ-019, UQ-021, and UQ-023 configuration validation rules", () => {
    expect(
      validateConsensusConfig({
        clusterId: "raft-1",
        nodeIds: ["n1", "n2", "n3"],
        storageMode: "DURABLE_ATOMIC_FSYNC",
        readConsistency: "READ_AS_LOG_ENTRY",
        enablePreVote: false,
        heartbeatIntervalMs: 50,
        electionTimeoutMinMs: 150,
        electionTimeoutMaxMs: 300
      })
    ).toBe(2);

    expect(
      validateConsensusConfig({
        clusterId: "raft-5",
        nodeIds: ["n1", "n2", "n3", "n4", "n5"],
        storageMode: "DURABLE_ATOMIC_FSYNC",
        readConsistency: "STALE_LOCAL_READ",
        heartbeatIntervalMs: 40,
        electionTimeoutMinMs: 120,
        electionTimeoutMaxMs: 240
      })
    ).toBe(3);

    // Reject volatile persistence (UQ-019)
    expect(() =>
      validateConsensusConfig({
        clusterId: "raft-bad-storage",
        nodeIds: ["n1", "n2", "n3"],
        storageMode: "VOLATILE_TAIL_LOSS",
        heartbeatIntervalMs: 50,
        electionTimeoutMinMs: 150,
        electionTimeoutMaxMs: 300
      })
    ).toThrow(/CONSENSUS_REQUIRES_DURABLE_STORAGE/);

    // Reject Pre-Vote (UQ-021)
    expect(() =>
      validateConsensusConfig({
        clusterId: "raft-bad-prevote",
        nodeIds: ["n1", "n2", "n3"],
        storageMode: "DURABLE_ATOMIC_FSYNC",
        enablePreVote: true,
        heartbeatIntervalMs: 50,
        electionTimeoutMinMs: 150,
        electionTimeoutMaxMs: 300
      })
    ).toThrow(/PRE_VOTE_NOT_SUPPORTED/);

    // Reject ReadIndex and lease reads (UQ-018)
    for (const excluded of ["READ_INDEX", "LEASE_READ", "LINEARIZABLE_LEASE"]) {
      expect(() =>
        validateConsensusConfig({
          clusterId: "raft-bad-read",
          nodeIds: ["n1", "n2", "n3"],
          storageMode: "DURABLE_ATOMIC_FSYNC",
          readConsistency: excluded,
          heartbeatIntervalMs: 50,
          electionTimeoutMinMs: 150,
          electionTimeoutMaxMs: 300
        })
      ).toThrow(/UNSUPPORTED_CONSENSUS_READ_POLICY/);
    }

    // Reject even or oversized membership and out-of-range limits (UQ-023)
    expect(() =>
      validateConsensusConfig({
        clusterId: "raft-even",
        nodeIds: ["n1", "n2", "n3", "n4"],
        storageMode: "DURABLE_ATOMIC_FSYNC",
        heartbeatIntervalMs: 50,
        electionTimeoutMinMs: 150,
        electionTimeoutMaxMs: 300
      })
    ).toThrow(/unsupported/);

    expect(() =>
      validateConsensusConfig({
        clusterId: "raft-too-many-logs",
        nodeIds: ["n1", "n2", "n3"],
        storageMode: "DURABLE_ATOMIC_FSYNC",
        heartbeatIntervalMs: 50,
        electionTimeoutMinMs: 150,
        electionTimeoutMaxMs: 300,
        maxLogEntries: RAFT_RESOURCE_CEILINGS.hardMaxLogEntries + 1
      })
    ).toThrow(/hard ceiling/);
  });

  it("verifies healthy Figure 8 indirect commit, log suffix cleanup, reads, and crash recovery cleanly", () => {
    const e1 = makeEntry(1, 1, "NOOP");
    const e2 = makeEntry(2, 2, "WRITE", "k", "v1", "req-1");
    const e3 = makeEntry(3, 4, "NOOP");
    const e4 = makeEntry(4, 4, "READ", "k", undefined, "req-read-1");
    const staleEntry2 = makeEntry(2, 3, "WRITE", "k", "uncommitted-stale", "req-stale");

    const monitor = new RaftInvariantMonitor();
    const healthyHistory: RaftInvariantObservation[] = [
      { kind: "NODE_REGISTERED", clusterId: "c1", branchId: "trunk", nodeId: "s1", storageMode: "DURABLE_ATOMIC_FSYNC", timestampUs: tUs(0), eventSeq: 1 },
      { kind: "NODE_REGISTERED", clusterId: "c1", branchId: "trunk", nodeId: "s2", storageMode: "DURABLE_ATOMIC_FSYNC", timestampUs: tUs(0), eventSeq: 2 },
      { kind: "NODE_REGISTERED", clusterId: "c1", branchId: "trunk", nodeId: "s5", storageMode: "DURABLE_ATOMIC_FSYNC", timestampUs: tUs(0), eventSeq: 3 },

      // Term 1: s1 elected, commits e1
      { kind: "PERSISTENCE_STARTED", clusterId: "c1", branchId: "trunk", nodeId: "s1", persistId: "p-vote-1", persistKind: "VOTE", term: 1, crashGeneration: 1, votedFor: "s1", timestampUs: tUs(50), eventSeq: 4 },
      { kind: "PERSISTENCE_COMPLETED", clusterId: "c1", branchId: "trunk", nodeId: "s1", persistId: "p-vote-1", success: true, crashGeneration: 1, timestampUs: tUs(51), eventSeq: 5 },
      { kind: "DURABLE_ACTION_EMITTED", clusterId: "c1", branchId: "trunk", nodeId: "s1", actionKind: "GRANT_VOTE", term: 1, persistId: "p-vote-1", crashGeneration: 1, timestampUs: tUs(51), eventSeq: 6 },
      { kind: "LEADERSHIP_ACQUIRED", clusterId: "c1", branchId: "trunk", leaderId: "s1", term: 1, log: [e1], voterIds: ["s1", "s2"], quorumSize: 2, timestampUs: tUs(60), eventSeq: 7 },
      { kind: "ENTRY_COMMITTED", clusterId: "c1", branchId: "trunk", nodeId: "s1", index: 1, entryTerm: 1, commitTerm: 1, commandDigest: e1.commandDigest, matchedNodeIds: ["s1", "s2"], quorumSize: 2, timestampUs: tUs(70), eventSeq: 8 },

      // Term 2: s1 durably votes for self, appends e2 (index 2, term 2) on s1 only before s5 wins Term 3 PRIOR to e2 commit (Figure 8)
      { kind: "PERSISTENCE_STARTED", clusterId: "c1", branchId: "trunk", nodeId: "s1", persistId: "p-vote-2", persistKind: "VOTE", term: 2, crashGeneration: 1, votedFor: "s1", timestampUs: tUs(90), eventSeq: 9 },
      { kind: "PERSISTENCE_COMPLETED", clusterId: "c1", branchId: "trunk", nodeId: "s1", persistId: "p-vote-2", success: true, crashGeneration: 1, timestampUs: tUs(91), eventSeq: 9 },
      { kind: "LEADERSHIP_ACQUIRED", clusterId: "c1", branchId: "trunk", leaderId: "s1", term: 2, log: [e1, e2], voterIds: ["s1", "s2"], quorumSize: 2, timestampUs: tUs(100), eventSeq: 9 },
      { kind: "LEADERSHIP_ACQUIRED", clusterId: "c1", branchId: "trunk", leaderId: "s5", term: 3, log: [e1, staleEntry2], voterIds: ["s5", "s2"], quorumSize: 2, timestampUs: tUs(140), eventSeq: 10 },

      // s5 crashes after appending index 3 in term 3 uncommitted; s1 durably votes for self & wins Term 4 with e2 and replicates e2 + e3
      { kind: "PERSISTENCE_STARTED", clusterId: "c1", branchId: "trunk", nodeId: "s1", persistId: "p-vote-4", persistKind: "VOTE", term: 4, crashGeneration: 1, votedFor: "s1", timestampUs: tUs(198), eventSeq: 11 },
      { kind: "PERSISTENCE_COMPLETED", clusterId: "c1", branchId: "trunk", nodeId: "s1", persistId: "p-vote-4", success: true, crashGeneration: 1, timestampUs: tUs(199), eventSeq: 11 },
      { kind: "PERSISTENCE_STARTED", clusterId: "c1", branchId: "trunk", nodeId: "s1", persistId: "p-log-t4", persistKind: "LOG_APPEND", term: 4, crashGeneration: 1, log: [e1, e2, e3, e4], timestampUs: tUs(200), eventSeq: 11 },
      { kind: "PERSISTENCE_COMPLETED", clusterId: "c1", branchId: "trunk", nodeId: "s1", persistId: "p-log-t4", success: true, crashGeneration: 1, timestampUs: tUs(201), eventSeq: 12 },
      { kind: "DURABLE_ACTION_EMITTED", clusterId: "c1", branchId: "trunk", nodeId: "s1", actionKind: "LEADER_SELF_MATCH", term: 4, persistId: "p-log-t4", logIndex: 4, crashGeneration: 1, timestampUs: tUs(201), eventSeq: 13 },
      { kind: "LEADERSHIP_ACQUIRED", clusterId: "c1", branchId: "trunk", leaderId: "s1", term: 4, log: [e1, e2, e3, e4], voterIds: ["s1", "s2"], quorumSize: 2, timestampUs: tUs(205), eventSeq: 14 },

      // Current-term anchor e3 commits in Term 4 -> indirectly commits prior-term e2 safely
      { kind: "ENTRY_COMMITTED", clusterId: "c1", branchId: "trunk", nodeId: "s1", index: 3, entryTerm: 4, commitTerm: 4, commandDigest: e3.commandDigest, matchedNodeIds: ["s1", "s2"], quorumSize: 2, timestampUs: tUs(220), eventSeq: 15 },
      { kind: "ENTRY_COMMITTED", clusterId: "c1", branchId: "trunk", nodeId: "s1", index: 2, entryTerm: 2, commitTerm: 4, commandDigest: e2.commandDigest, indirectViaIndex: 3, timestampUs: tUs(221), eventSeq: 16 },
      { kind: "ENTRY_COMMITTED", clusterId: "c1", branchId: "trunk", nodeId: "s1", index: 4, entryTerm: 4, commitTerm: 4, commandDigest: e4.commandDigest, matchedNodeIds: ["s1", "s2"], quorumSize: 2, timestampUs: tUs(225), eventSeq: 17 },

      // Follower s5 overwrites stale conflicting suffix and computes matchedThrough cleanly (even for empty heartbeat)
      { kind: "NODE_LOG_OBSERVED", clusterId: "c1", branchId: "trunk", nodeId: "s5", term: 4, role: "FOLLOWER", commitIndex: 1, log: [e1, e2], timestampUs: tUs(230), eventSeq: 18 },
      {
        kind: "FOLLOWER_COMMIT_UPDATED",
        clusterId: "c1",
        branchId: "trunk",
        nodeId: "s5",
        term: 4,
        prevCommitIndex: 1,
        newCommitIndex: computeSafeFollowerCommitIndex(1, 4, 2, 0),
        rpcPrevLogIndex: 2,
        rpcEntriesLength: 0,
        rpcLeaderCommit: 4,
        localLastLogIndex: 3,
        timestampUs: tUs(231),
        eventSeq: 19
      },

      // Deterministic ordered application including logged READ_AS_LOG_ENTRY at index 4
      { kind: "ENTRY_APPLIED", clusterId: "c1", branchId: "trunk", nodeId: "s1", index: 1, term: 1, commandDigest: e1.commandDigest, resultDigest: "res-noop", timestampUs: tUs(240), eventSeq: 20 },
      { kind: "ENTRY_APPLIED", clusterId: "c1", branchId: "trunk", nodeId: "s1", index: 2, term: 2, commandDigest: e2.commandDigest, resultDigest: "res-v1", timestampUs: tUs(241), eventSeq: 21 },
      { kind: "ENTRY_APPLIED", clusterId: "c1", branchId: "trunk", nodeId: "s1", index: 3, term: 4, commandDigest: e3.commandDigest, resultDigest: "res-noop", timestampUs: tUs(242), eventSeq: 22 },
      { kind: "ENTRY_APPLIED", clusterId: "c1", branchId: "trunk", nodeId: "s1", index: 4, term: 4, commandDigest: e4.commandDigest, resultDigest: "res-read-v1", timestampUs: tUs(243), eventSeq: 23 },

      // Crash/restart preserves durable (term, votedFor, log) while resetting volatile commitIndex/lastApplied to 0 and re-applying sequentially
      { kind: "NODE_CRASHED", clusterId: "c1", branchId: "trunk", nodeId: "s1", crashGeneration: 1, timestampUs: tUs(300), eventSeq: 24 },
      {
        kind: "NODE_RESTARTED",
        clusterId: "c1",
        branchId: "trunk",
        nodeId: "s1",
        newCrashGeneration: 2,
        storageMode: "DURABLE_ATOMIC_FSYNC",
        restoredTerm: 4,
        restoredVotedFor: "s1",
        restoredLog: [e1, e2, e3, e4],
        volatileCommitIndex: 0,
        volatileLastApplied: 0,
        timestampUs: tUs(310),
        eventSeq: 25
      },
      { kind: "ENTRY_APPLIED", clusterId: "c1", branchId: "trunk", nodeId: "s1", index: 1, term: 1, commandDigest: e1.commandDigest, resultDigest: "res-noop", timestampUs: tUs(320), eventSeq: 26 },
      { kind: "ENTRY_APPLIED", clusterId: "c1", branchId: "trunk", nodeId: "s1", index: 2, term: 2, commandDigest: e2.commandDigest, resultDigest: "res-v1", timestampUs: tUs(321), eventSeq: 27 },

      // Any leader elected AFTER indirect commit of e2 (in Term 5) MUST retain e1 and e2
      { kind: "LEADERSHIP_ACQUIRED", clusterId: "c1", branchId: "trunk", leaderId: "s2", term: 5, log: [e1, e2, e3, e4], voterIds: ["s2", "s5"], quorumSize: 2, timestampUs: tUs(400), eventSeq: 28 }
    ];

    const report = monitor.verifyBatch(healthyHistory);
    expect(report.totalViolations).toBe(0);
    expect(report.anyIncompleteEvidence).toBe(false);
    expect(report.clusters).toHaveLength(1);
    expect(report.clusters[0]?.leadersByTerm).toEqual({
      "1": "s1",
      "2": "s1",
      "3": "s5",
      "4": "s1",
      "5": "s2"
    });
  });

  it("detects follower commitment unsafe newLastLogIndex violations (Mandatory Correction #1)", () => {
    expect(computeMatchedThrough(2, 0)).toBe(2);
    expect(computeSafeFollowerCommitIndex(1, 5, 2, 0)).toBe(2);
    expect(computeSafeFollowerCommitIndex(3, 2, 2, 0)).toBe(3);

    const monitor = new RaftInvariantMonitor();
    // Scenario 1: empty heartbeat with conflicting unverified stale suffix at index 4
    const vHeartbeat = monitor.recordObservation({
      kind: "FOLLOWER_COMMIT_UPDATED",
      clusterId: "c1",
      branchId: "trunk",
      nodeId: "n2",
      term: 3,
      prevCommitIndex: 1,
      newCommitIndex: 4, // buggy min(leaderCommit=5, newLastLogIndex=4)
      rpcPrevLogIndex: 2,
      rpcEntriesLength: 0,
      rpcLeaderCommit: 5,
      localLastLogIndex: 4,
      timestampUs: tUs(100),
      eventSeq: 1
    });
    expect(vHeartbeat.map((v) => v.code)).toContain("UNSAFE_FOLLOWER_COMMIT_BEYOND_MATCHED_PREFIX");

    // Scenario 2: partial AppendEntries batch [3..4] leaving conflicting entry at index 6
    const vPartial = monitor.recordObservation({
      kind: "FOLLOWER_COMMIT_UPDATED",
      clusterId: "c1",
      branchId: "trunk",
      nodeId: "n3",
      term: 3,
      prevCommitIndex: 2,
      newCommitIndex: 6, // buggy min(leaderCommit=6, localLastLogIndex=6) instead of min(6, 2+2)=4
      rpcPrevLogIndex: 2,
      rpcEntriesLength: 2,
      rpcLeaderCommit: 6,
      localLastLogIndex: 6,
      timestampUs: tUs(110),
      eventSeq: 2
    });
    expect(vPartial[0]?.invariant).toBe("FOLLOWER_COMMIT_SAFETY");
  });

  it("detects ElectionSafety, LeaderAppendOnly, LogMatching, LeaderCompleteness (Figure 8), and StateMachineSafety violations", () => {
    const e1 = makeEntry(1, 1, "NOOP");
    const e2 = makeEntry(2, 2, "WRITE", "x", "1", "r1");
    const e2Conflicting = makeEntry(2, 2, "WRITE", "x", "999", "r-evil");
    const e3Term4 = makeEntry(3, 4, "NOOP");

    // 1. ElectionSafety (two leaders in same term)
    const m1 = new RaftInvariantMonitor();
    m1.recordObservation({ kind: "LEADERSHIP_ACQUIRED", clusterId: "c", branchId: "b", leaderId: "n1", term: 2, log: [e1], timestampUs: tUs(10), eventSeq: 1 });
    const splitBrain = m1.recordObservation({ kind: "LEADERSHIP_ACQUIRED", clusterId: "c", branchId: "b", leaderId: "n2", term: 2, log: [e1], timestampUs: tUs(11), eventSeq: 2 });
    expect(splitBrain.map((v) => v.invariant)).toContain("ELECTION_SAFETY");

    // 2. LeaderAppendOnly (leader shrinks or mutates own entry within same term)
    const m2 = new RaftInvariantMonitor();
    m2.recordObservation({ kind: "LEADERSHIP_ACQUIRED", clusterId: "c", branchId: "b", leaderId: "n1", term: 2, log: [e1, e2], timestampUs: tUs(10), eventSeq: 1 });
    const overwriteViol = m2.recordObservation({ kind: "LEADER_LOG_OBSERVED", clusterId: "c", branchId: "b", nodeId: "n1", term: 2, log: [e1, e2Conflicting], timestampUs: tUs(12), eventSeq: 2 });
    expect(overwriteViol.map((v) => v.code)).toContain("LEADER_LOG_OVERWRITTEN");
    const shrinkViol = m2.recordObservation({ kind: "LEADER_LOG_OBSERVED", clusterId: "c", branchId: "b", nodeId: "n1", term: 2, log: [e1], timestampUs: tUs(13), eventSeq: 3 });
    expect(shrinkViol.map((v) => v.code)).toContain("LEADER_LOG_SHRUNK");

    // 3. LogMatching (matching index/term with differing prior entry)
    const m3 = new RaftInvariantMonitor();
    const altE1 = makeEntry(1, 1, "WRITE", "z", "0", "r-alt");
    m3.recordObservation({ kind: "NODE_LOG_OBSERVED", clusterId: "c", branchId: "b", nodeId: "n1", term: 2, role: "LEADER", commitIndex: 0, log: [e1, e2], timestampUs: tUs(10), eventSeq: 1 });
    const matchingViol = m3.recordObservation({ kind: "NODE_LOG_OBSERVED", clusterId: "c", branchId: "b", nodeId: "n2", term: 2, role: "FOLLOWER", commitIndex: 0, log: [altE1, e2], timestampUs: tUs(11), eventSeq: 2 });
    expect(matchingViol.map((v) => v.code)).toContain("LOG_MATCHING_PREFIX_DIVERGED");

    // 4. LeaderCompleteness (Figure 8 prior-term direct commit bug + post-commit leader missing indirectly committed entry)
    const m4 = new RaftInvariantMonitor();
    const fig8Bug = m4.recordObservation({
      kind: "ENTRY_COMMITTED",
      clusterId: "c",
      branchId: "b",
      nodeId: "n1",
      index: 2,
      entryTerm: 2,
      commitTerm: 4, // Buggy direct commit in later term without indirectViaIndex!
      commandDigest: e2.commandDigest,
      matchedNodeIds: ["n1", "n2"],
      quorumSize: 2,
      timestampUs: tUs(20),
      eventSeq: 1
    });
    expect(fig8Bug.map((v) => v.code)).toContain("DIRECT_COMMIT_OF_PRIOR_TERM_ENTRY");

    const m4b = new RaftInvariantMonitor();
    m4b.recordObservation({ kind: "ENTRY_COMMITTED", clusterId: "c", branchId: "b", nodeId: "n1", index: 3, entryTerm: 4, commitTerm: 4, commandDigest: e3Term4.commandDigest, matchedNodeIds: ["n1", "n2"], quorumSize: 2, timestampUs: tUs(20), eventSeq: 1 });
    m4b.recordObservation({ kind: "ENTRY_COMMITTED", clusterId: "c", branchId: "b", nodeId: "n1", index: 2, entryTerm: 2, commitTerm: 4, commandDigest: e2.commandDigest, indirectViaIndex: 3, timestampUs: tUs(21), eventSeq: 2 });
    const missingCommitted = m4b.recordObservation({
      kind: "LEADERSHIP_ACQUIRED",
      clusterId: "c",
      branchId: "b",
      leaderId: "n5",
      term: 5,
      log: [e1], // Lacks e2 committed in Term 4!
      timestampUs: tUs(30),
      eventSeq: 3
    });
    expect(missingCommitted.map((v) => v.invariant)).toContain("LEADER_COMPLETENESS");

    // 5. StateMachineSafety (divergent application at identical index + out-of-order apply)
    const m5 = new RaftInvariantMonitor();
    m5.recordObservation({ kind: "ENTRY_APPLIED", clusterId: "c", branchId: "b", nodeId: "n1", index: 1, term: 1, commandDigest: e1.commandDigest, resultDigest: "ok-a", timestampUs: tUs(10), eventSeq: 1 });
    const smConflict = m5.recordObservation({ kind: "ENTRY_APPLIED", clusterId: "c", branchId: "b", nodeId: "n2", index: 1, term: 1, commandDigest: e1.commandDigest, resultDigest: "ok-b", timestampUs: tUs(11), eventSeq: 2 });
    expect(smConflict.map((v) => v.code)).toContain("CONFLICTING_STATE_MACHINE_APPLICATION");
    const smGap = m5.recordObservation({ kind: "ENTRY_APPLIED", clusterId: "c", branchId: "b", nodeId: "n1", index: 3, term: 1, commandDigest: e3Term4.commandDigest, resultDigest: "ok-c", timestampUs: tUs(12), eventSeq: 3 });
    expect(smGap.map((v) => v.code)).toContain("NON_SEQUENTIAL_STATE_MACHINE_APPLY");
  });

  it("detects PersistenceBoundary violations (pre-fsync acks, stale fenced responses, failed disk restart)", () => {
    const m = new RaftInvariantMonitor();
    const e1 = makeEntry(1, 1, "NOOP");

    // Reject volatile storage registration
    const volViol = m.recordObservation({ kind: "NODE_REGISTERED", clusterId: "c", branchId: "b", nodeId: "n1", storageMode: "VOLATILE_TAIL_LOSS", timestampUs: tUs(0), eventSeq: 1 });
    expect(volViol.map((v) => v.code)).toContain("CONSENSUS_VOLATILE_STORAGE_REJECTED");

    // Pre-fsync vote emission before PERSISTENCE_COMPLETED & leader self-count after failed disk flush
    m.recordObservation({ kind: "PERSISTENCE_STARTED", clusterId: "c", branchId: "b", nodeId: "n2", persistId: "pv1", persistKind: "VOTE", term: 1, crashGeneration: 1, votedFor: "n1", timestampUs: tUs(10), eventSeq: 2 });
    const earlyAck = m.recordObservation({ kind: "DURABLE_ACTION_EMITTED", clusterId: "c", branchId: "b", nodeId: "n2", actionKind: "GRANT_VOTE", term: 1, persistId: "pv1", crashGeneration: 1, timestampUs: tUs(11), eventSeq: 3 });
    expect(earlyAck.map((v) => v.code)).toContain("PERSISTENCE_BEFORE_DURABLE_COMPLETION");

    m.recordObservation({ kind: "PERSISTENCE_STARTED", clusterId: "c", branchId: "b", nodeId: "n2", persistId: "pl-fail", persistKind: "LOG_APPEND", term: 1, crashGeneration: 1, log: [e1], timestampUs: tUs(12), eventSeq: 13 });
    m.recordObservation({ kind: "PERSISTENCE_COMPLETED", clusterId: "c", branchId: "b", nodeId: "n2", persistId: "pl-fail", success: false, crashGeneration: 1, timestampUs: tUs(13), eventSeq: 14 });
    const selfMatchAfterDiskError = m.recordObservation({ kind: "DURABLE_ACTION_EMITTED", clusterId: "c", branchId: "b", nodeId: "n2", actionKind: "LEADER_SELF_MATCH", term: 1, persistId: "pl-fail", logIndex: 1, crashGeneration: 1, timestampUs: tUs(14), eventSeq: 15 });
    expect(selfMatchAfterDiskError.map((v) => v.code)).toContain("PERSISTENCE_BEFORE_DURABLE_COMPLETION");

    // Higher term fence arrives during active persistence, followed by stale old-term affirmative action
    m.recordObservation({ kind: "PERSISTENCE_STARTED", clusterId: "c", branchId: "b", nodeId: "n3", persistId: "pv-old", persistKind: "VOTE", term: 2, crashGeneration: 1, votedFor: "n1", timestampUs: tUs(20), eventSeq: 4 });
    m.recordObservation({ kind: "PERSISTENCE_STARTED", clusterId: "c", branchId: "b", nodeId: "n3", persistId: "pf-fence", persistKind: "TERM_FENCE", term: 3, crashGeneration: 1, votedFor: null, timestampUs: tUs(21), eventSeq: 5 });
    m.recordObservation({ kind: "PERSISTENCE_COMPLETED", clusterId: "c", branchId: "b", nodeId: "n3", persistId: "pf-fence", success: true, crashGeneration: 1, timestampUs: tUs(22), eventSeq: 6 });
    m.recordObservation({ kind: "PERSISTENCE_COMPLETED", clusterId: "c", branchId: "b", nodeId: "n3", persistId: "pv-old", success: true, crashGeneration: 1, timestampUs: tUs(23), eventSeq: 7 });
    const staleAction = m.recordObservation({ kind: "DURABLE_ACTION_EMITTED", clusterId: "c", branchId: "b", nodeId: "n3", actionKind: "GRANT_VOTE", term: 2, persistId: "pv-old", crashGeneration: 1, timestampUs: tUs(24), eventSeq: 8 });
    expect(staleAction.map((v) => v.code)).toContain("PERSISTENCE_STALE_ACTION_EMITTED");

    // Restart must match durable (term=3, votedFor=null) and reset volatile indices to 0
    m.recordObservation({ kind: "PERSISTENCE_STARTED", clusterId: "c", branchId: "b", nodeId: "n3", persistId: "plog", persistKind: "LOG_APPEND", term: 3, crashGeneration: 1, log: [e1], timestampUs: tUs(25), eventSeq: 9 });
    m.recordObservation({ kind: "PERSISTENCE_COMPLETED", clusterId: "c", branchId: "b", nodeId: "n3", persistId: "plog", success: true, crashGeneration: 1, timestampUs: tUs(26), eventSeq: 10 });
    m.recordObservation({ kind: "NODE_CRASHED", clusterId: "c", branchId: "b", nodeId: "n3", crashGeneration: 1, timestampUs: tUs(30), eventSeq: 11 });
    const badRestart = m.recordObservation({
      kind: "NODE_RESTARTED",
      clusterId: "c",
      branchId: "b",
      nodeId: "n3",
      newCrashGeneration: 2,
      storageMode: "DURABLE_ATOMIC_FSYNC",
      restoredTerm: 2, // regressed from durable term 3
      restoredVotedFor: "n1", // reverted fenced null votedFor
      restoredLog: [], // dropped durable log entry
      volatileCommitIndex: 1, // non-zero volatile commitIndex
      volatileLastApplied: 1, // non-zero volatile lastApplied
      timestampUs: tUs(40),
      eventSeq: 12
    });
    const restartCodes = badRestart.map((v) => v.code);
    expect(restartCodes).toContain("DURABLE_TERM_MISMATCH_ON_RESTART");
    expect(restartCodes).toContain("DURABLE_VOTE_LOST_OR_MODIFIED_ON_RESTART");
    expect(restartCodes).toContain("DURABLE_LOG_CORRUPTED_ON_RESTART");
    expect(restartCodes).toContain("VOLATILE_INDEX_NOT_RESET_ON_RESTART");
  });

  it("scopes ledgers by (clusterId, branchId), preserves snapshot continuity, and exposes incompleteEvidence honestly", () => {
    const e1 = makeEntry(1, 1, "NOOP");
    const e2 = makeEntry(2, 1, "WRITE", "a", "1", "r1");
    const monitor = new RaftInvariantMonitor();

    // Cluster A trunk commits e1 and e2
    monitor.recordObservation({ kind: "LEADERSHIP_ACQUIRED", clusterId: "cluster-a", branchId: "trunk", leaderId: "a1", term: 1, log: [e1, e2], timestampUs: tUs(10), eventSeq: 1 });
    monitor.recordObservation({ kind: "ENTRY_COMMITTED", clusterId: "cluster-a", branchId: "trunk", nodeId: "a1", index: 1, entryTerm: 1, commitTerm: 1, commandDigest: e1.commandDigest, timestampUs: tUs(15), eventSeq: 2 });
    monitor.recordObservation({ kind: "ENTRY_COMMITTED", clusterId: "cluster-a", branchId: "trunk", nodeId: "a1", index: 2, entryTerm: 1, commitTerm: 1, commandDigest: e2.commandDigest, timestampUs: tUs(16), eventSeq: 3 });

    // Cluster B (sharing same branch name and even containing ':' inside clusterId) stays isolated
    monitor.recordObservation({ kind: "LEADERSHIP_ACQUIRED", clusterId: "cluster:b", branchId: "trunk", leaderId: "b1", term: 1, log: [e1], timestampUs: tUs(20), eventSeq: 4 });
    expect(monitor.getReport().totalViolations).toBe(0);

    // Fork cluster-a onto branch-alt -> snapshot/restore preserves committed e2 history!
    monitor.forkClusterLedger("cluster-a", "trunk", "branch-alt");
    const snap = monitor.snapshot();
    const restored = new RaftInvariantMonitor();
    restored.restore(snap);

    // On branch-alt, electing a new leader lacking pre-fork committed e2 fails cleanly without polluting trunk
    const altViol = restored.recordObservation({
      kind: "LEADERSHIP_ACQUIRED",
      clusterId: "cluster-a",
      branchId: "branch-alt",
      leaderId: "a2",
      term: 2,
      log: [e1],
      timestampUs: tUs(50),
      eventSeq: 5
    });
    expect(altViol.map((v) => v.invariant)).toContain("LEADER_COMPLETENESS");
    expect(restored.getLedgerReport("cluster-a", "trunk").violationCount).toBe(0);

    // Bounded history cap or mid-run attachment sets incompleteEvidence = true explicitly
    const cappedMonitor = new RaftInvariantMonitor({ maxHistoryEntries: 1 });
    cappedMonitor.verifyBatch(
      [
        { kind: "ENTRY_COMMITTED", clusterId: "c-cap", branchId: "b1", nodeId: "n1", index: 1, entryTerm: 1, commitTerm: 1, commandDigest: e1.commandDigest, timestampUs: tUs(10), eventSeq: 1 },
        { kind: "ENTRY_COMMITTED", clusterId: "c-cap", branchId: "b1", nodeId: "n1", index: 2, entryTerm: 1, commitTerm: 1, commandDigest: e2.commandDigest, timestampUs: tUs(12), eventSeq: 2 }
      ],
      { attachedMidRun: true, clusterId: "c-cap", branchId: "b1" }
    );
    const cappedReport = cappedMonitor.getLedgerReport("c-cap", "b1");
    expect(cappedReport.incompleteEvidence).toBe(true);
    expect(cappedReport.evidenceGaps).toContain("ATTACHED_MID_RUN");
    expect(cappedReport.evidenceGaps).toContain("COMMIT_HISTORY_CAP_EXCEEDED");
  });
});
