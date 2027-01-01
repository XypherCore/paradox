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
1. **Objective:** Initialize the `pnpm` monorepo and empirically verify actual clean install, compilation, linting, bundling, and test runner execution for `typescript@6.0.2`, `pnpm@12.23.0`, and `eslint@10.16.0` (verified cleanly over `9.x` fallback).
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

## Version `v0.2.0` — Checkpoints and Timeline Branching (`release/v0.2.0` — Complete)

### Phase P2.1 — Kernel Snapshot v2 Hardening, Integrity & Determinism Foundation
1. **Objective:** Fix all audited `v0.1.0` shallow-copy, restoration validation, fault dispatch ID tracking, and component downtime gaps while delivering integrity-checked `SimulationSnapshotV2` (`snapshotFormatVersion: 2`).
2. **Required Deliverables:** Deep-cloned restore paths across `@paradox/core`, `@paradox/trace`, `@paradox/metrics`, `@paradox/faults`, `@paradox/components`; `SimulationSnapshotV2` with `snapshotDigest` and `traceAnchor`; `IndexedEventMinHeap.cancelWhere`; tracked dispatch IDs in `FaultSchedulerComponent`; `downtimeUs` availability tracking in `MetricsCollector`.
3. **Dependencies:** Verified `v0.1.0` merged on `main` (`3d284eb`, tag `v0.1.0`).
4. **Technical Risks:** Deep-cloning large pending heaps impacting restore latency; breaking `v0.1.0` component snapshot tests on stricter schema checks.
5. **Acceptance Criteria:** Zero mutable snapshot aliasing across 3x restore; 1-byte tamper fails with `SNAPSHOT_INTEGRITY_FAILED`; `v0.1.0` snapshot throws `INCOMPATIBLE_SNAPSHOT_VERSION`.
6. **Automated Verification Requirements:** Vitest deep-clone non-aliasing, tamper rejection, mid-timestamp restore parity, and snapshot timing baseline.
7. **Explicit Non-Goals:** Multi-branch tree management, mutations, IndexedDB `v2`, Studio UI.

### Phase P2.2 — Schema Compatibility, Checkpoints & Branching Core (`@paradox/branching`)
1. **Objective:** Introduce `@paradox/branching`, backward-compatible `v0.1.0` schema validation (`>=0.1.0 <0.3.0`), manual/auto `CheckpointManager` (`maxAuto = 20`, protected anchors), and isolated `BranchManager` with immutable ancestry trace segments.
2. **Required Deliverables:** `@paradox/branching` package (`CheckpointManager`, `BranchManager`, `TraceLineageStore`, `ExperimentWorkspaceBundleV2Schema`); semantic `engineCompatibility` checks; abort-state checkpoint guard (`ABORTED_SAFETY_TIMEOUT`/`ABORTED_USER_CANCEL` disallowed).
3. **Dependencies:** Phase P2.1.
4. **Technical Risks:** Trace sequence off-by-one during ancestry + suffix stitching under `RING_BUFFER` eviction.
5. **Acceptance Criteria:** Unmutated fork matches parent hashes; parent checkpoints stay byte-identical; Genesis regression suite passes.
6. **Automated Verification Requirements:** Vitest branch isolation, FIFO auto-eviction, bundle tamper/limit tests, and stitched trace integrity tests.
7. **Explicit Non-Goals:** Branch mutations (`P2.3`), comparative analytics (`P2.3`), Studio UI.

### Phase P2.3 — Explicit Branch Mutation Engine & Comparative Analytics
1. **Objective:** Implement transactional allowlisted branch mutations (`applyBranchMutationBatch`) enforcing physical causality and the deterministic `compareBranches` analytics + first-divergence locator.
2. **Required Deliverables:** Dynamic reconfiguration/drain handlers across components & `FaultSchedulerComponent`; 11 allowlisted mutation handlers + validations; `compareBranches` (`FULL_RUN` & `SHARED_HORIZON` windows, denominators, latency/utilization/availability deltas, first-divergence diff).
3. **Dependencies:** Phase P2.2.
4. **Technical Risks:** Dangling heap events or client orphans during mid-flight node/link removals; PRNG divergence misattribution.
5. **Acceptance Criteria:** Non-destructive scale-down, clean mid-flight removal, `PAST_MUTATION_REJECTED`, deterministic replay of mutated branches, lab comparison suites passing.
6. **Automated Verification Requirements:** Vitest mutation causality matrix across all 5 components/links, replay parity, and comparative lab suites.
7. **Explicit Non-Goals:** Studio UI panels, IndexedDB `v2`, Web Worker orchestration.

### Phase P2.4 — Worker Protocol Extension & IndexedDB `v2` Workspace Persistence
1. **Objective:** Extend `simulation.worker.ts` (single active engine + sequential cooperative `8 ms` comparison runner), upgrade `paradox-studio-db` (`v1 -> v2`) with atomic multi-store commits & quota recovery, and bind workspace state in `studio-store.ts`.
2. **Required Deliverables:** Extended `worker-protocol.ts`, `simulation.worker.ts`, `IndexedDbWorkspaceRepository`, `ExperimentWorkspaceBundleV2` JSON IO.
3. **Dependencies:** Phase P2.3.
4. **Technical Risks:** Watchdog timeouts during `COMPARE_BRANCHES`; multi-tab IDB upgrade blocking (`onversionchange`); branch switch memory growth.
5. **Acceptance Criteria:** Worker lockdown holds across new commands; Node vs `@vitest/web-worker` branch parity passes; IDB quota errors preserve prior workspace intact.
6. **Automated Verification Requirements:** `@vitest/web-worker` branch parity, IDB `v1->v2` upgrade + quota exhaustion + corrupt record tests, Zustand store tests.
7. **Explicit Non-Goals:** React UI components (`P2.5`).

