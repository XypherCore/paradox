# Changelog

All notable documentation milestones, architectural baselines, and product releases for **PARADOX** are documented in this file.

Format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) adapted for PARADOX's version-driven engineering workflow ([docs/VERSIONING.md](./docs/VERSIONING.md)).

---

## [Unreleased — `release/v0.4.0` (Resilience)]

### Added / Changed (`v0.4.0` — Resilience on `release/v0.4.0`, Phase P4.1 Baseline Remediation & Primitives)
- **Synchronized Baseline (`main` @ `8174797`):** Branched `release/v0.4.0` cleanly off synchronized `main` incorporating `v0.3.1` IndexedDB `v3` scoped persistence (PR #5) and Apache-2.0 open-source adoption (PR #4).
- **`@paradox/resilience` (`v0.4.0`, 11th Workspace Package — Layer 1.5):**
  - Scaffolded pure-ES2022 deterministic resilience library (`packages/resilience`, `"license": "Apache-2.0"`, `"private": true`, zero external dependencies, covered by ESLint no-DOM/network/random/clock rules in `eslint.config.mjs` and documented in `NOTICE`).
  - Implemented `TokenBucketRateLimiter` (exact `BigInt` micro-token fixed-point refill conserving fractional remainders across arbitrary step sizes with zero drift, queued wait-list admission requiring token acquisition prior to execution, and `updatePolicy` capacity clamping).
  - Implemented `CircuitBreaker` (`CLOSED`/`OPEN`/`HALF_OPEN`, circular sliding outcome window, consecutive failure triggers, generation-aware probe correlation preventing late responses from obsolete breaker states from corrupting active recovery cycles, and canonical or local-clock cooldown resolution).
  - Implemented `RetryPolicyEngine` & `RetryBudgetTracker` (`O(1)` 10-bucket sliding budget, closed-form `FIXED`/`EXPONENTIAL` backoff + isolated `Sfc32Prng` jitter modes, logical deadline clamping, and explicit blocking of non-idempotent/uncertain write retries unless explicitly enabled).
  - Implemented `BoundedIdempotencyCache` (concurrent `IN_FLIGHT` duplicate coalescing or `IDEMPOTENCY_IN_FLIGHT_409` protection, request fingerprint conflict detection `IDEMPOTENCY_CONFLICT_409`, local-clock TTL expiry, atomic `commit`/`abortInFlight`, and `PERSISTENT` vs `VOLATILE` crash semantics).
  - Implemented `LocalClockModel` (canonical-clock-decoupled `BigInt` offset + ppm drift, generation-guarded overlapping fault/reset precedence, and exact local timer rescheduling), `DiskIoFaultModel` (independent slow-I/O and failure generations), `ResilienceMonitor` (disjoint logical/attempt/broker/consumer counters + bounded write-audit LRU with explicit truncation/eviction disclosures), `RESILIENCE_MODEL_DOCS`, and `assessAggregateResilienceBudget` (`4 MiB` aggregate resilience memory cap).
- **Baseline Remediation & Compatibility (`@paradox/core`, `@paradox/faults`, `@paradox/schema`, `@paradox/studio`):**
  - Added fault-target classification registry (`classifyFaultTargetScope`) in `@paradox/faults` and updated `packages/schema/src/validator.ts` to validate both scheduled `faults` and `recordedCommands` uniformly (rejecting client command targets, unsupported kinds, and invalid latency/loss parameters cleanly).
  - Fixed `assessExperimentEngineCompatibility` (recognizing `v0.1.0`, `v0.2.0`, and `v0.3.0` compatibility ranges natively on `0.4.0`), fixed `migrateLegacyExperimentToCurrentEngine` to preserve `"1.1.0"` replication compatibility bounds (`>=0.3.0 <0.5.0`), exported `RESILIENCE_ENGINE_COMPATIBILITY`, updated `SUPPORTED_ENGINE_COMPATIBILITY = ">=0.1.0 <0.5.0"`, `PARADOX_CORE_VERSION = "0.4.0"`, and all workspace packages to `0.4.0`.
  - Replaced `Date.now()` pre-run scheduled fault ID generation in `FaultInjectionPanel.tsx` with deterministic unused-ID selection, updated `studio-store.ts` auto-upgrade match, updated `pnpm-lock.yaml` offline cleanly, and added property/invariant/compatibility tests (`37/37` Vitest files).

---

## [0.3.1] — 2026-12-04 (Studio Persistence Patch on `release/v0.3.1`)

### Fixed & Changed (`v0.3.1` — `@paradox/studio` IndexedDB `v3` Scoped Persistence & Metadata Repair)
- **Empirical Defect Reproduction (`main` @ `7e1168f`):** Reproduced cross-experiment IndexedDB `v2` primary-key collision in headless Chromium where saving Lab 06 (`lab-06-repl-async-stale-reads`) silently overwrote Lab 01's shared `"trunk"`, `"ckpt-trunk-1"`, and `"seg-trunk-1"` rows in the unscoped `branches`, `checkpoints`, and `traceSegments` stores, persisted Lab 06's top-level `schemaVersion` as `"1.0.0"`, and broke reloading Lab 01 with `UNKNOWN_ERROR: INVALID_STATE: Branch "trunk" not found`.
- **IndexedDB `v3` Scoped Schema & Collision-Free Keys (`packages/studio/src/storage/indexeddb.ts`):**
  - Bumped `PARADOX_IDB_VERSION = 3` and replaced unscoped child object stores with `checkpoints_v3`, `branches_v3`, and `traceSegments_v3` keyed by `storageKey` using bijective length-prefixed key encoding (`encodeScopedStorageKey` / `decodeScopedStorageKey`: `"${experimentId.length}:${experimentId}:${entityId}"`) plus strict `stripStorageKey()` normalization on load so `WorkspaceBundleV2` (`z.strictObject`) schemas never see internal key fields.
  - Added atomic rollback-safe `onupgradeneeded` `v2 -> v3` migration preserving `upgradeError` across aborted quota failures, repairing top-level `experiments.schemaVersion` from `definition.schemaVersion`, preserving legacy/incompatible records untouched, and removing legacy `v2` unscoped object stores only after every experiment scan, repair write, child scan, and scoped `put` succeeds.
  - Fixed `buildValidatedRecord()` to persist `cleanDef.schemaVersion` (removing the hardcoded `EXPERIMENT_SCHEMA_VERSION` `"1.0.0"`), enforced bundle/experiment ID consistency in `saveWorkspace()`, and added explicit load-time corruption guards when persisted workspaces are missing branch metadata (`hasWorkspaceTree === true` or orphaned checkpoints/segments).
- **Versioning & Snapshot Preservation (`package.json`, `packages/studio/package.json`):** Bumped product and `@paradox/studio` release version to `"0.3.1"` while preserving `PARADOX_CORE_VERSION = "0.3.0"` and engine/protocol packages at `"0.3.0"` so existing `v0.3.0` checkpoints (`SimulationSnapshotV2`), `WorkspaceBundleV2` bundles, and canonical state hashes remain 100% compatible.
- **Unrecoverability Disclosure:** Explicitly documented across storage error diagnostics, [`docs/KNOWN_LIMITATIONS.md`](./docs/KNOWN_LIMITATIONS.md), and [`docs/VERIFICATION_REPORT_v0.3.1.md`](./docs/VERIFICATION_REPORT_v0.3.1.md) that child workspace rows previously overwritten in browser IndexedDB `v2` under `v0.2.0`/`v0.3.0` **cannot be recovered** by `v0.3.1`.
- **Regression, Rollback & E2E Tests:** Expanded `packages/studio/tests/studio-store.test.ts` (collision-free key bijectivity, multi-experiment isolation, bundle/`0.3.0` snapshot parity, mid-upgrade `QuotaExceededError` rollback & retry, corrupted/incompatible preservation) and `packages/studio/e2e/studio.spec.ts` (Chromium multi-experiment Lab 01 + Lab 06 IDB `v3` isolation + real Chromium `v2 -> v3` migration/repair/incompatible-preservation tests).

### Inherited Baseline on `main` (`chore/apache-2.0-license` @ `7e1168f`)
- **Apache License 2.0 & Attributions:** Added official, unmodified Apache License, Version 2.0 [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE) (`Copyright 2026 XypherCore`) preserving third-party runtime notices (`MIT`, `ISC`, `BSD-3-Clause` `d3-ease`), Playwright/TypeScript dev tooling notices, and algorithmic/academic citations (`SFC32`, `SplitMix32`, DDIA/PDIS-1994/Raft references).
- **Workspace Metadata & CI:** Added `"license": "Apache-2.0"` to root `package.json` and all `10` workspace `package.json` manifests (keeping `"private": true` until explicit package publishing authorization); updated [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) to verify `LICENSE`, `NOTICE`, `"license": "Apache-2.0"`, and bundle safety.
- **Governance & Documentation:** Updated [`README.md`](./README.md), [`AGENTS.md`](./AGENTS.md), [`CONTRIBUTING.md`](./CONTRIBUTING.md), [`SECURITY.md`](./SECURITY.md), [`docs/DECISIONS.md`](./docs/DECISIONS.md) (`DEC-027`), [`docs/VERSIONING.md`](./docs/VERSIONING.md), [`docs/INFRASTRUCTURE.md`](./docs/INFRASTRUCTURE.md), [`docs/OPEN_SOURCE_READINESS_v0.3.0.md`](./docs/OPEN_SOURCE_READINESS_v0.3.0.md), [`docs/SECURITY.md`](./docs/SECURITY.md), [`docs/KNOWN_LIMITATIONS.md`](./docs/KNOWN_LIMITATIONS.md), [`docs/PROGRESS.md`](./docs/PROGRESS.md), and `CHANGELOG.md`.

---

## [0.3.0] — 2026-12-03 (Replication — Merged & Tagged @ `97a42c0`)

### Added / Changed (`v0.3.0` — Replication on `release/v0.3.0`, Phase P3.5 Reference Labs, CI & Release Verification)
- **`@paradox/labs` (7 Deterministic Replication Reference Labs & Adversarial Tests):**
  - Wired `@paradox/protocols` (`"workspace:*"`) into `@paradox/labs` (`pnpm-lock.yaml`, zero external deps) and authored shared link helper + labs `05-repl-healthy-baseline`, `06-repl-async-stale-reads`, `07-repl-workload-lag-spike`, `08-repl-partition-catchup`, `09-repl-primary-crash-ack-loss`, `10-repl-sync-vs-async-tradeoffs`, and `11-repl-counterfactual-divergence` (`11` labs total).
  - Added `packages/labs/tests/replication-labs.test.ts` (behavioral proofs across all 7 new scenarios, resource-exhaustion bounds `REPL_OOO_BUFFER_FULL`/`REPL_LOG_LIMIT_EXCEEDED`, asymmetric `REVERSE` ACK partition, `WorkspaceBundleV2` round-trip, and `100k+`-event deterministic replication benchmark) plus full Node vs `@vitest/web-worker` canonical parity across all `11` labs (`34/34` Vitest files, `105/105` tests).
- **`@paradox/studio` E2E, GitHub Actions CI & Security/OSS-Readiness Documentation:**
  - Extended `packages/studio/e2e/studio.spec.ts` to `14/14` Playwright Chromium specs (adding Lab 06 stale-read / Lab 09 `ACKED_WRITE_LOST` monitor/KV/SVG chart assertions, Lab 11 counterfactual replication fork + `Branch Compare` deltas + `"1.1.0"` IndexedDB `v2` reload continuation parity, `ModelDocsModal` protocol documentation + single Close button, and `1024x768` responsive check with zero CSP/network/console errors).
  - Added pinned `$0` GitHub Actions workflow [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) (`actions/checkout` `v4.4.0`, `actions/setup-node` `v4.4.0`, `pnpm/action-setup` `v6.1.1`, `permissions: contents: read`, `pnpm install --frozen-lockfile`, `build` -> `typecheck` -> `lint` -> `test` -> `test:e2e`, privacy/source-map/secret checks) and root [`SECURITY.md`](./SECURITY.md).
  - Published [`docs/REPLICATION_CONSISTENCY_SPEC.md`](./docs/REPLICATION_CONSISTENCY_SPEC.md), [`docs/OPEN_SOURCE_READINESS_v0.3.0.md`](./docs/OPEN_SOURCE_READINESS_v0.3.0.md), and [`docs/VERIFICATION_REPORT_v0.3.0.md`](./docs/VERIFICATION_REPORT_v0.3.0.md) (including empirical `v0.3.0` benchmarks), and updated core architecture, component, branching, fault, schema, Studio, testing, roadmap, changelog, README, and contributing documentation.

### Added / Changed (`v0.3.0` — Replication on `release/v0.3.0`, Phase P3.4 `@paradox/studio` Replication Workbench)
- **`@paradox/metrics` (Determinism Hardening):**
  - Made `MetricsCollector.getSummary(atTimeUs)` strictly read-only/non-mutating (removing `advanceClock`/`trimWindowQueues` side effects from read-only telemetry inspection while keeping `sample()` clock advancement intact), ensuring mid-run auto-checkpoints and 30 Hz telemetry polling never diverge `metricsState.currentTimeUs` or `canonicalStateHash` vs uninterrupted Node execution.
- **`@paradox/studio` (Replication Topology, Worker Telemetry, Live State & Divergence Modals):**
  - Wired `@paradox/protocols` (`"workspace:*"`) into `@paradox/studio` cleanly (zero external dependencies added) and extended `SimulationTelemetrySnapshot` (`worker-protocol.ts`) + `simulation.worker.ts` with `replicationSummary`, deterministic 50 ms virtual-time `replicationTimeSeries`, and bounded `replicationNodeDetails` (primary/replica versioned KV previews & replica out-of-order buffer queue entries).
  - Updated `studio-store.ts` (`addNode`, `deleteNode`) to auto-upgrade `draftExperiment.schemaVersion` -> `"1.1.0"` and `engineCompatibility` -> `">=0.3.0 <0.4.0"` when introducing replication components on `IDLE` trunk, wire `replicaIds` automatically, and scrub deleted nodes from `replicaIds` / `downstreamReadTargets` cleanly.
  - Extended `LeftSidebar.tsx` (`replicated_primary`, `replicated_replica` palette items), `InfrastructureNode.tsx` & `TopologyCanvas.tsx` (`PRIMARY DB` / `READ REPLICA` role tags, live `(epoch, lsn)`, replica `Lag`, `AckWait`, `OOO` buffer pills, consistency-violation alert styling), and `NetworkLinkEdge.tsx` (replication link mode/lag tags & color-coded `REPL_*` in-flight packets).
  - Extended `NodeConfigForm.tsx` & `RightInspector.tsx` (`IDLE` primary/replica/client/app_server replication configuration forms, direct `openModelDocs` links, Replication & Consistency Monitor table, per-replica progress table, live KV store & OOO buffer views inside accessible scrollable table regions).
  - Extended `MetricsTimelineTab.tsx` (parameterized `SvgMetricChart<T>` + `Replication Lag (Max)` and `Consistency & Ack Loss` charts), `BranchCompareTab.tsx` (`Replication & Consistency Comparison` section & deltas), `ForkMutateModal.tsx` (`UPDATE_REPLICATION_POLICY`, `UPDATE_READ_CONSISTENCY`, `ADD_REPLICA`, `ADD_LINK` composers), and `ModelDocsModal.tsx` (`PROTOCOL_MODEL_DOCS` safety/liveness/counterexamples/citations alongside `COMPONENT_MODEL_DOCS` under `v0.3.0 — Replication` header with single close control per modal).
  - Verified `33/33` Vitest files (`95/95` tests including `@vitest/web-worker` `"1.1.0"` replication telemetry/fork/comparison/Node-hash-parity and `studio-store.ts` IDB `v2`/schema-upgrade suites) and `11/11` Playwright Chromium E2E tests.

### Added / Changed (`v0.3.0` — Replication on `release/v0.3.0`, Phase P3.3 `@paradox/schema` `1.1.0` & `@paradox/branching`)
- **`@paradox/schema` (`1.1.0` Replication Schema, Validation & Shared Hydrator):**
  - Widened `ExperimentDefinitionV1Schema.schemaVersion` to accept `"1.0.0" | "1.1.0"` (`EXPERIMENT_SCHEMA_VERSION_1_1 = "1.1.0"`, `EXPERIMENT_SCHEMA_VERSIONS = ["1.0.0", "1.1.0"]`, `REPLICATION_ENGINE_COMPATIBILITY = ">=0.3.0 <0.4.0"`) while preserving exact `"1.0.0"` Genesis/Divergence canonical hashes.
  - Added strict Zod schemas (`ReplicatedPrimaryConfigSchema`, `ReplicatedPrimaryNodeSchema`, `ReplicatedReplicaConfigSchema`, `ReplicatedReplicaNodeSchema`, `ReplicationConsistencyModeSchema`, `AppReadRoutingPolicySchema`) and optional replication fields on `client` / `app_server`.
  - Extended `validateExperiment` to require `"1.1.0"` and `>=0.3.0` `engineCompatibility` for replication nodes/fields (`REPLICATION_REQUIRES_SCHEMA_1_1`, `INCOMPATIBLE_REPLICATION_ENGINE_METADATA`), verify primary↔replica bidirectional links and reciprocal membership (`PRIMARY_REPLICA_MISMATCH`), forbid direct writes to replicas (`INVALID_WRITE_TARGET_KIND`), map `validateReplicationPolicyConfig` failures to structured issues (`CONSENSUS_REQUIRED_FOR_RECOVERY`, `INVALID_REPLICATION_CONFIG`), and register `ReplicationConsistencyMonitor` inside `hydrateExperiment` only when replication features or schema `"1.1.0"` are active.
  - Exported shared `createNodeComponent()` from `hydrator.ts` for DRY node instantiation across initial hydration and dynamic branching.
- **`@paradox/branching` (Snapshot `v2`, Counterfactual Replication Mutations & Comparative Analytics):**
  - Extended `SimulationSnapshotV2` (`experimentSchemaVersion` `"1.0.0" | "1.1.0"`), `WorkspaceBundleV2` Zod schemas (`bundle-schema.ts`), and `BranchOutcomeSummary` (`replicationSummary`, `maxReplicaLagEntries` via `extractReplicationStats()`).
  - Added `UPDATE_REPLICATION_POLICY` and `UPDATE_READ_CONSISTENCY` to `BranchMutation` (`mutations.ts`) plus replication-aware `ADD_NODE` / `REMOVE_NODE` syncing `replicaIds` and `downstreamReadTargets` cleanly; preserved historical log entries/durability flags verbatim without retroactive fabrication (`Correction #7`), cleared stale `requiredSyncReplicas` on `ASYNC` downgrades, and rejected invalid policy combinations atomically.
  - Added `BranchReplicationComparison` (`BranchComparisonReport.replication`) across `compareBranches` and sliced `createBranchComparisonSession` (comparing `expectedStaleReads`, session anomalies, enforced violations, `ackedWritesLost`, and peak replica lag deltas while cleanly omitting `replication` on `"1.0.0"` non-replication runs).
  - Updated Studio node/template exhaustive switches (`InfrastructureNode.tsx`, `topology-templates.ts`, `NodeConfigForm.tsx`) for workspace compilation cleanly pending `P3.4` UI; verified `33/33` Vitest files (`93/93` tests including `2` `@paradox/schema` `"1.1.0"` suites and `5` `@paradox/branching` replication suites) and `11/11` Playwright Chromium E2E tests.

### Added / Changed (`v0.3.0` — Replication on `release/v0.3.0`, Phase P3.2 `@paradox/protocols`)
- **`@paradox/protocols` (Tenth Workspace Package — Layer 3 Acyclic Engine):**
  - Added pure-ES2022 fixed-primary replication & consistency package (`@paradox/protocols@0.3.0`, `"private": true`, zero external dependencies) enforcing strict ESLint simulation determinism rules.
  - Implemented `validateReplicationPolicyConfig()` rejecting contradictory mode/ack pairings, `ABORT_UNAPPLIED`, and consensus-dependent recovery modes (`CONSENSUS_REQUIRED_FOR_RECOVERY`).
  - Implemented `ReplicatedPrimaryComponent` (`(epoch, lsn)` monotonic log/KV, `ASYNC` / `SEMI_SYNC` / `SYNC_ALL`, distinct `LOG_RECEIVED` vs `APPLIED` ack stages, Option A `RETURN_TIMEOUT_KEEP_LOCAL` uncertain write ack timeouts without synthetic rollback, `DURABLE_WAL` vs `VOLATILE_TAIL_LOSS` + periodic WAL flushing, epoch-fenced crash recovery & batch catch-up) and `ReplicatedReplicaComponent` (`receivedLsn` vs asynchronous applier `appliedLsn`, `PERSISTENT_KV` vs `VOLATILE_RESET`, `REPL_NACK_GAP` + bounded out-of-order buffer, duplicate idempotency, divergent suffix truncation/replay, `SERVE_ANYWAY` / `FAIL_UNMET_503` / `WAIT_FOR_LSN` / `FORWARD_TO_PRIMARY` read consistency policies), plus `PROTOCOL_MODEL_DOCS`.
  - Implemented `ReplicationConsistencyMonitor` tracking expected stale reads, weak-mode session anomalies, enforced contract violations (`READ_YOUR_WRITES`, `MONOTONIC_READS`, `PRIMARY_LOCAL_READ`, `CONSISTENT_PREFIX`), and `ACKED_WRITE_LOST` with full deterministic `snapshot()` / `restore()`.
- **`@paradox/components` & `@paradox/core` Extensions:**
  - Extended `NetworkEnvelope` (`meta`, `REPL_*` message kinds), `LoadBalancerComponent`, `ApplicationServerComponent` (`readRoutingPolicy` read-split routing), and `ClientWorkloadComponent` (dispatch-time per-session watermark capture, backward-compatible optional snapshot fields).
  - Fixed non-monotonic `SimulationEngine.lastProcessedSeq` updates (`+= 1` on executed step rather than overwriting with schedule-time `event.seq`) so recorded live commands replay safely alongside long-horizon periodic timers.
  - Verified clean frozen offline install, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `31/31` Vitest (`86/86` tests including `12` `@paradox/protocols` policy/fault/counterexample/3× snapshot parity tests), and `11/11` Playwright Chromium E2E tests.

### Added / Changed (`v0.3.0` — Replication on `release/v0.3.0`, Phase P3.1 Baseline Hardening)
- **Architecture & Governance Docs (`DEC-020`–`DEC-026`, `UQ-006`–`UQ-011`):** Recorded confirmed `v0.3.0` decisions & all 11 mandatory architectural corrections in [`docs/DECISIONS.md`](./docs/DECISIONS.md); resolved `v0.2.0` documentation drift (`BRANCHING_LIMITS` `16` default / `32` hard branch caps, `6,000 ms` / `10,000 ms` watchdogs, exact 12 `BranchMutation` kinds, `v0.2.0` merged status @ `497bac3`).
- **`@paradox/core`, `@paradox/trace`, `@paradox/branching` (Digest & Comparison Remediation):**
  - Added streaming `IncrementalSha256` (zero large intermediate byte allocations, surrogate-split safe, verified against NIST FIPS 180-4 vectors) and `computeCanonicalStateHashFromSnapshot()` (removing duplicate `engine.snapshot()` inside `captureSnapshotV2`).
  - Added cooperative `createIncrementalTraceDigestRunner()`, non-cloning `TraceLineageStore.collectRawBranchTrace()`, streaming dual-cursor `createIncrementalTraceDivergenceScanner()`, and sliced `DIGESTING_A`/`DIGESTING_B`/`ANALYZING_*` stages in `createBranchComparisonSession()`.
  - Fixed `REMOVE_NODE` / `REMOVE_LINK` leaving un-flushed future `recordedCommands` (`purgeFutureCommandsForComponent()` + projected validation fix) and added `clearDownstreamTarget?: boolean` to `UPDATE_NODE_PROCESSING`.
- **`@paradox/schema` & Studio (`v0.2.0` Defect Fixes & Storage Preservation):**
  - Synchronized active version baseline to `0.3.0` (`PARADOX_CORE_VERSION`, workspace manifests) with `SUPPORTED_ENGINE_COMPATIBILITY = ">=0.1.0 <0.4.0"` and legacy `v0.1.0` + `v0.2.0` compatibility assessment support.
  - Fixed `ImportExportModal` throwing on invalid `IDLE` drafts when closed, `BranchCompareTab` rendering `[0, 1]` availability ratios without `* 100`, `EventStreamTab` filtering against trunk `draftExperiment` instead of `selectEffectiveExperiment`, `FaultInjectionPanel` exposing non-crashable `client` nodes, and preserved incompatible `v0.2.0` IndexedDB snapshot workspaces untouched with clear diagnostics.
  - Verified clean frozen install, `28/28` Vitest (`74/74` tests), and `11/11` Playwright Chromium E2E tests (`0` CSP violations, `0` source maps in `dist/`).

---

## [0.2.0] — 2026-12-01 (Divergence — Checkpoints, Branching & Comparison)

### Added (`v0.2.0` on `release/v0.2.0`, branched off `v0.1.0` @ `3d284eb`)
- **Documentation & Spec Baseline:** Established [`docs/BRANCHING_COMPARISON_SPEC.md`](./docs/BRANCHING_COMPARISON_SPEC.md), synchronized all architectural specifications and security/schema bounds, recorded confirmed decisions `DEC-012`–`DEC-019` in [`docs/DECISIONS.md`](./docs/DECISIONS.md), and published [`docs/VERIFICATION_REPORT_v0.2.0.md`](./docs/VERIFICATION_REPORT_v0.2.0.md).
- **Phase P2.1 (Kernel Snapshot v2 Hardening, Integrity & Determinism Foundation):**
  - `@paradox/core`: Bumped `PARADOX_CORE_VERSION = "0.2.0"` and `SimulationSnapshot` `snapshotFormatVersion: 2` with SHA-256 `snapshotDigest` integrity verification, recursive `deepCloneJson` / `assertSafeJsonStructure` prototype guards, `IndexedEventMinHeap.cancelWhere()`, decoupled `TraceAnchor`, staged atomic `restore()` rollback, referential timer-heap verification, and dynamic branch mutation primitives (`runBranchMutation`, `registerDynamicComponent`, `unregisterDynamicComponent`).
  - `@paradox/trace`: Added O(1) incremental anchor fingerprinting (`getAnchor`/`restoreAnchor`), `exportEvents()`, `computeStitchedTraceDigest`, deep-cloned restore, and overflow enforcement on restore.
  - `@paradox/metrics`: Added deterministic component `downtimeUs` / `availabilityPct` / `REMOVED` integration tracking and strict restore validation.
  - `@paradox/faults` & `@paradox/components`: Tracked fault dispatch/restore timer IDs (`FaultSchedulerComponent`), live link command restore IDs, `getPendingTimerEventIds()`, `cloneAndValidateEnvelope()`, availability reporting, and strict snapshot checks across all 5 component models.
- **Phase P2.2 (`@paradox/branching` Core, Trace Lineage & Schema Compatibility):**
  - `@paradox/schema`: Expanded `SUPPORTED_ENGINE_COMPATIBILITY` (`">=0.1.0 <0.3.0"`), added `assessExperimentEngineCompatibility` / `migrateLegacyExperimentToCurrentEngine`, explicit `maxBytes` override in `safeParseExperimentJson`, `SCHEMA_PACKAGE_INFO.version = "0.2.0"`, and Genesis `v0.1.0` compatibility regression tests.
  - `@paradox/branching`: Introduced ninth workspace package with `captureSnapshotV2` / `verifyAndRestoreSnapshotV2`, `TraceLineageStore` (sealed immutable `TraceSegment` ancestry, stitched trace materialization, reference-safe GC), `CheckpointManager` (`OFF` default auto-checkpoints, `ON_FAULT_INJECTION`/interval triggers, `maxAuto = 20` FIFO eviction protecting `MANUAL`/`pinned`/fork parents, cascade delete protection), `BranchManager` (isolated forks, abort-state checkpoint/fork blocks), and SHA-256 `ExperimentWorkspaceBundleV2` JSON serialization/validation (`26/26` files, `63/63` Vitest passing).
- **Phase P2.3 (Allowlisted Branch Mutations, Causal Removal Drain & Comparative Analytics):**
  - `@paradox/components`, `@paradox/core` & `@paradox/schema`: Added non-destructive scale-down capacity guards & FIFO scale-up backfill, dynamic LB/workload/link reconfiguration handlers, `onRemoved` causal drain/metric freeze cleanup, `sendOverLink` post-removal packet drop tracing (`BRANCH_MUTATION_PACKET_DROPPED`), and `peekNextEventTimestampUs()`.
  - `@paradox/branching` & `@paradox/labs`: Added transactional 12-kind `applyBranchMutationBatch`, `exportBranchAsExperimentV1`, `compareBranches` / sliced `createBranchComparisonSession` (`FULL_RUN` vs deterministic `SHARED_HORIZON` replay cutoff, explicit failure-rate/throughput denominators, LCA baseline subtraction, `findFirstTraceDivergence`, `WINDOW_MISMATCH_WARNING`, `PRNG_PATH_DIVERGENCE`, `NON_PRODUCTION_ESTIMATE`), and counterfactual lab tests (`28/28` files, `69/69` Vitest passing).
- **Phase P2.4 (Worker Branching/Comparison Runtime, IndexedDB `v2` Storage & Store Integration):**
  - `@paradox/core` & `@paradox/studio`: Added `peekNextEventSummary()`, upgraded `paradox-studio-db` to IndexedDB `v2` (`experiments`, `checkpoints`, `branches`, `traceSegments` with synchronous multi-store atomic transactions, `v1 -> v2` migration preservation, `QuotaExceededError` rollback, SHA-256 load verification, and startup orphan sweeps), extended `simulation.worker.ts` & `worker-client.ts` with pre-fault/interval auto-checkpoints, `CAPTURE`/`RESTORE`/`FORK`/`SWITCH`/`COMPARE` (`<= 8 ms` slices), bundle IO, stitched cross-fork trace queries, and updated `studio-store.ts` (`28/28` files, `71/71` Vitest passing).
- **Phase P2.5 (Studio Branching Workbench, Full Chromium E2E, Benchmarks & Release Audit):**
  - `@paradox/studio` & workspace manifests: Synchronized all package versions to `0.2.0`; built complete Studio UI workbench (`TopToolbar` Checkpoint + Auto-Policy + active branch pill, `LeftSidebar` SVG Timeline & Fork Tree + Pin/Restore/Fork/Cascade-Delete, canvas `MOD` badges over effective branch config, lock-banner fork entry, accessible native `<dialog>` `ForkMutateModal`, `BranchCompareTab` with dual overlay charts & divergence inspector, `MetricsTimelineTab` checkpoint markers, and `ImportExportModal` `Workspace Bundle v2.0.0` + file upload support); excluded production `.js.map` source maps (`sourcemap: false`, `5` dist assets); fixed duplicate close buttons in `ModelDocsModal`, `ImportExportModal`, and `ForkMutateModal`.
  - Verified clean `pnpm install --frozen-lockfile`, `10/10` Chromium Playwright E2E suite (`0` CSP violations, `0` outbound requests, single modal close button assertion, IndexedDB `v2` & Workspace Bundle `v2` reload continuation parity), complete `71/71` Vitest suite, and tracked post-`v0.2.0` incremental comparison digest optimization in [`docs/KNOWN_LIMITATIONS.md`](./docs/KNOWN_LIMITATIONS.md) and [`docs/ROADMAP.md`](./docs/ROADMAP.md).

---

## [0.1.0] — 2026-12-01 (Genesis — Public Technical Preview)

### Added (`v0.1.0` merged to `main` @ `3d284eb`, tag `v0.1.0`)
- **Phase P1.7 (E2E Browser Verification, Security Audit & Preview Readiness):**
  - Security & Hosting: Added Cloudflare Pages [`_headers`](packages/studio/public/_headers) (`connect-src 'none'`, `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`) and build-only CSP `<meta>` fallback + `vite preview` CSP enforcement in [`vite.config.ts`](packages/studio/vite.config.ts).
  - Eliminated Zod v4 `Function("")` JIT feature probes via `z.config({ jitless: true })` in `@paradox/schema`, replaced static component inline styles with CSS classes in `studio.css`, fixed `FaultInjectionPanel` target selection sync with canvas selection, and preserved React Flow `measured` dimensions & object identity in `TopologyCanvas.tsx` (fixing canvas blanking during node drags).
  - Added `@playwright/test@1.65.1` (`Apache-2.0`) E2E suite ([`packages/studio/e2e/studio.spec.ts`](packages/studio/e2e/studio.spec.ts)) verifying `7/7` Chromium journeys: strict CSP (`0` violations / `0` outbound requests), Node vs Chromium Worker canonical hash parity, failure lifecycle, `IDLE`-only structural locks, IndexedDB persistence across reloads, JSON round-trip validation, keyboard controls, `1024x768` layout, and smooth node dragging.
  - Published [docs/KNOWN_LIMITATIONS.md](./docs/KNOWN_LIMITATIONS.md), [docs/VERIFICATION_REPORT_v0.1.0.md](./docs/VERIFICATION_REPORT_v0.1.0.md), updated [docs/INFRASTRUCTURE.md](./docs/INFRASTRUCTURE.md), [README.md](./README.md), and [docs/PROGRESS.md](./docs/PROGRESS.md).
- **Phase P1.6 (PARADOX Studio UI, Cooperative Worker Runtime & IndexedDB):**
  - `@paradox/studio`: Implemented defense-in-depth worker network lockdown (`network-lockdown.ts`), cooperative `8 ms` sliced `simulation.worker.ts` (`<= 30 Hz` snapshot throttling, visual-only playback pacing, incremental trace deltas, trace/causal queries), and watchdog-supervised `SimulationWorkerClient`.
  - `@paradox/studio`: Implemented `IndexedDbExperimentRepository` (`paradox-studio-db` v1) persisting validated declarative `ExperimentDefinitionV1` configs only, plus Zustand `studio-store.ts` enforcing `IDLE`-only structural editing.
  - `@paradox/studio`: Built complete 5-zone graphite/charcoal engineering Studio interface (`TopToolbar`, `LeftSidebar`, React Flow `TopologyCanvas` with authentic interpolated edge in-flight packets, `RightInspector` & directional `BOTH`-default `FaultInjectionPanel`, virtualized `EventStreamTab`, `CausalTraceTab`, deterministic SVG `MetricsTimelineTab`, and accessible native `<dialog>` `ModelDocsModal` + `ImportExportModal`).
  - Verified full workspace `build`, `typecheck`, `lint`, and `test` (`23/23` files, `53/53` tests including `@vitest/web-worker` worker runtime & IndexedDB/store unit suites).
- **Phase P1.5 (Reference Preview Labs & Node/Worker Determinism Parity):**
  - `@paradox/labs`: Added 4 validated reference experiments (`01-healthy-three-tier`, `02-db-saturation-cascade`, `03-node-crash-failover`, `04-network-partition-directional`), behavioral assertion suites, and a 100k+ simulation-event benchmark (`1155ms`).
  - `@paradox/studio` (`lab-runner.worker.ts` + `worker-parity.test.ts`): Verified byte-identical `canonicalStateHash` and SHA-256 `computeTraceDigest` parity between Node.js and `@vitest/web-worker` across all 4 labs.
- **Phase P1.4 (Core Infrastructure Components & Schema Hydration):**
  - `@paradox/components`: Implemented `ClientWorkloadComponent`, `LoadBalancerComponent`, `ApplicationServerComponent`, `DatabaseComponent`, `BidirectionalNetworkLinkComponent`, `LinkDirectory`, and `COMPONENT_MODEL_DOCS`.
  - `@paradox/core`: Exposed `currentCausalParentEventId` on `SimulationContext` for clean multi-hop causal ancestry across dispatched messages.
  - `@paradox/schema`: Added `hydrateExperiment()` and optional `downstreamTimeoutMs` on `ApplicationServerConfigSchema`.
- **Phase P1.3 (Deterministic Faults & Versioned Experiment Schema):**
  - `@paradox/faults`: `FaultSchedulerComponent` with `EventPriority.SYSTEM_FAULT (0)` dispatch, bounded `durationMs` auto-restore, `BOTH | FORWARD | REVERSE` directional link fault targeting, and live command adapters.
  - `@paradox/schema`: `safeParseExperimentJson` (2 MiB cap, depth `<= 32`, prototype-pollution key rejection), strict Zod v4 `ExperimentDefinitionV1Schema`, semantic topology validator (`ValidationIssue[]`), and `serializeExperiment()`.
- **Phase P1.2 (Deterministic DES Core, Trace & Metrics):**
  - `@paradox/core` (zero deps): `SimTimeUs` clock, `IndexedEventMinHeap` (`(timestampUs, priority, seq)` ordering and `O(log N)` cancellation), `SFC32`+`SplitMix32` derived per-stream PRNGs, pure ES2022 `sha256Hex` + `canonicalStringify`, `SimulationEngine` (`step`, `stepBatch`, `runToCompletion`, zero-time cycle guard, live `(atTimeUs, afterSeq, commandSeq)` command recording/replay, `snapshot`/`restore` version checks, and deterministic vs nondeterministic safety aborts).
  - `@paradox/trace`: `TraceStore` (ring-buffer & halt overflow policies, causal ancestor/descendant traversal, query filters) and `computeTraceDigest`.
  - `@paradox/metrics`: `MetricsCollector` (`METRIC_DEFINITIONS`, terminal latency percentiles, rolling throughput window, irregular-interval time-weighted component utilization, time-series sampling, `snapshot`/`restore`).
- **Phase P1.1 (Workspace Scaffold & Toolchain Verification):**
  - Configured `pnpm@12.23.0` monorepo with strict `typescript@6.0.2` (zero `baseUrl`, explicit `"types"` arrays), `eslint@10.16.0` + `typescript-eslint@8.74.0` (including non-determinism/DOM import restrictions in simulation packages), `vite@8.4.0`, `vitest@5.1.2`, and `@vitest/web-worker@5.1.2`.
  - Created package skeletons for `@paradox/core`, `@paradox/trace`, `@paradox/metrics`, `@paradox/faults`, `@paradox/components`, `@paradox/schema`, `@paradox/labs`, and `@paradox/studio`.
  - Verified clean install (`+200` packages), `build`, `typecheck`, `lint`, `test` (`9/9` smoke tests), and transitive dependency license audit.
- **Documentation adjustments:** Updated `docs/INFRASTRUCTURE.md`, `docs/DECISIONS.md`, and `README.md` with empirically verified published versions (`pnpm@12.23.0`, `eslint@10.16.0`, `@xyflow/react@13.0.3`, `@tanstack/react-virtual@3.14.29`, `@vitest/web-worker@5.1.2`).

---

## [0.0.1] — 2026-11-29 (Internal Documentation Milestone)

### Added
- Governance and workflow suite: `AGENTS.md`, `README.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, `docs/PROGRESS.md`, `docs/VERSIONING.md`, and `docs/RELEASES.md`.
- Core technical and architectural specifications:
  - `docs/PRODUCT.md` — Master Product Specification v1.0 product positioning and scope boundaries.
  - `docs/ARCHITECTURE.md` — Framework-independent monorepo DAG, Web Worker isolation, and state ownership.
  - `docs/ENGINE_SPEC.md` — Deterministic DES core specification (integer `SimTimeUs`, total event order, same-timestamp cycle guard, SFC32/SplitMix32 PRNG, command sequencing, and snapshot contract).
  - `docs/COMPONENT_MODELS.md` — Behavioral models, concurrency semantics, and intentional abstractions for `v0.1.0` components and `v0.3.0`–`v0.5.0` protocol waves.
  - `docs/FAULT_MODEL.md` — Deterministic fault definitions (`BOTH`/`FORWARD`/`REVERSE` directional targeting) and recovery semantics.
  - `docs/EXPERIMENT_SCHEMA.md` — Versioned declarative JSON format (`ExperimentDefinitionV1`) and validation security boundaries.
  - `docs/STUDIO_SPEC.md` — PARADOX Studio layout, Worker slicing, IndexedDB persistence, and metric specifications.
  - `docs/SECURITY.md` — Threat model, CSP-primary network lockdown, resource bounds, and bundle disclosure policy.
  - `docs/TESTING.md` — Determinism equivalence matrix, protocol/fault invariants, and Playwright E2E test plan.
  - `docs/ROADMAP.md` — Multi-phase execution breakdown across `v0.0.1` through `v0.5.0`.
  - `docs/INFRASTRUCTURE.md` — Provisional pinned toolchain (`typescript@6.0.2`, `pnpm@12.24.0`, `eslint@10.11.0`), license review, and Cloudflare Pages Free hosting analysis.
  - `docs/DECISIONS.md` — ADR registry separating confirmed requirements, architectural recommendations, assumptions, and unresolved questions.

> **Note:** `v0.0.1` is an internal documentation milestone (not a public software release). No production code or OSS license is included.
