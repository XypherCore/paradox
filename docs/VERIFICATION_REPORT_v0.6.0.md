# PARADOX `v0.6.0` — Extensibility Verification & Release Readiness Report

**Release Branch:** `release/v0.6.0` (branched off synchronized `main` @ `f4e4885561e05edcdc2aed72030e5ee24d688520`)  
**Engine & Product Baseline:** `PARADOX_CORE_VERSION = "0.6.0"` · `SDK_VERSION = "0.6.0"` · `CLI_VERSION = "0.6.0"` · Schemas `"1.0.0"`–`"1.3.0"` · `WorkspaceBundleV2 = "2.0.0"` · `snapshotFormatVersion = 2` · `RESULT_FORMAT_VERSION = "1.0.0"` · `BATCH_SCHEMA_VERSION = "1.0.0"`  
**Verification Date:** `2026-12-15` (Node.js `v24.12.0`, `darwin/x64`, `pnpm@12.23.0`)  
**License & Distribution Status:** `Apache-2.0` (`LICENSE` & `NOTICE` preserved across root + all `13` workspace packages with `"private": true`; `$0` external expenditure; `0` npm packages published)

---

## 1. Automated Verification Matrix

Every automated gate below executed directly on `release/v0.6.0`:

| Gate / Command | Observed Result | Scope & Evidence |
| :--- | :--- | :--- |
| **`pnpm install --frozen-lockfile --offline`** | **PASSED** | Offline workspace verification across all `14` workspace projects with unchanged `pnpm-lock.yaml`. |
| **`pnpm build`** | **PASSED** | All `13` packages compiled cleanly (`core` .. `sdk` -> `cli` + `studio` Vite 8 Rolldown bundle, `0` `.js.map` source maps). |
| **`pnpm typecheck`** | **PASSED** | Root + all `13` workspace packages (`typescript@6.0.2`, `"types": []` inside `@paradox/sdk`, `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`). |
| **`pnpm lint`** | **PASSED (`0` errors, `0` warnings)** | `eslint .` across all TypeScript modules, Studio worker/UI, tests, `examples/*.mjs`, and `scripts/*.mjs`. |
| **`pnpm test` (Vitest)** | **PASSED (`67/67` files, `310/310` tests)** | Full legacy `v0.1.0`–`v0.5.0` suite (including Consensus `raft-explorer` & `100`-seed adversarial fault matrix), `P6.0` defect regression suites, SDK contract/builder/async/repro/batch/assertion suites, CLI subprocess/signal/interop tests, `29/29` SDK+Worker+CLI cross-runtime parity, and `29/29` Studio `@vitest/web-worker` parity. |
| **`pnpm verify:dist` / `verify:sdk-dist` / `verify:cli-dist`** | **PASSED** | Reproducible offline `.dist-staging/` bundling & tarball packing for `@xyphercore/paradox` (`244,607 B`) + `@xyphercore/paradox-cli` (`33,215 B`), isolated offline consumer `npm install --offline`, strict external `tsc --declaration` (`"types": []`), sibling resolution, hash parity, and fail-closed Exit `2`. |
| **`pnpm verify:parity`** | **PASSED (`29/29` labs x `6` paths)** | Direct Node Engine === SDK Sync === SDK Async (`maxSliceEvents=7` & `2000`) === Bundled SDK in Chromium Web Worker (CSP `connect-src 'none'`) === Studio `simulation.worker` in Chromium Web Worker (CSP `connect-src 'none'`) === CLI subprocess (`paradox labs run --json`). |
| **`pnpm verify:examples`** | **PASSED (`10/10` examples)** | Executed `examples/01`–`06`, `09-studio-cli-portability.mjs`, `ci-gate/ci-gate.mjs`, POSIX `07-cli-workflow.sh`, and validated security/SHA pinning in `08-github-actions/paradox-gate.yml`. |
| **`pnpm test:e2e` (Playwright Chromium)** | **PASSED (`21/21` specs)** | All `v0.1.0`–`v0.5.0` Studio specs (`1`–`20`) plus `P6.4` Test `#21` Studio <-> CLI `WorkspaceBundleV2` portability & non-destructive `"0.5.0"` IndexedDB `v3` rejection under `connect-src 'none'` (`0` outbound requests, `0` console errors). |

---

## 2. Cross-Runtime Determinism Parity (`29/29` Labs x `6` Runtimes)