### Phase P2.5 — PARADOX Studio Branching Workbench, Full E2E & Release Docs
1. **Objective:** Ship interactive Checkpoint Toolbar, Visual Branch Tree, Fork & Mutate `<dialog>`, `Branch Compare` workbench tab, full Playwright E2E/CSP verification, and release docs (`v0.2.0`).
2. **Required Deliverables:** UI components across `TopToolbar`, `LeftSidebar`, `TopologyCanvas`, `RightInspector`, `ForkMutateModal`, `BranchCompareTab`, `MetricsTimelineTab`, `ImportExportModal`; full E2E journeys; synced documentation & `VERIFICATION_REPORT_v0.2.0.md`.
3. **Dependencies:** Phase P2.4.
4. **Technical Risks:** Regressing smooth node dragging (`measured` identity) or CSP inline-style/eval rules; exceeding `dist/` chunk budgets.
5. **Acceptance Criteria:** Full checkpoint->fork->mutate->compare->reload->import/export E2E flow passes with `0` CSP violations, `0` outbound requests, `1024x768` responsiveness, and smooth drag preservation.
6. **Automated Verification Requirements:** `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `pnpm test:e2e`, Chromium Node-vs-Worker parity, Cloudflare asset check.
7. **Explicit Non-Goals:** Merging `release/v0.2.0` into `main`, tagging `v0.2.0`, or starting `v0.3.0`.

---

## Version `v0.3.0` — Replication and Consistency (`release/v0.3.0` — Complete)

### Phase P3.1 — Baseline Hardening, Bug Fixes & Digest Remediation
1. **Objective:** Remediate the synchronous comparison digest bottleneck and audited `v0.2.0` defects, align version/schema compatibility boundaries (`>=0.1.0 <0.4.0`), and establish an audit-clean `release/v0.3.0` baseline before introducing `@paradox/protocols`.
2. **Required Deliverables:** Streaming `IncrementalSha256` (`@paradox/core`) verified against NIST FIPS 180-4 vectors and chunk splits, cooperative sliced `createIncrementalTraceDigestRunner` (`@paradox/trace`) + sliced comparison hashing/divergence scanning (`@paradox/branching`), snapshot canonical hash reuse (`snapshot-v2.ts`), fixes for `ImportExportModal`, `BranchCompareTab` (`* 100`), `EventStreamTab`, `FaultInjectionPanel`, `REMOVE_NODE` future command purge, `UPDATE_NODE_PROCESSING` downstream clearing, IndexedDB incompatible-workspace preservation, and updated ADRs/docs.
3. **Dependencies:** `v0.2.0` merged & tagged on `main` (`497bac3`).
4. **Technical Risks:** Incremental UTF-8/SHA-256 state divergence on multi-byte Unicode or empty inputs; double-hashing regressions in comparison workers; breaking load/visibility of legacy `v0.1.0`/`v0.2.0` definitions or silently purging incompatible saved `v0.2.0` workspaces.
5. **Acceptance Criteria:** `IncrementalSha256` matches NIST FIPS 180-4 and `sha256Hex` identically across chunk boundaries; synchronous `compareBranches` and sliced `createBranchComparisonSession` remain bit-identical while yielding across cooperative ~8 ms target slices; all audited `v0.2.0` defects have passing regression tests.
6. **Automated Verification Requirements:** `pnpm install --frozen-lockfile --offline`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:e2e`.
7. **Explicit Non-Goals:** Adding `@paradox/protocols` replication components, modifying schema `"1.1.0"`, or touching CI workflows in P3.1.

### Phase P3.2 — `@paradox/protocols` Package Foundation & Primary-Replica Engine
1. **Objective:** Introduce `@paradox/protocols` as Layer 3 tenth workspace package (`components -> protocols -> schema -> branching -> labs -> studio`) with primary-replica replication state machines (`ASYNC`, `SEMI_SYNC`), epoch identity `(epoch, lsn)`, log reconciliation, `DURABLE_WAL`/`VOLATILE_TAIL_LOSS` recovery, Option A `RETURN_TIMEOUT_KEEP_LOCAL`, and invariant detectors.
2. **Required Deliverables:** `@paradox/protocols`, `ProtocolDoc`, primary/replica state machines routing over real `BidirectionalNetworkLink`s, stale-message & contradictory mode/ack rejection, and adversarial Vitest protocol suite.
3. **Dependencies:** Phase P3.1 review approval.
4. **Technical Risks:** Mixing epoch log identities on divergent tails; conflating `LOG_RECEIVED` with durable persistence; bypassing network links or claiming linearizability.
5. **Acceptance Criteria:** Replication traverses real links, preserves `(epoch, lsn)` uniqueness, enforces ack policies honestly, and passes adversarial partition/crash/rejoin matrix.
6. **Automated Verification Requirements:** Protocol unit & adversarial fault-matrix Vitest suites.
7. **Explicit Non-Goals:** Schema `"1.1.0"` UI wiring, multi-primary CRDTs, Raft/Paxos consensus (`v0.5.0`).

