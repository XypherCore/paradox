# PARADOX — Version-Organized Engineering Roadmap

All implementation phases are organized strictly under their parent **product version branch (`release/vX.Y.Z`)**. Each phase defines all seven required engineering controls: **Objective**, **Required Deliverables**, **Dependencies**, **Technical Risks**, **Acceptance Criteria**, **Automated Verification Requirements**, and **Explicit Non-Goals**.

---

## Version `v0.0.1` — Foundation and Documentation (`release/v0.0.1`)

### Phase P0.1 — Architecture, Specification & Governance Foundation
1. **Objective:** Establish an unambiguous, reviewable architectural, behavioral, security, infrastructure, and roadmap specification before writing any code.
2. **Required Deliverables:** 19 documentation/governance files (`AGENTS.md`, `README.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, and 15 `docs/*.md` specs).
3. **Dependencies:** Master Product Specification v1.0; verified Nov 2026 dependency, license, and hosting research.
4. **Technical Risks:** Premature commitment to unverified tool versions; hidden ambiguity in concurrency/network/failure semantics causing rework in `v0.1.0`.
5. **Acceptance Criteria:** All 19 files internally consistent, zero code scaffolding present, open uncertainties isolated in `docs/DECISIONS.md`, internal links valid.
6. **Automated Verification Requirements:** `git branch --show-current === release/v0.0.1`; `git status` shows docs-only changes; Markdown relative link check passes with zero broken paths.
7. **Explicit Non-Goals:** Writing `package.json`, `tsconfig.json`, `packages/*`, production TypeScript, CI pipelines, OSS license files, or GitHub Projects.

---

## Version `v0.1.0` — Public Technical Preview (`release/v0.1.0`)

### Phase P1.1 — Workspace Scaffold & Runtime Toolchain Verification
1. **Objective:** Initialize the `pnpm` monorepo and empirically verify actual clean install, compilation, linting, bundling, and test runner execution for `typescript@6.0.2`, `pnpm@12.24.0`, and `eslint@10.11.0` (or documented `9.x` fallback).
2. **Required Deliverables:** Root `package.json` (`"private": true`, `packageManager`), `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.base.json` (no `baseUrl`, explicit `types`), `eslint.config.mjs`, `vitest.workspace.ts`, and empty package manifests for `core`, `trace`, `metrics`, `faults`, `schema`, `components`, `labs`, `studio`.
3. **Dependencies:** Merged `v0.0.1` documentation; Corepack `0.34.5` + Node `>=22.12.0` (`24.12.0`).
4. **Technical Risks:** Third-party ESLint plugins (e.g., `eslint-plugin-react-hooks`) rejecting `eslint@10.11.0` or `typescript@6.0.2` peer ranges; Vite 8 / Vitest 5 / `@vitest/web-worker` worker bundling quirks under strict TS.
5. **Acceptance Criteria:** Clean `pnpm install --frozen-lockfile` succeeds with zero unresolved peer errors; trivial smoke test executes in Node & `@vitest/web-worker`; license check confirms MIT/Apache-2.0/ISC/BSD only.
6. **Automated Verification Requirements:** `pnpm install --frozen-lockfile`, `pnpm -r typecheck`, `pnpm -r lint`, `pnpm -r build`, `pnpm test` (smoke).
7. **Explicit Non-Goals:** Implementing simulation engine logic, UI layouts, or protocol models.

### Phase P1.2 — Deterministic DES Engine, Trace & Metrics (`@paradox/core`, `@paradox/trace`, `@paradox/metrics`)
1. **Objective:** Build the framework-independent discrete-event simulation kernel, causal trace ledger, and explicitly defined metrics engine.
2. **Required Deliverables:** `SimTimeUs` microsecond clock, `O(log N)` indexed binary min-heap (`(timestampUs, priority, seq)`), same-timestamp zero-time cycle guard, `SFC32` + `SplitMix32` derived PRNG streams, `SimulationEngine` (`step`, `stepBatch`, `runToCompletion`, recorded external command queue, `snapshot`/`restore`, `ParadoxError`), `TraceStore` causal DAG indexer + canonical SHA-256 digest, `MetricsCollector` with `MetricDefinition` descriptors.
3. **Dependencies:** Phase P1.1 verified toolchain.
4. **Technical Risks:** Subtle snapshot restoration omissions (e.g., missing PRNG counter or `nextEventSeq`), floating-point leakage in latency calculations, unbounded heap/trace growth.
5. **Acceptance Criteria:** Zero external dependencies in `@paradox/core`; identical seed/config yields byte-identical canonical JSON & SHA-256 hash; continuous run === single-event `step()` loop === mid-run `snapshot()`/`restore()` continuation; deterministic zero-time cycle limit triggers cleanly.
6. **Automated Verification Requirements:** Vitest determinism matrix, property tests on heap ordering & cancellation, snapshot round-trip tests, boundary limit overflow tests (`>95%` branch coverage on `core`).
7. **Explicit Non-Goals:** Infrastructure components (`Client`, `LB`, etc.), JSON experiment file validation, or browser UI.

### Phase P1.3 — Experiment Schema, Validation & Fault Framework (`@paradox/schema`, `@paradox/faults`)
1. **Objective:** Implement the versioned declarative `ExperimentDefinitionV1` schema, security sanitization, semantic topology validator, and deterministic fault scheduling/command recording framework.
2. **Required Deliverables:** Zod-backed `ExperimentDefinitionV1` DTOs (`schemaVersion: "1.0.0"`), 2 MiB size guard, recursive prototype-pollution key rejection, semantic topology checks returning `ValidationIssue[]`, `FaultScheduler` (`NODE_CRASH`, `NODE_RECOVER`, `LINK_DISCONNECT`, `LINK_RECONNECT`, `LINK_LATENCY_SPIKE`, `LINK_PACKET_LOSS` with `BOTH | FORWARD | REVERSE` directional targeting), and `(atTimeUs, afterSeq, commandSeq)` command recording.
3. **Dependencies:** Phase P1.2 (`@paradox/core`, `@paradox/trace`).
4. **Technical Risks:** Incomplete semantic checks letting invalid/self-loop/orphaned graphs reach engine initialization; non-deterministic command replay ordering during paused vs running injections.
5. **Acceptance Criteria:** Malformed, oversized, prototype-polluted, or dangling topologies fail cleanly with structured `ValidationIssue[]`; live command recordings replay identically.
6. **Automated Verification Requirements:** Vitest fuzz/negative validation suite (malformed JSON, `__proto__`, >2 MiB payload, invalid schema version, dangling references, negative parameters) + command replay equivalence tests.
7. **Explicit Non-Goals:** Concrete component state machines or UI schema forms.

### Phase P1.4 — Core Infrastructure Components & Model Docs (`@paradox/components`)
1. **Objective:** Implement the 5 Section 8 virtual infrastructure models with exact concurrency, timeout, bidirectional network, crash/recovery behavior, and structured model documentation.
2. **Required Deliverables:** `ClientWorkloadComponent` (single-attempt + timeout), `LoadBalancerComponent` (round-robin + active probes over links), `ApplicationServerComponent` (bounded FIFO queue + concurrency slots held across downstream DB calls + generation-guarded crash semantics), `DatabaseComponent` (abstract read/write + pool), `BidirectionalNetworkLinkComponent` (independent `forward`/`reverse` latency/jitter/loss/FIFO/disconnect), `ComponentModelDoc` registry, and `hydrateExperiment` compiler in `@paradox/schema`.
3. **Dependencies:** Phases P1.2 and P1.3.
4. **Technical Risks:** Double-counting timed-out requests when late responses arrive; orphaned downstream DB responses corrupting post-crash App Server state; LB routing to dead nodes before probe window or failing to recover.
5. **Acceptance Criteria:** All 5 components satisfy documented failure/concurrency contracts; `ModelDoc` exists for every component specifying *What Is Modeled* and *Intentional Abstractions*.
6. **Automated Verification Requirements:** Behavioral unit/integration suites verifying cascading DB saturation, silent link drops vs client timeouts, LB probe failover & recovery, per-direction (`FORWARD`/`REVERSE`) link degradation, and full snapshot/restore parity across active queues/in-flight packets.
7. **Explicit Non-Goals:** Retries (`v0.4.0`), circuit breakers (`v0.4.0`), replication (`v0.3.0`), message queues (`v0.4.0`).

### Phase P1.5 — Reference Preview Labs & Headless Parity (`@paradox/labs`)
1. **Objective:** Author curated, deterministic reference experiments exercising all core components and fault models, plus cross-runtime Node vs Web Worker determinism tests.
2. **Required Deliverables:** Reference lab definitions + automated scenario assertions (`01-healthy-three-tier`, `02-db-saturation-cascade`, `03-node-crash-failover`, `04-network-partition-directional`).
3. **Dependencies:** Phase P1.4.
4. **Technical Risks:** Brittle hardcoded metric thresholds in tests if PRNG or default configs shift; hidden performance bottlenecks in 100k-event scenarios.
5. **Acceptance Criteria:** All 4 reference labs validate cleanly, terminate deterministically, satisfy behavioral assertions, and match canonical trace digests between Node and `@vitest/web-worker`.
6. **Automated Verification Requirements:** Vitest lab assertion suite + Node vs `@vitest/web-worker` canonical digest parity + execution benchmark verifying 100k-event simulation completes within practical local budget.
7. **Explicit Non-Goals:** Protocol-specific labs (replication/circuit-breaker labs arrive in `v0.3.0`/`v0.4.0`).

### Phase P1.6 — PARADOX Studio UI, Worker Runtime & IndexedDB (`@paradox/studio`)
1. **Objective:** Build the PARADOX Studio web application with strict Worker/CSP isolation, local IndexedDB persistence, React Flow canvas, configuration/fault inspectors, and virtualized observability workbench.
2. **Required Deliverables:** Module Web Worker (`simulation.worker.ts`) with 8ms slice scheduler + `<= 30 Hz` snapshot throttling + network API defense-in-depth + runaway watchdog cancel/reset; IndexedDB store; Zustand store; 5-zone graphite/charcoal UI (`TopToolbar`, `LeftSidebar`, `TopologyCanvas` with real in-flight edge telemetry, `RightInspector` locking structural edits while running/paused, `FaultInjectionPanel` defaulting quick-faults to `BOTH` with directional selector, `BottomWorkbench` with `@tanstack/react-virtual` Event Stream, Causal Trace DAG viewer, Deterministic SVG Charts, Model Docs modal, Import/Export modal with confidentiality warning, and `PARADOX — Engineered by XypherCore` branding).
3. **Dependencies:** Phase P1.5.
4. **Technical Risks:** UI frame drops from unthrottled worker messages or large trace DOM lists; Vite `?worker` bundling issues under strict CSP (`worker-src 'self' blob:`, `connect-src 'none'`); accidental structural edits mid-run desyncing engine state.
5. **Acceptance Criteria:** Studio renders smoothly at `1440x900` and `1024x768`, zero idle fake animations, every visual metric/packet derives from engine snapshots, IndexedDB persists across reloads, structural edits disabled with clear Reset prompt during runs.
6. **Automated Verification Requirements:** React component/store Vitest tests (`@vitest/web-worker` integration), production Vite bundle build check (`dist/` max single file well under Cloudflare Pages 25 MiB cap).
7. **Explicit Non-Goals:** Timeline branching UI (`v0.2.0`), server-side API/Pages Functions, cloud sync.

### Phase P1.7 — E2E Browser Verification, Security Audit & Preview Readiness
1. **Objective:** Validate full end-to-end Studio behavior, security isolation, and Cloudflare Pages static deployment readiness.
2. **Required Deliverables:** Playwright E2E suite, production CSP header config (`_headers` for Cloudflare Pages + HTML meta policy), `docs/KNOWN_LIMITATIONS.md` (or section in `PROGRESS.md`), release verification report.
3. **Dependencies:** Phase P1.6.
4. **Technical Risks:** Playwright CSP blocking local preview harness if configured improperly; subtle IndexedDB race conditions on reload; bundle bloat exceeding perf targets.
5. **Acceptance Criteria:** All Playwright journeys pass on production Vite preview build; `page.on('request')` proves zero outbound non-origin network calls; Node vs Chromium Web Worker digests match; zero console errors; keyboard accessibility verified.
6. **Automated Verification Requirements:** `pnpm test`, `pnpm test:e2e`, `pnpm -r typecheck`, `pnpm -r lint`, `pnpm -r build`.
7. **Explicit Non-Goals:** Deploying publicly without explicit user approval or adding OSS licensing.

---

## Version `v0.2.0` — Checkpoints and Timeline Branching (`release/v0.2.0`)

### Phase P2.1 — Checkpoint Store & Branch Tree Core
1. **Objective:** Extend core/persistence with named checkpoint storage, deterministic state restoration, and multi-branch run tree tracking (explicitly enforcing same-`engineVersion` snapshot matching).
2. **Required Deliverables:** `CheckpointManager` (`captureCheckpoint`, `restoreCheckpoint`, `forkBranch`), `BranchMutationCommand` log, strict `engineVersion`/`snapshotFormatVersion` mismatch rejection errors, IndexedDB `checkpoints` store (separated cleanly from experiment definitions).
3. **Dependencies:** `v0.1.0` merged on `main`.
4. **Technical Risks:** IndexedDB quota exhaustion from storing large raw event queues/traces in multiple checkpoints; subtle state aliasing between parent and forked branch objects.
5. **Acceptance Criteria:** Forked branches share zero mutable object references with parent checkpoints; incompatible snapshot versions fail cleanly with actionable errors; restoring a checkpoint and continuing reproduces exact pre-fork behavior until a branch mutation diverges.
6. **Automated Verification Requirements:** Deep-clone isolation tests, checkpoint version-mismatch tests, multi-branch determinism parity tests in Vitest.
7. **Explicit Non-Goals:** Cross-version binary checkpoint migration across future engine releases.

### Phase P2.2 — Explicit Branch Architecture Mutations
1. **Objective:** Enable structural topology/capacity edits at branch creation or paused branch points as explicit recorded simulation operations adhering to physical causality (new replicas/nodes start empty unless synced).
2. **Required Deliverables:** `AddNodeMutation`, `RemoveNodeMutation`, `UpdateConfigMutation`, `UpdateLinkMutation` recorded on branch timeline with `(atTimeUs, afterSeq, commandSeq)`; engine hot-reconfiguration handlers cleanly draining/aborting removed entities.
3. **Dependencies:** Phase P2.1.
4. **Technical Risks:** Removing a node that has in-flight messages or pending timeouts leaving dangling references in the event heap.
5. **Acceptance Criteria:** Removed nodes/links cleanly abort/cancel dependent pending work without crashing; newly introduced nodes start cleanly without fabricated prior state; branch replay reproduces exact mutated timeline.
6. **Automated Verification Requirements:** Mutation-mid-flight invariant tests + replay equivalence tests.
7. **Explicit Non-Goals:** Distributed protocol replication catch-up (covered in `v0.3.0`).

### Phase P2.3 — Studio Timeline Branching & Comparison UI
1. **Objective:** Add interactive checkpoint markers, branch tree navigation, and side-by-side branch comparison (metrics deltas and causal divergence inspection) to PARADOX Studio.
2. **Required Deliverables:** Timeline checkpoint/branch visualizer, branch switcher, side-by-side metrics/trace comparison panel, Playwright E2E branch comparison tests.
3. **Dependencies:** Phase P2.2.
4. **Technical Risks:** Visual clutter on timeline scrubber with many branches; memory pressure keeping multiple branch trace summaries open simultaneously.
5. **Acceptance Criteria:** Engineers can checkpoint, inject alternative faults or mutations on a branch, run both branches, and inspect exact quantitative metric differences and divergence points.
6. **Automated Verification Requirements:** Vitest store/comparison unit tests + Playwright E2E branching workflow suite.
7. **Explicit Non-Goals:** Multi-user remote branch sharing.

---

## Version `v0.3.0` — Replication and Consistency (`release/v0.3.0`)

### Phase P3.1 — `@paradox/protocols` Package Foundation & Primary-Replica Model
1. **Objective:** Introduce `@paradox/protocols` with formal protocol documentation/invariant contracts and implement Primary-Replica replication (`ASYNC` and `SEMI_SYNC`) over real bidirectional network links.
2. **Required Deliverables:** `@paradox/protocols` workspace package, `ProtocolDoc` + `InvariantCheck` framework, `ReplicatedDatabaseGroup` (`Primary` + `Replica` nodes with monotonic LSN/version log, replication stream over bidirectional links, configurable `replicationMode: 'ASYNC' | 'SEMI_SYNC'`).
3. **Dependencies:** `v0.2.0` merged on `main`.
4. **Technical Risks:** Mixing abstract replication logic with commercial DB claims (must explicitly document abstractions); failing to route replication traffic through real `BidirectionalNetworkLink`s so partitions bypass lag.
5. **Acceptance Criteria:** Replication traffic traverses configured links with real latency/loss/directional partitions; Primary crash before async replication visibly loses unshipped writes while semi-sync ack protects confirmed writes up to configured ack quorum.
6. **Automated Verification Requirements:** Vitest replication unit & directional-partition tests verifying LSN tracking and ack semantics.
7. **Explicit Non-Goals:** Multi-primary conflict resolution, Raft/Paxos leader election (`v0.5.0`).

### Phase P3.2 — Consistency Models, Invariant Suite & Replication Labs
1. **Objective:** Implement explicit read-routing consistency modes (eventual replica reads vs primary-routed strong reads / read-your-writes session tokens), automated consistency invariant assertions, and reference labs + Studio replication telemetry.
2. **Required Deliverables:** Consistency policy models, automated invariant checks (`StaleReadDetector`, `ReadYourWritesChecker`, `UnreplicatedWriteLossChecker`), Studio replica lag/LSN badges, and 2 reference replication labs.
3. **Dependencies:** Phase P3.1.
4. **Technical Risks:** Misrepresenting eventual consistency timing guarantees; UI clutter displaying LSN/lag metrics.
5. **Acceptance Criteria:** Reference labs deterministically reproduce stale reads under async lag/partitions and prove strong/read-your-writes modes avoid stale values (with explicit latency/availability trade-off).
6. **Automated Verification Requirements:** Protocol invariant property tests + Playwright E2E replication lab verification.
7. **Explicit Non-Goals:** Linearizable consensus across arbitrary failovers (`v0.5.0`).

---

## Version `v0.4.0` — Advanced Resilience & Extended Faults (`release/v0.4.0`)

### Phase P4.1 — Bounded Message Queue Infrastructure
1. **Objective:** Add dedicated asynchronous `MessageQueue` broker component (`enqueue`, `deliver`, `ack`, `ackTimeoutMs` redelivery, `maxDeliveryAttempts` -> Dead-Letter Queue).
2. **Required Deliverables:** `MessageQueueComponent`, consumer pull/push dispatch semantics, DLQ tracking, model documentation, queue depth/lag/DLQ metrics.
3. **Dependencies:** `v0.3.0` merged on `main`.
4. **Technical Risks:** Consumer ack timeout race with in-flight duplicate deliveries causing ambiguous metrics unless delivery attempt IDs are tracked explicitly.
5. **Acceptance Criteria:** Bounded queue enforces capacity/backpressure; unacked messages redeliver after `ackTimeoutMs` up to `maxDeliveryAttempts` and route cleanly to DLQ thereafter.
6. **Automated Verification Requirements:** Vitest duplicate-delivery, crash-before-ack, and DLQ overflow tests.
7. **Explicit Non-Goals:** Partitioned consumer groups or distributed log compaction.

### Phase P4.2 — Resilience Policies: Retry/Backoff, Circuit Breaker & Rate Limiter
1. **Objective:** Implement verifiable traffic-resilience policies inside `@paradox/protocols` and wire them into Client/Application Server outbound/inbound paths.
2. **Required Deliverables:** `RetryPolicy` (exponential backoff + seeded full/equal jitter, retry budgets), `CircuitBreaker` (`CLOSED`/`OPEN`/`HALF_OPEN`), `TokenBucketRateLimiter` (lazy virtual-time continuous refill), plus automated safety/liveness checks and comparative reference labs (e.g., Retry Storm vs Backoff + Circuit Breaker).
3. **Dependencies:** Phase P4.1 (shares protocol registry/metrics hooks).
4. **Technical Risks:** Unbounded retry amplification triggering event-queue limits unless retry budgets and bounded limits interact predictably; off-by-one window bugs in `HALF_OPEN` probe gating.
5. **Acceptance Criteria:** Automated invariant checks prove `OPEN` circuit blocks 100% of downstream attempts until `openDurationMs`, token bucket enforces exact burst + refill bounds, and jittered backoff de-synchronizes retry spikes deterministically.
6. **Automated Verification Requirements:** Vitest invariant & storm-mitigation tests + Playwright E2E comparative lab run.
7. **Explicit Non-Goals:** Distributed global rate-limiting coordination (`v0.5.0` or custom composition).

### Phase P4.3 — Advanced Fault Models: Clock Skew & Storage/Disk Failures
1. **Objective:** Introduce carefully scoped virtual clock-skew offsets per node (distinct from engine simulation time) and explicit storage/disk degradation & failure faults.
2. **Required Deliverables:** Per-node `localClockOffsetUs` / `driftPpm` read by lease/timestamp-sensitive checks (`CLOCK_SKEW_FAULT`), `DISK_FAILURE` / `DISK_SLOW_IO` fault models on Database/Replicated/Queue storage components, documented assumptions, and Studio inspector controls.
3. **Dependencies:** Phase P4.2.
4. **Technical Risks:** Confusing engine virtual time (`SimTimeUs`, always strictly global/monotonic) with simulated node local wall-clock estimates (which can skew/jump); failing to enforce determinism under drift math.
5. **Acceptance Criteria:** Engine scheduling remains strictly deterministic on `SimTimeUs` while node-local clock inspections cleanly expose skew/lease anomalies; disk faults deterministically fail or degrade persistence operations.
6. **Automated Verification Requirements:** Vitest determinism parity + lease/disk fault invariant tests.
7. **Explicit Non-Goals:** NTP protocol packet simulation.

---

## Version `v0.5.0` — Distributed Coordination and Consensus *(Provisional)* (`release/v0.5.0`)

### Phase P5.1 — Consensus Specification & Formal Invariant Harness
1. **Objective:** Finalize formal specification, explicit assumptions, reference literature mapping, and automated property-based safety/liveness test harness prior to writing consensus code.
2. **Required Deliverables:** Consensus specification update in `docs/COMPONENT_MODELS.md` (explicitly targeting faithful Raft semantics), safety invariant checkers (`ElectionSafety`, `LogMatching`, `LeaderCompleteness`, `StateMachineSafety`), and deterministic partition/rejoin test generator.
3. **Dependencies:** `v0.4.0` merged on `main` + explicit user sign-off on `v0.5.0` charter.
4. **Technical Risks:** Introducing a simplified voting toy and mislabeling it as Raft/Paxos (strictly prohibited by Master Spec Section 12).
5. **Acceptance Criteria:** All consensus invariants formally specified and unit-tested against synthetic trace histories before node state machine implementation.
6. **Automated Verification Requirements:** Vitest property harness checking safety/liveness violation detection on positive and negative synthetic traces.
7. **Explicit Non-Goals:** Byzantine fault tolerance or non-verified protocol approximations.

### Phase P5.2 — Faithful Leader Election & Log Replication Engine
1. **Objective:** Implement the verified Raft consensus cluster node model (`Follower`/`Candidate`/`Leader`, randomized election timeouts via node PRNG streams, `RequestVote` & `AppendEntries` RPCs over bidirectional links, term fencing, quorum commit index advancement).
2. **Required Deliverables:** `RaftNodeComponent` + `ConsensusCluster` integration, full snapshot/restore serialization of persistent consensus state (`currentTerm`, `votedFor`, `log[]`) separate from volatile state, Studio consensus inspection overlay (term, role, commit index, log replication table), and reference consensus labs (split vote, leader partition, minority stagnation vs majority recovery).
3. **Dependencies:** Phase P5.1.
4. **Technical Risks:** Subtle persistence violation across node crash/restart (accidentally wiping `votedFor`/`currentTerm` on crash breaks Election Safety!); state-explosion in consensus trace size.
5. **Acceptance Criteria:** Exhaustive randomized-seed partition & crash matrix passes 100% of safety invariants and achieves liveness once majority quorum link connectivity is restored; zero non-volatile state corruption across crashes.
6. **Automated Verification Requirements:** Multi-seed adversarial fault matrix in Vitest + Playwright E2E consensus lab verification.
7. **Explicit Non-Goals:** Dynamic cluster membership reconfiguration (joint consensus) unless explicitly added to `v0.5.0` scope at charter review.
