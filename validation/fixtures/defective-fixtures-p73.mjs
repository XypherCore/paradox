import { verifyRaftHistory } from "../oracles/raft-history-oracle.mjs";
import { OUTCOME } from "../oracles/outcomes.mjs";

const e1 = { index: 1, term: 1, entryKind: "NOOP", commandDigest: "d1" };
const e2 = { index: 2, term: 2, entryKind: "WRITE", commandDigest: "d2" };
const e2Alt = { index: 2, term: 2, entryKind: "WRITE", commandDigest: "d2-conflict" };
const e3 = { index: 3, term: 3, entryKind: "WRITE", commandDigest: "d3" };

function baseValid() {
  return {
    clusterSize: 3,
    nodeIds: ["n1", "n2", "n3"],
    durableVotes: [
      { term: 1, voterId: "n1", candidateId: "n1", persisted: true, eventSeq: 1 },
      { term: 1, voterId: "n2", candidateId: "n1", persisted: true, eventSeq: 2 }
    ],
    durableLogs: [
      { nodeId: "n1", term: 1, log: [e1], eventSeq: 3 },
      { nodeId: "n2", term: 1, log: [e1], eventSeq: 4 }
    ],
    persistenceOps: [
      { persistId: "p1", nodeId: "n2", kind: "LOG_APPEND", term: 1, logLength: 1, startedSeq: 3, completedSeq: 4, success: true }
    ],
    rpcAcks: [
      { kind: "GRANT_VOTE", nodeId: "n2", targetPeerId: "n1", term: 1, eventSeq: 3 },
      { kind: "APPEND_ENTRIES_ACK", nodeId: "n2", targetPeerId: "n1", term: 1, matchIndex: 1, persistId: "p1", persistedLogLength: 1, eventSeq: 5 }
    ],
    elections: [{ term: 1, leaderId: "n1", log: [e1], eventSeq: 3 }],
    commits: [{ index: 1, entryTerm: 1, commitTerm: 1, commandDigest: "d1", nodeId: "n1", eventSeq: 6 }],
    applies: [{ nodeId: "n1", index: 1, term: 1, commandDigest: "d1", resultDigest: "r1", eventSeq: 7 }],
    restarts: [],
    finalStates: [
      { nodeId: "n1", role: "LEADER", currentTerm: 1, durableLog: [e1], lastApplied: 1, commitIndex: 1, availability: "HEALTHY" },
      { nodeId: "n2", role: "FOLLOWER", currentTerm: 1, durableLog: [e1], lastApplied: 0, commitIndex: 0, availability: "HEALTHY" },
      { nodeId: "n3", role: "FOLLOWER", currentTerm: 1, durableLog: [], lastApplied: 0, commitIndex: 0, availability: "HEALTHY" }
    ]
  };
}

