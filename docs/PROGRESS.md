# PARADOX — Implementation Progress Ledger

**Last Updated:** 2026-12-01  
**Active Version:** `v0.2.0` — Divergence (`release/v0.2.0` — Active)  
**Active Branch:** `release/v0.2.0`  
**Repository Baseline:** `v0.1.0` (Genesis) merged to `main` (`3d284eb`, tag `v0.1.0`); `release/v0.2.0` created from `main`.

---

## Version & Phase Overview

| Version | Branch | Target Nature | Status | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **`v0.0.1`** | `release/v0.0.1` | Internal documentation milestone | **Merged & Tagged (`v0.0.1`, `docs-v1`)** | 19 governance/spec documents merged to `main` (`590e341`). |
| **`v0.1.0`** | `release/v0.1.0` | Public Technical Preview | **Merged & Tagged (`v0.1.0` @ `3d284eb`)** | PR #1 merged cleanly; verified `23/23` Vitest (`53/53` tests) and `7/7` E2E on `main`. |
| **`v0.2.0`** | `release/v0.2.0` | Checkpoints & Timeline Branching | **Active (Phases P2.1–P2.5)** | Branched off `3d284eb` (`v0.1.0`); specs locked in [`BRANCHING_COMPARISON_SPEC.md`](./BRANCHING_COMPARISON_SPEC.md). |
| **`v0.3.0`** | `release/v0.3.0` | Replication & Consistency | **Planned** | Depends on `v0.2.0`. |
| **`v0.4.0`** | `release/v0.4.0` | Advanced Resilience | **Planned** | Depends on `v0.3.0`. |
| **`v0.5.0`** | `release/v0.5.0` | Distributed Coordination & Consensus | **Provisional** | Depends on `v0.4.0` and explicit design approval. |

---

## Active Milestone Log: `v0.2.0` (`release/v0.2.0` — Divergence)

### Phase P2.1 — Kernel Snapshot v2 Hardening, Integrity & Determinism Foundation (`Complete`)
- [x] Upgraded `@paradox/core` to `PARADOX_CORE_VERSION = "0.2.0"` and `PARADOX_SNAPSHOT_FORMAT_VERSION = 2` (`snapshotFormatVersion: 2`) with SHA-256 `snapshotDigest` integrity envelope (`SNAPSHOT_INTEGRITY_FAILED`), `assertSafeJsonStructure` + `deepCloneJson` prototype-pollution/cycle guards, and decoupled `traceAnchor` (`O(1)` incremental FNV-1a mix + canonical SHA-256 digest without embedding bulk `TraceEvent[]` arrays).
- [x] Hardened `IndexedEventMinHeap` (`cancelWhere`, `toArray`, deep-cloned event/payload snapshot & restore validation), `SimulationEngine.restore()` (staging validation + rollback safety, `engineVersion`/`experimentSchemaVersion`/`masterSeed` matching, 1-to-1 `componentsState` key verification, timer-ID heap referential checks, `isAtTimestampBoundary()`, dynamic component registration/unregistration, `runBranchMutation`).
- [x] Hardened `@paradox/trace` (`TraceStore.restore` deep-cloning & overflow enforcement, `getAnchor`/`restoreAnchor`/`exportEvents`, `computeStitchedTraceDigest`, `computeTraceEventsDigest`), `@paradox/metrics` (time-weighted component `downtimeUs` / `availabilityPct` / `REMOVED` freeze & strict snapshot validation), `@paradox/faults` (tracked `scheduledDispatchIds`/`firedFaultIds`/`pendingRestoreIds`, future-only fault edit hooks), and all 5 `@paradox/components` + `LinkDirectory.unregisterLink`.
- [x] Verification: `pnpm build`, `pnpm typecheck`, `pnpm lint` (0 errors, 0 warnings), and `pnpm test` (`23/23` files, `57/57` tests including 100k+ event benchmark at `1278ms`, 3x repeat restore non-aliasing, tamper rejection, same-timestamp mid-burst restore, and referential checks) all passed cleanly.
- [x] **Known limitations / deviations at P2.1:** Schema `SUPPORTED_ENGINE_COMPATIBILITY`, `@paradox/branching` checkpoint/branch managers, mutation batch engine, IndexedDB `v2`, and Studio branching UI belong to Phases P2.2–P2.5; workspace `package.json` `"version"` fields stay `"0.1.0"` until `P2.2` lockfile sync.

