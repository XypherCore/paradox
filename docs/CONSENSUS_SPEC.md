# PARADOX `v0.5.0` — Consensus & Raft Protocol Specification

**Last Updated:** 2026-12-09  
**Target Release Branch:** `release/v0.5.0` (Phase `P5.1` Normative Specification)  
**Target Packages:** `@paradox/protocols` (core Raft engine & invariant checkers), `@paradox/faults`, `@paradox/components`, `@paradox/schema` (`"1.3.0"` in `P5.4`), `@paradox/branching`, `@paradox/labs`, `@paradox/studio`  
**Authoritative References:**
- Ongaro & Ousterhout (2014), *In Search of an Understandable Consensus Algorithm* (USENIX ATC ’14, Figure 2 Raft specification)
- `ongardie/raft.tla` formal TLA+ specification (used to inform safety invariants & bounded search properties; bounded exploration does **not** claim unbounded formal proof)
- [docs/DECISIONS.md](./DECISIONS.md) (`DEC-030`, Maintainer Decisions `UQ-017`–`UQ-023` & Mandatory Corrections #1–#9)

---

## 1. Architectural Scope, Decisions & Legacy Isolation

1. **Package Placement (`UQ-017`):** Raft consensus lives inside the existing zero-external-dependency **`@paradox/protocols`** package (preserving PARADOX’s 11-package acyclic dependency DAG).
2. **Canonical Figure 2 Scope (`UQ-021`, Fixed Membership):** Supports single fixed-membership clusters of odd cardinality (`3`, `5`, or `7` nodes) with explicit static node IDs (`peerIds[]`) and strict integer quorum majority (`Math.floor(clusterSize / 2) + 1`). Optional Pre-Vote, dynamic membership/joint consensus, log compaction snapshots, and Byzantine fault tolerance are excluded from `v0.5.0`.
3. **Zero Omniscient Shortcuts:** Every `RequestVote`, `RequestVoteResponse`, `AppendEntries`, `AppendEntriesResponse`, and client forward/redirect traverses real `BidirectionalNetworkLinkComponent` edges with simulated latency, jitter, packet loss, and directional disconnections (`FORWARD | REVERSE | BOTH`). No central helper may inspect peer logs or grant quorum directly across network partitions.
4. **Legacy Preservation:** Existing fixed-primary replication (`ReplicatedPrimaryComponent`, `ReplicatedReplicaComponent`), `"1.0.0"`/`"1.1.0"`/`"1.2.0"` schemas, and `P5.0`-remediated behavior remain intact. Consensus topologies require Schema `"1.3.0"` (to be wired in `P5.4`) and `"engineCompatibility": ">=0.5.0 <0.6.0"`.
5. **Storage Requirement (`UQ-019`):** Consensus nodes support **`DURABLE_ATOMIC_FSYNC` only**. Volatile consensus persistence configurations are rejected at both schema validation and component construction (`CONSENSUS_REQUIRES_DURABLE_STORAGE`).

---

## 2. Persistent vs. Volatile State & Serialized Durability Contract

### 2.1 Raft Node State Separation (`Figure 2` + Serialization Guards)

Every `RaftNodeComponent` separates **durable storage state** from **volatile runtime state**:

| Category | Fields | Recovery Behavior on `NODE_CRASH` / `NODE_RECOVER` |
| :--- | :--- | :--- |
| **Persistent (`DURABLE_ATOMIC_FSYNC`)** | `currentTerm`, `votedFor`, `log[]` (`{ index, term, entryKind, requestId?, key?, value?, commandDigest }`) | Restored verbatim from the last completed atomic fsync record on restart; uncommitted volatile persistence operations in flight at crash time are discarded. |
| **Volatile Protocol State** | `role` (`"FOLLOWER" \| "CANDIDATE" \| "LEADER"`), `leaderIdHint`, `commitIndex`, `lastApplied`, `nextIndex`, `matchIndex` | Reset deterministically on restart (`role = "FOLLOWER"`, `leaderIdHint = null`, `commitIndex = 0`, `lastApplied = 0`, `nextIndex = {}`, `matchIndex = {}`); applied state-machine KV map resets and deterministically re-applies `1..commitIndex` in exact index order as `AppendEntries` advances `commitIndex`. |
| **Correlation & Fence Counters** | `crashGeneration`, `persistGeneration`, `leaderTenureGen`, `nextRpcSeq`, `activeDiskQueue[]` | `crashGeneration` increments monotonically across restarts; obsolete timers, RPC callbacks, and aborted/pre-crash persistence continuations fail generation checks and are dropped cleanly. |

> *Deterministic KV Rebuild Rationale:* Resetting the volatile state machine (`lastApplied = 0`, KV store cleared) and deterministically replaying committed log entries `1..commitIndex` on recovery prevents torn KV-vs-log divergence after crash/restart without inventing partial write-ahead undo snapshots outside Figure 2.

### 2.2 Serialized Durable Transition & Term Fencing (Mandatory Correction #2)

1. **Single-Flight Serialized Persistence Queue:** Each node serializes durable mutations (`currentTerm`, `votedFor`, and `log[]` appends/truncations) through an ordered per-node `DURABLE_ATOMIC_FSYNC` queue coupled with `DiskIoFaultModel` (`DISK_SLOW_IO`, `DISK_FAILURE`). While a write is flushing (`inFlightPersist`), newer state mutations queue FIFO up to `maxPendingPersistenceOpsPerNode` rather than racing out of order.
2. **Durable-Before-Response Invariant:** A node MUST NOT emit `RequestVoteResponse(voteGranted: true)` or `AppendEntriesResponse(success: true)` or transition Candidate->Leader or advance Leader `matchIndex[self]` until the corresponding `(currentTerm, votedFor)` or `log[]` mutation completes `DURABLE_ATOMIC_FSYNC`.
3. **Leader Self-Counting Only After Durable Append:** When a Leader appends a noop barrier at election win or a client entry, it records an entry locally only after durable persistence succeeds before counting itself toward quorum replication.
4. **Higher-Term Fencing During Active Persistence:** If `rpc.term > currentTerm` arrives in **any** RPC request or response while an earlier persistence flush is active:
   - The node immediately updates its volatile fence (`currentTerm = rpc.term`, steps down to `FOLLOWER`, increments `leaderTenureGen`, cancels pending election/heartbeat/retransmit timers),
   - Enqueues an ordered durable update `(currentTerm = rpc.term, votedFor = null)`, and
   - Marks prior pre-step-down persistence continuations (`termAtStart < currentTerm`) as **fenced/obsolete**.
5. **Obsolete Persistence & Crash Continuations:** Every queued fsync captures `(persistGeneration, crashGeneration, termAtStart)`. When `DiskIoFaultModel` finishes the operation:
   - If `crashGeneration !== node.crashGeneration` -> drop silently (pre-crash continuation).
   - If `termAtStart < node.currentTerm` -> **never** emit an affirmative pre-step-down `RequestVote` grant or `AppendEntries` success response, and **never** revert newer `currentTerm` or `votedFor`!
   - If `DISK_IO_ERROR` rejects a required durable flush -> abort that unpersisted transition cleanly, emit explicit `RAFT_DISK_IO_ERROR` trace/metrics telemetry, do **not** send an affirmative response (`success: false` / withhold grant), and allow retry/election progression after `DISK_RECOVER` or restart.

---

## 3. Leader Election, RPCS, Correlation & Follower Commitment Safety

### 3.1 Elections, Heartbeats & Randomized Timeouts

- Randomized election timeouts `[electionTimeoutMinMs, electionTimeoutMaxMs]` sample exclusively from the node’s isolated `Sfc32Prng` stream (`derivePrngStream(masterSeed, nodeId + ":raft")`).
- Timeouts are scheduled on the node’s `LocalClockModel` (rescheduled deterministically under `CLOCK_SKEW` / `CLOCK_SKEW_RESET` faults while simulation ordering continues on canonical `SimTimeUs`). Safety invariants remain completely invariant under arbitrary `CLOCK_SKEW` because term fencing and quorum checks never trust synchronized clocks.
- Election timeout resets occur ONLY when:
  1. Becoming a Follower at startup or term step-down,
  2. Receiving a valid `AppendEntries` RPC from the current-or-newer `Leader` (`rpc.term >= currentTerm`),
  3. Granting a vote (`voteGranted: true`) to a Candidate after durable `(currentTerm, votedFor)` completion, or
  4. Starting a new election upon timeout as Candidate.
- Immediately upon winning a majority of unique voter IDs (self + distinct peer `voterId`s for the current `(term, leaderTenureGen)`), the Leader initializes `nextIndex[peer] = lastLogIndex + 1`, `matchIndex[peer] = 0` (`matchIndex[self] = durableLastLogIndex`), appends an initial current-term noop entry (so prior-term entries can commit cleanly once replicated), and broadcasts heartbeats on `heartbeatIntervalMs`.

### 3.2 Follower Commitment Safety Rule (Mandatory Correction #1)

When handling a valid `AppendEntries` request whose `prevLogIndex`/`prevLogTerm` prefix matches:

1. Reconcile log suffixes starting at `prevLogIndex + 1`:
   - If an existing local entry conflicts with an incoming entry at the same index (`existing.term !== incoming.term`), atomically delete the conflicting existing entry and all that follow it, then append incoming new entries.
   - Do **not** blindly truncate existing matching suffix entries when receiving a reordered or duplicate heartbeat/prefix `AppendEntries` whose `prevLogIndex + entries.length < localLastLogIndex`!
2. Persist `(currentTerm, votedFor, log[])` via `DURABLE_ATOMIC_FSYNC`.
3. **Mandatory Safe Follower Commit Formula:** Advance `commitIndex` strictly bounded by the prefix proven consistent by the successful `AppendEntries` RPC (`matchedThrough`), **never** `newLastLogIndex`:

```ts
const matchedThrough = rpc.prevLogIndex + rpc.entries.length;
const nextCommit = Math.min(rpc.leaderCommit, matchedThrough);
if (nextCommit > commitIndex) {
  commitIndex = nextCommit;
}
```

**Counterexamples Explicitly Prevented:**
- **Conflicting unverified suffix:** Follower has stale suffix at index `4` from old term `1`; Leader sends empty heartbeat (`prevLogIndex = 3, entries = [], leaderCommit = 4`) while actually intending entries replicated only up to index `3` for another peer or earlier packet ordering — using `newLastLogIndex` would commit unverified index `4`! Using `matchedThrough = 3 + 0 = 3` keeps index `4` uncommitted until actually overwritten/matched.
- **Partial replication batch:** Leader sends entries `[4..5]` with `leaderCommit = 6` while Follower held conflicting stale entry `6` -> `matchedThrough = 5` caps `commitIndex` at `5`, leaving unverified `6` safely uncommitted.
- **Reordered / duplicate `AppendEntries`:** Older smaller batch arrives after newer longer batch (`commitIndex` monotonic via `nextCommit > commitIndex`; suffix mismatch check avoids erasing already-matched newer entries when incoming `entries` already match `(index, term)`).

### 3.3 Current-Term Quorum Commitment (`Figure 8` Rule)

A Leader advances `commitIndex` to `N > commitIndex` **if and only if**:
1. `N <= durableLastLogIndex`,
2. **`log[N].term === currentTerm`** (a Leader MUST NOT advance `commitIndex` solely by counting replicas for an entry from a prior term!), AND
3. A strict majority (`>= quorumSize`) of unique cluster nodes (including `self` after durable append) satisfy `matchIndex[nodeId] >= N`.

Prior-term log entries (`entry.term < currentTerm`) commit **indirectly** only once an entry in `currentTerm` (such as the election noop or subsequent client command) satisfies Rule (1)–(3) at some index `M > N`.

### 3.4 RPC Correlation, Tenure & Stale-Response Protection (Mandatory Correction #5)

- Every outbound RPC carries `{ rpcId, rpcSeq, clusterId, senderId, targetId, term, leaderTenureGen, expectedPrevLogIndex?, expectedMatchEnd? }`.
- Response validation MUST enforce:
  1. **Always check higher term first:** If `response.term > currentTerm`, step down immediately to `FOLLOWER` and fence timers/state **even if** `rpcId` or `leaderTenureGen` is obsolete or unrecognized!
  2. Ignore response (`RAFT_STALE_RPC_IGNORED`) if sender/target mismatch cluster membership, `rpcId` is not active, `node.role !== expectedRole`, `response.term !== currentTerm`, or `rpc.leaderTenureGen !== node.leaderTenureGen`.
  3. **Duplicate `RequestVote` grants:** Safe via durable `(currentTerm, votedFor)` check; duplicate requests for the same `(term, candidateId)` after durable flush may re-emit affirmative grant cleanly; differing `candidateId` in the same term rejects.
  4. **Monotonic `matchIndex` / Safe `nextIndex` Adjustment:**
     - Never count a `RequestVoteResponse` twice for the same `voterId` in the same `(term, leaderTenureGen)`.
     - On successful `AppendEntriesResponse`: advance `matchIndex[peer] = Math.max(matchIndex[peer], expectedMatchEnd)` and `nextIndex[peer] = Math.max(nextIndex[peer], matchIndex[peer] + 1)`.
     - On failed `AppendEntriesResponse` (`success: false` in matching term & tenure): decrement `nextIndex[peer]` **strictly clamped** at `Math.max(1, matchIndex[peer] + 1, nextIndex[peer] - 1)` — stale failures from superseded higher-`rpcSeq` pipelining MUST NOT regress `nextIndex[peer]` below already-acknowledged `matchIndex[peer] + 1`!

---

## 4. Reads, Client Execution Semantics & Outcome Taxonomy (`UQ-018`, Mandatory Correction #3)

PARADOX `v0.5.0` implements **two explicitly distinct read paths** and excludes both `ReadIndex` and clock-based leader leases (`NO_LEASE_READS`):

1. **`READ_AS_LOG_ENTRY` (Linearizable within committed log order):**
   - Leader appends `{ entryKind: "READ", key, requestId, commandDigest }` into the Raft log at index `R`.
   - Replicates `R` to a quorum in `currentTerm` via standard `AppendEntries` and awaits `commitIndex >= R` and ordered state-machine application `lastApplied >= R` while still holding leadership.
   - Replies to the originating client strictly **after** ordered execution at `lastApplied === R`. (If leadership steps down before `lastApplied === R` executes, any reply after step-down is withheld or client times out with `TIMED_OUT_UNCERTAIN`.)
2. **`STALE_LOCAL_READ` (Explicitly non-linearizable):**
   - Served immediately against any non-crashed target node’s local state machine at its current `lastApplied` without quorum log entry or freshness barrier.
   - Explicitly recorded as `RAFT_STALE_LOCAL_READ_SERVED` in trace/metrics; allowed to return stale values relative to concurrently committed writes on other peers or partitioned leaders.
3. **Explicit Client Outcome Separation:**
   - **`REJECTED_NOT_LEADER`:** Non-leader rejects writes / `READ_AS_LOG_ENTRY` with advisory `leaderIdHint` (never guaranteed authoritative).
   - **`ADMITTED`:** Leader accepted client operation into durable persistence pipeline (`logIndex` assigned upon durable local append).
   - **`TIMED_OUT_UNCERTAIN`:** Client timeout expired (`requestTimeoutMs`) before final Leader reply. **Crucial rule:** Timeout does NOT prove failed commitment or cause rollback; the entry may still replicate, commit, and apply deterministically! Client retry safety rules from `v0.4.0` prevent automatic duplicate write retries on uncertain timeouts unless explicitly overridden, and PARADOX does **not** claim exactly-once client execution.
   - **`COMMITTED`:** Entry reached majority replication under the Figure 8 current-term rule.
   - **`APPLIED`:** Deterministic sequential state-machine execution at exact index `lastApplied` (`lastApplied` advances monotonically `+1` per index across `1..commitIndex`).
   - **`DISK_ABORTED`:** Pre-admission `DISK_IO_ERROR` prevented durable local append before replication began.

---

## 5. Normative Safety Invariants vs. Conditional Liveness (Mandatory Corrections #4 & #6)

### 5.1 Independent 5-Safety + Persistence Invariant Suite (`@paradox/protocols`)

Invariant checking runs **independently** of `RaftNodeComponent` internals against recorded cluster events scoped strictly by **`(clusterId, branchId)`**:

1. **`ElectionSafetyChecker`:** Enforces at most one distinct `nodeId` becomes `LEADER` in any `(clusterId, branchId, term)`.
2. **`LeaderAppendOnlyChecker`:** Enforces that while `nodeId` remains `LEADER` in `(clusterId, branchId, term)`, previously observed log entries `[1..prevLen]` never mutate `(term, entryKind, commandDigest)` or shrink in length.
3. **`LogMatchingChecker`:** Enforces that whenever any two node log snapshots in `(clusterId, branchId)` match at `(index, term)`, **every** preceding index `1..index` matches `(index, term, commandDigest)` identically across both logs.
4. **`LeaderCompletenessChecker` (Correction #4 — Event & Tenure Accurate):**
   - Tracks explicit **`EntryCommitted`** records (`{ clusterId, branchId, index, term, commandDigest, commitTerm, committedAtTimeUs, eventSeq }`) paired with subsequent **`LeadershipAcquired`** transitions (`{ clusterId, branchId, leaderId, term, leaderLogPrefix[], acquiredAtTimeUs, eventSeq }`).
   - **Invariant Rule:** Whenever `EntryCommitted` occurred cleanly **prior to** `LeadershipAcquired` (and for all subsequent `leader.term > entry.commitTerm` transitions, or higher-term leadership transitions occurring after commitment `leaderEventSeq > commitEventSeq` and `leader.term >= entry.commitTerm` with a newly elected leader): the newly elected leader’s log at `entry.index` MUST exist and match `(entry.index, entry.term, entry.commandDigest)`!
   - Crucially avoids the false-negative bug of checking only `entry.term` instead of the commitment event’s `(commitTerm, eventSeq)` and actual leadership transitions (preserving Figure 8 safety detection).
5. **`StateMachineSafetyChecker`:** Enforces that for any `(clusterId, branchId, index)`, every `EntryApplied` event across all nodes agrees identically on `(commandDigest, resultDigest)`.
6. **`PersistenceBoundaryChecker`:** Verifies durable-before-response ordering (`voteGranted: true`, `AppendEntriesResponse(success: true)`, and Leader self-append quorum contribution occur strictly after durable flush completion) and rejects unpermitted volatile storage configurations (`DURABLE_ATOMIC_FSYNC` only).

### 5.2 Cluster/Branch Scoping & Snapshot Evidence Continuity (Mandatory Correction #4)

- Multi-cluster topologies and forked branches (`branchId`) maintain isolated invariant verification state (`Map<"${clusterId}::${branchId}", ClusterInvariantLedger>`).
- `SimulationSnapshotV2` preserves bounded invariant history across checkpoints/forks (`exportSnapshot()` / `restoreSnapshot()`).
- If verification attaches mid-run without genesis history (`fromGenesis === false`) or hits the bounded history cap (`maxInvariantHistoryEntries`), the checker reports **`incompleteEvidence: true`** with structured `evidenceGaps[]` reasons rather than silently asserting global completeness.

### 5.3 Safety vs. Conditional Liveness (Mandatory Correction #6)

- **Safety (Unconditional):** Invariants 1–6 MUST hold across every virtual-time step, partition, asymmetric link loss, split vote, clock skew, disk slow/failure injection, crash/restart, and counterfactual branch mutation.
- **Liveness (Conditional, Non-Universal):** Leader election convergence and forward commit progress depend explicitly on scenario timing & topology hypotheses:
  - A reachable majority quorum (`>= floor(N/2) + 1` nodes) with `NODE_CRASH === false`, `DISK_FAILURE === false`, and connected bidirectional links (`packetLossRate === 0`),
  - Strict separation `linkRttUs + diskFlushUs << heartbeatIntervalUs << electionTimeoutMinUs < electionTimeoutMaxUs`.
  - PARADOX does **not** claim universal convergence within a fixed number of election timeouts (e.g., “always recovers in 3 timeouts”). Liveness assertions in `P5.6` labs and multi-seed fault matrices specify scenario-specific bounded virtual-time horizons and report any failed seed / non-converged schedule honestly.

---

## 6. Bounded State Exploration Contract (`P5.6`, Mandatory Correction #7)

- Bounded exploration tests in `P5.6` drive the **actual `RaftNodeComponent` protocol transition logic** (never an unconnected abstract mock; or verify explicit state-transition isomorphism between explored transitions and `RaftNodeComponent`).
- Small-configuration bounds (e.g., `N = 3` nodes, term cap `<= 3`, `1–2` client commands, crash/restart + message delay/drop permutations) execute under hard depth/state budgets (`maxStates`, `maxDepth`).
- Every run outputs structured exploration metrics:
  `{ visitedStates, distinctCanonicalStates, transitionsExplored, depthBound, stateBudgetCap, stateBudgetExhausted, unexploredFrontierCount, violations[] }`.
- **Honesty Disclosure:** When `stateBudgetExhausted === true` or `depthBound` truncates frontier expansion, results explicitly state the covered frontier size and **never** label bounded exploration as exhaustive formal verification.

---

## 7. Deterministic Termination & Resource Accounting (Mandatory Corrections #8 & #9)

### 7.1 `stopWhenIdle` Compatibility with Heartbeats & Election Timers (Correction #8)

- In `SimulationEngine`, `stopWhenIdle: true` halts cleanly only when the pending priority queue becomes empty (`pendingEvents.size === 0`). Because live Raft Followers continually schedule election timers and Leaders continually schedule periodic heartbeats, **a running Raft cluster never leaves `pendingEvents` empty**.
- Therefore:
  1. All `"1.3.0"` Raft experiments MUST specify a bounded `termination.maxVirtualTimeMs` (within `HARD_RESOURCE_CEILINGS.maxVirtualTimeUs`).
  2. When `stopWhenIdle: true` is configured alongside active consensus nodes, simulation runs deterministically through `maxVirtualTimeMs` and terminates as `COMPLETED_BY_CONDITION` unless an optional explicit consensus settlement rule (workload requests completed + committed/quiescent quiesce window without pending fault injections) terminates earlier in `P5.4`.

### 7.2 Explicit System-Component Registration & Reconciled Ceilings (`UQ-023`, Correction #9)

- System monitors (e.g., `REPLICATION_MONITOR_ID`, `RESILIENCE_MONITOR_ID`, `CONSENSUS_INVARIANT_MONITOR_ID`) use **`SimulationEngine.registerSystemComponent(...)`** (`MAX_SYSTEM_COMPONENTS = 16`), leaving full `DEFAULT_RESOURCE_LIMITS.maxNodes = 32` / `HARD_RESOURCE_CEILINGS.maxNodes = 64` capacity exclusively for user topology nodes/links.
- Reconciled Consensus Resource Caps (enforced at both schema `"1.3.0"` validation and runtime):

| Resource Dimension | Default Ceiling | Hard Ceiling | Notes & Snapshot Budget Impact |
| :--- | :--- | :--- | :--- |
| Cluster membership size (`N`) | `3` or `5` (odd) | `7` (odd `{3,5,7}`) | Pairwise links = `N(N-1)/2` (`3`->`3`, `5`->`10`, `7`->`21`), well within `64`/`128` `maxLinks`. |
| Raft log entries per node | `5_000` | `10_000` | Overflow halts deterministically (`RESOURCE_LIMIT_EXCEEDED` / `RAFT_LOG_LIMIT_EXCEEDED`). |
| Command key/value payload | `128 B` | `256 B` | Prevents unbounded per-entry log bloat across snapshots. |
| Pending outbound `AppendEntries` per peer | `32` | `64` | Bounds pipelined RPC correlation maps per leader. |
| Queued `DURABLE_ATOMIC_FSYNC` ops per node | `16` | `32` | Prevents unbounded serialized persistence backlog under sustained `DISK_FAILURE`. |
| Tracked invariant history entries per cluster | `5_000` | `10_000` | Above cap triggers bounded retention + explicit `incompleteEvidence: true`. |
| Aggregate consensus snapshot state footprint | `<= 2 MiB` | `<= 2 MiB` | Verified alongside `4 MiB` warn / `8 MiB` `maxSnapshotJsonBytes` kernel cap and `16 MiB` workspace bundle cap. |

---

## 8. Implementation Phase Alignment (`P5.0`–`P5.6`)

| Phase | Status | Scope Summary |
| :--- | :--- | :--- |
| **`P5.0`** | **Complete** | Baseline `v0.4.0` (`5652f7e`) synchronization -> `release/v0.5.0`, bump to `0.5.0`, reproduction & remediation of `B1`–`B12`. |
| **`P5.1`** | **Complete** | Normative `docs/CONSENSUS_SPEC.md`, documentation reconciliation, and independent Raft 5-safety + persistence invariant checkers + synthetic suite inside `@paradox/protocols`. |
| **`P5.2`** | **Complete** | Persistent Raft state, `DURABLE_ATOMIC_FSYNC` serialized pipeline, `Follower`/`Candidate`/`Leader` roles, `RequestVote`, elections, heartbeats, higher-term fencing. |
| **`P5.3`** | **Complete** | `AppendEntries`, safe `matchedThrough` follower commit, Figure 8 prior-term commitment, `READ_AS_LOG_ENTRY` / `STALE_LOCAL_READ`, ordered `lastApplied` state machine. |
| **`P5.4`** | **Complete** | Schema `"1.3.0"`, pairwise link validation, fault/command targeting, checkpoints, cluster/branch invariant snapshot continuity, consensus branch mutations (`UPDATE_CONSENSUS_CONFIG`) & comparisons. |
| **`P5.5`** | **Complete** | PARADOX Studio Consensus Workbench UI (roles/terms/observed-leaders/reachability pills, log/commit/`lastApplied` inspectors, election/commit charts, invariant checker panels). |
| **`P5.6`** | **Complete** *(Release-Ready Pending Review)* | Curated Raft reference labs (`20`–`29`), real-transition bounded state exploration + ddmin minimizers (`raft-explorer.ts`), `100`-seed adversarial fault matrix, `29/29` Worker parity, `20/20` Chromium E2E, empirical benchmarks & [`VERIFICATION_REPORT_v0.5.0.md`](./VERIFICATION_REPORT_v0.5.0.md). |
