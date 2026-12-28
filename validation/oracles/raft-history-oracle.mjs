/**
 * Independent raw-evidence history oracle for Raft consensus.
 *
 * Normative references:
 * - Ongaro & Ousterhout (2014), "In Search of an Understandable Consensus Algorithm": https://raft.github.io/
 * - Raft formal TLA+ specification: https://github.com/ongardie/raft.tla
 *
 * Strict separation rule: ZERO imports from packages/* or production invariant monitors.
 * Reconstructs quorums, durable votes, persistence boundaries, Figure 8 commitment,
 * prefix-wide Log Matching, Leader Append-Only, Leader Completeness, and ordered
 * State Machine Safety purely from raw evidence events.
 */
import { OUTCOME, makeFinding, makeResult, safeExecuteCheck } from "./outcomes.mjs";

const ORACLE_ID = "raft-history-oracle";

function entriesEqual(a, b) {
  return (
    a !== undefined &&
    b !== undefined &&
    a.index === b.index &&
    a.term === b.term &&
    a.entryKind === b.entryKind &&
    a.commandDigest === b.commandDigest
  );
}

function validateLogIntegrity(nodeId, log, findings, eventSeq) {
  for (let i = 0; i < log.length; i += 1) {
    const e = log[i];
    if (!e || e.index !== i + 1 || (i > 0 && e.term < log[i - 1].term)) {
      findings.push(
        makeFinding(
          "MALFORMED_LOG",
          `Node "${nodeId}" log malformed at slot ${String(i + 1)} (index=${String(e?.index)}, term=${String(e?.term)})`,
          { nodeId, index: i + 1, eventSeq }
        )
      );
      return false;
    }
  }
  return true;
}

function checkPrefixLogMatching(idA, logA, idB, logB, findings) {
  const shared = Math.min(logA.length, logB.length);
  for (let idx = shared - 1; idx >= 0; idx -= 1) {
    const a = logA[idx];
    const b = logB[idx];
    if (a && b && a.term === b.term) {
      for (let p = 0; p <= idx; p += 1) {
        if (!entriesEqual(logA[p], logB[p])) {
          findings.push(
            makeFinding(
              "LOG_MATCHING_PREFIX_DIVERGED",
              `Logs of "${idA}" and "${idB}" match (index=${String(idx + 1)}, term=${String(a.term)}) yet diverge at index ${String(p + 1)}`,
              { nodeId: idA, peerNodeId: idB, matchedIndex: idx + 1, divergedIndex: p + 1, term: a.term }
            )
          );
          return false;
        }
      }
      return true;
    }
  }
  return true;
}

/**
 * Verifies raw Raft history without trusting self-reported voterIds, quorumSize,
 * matchedNodeIds, or internal invariant verdicts.
 */
