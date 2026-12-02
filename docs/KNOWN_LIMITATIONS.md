# PARADOX `v0.3.0` (Baseline Hardening) — Known Limitations & Scope Boundaries

**Applies To:** `release/v0.3.0` (`v0.3.0` — Replication, Phase P3.1 baseline hardening)  
**Last Updated:** 2026-12-02

---

## 1. Intentional Simulation Model Abstractions (`v0.2.0`)

1. **Single-Attempt Client Semantics:** Clients emit independent `READ` and `WRITE` operations with exact timeout tracking (`requestTimeoutMs`). Client retries, backoff/jitter, and retry budgets are intentionally excluded until `v0.4.0`.
2. **No Circuit Breakers, Rate Limiters, or Message Queues:** Resilient backoff/circuit-breaking policies and asynchronous broker queues (`MessageQueue`) arrive in `v0.4.0`. Internal bounded FIFO wait queues exist inside `ApplicationServer` and `Database` only.
3. **Abstract Single-Node Database:** `DatabaseComponent` models concurrent connection slots, wait queue depth, and differentiated `readLatencyMs`/`writeLatencyMs` latencies. It does **not** simulate PostgreSQL/MySQL/MongoDB storage engines, B-trees, WAL durability, MVCC snapshots, locks, or query planners. Primary-replica replication and consistency protocols defer to `v0.3.0`, and consensus (`Raft`) defers to `v0.5.0`.
4. **Transport Abstractions:** `BidirectionalNetworkLinkComponent` models independent forward/reverse propagation delay, seeded jitter, packet loss, FIFO option, and directional disconnections. TCP congestion windows, SYN backlogs, DNS, TLS handshakes, and packet fragmentation are intentionally omitted.
5. **Immutable Parent Checkpoints & Explicit Mutation Allowlist:** Direct edits to live topology/capacity on `trunk` remain locked once simulation leaves `IDLE`; engineers create immutable snapshots (`SimulationSnapshotV2`) and spawn isolated counterfactual timelines via the 12 allowlisted `BranchMutation` operations (`@paradox/branching`). Historical past-time mutations are rejected with `PAST_MUTATION_REJECTED`.

---

## 2. Branching, PRNG & Comparison Boundaries (`v0.2.0`)

1. **Shared Seed Derivation Without Branch Salting (`DEC-016`):** Existing component PRNG states preserve inside `SimulationSnapshotV2`, and newly added entities derive streams deterministically from `(masterSeed, streamKey)` without `branchId` salting. Consequently, timing or capacity changes alter draw order and cause legitimate stochastic PRNG path divergence (`PRNG_PATH_DIVERGENCE` disclosure in `BranchCompareTab`).
2. **Comparison Final Digest & Divergence Slicing (`P3.1` Remediated):** `createBranchComparisonSession` executes `SHARED_HORIZON` replay, cooperative `IncrementalSha256` stitched-trace hashing (`DIGESTING_A` / `DIGESTING_B`), and `findFirstTraceDivergence` analysis (`ANALYZING_DIVERGENCE`) across cooperative `~8 ms` wall-clock target slices (note: cooperative target, not a hard real-time OS guarantee; an individual giant trace event canonical serialization still completes atomically within one slice).
3. **Checkpoint & Branch Ceilings:** Automatic checkpointing defaults to `OFF` (`maxAuto = 20` FIFO per branch protecting `MANUAL`, `pinned`, and fork-parent checkpoints; `hardMaxCheckpointsPerExperiment = 100`, `maxBranchesPerExperiment = 16` default / `hardMaxBranchesPerExperiment = 32` hard cap, `maxWorkspaceBundleBytes = 16 MiB`).
4. **No Cross-Version Snapshot Restoration:** `SimulationSnapshotV2` strictly requires matching `engineVersion` (`"0.3.0"` on `release/v0.3.0`) and `snapshotFormatVersion === 2`. Declarative `ExperimentDefinitionV1` JSON (`schemaVersion: "1.0.0"`, `>=0.1.0 <0.4.0`) remains backward-compatible across `v0.1.0`, `v0.2.0`, and `v0.3.0`, and incompatible saved workspace rows remain preserved untouched in IndexedDB rather than being silently purged.

---

## 3. Deterministic vs. Nondeterministic Termination

1. **Deterministic Completions & Limits (`COMPLETED_BY_CONDITION`, `ABORTED_LIMIT_EXCEEDED`):** Depend exclusively on virtual time, sequence numbers, zero-time cycle guard (`maxSameTimestampEvents`), and event limits (`maxSimulationEvents`, `maxPendingEvents`).
2. **Nondeterministic Safety Interruptions (`ABORTED_SAFETY_TIMEOUT`, `ABORTED_USER_CANCEL`):** Wall-clock worker watchdogs and operator cancellations depend on host execution speed and timing. Aborted runs are flagged explicitly, blocked from resumable checkpointing/forking (`DEC-014`), and must never be compared for cross-run hash equivalence.
3. **Telemetry Frame Throttling:** Studio updates the React UI at most once every `34 ms` (`<= 30 Hz`) during fast/continuous runs while executing simulation slices (`8 ms`) inside the Web Worker. UI frame sampling never affects engine progression or final canonical hashes.

---

## 4. Persistence, Privacy & Browser Runtime Notes

1. **Local Browser Storage Only (`IndexedDB v2`):** Saved experiments and multi-branch trees persist strictly inside `paradox-studio-db` (`v2`) on the active browser origin. Saving a workspace persists `baseExperiment`, checkpoints (`MANUAL`/`AUTO`/`BRANCH_BASE` snapshots), branch metadata, and ancestry-shared `TraceSegment`s; reloading a branch initializes from its persisted `BRANCH_BASE` checkpoint (`PAUSED`) and replays deterministically to identical terminal state. Private/incognito browsing or browser storage eviction clears local entries cleanly; export critical workspaces via **Import / Export** (`Workspace Bundle v2.0.0`).
2. **Telemetry & Network Guarantee:** Simulation workers enforce defense-in-depth global API restrictions (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`) alongside production HTTP Content Security Policy (`connect-src 'none'`).
3. **Static Hosting Visibility & Source Map Exclusion:** Because Studio executes as a static client bundle (target host: Cloudflare Pages Free), compiled JavaScript assets are browser-inspectable even while the Git repository remains private. Production builds enforce `sourcemap: false` in [`packages/studio/vite.config.ts`](../packages/studio/vite.config.ts) so `.js.map` source maps are excluded from deployment artifacts. Never paste confidential production configs, internal endpoints, or credentials into experiments or exported workspace bundles.
4. **Build Chunk Size Advisory:** Studio's primary UI JS chunk (`938.17 kB` uncompressed / `268.13 kB` gzipped) includes React, React Flow (`@xyflow/react`), and TanStack Virtual (`5` dist files total, zero source maps). All assets stay well under Cloudflare Pages' `25 MiB` per-file ceiling; manual chunk splitting remains an optional post-`v0.2.0` refinement.