### Phase P3.3 — Schema `"1.1.0"`, Hydrator, Snapshot Integration & Branching Support
1. **Objective:** Add Schema `"1.1.0"` validation & replication hydration while keeping `"1.0.0"` intact, preserve complete replication state across `SimulationSnapshotV2` checkpoints, and enforce branch mutation rules without retroactive durability fabrication.
2. **Required Deliverables:** `"1.0.0"` + `"1.1.0"` validator/hydrator, replication state snapshot/restore parity, and replication branch mutation guards/tests.
3. **Dependencies:** Phase P3.2.
4. **Technical Risks:** Schema `"1.0.0"` regressions or missing timers/watermarks/epochs inside snapshots.
5. **Acceptance Criteria:** Checkpointing mid-replication matches uninterrupted runs bit-for-bit; `"1.0.0"` Genesis/Divergence tests remain green.
6. **Automated Verification Requirements:** Schema negative/migration tests, checkpoint replay parity tests, mutation invariant tests.
7. **Explicit Non-Goals:** Consistency routing UX & labs (Phase P3.4) or Studio UI/CI (Phase P3.5).

### Phase P3.4 — Consistency Models, Verification Invariants & Reference Labs
1. **Objective:** Implement explicit read-routing & session consistency models (`EVENTUAL`, `READ_YOUR_WRITES`, `MONOTONIC_READS`, `PRIMARY_ROUTED`), distinguish expected stale reads vs session anomalies vs enforced violations, specify concurrent same-session ordering, and publish deterministic replication reference labs.
2. **Required Deliverables:** Session consistency tracker & invariant detectors, 2–3 reference replication labs with counterexamples and honest limitations, and worker/Node parity proof.
3. **Dependencies:** Phase P3.3.
4. **Technical Risks:** Overclaiming linearizability or misclassifying expected async staleness as a bug.
5. **Acceptance Criteria:** Reference labs deterministically expose async stale reads, primary crash tail loss vs semi-sync/durable guarantees, and session watermark enforcement across Node & Web Worker.
6. **Automated Verification Requirements:** Consistency property/invariant tests, concurrent session ordering tests, and worker parity suite.
7. **Explicit Non-Goals:** Multi-leader consensus (`v0.5.0`).

### Phase P3.5 — Reference Labs, Expanded Studio E2E, GitHub Actions CI, Open-Source Readiness & Release Gate (`Complete`)
1. **Objective:** Add 7 deterministic replication reference labs (`05`–`11`), expand Playwright Chromium E2E checks across replication UI & counterfactual comparison, configure pinned `$0` GitHub Actions CI + root `SECURITY.md`, verify frozen-lockfile builds/licenses/secrets/`sourcemap: false`, and publish `VERIFICATION_REPORT_v0.3.0.md` and `OPEN_SOURCE_READINESS_v0.3.0.md`.
2. **Required Deliverables:** `@paradox/labs` scenarios `05`–`11` + adversarial/scale tests, expanded Playwright E2E journeys (`14` specs), `.github/workflows/ci.yml`, `SECURITY.md`, `docs/REPLICATION_CONSISTENCY_SPEC.md`, `docs/OPEN_SOURCE_READINESS_v0.3.0.md`, and `docs/VERIFICATION_REPORT_v0.3.0.md`.
3. **Dependencies:** Phase P3.4.
4. **Technical Risks:** Unbounded bundle bloat, CI action pinning drift, CSP/worker violations, or fabricated replication UI indicators.
5. **Acceptance Criteria:** Clean full build/typecheck/lint/unit/Chromium E2E (`0` CSP/network errors), zero unpinned CI actions, `$0` CI/hosting verified.
6. **Automated Verification Requirements:** Full Vitest, Playwright E2E, CSP security checks, clean frozen-lockfile install, license & secret scan.
7. **Explicit Non-Goals:** Consensus (`v0.5.0`), OSS `LICENSE`, or merging without maintainer approval.

---

## Version `v0.4.0` — Resilience, Queues & Extended Faults (`release/v0.4.0` — Complete)

### Phase P4.1 — Baseline Remediation & `@paradox/resilience` Primitives (`Complete`)
1. **Objective:** Branch off post-`v0.3.1` synchronized `main`, remediate pre-`v0.4.0` fault/schema compatibility baseline gaps, and build the zero-dependency Layer 1.5 `@paradox/resilience` package.
2. **Delivered:** Shared fault-target classification, `recordedCommands` validation hardening, legacy `v0.1.0`–`v0.3.0` compatibility preservation, `TokenBucketRateLimiter` (exact `BigInt` remainder retention), generation-aware `CircuitBreaker`, `RetryPolicyEngine` + `RetryBudgetTracker`, `BoundedIdempotencyCache`, `LocalClockModel`, `DiskIoFaultModel`, `ResilienceMonitor`, and `assertAggregateResilienceBudget` (`4 MiB` aggregate ceiling).

### Phase P4.2 — Extended Faults, `MessageQueueComponent`, Component & Protocol Integration (`Complete`)
1. **Objective:** Wire clock/disk faults into `@paradox/faults`, implement `MessageQueueComponent`, and integrate retries, circuit breakers, rate limiters, idempotency caches, and disk durability across all components and replication primaries/replicas.
2. **Delivered:** `CLOCK_SKEW*`, `DISK_SLOW_IO*`, `DISK_FAILURE`, `DISK_RECOVER` (`SCHEDULED` + `live` auto-restore), bounded FIFO `MessageQueueComponent` (`ON_ENQUEUE` / `ON_CONSUMER_ACK`, `deliveryAttemptId` leases, DLQ, `DURABLE_LOG` crash/ACK safety, `EXACTLY_ONCE` rejection), Client/AppServer/DB resilience paths, and `ReplicatedPrimary`/`ReplicatedReplica` disk durability coupling with zero legacy canonical-hash drift.

