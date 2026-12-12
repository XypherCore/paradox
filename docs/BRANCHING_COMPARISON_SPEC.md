# PARADOX — Checkpoints, Branching & Comparative Analytics Specification (`v0.2.0`+ — Divergence)

**Last Updated:** 2026-12-12  
**Version Target:** `v0.2.0` (`497bac3`) · `v0.3.0` (`97a42c0`) · `v0.4.0` (`5652f7e`) · `v0.5.0` (`release/v0.5.0` active)  
**Engine & Snapshot Contract:** `engineVersion: "0.5.0"` (active on `release/v0.5.0`; strict same-version match), `snapshotFormatVersion: 2`  
**Owner Packages:** `@paradox/core`, `@paradox/protocols`, `@paradox/branching`, `@paradox/schema`, `@paradox/studio`

---

## 1. Design Principles & Non-Negotiable Invariants

1. **Deterministic Continuation:** Restoring a valid `SimulationSnapshotV2` followed by identical inputs produces bit-identical `canonicalStateHash`, `MetricsSnapshot`, `ReplicationConsistencySummary`, and post-checkpoint trace sequence compared with uninterrupted execution from `t = 0`.
2. **Complete Branch Isolation:** Mutating, stepping, running, or deleting a forked branch never modifies any parent checkpoint, parent branch state, or sibling branch. Parent checkpoints remain deeply immutable once sealed, and changing branch replication policies (`Correction #7`) **never retroactively alters durability or acknowledgment metadata on pre-fork log entries**.
3. **Order-Independent Randomness:** Newly introduced entities derive per-stream PRNG state deterministically from `(masterSeed, streamKey)` without `branchId` salting, so identical edits at identical fork points produce identical random sequences regardless of branch creation order.
4. **Decoupled Kernel & Ancestry-Shared Traces:** Kernel checkpoints exclude bulk trace event logs (`traceState`) to prevent `~15–30 MB` per-checkpoint duplication (`~300 B/event` observed baseline), using immutable ancestor trace segments plus branch-local trace deltas instead.
5. **Strict Scope Discipline:** Replication & consistency (`v0.3.0`), message queues/retries/circuit breakers/rate limiters (`v0.4.0`), and fixed-membership Raft consensus (`v0.5.0` `P5.4`) participate fully; dynamic consensus membership (`ADD_NODE`/`REMOVE_NODE`/`REMOVE_LINK` on `raft_node`), auth, cloud workspaces, and `eval`/`Function` remain excluded.

---

## 2. `SimulationSnapshotV2` Architecture

### 2.1 Versioned Snapshot Contract
```ts
export interface SimulationSnapshotV2 {
  readonly snapshotFormatVersion: 2;
  readonly engineVersion: string; // strict equality against active PARADOX_CORE_VERSION ("0.5.0" on release/v0.5.0)
  readonly experimentSchemaVersion: "1.0.0" | "1.1.0" | "1.2.0" | "1.3.0";
  readonly integrity: {
    readonly algorithm: "SHA-256";
    readonly snapshotDigest: string; // sha256Hex(canonicalStringify(snapshotBodyWithoutIntegrity))
  };
  readonly identity: {
    readonly experimentId: string;
    readonly masterSeed: string | number;
    readonly branchId: string;
    readonly parentCheckpointId: string | null;
  };
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly clock: {
    readonly virtualTimeUs: SimTimeUs;
    readonly lastProcessedSeq: number;
    readonly nextEventSeq: number;
    readonly nextEntitySeq: number;
    readonly nextCommandSeq: number;
    readonly eventsProcessed: number;
    readonly sameTimestampEventCount: number;
    readonly atTimestampBoundary: boolean; // !heap.peekMin() || heap.peekMin().timestampUs > virtualTimeUs
  };
  readonly runStatus: RunStatus;
  readonly prngStates: Readonly<Record<string, PrngStateTuple>>;
  readonly pendingEvents: readonly SimulationEvent[];
  readonly componentsState: Readonly<Record<string, unknown>>;
  readonly recordedCommands: readonly RecordedCommand[];
  readonly replayCursor: number;
  readonly branchMutationsApplied: readonly AppliedBranchMutationSummary[];
  readonly metricsState: unknown;
  readonly traceAnchor: {
    readonly nextTraceSeq: number;
    readonly evictedCount: number;
    readonly traceTruncated: boolean;
    readonly tracePrefixDigest: string;
  };
}
```

