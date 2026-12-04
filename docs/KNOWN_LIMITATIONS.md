# PARADOX `v0.3.1` / `v0.4.0` (Phase `P4.1`) — Known Limitations & Scope Boundaries

**Applies To:** `main` (`v0.3.1` @ `8174797`, Apache-2.0) and `release/v0.4.0` (`P4.1` baseline remediation & `@paradox/resilience` primitives)  
**Last Updated:** 2026-12-04

---

## 1. Intentional Simulation Model Abstractions (`v0.1.0`–`v0.3.0`)

1. **Single-Attempt Client Semantics:** Clients emit independent `READ` and `WRITE` operations with exact timeout tracking (`requestTimeoutMs`) and deterministic session watermarks (`v0.3.0`). Client retries, backoff/jitter, and retry budgets are intentionally excluded until `v0.4.0`.
2. **No Circuit Breakers, Rate Limiters, or Message Queues:** Resilient backoff/circuit-breaking policies and asynchronous broker queues (`MessageQueue`) arrive in `v0.4.0`. Bounded internal wait/apply queues exist inside `ApplicationServer`, `Database`, `ReplicatedPrimary`, and `ReplicatedReplica`.
3. **Abstract Database & Fixed-Leader Replication Models:** `DatabaseComponent`, `ReplicatedPrimaryComponent`, and `ReplicatedReplicaComponent` model connection slots, bounded queues, versioned KV maps, and `(epoch, lsn)` logs. They do **not** simulate PostgreSQL/MySQL/MongoDB/DynamoDB storage internals, B-trees, MVCC, or multi-leader CRDTs. Primary crash recovery assumes `FIXED_LEADER_LOG_RECONCILE` (leader promotion / failover consensus requires `v0.5.0` Raft/consensus and is rejected with `CONSENSUS_REQUIRED_FOR_RECOVERY`; `VOLATILE_TAIL_LOSS` cannot pair with `SEMI_SYNC`/`SYNC_ALL` without consensus failover).
4. **No Linearizability Guarantee:** Synchronous modes (`SEMI_SYNC`, `SYNC_ALL`) improve quorum durability and reduce stale reads, **but explicitly do not guarantee external linearizability** under concurrent sessions, partitioned standbys, or `RETURN_TIMEOUT_KEEP_LOCAL` uncertain write timeouts.
5. **Transport Abstractions:** `BidirectionalNetworkLinkComponent` models independent forward/reverse propagation delay, seeded jitter, packet loss, FIFO option, and directional disconnections. TCP congestion windows, SYN backlogs, DNS, TLS handshakes, and packet fragmentation are intentionally omitted.
6. **Immutable Parent Checkpoints & Explicit Mutation Allowlist (`14` Kinds):** Direct edits to live topology/capacity on `trunk` remain locked once simulation leaves `IDLE`; engineers create immutable snapshots (`SimulationSnapshotV2`) and spawn isolated counterfactual timelines via the 14 allowlisted `BranchMutation` operations (`@paradox/branching`, including `UPDATE_REPLICATION_POLICY` and `UPDATE_READ_CONSISTENCY`). Historical past-time mutations reject cleanly (`PAST_MUTATION_REJECTED`), and post-fork replication policy mutations never retroactively fabricate durability or acknowledgments on pre-fork log entries.

---

## 2. Branching, PRNG & Comparison Boundaries (`v0.2.0`)