### Phase P2.2 — Schema Compatibility, Checkpoints & Branching Core (`Complete`)
- [x] Upgraded `@paradox/schema` compatibility (`SUPPORTED_ENGINE_COMPATIBILITY = ">=0.1.0 <0.3.0"`, `assessExperimentEngineCompatibility`, `migrateLegacyExperimentToCurrentEngine`, `safeParseExperimentJson` `maxBytes`, `SCHEMA_PACKAGE_INFO.version = "0.2.0"`), plus Genesis `v0.1.0` compatibility test coverage (`packages/schema/tests/validator.test.ts`).
- [x] Added the ninth workspace package `@paradox/branching` (`packages/branching`, pure simulation ESLint isolation enforced) with `TraceLineageStore` (sealed immutable `TraceSegment` ancestry, stitched multi-branch trace materialization, reference-safe GC), `CheckpointManager` (immutable `SimulationSnapshotV2` capture/restore, `OFF` default auto-checkpointing, `ON_FAULT_INJECTION` / `INTERVAL_TIME` / `INTERVAL_EVENTS` triggers, `maxAuto = 20` FIFO eviction protecting `MANUAL`, `pinned`, and fork-parent checkpoints, `CHECKPOINT_HAS_CHILDREN` / `cascade` delete protection), `BranchManager` (isolated fork execution, `ABORTED_SAFETY_TIMEOUT` / `ABORTED_USER_CANCEL` checkpoint/fork guards), and `ExperimentWorkspaceBundleV2` SHA-256 serialization/tamper verification.
- [x] Linked workspace offline via `pnpm install --offline` and verified `pnpm build`, `pnpm typecheck`, `pnpm lint` (0 errors/warnings), and `pnpm test` (`26/26` test files, `63/63` tests including 100k+ event benchmark at `1451ms` and uninterrupted vs restored/forked canonical parity) all passed cleanly.
- [x] **Known limitations / deviations at P2.2:** Explicit 12-kind `BranchMutation` application (`applyBranchMutationBatch`), entity/link removal causal drain handlers, `compareBranches` analytics, and `@paradox/labs` branching tests belong to Phase P2.3; Studio IndexedDB `v2` and worker/UI branching workbench belong to Phases P2.4–P2.5.

### Phase P2.3 — Explicit Branch Mutation Engine & Comparative Analytics (`Complete`)
- [x] Extended `@paradox/core` (`peekNextEventTimestampUs`), `@paradox/schema` (mutable runtime maps on `HydratedSimulation`), and all 5 `@paradox/components` (`ClientWorkloadComponent.reconfigureWorkload`/`onRemoved`, `LoadBalancerComponent.reconfigure`/`handleRemovedBackend`/`onRemoved`, `ApplicationServerComponent.reconfigureCapacity` with FIFO queue backfill & non-destructive scale-down overflow guard/`reconfigureProcessing`/`onRemoved`, `DatabaseComponent.reconfigureCapacity` & scale-down guard/`reconfigureProcessing`/`onRemoved`, `BidirectionalNetworkLinkComponent.reconfigureDirectionParams`/`onRemoved`, and `LinkDirectory.wasRemoved` + `sendOverLink` post-removal packet drop tracing).
- [x] Implemented `@paradox/branching/src/mutations.ts` (`applyBranchMutationBatch`, wired as default `BranchManager.forkBranch` applier, plus `exportBranchAsExperimentV1`) supporting all 12 allowlisted `BranchMutation` kinds with transactional projected-schema validation, `PAST_MUTATION_REJECTED` guards, causal cleanup & `BRANCH_MUTATION_APPLIED` / `BRANCH_MUTATION_ENTITY_REMOVED` / `BRANCH_MUTATION_PACKET_DROPPED` trace records.
- [x] Implemented `@paradox/branching/src/comparison.ts` (`compareBranches`, `createBranchComparisonSession` cooperative sliced runner, `findFirstTraceDivergence`) with LCA fork anchoring, `FULL_RUN` (`WINDOW_MISMATCH_WARNING`) vs deterministic `SHARED_HORIZON` replay cutoff, explicit `resolvedFailureRate` / `generatedFailureRate` / `postForkThroughputRps` denominators, per-component availability & latency deltas, dual time-series overlay, and `PRNG_PATH_DIVERGENCE` / `NON_PRODUCTION_ESTIMATE` disclosures.
- [x] Wired `@paradox/branching` into `@paradox/labs` and verified `pnpm build`, `pnpm typecheck`, `pnpm lint` (0 errors/warnings), and `pnpm test` (`28/28` test files, `69/69` tests including full mutation suite & counterfactual lab comparisons on `02-db-saturation-cascade`, `03-node-crash-failover`, and `04-network-partition-directional`).
- [x] **Known limitations / deviations at P2.3:** Cooperative worker protocol commands (`COMPARE_BRANCHES`, `FORK_AND_MUTATE_BRANCH`, auto-checkpoint hooks), `paradox-studio-db` IndexedDB `v2` workspace storage, and Studio branching/comparison UI belong to Phases P2.4–P2.5.