### 2.2 Capture Boundaries & Simultaneous Event Semantics
- **Atomic Inter-Step Boundary:** Snapshot capture is permitted strictly outside `SimulationEngine.step()` (`currentEventId === null`) and never when `runStatus` is `ABORTED_SAFETY_TIMEOUT` or `ABORTED_USER_CANCEL`. Read-only inspection of aborted runs remains allowed for debugging.
- **Simultaneous Events:** If multiple queued events share `virtualTimeUs`, snapshots captured mid-timestamp preserve exact `(timestampUs, priority, seq)` queue ordering, `sameTimestampEventCount`, `lastProcessedSeq`, and `replayCursor`. Resumption continues on the next queued event cleanly.
- **Auto-Checkpoint Boundary Triggers (`AutoCheckpointPolicy`):**
  - **`OFF` (Studio Default):** Zero automatic captures.
  - **`ON_FAULT_INJECTION`:** Captures state strictly **before** applying a live external fault command (`enqueueLiveCommand` + dispatch step) or popping a scheduled `FAULT_DISPATCH_EVENT` (`EventPriority.SYSTEM_FAULT`), giving exact pre-fault rewind capability without storing mid-fault partial state.
  - **`INTERVAL_TIME`:** Captures immediately when the next scheduled event advances `virtualTimeUs` past the configured interval (`atTimestampBoundary: true`) — or on final completion threshold cleanly.
  - **`INTERVAL_EVENTS`:** Captures between `step()` invocations whenever `eventsProcessed % everyEvents === 0`.

### 2.3 Validation & Cross-Version Rejection
`restore()` verifies before mutating any live engine state:
1. `snapshotFormatVersion === 2` and exact matching `engineVersion === PARADOX_CORE_VERSION` (`"0.5.0"` on `release/v0.5.0`; mismatch throws `INCOMPATIBLE_SNAPSHOT_VERSION`).
2. `snapshotDigest === sha256Hex(canonicalStringify(bodyWithoutIntegrity))` (mismatch throws `SNAPSHOT_INTEGRITY_FAILED`).
3. Deep prototype-pollution check (`__proto__`, `constructor`, `prototype`), depth `<= 32`, and component state schema validation.
4. Referential heap integrity: all `pendingEvents[].targetComponentId` exist in registered components and active component timer IDs (`timeoutEventId`, `nextProbeTimerId`, `workTimerId`, `downstreamTimeoutId`, `timerId`, `deliveryEventId`) resolve cleanly against `pendingEvents`.

---

## 3. Checkpoints, Trace Segments & Reference Lifecycle

### 3.1 Immutable Ancestry-Shared Trace Segments
- **Shared Prefix:** Trunk execution and parent checkpoints reference immutable `TraceSegmentRecord` chunks indexed by `segmentId` up to `traceCutoffSeq` (`snapshot.traceAnchor.nextTraceSeq - 1`).
- **Branch-Local Suffix:** Upon forking branch `B` at `forkTraceSeq`, `B` starts an empty `TraceStore` initialized at `nextTraceSeq = forkTraceSeq + 1` (preserving parent `truncatedCount` / `traceTruncated` flags accurately) and emits only post-fork events (`traceSeq >= forkTraceSeq + 1`) into `B`'s delta segment.
- **Reassembly & Reference Tracking:** Querying or inspecting `B` stitches immutable ancestor slices `<= forkTraceSeq` cleanly ahead of `B`'s delta segment, tagging the fork boundary explicitly (`FORK_BOUNDARY`) while preserving all causal `eventId`/`causalParentEventId` links.

### 3.2 Retention Limits & Safe Garbage Collection
- **Defaults & Hard Ceilings:**
  - `maxCheckpointsPerExperiment = 50` (hard ceiling `100`), `maxAutoCheckpointsPerBranch = 20`.
  - `maxBranchesPerExperiment = 16` (hard ceiling `32`).
  - `maxSnapshotJsonBytes = 8_388_608` (8 MiB hard kernel cap; warn `4 MiB`), plus `maxConsensusSnapshotBytes = 2_097_152` (2 MiB aggregate runtime cap on `raft_node` + `RaftInvariantMonitor` state in `captureSnapshotV2`).
  - `maxTraceEventsPerBranch = 50_000` (hard ceiling `100_000`).
  - `maxWorkspaceBundleBytes = 16_777_216` (16 MiB pre-parse import ceiling).
- **Protected vs. Evictable Checkpoints:**
  - `MANUAL`, `pinned: true`, and checkpoints referenced as `forkCheckpointId` by any active child branch are **protected** and never auto-evicted.
  - Only oldest unpinned, unreferenced `AUTO` checkpoints undergo FIFO eviction when exceeding `maxAutoCheckpointsPerBranch` (or requesting space under global `maxCheckpointsPerExperiment`).
