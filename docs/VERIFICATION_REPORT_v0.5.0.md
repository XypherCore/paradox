# PARADOX `v0.5.0` — Consensus Verification & Release Readiness Report

**Release Branch:** `release/v0.5.0` (branched off `main` @ `5652f7e88e44e94c224345f927a7ad7b47d995e5`)  
**Engine Baseline:** `PARADOX_CORE_VERSION = "0.5.0"` · `EXPERIMENT_SCHEMA_VERSION_1_3 = "1.3.0"` · `WorkspaceBundleV2 = "2.0.0"` · `snapshotFormatVersion = 2`  
**Verification Date:** `2026-12-12` (Node.js `v24.12.0`, `pnpm@12.23.0`)  
**License:** `Apache-2.0` (`LICENSE` & `NOTICE` preserved across root and all `11` workspace packages)

---

## 1. Automated Verification Matrix

Every check below executed directly against compiled repository sources on `release/v0.5.0`:

| Gate / Command | Observed Result | Scope & Evidence |
| :--- | :--- | :--- |
| **`pnpm install --frozen-lockfile --offline`** | **PASSED** | Offline workspace link check with `pnpm-lock.yaml` intact (zero unpinned or new external npm packages). |
| **`pnpm build`** | **PASSED** | All `11` packages compiled cleanly (`core` -> `faults`/`trace`/`metrics`/`resilience` -> `components` -> `protocols` -> `schema` -> `branching` -> `labs` -> `studio`); `vite build` `0` errors. |
| **`pnpm typecheck`** | **PASSED** | Root + all `11` workspace packages (`typescript@6.0.2`, `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, isolated `src/worker/tsconfig.json`). |
| **`pnpm lint`** | **PASSED** | `eslint .`: `0` errors, `0` warnings across simulation, schema, UI, worker, and tests (enforcing pure-simulation ban on `Date.now`/`Math.random`/DOM/network in core simulation layers). |
| **`pnpm test` (Vitest)** | **PASSED (`49/49` files, `226/226` tests)** | Covers DES kernel, traces, metrics, faults, resilience primitives, components, Raft invariants, elections/persistence, log replication/Figure 8 commits, `raft-explorer` + `100`-seed adversarial matrix, Schema `"1.0.0"`/`"1.1.0"`/`"1.2.0"`/`"1.3.0"`, branching/budgets, all `29` curated labs (`01`–`29`), IndexedDB `v3` storage isolation, and **`29/29` Node vs `@vitest/web-worker` canonical & trace SHA-256 parity**. |
| **`pnpm test:e2e` (Playwright Chromium)** | **PASSED (`20/20` specs, `52.8 s`)** | Headless Chromium tests `1`–`20` against built `vite preview`, covering Genesis, Divergence, Replication, IDB `v2 -> v3` migration/isolation, Resilience (`12`–`19`), Schema `"1.3.0"` Consensus Workbench (`test 19`), and curated Consensus Labs `20`/`25`/`29` + IDB `v3` save/reload hash parity (`test 20`), with **`0` outbound requests** and **`0` console errors**. |

---

## 2. Empirical Performance, Bounded Explorer & Adversarial Verification

All timings measured directly against compiled `packages/*/dist` bundles on Node.js `v24.12.0`:

### 2.1 High-Scale (`100k+` Events) Deterministic Throughput Benchmarks

| Workload Benchmark | Status | Virtual Events | Wall Time | Throughput | Violations |
| :--- | :--- | ---: | ---: | ---: | ---: |
| **Core 3-Tier (`01-healthy-three-tier` scaled)** | `COMPLETED_BY_CONDITION` | `126,107` | `1,079.00 ms` | `116,874 events/s` | n/a |
| **Replication (`05-repl-healthy-baseline` scaled)** | `COMPLETED_BY_CONDITION` | `128,908` | `1,352.92 ms` | `95,281 events/s` | `0` enforced |
| **Resilience (`13-resil-retry-storm-backoff` scaled)** | `COMPLETED_BY_CONDITION` | `112,325` | `1,065.89 ms` | `105,381 events/s` | `0` invariant |
| **Consensus (`20-cons-healthy-consensus` scaled, 3 nodes)** | `COMPLETED_BY_CONDITION` | `107,756` | `4,738.31 ms` | `22,741 events/s` | **`0`** |

*Note:* During P5.6 high-scale profiling, a quadratic `O(N^2)` snapshot memory leak in `RaftInvariantMonitor` (`tracker.persistenceOps` retaining completed historic `rec.log` arrays) was identified via `--cpu-prof` and resolved cleanly by releasing `rec.log` once `PERSISTENCE_COMPLETED` updates `tracker.durable.log`, paired with shallow structural array clones inside tight internal paths.

### 2.2 Consensus `SimulationSnapshotV2` & Cooperative Comparison

| Scenario | JSON Size | Capture Time | Restore Time | Notes |
| :--- | ---: | ---: | ---: | :--- |
| **3-Node Healthy Consensus (`20-cons-healthy-consensus`)** | `106,057 B` (~`103.6 KiB`) | `4.49 ms` | `8.76 ms` | Includes all 3 `RaftNodeComponent` logs, KV states, and `RaftInvariantMonitor` cluster ledger (`<= 2 MiB` ceiling). |
| **5-Node Crash Failover (`22-cons-leader-crash`)** | `152,231 B` (~`148.7 KiB`) | `9.99 ms` | `9.52 ms` | 5 nodes + `app_server` + peer mesh + crash/recovery election history. |
| **Sliced `BranchConsensusComparison` (`29-cons-counterfactual-comparison`)** | — | — | — | **`26.32 ms` total across `1` slice** (`8 ms` target budget); `completedRequestsDelta: +1`, `failedRequestsDelta: -1`, `consensusViolationsDelta: 0`. |

### 2.3 Bounded Real-Transition State Explorer (`raft-explorer.ts`) & `100`-Seed Adversarial Matrix

- **Bounded State Exploration (`runBoundedRaftStateExploration`):** Drives genuine `SimulationEngine` + `RaftNodeComponent` + `BidirectionalNetworkLinkComponent` instances via `snapshot()`/`restore()` under explicit finite bounds (`N = 3`, `maxTerm = 3`, `maxClientOps = 2`, `maxCrashEvents = 2`, `maxPartitionSwitches = 3`, `maxDiskFaultEvents = 1`, `maxDepth = 10`, `maxExploredStates = 600`, `stepEpochMs = 90`, `strategy: "BFS"`):
  - Observed empirical output: **`600` states visited**, **`887` unique canonical state hashes**, **`886` transitions exercised**, **`4,346.32 ms`** wall time, **`0` invariant violations**, covering **`13` distinct protocol transition classes** (`DISK_FAILED`, `DISK_RECOVERED`, `ENTRY_APPLIED`, `ENTRY_COMMITTED`, `NODE_CRASHED`, `NODE_RECOVERED`, `ROLE:CANDIDATE->FOLLOWER`, `ROLE:CANDIDATE->LEADER`, `ROLE:FOLLOWER->CANDIDATE`, `ROLE:FOLLOWER->LEADER`, `ROLE:LEADER->CANDIDATE`, `ROLE:LEADER->FOLLOWER`, `TERM_ADVANCED`).
  - **Honesty Guarantee (`Correction #7`):** `exhaustiveVerificationClaimed` is permanently `false`; when capped at `600` states (`exhaustionReason: "MAX_EXPLORED_STATES"`), `budgetExhausted: true` and `unexploredFrontierCount: 388` are explicitly reported. Bounded exploration tests do **not** constitute unbounded formal proof.
- **Deterministic Counterexample Minimization (`minimizeSequenceDeltaDebug`):** 1-minimal delta debugging verified on both synthetic explorer failure traces and a 12-fault adversarial schedule shrinking cleanly to its exact 2-fault triggering subset (`[f-3, f-9]`) alongside deterministic action replay parity.
- **100-Seed Multi-Fault Adversarial Matrix (`N ∈ {3, 5, 7}`):** Executed `100` deterministic fault seeds (`50` x `3`-node, `30` x `5`-node, `20` x `7`-node) combining random asymmetric directional partitions, packet loss spikes, clock skew/drift offsets, slow disk I/O, transient write/all-IO disk failures, node crashes/restarts, and mixed read/write traffic followed by healed recovery windows:
  - **Safety (`5` Raft properties + `PERSISTENCE_BOUNDARY`):** **`0` violations across all `100 / 100` seeds** (independently cross-checked on dual-leader freedom, log-matching prefixes, and applied state machines).
  - **Conditional Liveness:** Measured separately over the bounded post-recovery majority horizon without universal timeout assumptions (`>= 95/100` convergence threshold satisfied cleanly inside `raft-adversarial.test.ts` in `~1.0–1.2 s`).

---

## 3. Curated Reference Laboratories (`20`–`29`) & Cross-Runtime Parity

All **`29` Reference Labs (`01`–`29`)** pass Schema validation with **`0` issues**, `4`-way deterministic replay parity (`repeat`, `step`, mid-run `snapshot/restore`, pause/resume), and **`29/29` Node vs `@vitest/web-worker` canonical state SHA-256 & stitched trace SHA-256 parity**:

1. `20-cons-healthy-consensus`: 3-node Term 1 election, write + `READ_AS_LOG_ENTRY` linear reads, log/apply convergence.
2. `21-cons-split-vote`: Simultaneous `CLOCK_SKEW` split vote in Term 1 broken deterministically via `SFC32` election timeouts in Term `>= 2`.
3. `22-cons-leader-crash`: 5-node `app_server`-routed cluster surviving sequential node crashes & re-elections without violation.
4. `23-cons-minority-partition`: Symmetric 3-vs-2 cut showing majority availability vs minority timeouts/non-leader rejections.
5. `24-cons-majority-recovery`: Full singleton partition halting progress safely until healed links restore leader quorum & log sync.
6. `25-cons-conflicting-logs`: Isolated Term 1 leader accumulates uncommitted entries truncated cleanly upon Term `2+` reconciliation.
7. `26-cons-stale-leader`: Deposed Term 1 leader serves explicitly non-linearizable `STALE_LOCAL_READ` anomalies until fenced (`RAFT_STEPPED_DOWN`).
8. `27-cons-prior-term-commit-trap`: Ongaro Figure 8 indirect prior-term commit rule: surviving Term 1 entries commit only after Term 2 `NOOP` reaches quorum.
9. `28-cons-persistence-and-crash`: Combined `DISK_SLOW_IO`, `CLOCK_SKEW`, `DISK_FAILURE` (`FAIL_WRITES`), and `NODE_CRASH`/`NODE_RECOVER` preserving exact atomic fsync durability.
10. `29-cons-counterfactual-comparison`: `UPDATE_CONSENSUS_CONFIG` counterfactual tuning accelerating post-crash election recovery vs sluggish trunk.

---

## 4. Production Bundle, Security, CSP & Licensing Audit

- **Vite 8 Rolldown Production Assets (`packages/studio/dist/assets`, `sourcemap: false`):**
  - **Zero `.js.map` source maps** (`sourceMapCount: 0`).
  - Every client JS chunk remains strictly below `320 kB` (`500 kB` Vite limit & well below Cloudflare Pages' `25 MiB` per-file ceiling):
    - `rolldown-runtime`: `590 B`, `paradox-labs-core`: `12,923 B`, `paradox-labs-resil`: `23,614 B`, `paradox-labs-repl`: `26,614 B`, `paradox-labs-cons`: `28,462 B`, `zod-vendor`: `91,804 B`, `react-vendor`: `218,235 B`, `paradox-engine`: `269,881 B`, `xyflow-vendor`: `284,678 B`, `index`: `307,864 B`, `paradox-protocols`: `313,275 B`.
  - Self-contained offline Web Worker bundle (`simulation.worker`): `702,832 B`.
- **Network Isolation & Offline Security:** Playwright verifies `0` non-origin network calls (`connect-src 'none'` CSP + Worker network-API lockdown), `0` console errors, prototype-pollution guards (`__proto__`/`constructor`/`prototype` stripped across JSON imports & snapshots), and IndexedDB `v3` scoped key isolation.
- **License & Package Hygiene (`Apache-2.0`):** Root + all `11` packages declare `"version": "0.5.0"`, `"license": "Apache-2.0"`, `"private": true`; official unmodified `LICENSE` + preserved attributions in `NOTICE`; `core`/`trace`/`metrics`/`faults`/`resilience`/`components`/`protocols`/`labs` contain zero external runtime dependencies; all third-party runtime packages are verified permissive (`MIT`, `ISC`, `BSD-3-Clause`) and pinned cleanly in `pnpm-lock.yaml`; `$0` external cloud/paid infrastructure added.

---

## 5. Known Limitations & Maintainer Release Gate Status

- **Protocol Scope Boundaries (`UQ-017`–`UQ-023`):** Consensus intentionally models canonical Figure 2 fixed odd membership (`{3, 5, 7}`), `DURABLE_ATOMIC_FSYNC` only (volatile consensus storage rejected), `READ_AS_LOG_ENTRY` + explicitly non-linearizable `STALE_LOCAL_READ` only (ReadIndex, lease reads, Pre-Vote, snapshot log compaction, dynamic membership `ADD_NODE`/`REMOVE_NODE`/`REMOVE_LINK`, Byzantine faults, and Paxos remain out of scope for `v0.5.0`; documented explicitly in [`KNOWN_LIMITATIONS.md`](./KNOWN_LIMITATIONS.md), [`CONSENSUS_SPEC.md`](./CONSENSUS_SPEC.md), and Studio `ModelDocsModal`).
- **Maintainer Release Gate (`AGENTS.md` §2):** **`release/v0.5.0` (`P5.0`–`P5.6`) is complete and release-ready.** Execution is **STOPPED prior to merging into `main`, applying `v0.5.0` Git tags, or creating any GitHub Release** pending explicit maintainer review and authorization.

---

## 6. Post-Release Dated Addendum (`2026-12-12`)

1. **Merge & Pre-Release Status Reconciled:** `release/v0.5.0` was approved, merged to `main` at `f4e4885561e05edcdc2aed72030e5ee24d688520`, tagged `v0.5.0`, published as a GitHub pre-release, and verified cleanly by `PARADOX Verification CI` Run `#48939404038`.
2. **Correction Note on §2.2 Lab 29 Comparison Slicing Measurement:** The historical entry in §2.2 above (`26.32 ms total across 1 slice`) resulted from a benchmark harness invocation that passed an ignored `{ timeBudgetMs: 8 }` option to `createBranchComparisonSession(...)` and omitted `(8, () => performance.now())` when calling `session.stepSlice()`, leaving `maxWallClockMs = Number.POSITIVE_INFINITY` and `nowMs = undefined`. Re-evaluating the compiled `f4e4885` `BranchComparisonSession` on Lab `29` with `session.stepSlice(8, () => performance.now())` executes cooperatively across **`4` slices** (`initMs: 1.03`, slice durations `8.35 ms`, `8.11 ms`, `8.04 ms`, and `5.44 ms`; progress fractions `0.773`, `0.853`, `0.914`, `1.0`). Historical §2.2 measurements above are preserved verbatim with this dated correction record (`v0.6.0` `P6.0`).

---

## 7. Post-Release Dated Integrity Addendum (`2026-12-26`, `v0.6.1`)

Historical sections above are preserved verbatim. During the `v0.6.1` pre-`v0.7.0` audit against `v0.6.0` (`0a93f2a`), the following Raft/verification caveats were reproduced and remediated on `release/v0.6.1` (see [`VERIFICATION_REPORT_v0.6.1.md`](./VERIFICATION_REPORT_v0.6.1.md)):
- **`D-01` (Follower `TERM_FENCE` ACK):** Under `DISK_FAILURE` rollback of a queued `LOG_APPEND`, a subsequent queued `TERM_FENCE` carrying `REPLY_APPEND_ENTRIES(success: true, matchIndex)` could falsely ACK beyond `durableState.log.length`.
- **`D-05` (`RaftInvariantMonitor` Independence):** §2.3 safety runs previously shared `computeSafeFollowerCommitIndex()` with `RaftNodeComponent` and omitted double-vote detection, uncommitted `ENTRY_APPLIED` rejection, scalar `logLength` durable-ACK checks, and `indirectViaIndex` anchor verification.
- **`D-06` (`raft-explorer.ts` Bounds & Signature):** `protocolSignature` previously omitted `commandDigest`, votes, pending persistence ops, outbound RPCs, and `nextIndex`/`matchIndex`; `advanceHarnessEpoch()` previously truncated at `80` events/epoch silently; and Log Matching checked equal-index digests rather than full prefixes `0..i`.