### Phase P2.4 — Worker Protocol Extension & IndexedDB `v2` Workspace Persistence (`Complete`)
- [x] Upgraded `packages/studio/src/storage/indexeddb.ts` (`PARADOX_IDB_VERSION = 2`) adding `checkpoints`, `branches`, and `traceSegments` stores with `by_experiment` indexes while preserving `v1` `experiments` intact, synchronous IDB callback chaining for atomic multi-store `readwrite` transactions (`saveWorkspace`/`loadWorkspace`/`deleteExperiment`/`purgeOrphanedWorkspaceRecords`), `onblocked`/`onversionchange` locking handlers, SHA-256 verification on workspace load, and atomic `QuotaExceededError` rollback.
- [x] Extended `@paradox/core` (`peekNextEventSummary`), `packages/studio/src/types/worker-protocol.ts` (`CheckpointSummary` stripping heavy kernel snapshots from 30 Hz telemetry ticks), `packages/studio/src/worker/simulation.worker.ts`, and `packages/studio/src/worker/worker-client.ts` with `SET_AUTO_CHECKPOINT_POLICY` (`OFF` default, pre-fault `ON_FAULT_INJECTION`, `INTERVAL_TIME`, `INTERVAL_EVENTS`), `CAPTURE_CHECKPOINT`, `RESTORE_CHECKPOINT`, `SET_CHECKPOINT_PINNED`, `DELETE_CHECKPOINT`, `FORK_AND_MUTATE_BRANCH`, `SWITCH_BRANCH` (with worker-local branch snapshot cache), `DELETE_BRANCH`, `<= 8 ms` sliced `COMPARE_BRANCHES` (`COMPARE_PROGRESS` / `COMPARE_RESULT`), `EXPORT_WORKSPACE_BUNDLE`, `LOAD_WORKSPACE_BUNDLE`, `EXPORT_BRANCH_EXPERIMENT`, and stitched cross-boundary `QUERY_TRACE` / `GET_CAUSAL_CHAIN` while preserving offline `network-lockdown.ts`.
- [x] Integrated branching, comparison, and atomic workspace storage actions into `packages/studio/src/state/studio-store.ts` (`activeEffectiveConfig` synced separately from base `draftExperiment`, abort-state checkpoint/fork guards).
- [x] Verified `pnpm build`, `pnpm typecheck` (including `src/worker/tsconfig.json`), `pnpm lint` (0 errors/warnings), and `pnpm test` (`28/28` test files, `71/71` tests including `@vitest/web-worker` pre-fault auto-checkpoint + fork + sliced comparison + bundle reload parity and IDB `v1->v2` upgrade / orphan sweep / quota rollback / corruption checks) all passed cleanly.
- [x] **Known limitations / deviations at P2.4:** Visual branching tree sidebar, `Fork & Mutate` accessible dialog, `Branch Compare` workbench tab/charts, `ImportExportModal` bundle v2 UI, Chromium E2E tests, and updated release/verification docs belong to Phase P2.5.

### Phase P2.5 — PARADOX Studio Branching Workbench, Full E2E & Release Docs (`In Progress`)
- [ ] 5-zone UI extensions, `Branch Compare` workbench, Chromium CSP E2E journeys, performance benchmarks, and synchronized `v0.2.0` documentation.

---

## Completed Milestone Archive: `v0.1.0` (`release/v0.1.0`)