- **Deletion & Segment GC:**
  - Deleting a checkpoint with dependent child branches fails cleanly (`CHECKPOINT_HAS_CHILDREN`) unless cascade subtree deletion is explicitly requested.
  - Trace segments are garbage-collected **only** when zero surviving `branches` or `checkpoints` reference their `segmentId` directly or via parent checkpoint ancestry.

---

## 4. Allowlisted Branch Mutations (`BranchMutationBatch`)

Mutations execute deterministically at `(forkTimeUs = checkpoint.virtualTimeUs, forkAfterSeq = checkpoint.lastProcessedSeq)` inside an atomic transactional batch validated against the *projected post-batch `effectiveConfig`*:

1. **`UPDATE_NODE_CAPACITY`** (`app_server` `maxConcurrency`/`maxQueueDepth`; `database` `maxConnections`/`maxQueueDepth`):
   - *Scale Up:* Immediately admits `min(queue.length, newMax - active.size)` FIFO queued requests at `virtualTimeUs` if `HEALTHY`.
   - *Scale Down:* Non-destructive drain (`active > newMax` continues uninterrupted; no new admissions until `active < newMax`; queue shrinking adopts a soft ceiling rejecting only new arrivals while `queue.length >= newMaxQueueDepth`).
2. **`UPDATE_NODE_PROCESSING`** (`serviceTimeMs`, `serviceJitterMs`, `downstreamTargetId`, `downstreamTimeoutMs`, `readLatencyMs`, `writeLatencyMs`, `latencyJitterMs`): Applies to subsequent slot/op invocations; scheduled timers remain causally intact.
3. **`UPDATE_LB_CONFIG`** (`targets`, `healthCheck`): Retained targets keep live health streaks; newly added targets start `"HEALTHY"` (`0/0` streaks) at `virtualTimeUs` with zero fabricated history; `rrCursor` wraps modulo `targets.length`; probe timers cancel/reschedule cleanly on interval/enabled change.
4. **`UPDATE_WORKLOAD_CONFIG`** (`arrivalPattern`, `rateRps`, `burstConfig`, `maxRequests`, `requestTimeoutMs`, `readRatio`): In-flight `pending` timeouts stay unchanged; if `maxRequests <= generated`, sets `arrivalsStopped = true` and cancels any future arrival; otherwise reschedules pending un-dispatched `CLIENT_ARRIVAL_EVENT` cleanly from `virtualTimeUs`.
5. **`UPDATE_LINK_PARAMS`** (`direction: BOTH | FORWARD | REVERSE`, `baseLatencyMs`, `jitterMs`, `packetLossRate`, `preserveFifoOrder`, `connectivity`): Existing `inFlight` deliveries remain unaffected unless `connectivity` becomes `"DISCONNECTED"` (fires `LINK_DISCONNECT` drop physics immediately). Monotonic `lastDeliverAtUs` preserved when `preserveFifoOrder: true`.
6. **`ADD_FUTURE_FAULT` / `REMOVE_FUTURE_FAULT` / `MODIFY_FUTURE_FAULT`**: Rejects faults with `atTimeMs * 1000 < virtualTimeUs` or already-fired IDs (`PAST_MUTATION_REJECTED`). Uses `FaultSchedulerComponent` tracked pending event IDs to cancel or append safely.
7. **`ADD_NODE` / `ADD_LINK`**: Registers new component with zero fabricated active/queue state, `generation = 1`, `availability = "HEALTHY"`, initial `MetricsCollector` baseline anchored at `virtualTimeUs`, `LinkDirectory` registration, and `(masterSeed, streamKey)` PRNG initialization.
8. **`REMOVE_NODE` / `REMOVE_LINK`**: Validates post-batch graph validity (rejects leaving orphaned active routes/targets without atomic batch updates, including scrubbing deleted replicas from Primary `replicaIds` and App Server `downstreamReadTargets` cleanly). Cancels all heap events targeting the removed entity, strips future scheduled faults for it, aborts in-flight packets on removed links / active slots & queued requests inside removed nodes with explicit trace events (`BRANCH_MUTATION_ENTITY_REMOVED` / `BRANCH_MUTATION_PACKET_DROPPED`), updates `LinkDirectory`, and freezes removed node metrics at `virtualTimeUs` so upstream callers resolve deterministically via their configured `requestTimeoutMs`.
9. **`UPDATE_REPLICATION_POLICY` (`v0.3.0`):** Counterfactually updates `replicated_primary` parameters (`replicationMode`, `writeAckPolicy`, `requiredSyncReplicas`, `standbyAckStage`, `writeAckTimeoutMs`, `replicationDelayMs`, `replicationBatchSize`, `catchupIntervalMs`) via `validateReplicationPolicyConfig()`. Preserves existing log `(epoch, lsn)` identities, pre-fork `primaryDurableAtWrite` flags, and pending ack entries intact (`Correction #7`) without retroactively rewriting past guarantees.
10. **`UPDATE_READ_CONSISTENCY` (`v0.3.0`):** Counterfactually updates `client.operationConsistency`, `app_server.readRoutingPolicy` / `downstreamWriteTargetId` / `downstreamReadTargets`, or `replicated_replica.defaultReadConsistency` / `consistencyViolationBehavior` atomically on the forked timeline.
11. **`UPDATE_RETRY_POLICY`, `UPDATE_CIRCUIT_BREAKER`, `UPDATE_RATE_LIMITER`, `UPDATE_QUEUE_CONFIG`, `UPDATE_IDEMPOTENCY_POLICY` (`v0.4.0`):** Counterfactually reconfigures resilience parameters on target nodes (preserving prior in-flight attempts, queue leases, circuit generations, and historical counters untouched without fabricating retroactive delivery guarantees per `DEC-029`). `REMOVE_NODE` cleanly prunes removed consumers from `MessageQueue.consumerIds`. Comparative analytics emit `BranchResilienceComparison` (`report.resilience`) across post-fork deltas including `attemptAmplificationA`/`B`/`Delta` and `duplicateMutationsExecutedDelta`.
12. **`UPDATE_CONSENSUS_CONFIG` & Consensus Ledger Forking (`v0.5.0` `P5.4`):** Counterfactually updates `readConsistency` (`READ_AS_LOG_ENTRY | STALE_LOCAL_READ`), `heartbeatIntervalMs`, `electionTimeoutMinMs`, `electionTimeoutMaxMs`, and `diskFlushLatencyMs` on a target `raft_node` or its full cluster (`applyToCluster: true`) from fork time forward without rewriting durable logs or pre-fork commit history. `forkBranch()` forks `(clusterId, sourceBranchId)` ledgers in `RaftInvariantMonitor` via `forkClusterLedger()` and updates `RaftNodeComponent.setBranchId()`, while dynamic membership mutations (`ADD_NODE`, `REMOVE_NODE`, and peer-to-peer `REMOVE_LINK` on `raft_node`) reject with `DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE`. Comparative analytics emit `BranchConsensusComparison` (`report.consensus`) plus `CONSENSUS_EVIDENCE_INCOMPLETE` / `CONSENSUS_INVARIANT_VIOLATION` warnings when applicable.