### Phase P4.3 — Schema `"1.2.0"`, Hydrator Integration & `@paradox/branching` (`Complete`)
1. **Objective:** Enforce strict `"1.2.0"` schema validation, `ResilienceMonitor` snapshotting inside `SimulationSnapshotV2`, and non-retroactive resilience counterfactual branching/analytics.
2. **Delivered:** `EXPERIMENT_SCHEMA_VERSION_1_2 = "1.2.0"`, Zod + semantic checks (`UNVERIFIED_EXACTLY_ONCE_REJECTED`, `RESOURCE_LIMIT_EXCEEDED`, target-scoped clock/disk validation), `5` resilience `BranchMutation` kinds (`19` total), and `BranchResilienceComparison` KPI/attempt-amplification deltas.

### Phase P4.4 — Studio Resilience, Queue, Fault & Counterfactual Workbench (`Complete`)
1. **Objective:** Expose authentic resilience/queue/clock/disk inspection, charts, fault triggers, branch mutations, and bundle chunking in `@paradox/studio`.
2. **Delivered:** `worker-protocol.ts` + `simulation.worker.ts` 50 ms virtual-time series & queue inspection (`<= 24` items), `+ Message Queue` node + `MQ_*` animated packets, `ResilienceConfigEditors.tsx`, target-scoped `FaultInjectionPanel`, `ModelDocsModal` (`v0.4.0 — Resilience`), `3` conditional SVG resilience charts, `BranchCompareTab` resilience delta cards, `ForkMutateModal` resilience mutations, and Vite 8 Rolldown chunk splitting keeping all client chunks `< 500 kB`.

### Phase P4.5 — Eight Resilience Reference Labs (`12`–`19`), Adversarial/Scale Verification & Hardening (`Complete`)
1. **Objective:** Ship reproducible `"1.2.0"` labs covering every required resilience mechanism and validate end-to-end equivalence, adversarial stability, scale throughput, CSP/CI security, and release documentation.
2. **Delivered:** Curated labs `12`–`19` (`@paradox/labs`), `4`-way determinism parity across all `19` labs (`Node` & `@vitest/web-worker`), `1,200 RPS` retry-storm + snapshot size checks, `100k+`-event throughput benchmarks, Vite `paradox-labs` chunk split, `18/18` Playwright Chromium E2E checks, [docs/RESILIENCE_SPEC.md](./RESILIENCE_SPEC.md), and [docs/VERIFICATION_REPORT_v0.4.0.md](./VERIFICATION_REPORT_v0.4.0.md).
3. **Explicit Non-Goals:** Raft/Paxos leader election & distributed consensus (`v0.5.0`), NTP packet simulation, global cross-node rate limiting, or cloud backend expenditure (`$0`).

---

## Version `v0.5.0` — Distributed Coordination and Consensus (`Merged & Tagged @ f4e4885`)

*(Approved `2026-12-09` under `DEC-030`, Maintainer Decisions `UQ-017`–`UQ-023`, Mandatory Corrections `#1`–`#9`, and [`docs/CONSENSUS_SPEC.md`](./CONSENSUS_SPEC.md).)*

### Phase P5.0 — Baseline Synchronization, Defect Reproduction & Remediation (`Complete`)
1. **Objective:** Synchronize local/remote `main` and `v0.4.0` tag (`5652f7e`), branch `release/v0.5.0`, bump workspace manifests/constants to `0.5.0`, reproduce and fix audited baseline defects (`B1`–`B12`), and confirm zero emergency persistence/CSP patch requirement.
2. **Delivered:** Isolated commits across core system component limits & trace restore digest (`b4aa925`), resilience breaker/budget/clock fixes (`e060ede`), LB/MQ/AppServer/Replica/Disk fixes (`cd32b4c`), `v0.4.0` schema compatibility & branching/modal fixes (`0c69a85`), and `it.each` worker-parity + benchmark timeout stabilization (`e72fef1`).

### Phase P5.1 — Normative Specification & Independent Safety Invariant Harness (`Complete`)
1. **Objective:** Publish [`docs/CONSENSUS_SPEC.md`](./CONSENSUS_SPEC.md), reconcile stale documentation (`B11`), and build/verify independent Raft 5-safety + persistence invariant checkers against positive and negative synthetic traces inside `@paradox/protocols` before implementing `RaftNodeComponent`.
2. **Delivered:** Normative [`docs/CONSENSUS_SPEC.md`](./CONSENSUS_SPEC.md), `raft-types.ts`, and `RaftInvariantMonitor` (`raft-invariants.ts`, checking `ElectionSafety`, `LeaderAppendOnly`, `LogMatching`, event-and-tenure `LeaderCompleteness`, `StateMachineSafety`, `FollowerCommitSafety`, and `PersistenceBoundary` scoped per `(clusterId, branchId)` with snapshot continuity & `incompleteEvidence` disclosure), verified in `raft-invariants.test.ts`.

### Phase P5.2 — Persistent State, Elections, RequestVote & Heartbeats (`Complete`)
1. **Objective:** Implement serialized `DURABLE_ATOMIC_FSYNC` persistence, `Follower`/`Candidate`/`Leader` roles, randomized election timeouts, `RequestVote`, higher-term fencing, obsolete-persist guards, and heartbeats inside `@paradox/protocols` using `BidirectionalNetworkLinkComponent`.
2. **Delivered:** Raft RPC message envelopes (`@paradox/components`), `RaftNodeComponent` (`@paradox/protocols`), serialized `DiskIoFaultModel` persistence pipeline with rollback/fencing, `LocalClockModel` timer rescheduling, live `RaftInvariantMonitor` integration, and multi-node split-vote/partition/crash/fencing suites (`raft-elections-persistence.test.ts`).