`pnpm verify:parity` ([`verify-cross-runtime-parity.mjs`](../scripts/verify-cross-runtime-parity.mjs)) together with [`labs-parity.test.ts`](../packages/sdk/tests/labs-parity.test.ts) and [`cross-runtime-parity.test.ts`](../packages/cli/tests/cross-runtime-parity.test.ts) verified bit-identical `termination.status`, `virtualTimeUs`, `eventsProcessed`, `canonicalStateHash`, `traceDigest`, `generatedRequests`, `completedRequests`, `failedRequests`, and `metrics.consensus` (`invariantViolationsTotal`, `maxCommitIndex`, `maxLastApplied`) across all `29` curated labs (`01`–`29`):

1. **Direct Engine (Node.js):** `hydrateExperiment()` + `SimulationEngine.runToCompletion()`.
2. **SDK Sync (`@paradox/sdk/labs`):** `runLab(id)` + repeat execution.
3. **SDK Async (Tiny & Normal Cooperative Slices):** `runLabAsync(id, { maxSliceEvents: 7, maxSliceWallMs: 1 })` and `runLabAsync(id, { maxSliceEvents: 2_000, maxSliceWallMs: 8 })`.
4. **Bundled SDK in Real Chromium Web Worker:** Compiled `@paradox/sdk/labs` executed inside Chromium `Worker` served offline over `127.0.0.1` with strict CSP `connect-src 'none'; worker-src 'self'`.
5. **Studio Built `simulation.worker` in Chromium Web Worker:** Compiled `packages/studio/dist/assets/simulation.worker-*.js` driven over strict CSP with `INIT` -> `RUN` (`speed: "MAX"`).
6. **CLI Subprocess Execution:** `node packages/cli/dist/bin.js labs run <id> --json --quiet`, plus mid-run checkpoint capture/restore (`labs-parity.test.ts`) and live fault injection `SdkReproducibilityArtifactV1` -> `paradox replay --verify-hash` across all four schema eras (`"1.0.0"`–`"1.3.0"`).

### Legitimate Cross-Path Execution Differences (Disclosed Without False Equivalence)

- **Studio UI Frame Throttling & Time-Series Sampling:** `simulation.worker.ts` samples intermediate `50 ms` series points during interactive `RUNNING` UI playback (`34 ms` throttle at non-`MAX` speeds or multi-slice progression), whereas synchronous CLI/SDK runs return terminal metrics directly; virtual time, event order, trace SHA-256 digests, and `canonicalStateHash` are never altered by telemetry sampling.
- **Nondeterministic Wall-Clock Interrupts:** Cancellation (`ABORTED_USER_CANCEL`, `SIGINT`/`SIGTERM`, `--wall-timeout-ms` / `ABORTED_SAFETY_TIMEOUT`) depends on host speed and stops cleanly at slice boundaries (`deterministic: false`); aborted runs are blocked from canonical hash equivalence checks (`DEC-015`).
- **Node vs Worker Subprocess Startup Overhead:** CLI subprocess invocations incur Node module boot and JSON stdout serialization latency absent from in-process `SimulationEngine` calls.

---

## 3. Empirical Performance, Overhead, Slicing & Peak RSS Benchmarks

Measured cleanly via [`benchmark-v060.mjs`](../scripts/benchmark-v060.mjs) (`pnpm benchmark:v060`) against compiled `packages/*/dist` on Node.js `v24.12.0` (`darwin/x64`):

### 3.1 CLI Cold-Start & End-to-End Invocation Latency

| Binary / Workload | Samples | Min | Median | Mean | Max |
| :--- | :---: | ---: | ---: | ---: | ---: |
| **Workspace CLI (`packages/cli/dist/bin.js --version --json`)** | `5` | `233.02 ms` | `234.03 ms` | `234.12 ms` | `235.44 ms` |
| **Workspace CLI (`labs run lab-01-healthy-three-tier --json`)** | `3` | `457.93 ms` | `461.14 ms` | `460.45 ms` | `462.27 ms` |
| **Bundled Installed CLI (`@xyphercore/paradox-cli --version --json`)** | `5` | `169.15 ms` | `169.28 ms` | `169.77 ms` | `170.91 ms` |
| **Bundled Installed CLI (`@xyphercore/paradox-cli labs run lab-01`)** | `3` | `396.61 ms` | `397.71 ms` | `397.36 ms` | `397.77 ms` |

### 3.2 `100k+`-Event Simulation Scale & Honest SDK vs. Direct Engine Overhead Evaluation

