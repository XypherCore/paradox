export interface ProtocolModelDoc {
  readonly kind: "replicated_primary" | "replicated_replica" | "consistency_models";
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
  }
] as const;