### Phase P1.1 — Workspace Scaffold & Runtime Toolchain Verification (Complete)
- [x] Root workspace configured: `package.json`, `pnpm-workspace.yaml` (local `.pnpm-store`, `verifyDepsBeforeRun: false`), `.npmrc`, `pnpm-lock.yaml`, `tsconfig.base.json` (no `baseUrl`, explicit `types`), `tsconfig.json`, `eslint.config.mjs` (forbidding non-deterministic/DOM APIs in simulation packages), `vitest.config.ts`.
- [x] 8 package skeletons created (`core`, `trace`, `metrics`, `faults`, `components`, `schema`, `labs`, `studio` with isolated `src/worker/tsconfig.json`).
- [x] Verified clean `pnpm install` (`+200` packages, `strict-peer-dependencies=true`), `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test` (`9/9` smoke tests including `@vitest/web-worker`).
- [x] Transitive license audit passed (100% MIT runtime deps; dev-only build tools `lightningcss` `MPL-2.0` and `caniuse-lite` `CC-BY-4.0` documented).

### Phase P1.2 — Deterministic DES Engine, Trace & Metrics (Complete)
- [x] `@paradox/core` (zero dependencies): `SimTimeUs` microsecond clock + `msToUs` bounds, `IndexedEventMinHeap` (`O(log N)` `(timestampUs, priority, seq)` ordering and cancellation), `SFC32`+`SplitMix32` derived per-stream PRNGs, pure ES2022 `sha256Hex` + `canonicalStringify`, `SimulationEngine` (`step`, `stepBatch`, `runToCompletion`, `maxSameTimestampEvents` zero-time loop guard, `(atTimeUs, afterSeq, commandSeq)` command recording/replay, `snapshot`/`restore` version guard, `ABORTED_SAFETY_TIMEOUT`/`ABORTED_USER_CANCEL` separation).
- [x] `@paradox/trace`: `TraceStore` (`O(1)` amortized ring-buffer / halt overflow policies, causal ancestor & descendant DAG traversal, filtered query API) and `computeTraceDigest`.
- [x] `@paradox/metrics`: `MetricsCollector` (`METRIC_DEFINITIONS`, request conservation invariant, nearest-rank completed latency percentiles, rolling window throughput, irregular-interval time-weighted utilization integration, deterministic time-series sampling, `snapshot`/`restore`).
- [x] **Known limitations / deviations at P1.2:** No concrete components, fault scheduler, or schema validator yet (scheduled for P1.3–P1.4); `TraceStore` uses `RING_BUFFER` default (`UQ-002`) configurable to `HALT_ON_LIMIT`.

### Phase P1.3 — Experiment Schema, Validation & Fault Framework (Complete)
- [x] `@paradox/faults`: Directional fault types (`BOTH | FORWARD | REVERSE` for `LINK_DISCONNECT`, `LINK_RECONNECT`, `LINK_LATENCY_SPIKE`, `LINK_PACKET_LOSS`; `NODE_CRASH`, `NODE_RECOVER`), `FaultSchedulerComponent` (`EventPriority.SYSTEM_FAULT (0)` dispatch + bounded `durationMs` auto-restore), live external command adapters (`faultInputToExternalCommand` / `externalCommandToFaultPayload`).
- [x] `@paradox/schema`: Safe JSON parser (`2 MiB` ceiling, depth `<= 32`, recursive `__proto__`/`constructor`/`prototype` rejection), strict Zod v4 `ExperimentDefinitionV1Schema` (`schemaVersion: "1.0.0"`), semantic topology validator (`ValidationIssue[]` covering dangling links, self-loops, duplicate links, missing client/routes, resource caps, command monotonicity), deterministic `serializeExperiment()`.
- [x] **Known limitations / deviations at P1.3:** Schema hydration (`hydrateExperiment`) into concrete components belongs to Phase P1.4 (`@paradox/components`); `UQ-003` resolved via default `readRatio: 0.8` on `ClientConfigSchema`.

