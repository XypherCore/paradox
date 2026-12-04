# PARADOX `v0.3.0` — Primary-Replica Replication & Consistency Specification (`@paradox/protocols`)

**Last Updated:** 2026-12-03  
**Applies To:** `v0.3.0` — Replication (`release/v0.3.0`)  
**Owner Package:** `@paradox/protocols` (Layer 3: `@paradox/core`, `@paradox/faults`, `@paradox/trace`, `@paradox/metrics`, `@paradox/components`)  
**Disclaimer:** PARADOX implements explicit, deterministic **abstract simulation models** of single-leader primary-replica logs and session consistency guarantees. It does **not** emulate PostgreSQL WAL/xmin, MySQL binlog/GTID, MongoDB oplog/majority writeConcern, or DynamoDB storage engines, and **explicitly does not guarantee linearizability** even under `SYNC_ALL`.

---

## 1. Topology & Data Model

### 1.1 Fixed-Primary Topology (`FIXED_LEADER_LOG_RECONCILE`)
- A replicated group comprises one `replicated_primary` node (`primaryId`) and zero or more `replicated_replica` nodes (`replicaIds[]`), connected by explicit `BidirectionalNetworkLink` components.
- Replication traffic (`REPL_APPEND`, `REPL_APPEND_ACK`, `REPL_NACK_GAP`, `REPL_READ_FORWARD`, `REPL_READ_FORWARD_RESPONSE`) traverses those bidirectional links cleanly, inheriting real forward/reverse link delays, seeded jitter, `packetLossRate`, `preserveFifoOrder`, and directional disconnections (`BOTH | FORWARD | REVERSE`).
- Only `fixed` primary log reconciliation is supported in `v0.3.0`: automated standby promotion and split-brain failover require distributed consensus and remain deferred to `v0.5.0` (rejected cleanly with `CONSENSUS_REQUIRED_FOR_RECOVERY`).

### 1.2 Versioned Key-Value State & Log Identity `(epoch, lsn)`
- Keys live in an explicit bounded keyspace (`k0 .. k{keySpaceSize-1}`).
- Each write committed on the Primary receives a strictly monotonic tuple `(epoch, lsn)` paired with a key version counter:
  - `epoch` (`>= 1`) increments monotonically whenever the Primary recovers from `NODE_CRASH`.
  - `lsn` starts monotonically across durable state; a log identity `(epoch, lsn)` is **never reused for a conflicting value**.
- Each log entry explicitly distinguishes:
  - `primaryDurableAtWrite`: whether persistence was durable immediately at local commit (`DURABLE_WAL`) or buffered in volatile tail (`VOLATILE_TAIL_LOSS`).
  - `durableOnPrimaryNow`: updated to `true` when periodic `walFlushIntervalMs` flushes pending volatile tail entries.

### 1.3 App Server Read-Write Routing (`AppReadRoutingPolicy`)
When configured with `downstreamWriteTargetId` and `downstreamReadTargets[]`:
- **`WRITE`** operations always route to `downstreamWriteTargetId` (validated as `replicated_primary` or `database`; writes routed directly to a `replicated_replica` fail cleanly with `READ_ONLY_REPLICA`).
- **`READ`** operations route according to `readRoutingPolicy`:
  - `PRIMARY_ONLY`
  - `REPLICAS_ROUND_ROBIN`
  - `PRIMARY_AND_REPLICAS_RR`
  - `SESSION_STICKY_REPLICA`

---

## 2. Write Lifecycle, Replication Modes & Ack Policies

Every accepted `WRITE` transitions cleanly through four observable stages:
1. **Accepted:** Admitted by Primary concurrency pool/FIFO queue (or rejected `DB_SATURATED_503` / `REPL_LOG_LIMIT_EXCEEDED`).
2. **Applied Locally:** Assigned `(epoch, lsn)` in `log[]` and written to Primary's live `kv` map (`REPL_WRITE_APPLIED_LOCAL`). Under `DURABLE_WAL`, durable immediately; under `VOLATILE_TAIL_LOSS`, held in volatile memory until periodic `walFlushIntervalMs` flush (`REPL_PRIMARY_WAL_FLUSHED`).
3. **Replicated:** Primary schedules outbound `REPL_APPEND` frames (subject to `replicationDelayMs`, `replicationBatchSize`, and periodic `catchupIntervalMs`) across real `BidirectionalNetworkLink`s to each replica.
4. **Acknowledged (`StandbyAckStage` + `WriteAckPolicy`):**
   - `StandbyAckStage = "LOG_RECEIVED"` acknowledges as soon as replica validates and buffers the contiguous prefix; `"APPLIED"` waits until the replica executes `applyLatencyMs` and updates its materialized KV table.
   - `WriteAckPolicy`:
     - `LEADER_ONLY` (`ASYNC` only): Responds immediately after Primary local application.
     - `SYNC_QUORUM` (`SEMI_SYNC` only): Waits until `requiredSyncReplicas` (`>= 1`) standbys acknowledge matching `(epoch, lsn)` and stage.
     - `SYNC_ALL` (`SYNC_ALL` only): Waits until all `replicaIds.length` standbys acknowledge.

