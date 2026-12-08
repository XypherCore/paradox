# PARADOX — Product Release Charters

**Last Updated:** 2026-12-08  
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
| **`v0.4.0`** | `release/v0.4.0` | Feature Release | `@paradox/resilience`, `MessageQueue`, retries/budgets, circuit breakers, rate limiting, clock skew & disk faults | Complete on `release/v0.4.0` (`P4.1`–`P4.5`; Pending Maintainer Approval) |
| **`v0.5.0`** | `release/v0.5.0` | Provisional Release | Leader election and verifiable consensus algorithms (Raft/Paxos) | Provisional |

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

- **Branch:** `release/v0.4.0` (branched off synchronized `main` @ `8174797`)
- **Dependencies:** `v0.3.0`, Apache-2.0 (`7e1168f`), and `v0.3.1` (`8174797`) merged on `main`.
- **Scope:** 11th zero-dep package `@paradox/resilience` (`TokenBucketRateLimiter` with exact `BigInt` remainder preservation, generation-aware `CircuitBreaker`, `RetryPolicyEngine` + `RetryBudgetTracker`, `BoundedIdempotencyCache`, `LocalClockModel`, `DiskIoFaultModel`, `ResilienceMonitor`, `assertAggregateResilienceBudget`), `MessageQueueComponent` (`AT_MOST_ONCE`/`AT_LEAST_ONCE`), client/app/database/primary/replica resilience integration, schema `"1.2.0"`, 5 counterfactual resilience branch mutations & `BranchResilienceComparison`, Studio queue/resilience UI & Rolldown bundle split, and `8` deterministic resilience labs (`12`–`19`). See [`docs/RESILIENCE_SPEC.md`](./RESILIENCE_SPEC.md).
- **Explicit Non-Goals:** Unverified `EXACTLY_ONCE` queue claims, distributed consensus/leader election (`v0.5.0`), external message broker wire protocols (Kafka/RabbitMQ emulation), cloud DBs, auth, or paid infra.
- **Release Gate Criteria:** Zero canonical-hash drift on `"1.0.0"`/`"1.1.0"`, all invariant/adversarial/scale checks (`12`–`19`), `19/19` Node vs Web Worker parity, Playwright Chromium E2E (`18/18`), clean offline `--frozen-lockfile` CI gates, and maintainer merge approval.

---

## `v0.5.0` — Distributed Coordination and Consensus *(Provisional)*

- **Branch:** `release/v0.5.0`
- **Dependencies:** `v0.4.0` merged on `main` + explicit architectural sign-off on protocol formal specifications.
- **Scope:** `@paradox/protocols` Wave 3: Explicit leader election and faithful consensus state machine implementation (e.g., Raft with election terms, persistent log/vote metadata, AppendEntries/RequestVote RPCs over real bidirectional links, split-vote/partition safety, quorum commit rules) with formal safety & liveness invariant verification and reference partition scenarios. Never label simplified voting as Raft or Paxos.
- **Explicit Non-Goals:** Byzantine fault tolerance (PBFT/HotStuff), production network transport bindings, commercial cluster management.
- **Release Gate Criteria:** Property/fault-injection tests verify Election Safety, Log Matching, Leader Completeness, and State Machine Safety across arbitrary asymmetric partitions and node crashes/restarts.