### Phase P1.4 — Core Infrastructure Components & Model Docs (Complete)
- [x] `@paradox/components`: Implemented `ClientWorkloadComponent` (single-attempt `constant`/`poisson`/`burst`/`finite_batch`, `readRatio`, timeout cancellation, late-response ignore), `LoadBalancerComponent` (round-robin, active probes over real links, `FAIL_FAST_503`), `ApplicationServerComponent` (bounded worker pool + FIFO queue, downstream DB slot holding, optional `downstreamTimeoutMs`, `generation` crash epoch guard), `DatabaseComponent` (abstract READ/WRITE + pool), `BidirectionalNetworkLinkComponent` (independent `forward`/`reverse` latency/jitter/loss/FIFO/disconnect, real `inFlightMessages` telemetry), and `COMPONENT_MODEL_DOCS`.
- [x] `@paradox/core`: Added `currentCausalParentEventId` to `SimulationContext` so intra-event traces preserve upstream causal ancestry without self-loops.
- [x] `@paradox/schema`: Implemented `hydrateExperiment()` compiling validated `ExperimentDefinitionV1` into a wired `SimulationEngine` + `TraceStore` + `MetricsCollector` + components/links/fault-scheduler bundle.
- [x] **Known limitations / deviations at P1.4:** Added `@paradox/trace` and `@paradox/metrics` to `@paradox/schema` dependencies so `hydrateExperiment()` returns a self-contained simulation bundle; added optional `downstreamTimeoutMs` on `ApplicationServerConfigSchema` (documented in `COMPONENT_MODELS.md`).

### Phase P1.5 — Reference Preview Labs & Headless Parity (Complete)
- [x] `@paradox/labs`: Implemented 4 curated deterministic reference experiments (`01-healthy-three-tier`, `02-db-saturation-cascade`, `03-node-crash-failover`, `04-network-partition-directional`) with `learningObjectives`, `expectedObservations`, and `getReferenceLabById()`.
- [x] Verified behavioral assertions, zero-error schema validation, and 100k+ simulation-event scale execution (`1155ms`).
- [x] `@paradox/studio` worker parity test (`lab-runner.worker.ts` + `worker-parity.test.ts`): Proved identical `canonicalStateHash`, `computeTraceDigest`, and metrics summaries between Node.js and `@vitest/web-worker` across all 4 reference labs.
- [x] **Known limitations / deviations at P1.5:** Added `@paradox/trace` and `@paradox/metrics` to `@paradox/labs` dependencies so lab scenario tests can inspect causal trace digests and metrics; interactive Studio UI, IndexedDB, and sliced simulation worker arrive in Phase P1.6.