### Phase P5.3 — AppendEntries, Log Reconciliation, Commitment & State Machine Execution (`Complete`)
1. **Objective:** Implement safe `matchedThrough` follower commit rule, Figure 8 prior-term commitment rule, `nextIndex`/`matchIndex` correlation, `READ_AS_LOG_ENTRY` vs `STALE_LOCAL_READ` (`NO_LEASE_READS`, no ReadIndex), and deterministic `lastApplied` state-machine execution.
2. **Delivered:** Bounded 64-entry `AppendEntries` replication & conflict backtracking (`conflictTerm`/`conflictIndex`), `matchedThrough` follower commitment (`Correction #1`), Ongaro Figure 8 indirect commit barrier (`evaluateLeaderCommit`), ordered `lastApplied` KV application (`NOOP`/`WRITE`/`READ`), explicit `STALE_LOCAL_READ` vs `READ_AS_LOG_ENTRY`, `DISK_ABORTED` rollback + non-idempotent timeout separation (`Correction #3`), stale-failure `nextIndex` protection (`Correction #5`), crash KV rebuild, `3x` mid-replication snapshot parity, and `raft-log-replication.test.ts`.

### Phase P5.4 — Schema `"1.3.0"`, Faults, Checkpoints & Branching (`Complete`)
1. **Objective:** Wire Schema `"1.3.0"`, fixed `{3,5,7}` cluster & pairwise link validation, fault/command targets, `SimulationSnapshotV2` persistence (including consensus invariant history), `stopWhenIdle` consensus horizons, and branch mutations/comparisons.
2. **Delivered:** `ConsensusSummaryView` & `MetricsCollector.setConsensusProvider()`, non-omniscient leader-hint failover routing in `ClientWorkloadComponent`/`ApplicationServerComponent`, Schema `"1.3.0"` (`CONSENSUS_ENGINE_COMPATIBILITY`, symmetric `{3,5,7}` + pairwise link + bounded time + aggregate budget checks), `RaftInvariantMonitor` `SimulationComponent` snapshotting & `forkClusterLedger` branch isolation, `UPDATE_CONSENSUS_CONFIG` + `DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE` guards, runtime `maxConsensusSnapshotBytes` enforcement, `BranchConsensusComparison`, `consensus-schema.test.ts` & `consensus-branching.test.ts`, and compile-safe Studio stubs (full Studio panels staged for `P5.5`).

### Phase P5.5 — PARADOX Studio Consensus Workbench (`Complete — Reviewed & Approved`)
1. **Objective:** Add grounded Consensus Studio telemetry, term/role/quorum badges, log/`commitIndex`/`lastApplied` inspection, election/RPC causal timelines, invariant status panels, and counterfactual consensus comparison without fabricated state.
2. **Delivered:** Bounded `RaftNodeComponent.getConsensusInspection` & `RaftInvariantMonitor` `electionHistory`, `"raft_node"`/`"raft_consensus"` `PROTOCOL_MODEL_DOCS`, worker `consensusSummary`/`consensusTimeSeries`/`consensusNodeDetails`/`consensusClusters` streaming, per-wave/engine Rolldown chunking (`< 315 kB` client chunks), `studio-store.ts` `"1.3.0"` IDLE auto-upgrade + `addRaftCluster(3 | 5)`, canvas/edge packet visualization, `NodeConfigForm` + `FaultInjectionPanel` disk/clock support, `RightInspector` Leaders Observed by Term + 7 invariant badges + counterexamples + bounded log/KV inspector, SVG consensus charts, `ForkMutateModal` `UPDATE_CONSENSUS_CONFIG`, `BranchCompareTab` `BranchConsensusComparison`, `ModelDocsModal`, and P5.5 unit/worker/E2E suites.

### Phase P5.6 — Reference Labs (`20`–`29`), Bounded Search, Benchmarks & Release Readiness (`Complete & Merged @ f4e4885`)
1. **Objective:** Author curated Raft labs `20`–`29`, real-transition bounded state exploration with full search telemetry & honest truncation disclosure, adversarial multi-seed partition/crash matrix, benchmarks, Chromium E2E, and release-readiness audit.
2. **Delivered:** `raft-explorer.ts` (real-transition `SimulationEngine` + `RaftNodeComponent` bounded BFS/DFS explorer & 1-minimal ddmin minimizer) + `raft-adversarial.test.ts` (`100`-seed `N ∈ {3,5,7}` fault matrix passing `0` safety violations with separate conditional liveness reporting), `RaftInvariantMonitor` `rec.log` post-completion memory release (`107,756` events / `4.74 s`), 10 curated Consensus Labs (`20`–`29`) in `@paradox/labs` (`29/29` Node vs `@vitest/web-worker` parity), `20/20` Playwright Chromium E2E specs, empirical benchmarks & license audit in [`VERIFICATION_REPORT_v0.5.0.md`](./VERIFICATION_REPORT_v0.5.0.md), and synchronized governance/release docs.

---

## Version `v0.6.0` — Extensibility (`release/v0.6.0`)

**Branch:** `release/v0.6.0` (branched off `main` @ `f4e4885561e05edcdc2aed72030e5ee24d688520`) | **Target Baseline:** `DEC-031` (`UQ-024`–`UQ-030`, Corrections `#1`–`#9`), [`SDK_CLI_SPEC.md`](./SDK_CLI_SPEC.md)

