# PARADOX — Implementation Progress Ledger

**Last Updated:** 2026-11-30  
**Active Version:** `v0.1.0` (Public Technical Preview — Phase P1.5 Complete)  
**Active Branch:** `release/v0.1.0`  
**Repository Baseline:** `v0.0.1` merged to `main` and tagged `v0.0.1` / `docs-v1`; `release/v0.1.0` branched from `main`.

---

## Version & Phase Overview

| Version | Branch | Target Nature | Status | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **`v0.0.1`** | `release/v0.0.1` | Internal documentation milestone | **Merged & Tagged (`v0.0.1`, `docs-v1`)** | 19 governance/spec documents merged to `main`. |
| **`v0.1.0`** | `release/v0.1.0` | Public Technical Preview | **In Progress (P1.5 Complete)** | P1.1–P1.5 complete; awaiting approval for P1.6 (`@paradox/studio` UI, Worker & IndexedDB). |
| **`v0.2.0`** | `release/v0.2.0` | Checkpoints & Timeline Branching | **Planned** | Depends on `v0.1.0`. |
| **`v0.3.0`** | `release/v0.3.0` | Replication & Consistency | **Planned** | Depends on `v0.2.0`. |
| **`v0.4.0`** | `release/v0.4.0` | Advanced Resilience | **Planned** | Depends on `v0.3.0`. |
| **`v0.5.0`** | `release/v0.5.0` | Distributed Coordination & Consensus | **Provisional** | Depends on `v0.4.0` and explicit design approval. |

---

## Current Milestone Log: `v0.1.0` (`release/v0.1.0`)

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

### Next Gate
- Maintainer review of Phase P1.5 (`@paradox/labs` + Node/Worker parity) before starting Phase P1.6 (`@paradox/studio`).

---

## Session Handover Notes

### Session 1 (`2026-11-29`)
- **Inspected actual repo state:** Confirmed `main` @ `ab9e280` has no code, no packages, no `package.json`, no `LICENSE`; Node `v24.12.0`, npm `11.6.2`, Corepack `0.34.5`, Yarn present locally.
- **Confirmed technical decisions locked into specs:** `typescript@6.0.2`, `pnpm@12.24.0`, `eslint@10.11.0` (with documented `9.x` fallback) as provisional baselines pending clean install verification in `v0.1.0` Phase 1; bidirectional links with `BOTH | FORWARD | REVERSE` directional fault targeting; single-attempt `v0.1.0` client timeouts; structural mutations locked post-run until reset; protocol wave separation (`v0.3.0` replication/consistency, `v0.4.0` resilience/queues, `v0.5.0` consensus); Cloudflare Pages Free static hosting; CSP-primary network isolation.
- **Unresolved items carried forward:** See [docs/DECISIONS.md](./DECISIONS.md#4-unresolved-decisions--open-questions).