---

## 5. Comparative Analytics & Studio Execution Rules

- **Observation Windows:**
  - **`FULL_RUN`:** Compares each branch at its terminal state, flagging `WINDOW_MISMATCH_WARNING` whenever `branchA.endTimeUs !== branchB.endTimeUs` or status is `ABORTED_*`.
  - **`SHARED_HORIZON`:** Evaluates common-window deltas strictly over `[forkTimeUs, min(endTimeA, endTimeB)]` by replaying/sampling both branches cleanly up to that common virtual endpoint so metrics share identical temporal bounds.
- **Metric Definitions & Explicit Denominators:**
  - `resolvedFailureRate = failed / Math.max(1, completed + failed)`
  - `generatedFailureRate = failed / Math.max(1, generated)` *(disclosed alongside `pending`)*
  - `postForkThroughputRps = postForkCompleted / ((windowEndUs - forkTimeUs) / 1_000_000)`
  - Latency quantiles (`min`, `mean`, `p50`, `p95`, `p99`, `max` ms) strictly over terminal `COMPLETED` requests (latency truncation flagged explicitly).
  - Component Availability (`1 - downtimeUs / activeSpanUs`) integrated from `HEALTHY <-> CRASHED` intervals in `MetricsCollector`.
  - **First Divergence Locator:** Scans canonical post-fork trace tuples `(relativeSeq, virtualTimeUs - forkTimeUs, type, componentId, requestId, failureReason)` to isolate the exact first diverging event.
- **Worker Concurrency Model:** Single active worker maintains one hydrated `SimulationEngine` (`hydrated`) and executes `COMPARE_BRANCHES` sequentially across cooperative phases (`REPLAYING` -> `DIGESTING_A` -> `DIGESTING_B` -> `ANALYZING_DIVERGENCE`) inside an `8 ms` cooperative wall-clock target (`SLICE_BUDGET_MS`, non-hard-real-time) emitting progress updates well inside the `6,000 ms` heartbeat / `10,000 ms` command watchdog bounds. As of `v0.3.0` Phase P3.1, both incremental SHA-256 stitched-trace hashing (`IncrementalSha256`) and trace-divergence scanning yield cooperatively across worker slices.
- **Disclosures:** UI explicitly states that post-fork PRNG draws can diverge organically when timing or call order changes, and that simulated deltas are **never production performance predictions**.