1. **Shared Seed Derivation Without Branch Salting (`DEC-016`):** Existing component PRNG states preserve inside `SimulationSnapshotV2`, and newly added entities derive streams deterministically from `(masterSeed, streamKey)` without `branchId` salting. Consequently, timing or capacity changes alter draw order and cause legitimate stochastic PRNG path divergence (`PRNG_PATH_DIVERGENCE` disclosure in `BranchCompareTab`).
2. **Comparison Final Digest & Divergence Slicing (`P3.1` Remediated):** `createBranchComparisonSession` executes `SHARED_HORIZON` replay, cooperative `IncrementalSha256` stitched-trace hashing (`DIGESTING_A` / `DIGESTING_B`), and `findFirstTraceDivergence` analysis (`ANALYZING_STRUCTURAL` / `ANALYZING_OPERATIONAL`) across cooperative `~8 ms` wall-clock target slices (note: cooperative target, not a hard real-time OS guarantee; empirically `62` slices @ `median 8.084 ms` / `p95 8.441 ms` with a single `106.882 ms` peak report/collection slice on a 1,000-request replication comparison).
3. **Checkpoint & Branch Ceilings:** Automatic checkpointing defaults to `OFF` (`maxAuto = 20` FIFO per branch protecting `MANUAL`, `pinned`, and fork-parent checkpoints; `hardMaxCheckpointsPerExperiment = 100`, `maxBranchesPerExperiment = 16` default / `hardMaxBranchesPerExperiment = 32` hard cap, `maxWorkspaceBundleBytes = 16 MiB`).
4. **No Cross-Version Snapshot Restoration:** `SimulationSnapshotV2` strictly requires matching `engineVersion` (`"0.4.0"` on `release/v0.4.0`) and `snapshotFormatVersion === 2`. Declarative `ExperimentDefinitionV1` JSON (`"1.0.0"` `>=0.1.0 <0.5.0` and `"1.1.0"` `>=0.3.0 <0.5.0`, plus legacy `v0.1.0`/`v0.2.0`/`v0.3.0` imports) remains cleanly importable on `"0.4.0"`, and incompatible `v0.2.0`/`v0.3.0` saved workspace rows remain preserved untouched in IndexedDB rather than being silently purged.

---

## 3. Deterministic vs. Nondeterministic Termination

1. **Deterministic Completions & Limits (`COMPLETED_BY_CONDITION`, `ABORTED_LIMIT_EXCEEDED`):** Depend exclusively on virtual time, sequence numbers, zero-time cycle guard (`maxSameTimestampEvents`), and event limits (`maxSimulationEvents`, `maxPendingEvents`).
2. **Nondeterministic Safety Interruptions (`ABORTED_SAFETY_TIMEOUT`, `ABORTED_USER_CANCEL`):** Wall-clock worker watchdogs and operator cancellations depend on host execution speed and timing. Aborted runs are flagged explicitly, blocked from resumable checkpointing/forking (`DEC-014`), and must never be compared for cross-run hash equivalence.
3. **Telemetry Frame Throttling:** Studio updates the React UI at most once every `34 ms` (`<= 30 Hz`) during fast/continuous runs while executing simulation slices (`8 ms`) inside the Web Worker. UI frame sampling never affects engine progression or final canonical hashes.

---

## 4. Persistence, Privacy & Browser Runtime Notes

1. **Local Browser Storage Only (`IndexedDB v3`):** Saved experiments and multi-branch trees persist strictly inside `paradox-studio-db` (`v3` since `v0.3.1`) on the active browser origin. Child stores (`checkpoints_v3`, `branches_v3`, `traceSegments_v3`) isolate entries using bijective `"${experimentId.length}:${experimentId}:${entityId}"` keys, and upgrading from `v2` runs atomically (with rollback on error) while repairing `experiments.schemaVersion` and preserving incompatible workspaces untouched. **Important unrecoverability limitation:** due to the pre-`v0.3.1` IndexedDB `v2` defect (unscoped keys causing later saves to overwrite earlier experiments' shared `"trunk"` / `"ckpt-*"` / `"seg-*"` IDs), any child rows **previously overwritten in browser IndexedDB `v2` under `v0.2.0` or `v0.3.0` cannot be recovered by `v0.3.1`**; missing or partial overwritten workspaces raise an explicit diagnostic notice while leaving remaining IndexedDB records intact. Private/incognito browsing or browser storage eviction clears local entries cleanly; export critical workspaces via **Import / Export** (`Workspace Bundle v2.0.0`).
2. **Telemetry & Network Guarantee:** Simulation workers enforce defense-in-depth global API restrictions (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`) alongside production HTTP Content Security Policy (`connect-src 'none'`).
3. **Static Hosting Visibility & Source Map Exclusion:** Because Studio executes as a static client bundle (target host: Cloudflare Pages Free), compiled JavaScript assets are browser-inspectable. Production builds keep `sourcemap: false` in [`packages/studio/vite.config.ts`](../packages/studio/vite.config.ts) to exclude `.js.map` source maps and keep deployment assets compact (`<= 25 MiB` file limit). Never paste confidential production configs, internal endpoints, or credentials into experiments or exported workspace bundles.
4. **Build Chunk Size Advisory:** Studio's primary UI JS chunk (`1,120.19 kB` uncompressed / `303.18 kB` gzipped) and simulation worker (`399.72 kB`) stay well under Cloudflare Pages' `25 MiB` per-file ceiling (`5` dist files total, zero source maps); manual code-splitting remains planned for `v0.4.0`.