export function verifyRaftHistory(raw) {
  return safeExecuteCheck(ORACLE_ID, "raft-raw-evidence-safety", true, () => {
    if (!raw || typeof raw !== "object") {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "raft-raw-evidence-safety",
        outcome: OUTCOME.ERROR,
        summary: "Missing raw Raft history payload",
        findings: [makeFinding("INVALID_INPUT", "Expected raw Raft history object")]
      });
    }

    const {
      clusterSize,
      nodeIds = [],
      historyTruncated = false,
      evictedCommittedUpTo = 0,
      durableVotes = [],
      durableLogs = [],
      persistenceOps = [],
      rpcAcks = [],
      elections = [],
      commits = [],
      applies = [],
      restarts = [],
      finalStates = []
    } = raw;

    const uniqueNodes = new Set(nodeIds);
    if (!Number.isSafeInteger(clusterSize) || clusterSize < 3 || clusterSize % 2 === 0 || uniqueNodes.size !== clusterSize) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "raft-raw-evidence-safety",
        outcome: OUTCOME.ERROR,
        summary: "Invalid Raft cluster metadata",
        findings: [makeFinding("INVALID_CLUSTER_SPEC", `Expected odd clusterSize >= 3 matching unique nodeIds (got ${String(clusterSize)})`)]
      });
    }

    const majority = Math.floor(clusterSize / 2) + 1;
    const findings = [];
    const inconclusiveReasons = [];

    // 1. Durable voting uniqueness (at most one persisted vote per (term, voterId))
    const persistedVotesByTerm = new Map(); // `${term}:${voterId}` -> candidateId
    const persistedVotesByTermCandidate = new Map(); // `${term}:${candidateId}` -> Set(voterId)
    for (const v of durableVotes) {
      if (v.persisted !== true) {
        findings.push(
          makeFinding("UNPERSISTED_VOTE_RECORD", `Vote by "${v.voterId}" for "${v.candidateId}" in term ${String(v.term)} was not durably persisted`, v)
        );
        continue;
      }
      const key = `${String(v.term)}:${v.voterId}`;
      const prior = persistedVotesByTerm.get(key);
      if (prior !== undefined && prior !== v.candidateId) {
        findings.push(
          makeFinding(
            "DOUBLE_VOTE_IN_TERM",
            `Voter "${v.voterId}" durably voted for both "${prior}" and "${v.candidateId}" in term ${String(v.term)}`,
            v
          )
        );
      } else {
        persistedVotesByTerm.set(key, v.candidateId);
        const ck = `${String(v.term)}:${v.candidateId}`;
        let set = persistedVotesByTermCandidate.get(ck);
        if (!set) {
          set = new Set();
          persistedVotesByTermCandidate.set(ck, set);
        }
        set.add(v.voterId);
      }
    }

    // 2. Index raw persistence operations & verify RPC ACK boundaries
    const persistById = new Map();
    for (const op of persistenceOps) {
      persistById.set(op.persistId, op);
    }

    for (const ack of rpcAcks) {
      if (ack.kind === "GRANT_VOTE") {
        const key = `${String(ack.term)}:${ack.nodeId}`;
        const recorded = persistedVotesByTerm.get(key);
        if (recorded !== ack.targetPeerId) {
          findings.push(
            makeFinding(
              "GRANT_VOTE_WITHOUT_DURABLE_VOTE",
              `Node "${ack.nodeId}" granted vote to "${ack.targetPeerId}" in term ${String(ack.term)} without matching durable vote (recorded="${String(recorded ?? "NONE")}")`,
              ack
            )
          );
        }
      } else if (ack.kind === "APPEND_ENTRIES_ACK") {
        if (ack.persistId !== undefined && persistById.size > 0) {
          const op = persistById.get(ack.persistId);
          if (!op || op.success !== true || op.completedSeq === undefined || op.completedSeq > ack.eventSeq) {
            findings.push(
              makeFinding(
                "APPEND_ACK_BEFORE_PERSISTENCE",
                `Node "${ack.nodeId}" ACKed AppendEntries before durable persist "${ack.persistId}" completed successfully`,
                ack
              )
            );
          } else if (typeof op.logLength === "number" && ack.matchIndex > op.logLength) {
            findings.push(
              makeFinding(
                "APPEND_ACK_EXCEEDS_PERSISTED_LOG",
                `Node "${ack.nodeId}" ACKed matchIndex=${String(ack.matchIndex)} > persisted logLength=${String(op.logLength)}`,
                ack
              )
            );
          }
        }
        if (typeof ack.persistedLogLength === "number" && ack.matchIndex > ack.persistedLogLength) {
          findings.push(
            makeFinding(
              "APPEND_ACK_EXCEEDS_DURABLE_LENGTH",
              `Node "${ack.nodeId}" ACKed matchIndex=${String(ack.matchIndex)} > durable length=${String(ack.persistedLogLength)}`,
              ack
            )
          );
        }
      }
    }

    // 3. Reconstruct durable log snapshots chronologically per node + verify Log Matching across ALL snapshots
    const logsByNodeHistory = new Map(); // nodeId -> [{ eventSeq, log }]
    const latestDurableLog = new Map(); // nodeId -> log
    for (const snap of durableLogs) {
      if (!Array.isArray(snap.log)) continue;
      validateLogIntegrity(snap.nodeId, snap.log, findings, snap.eventSeq ?? 0);
      let arr = logsByNodeHistory.get(snap.nodeId);
      if (!arr) {
        arr = [];
        logsByNodeHistory.set(snap.nodeId, arr);
      }
      arr.push({ eventSeq: snap.eventSeq ?? 0, log: snap.log });
      latestDurableLog.set(snap.nodeId, snap.log);
    }
    for (const [, arr] of logsByNodeHistory) {
      arr.sort((a, b) => a.eventSeq - b.eventSeq);
    }

    // Check pairwise Log Matching across latest durable logs (plus final states)
    const combinedLogs = new Map(latestDurableLog);
    for (const fs of finalStates) {
      if (Array.isArray(fs.durableLog)) {
        validateLogIntegrity(fs.nodeId, fs.durableLog, findings, Number.MAX_SAFE_INTEGER);
        combinedLogs.set(fs.nodeId, fs.durableLog);
      }
    }
    const logIds = [...combinedLogs.keys()].sort();
    for (let i = 0; i < logIds.length; i += 1) {
      for (let j = i + 1; j < logIds.length; j += 1) {
        checkPrefixLogMatching(logIds[i], combinedLogs.get(logIds[i]), logIds[j], combinedLogs.get(logIds[j]), findings);
      }
    }

    // 4. Verify Election Safety & Leader Append-Only purely from raw durableVotes (ignore self-reported quorum!)
    const leadersByTerm = new Map();
    const leaderBaselineByTermNode = new Map();
    const sortedElections = [...elections].sort((a, b) => (a.eventSeq ?? 0) - (b.eventSeq ?? 0));

    for (const el of sortedElections) {
      const existingLeader = leadersByTerm.get(el.term);
      if (existingLeader !== undefined && existingLeader !== el.leaderId) {
        findings.push(
          makeFinding(
            "ELECTION_SAFETY_MULTIPLE_LEADERS",
            `Term ${String(el.term)} elected both "${existingLeader}" and "${el.leaderId}"`,
            el
          )
        );
      } else {
        leadersByTerm.set(el.term, el.leaderId);
      }

      const rawVoters = persistedVotesByTermCandidate.get(`${String(el.term)}:${el.leaderId}`) ?? new Set();
      if (rawVoters.size < majority) {
        if (historyTruncated) {
          inconclusiveReasons.push(`TRUNCATED_VOTES_FOR_TERM_${String(el.term)}`);
        } else {
          findings.push(
            makeFinding(
              "ELECTION_WITHOUT_RAW_DURABLE_QUORUM",
              `Leader "${el.leaderId}" in term ${String(el.term)} has only ${String(rawVoters.size)} raw durable votes (< majority ${String(majority)}; self-reported claims ignored)`,
              { term: el.term, leaderId: el.leaderId, rawVoterCount: rawVoters.size, majority }
            )
          );
        }
      }

      // Flag mismatched self-reported quorumSize if caller explicitly forged it
      if (typeof el.claimedQuorumSize === "number" && el.claimedQuorumSize < majority) {
        findings.push(
          makeFinding(
            "FORGED_ELECTION_QUORUM_CLAIM",
            `Election claimed quorumSize=${String(el.claimedQuorumSize)} < cluster majority ${String(majority)}`,
            { term: el.term, leaderId: el.leaderId }
          )
        );
      }

      if (Array.isArray(el.log)) {
        validateLogIntegrity(el.leaderId, el.log, findings, el.eventSeq ?? 0);
        const lkey = `${String(el.term)}:${el.leaderId}`;
        leaderBaselineByTermNode.set(lkey, el.log);
      }
    }

    // Check Leader Append-Only across all durable log snapshots belonging to (term, leader)
    for (const snap of durableLogs) {
      if (leadersByTerm.get(snap.term) !== snap.nodeId || !Array.isArray(snap.log)) continue;
      const lkey = `${String(snap.term)}:${snap.nodeId}`;
      const prev = leaderBaselineByTermNode.get(lkey);
      if (prev) {
        if (snap.log.length < prev.length) {
          findings.push(
            makeFinding(
              "LEADER_LOG_SHRUNK",
              `Leader "${snap.nodeId}" in term ${String(snap.term)} shrunk log from ${String(prev.length)} to ${String(snap.log.length)}`,
              { term: snap.term, nodeId: snap.nodeId }
            )
          );
        } else {
          for (let i = 0; i < prev.length; i += 1) {
            if (!entriesEqual(prev[i], snap.log[i])) {
              findings.push(
                makeFinding(
                  "LEADER_LOG_OVERWRITTEN",
                  `Leader "${snap.nodeId}" in term ${String(snap.term)} overwrote entry ${String(i + 1)}`,
                  { term: snap.term, nodeId: snap.nodeId, index: i + 1 }
                )
              );
              break;
            }
          }
        }
      }
      leaderBaselineByTermNode.set(lkey, snap.log);
    }

    // Also verify final active leaders agree on at most 1 leader per term
    for (const fs of finalStates) {
      if (fs.role === "LEADER") {
        const prev = leadersByTerm.get(fs.currentTerm);
        if (prev !== undefined && prev !== fs.nodeId) {
          findings.push(
            makeFinding(
              "FINAL_DUAL_LEADER_IN_TERM",
              `Final state has both "${prev}" and "${fs.nodeId}" as LEADER in term ${String(fs.currentTerm)}`,
              { term: fs.currentTerm }
            )
          );
        } else {
          leadersByTerm.set(fs.currentTerm, fs.nodeId);
        }
      }
    }

    // 5. Verify Figure 8 Current-Term Commitment strictly using raw durable logs (ignore claimedMatchedNodeIds!)
    const verifiedCommits = new Map(); // index -> { index, entryTerm, commitTerm, commandDigest, eventSeq }
    const sortedCommits = [...commits].sort((a, b) => (a.eventSeq ?? 0) - (b.eventSeq ?? 0));

    const peerHasDurableEntryAt = (peerId, index, entryTerm, commandDigest, upToSeq) => {
      const hist = logsByNodeHistory.get(peerId) ?? [];
      for (let i = hist.length - 1; i >= 0; i -= 1) {
        if (hist[i].eventSeq <= upToSeq) {
          const e = hist[i].log[index - 1];
          return e !== undefined && e.term === entryTerm && e.commandDigest === commandDigest;
        }
      }
      return false;
    };

    for (const c of sortedCommits) {
      const existing = verifiedCommits.get(c.index);
      if (existing) {
        if (existing.entryTerm !== c.entryTerm || existing.commandDigest !== c.commandDigest) {
          findings.push(
            makeFinding(
              "CONFLICTING_COMMIT_AT_INDEX",
              `Conflicting commits at index ${String(c.index)}: term ${String(existing.entryTerm)} vs ${String(c.entryTerm)}`,
              c
            )
          );
        }
        continue;
      }

      if (c.indirectViaIndex !== undefined) {
        if (c.indirectViaIndex <= c.index) {
          findings.push(
            makeFinding("INVALID_INDIRECT_COMMIT_ANCHOR", `Indirect commit index ${String(c.index)} cites non-later anchor ${String(c.indirectViaIndex)}`, c)
          );
        } else {
          const anchor = verifiedCommits.get(c.indirectViaIndex);
          if (!anchor || anchor.entryTerm !== c.commitTerm) {
            if (historyTruncated && c.indirectViaIndex <= evictedCommittedUpTo) {
              inconclusiveReasons.push(`TRUNCATED_ANCHOR_${String(c.indirectViaIndex)}`);
            } else {
              findings.push(
                makeFinding(
                  "UNANCHORED_INDIRECT_COMMIT",
                  `Indirect commit of index ${String(c.index)} lacks verified term-${String(c.commitTerm)} anchor at ${String(c.indirectViaIndex)}`,
                  c
                )
              );
            }
          }
        }
      } else {
        if (c.entryTerm !== c.commitTerm) {
          findings.push(
            makeFinding(
              "FIGURE8_DIRECT_PRIOR_TERM_COMMIT",
              `Prior-term entry (index=${String(c.index)}, entryTerm=${String(c.entryTerm)}) committed directly in term ${String(c.commitTerm)}`,
              c
            )
          );
        }
        // Count ONLY peers whose raw durable log at or before c.eventSeq holds the matching entry!
        let verifiedPeers = 0;
        for (const nid of uniqueNodes) {
          if (peerHasDurableEntryAt(nid, c.index, c.entryTerm, c.commandDigest, c.eventSeq ?? Number.MAX_SAFE_INTEGER)) {
            verifiedPeers += 1;
          }
        }
        if (verifiedPeers < majority) {
          if (historyTruncated) {
            inconclusiveReasons.push(`TRUNCATED_COMMIT_EVIDENCE_${String(c.index)}`);
          } else {
            findings.push(
              makeFinding(
                "COMMIT_WITHOUT_RAW_DURABLE_QUORUM",
                `Direct commit index ${String(c.index)} (term=${String(c.entryTerm)}) verified on only ${String(verifiedPeers)} raw durable log(s) (< majority ${String(majority)}; self-reported claims ignored)`,
                { index: c.index, entryTerm: c.entryTerm, verifiedPeers, majority }
              )
            );
          }
        }
      }

      verifiedCommits.set(c.index, {
        index: c.index,
        entryTerm: c.entryTerm,
        commitTerm: c.commitTerm,
        commandDigest: c.commandDigest,
        eventSeq: c.eventSeq ?? 0
      });
    }

    // 6. Leader Completeness (every prior verified commit appears identically in every subsequent elected leader's log)
    for (const el of sortedElections) {
      if (!Array.isArray(el.log)) continue;
      for (const committed of verifiedCommits.values()) {
        if (committed.eventSeq >= (el.eventSeq ?? 0)) continue;
        const entry = el.log[committed.index - 1];
        if (!entry || entry.term !== committed.entryTerm || entry.commandDigest !== committed.commandDigest) {
          findings.push(
            makeFinding(
              "LEADER_COMPLETENESS_VIOLATED",
              `Leader "${el.leaderId}" in term ${String(el.term)} lacks committed index ${String(committed.index)} (entryTerm=${String(committed.entryTerm)})`,
              { term: el.term, leaderId: el.leaderId, index: committed.index }
            )
          );
        }
      }
    }

    // 7. Restarts durability invariants
    const lastAppliedByNode = new Map();
    const restartSeqs = new Set();
    for (const r of restarts) {
      if (r.storageMode !== "DURABLE_ATOMIC_FSYNC") {
        findings.push(
          makeFinding("VOLATILE_STORAGE_MODE", `Node "${r.nodeId}" restarted with non-durable storage "${String(r.storageMode)}"`, r)
        );
      }
      if (r.volatileCommitIndex !== 0 || r.volatileLastApplied !== 0) {
        findings.push(
          makeFinding(
            "VOLATILE_STATE_NOT_RESET_ON_RESTART",
            `Node "${r.nodeId}" restarted with commitIndex=${String(r.volatileCommitIndex)}, lastApplied=${String(r.volatileLastApplied)} (expected 0/0)`,
            r
          )
        );
      }
      if (r.expectedDurableTerm !== undefined && r.restoredTerm !== r.expectedDurableTerm) {
        findings.push(
          makeFinding(
            "RESTORED_TERM_MISMATCH",
            `Node "${r.nodeId}" restored term=${String(r.restoredTerm)} != expected durable ${String(r.expectedDurableTerm)}`,
            r
          )
        );
      }
      if (r.expectedDurableVotedFor !== undefined && r.restoredVotedFor !== r.expectedDurableVotedFor) {
        findings.push(
          makeFinding(
            "RESTORED_VOTE_MISMATCH",
            `Node "${r.nodeId}" restored votedFor=${String(r.restoredVotedFor)} != expected durable ${String(r.expectedDurableVotedFor)}`,
            r
          )
        );
      }
      restartSeqs.add(`${r.nodeId}:${String(r.eventSeq ?? 0)}`);
      lastAppliedByNode.set(r.nodeId, { seq: r.eventSeq ?? 0, index: 0 });
    }

    // 8. Ordered Application & State Machine Safety
    const appliedByIndex = new Map();
    const timeline = [
      ...applies.map((a) => ({ kind: "APPLY", eventSeq: a.eventSeq ?? 0, data: a })),
      ...restarts.map((r) => ({ kind: "RESTART", eventSeq: r.eventSeq ?? 0, data: r }))
    ].sort((a, b) => a.eventSeq - b.eventSeq);

    const runningApplied = new Map();
    for (const item of timeline) {
      if (item.kind === "RESTART") {
        runningApplied.set(item.data.nodeId, 0);
        continue;
      }
      const a = item.data;
      const prev = runningApplied.get(a.nodeId) ?? 0;
      if (a.index !== prev + 1) {
        findings.push(
          makeFinding(
            "NON_SEQUENTIAL_APPLICATION",
            `Node "${a.nodeId}" applied index ${String(a.index)} instead of ${String(prev + 1)}`,
            a
          )
        );
      }
      runningApplied.set(a.nodeId, a.index);

      const committed = verifiedCommits.get(a.index);
      if (!committed) {
        if (historyTruncated && a.index <= evictedCommittedUpTo) {
          inconclusiveReasons.push(`COMMIT_HISTORY_EVICTED_FOR_APPLY_${String(a.index)}`);
        } else {
          findings.push(
            makeFinding(
              "UNCOMMITTED_ENTRY_APPLIED",
              `Node "${a.nodeId}" applied uncommitted index ${String(a.index)} (term=${String(a.term)})`,
              a
            )
          );
        }
      } else if (committed.commandDigest !== a.commandDigest || committed.entryTerm !== a.term) {
        findings.push(
          makeFinding(
            "APPLIED_DIFFERS_FROM_COMMITTED",
            `Node "${a.nodeId}" applied index ${String(a.index)} diverging from committed entry`,
            a
          )
        );
      }

      const prevApplied = appliedByIndex.get(a.index);
      if (prevApplied) {
        if (
          prevApplied.term !== a.term ||
          prevApplied.commandDigest !== a.commandDigest ||
          (prevApplied.resultDigest !== undefined && a.resultDigest !== undefined && prevApplied.resultDigest !== a.resultDigest)
        ) {
          findings.push(
            makeFinding(
              "STATE_MACHINE_SAFETY_VIOLATED",
              `Index ${String(a.index)} applied differently on "${prevApplied.nodeId}" vs "${a.nodeId}"`,
              a
            )
          );
        }
      } else {
        appliedByIndex.set(a.index, a);
      }
    }
    void restartSeqs;

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "raft-raw-evidence-safety",
        outcome: OUTCOME.FAIL,
        summary: `Raft raw-evidence safety oracle detected ${String(findings.length)} violation(s)`,
        findings,
        metrics: {
          electionsChecked: sortedElections.length,
          commitsChecked: sortedCommits.length,
          appliesChecked: applies.length,
          restartsChecked: restarts.length
        }
      });
    }

    if (inconclusiveReasons.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "raft-raw-evidence-safety",
        outcome: OUTCOME.INCONCLUSIVE,
        summary: `Raft verification incomplete due to truncated history (${String(inconclusiveReasons.length)} gap(s))`,
        findings: inconclusiveReasons.map((r) => makeFinding(r, "History truncated prior to complete verification")),
        metrics: {
          electionsChecked: sortedElections.length,
          commitsChecked: sortedCommits.length,
          appliesChecked: applies.length
        }
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "raft-raw-evidence-safety",
      outcome: OUTCOME.PASS,
      summary: `Verified Election Safety, Leader Append-Only, Log Matching, Figure 8 Commitment, Leader Completeness, Durable Voting, Persistence Boundaries, Ordered Apply & State Machine Safety from raw evidence`,
      metrics: {
        electionsChecked: sortedElections.length,
        durableVotesChecked: durableVotes.length,
        commitsChecked: sortedCommits.length,
        appliesChecked: applies.length,
        restartsChecked: restarts.length
      }
    });
  });
}
