export interface ProtocolModelDoc {
  readonly kind:
    | "replicated_primary"
    | "replicated_replica"
    | "consistency_models"
    | "raft_node"
    | "raft_consensus";
  readonly title: string;
  readonly summary: string;
  readonly whatIsModeled: readonly string[];
  readonly intentionalAbstractions: readonly string[];
  readonly failureSemantics: readonly string[];
  readonly safetyProperties: readonly string[];
  readonly livenessConditions: readonly string[];
  readonly counterexamples: readonly string[];
  readonly authoritativeCitations: readonly string[];
}

export const PROTOCOL_MODEL_DOCS: readonly ProtocolModelDoc[] = [
  {
    kind: "replicated_primary",
    title: "Replicated Primary (Single-Leader Log)",
    summary:
      "Abstract fixed-primary replicated KV store assigning monotonic (epoch, lsn) identities and replicating ordered log batches over BidirectionalNetworkLink channels.",
    whatIsModeled: [
      "Strict monotonic (epoch, lsn) log ordering with non-reuse across crash recovery epochs",
      "Validated ASYNC (LEADER_ONLY), SEMI_SYNC (SYNC_QUORUM), and SYNC_ALL write ack policies",
      "Distinct standby acknowledgment stages: LOG_RECEIVED vs APPLIED vs DURABLE_WAL / VOLATILE_TAIL_LOSS",
      "Uncertain Option A write timeout (RETURN_TIMEOUT_KEEP_LOCAL): retains local application without synthetic rollback",
      "Per-replica progress tracking (lastReceivedLsn, lastAppliedLsn, lastDurableLsn, lagEntries) and bounded batch catch-up"
    ],
    intentionalAbstractions: [
      "Does NOT model Raft/Paxos leader election, automated replica promotion, or multi-primary conflict resolution (consensus deferred to v0.5.0)",
      "Does NOT model physical B-trees, MVCC lock tables, SQL parsers, or commercial DBMS internals (PostgreSQL/MySQL/DynamoDB)",
      "Rejects recovery configurations requiring consensus failover (such as VOLATILE_TAIL_LOSS under synchronous ack guarantees)"
    ],
    failureSemantics: [
      "NODE_CRASH clears volatile client queues; VOLATILE_TAIL_LOSS truncates un-flushed entries above durableFlushedLsn, causing ACKED_WRITE_LOST on async acks",
      "NODE_RECOVER increments epoch cleanly, rejects stale pre-crash epoch packets, and reconciles divergent replica tails",
      "writeAckTimeoutMs expiration emits REPL_WRITE_ACK_TIMEOUT_UNCERTAIN while preserving locally applied state"
    ],
    safetyProperties: [
      "No two distinct writes ever share the same (epoch, lsn) identity across epochs",
      "Stale-epoch ACKs and NACKs from pre-recovery epochs are fenced cleanly and never advance replica progress"
    ],
    livenessConditions: [
      "Under HEALTHY links and healthy replicas above required quorum, writes complete and all lagging replicas catch up in finite virtual time"
    ],
    counterexamples: [
      "PostgreSQL synchronous_commit timeout counterexample: writeAckTimeoutMs expires on partition while write remains locally committed on Primary",
      "SYNC_ALL + standbyAckStage=LOG_RECEIVED returns sync ack before standby applies entry into readable KV, causing non-linearizable replica reads",
      "ASYNC + VOLATILE_TAIL_LOSS crashes permanently lose acknowledged writes (ACKED_WRITE_LOST)"
    ],
    authoritativeCitations: [
      "Kleppmann, Designing Data-Intensive Applications (DDIA), Ch. 5: Replication",
      "Viotti & Vukolic, Consistency in Non-Transactional Distributed Storage Systems (ACM CSUR 2016)",
      "PostgreSQL Documentation: synchronous_commit and Streaming Replication Guarantees"
    ]
  },
  {
    kind: "replicated_replica",
    title: "Replicated Read Replica",
    summary:
      "Standby replica maintaining contiguous log append (receivedLsn) separate from asynchronous applier progress (appliedLsn -> readable KV).",
    whatIsModeled: [
      "Explicit separation of LOG_RECEIVED buffered state from KV APPLIED state via applyLatencyMs + jitter",
      "Duplicate delivery idempotency (duplicateEntriesIgnored) and bounded out-of-order buffering with REPL_NACK_GAP back-pressure",
      "Epoch-fenced tail reconciliation truncating divergent uncommitted old-epoch suffixes on fixed-leader recovery",
      "PERSISTENT_KV vs VOLATILE_RESET crash persistence modes",
      "Configurable consistency enforcement: SERVE_ANYWAY, FAIL_UNMET_503, WAIT_FOR_LSN, and FORWARD_TO_PRIMARY"
    ],
    intentionalAbstractions: [
      "Cannot self-promote to Primary upon primary crash or partition (no split-brain election before v0.5.0)",
      "Read-only replica: rejects client WRITE traffic deterministically (READ_ONLY_REPLICA)"
    ],
    failureSemantics: [
      "Stale-epoch REPL_APPEND_REQ frames are dropped with REPL_STALE_MESSAGE_REJECTED",
      "When preserveFifoOrder=false and gaps arrive, entries buffer up to maxOutOfOrderBuffer and emit REPL_NACK_GAP",
      "WAIT_FOR_LSN waiters exceeding waitForLsnTimeoutMs fail with CONSISTENCY_WAIT_TIMEOUT_503"
    ],
    safetyProperties: [
      "Consistent Prefix: entries apply strictly contiguously (appliedLsn advances +1 per step without gaps)",
      "KV state always equals deterministic replay of reconciled prefix [1..appliedLsn]"
    ],
    livenessConditions: [
      "Once missing gap entries arrive over healthy links, buffered out-of-order entries drain and consistency waiters unblock"
    ],
    counterexamples: [
      "Out-of-order network delivery without gap buffering stalls replication unless NACK/buffer reconciliation heals gaps",
      "Partitioned replica with WAIT_FOR_LSN blocks read availability until waitForLsnTimeoutMs expires"
    ],
    authoritativeCitations: [
      "Doug Terry, Replicated Data Consistency Explained Through Baseball (CACM 2013)",
      "Viotti & Vukolic (2016) — Session Guarantees & Prefix Consistency"
    ]
  },
  {
    kind: "consistency_models",
    title: "Consistency Guarantees & Concurrent Session Semantics",
    summary:
      "Separates expected stale reads (EVENTUAL), observed weak-mode session anomalies, and hard enforced guarantee violations without claiming consensus linearizability.",
    whatIsModeled: [
      "EVENTUAL: permits stale reads (expectedStaleReads) and weak-mode RYW/MR anomalies while enforcing Consistent Prefix",
      "MONOTONIC_READS: enforces session read high-water mark (minReadEpoch, minReadLsn) across replicas",
      "READ_YOUR_WRITES: enforces session acknowledged write high-water mark (minWriteEpoch, minWriteLsn)",
      "PRIMARY_LOCAL_READ: routes/forwards reads strictly to healthy fixed Primary within current epoch (explicitly NOT consensus linearizability across crashes)"
    ],
    intentionalAbstractions: [
      "Concurrent overlapping same-session requests capture dispatch-time high-water marks (prior completed operations strictly precede new dispatches); overlapping concurrent reads are not serialized against uncompleted siblings",
      "No linearizable quorum reads across primary failovers until Raft/Paxos consensus arrives in v0.5.0"
    ],
    failureSemantics: [
      "Under SERVE_ANYWAY on lagging replicas, enforced MONOTONIC_READS / READ_YOUR_WRITES / PRIMARY_LOCAL_READ record explicit invariant violations",
      "Under FAIL_UNMET_503 / WAIT_FOR_LSN / FORWARD_TO_PRIMARY, safety guarantees preserve 0 enforced violations at latency or availability cost"
    ],
    safetyProperties: [
      "Enforced session guarantees catch any violation against dispatch-time monotonic read/write watermarks",
      "Clear taxonomy prevents misclassifying normal EVENTUAL lag reads as safety bugs"
    ],
    livenessConditions: [
      "Under connected Primary + replicas, monotonic and RYW reads succeed with bounded wait or primary forwarding"
    ],
    counterexamples: [
      "Read-Your-Writes alone does not guarantee Monotonic Reads across concurrent writers on different sessions",
      "Uncertain write timeout (RETURN_TIMEOUT_KEEP_LOCAL) applies locally on Primary without advancing client ack watermark"
    ],
    authoritativeCitations: [
      "Herlihy & Wing, Linearizability: A Correctness Condition for Concurrent Objects (ACM TOPLAS 1990)",
      "Terry et al., Session Guarantees for Weakly Consistent Replicated Data (PDIS 1994)",
      "Viotti & Vukolic (ACM CSUR 2016)"
    ]
  },
  {
    kind: "raft_node",
    title: "Raft Consensus Node (Fixed Membership)",
    summary:
      "Canonical Ongaro/Ousterhout Figure 2 Raft node communicating strictly over BidirectionalNetworkLink edges with serialized DURABLE_ATOMIC_FSYNC persistence.",
    whatIsModeled: [
      "Follower, Candidate, and Leader state transitions over discrete virtual microseconds (currentTerm, votedFor, log[], commitIndex, lastApplied)",
      "Serialized single-flight DURABLE_ATOMIC_FSYNC persistence queue coupled to DiskIoFaultModel (VOTE, TERM_FENCE, LOG_APPEND, LOG_TRUNCATE_APPEND)",
      "Deterministic Sfc32Prng randomized election timeouts scheduled on component LocalClockModel (CLOCK_SKEW rescheduling without wall-clock dependence)",
      "RequestVote log freshness checks (Ongaro section 5.4.1) and unique-voter majority elections for fixed odd clusters of sizes 3, 5, or 7",
      "AppendEntries replication in <=64-entry slices, fast conflictTerm/conflictIndex backtracking, matchedThrough follower commit bound, and Figure 8 current-term commit barrier"
    ],
    intentionalAbstractions: [
      "Fixed static membership ({3, 5, 7}) only: dynamic membership changes, joint consensus, Pre-Vote, and log-compaction snapshots remain excluded",
      "Volatile consensus persistence is prohibited (DURABLE_ATOMIC_FSYNC required by v0.5.0 normative specification)",
      "No Byzantine/equivocation adversaries; crash-stop and crash-recovery with DiskIoFaultModel stable storage assumed"
    ],
    failureSemantics: [
      "DISK_FAILURE rejects un-persisted vote grants/appends/commits and rolls back un-flushed volatile state cleanly (DISK_ABORTED)",
      "NODE_CRASH resets volatile role=FOLLOWER, commitIndex=0, lastApplied=0 and increments crashGeneration to fence obsolete persistence continuations",
      "Timeout on client request triggers TIMED_OUT_UNCERTAIN: entry remains eligible to commit on quorum rather than synthetically rolling back"
    ],
    safetyProperties: [
      "Election Safety: at most one leader acquires leadership per cluster/branch term",
      "Leader Append-Only, Log Matching, Leader Completeness, and State Machine Safety",
      "Follower Commit Safety: commitIndex bounded strictly by min(leaderCommit, prevLogIndex + entries.length)"
    ],
    livenessConditions: [
      "After network partitions heal cleanly to a healthy connected majority quorum with election timeouts exceeding RTT + disk flush delay, one unique leader elects and restores commit progress in finite bounded virtual time"
    ],
    counterexamples: [
      "Ongaro Figure 8: committing an old-term log entry merely by replication count risks overwrite unless gated on a current-term quorum entry",
      "Unsafe follower commit using local lastLogIndex instead of matchedThrough can commit diverging tail entries prior to truncation"
    ],
    authoritativeCitations: [
      "Ongaro & Ousterhout, In Search of an Understandable Consensus Algorithm (USENIX ATC 2014)",
      "Ongaro, Consensus: Bridging Theory and Practice (PhD Thesis / raft.tla)"
    ]
  },
  {
    kind: "raft_consensus",
    title: "Raft Reads, Verification & Cluster Invariants",
    summary:
      "Separates logged consensus reads (READ_AS_LOG_ENTRY) from explicitly non-linearizable local reads (STALE_LOCAL_READ) and verifies live runs via cluster/branch-scoped invariant ledgers.",
    whatIsModeled: [
      "READ_AS_LOG_ENTRY appends a READ command into the Raft log and executes in deterministic log order once committed on majority quorum",
      "STALE_LOCAL_READ responds from local KV immediately for latency/isolation contrast without linearizability guarantees",
      "Clients and ApplicationServers route redirects deterministically using leaderIdHint carried in REJECTED_NOT_LEADER envelopes",
      "RaftInvariantMonitor audits all 5 Ongaro invariants plus PersistenceBoundary and FollowerCommitSafety per (clusterId, branchId), surviving snapshots and branch forks"
    ],
    intentionalAbstractions: [
      "ReadIndex heartbeats and clock-based Lease Reads are explicitly deferred/prohibited in v0.5.0",
      "Cluster invariant ledger reports incompleteEvidence explicitly if inspection caps or fork gaps occur; Studio never hides split/stale leaders behind a fake global leader pill"
    ],
    failureSemantics: [
      "Minority partitions cycle terms cleanly without committing entries; lower-term partitioned leaders remain observable as stale leaders alongside higher-term leaders until messages fence them",
      "Attempts to attach or mutate into READ_INDEX or LEASE_READ reject cleanly with UNSUPPORTED_CONSENSUS_READ_POLICY"
    ],
    safetyProperties: [
      "Ordered READ_AS_LOG_ENTRY commands execute at their committed log index on the leader KV state machine after prior writes",
      "Bounded state exploration exercises genuine RaftNodeComponent transitions within declared finite bounds and never substitutes for complete infinite-state proof"
    ],
    livenessConditions: [
      "Bounded consensus runs require finite termination.maxVirtualTimeMs because recurring election and heartbeat timers keep the kernel queue non-empty"
    ],
    counterexamples: [
      "Serving STALE_LOCAL_READ from a partitioned or lagging leader returns stale or divergent values while minority writes fail to commit",
      "Clock-based leases break safety under CLOCK_SKEW and are excluded by design"
    ],
    authoritativeCitations: [
      "Ongaro & Ousterhout (USENIX ATC 2014) — Section 8: Client Interaction",
      "Kleppmann, Designing Data-Intensive Applications (DDIA), Ch. 9: Consistency and Consensus"
    ]
  }
] as const;
