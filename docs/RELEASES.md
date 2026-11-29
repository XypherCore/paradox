# PARADOX — Product Release Charters

This document defines the authoritative release charters across PARADOX's planned version sequence. No version begins implementation until the preceding release gate is approved and its explicit scope, non-goals, dependencies, phases, and release criteria are locked.

---

## Release Matrix

| Version | Branch | Classification | Primary Focus | Status |
| :--- | :--- | :--- | :--- | :--- |
| **`v0.0.1`** | `release/v0.0.1` | Internal Milestone | Architecture, specifications, governance, verified dependency/hosting research | Active |
| **`v0.1.0`** | `release/v0.1.0` | Public Technical Preview | Deterministic DES core, 5 core components, directional faults, Studio, local persistence, labs | Planned |
| **`v0.2.0`** | `release/v0.2.0` | Feature Release | Checkpoints, state restoration, experiment branching, explicit branch mutations, comparison | Planned |
| **`v0.3.0`** | `release/v0.3.0` | Feature Release | Primary-replica replication, eventual & stronger consistency models, replication invariants | Planned |
| **`v0.4.0`** | `release/v0.4.0` | Feature Release | Message queues, retry/backoff, circuit breakers, rate limiting, clock skew & disk faults | Planned |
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

## `v0.2.0` — Checkpoints and Timeline Branching

- **Branch:** `release/v0.2.0`
- **Dependencies:** `v0.1.0` released/merged on `main`.
- **Scope:** Persistent/named checkpoint capture (`SimulationSnapshot` with `engineVersion` guard), deterministic state restoration, timeline branching, explicitly recorded architecture mutations during branches (with strict rule that newly added stateful nodes start empty unless explicitly replicated/seeded), and side-by-side branch comparison views (metrics deltas + causal diff).
- **Explicit Non-Goals:** Cross-version checkpoint binary compatibility across differing `engineVersion` releases; replication/consensus protocols (`v0.3.0`–`v0.5.0`); cloud workspace sync.
- **Release Gate Criteria:** Snapshot-restore-branch equivalence tests pass across multiple sequential mutations; zero cross-branch state aliasing; Studio branch comparison verified via Playwright.

---

## `v0.3.0` — Replication and Consistency

- **Branch:** `release/v0.3.0`
- **Dependencies:** `v0.2.0` merged on `main`.
- **Scope:** Introduce `@paradox/protocols` Wave 1: Primary-replica replication (`ASYNC` vs `SEMI_SYNC`), monotonic LSN/version tracking, configurable replication lag over real bidirectional network links, eventual consistency and stale-read observability, stronger read-consistency configurations (e.g., primary-routed reads / read-your-writes / semi-sync ack tracking where faithfully implemented), documented assumptions/reference citations, and automated invariant test suites.
- **Explicit Non-Goals:** Multi-leader CRDTs, Raft/Paxos consensus (`v0.5.0`), claiming fidelity to commercial engines like PostgreSQL WAL or DynamoDB.
- **Release Gate Criteria:** Automated invariant tests prove stale reads under async lag, acknowledged-write loss under async primary crash, and durability preservation under semi-sync ack rules; reference replication labs pass.

---

## `v0.4.0` — Advanced Resilience & Extended Faults

- **Branch:** `release/v0.4.0`
- **Dependencies:** `v0.3.0` merged on `main`.
- **Scope:** `@paradox/protocols` Wave 2 & Extended Faults: Dedicated `MessageQueue` component (bounded queue, ack timeout/redelivery, dead-letter queue), client/service `Retry` + exponential backoff with deterministic seeded jitter, `CircuitBreaker` (`CLOSED`/`OPEN`/`HALF_OPEN`), `RateLimiter` (token bucket), plus advanced fault models (`CLOCK_SKEW` affecting virtual timestamps/lease checks where explicitly modeled, `DISK_FAILURE` / `STORAGE_IO_DEGRADATION`).
- **Explicit Non-Goals:** Distributed consensus/leader election (`v0.5.0`), external message broker wire protocols (Kafka/RabbitMQ emulation).
- **Release Gate Criteria:** Automated safety/liveness checks prove circuit breaker prevents downstream calls while `OPEN`, backoff + jitter mitigates synchronized retry storms, token bucket bounds steady-state throughput, and DLQ captures max-attempt overflows.

---

## `v0.5.0` — Distributed Coordination and Consensus *(Provisional)*

- **Branch:** `release/v0.5.0`
- **Dependencies:** `v0.4.0` merged on `main` + explicit architectural sign-off on protocol formal specifications.
- **Scope:** `@paradox/protocols` Wave 3: Explicit leader election and faithful consensus state machine implementation (e.g., Raft with election terms, persistent log/vote metadata, AppendEntries/RequestVote RPCs over real bidirectional links, split-vote/partition safety, quorum commit rules) with formal safety & liveness invariant verification and reference partition scenarios. Never label simplified voting as Raft or Paxos.
- **Explicit Non-Goals:** Byzantine fault tolerance (PBFT/HotStuff), production network transport bindings, commercial cluster management.
- **Release Gate Criteria:** Property/fault-injection tests verify Election Safety, Log Matching, Leader Completeness, and State Machine Safety across arbitrary asymmetric partitions and node crashes/restarts.