### 2.1 Valid vs. Rejected Combinations (`validateReplicationPolicyConfig`)
| `replicationMode` | Allowed `writeAckPolicy` | Allowed `crashDurabilityMode` | Rejected Examples |
| :--- | :--- | :--- | :--- |
| `ASYNC` | `LEADER_ONLY` (`requiredSyncReplicas = 0`) | `DURABLE_WAL` or `VOLATILE_TAIL_LOSS` | `ASYNC` + `SYNC_QUORUM`, `ASYNC` + `SYNC_ALL` |
| `SEMI_SYNC` | `SYNC_QUORUM` (`1 <= requiredSyncReplicas <= N`) | `DURABLE_WAL` | `SEMI_SYNC` + `VOLATILE_TAIL_LOSS` (`CONSENSUS_REQUIRED_FOR_RECOVERY`) |
| `SYNC_ALL` | `SYNC_ALL` (`requiredSyncReplicas == N`) | `DURABLE_WAL` | `SYNC_ALL` + `LEADER_ONLY`, `SYNC_ALL` + `VOLATILE_TAIL_LOSS` |

### 2.2 Timeout & Crash-Recovery Semantics
- **Uncertain Ack Timeout (`RETURN_TIMEOUT_KEEP_LOCAL`):** If `writeAckTimeoutMs` expires before quorum standbys reply, the Primary returns `WRITE_ACK_TIMEOUT_UNCERTAIN` (`REPL_WRITE_ACK_TIMEOUT_UNCERTAIN`) to the caller while **preserving the already-applied write in its local log/KV store** (no silent rollback; rollback schemes like `ABORT_UNAPPLIED` are explicitly excluded).
- **Volatile Tail Loss (`VOLATILE_TAIL_LOSS`):** Primary crash drops un-flushed entries ahead of `durableFlushedLsn` and recovers on `epoch + 1`. Any client writes previously acknowledged under `LEADER_ONLY` before flushing/replicating are surfaced honestly via `ACKED_WRITE_LOST` on `ReplicationConsistencyMonitor`.
- **Stale Fencing & Divergent Suffixes:** Messages bearing `epoch < currentEpoch` trigger `REPL_STALE_MESSAGE_REJECTED`. When a replica reconnects holding entries beyond the recovered Primary's truncated tail, the replica deterministically truncates the divergent suffix (`REPL_DIVERGENT_TAIL_TRUNCATED`) and reconciles cleanly via periodic catch-up batches (`REPL_CATCHUP_STARTED` -> `REPL_CATCHUP_COMPLETED`) even when no new writes arrive.

---

## 3. Consistency Models & Formal Distinctions

`ClientWorkloadComponent` maintains isolated per-session watermarks (`highestAckedWriteEpoch/Lsn`, `highestCompletedReadEpoch/Lsn`, and deterministic `dispatchSeq` ordering for concurrent overlapping requests in the same session). Replicas evaluate incoming reads using `envelope.meta?.consistency ?? defaultReadConsistency`:

| Model | Formal Behavioural Semantics | Required Assumptions | Safety Property | Applicable Liveness Conditions | Counterexamples & Limitations |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`EVENTUAL`** | Replica serves immediately from local applied KV at `appliedLsn`. | Asynchronous or synchronous replication stream delivers log entries over connected links when healthy. | Bounded suffix equivalence after write quiescence and link restoration (no corrupted out-of-order writes applied ahead of prefix gaps). | Pending entries catch up once partitions heal and queues drain. | Concurrent or rapid reads frequently observe stale versions, non-monotonic jumps backward across LB rounds, or missing prior writes. **No freshness bound.** |
| **`MONOTONIC_READS`** *(Terry et al., 1994)* | Within a session `S`, every subsequent read observes `(epoch, lsn) >= S.highestCompletedRead`. | Session metadata attaches read watermarks; enforcement target `FAIL_UNMET_503`, `WAIT_FOR_LSN`, or `FORWARD_TO_PRIMARY` active. | A session never moves backward to an older prefix after observing a newer prefix. | Liveness holds under `FAIL_UNMET_503` (bounded fast fail), `WAIT_FOR_LSN` (while Primary replicates within timeout), or connected `FORWARD_TO_PRIMARY`. | Under `SERVE_ANYWAY`, backward replica switching (e.g., fast `replica-1` -> lagging `replica-2`) intentionally breaks monotonicity and records `MONOTONIC_ANOMALY_OBSERVED`. Across sessions, different clients still diverge. |
| **`READ_YOUR_WRITES`** *(Terry et al., 1994)* | Within a session `S`, every subsequent read observes `(epoch, lsn) >= S.highestAckedWrite`. | Client stamps last acknowledged write position from `S` (ignoring unacknowledged in-flight/timed-out writes unless explicitly acknowledged later or observed via watermark). | Reads strictly reflect the client's own previously acknowledged writes within `S`. | Succeeds once target replica applies up to `highestAckedWrite` or forwards to connected Primary. | Guarantees **session-self** visibility only—does **not** prevent missing newer writes committed concurrently by *other* sessions (`expectedStaleReads > 0` possible). |
| **`PRIMARY_LOCAL_READ`** | Read must serve directly from the Primary's live authoritative KV state (either via `PRIMARY_ONLY` routing or replica `FORWARD_TO_PRIMARY`). | Read hits Primary directly (or replica forwards cleanly over a connected Primary link). | Reads observe the latest locally applied Primary version (`(headEpoch, headLsn)`) at Primary execution time. | Succeeds whenever App Server / forward link and Primary are `HEALTHY` and within timeouts. | Replicas cannot certify this locally: `SERVE_ANYWAY` causes an enforced `PRIMARY_LOCAL_READ_VIOLATION`; `WAIT_FOR_LSN` / `FAIL_UNMET_503` fail safely (`PRIMARY_REQUIRED_503`). **Still NOT external linearizability** under concurrent timeouts/uncertain writes/partitions. |

### 3.1 Expected Staleness vs. Weak Anomalies vs. Enforced Violations
`ReplicationConsistencyMonitor` strictly separates three distinct telemetry concepts (never conflating normal asynchronous lag with safety bugs):
1. **`expectedStaleReads` (`STALE_READ_OBSERVED`):** Read returned an older version than the Primary's global latest committed value for that key under `EVENTUAL`, `MONOTONIC_READS`, or `READ_YOUR_WRITES`. Expected under relaxed consistency models!
2. **`observedSessionAnomalies` (`RYW_ANOMALY_OBSERVED`, `MONOTONIC_ANOMALY_OBSERVED`):** Read regressed behind the caller's own session watermark while running in `EVENTUAL` (or unguarded) mode—informative counterexamples motivating stronger session guarantees.
3. **`enforcedViolations` (`readYourWrites`, `monotonicReads`, `primaryLocalRead`, `consistentPrefix`):** Actual violations when a request **declared** a stronger consistency guarantee (for example hitting a replica configured with `SERVE_ANYWAY` when `READ_YOUR_WRITES`, `MONOTONIC_READS`, or `PRIMARY_LOCAL_READ` was requested) or when prefix continuity breaks.

---

## 4. Authoritative References

1. M. Kleppmann, *Designing Data-Intensive Applications* (O'Reilly, 2017), Ch. 5 ("Replication") & Ch. 7 ("Transactions" / Linearizability vs Session Guarantees).
2. D. B. Terry, A. J. Demers, K. Petersen, M. J. Spreitzer, M. M. Theimer, B. B. Welch, *Session Guarantees for Weakly Consistent Replicated Data*, PDIS 1994.
3. P. Bailis, S. Venkataraman, M. J. Franklin, J. M. Hellerstein, I. Stoica, *Quantifying Eventual Consistency with PBS* / HAT definitions.
4. D. Ongaro & J. Ousterhout, *In Search of an Understandable Consensus Algorithm (Extended Version)*, USENIX ATC 2014 (basis for scoping leader promotion / split-brain recovery out of `v0.3.0` and into `v0.5.0`).