### Phase P6.0 — Baseline Sync, Defect Remediation, Engine Bump, Spec & Dist Probe (`Complete`)
1. **Objective:** Synchronize baseline, reconcile stale release docs + Lab 29 benchmark addendum, reproduce and fix `B1`–`B4` defects (`FAILED_INTERNAL`, restore/rollback guards, isolated consensus views, cloned getters, missing `nowMs` / comparison slice yield, exported `.d.ts` snapshot types), advance engine/workspace version to `"0.6.0"` (`<0.7.0`, `"v0.5.0"` rung), finalize `SDK_CLI_SPEC.md`, and run an isolated `.tgz` distribution feasibility probe.
2. **Gate Status:** Verification & isolated `.tgz` probe passed (`5cbb09e`); P6.1 authorized.

### Phase P6.1 — `@paradox/sdk` Core Contract, Cooperative Async & Comparison (`Complete — Reviewed & Approved`)
1. **Objective:** Scaffold `@paradox/sdk` (Layer 6, `12th` workspace package, `"types": []`), self-contained public DTOs (`RESULT_FORMAT_VERSION = "1.0.0"`, `REPRODUCIBILITY_FORMAT_VERSION = "1.0.0"`), strict SemVer 2.0.0 compatibility parsing, defensive ingress/egress cloning, `ExperimentBuilder`, private-encapsulated `SimulationSession`, single-flight `CooperativeYieldScheduler` async execution & cancellation, `SdkReproducibilityArtifactV1` export/replay, `WorkspaceBundleV2` portability, `compareBranches` vs `compareIndependentExperiments`, lazy `@paradox/sdk/labs` entrypoint, and tracked offline packaging tooling (`scripts/verify-sdk-dist.mjs`).
2. **Gate Status:** Approved (`P6.2` authorized).

### Phase P6.2 — Headless Runtime & `@paradox/cli` (`Complete — Reviewed & Approved`)
1. **Objective:** Scaffold `@paradox/cli` (Layer 7, `13th` workspace package, `paradox` binary) consuming `@paradox/sdk` exclusively across `--version`/`-V`, `--help`/`-h`, `labs list`, `labs run`, `validate`, `run`, `replay` (`artifact`/`bundle`/`experiment`), and `compare` (`expA`/`expB`, `--branch-a`/`--branch-b`, `--fork-from` + `--mutations`), with `SIGINT`/`SIGTERM` cancellation, `--wall-timeout-ms`, strict `5>1>4>3>2>0` exit precedence, strict JSON `stdout` isolation, streaming chunk byte limits, pre-flight collision guards, atomic writes, and async comparison hardening across `@paradox/sdk`.
2. **Gate Status:** **STOP after `P6.2`** — await maintainer review before `P6.3`.

### Phase P6.3 — Bounded Batch Execution, Fail-Closed Assertions & Reports (`Complete — Reviewed & Approved`)
1. **Objective:** Implement sequential `runBatch` / `runBatchAsync` with aggregate `BATCH_LIMIT_CEILINGS`, 5-state fail-closed declarative assertions (`PASS`/`FAIL`/`INCONCLUSIVE`/`NOT_APPLICABLE`/`ERROR`), `paradox batch`, `--assert`, and CI gate verification suites.
2. **Delivered:** `projectExperimentWithMutations` (`@paradox/branching`), `SdkRunResultV1.replicationMaxLagEntries`, zero-`eval` `evaluateAssertions`/`evaluateCompareAssertions`, bounded sequential `runBatch`/`runBatchAsync`/`runLabBatch`/`runLabBatchAsync` (`<= 128` runs, `<= 4` axes, `<= 10M` cumulative events, `<= 1 MiB` batch spec, `<= 16` retained violations/run, `0` retained traces, `8 MiB`/`16 MiB` progressive report cutoffs, separate `perRunComparator` on `PASS_RATE`, telemetry-free `batchDigest`), CLI `--assert`/`--fail-on-not-applicable` + `paradox batch`, [`examples/ci-gate/`](../examples/ci-gate/README.md), and Vitest/subprocess gates.
3. **Gate Status:** **STOP after `P6.3`** — await maintainer code review before `P6.4`.

### Phase P6.4 — Bundled Staging, Offline Consumer Tests & Studio Interoperability (`Complete — Pending Maintainer Review`)
1. **Objective:** Add shared offline Vite/Rolldown SDK bundling + CLI specifier-rewriting staging (`.dist-staging/`, `@xyphercore/paradox` and `@xyphercore/paradox-cli`), offline `.tgz` external consumer smoke/type/`.d.ts`/CLI suites, and `WorkspaceBundleV2` SDK<->CLI<->Studio round-trip & bundle-size verification without rewriting Studio's worker architecture.
2. **Delivered:** `scripts/lib/{dist-staging,isolated-consumer-check}.mjs`, `scripts/stage-dist.mjs`, `scripts/verify-{dist,sdk-dist,cli-dist}.mjs` (verifying `tar -tzf`, `LICENSE`/`NOTICE`, zero `.map`/`workspace:*`/internal `.d.ts` leaks, downstream `declaration: true`, and isolated installed `.bin/paradox` execution without duplicate bundled engine), bounded `paradox validate --kind bundle --json` metadata output, `exitCodeForComparedBranchStatus` handling on saved `PAUSED`/`IDLE` branches, `packages/cli/tests/studio-interop-contracts.test.ts` (schemas `"1.0.0"`–`"1.3.0"`), Playwright Chromium E2E Test `#21` (`WorkspaceBundleV2` round-trip + `"0.5.0"` IDB `v3` preservation under `connect-src 'none'`), and Studio Vite chunk size audit (`<= 316.02 kB` client JS chunks).
3. **Gate Status:** **STOP after `P6.4`** — await maintainer code review before `P6.5`.