### Phase P1.6 — PARADOX Studio UI, Cooperative Worker Runtime & IndexedDB (Complete)
- [x] `@paradox/studio/src/worker/`: Implemented `network-lockdown.ts` (defense-in-depth locking `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`), `simulation.worker.ts` (cooperative `8 ms` slicing, visual-only playback speed pacing `0.25x`–`5x`/`MAX`, `<= 30 Hz` snapshot throttling with immediate snapshots on pause/step/fault/completion/abort, incremental trace delta transfer, `QUERY_TRACE`, `GET_CAUSAL_CHAIN`), and `worker-client.ts` (typed RPC + watchdog abort recovery).
- [x] `@paradox/studio/src/storage/indexeddb.ts`: Implemented `IndexedDbExperimentRepository` (`paradox-studio-db` v1, store `experiments` keyed by `id`) storing declarative `ExperimentDefinitionV1` payloads only, handling `QuotaExceededError` and `navigator.storage.estimate()`.
- [x] `@paradox/studio/src/state/`: Implemented `studio-store.ts` (Zustand) enforcing `IDLE`-only structural mutations, live directional fault injection (`BOTH` default, `FORWARD`, `REVERSE`), trace filtering/causal navigation, and `topology-templates.ts`.
- [x] `@paradox/studio/src/components/` & `src/styles/`: Built 5-zone graphite/charcoal engineering UI (TopToolbar, LeftSidebar, React Flow `@xyflow/react@13.0.3` TopologyCanvas with custom `InfrastructureNode` + `NetworkLinkEdge` rendering real interpolated `inFlightMessages`, RightInspector + FaultInjectionPanel, BottomWorkbench with `@tanstack/react-virtual` EventStream + CausalTrace Diff + deterministic SVG charts with fault markers & `METRIC_DEFINITIONS` disclosure), native `<dialog>` `ModelDocsModal` & `ImportExportModal`, and keyboard shortcuts (`Space`, `.`, `R`, `Delete`/`Backspace` in `IDLE`, `Escape`).
- [x] Verification: `pnpm build`, `pnpm typecheck` (including `src/worker/tsconfig.json`), `pnpm lint` (0 errors, 0 warnings), and `pnpm test` (`23/23` test files, `53/53` tests including 5 `@vitest/web-worker` simulation worker tests & 4 store/IndexedDB tests) all passed cleanly. Production Vite build sizes (`dist/index.html` 0.49 kB, `simulation.worker` 195.60 kB, `index.css` 30.03 kB, `index.js` 725.08 kB / 221.32 kB gzip).
- [x] **Known limitations / deviations at P1.6:** Browser-rendered `@playwright/test` E2E verification, HTTP `_headers` production CSP configuration (`connect-src 'none'`), and Cloudflare Pages Free deployment packaging checks are deferred to Phase P1.7; manual Vite chunk splitting was not added in P1.6 (single main JS chunk 725 kB / 221 kB gzip, well within Cloudflare's 25 MiB limit).

### Phase P1.7 — E2E Browser Verification, Security Audit & Preview Readiness (Complete)
- [x] Added pinned `@playwright/test@1.65.1` (`Apache-2.0`) and Chromium Headless Shell (`159.0.8154.6` / r1255), configured [playwright.config.ts](../playwright.config.ts), and wired `"test:e2e"` + root typecheck coverage (`tsconfig.json` including `packages/studio/e2e/**/*.ts`).
- [x] Configured production HTTP security headers ([`packages/studio/public/_headers`](../packages/studio/public/_headers)) and Vite build-only `<meta http-equiv="Content-Security-Policy">` injection + preview headers ([`vite.config.ts`](../packages/studio/vite.config.ts)) enforcing `connect-src 'none'`, `script-src 'self'`, `style-src 'self'`, `worker-src 'self' blob:`, and `frame-ancestors 'none'`.
- [x] **CSP & UI Defect Fixes:** Added `z.config({ jitless: true })` in `@paradox/schema/src/experiment-schema.ts` to eliminate two Zod v4 `Function("")` probes flagged under strict CSP (`script-src:eval`), wired `FaultInjectionPanel` node/link toggles to store selection, refactored static component inline styles into `studio.css`, disambiguated modal/lock-banner button labels, and preserved React Flow `measured` node dimensions & reference identity during drag in `TopologyCanvas.tsx` (fixing canvas blanking/flicker when dragging nodes).
- [x] Executed full Chromium E2E suite ([`packages/studio/e2e/studio.spec.ts`](../packages/studio/e2e/studio.spec.ts)): verified `7/7` journeys passing (`0` CSP violations, `0` outbound network calls, `0` console/page errors, Node vs Chromium Worker digest parity, fault lifecycle + causal DAG + SVG charts, `IDLE`-only structural locks, IndexedDB persistence across reload, Export/Import JSON round-trip + confidentiality warning, `Space`/`.`/`R`/`Escape` keyboard shortcuts, `1024x768` responsive layout, and continuous node/edge visibility during node drag).
- [x] Audited `packages/studio/dist/` (`7` files, largest JS chunk `724.87 kB` / `221.29 kB` gzip) against Cloudflare Pages Free limits (`25 MiB` file max, `20,000` files max) and authored [docs/KNOWN_LIMITATIONS.md](./KNOWN_LIMITATIONS.md) + [docs/VERIFICATION_REPORT_v0.1.0.md](./VERIFICATION_REPORT_v0.1.0.md).
- [x] **Known limitations / deviations at P1.7:** None blocking release; primary UI bundle uses a single JS chunk (`724.87 kB` / `221.29 kB` gzip), well within Cloudflare's `25 MiB` file limit.

### Next Gate
- Maintainer review and explicit approval of `release/v0.1.0` (Phases P1.1–P1.7) before merging to `main` or tagging `v0.1.0`.

---

## Session Handover Notes

### Session 1 (`2026-11-29`)
- **Inspected actual repo state:** Confirmed `main` @ `ab9e280` has no code, no packages, no `package.json`, no `LICENSE`; Node `v24.12.0`, npm `11.6.2`, Corepack `0.34.5`, Yarn present locally.
- **Confirmed technical decisions locked into specs:** `typescript@6.0.2`, `pnpm@12.24.0`, `eslint@10.11.0` (with documented `9.x` fallback) as provisional baselines pending clean install verification in `v0.1.0` Phase 1; bidirectional links with `BOTH | FORWARD | REVERSE` directional fault targeting; single-attempt `v0.1.0` client timeouts; structural mutations locked post-run until reset; protocol wave separation (`v0.3.0` replication/consistency, `v0.4.0` resilience/queues, `v0.5.0` consensus); Cloudflare Pages Free static hosting; CSP-primary network isolation.
- **Unresolved items carried forward:** See [docs/DECISIONS.md](./DECISIONS.md#4-unresolved-decisions--open-questions).
