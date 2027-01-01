# PARADOX — Product Release Charters

**Last Updated:** 2026-12-29  
This document defines the authoritative release charters across PARADOX's planned version sequence. No version begins implementation until the preceding release gate is approved and its explicit scope, non-goals, dependencies, phases, and release criteria are locked.

---

## Release Matrix

| Version | Branch | Classification | Primary Focus | Status |
| :--- | :--- | :--- | :--- | :--- |
| **`v0.0.1`** | `release/v0.0.1` | Internal Milestone | Architecture, specifications, governance, verified dependency/hosting research | Merged & Tagged (`v0.0.1`, `docs-v1`) |
| **`v0.1.0`** | `release/v0.1.0` | Public Technical Preview | Deterministic DES core, 5 core components, directional faults, Studio, local persistence, labs | Merged & Tagged (`v0.1.0` @ `3d284eb`) |
| **`v0.2.0`** | `release/v0.2.0` | Pre-Release / Feature Release | Checkpoints (`v2`), state restoration, experiment branching (`@paradox/branching`), mutations, comparison | Merged & Tagged (`v0.2.0` @ `497bac3`) |
| **`v0.3.0`** | `release/v0.3.0` | Feature Release | Primary-replica replication, epoch log recovery, consistency models, Studio workbench & pinned `$0` CI | Merged & Tagged (`v0.3.0` @ `97a42c0`) |
| **`v0.3.1`** | `release/v0.3.1` | Maintenance Hotfix | Studio IndexedDB `v3` bijective scoped storage isolation, atomic migration & `schemaVersion` repair | Merged (`8174797`, PR #5) |
| **`v0.4.0`** | `release/v0.4.0` | Feature Release | `@paradox/resilience`, `MessageQueue`, retries/budgets, circuit breakers, rate limiting, clock skew & disk faults | Merged & Tagged (`v0.4.0` @ `5652f7e`) |
| **`v0.5.0`** | `release/v0.5.0` | Feature Release | Fixed-membership Figure 2 Raft consensus, Schema `"1.3.0"`, consensus invariants, Studio Workbench, labs `20`–`29` | Merged & Tagged (`v0.5.0` @ `f4e4885`) |
| **`v0.6.0`** | `release/v0.6.0` | Extensibility Release | Environment-neutral `@paradox/sdk`, Node `@paradox/cli`, cooperative async, sequential sweeps, fail-closed assertions, bundled dist candidates & Studio interop | Merged & Tagged (`v0.6.0` @ `0a93f2a`) |
| **`v0.6.1`** | `release/v0.6.1` | Maintenance / Integrity Patch | Remediate reproduced `D-01`–`D-10`, `D-12a/b/c/d`, `D-13`, confirmed `D-14` defects; non-destructive IDB `v3` recovery; close mandatory CI gaps | Merged & Tagged (`v0.6.1` @ `f1b0d2a`) |
| **`v0.7.0`** | `release/v0.7.0` | Validation & Reliability Release | Independent `validation/` oracles, exact analytics (`D-11`), `D-12e`/`D-14c/d`/`D-15` fixes, `400`-seed Raft campaign, profiling & optimization (`P7.4`), compatibility & `STABILITY_POLICY.md`, deep CI gates | **Merged & Tagged (`v0.7.0` @ `6812215`)** |
| **`v0.8.0`** | `release/v0.8.0` | Hardening Release | Threat model, `main` deep CI fix (`H-01`), deterministic fuzzing (`10,000` cases), runtime stress & 2h soak harness, IDB `v3` & CLI IO hardening, CycloneDX SBOM, Studio `ErrorBoundary`/worker/a11y, `0` audit vulns (`R-06`), chunks `< 320,000 B` | **Complete Locally — `NO-GO` Strictly Pending Verified `UQ-040` 2h Soak File on Disk** |

---

## `v0.0.1` — Foundation and Technical Documentation

- **Branch:** `release/v0.0.1` (internal tags post-merge: `v0.0.1`, `docs-v1`; no public GitHub Release).
- **Scope:** Author complete repository governance (`AGENTS.md`, `README.md`, `CONTRIBUTING.md`, `CHANGELOG.md`) and 15 technical/planning documents (`docs/*.md`). Establish verified baseline decisions and unresolved questions.
- **Explicit Non-Goals:** Creating `package.json`, `tsconfig.json`, `packages/*`, production code, CI workflows, OSS license files, or GitHub Projects.
- **Release Gate Criteria:** All 19 documents internally consistent; links verified; adversarial review completed; explicit approval to merge to `main`.

---

## `v0.1.0` — Public Technical Preview

- **Branch:** `release/v0.1.0`
- **Dependencies:** Approved `v0.0.1` baseline on `main`.
- **Scope:**
  - Strict `pnpm` + `typescript@6.0.2` workspace (`@paradox/core`, `@paradox/trace`, `@paradox/metrics`, `@paradox/faults`, `@paradox/schema`, `@paradox/components`, `@paradox/labs`, `@paradox/studio`).
  - Deterministic DES engine (integer `SimTimeUs`, total `(timestampUs, priority, seq)` order, zero-time cycle guard, `SFC32`/`SplitMix32`, serializable `SimulationSnapshot` contract, recorded `(atTimeUs, afterSeq, commandSeq)` commands).
  - 5 core infrastructure components (`Client` single-attempt + timeout, `LoadBalancer` round-robin + active probes, `ApplicationServer` bounded FIFO queue + concurrency slots held across downstream calls + generation-guarded crash recovery, `Database` abstract read/write + pool, `BidirectionalNetworkLink` with independent `forward`/`reverse` config).
  - Fault injection (`NODE_CRASH`, `NODE_RECOVER`, `LINK_DISCONNECT`, `LINK_RECONNECT`, `LINK_LATENCY_SPIKE`, `LINK_PACKET_LOSS`) with `BOTH | FORWARD | REVERSE` targeting in schema/engine (Studio quick-fault default `BOTH`) + saturation via workload/capacity.
  - Causal tracing, explicitly defined simulated metrics, validated `ExperimentDefinitionV1` JSON import/export, IndexedDB persistence, Web Worker runtime with CSP-first isolation, PARADOX Studio UI, model documentation drawer, and reference labs.
- **Explicit Non-Goals:** Checkpoints/branching UI (`v0.2.0`), replication/consistency (`v0.3.0`), message queues/retry/circuit breakers/rate limiters (`v0.4.0`), consensus (`v0.5.0`), cloud DB, auth, payments, backend API, AI features, multi-user collaboration.
- **Release Gate Criteria:** Clean `pnpm install`, `typecheck`, `lint`, `build`; 100% determinism parity tests passing (Node continuous === single-step === snapshot-restore === Web Worker); Playwright E2E green including zero prohibited network requests; Cloudflare Pages static build verified `< 25 MiB` max chunk.

---

## `v0.2.0` — Checkpoints and Timeline Branching (`Divergence`)

- **Branch:** `release/v0.2.0`
- **Dependencies:** `v0.1.0` released/merged on `main` (`3d284eb`, tag `v0.1.0`).
- **Scope:**
  - Ninth workspace package `@paradox/branching` implementing [`BRANCHING_COMPARISON_SPEC.md`](./BRANCHING_COMPARISON_SPEC.md).
  - Hardened `SimulationSnapshotV2` (`snapshotFormatVersion: 2`, SHA-256 `snapshotDigest`, self-contained `effectiveConfig`, `traceAnchor`) decoupled from bulk historical logs.
  - Manual & opt-in fault/interval automatic checkpoints (`OFF` default, `maxAuto = 20`, protected `MANUAL`/`pinned`/`BRANCH_BASE`), deterministic restoration, immutable ancestor trace segments + branch-local suffixes, and `v0.1.0` schema compatibility (`>=0.1.0 <0.3.0`).
  - Explicitly allowlisted transactional architecture/config/workload/future-fault mutations with non-destructive capacity scale-down & causal removal rules.
  - Comparative analytics (`FULL_RUN` vs `SHARED_HORIZON`, explicit denominators, node `downtimeUs` availability, first-divergence trace locator), IndexedDB `v2`, and Studio branching workbench via single-worker sequential cooperative comparison.
- **Explicit Non-Goals:** Cross-version checkpoint binary compatibility across differing `engineVersion` releases; replication/consensus protocols (`v0.3.0`–`v0.5.0`); cloud workspace sync; authentication; payments; AI integrations; `$0` additional infra budget.
- **Release Gate Criteria:** Uninterrupted vs restored equivalence, 3x repeat restore isolation, parent immutability, all 11 mutation causality tests, storage exhaustion safety, Node/Worker/Chromium parity, Genesis regression suite, and Playwright E2E branching suite.

---

## `v0.3.0` — Replication and Consistency

- **Branch:** `release/v0.3.0` (branched off `main` @ `497bac3`)
- **Dependencies:** `v0.2.0` merged & tagged on `main` (`497bac3`).
- **Scope:** Baseline defect/digest remediation (`IncrementalSha256` cooperative slicing) plus `@paradox/protocols` Wave 1 (`P3.2`–`P3.5`): Primary-replica replication (`ASYNC` / `SEMI_SYNC` / `SYNC_ALL` with epoch identity `(epoch, lsn)`, log reconciliation, `DURABLE_WAL` / `VOLATILE_TAIL_LOSS`, Option A `RETURN_TIMEOUT_KEEP_LOCAL`), schema `"1.0.0"`/`"1.1.0"` compatibility, explicit consistency guarantees (`EVENTUAL`, `MONOTONIC_READS`, `READ_YOUR_WRITES`, `PRIMARY_LOCAL_READ`), checkpoint/branch determinism preservation, 7 replication labs (`05`–`11`), Studio replication workbench, pinned `$0` CI, and OSS readiness checklist.
- **Explicit Non-Goals:** Multi-leader CRDTs, Raft/Paxos consensus (`v0.5.0`), claiming fidelity to commercial engines like PostgreSQL WAL or DynamoDB, or claiming linearizability.
- **Release Gate Criteria:** Automated invariant tests prove stale reads under async lag, acknowledged-write loss under async volatile primary crash, uncertain timeout preservation without rollback, partitioned catch-up, counterfactual Divergence comparisons, Node/Worker/Chromium parity across all `11` labs, clean `frozen-lockfile` CI gates, and maintainer merge approval.

---

## `v0.4.0` — Advanced Resilience & Extended Faults

- **Branch:** `release/v0.4.0` (merged & tagged `v0.4.0` @ `5652f7e`, incorporating `v0.3.1`)
- **Dependencies:** `v0.3.0`, Apache-2.0 (`7e1168f`), and `v0.3.1` (`8174797`) merged on `main`.
- **Scope:** 11th zero-dep package `@paradox/resilience` (`TokenBucketRateLimiter` with exact `BigInt` remainder preservation, generation-aware `CircuitBreaker`, `RetryPolicyEngine` + `RetryBudgetTracker`, `BoundedIdempotencyCache`, `LocalClockModel`, `DiskIoFaultModel`, `ResilienceMonitor`, `assertAggregateResilienceBudget`), `MessageQueueComponent` (`AT_MOST_ONCE`/`AT_LEAST_ONCE`), client/app/database/primary/replica resilience integration, schema `"1.2.0"`, 5 counterfactual resilience branch mutations & `BranchResilienceComparison`, Studio queue/resilience UI & Rolldown bundle split, and `8` deterministic resilience labs (`12`–`19`). See [`docs/RESILIENCE_SPEC.md`](./RESILIENCE_SPEC.md).
- **Explicit Non-Goals:** Unverified `EXACTLY_ONCE` queue claims, distributed consensus/leader election (`v0.5.0`), external message broker wire protocols (Kafka/RabbitMQ emulation), cloud DBs, auth, or paid infra.
- **Release Gate Criteria:** Zero canonical-hash drift on `"1.0.0"`/`"1.1.0"`, all invariant/adversarial/scale checks (`12`–`19`), `19/19` Node vs Web Worker parity, Playwright Chromium E2E (`18/18`), clean offline `--frozen-lockfile` CI gates, and maintainer merge approval.

---

## `v0.5.0` — Distributed Coordination and Consensus (`main` @ `f4e4885`)

- **Branch:** `release/v0.5.0` (merged & tagged `v0.5.0` @ `f4e4885`)
- **Dependencies:** `v0.4.0` merged on `main` + `P5.0` baseline remediation + `P5.1` normative [`docs/CONSENSUS_SPEC.md`](./CONSENSUS_SPEC.md) & invariant harness (`DEC-030`).
- **Scope:** `@paradox/protocols` Wave 3 (`UQ-017`–`UQ-023`): Canonical Ongaro/Ousterhout Figure 2 fixed-membership (`{3,5,7}`) Raft (`Follower`/`Candidate`/`Leader`, `DURABLE_ATOMIC_FSYNC` serialized transitions with higher-term & obsolete-persist fencing, `RequestVote` & `AppendEntries` RPCs exclusively over bidirectional links, `matchedThrough` follower commit rule, Figure 8 prior-term commitment barrier, `READ_AS_LOG_ENTRY` + explicitly non-linearizable `STALE_LOCAL_READ`, independent 5-safety + persistence invariant verification, Schema `"1.3.0"`, Studio consensus workbench, bounded real-transition state exploration, and 10 reference labs `20`–`29`).
- **Explicit Non-Goals:** Optional Pre-Vote, `ReadIndex`, clock-based lease reads, dynamic membership / joint consensus, log compaction snapshots, volatile Raft storage, Byzantine fault tolerance (PBFT/HotStuff), production network transports, or `$` cloud infrastructure.
- **Release Gate Criteria (`Complete & Merged @ f4e4885`):** Independent invariant checkers (`ElectionSafety`, `LeaderAppendOnly`, `LogMatching`, `LeaderCompleteness`, `StateMachineSafety`, `PersistenceBoundary`), bounded real-transition state exploration (`raft-explorer.ts`), `100`-seed adversarial fault matrix, `29/29` Node/Worker determinism parity across all labs (`01`–`29`), `20/20` Playwright Chromium E2E specs, empirical verification report ([`VERIFICATION_REPORT_v0.5.0.md`](./VERIFICATION_REPORT_v0.5.0.md)), and maintainer merge/tag approval.

---

## `v0.6.0` — Extensibility (`release/v0.6.0` — `P6.0`–`P6.5` Complete)

- **Branch:** `release/v0.6.0` (branched off synchronized `main` @ `f4e4885561e05edcdc2aed72030e5ee24d688520`)
- **Dependencies:** `v0.5.0` merged on `main` + `P6.0` (`5cbb09e`) + `P6.1`–`P6.5` (`13` workspace packages, `DEC-031`–`DEC-036`).
- **Scope (`P6.0`–`P6.5`):** 13 workspace packages (`@paradox/sdk` Layer 6, `@paradox/cli` Layer 7), environment-neutral cooperative async execution (`CooperativeYieldScheduler`), strict `FAILED_INTERNAL` classification + `5>1>4>3>2>0` CLI exit precedence, sequential bounded sweeps (`concurrency: 1`, `BATCH_LIMIT_CEILINGS`), 5-state fail-closed declarative assertions, versioned `SdkRunResultV1`/`BatchReportV1` provenance (`RESULT_FORMAT_VERSION = "1.0.0"`), counterfactual-vs-independent comparison separation, offline isolated `@xyphercore/paradox` + `@xyphercore/paradox-cli` staging artifacts, Studio interoperability verification, empirical benchmarks (`< 512 MiB` 32-run consensus peak RSS), 6-runtime 29-lab cross-runtime parity, and runnable examples/docs.
- **Explicit Non-Goals:** Publishing to npm or altering registry settings without explicit approval, modifying `"private": true` on source manifests, raw `SimulationEngine` hooks or arbitrary JS plugins, public Raft explorer APIs, schema `"1.4.0"`, IndexedDB `v4`, parallel batch execution, cloud services, or `$` spend.
- **Release Gate Criteria (`Merged @ 0a93f2a`):** Preserved `v0.5.0` regression baseline + `P6.0` defect regression tests, SDK/CLI unit & 6-path cross-runtime parity tests (`verify:parity`), empirical batch RSS/throughput measurements ([`VERIFICATION_REPORT_v0.6.0.md`](./VERIFICATION_REPORT_v0.6.0.md)), isolated offline `.tgz` consumer verification (`verify:dist`), `9+1` verified runnable examples (`verify:examples`), Chromium E2E passing under strict CSP, documentation sync, and maintainer merge/tag approval.

---

## `v0.7.0` — Validation (`release/v0.7.0` — `P7.0`–`P7.6` Complete, Pending Maintainer Approval)

- **Branch:** `release/v0.7.0` (branched off synchronized `main` / tag `v0.6.1` @ `f1b0d2a56ba2b024bffa1dd027ec28e5713e7c7d`)
- **Scope (`P7.0`–`P7.6`):** Independent repository-local `validation/` oracle harness (no 14th package), `D-14c` standard Unicode SHA-256, `D-11` exact percentile/historical/truncation remediation, `D-12e` durable MQ ACK under slow disk I/O, Raft raw-evidence verification + `D-15` fix + enriched explorer + `400`-seed campaign, empirical optimization vs fresh `v0.6.1` baseline, `docs/STABILITY_POLICY.md` (`Draft — Pre-1.0.0`), `0.6.1 -> 0.7.0` non-destructive recovery checks, deep CI gates, fresh-checkout Actions workflow verification, and [`VERIFICATION_REPORT_v0.7.0.md`](./VERIFICATION_REPORT_v0.7.0.md).
- **Explicit Non-Goals:** New protocols, schema `"1.4.0"`, IndexedDB `v4`, approximate histograms/reservoir sampling, 14th workspace package, external dependencies, npm publication, `$` spend, or `v0.8.0`.
- **Gate Status (`P7.6`):** **Release Candidate Ready (`GO`)** — all verification gates, deep validation (`validation/evidence/v0.7.0-validation-evidence.json`), and fresh-checkout `paradox-gate.yml` passed cleanly. **STOP on `release/v0.7.0` awaiting maintainer merge/tag approval.**

---

## `v0.6.1` — Integrity Patch (`release/v0.6.1` — Merged & Tagged @ `f1b0d2a`)

- **Branch:** `release/v0.6.1` (branched off synchronized `main` / tag `v0.6.0` @ `0a93f2a3f9e14019e08a1fceb34d26dc56b52cd0`)
- **Scope:** Failing-first remediation of `D-01`–`D-10`, `D-12a/b/c/d`, `D-13`, and confirmed `D-14` items; `"0.6.1"` version bump preserving schemas `"1.0.0"`–`"1.3.0"`, `SnapshotV2`, `WorkspaceBundleV2`, and IndexedDB `v3`; non-destructive raw workspace export + declarative fallback load + flat save overwrite protection; CI coverage closure (`verify:dist`, `verify:examples`, `verify:parity`, 10-package zero-ext-dep check, expanded secret scan); and [`VERIFICATION_REPORT_v0.6.1.md`](./VERIFICATION_REPORT_v0.6.1.md).
- **Explicit Non-Goals:** New features/protocols, approximate percentile algorithms (`D-11` deferred to `v0.7.0`), schema `"1.4.0"`, IndexedDB `v4`, speculative perf rewrites, full `v0.7.0` validation harness, npm publication, or `$` spend.
- **Release Gate Criteria (`Complete — Pending Maintainer Merge/Tag Review`):** All `8` gates green (`74/74` Vitest / `332/332` tests, `verify:dist`, `verify:examples` `10/10`, `verify:parity` `29/29×6`, `test:e2e` `21/21`, license/zero-dep/secret audit), historical reports preserved with dated addenda, and maintainer merge/tag approval.