export function runDefectiveFixtureSuiteP73() {
  const cases = [
    {
      id: "raft-dual-leader-same-term",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.elections.push({ term: 1, leaderId: "n2", log: [e1], eventSeq: 4 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-forged-self-reported-quorum-and-voters",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.durableVotes = [{ term: 1, voterId: "n1", candidateId: "n1", persisted: true, eventSeq: 1 }];
        h.elections = [{ term: 1, leaderId: "n1", claimedVoterIds: ["n1", "n2", "n3"], claimedQuorumSize: 1, log: [e1], eventSeq: 3 }];
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-double-durable-vote-in-term",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.durableVotes.push({ term: 1, voterId: "n2", candidateId: "n3", persisted: true, eventSeq: 2 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-unpersisted-vote-response",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.durableVotes = [{ term: 1, voterId: "n1", candidateId: "n1", persisted: true, eventSeq: 1 }];
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-append-ack-beyond-persisted-log",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.rpcAcks.push({ kind: "APPEND_ENTRIES_ACK", nodeId: "n2", targetPeerId: "n1", term: 1, matchIndex: 2, persistId: "p1", persistedLogLength: 1, eventSeq: 6 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-append-ack-before-persist-complete",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.persistenceOps[0].completedSeq = 9;
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-leader-append-only-overwritten",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.durableLogs.push({ nodeId: "n1", term: 1, log: [{ index: 1, term: 1, entryKind: "NOOP", commandDigest: "d1-mutated" }], eventSeq: 5 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-leader-append-only-shrunk",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.durableLogs.push({ nodeId: "n1", term: 1, log: [], eventSeq: 5 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-log-matching-divergent-prefix",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.finalStates[0].durableLog = [e1, e2, e3];
        h.finalStates[1].durableLog = [{ index: 1, term: 1, entryKind: "NOOP", commandDigest: "d1-bad" }, e2, e3];
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-equal-length-conflicting-durable-suffix-d01cd",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.finalStates[0].durableLog = [e1, e2];
        h.finalStates[1].durableLog = [e1, e2Alt];
        h.commits.push({ index: 2, entryTerm: 2, commitTerm: 2, commandDigest: "d2", nodeId: "n1", eventSeq: 8 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-figure8-direct-prior-term-commit",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.durableLogs.push({ nodeId: "n1", term: 2, log: [e1, e2], eventSeq: 5 });
        h.durableLogs.push({ nodeId: "n2", term: 2, log: [e1, e2], eventSeq: 5 });
        h.commits.push({ index: 2, entryTerm: 2, commitTerm: 3, commandDigest: "d2", nodeId: "n1", eventSeq: 8 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-forged-commit-matched-node-ids",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.durableLogs = [{ nodeId: "n1", term: 1, log: [e1], eventSeq: 3 }];
        h.commits = [{ index: 1, entryTerm: 1, commitTerm: 1, commandDigest: "d1", nodeId: "n1", claimedMatchedNodeIds: ["n1", "n2", "n3"], claimedQuorumSize: 2, eventSeq: 6 }];
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-leader-completeness-missing-committed",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.durableVotes.push({ term: 2, voterId: "n2", candidateId: "n3", persisted: true, eventSeq: 8 });
        h.durableVotes.push({ term: 2, voterId: "n3", candidateId: "n3", persisted: true, eventSeq: 8 });
        h.elections.push({ term: 2, leaderId: "n3", log: [], eventSeq: 9 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-state-machine-safety-conflict",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.applies.push({ nodeId: "n2", index: 1, term: 1, commandDigest: "d1-other", resultDigest: "r1", eventSeq: 8 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-non-sequential-apply-skipped-index",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.applies.push({ nodeId: "n1", index: 3, term: 1, commandDigest: "d3", eventSeq: 8 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-uncommitted-entry-applied",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.applies.push({ nodeId: "n1", index: 2, term: 2, commandDigest: "d2", eventSeq: 8 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-restart-volatile-index-not-reset",
      expectedOutcome: OUTCOME.FAIL,
      run: () => {
        const h = baseValid();
        h.restarts.push({ nodeId: "n2", storageMode: "DURABLE_ATOMIC_FSYNC", volatileCommitIndex: 1, volatileLastApplied: 1, restoredTerm: 1, restoredVotedFor: "n1", eventSeq: 9 });
        return verifyRaftHistory(h);
      }
    },
    {
      id: "raft-truncated-history-apply-is-inconclusive-not-false-fail",
      expectedOutcome: OUTCOME.INCONCLUSIVE,
      run: () => {
        const h = baseValid();
        h.historyTruncated = true;
        h.evictedCommittedUpTo = 1;
        h.commits = [];
        return verifyRaftHistory(h);
      }
    }
  ];

  const results = cases.map((tc) => {
    const res = tc.run();
    return {
      id: tc.id,
      expectedOutcome: tc.expectedOutcome,
      actualOutcome: res.outcome,
      detected: res.outcome === tc.expectedOutcome,
      summary: res.summary
    };
  });

  return {
    totalFixtures: results.length,
    detectedCount: results.filter((r) => r.detected).length,
    allDetected: results.every((r) => r.detected),
    results
  };
}