| Workload (`>= 100k` Events & Standard Lab 01) | Events | Direct Engine + TraceDigest | SDK `runExperiment` (Sync) | End-to-End Overhead | SDK Async (`2000` ev) | Async vs Sync |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Standard Lab 01 (`01-healthy-three-tier`)** | `3,280` | `147.62 ms` (`22,219 ev/s`) | `170.86 ms` (`19,197 ev/s`) | `+15.74%` | `170.29 ms` (`3` slices) | `-0.33%` |
| **Core 3-Tier (`100k+` scaled)** | `157,675` | `2,302.19 ms` (`68,489 ev/s`) | `3,407.85 ms` (`46,268 ev/s`) | **`+48.03%`** | `3,349.13 ms` (`127` slices) | `-1.72%` |
| **Replication (`100k+` scaled)** | `157,058` | `2,834.03 ms` (`55,419 ev/s`) | `4,015.87 ms` (`39,109 ev/s`) | **`+41.70%`** | `4,020.18 ms` (`150` slices) | `+0.11%` |
| **Resilience (`100k+` scaled)** | `112,325` | `2,069.58 ms` (`54,274 ev/s`) | `3,361.32 ms` (`33,417 ev/s`) | **`+62.42%`** | `3,161.38 ms` (`106` slices) | `-5.95%` |
| **Consensus 3-Node (`100k+` scaled)** | `107,756` | `6,055.50 ms` (`17,795 ev/s`) | `8,228.86 ms` (`13,095 ev/s`) | **`+35.89%`** | `8,419.72 ms` (`481` slices) | `+2.32%` |

- **Fine-Slice Cooperative Yielding Overhead (`Core 100k+`, `maxSliceEvents: 200`, `maxSliceWallMs: 2`):** `796` macrotask yields in `3,420.15 ms` vs synchronous `3,408.54 ms` (**`+0.34%`**).
- **Honest Assessment of the `< 5%` SDK Overhead Target (`core100kPhaseBreakdown`, `157,675` events):**
  - **Pure simulation execution loop (`SimulationEngine.stepBatch` vs direct `runToCompletion()`):** `1,200.85 ms` vs `1,175.15 ms` (**`+2.19%`** — **satisfies `< 5%`**).
  - **Why full `runExperiment()` measures `+35.89%`–`+62.42%` higher end-to-end:** On session completion, `EncapsulatedSimulationSession` invokes `BranchManager.syncBranchProgress()` to clone and SHA-256-seal `100,000` trace events into `TraceLineageStore` (`1,079.66 ms` on Core 100k), before `#buildRunResult()` independently hashes active trace events (`~1,038.49 ms`). Deferring trace-segment sealing lazily for unbranched sessions was intentionally deferred past `v0.6.0` to preserve strict branching compatibility invariants.

### 3.3 Comparison Slicing, 32-Run Consensus Batch Peak RSS & Snapshot/Bundle Interop

- **Lab 29 `BranchComparisonSession.stepSlice(8, nowMs)` (`SHARED_HORIZON`):** `initMs: 15.93 ms`; **`4` slices** (`min: 6.74 ms`, `median: 8.12 ms`, `mean: 7.81 ms`, `p95/max: 8.25 ms`, total `31.24 ms`); `completedDelta: +1`, `failedDelta: -1`.
- **Scaled 1,000-Request SDK `compareBranchesAsync({ maxSliceWallMs: 8 })`:** `327.09 ms` total with post-fork trace divergence verified (`tracesIdenticalPostFork: false`).
- **Isolated 32-Run Consensus Batch (`20-cons-healthy-consensus` x `16` seeds x `2` election timeout configs):**
  - `status: "COMPLETED"` (`32/32` runs, `30,670` total events, `allAssertionsPassed: true`).
  - Throughput: `2,275.74 ms` wall time (**`14.06 runs/s`**, **`13,477 events/s`**), `155,004 B` serialized `BatchReportV1`, `batchDigest: f25b00643e70...`.
  - **Memory & RSS (`< 512 MiB` Target Met Cleanly):** Baseline RSS `56.04 MiB`, Peak sampled `process.memoryUsage().rss` **`225.34 MiB`**, Peak `heapUsed` `82.58 MiB`, OS `process.resourceUsage().maxRSS` **`225.49 MiB`** (`44%` of the `512 MiB` ceiling).
- **Snapshot & `WorkspaceBundleV2` Round-Trip Latencies:**

| Scenario | `SnapshotV2` Size | SDK Capture | SDK Restore | Bundle JSON Size | Export Serialize | Schema Parse | SDK Load |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `lab-01-healthy-three-tier` | `10,842 B` | `1.44 ms` | `1.52 ms` | `1,897,694 B` | `57.79 ms` | `110.04 ms` | `222.07 ms` |
| `lab-19-resil-counterfactual-comparison` | `11,445 B` | `1.63 ms` | `3.16 ms` | `1,320,626 B` | `37.33 ms` | `72.98 ms` | `152.97 ms` |
| `29-cons-counterfactual-comparison` | `27,071 B` | `3.86 ms` | `3.17 ms` | `376,471 B` | `17.77 ms` | `22.33 ms` | `48.41 ms` |