### Phase P6.5 — Scale Benchmarks, Examples, Documentation & Release Readiness (`Complete — Pending Maintainer Release Approval`)
1. **Objective:** Measure empirical batch RSS (`< 512 MiB` target) and throughput benchmarks, author runnable examples (`examples/01`–`09` + `ci-gate`) and developer guide (`SDK_GUIDE.md`), verify 6-path 29-lab cross-runtime parity, execute full regression/E2E/licensing gates, publish `VERIFICATION_REPORT_v0.6.0.md`, and prepare PR for maintainer release authorization.
2. **Delivered:** Expanded `packages/sdk/tests/labs-parity.test.ts` & added `packages/cli/tests/cross-runtime-parity.test.ts` + `scripts/verify-cross-runtime-parity.mjs` (`29/29` labs across Direct Engine, SDK Sync, SDK Async slice=`7`/`2000`, Bundled SDK Chromium Web Worker CSP, Studio `simulation.worker` Chromium CSP, and CLI Subprocess + checkpoint/restore + live-command reproducibility); added reproducible `scripts/benchmark-v060.mjs` (`225.34 MiB` peak RSS on 32-run consensus batch, `8.12 ms` median Lab 29 comparison slicing, honest `+2.19%` step-loop vs `+35.9%–62.4%` full end-to-end overhead profiling); authored and executed `9`+`1` examples (`examples/README.md`, `verify:examples`); authored [`SDK_GUIDE.md`](./SDK_GUIDE.md) and [`VERIFICATION_REPORT_v0.6.0.md`](./VERIFICATION_REPORT_v0.6.0.md); and synchronized repository release documentation cleanly ahead of maintainer review.

---

## Version `v0.6.1` — Integrity Patch (`Merged & Tagged @ f1b0d2a`)

1. **Objective:** Remediate reproduced `P0`/`P1` correctness defects (`D-01`–`D-10`, `D-12a/b/c/d`, `D-13`, confirmed `D-14`) on a minimal patch baseline ahead of `v0.7.0 — Validation`, add non-destructive IndexedDB `v3` recovery controls, and close mandatory CI verification gaps.
2. **Delivered (`dd11864`, `992ca86`, `adc0363`, `97a472e`, `074b2d5`, `6c74881`, `9851b31`, `e78a0ce`):** Failing-first regression suites across `protocols` (incl. `D-01b/c/d`), `branching`, `components`, `resilience`, `schema`, `sdk`, `studio`; `"0.6.1"` version sync; `exportRawWorkspaceJson` / `loadExperimentDefinitionOnly` / `saveExperiment` guard / invalid-row visibility; fixed `examples/08-github-actions/paradox-gate.yml` + dynamic `zod` staging; `.github/workflows/ci.yml` closure (`verify:dist`, `verify:examples`, `verify:parity`, 10-package zero-ext-dep check, broader secret scan); and [`VERIFICATION_REPORT_v0.6.1.md`](./VERIFICATION_REPORT_v0.6.1.md).
3. **Explicit Non-Goals:** New protocols/features, approximate percentile algorithms (`D-11` deferred to `v0.7.0`), schema `"1.4.0"`, IndexedDB `v4`, speculative performance rewrites, full `v0.7.0` oracle harness, or npm publication.

---

## Version `v0.7.0` — Validation (`release/v0.7.0` — In Progress)

**Branch:** `release/v0.7.0` (branched off `main` / tag `v0.6.1` @ `f1b0d2a56ba2b024bffa1dd027ec28e5713e7c7d`) | **Normative Specs:** [`VALIDATION_SPEC.md`](./VALIDATION_SPEC.md), [`BENCHMARK_METHODOLOGY.md`](./BENCHMARK_METHODOLOGY.md), [`MODEL_VALIDITY_MATRIX.md`](./MODEL_VALIDITY_MATRIX.md)

- **P7.0 — Baseline Sync, Reconciliation, Versioning & Spec (`Complete — Reviewed & Approved`):** Sync `main`/`v0.6.1`, capture fresh `v0.6.1` benchmark baseline, reconcile defect ledger (`D-01`–`D-14`, `M-01`–`M-08`), bump versions to `"0.7.0"` / `<0.8.0` + `"v0.6.0"` legacy rung, author validation/benchmark/validity specs.
- **P7.1 — Independent Validation Harness (`Complete — Reviewed & Approved`):** Repository-local `validation/` oracles (`6` domains, `12/12 PASS`), dependency audit script (`8/8` self-test, `0` violations), `D-14c` standard Unicode SHA-256 fix, `TraceStore` restore hardening, 5-state fail-closed outcomes, and `26/26` defective synthetic fixtures detected.
- **P7.2 — Infrastructure, Replication & Resilience Validation (`Complete — Reviewed & Approved`):** Conservation/queueing/network/replication/resilience oracles (`11/11` mandatory `PASS` + `M/M/1` `NOT_APPLICABLE`, `15/15` defective fixtures), `D-11a/b/c/d` metrics honesty (no histograms/reservoir sampling), `D-12e` durable MQ ACK under slow disk I/O, pre-registered tolerances.
- **P7.3 — Consensus & Adversarial Validation (`Complete — Reviewed & Approved`):** Raw-evidence Raft safety verification (`D-05b`), explorer signature/coverage upgrades (`D-06b`), real P0 election-durability fix (`D-15`, `p73-deep-seed-44` promoted to regression), `100`-seed + `300`-seed deep campaigns (`0` safety fails), `N={3,5,7}` combined faults, `18/18` corrupted oracle fixtures & real `ddmin` minimization.
- **P7.4 — Performance & Resource Optimization (`Complete — Reviewed & Approved`):** Single-pass `deepCloneJson()`, zero-clone cached `TraceStore` digest, lazy SDK trace sealing (`M-03`), zero-import CLI fast path & lazy imports (`M-04`), Studio `paradox-branching` split (`M-06`); all provisional targets met with deferred-work disclosure vs fresh `v0.6.1` baseline.
- **P7.5 — Compatibility & Reliability (`Complete — Reviewed & Approved`):** `0.6.1 -> 0.7.0` non-destructive recovery verification (`M-07`), `D-14d`/`M-01`/`M-02`/`M-05` fixes, bi-directional DTO parity, `docs/STABILITY_POLICY.md` (`Draft — Pre-1.0.0`), installed artifact verification (`verify:dist`).
- **P7.6 — Final Verification & Release Readiness (`Complete — Merged & Tagged @ 6812215`):** Deep CI workflow gates, fresh-checkout `paradox-gate.yml` run, full verification suite (`81/81` / `355/355`, `21/21` E2E, `29/29×6` parity, `verify:dist`, `10/10` examples), machine-readable evidence (`validation/evidence/v0.7.0-validation-evidence.json`), updated `MODEL_VALIDITY_MATRIX.md`, and [`VERIFICATION_REPORT_v0.7.0.md`](./VERIFICATION_REPORT_v0.7.0.md).

---

## Version `v0.8.0` — Hardening (`release/v0.8.0` — In Progress)

**Branch:** `release/v0.8.0` (branched off `main` / tag `v0.7.0` @ `6812215447e0dd0be939b55a06723cd477e3d982`) | **Normative Specs:** [`THREAT_MODEL.md`](./THREAT_MODEL.md), [`HARDENING_SPEC.md`](./HARDENING_SPEC.md), [`FUZZING_METHODOLOGY.md`](./FUZZING_METHODOLOGY.md)

- **P8.0 — Synchronization, Threat Model, Compatibility & CI Fix (`Complete`):** Fresh `v0.7.0` benchmark, `H-01` `main` `deep-validation` + per-run concurrency + `ci-gate`, `"0.8.0"` / `<0.9.0` + `"v0.7.0"` legacy rung, `THREAT_MODEL.md`, `HARDENING_SPEC.md`, `FUZZING_METHODOLOGY.md`, updated `SECURITY.md` / `docs/SECURITY.md`.
- **P8.1 — Input Security & Deterministic Fuzzing (`Complete`):** `H-10`, `H-11`, `R-01` (`16 MiB` bomb `+732.9 -> +15.93 MiB` RSS), `F-01`–`F-04` fixes, `10,000/10,000` stratified reproducible cases across 8 surfaces, permanent regressions.
- **P8.2 — Runtime, Resource & Soak Hardening (`Complete — 2h Soak Open Gate`):** `H-15`, bounded CI stress suite (`8/8 PASS`), `R-03` branch churn (`-0.34 MiB` post-warmup delta), runnable 2-hour local soak harness (`pnpm hardening:soak`, `UQ-040`).
- **P8.3 — Persistence, Atomicity & Recovery (`Complete — Approved`):** `H-05`–`H-08` & `R-02` fixed (IndexedDB `v3` preserved), `openCursor()` primary-key safety, atomic `saveExperiment`/`saveWorkspace`, `docs/RECOVERY_RUNBOOK.md`, `v080-persistence-recovery.test.ts`.
- **P8.4 — SDK, CLI & Supply Chain (`Complete`):** `H-09` (`O_NONBLOCK`+`fstatSync`, `UQ-041` `OUTPUT_IS_SYMLINK`, `UQ-042` fatal UTF-8 exit `5`, hardlink/inode aliasing, `0o600` temps), `H-14` (secret regex parity + CycloneDX `1.5` SBOM + `SHA256SUMS.txt`), `R-04` documented, `R-06` `pnpm audit` (`0` runtime / `4` dev-only advisories recorded).
- **P8.5 — Studio Reliability & Accessibility (`Complete`):** `H-02` (pre-read `16 MiB` limit, stale-read sequence guard, fatal UTF-8, `.catch()`), `H-03` (`StudioErrorBoundary`), `H-04` (generation IDs, `onmessageerror`, detach, shape checks, `postMessage` try/catch, 3-crash restart cap), `H-12` (`--text-muted: #8e98a6` + `prefers-reduced-motion`), `H-13` (`Escape`/`Space` safety), `R-05` (`64`-node/`128`-link check), Playwright Test `#22`.
- **P8.6 — Final Verification & Release Readiness (`Complete Locally — NO-GO Strictly on UQ-040 Soak File`):** `R-06` resolved (`0` vulns / `246` deps), chunks `< 320,000 B` (`xyflow-vendor` `284,678 B`, `index` `87,705 B`), fresh-checkout `paradox-gate.yml` `PASS`, `23/23` E2E (incl. `64`-node E2E `#23`), `87/87` / `379/379` tests, `validation:deep` (`59/59` mutants), `verify:dist`, `verify:examples` (`10/10`), `verify:parity` (`29/29 × 6`), clean `8.23 s` fuzz report; `UQ-040` remains open pending actual 120-sample JSONL + summary JSON on disk.