---

## 4. Bundled Distribution Artifacts, Studio Assets & Security / License Audit

- **Staged Provisional Artifacts (`.dist-staging/`, cleaned after checks, `0` npm packages published):**
  - **`@xyphercore/paradox` (`0.6.0`):** `dist/index.js` (`23,559 B`, zero `@paradox/labs` payload), `dist/labs.js` (`125,289 B`), self-contained `.d.ts` (zero `@paradox/*` specifiers or internal engine symbols), packed `.tgz` **`244,607 B`** (`19` entries, `LICENSE`, `NOTICE`, `README.md`, `zod: "4.6.7"`).
  - **`@xyphercore/paradox-cli` (`0.6.0`):** `dist/bin.js` (`442 B`, `0o755`), depends strictly on external `@xyphercore/paradox` (no duplicate engine bundle), packed `.tgz` **`33,215 B`** (`34` entries, `LICENSE`, `NOTICE`, `README.md`).
- **Studio Production Bundle (`packages/studio/dist/assets`, `0` `.js.map` files):**
  - Worker: `simulation.worker-BLrtNDRF.js` (`708,682 B`).
  - Client JS chunks (all strictly `< 320 kB`): `paradox-protocols` (`316,019 B`), `index` (`308,110 B`), `xyflow-vendor` (`284,678 B`), `paradox-engine` (`272,476 B`), `react-vendor` (`218,235 B`), `zod-vendor` (`91,804 B`), `paradox-labs-cons` (`28,462 B`), `paradox-labs-repl` (`26,614 B`), `paradox-labs-resil` (`23,614 B`), `paradox-labs-core` (`12,923 B`), `rolldown-runtime` (`590 B`).
- **CSP, Privacy & License Hygiene (`Apache-2.0`):** Root + all `13` workspace `package.json` manifests keep `"license": "Apache-2.0"` and `"private": true`; all dependencies use exact pinned versions with zero new third-party dependencies added; unmodified `LICENSE` + updated `NOTICE`; zero credential patterns across `packages/`; Playwright Chromium confirms `connect-src 'none'` with zero outbound calls and IndexedDB `v3` preservation of `"0.5.0"` rows.

---

## 5. Final Release Gate Status

**`release/v0.6.0` (`P6.0`–`P6.5`) is complete and release-ready.** Execution is **STOPPED prior to merging into `main`, applying any `v0.6.0` Git tags, creating a GitHub Release, or publishing packages to npm**, awaiting explicit maintainer review and authorization.

---

## 6. Post-Release Dated Integrity Addendum (`2026-12-26`, `v0.6.1`)

1. **Merge & Tag Reconciled:** `release/v0.6.0` was merged to `main` and tagged `v0.6.0` at `0a93f2a3f9e14019e08a1fceb34d26dc56b52cd0`.
2. **Defects Discovered Post-Release & Fixed in `v0.6.1`:** Historical sections above are preserved verbatim. Subsequent read-only auditing and live reproduction against `0a93f2a` uncovered release-blocking correctness defects remediated on `release/v0.6.1` (full ledger in [`VERIFICATION_REPORT_v0.6.1.md`](./VERIFICATION_REPORT_v0.6.1.md)): `D-01` (Raft `TERM_FENCE` ACK), `D-02` (branch schema auto-upgrade snapshot mismatch), `D-03` (3+ level mutation truncation), `D-04` (`TraceStore.restoreAnchor()` non-idempotence), `D-05` (`RaftInvariantMonitor` independence/blind spots), `D-06` (`raft-explorer.ts` signature/truncation), `D-07` (`batch.ts` byte-limit loop break/surrogates/`PASS_RATE`), `D-08` (dropped ancestor `traceTruncated`), `D-09` (`tracesIdenticalPostFork` payload omission & `SHARED_HORIZON` cutoffs), `D-10` (non-atomic `loadWorkspaceBundle`), `D-12a/b/c/d` (`AppServer` deadlines, `MessageQueue` crash `maxDeliveries` & `DISK_IO_ERROR`, `LocalClockModel` cumulative `offsetMs`, Raft `NOOP` retry), `D-13` (missing workspace dep build in `examples/08-github-actions/paradox-gate.yml`), and confirmed `D-14` schema/SDK/CLI/staging edge cases.
3. **CI Coverage Qualification:** `.github/workflows/ci.yml` at `v0.6.0` did not execute `pnpm verify:dist`, `pnpm verify:examples`, or `pnpm verify:parity`; those gates plus expanded 10-package zero-dep checks and broader secret scans were added in `v0.6.1` (`074b2d5`).
