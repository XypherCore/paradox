# PARADOX `v0.6.0` — SDK, CLI, Cooperative Async, Batch & Distribution Specification

**Last Updated:** 2026-12-15  
**Target Release Branch:** `release/v0.6.0` (branched off synchronized `main` @ `f4e4885561e05edcdc2aed72030e5ee24d688520`)  
**Engine & Package Baseline:** `0.6.0` (`PARADOX_CORE_VERSION = "0.6.0"`, `PARADOX_SNAPSHOT_FORMAT_VERSION = 2`)  
**Governing Decisions:** `DEC-031` (`UQ-024`–`UQ-030`), `DEC-032` (`P6.1`), `DEC-033` (`P6.2`), `DEC-034` (`P6.3`), `DEC-035` (`P6.4`), `DEC-036` (`P6.5`) & Mandatory Corrections `#1`–`#9`

---

## 1. Architectural Scope & Decisions (`UQ-024`–`UQ-030`)

1. **Workspace Package Topology (`UQ-024`):** PARADOX now contains all **`13`** workspace packages in an acyclic dependency DAG:
   - **`@paradox/sdk`** (`packages/sdk`, Layer 6 — **Implemented in `P6.1`, Extended in `P6.3`**): Environment-neutral ES2022 SDK (`"types": []`, zero `node:*` imports, zero DOM/Worker globals, strict ESLint global-purity rules enforced). Runs identically in Node.js `>=22.12.0` and browser/Web Worker runtimes; exports single-run/comparison lifecycle plus `runBatch`/`runBatchAsync`, `evaluateAssertions`/`evaluateCompareAssertions`, and `BATCH_LIMIT_CEILINGS`.
   - **`@paradox/cli`** (`packages/cli`, Layer 7 — **Implemented in `P6.2`, Extended in `P6.3`**): Node.js `>=22.12.0` CLI binary (`paradox`, `"types": ["node"]`), consuming the public SDK contract exclusively (`--version`/`-V`, `--help`/`-h`, `labs list`, `labs run`, `validate`, `run`, `replay`, `compare`, and `batch`, plus `--assert` / `--fail-on-not-applicable`). Enforces incremental chunk byte limits during ingestion, pre-flight input/output path collision checks, atomic temp-sibling rename writes, relative `EXPERIMENT_FILE` host resolution, and live `SIGINT`/`SIGTERM` cancellation.
   - **Bundled Distribution Candidates:** Staged external distribution targets **`@xyphercore/paradox`** (SDK) and **`@xyphercore/paradox-cli`** (CLI). Source repository manifests remain `"private": true` (`UQ-026`). Public `@xyphercore` npm namespace ownership remains unverified until explicitly provisioned and authorized by the maintainer; zero automatic publishing or registry edits are permitted.
2. **Engine Version, Snapshot & Schema Compatibility (`UQ-025`):**
   - `PARADOX_CORE_VERSION`, package versions, and `*_PACKAGE_INFO.version` advance cleanly to `"0.6.0"`.
   - `@paradox/schema` retains declarative schemas `"1.0.0"`, `"1.1.0"`, `"1.2.0"`, and `"1.3.0"` (no `"1.4.0"` schema added), advances upper compatibility bounds to `<0.7.0`, adds the `"v0.5.0"` compatibility rung (`>=0.5.0 <0.6.0`), and rejects prior-engine checkpoints (`engineVersion !== "0.6.0"`) with `INCOMPATIBLE_SNAPSHOT_VERSION` (`DEC-018`) while preserving incompatible stored workspaces intact.
3. **Studio Worker Preservation (`UQ-027`):** `@paradox/studio` keeps its existing `simulation.worker.ts` live streaming, `network-lockdown.ts`, lazy Vite/Rolldown `paradox-labs-*` splits, and IndexedDB `v3` persistence undisturbed. Cross-environment interoperability is verified via bi-directional `WorkspaceBundleV2` (`"2.0.0"`) round-trips.
4. **Excluded Extensions (`UQ-030`):** Arbitrary user JS plugins, `eval` / `new Function` / dynamic `import()` of user files, raw `SimulationEngine` / `SimulationContext` hooks, public `runBoundedRaftStateExploration` APIs, and distributed multi-host worker orchestration (`UQ-028` Option A: sequential batch execution only) are explicitly excluded.

---

## 2. Public API Ownership, Immutability & Type-Safety (`Correction #8`)

### 2.1 Entrypoints & Lazy Labs Separation
- **`@xyphercore/paradox` (`.`)**: Exports validation, strict SemVer 2.0.0 assessment (`parseSemverString`, `compareSemverVersions`, `assessEngineCompatibility`), `ExperimentBuilder`, `createSimulationSession`, `runExperiment`, `runExperimentAsync`, `compareIndependentExperiments`, `compareIndependentExperimentsAsync`, `exportReproducibilityArtifact` / `reproduceFromArtifact`, cooperative schedulers, `parseWorkspaceBundleJson`, and structured diagnostics/types (`P6.2`/`P6.3` extend with CLI, `runBatch`, and declarative assertions). **MUST NOT eagerly import `@paradox/labs` scenario payloads** so consumer applications and headless runners pay zero scenario bloat when importing the core SDK.
- **`@xyphercore/paradox/labs` (`./labs`)**: Dedicated subpath exporting `listLabs`, `getLab`, `runLab`, `runLabAsync`, and `SdkReferenceLabDescriptor` catalog metadata on demand.

### 2.2 Defensive Copy & Zero-Internal-Exposure Contract
- **No Mutable Engine Exposure:** `SimulationEngine`, `IndexedEventMinHeap`, `PrngRegistry`, `Sfc32Prng`, `TraceStore`, `MetricsCollector`, `CheckpointManager`, `BranchManager`, `RaftNodeComponent`, and `LinkDirectory` are strictly encapsulated inside `packages/sdk/src` via ES2022 private class fields (`#`) and closures and NEVER exported or returned.
- **Ingress Validation & Cloning:** Every caller input (`SdkExperimentDefinitionV1`, `SdkWorkspaceBundleV2`, `SdkLiveFaultInput`, `SdkBranchMutation[]`, `SdkReproducibilityArtifactV1`) runs through `assertSafeJsonStructure` (depth `<= 32`, rejecting `__proto__`/`constructor`/`prototype` and non-finite numbers) and `deepCloneJson` before storage or hydration. Subsequent caller mutations cannot affect an active session.
- **Egress Immutability:** Accessors (`getEffectiveConfig()`, `getMetrics()`, `getConsensusReport()`, `getReplicationSummary()`, `getResilienceSummary()`, `queryTrace()`, `getCausalChain()`, `getResult()`, `listLabs()`, `getLab()`, `compareBranches()`) return fresh deep-cloned plain JSON/readonly DTO structures.
- **Self-Contained Declarations & Drift Guard:** `packages/sdk/src/types.ts` defines the standalone public TypeScript surface with **zero references to `@paradox/*` private workspace package names**. External compilation with `typescript@6.0.2` (`strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `moduleResolution: "Bundler"`) is verified automatically alongside compile-time structural parity checks (`packages/sdk/tests/type-parity.test.ts`) and isolated `.tgz` packaging verification (`scripts/verify-sdk-dist.mjs`).
- **Pre-`1.0.0` Stability Classification (`P6.1`–`P6.3` Implemented):**
  - `Core Preview (0.6.x)`: `SDK_VERSION`, `RESULT_FORMAT_VERSION`, `REPRODUCIBILITY_FORMAT_VERSION`, `BATCH_REPORT_VERSION`, `BATCH_SCHEMA_VERSION`, `validateExperimentSpec`, `parseExperimentJson`, `parseWorkspaceBundleJson`, `parseSemverString`, `compareSemverVersions`, `assessEngineCompatibility`, `createSimulationSession`, `runExperiment`, `runExperimentAsync`, `reproduceFromArtifact`, `reproduceFromArtifactAsync`, `listLabs`, `getLab`, `runLab`, `runLabAsync`.
  - `@beta`: `createExperimentBuilder`, `compareIndependentExperiments`, `compareIndependentExperimentsAsync`.
  - `@experimental` *(implemented in `P6.3`)*: `BATCH_LIMIT_CEILINGS`, `runBatch`, `runBatchAsync`, `runLabBatch`, `runLabBatchAsync`, `validateBatchSpec`, `parseBatchSpecJson`, `validateAssertions`, `validateCompareAssertions`, `evaluateAssertions`, `evaluateCompareAssertions`, `BatchExperimentSpecV1`, `BatchReportV1`, `DeclarativeAssertion`, `DeclarativeCompareAssertion`, `AggregateBatchAssertion`.

---

## 3. Cooperative Asynchronous Execution & Cancellation Contract (`Correction #1`)

Long-running SDK operations (`runExperimentAsync`, `session.runToCompletionAsync`, `session.compareBranchesAsync`, `runBatchAsync`) MUST support genuine cooperative multi-slice yielding through an injected environment-neutral scheduler rather than wrapping a blocking loop in `Promise.resolve(...)`.

### 3.1 Scheduler Interface & Host Adapters

```ts
export interface CooperativeYieldScheduler {
  yieldSlice(signal?: CooperativeSignal): Promise<void>;
}

export interface AsyncSliceBudget {
  readonly maxSliceWallMs?: number | undefined; // default: 8
  readonly maxSliceEvents?: number | undefined; // default: 2_000
  readonly scheduler?: CooperativeYieldScheduler | undefined;
  readonly nowMs?: (() => number) | undefined; // observational clock only; NEVER alters SimTimeUs
}
```

- **Environment-Neutral Resolution (`@paradox/sdk`):** Because `@paradox/sdk` compiles under `"types": []`, default yield adapters resolve safely via runtime feature detection without requiring `@types/node` or DOM libs in SDK source:
  - **Node.js Adapter (`createMacrotaskYieldScheduler`):** Uses `globalThis.setTimeout(resolve, 0)` (or Node `setImmediate` when explicitly supplied by `@paradox/cli`) between slices so pending `SIGINT`/`SIGTERM`, `AbortSignal` timers, and I/O callbacks execute between deterministic slices.
  - **Browser Adapter:** Uses `MessageChannel` / `setTimeout(resolve, 0)` without importing `window`.
  - **Sync vs Async Determinism Parity:** Slice yielding alters **only** host wall-clock scheduling between `SimulationEngine.stepBatch({ maxEvents, maxWallClockMs, nowMs })` calls; `SimTimeUs`, event order, PRNG draws, and resulting `canonicalStateHash` remain 100% invariant across slice budgets (`maxSliceEvents = 1` === `10_000` === synchronous `runToCompletion()`).

### 3.2 Session Reentrancy, Concurrency, Disposal & Callback Rules
1. **Single-Flight Session Lock:** Each `SimulationSession` enforces an `activeAsyncOperation` flag (`null` or `"RUN" | "COMPARE"`). Invoking any async method (`runToCompletionAsync`, `compareBranchesAsync`) OR mutating/stepping sync method (`step`, `runToCompletion`, `injectFault`, `captureCheckpoint`, `restoreCheckpoint`, `forkBranch`, `switchBranch`, `loadWorkspaceBundle`) while `activeAsyncOperation !== null` **immediately rejects / throws `ParadoxSdkError("OPERATION_IN_PROGRESS")`** without corrupting the active operation.
2. **Pre-Aborted & Mid-Flight Cancellation Ownership:** Callers own `AbortSignal` (`CooperativeSignal`).
   - If `signal.aborted === true` prior to starting an async run, the session does NOT execute a single simulation step, invokes `abortNonDeterministic("ABORTED_USER_CANCEL", "Aborted prior to slice execution")` (hydrating once if the session was still `IDLE`), and resolves `SdkRunResultV1` cleanly with `termination.status === "ABORTED_USER_CANCEL"` and `termination.deterministic === false` without advancing virtual time; mid-flight abort invokes `engine.abortNonDeterministic("ABORTED_USER_CANCEL")` **strictly between** completed `stepBatch` slices (never mid-`step()`) and resolves `SdkRunResultV1` cleanly with `termination.status === "ABORTED_USER_CANCEL"` and `termination.deterministic === false`.
3. **Disposal During Active Async Execution:** Calling `session.dispose()` while `activeAsyncOperation !== null` sets a `disposeRequested` cancellation flag, halts cleanly at the next slice boundary, releases internal engine/trace references, transitions `session.getState()` to `"DISPOSED"`, and settles the in-flight async call with `ParadoxSdkError("CANCELLED", "Session disposed during execution")`. All subsequent calls on a `"DISPOSED"` session throw `ParadoxSdkError("INVALID_STATE")`.
4. **Progress Callback Error Recovery:** If caller's `onProgress` hook throws (synchronously or returns a rejected Promise), the session stops stepping cleanly at that boundary, transitions cleanly to terminal `"FAILED_INTERNAL"`, clears `activeAsyncOperation`, preserves the thrown error cause in `ParadoxSdkDiagnostic`, and rejects/returns fatal internal error cleanly without leaking `activeAsyncOperation` lock.

---

## 4. Fatal Error Classification & CLI Exit-Code Precedence (`Correction #2`)

### 4.1 Exhaustive Engine & SDK Outcome Taxonomy
Simulation termination states in `RunStatus` (`packages/core/src/types.ts`) are strictly disjoint:

| `RunStatus` | Deterministic? | Triggers | Resumable Checkpoint? |
| :--- | :---: | :--- | :---: |
| **`COMPLETED_BY_CONDITION`** | Yes (`true`) | Queue drained, `maxVirtualTimeUs`, `maxEventsProcessed`, `maxGeneratedRequests`, `stopWhenIdle` | Yes (`MANUAL`/`AUTO`) |
| **`ABORTED_LIMIT_EXCEEDED`** | Yes (`true`) | `RESOURCE_LIMIT_EXCEEDED` or `ZERO_TIME_CYCLE_LIMIT_EXCEEDED` | Read-only inspect / non-forkable beyond cap |
| **`ABORTED_SAFETY_TIMEOUT`** | No (`false`) | Worker watchdog or `maxWallClockMs` exceeded | **Forbidden** (`DEC-015`) |
| **`ABORTED_USER_CANCEL`** | No (`false`) | `AbortSignal`, `SIGINT`/`SIGTERM`, operator cancel | **Forbidden** (`DEC-015`) |
| **`FAILED_INTERNAL`** | Error (`false`) | Any non-limit `ParadoxError` (`UNKNOWN_COMPONENT`, `CAUSAL_TIME_VIOLATION`, `INVALID_STATE`) or unexpected runtime exception | **Forbidden** (cannot mask crash as checkpointable state) |

> **Hard Invariant:** `SimulationEngine` NEVER maps unexpected errors or invalid internal states to `ABORTED_LIMIT_EXCEEDED`, and NEVER leaves `runStatus === "RUNNING"` when an error aborts `step()` or `runToCompletion()`. All SDK diagnostics preserve original `code`, `category`, `message`, `path`, and structured cause metadata (`causeCode` / serialized message without raw host credential leaks).

### 4.2 Authoritative CLI Exit Codes & Precedence (`0`–`5`)

| Exit Code | Symbolic Name | Meaning |
| :---: | :--- | :--- |
| **`5`** | `INVALID_INPUT_OR_COMPATIBILITY` | Unknown CLI flags, malformed JSON, payload limit exceeded (`>2 MiB` / `>16 MiB` / `>1 MiB` batch), schema/semantic validation error, batch spec exceeding static bounds (`>128` runs), `INCOMPATIBLE_SCHEMA`, `INCOMPATIBLE_SNAPSHOT`, `SNAPSHOT_INTEGRITY_FAILED`. |
| **`1`** | `RUNTIME_IO_ERROR` | Filesystem read/write failure (`ENOENT`, `EACCES`), broken pipe, unexpected host crash, or simulator **`FAILED_INTERNAL`** crash. |
| **`4`** | `CANCELLED_OR_TIMEOUT` | Nondeterministic termination (`SIGINT`, `SIGTERM`, `ABORTED_USER_CANCEL`, `--wall-timeout-ms` -> `ABORTED_SAFETY_TIMEOUT`). |
| **`3`** | `RESOURCE_LIMIT_TERMINATED` | Deterministic resource ceiling reached (`ABORTED_LIMIT_EXCEEDED`, `ZERO_TIME_CYCLE_LIMIT_EXCEEDED`, or `maxTotalEventsPerBatch` / `maxBatchReportSerializedBytes` hit), **unless** every supplied assertion intentionally asserted `RUN_STATUS === "ABORTED_LIMIT_EXCEEDED"` and passed! |
| **`2`** | `ASSERTION_OR_VERIFICATION_FAILED` | Any required assertion evaluated to **`FAIL`**, **`INCONCLUSIVE`**, or **`ERROR`** (`allowIncompleteEvidence: false`, `failOnAborted: true`, nonexistent cluster target, insufficient observations), or `--verify-hash` mismatch. |
| **`0`** | `SUCCESS` | Deterministic run/validation/replay/compare/batch succeeded **AND** all required assertions passed (`PASS`). **Note:** Simulated infrastructure failures (e.g., `QUEUE_FULL_503`, `NODE_CRASH`, `FAILED_TIMEOUT`) during valid simulation execution still exit **`0`** when no assertion fails. |

**Deterministic Multi-Failure Exit Precedence (Single Run or Batch):** When a batch or composite command hits multiple terminal failure categories, exit code resolves strictly in descending severity order:
**`5` (Invalid/Incompatible Input) > `1` (Runtime/Internal/I/O Failure) > `4` (Cancelled/Wall Timeout) > `3` (Deterministic Limit Hit) > `2` (Assertion/Hash Verification Failure) > `0` (Success)**.

---

## 5. Reproducible Isolated Staging & Packaging Strategy (`Correction #3`)

Because public npm owns `@paradox` (`HTTP 200`) and unscoped `paradox` (`HTTP 200`) externally while `@xyphercore/*` remains unverified (`404`), AND CI requires `"private": true` on all workspace source manifests during development:

1. **Source Manifest Purity:** Every `packages/*/package.json` manifest retains `"private": true`, exact pinned versions, and `"license": "Apache-2.0"` in Git. Zero tracked manifests are weakened or mutated by build/test scripts.
2. **Bundled SDK Architecture (`@xyphercore/paradox`):** Uses existing **`vite@8.4.0`** (Rolldown library mode, `0` new external devDependencies, `sourcemap: false`) to bundle private `@paradox/{core,trace,metrics,faults,resilience,components,protocols,schema,branching,labs}` modules into clean ES2022 entry bundles (`dist/index.js` without eager `labs`, plus `dist/labs.js`), marking **`zod`** external (`"zod": "4.6.7"`, `MIT`) paired with self-contained TypeScript declarations (`dist/index.d.ts`, `dist/labs.d.ts`) referencing zero `@paradox/*` workspace names.
3. **Reproducible Isolated Staging Pipeline (`scripts/lib/{dist-staging,isolated-consumer-check}.mjs`, `scripts/stage-dist.mjs`, `scripts/verify-{dist,sdk-dist,cli-dist}.mjs` — Implemented in `P6.4`):**
   - Outputs exclusively into gitignored `.dist-staging/` (never mutating `packages/*/package.json`).
   - Copies compiled `dist/`, `LICENSE`, `NOTICE`, and `README.md` for `sdk` -> `.dist-staging/.../sdk/` and writes a transient manifest cleanly for `"name": "@xyphercore/paradox"`, omitting `"private"`, declaring `"dependencies": { "zod": "4.6.7" }`, valid `"exports"` (`.` and `./labs`), and `"files": ["dist", "LICENSE", "NOTICE", "README.md"]`.
   - Stages `cli` -> `.dist-staging/.../cli/` rewriting `"@paradox/sdk"` specifiers to `"@xyphercore/paradox"` cleanly in `.js`/`.d.ts` (`"name": "@xyphercore/paradox-cli"`, `"bin": { "paradox": "./dist/bin.js" }`, `"dependencies": { "@xyphercore/paradox": "0.6.0" }`, zero bundled duplicate simulation engine inside CLI!).
   - Packs `zod-4.6.7.tgz`, `xyphercore-paradox-0.6.0.tgz`, and `xyphercore-paradox-cli-0.6.0.tgz` via `pnpm pack`, verifies tarball contents directly via `tar -tzf`, and executes offline external consumer verification (`tsconfig` strict + `declaration: true`, downstream `.d.ts` emission, ESM runtime + installed `.bin/paradox` execution).
   - Packs `xyphercore-paradox-0.6.0.tgz` and `xyphercore-paradox-cli-0.6.0.tgz` via `pnpm pack`.
4. **Offline Isolated Consumer Gate:** Extracts/installs the packed `.tgz` tarballs into an isolated consumer directory **outside** the monorepo (`--offline`, resolving `zod` from local cached tarball/store without registry network calls), verifying:
   - Consumer `tsc --strict --noEmit` imports `@xyphercore/paradox` and `@xyphercore/paradox/labs` with **`0` unresolved `@paradox/*` specifiers**.
   - Node ESM imports run headless experiments and `@xyphercore/paradox-cli`'s `paradox` bin executes against the installed `@xyphercore/paradox` tarball cleanly.
   - Packed archives contain `LICENSE` + `NOTICE` and **`0` `.js.map` files**.

---

## 6. Aggregate Batch Resource Safety & Sequential Execution (`Correction #4` & `UQ-028`)

1. **Sequential Execution Only (`UQ-028`):** `runBatch` / `runBatchAsync` execute trials strictly one at a time (`concurrency: 1`) in deterministic `(axisIndexOrder, seedOrder)`. Each trial creates an isolated `SimulationSession`, computes `SdkRunResultV1`, and calls `session.dispose()` immediately before advancing to the next trial.
2. **Why `dispose()` Alone Is Insufficient (`Correction #4`):** Disposing engines frees simulation heaps/traces, **but does not bound retained `BatchReportV1`, serialized output strings, cloned assertion trees, or temporary cloning buffers.** Therefore, PARADOX enforces strict aggregate ceilings across **every** batch layer:

| Batch Resource Ceiling (`BATCH_LIMIT_CEILINGS`) | Hard Limit | Enforcement Point |
| :--- | :--- | :--- |
| **`maxBatchSweepSpecBytes`** | `1 MiB` (`1_048_576` B) | Checked pre-`JSON.parse` on raw text/file. |
| **`maxAxesPerBatch`** | `4` axes | Pre-execution validation (`exit 5`). |
| **`maxRunsPerBatch`** | `32` default / `128` hard | Computed on Cartesian expansion BEFORE run 0 executes (`exit 5`). |
| **`maxTotalEventsPerBatch`** | `2_000_000` default / `10_000_000` hard | Tracked cumulatively; remaining runs abort/skip deterministically if exceeded (`exit 3`). |
| **`maxAssertionsPerRun`** | `64` assertions | Pre-execution spec validation (`exit 5`). |
| **`maxViolationsRetainedPerBatchRun`** | `16` violation records per run summary | Bounded slice + explicit `violationsSummaryTruncated: boolean`. |
| **`maxRetainedTraceEventsInBatchReport`** | `0` (`traceDigest` & counts only) | Full trace arrays MUST NOT accumulate across batch runs (`--trace-out` forbidden in batch mode). |
| **`maxBatchReportSerializedBytes`** | `16 MiB` (`16_777_216` B) | Measured progressively across serialized per-run entries with 2x cloning headroom reserve (`>= 8 MiB` report stops accumulating & halts with exit `3` before exceeding `16 MiB` serialization spike!). |
| **`< 512 MiB` Peak RSS Target** | **Empirically verified (`225.34 MiB` peak RSS / `225.49 MiB` OS maxRSS)** | Verified in `P6.5` (`scripts/benchmark-v060.mjs`) under isolated 32-run consensus batch (`16` seeds x `2` timeout profiles, `30,670` total events). |

---

## 7. Five-State Fail-Closed Declarative Assertion Contract (`Correction #5`)

Zero `eval`, zero `new Function`, and zero arbitrary JS/JSONPath expressions. Assertions evaluate exclusively over structured typed targets (`RUN_STATUS`, `METRIC`, `CONSENSUS_INVARIANT`, `REPLICATION_INVARIANT`, `CANONICAL_HASH`, `TRACE_TRUNCATED`, and `COMPARE_DELTA`).

### 7.1 Per-Assertion Outcome Taxonomy

| Outcome | Trigger Condition | Effect on `allPassed` / Exit `2` (CI Default) |
| :--- | :--- | :---: |
| **`PASS`** | Target resolved unambiguously, denominator/evidence valid, comparator succeeded | Passed (`0`) |
| **`FAIL`** | Value violated comparator OR `CONSENSUS_INVARIANT` targeted a **nonexistent clusterId** OR `--verify-hash` mismatch OR safety violations `> 0` | **Failed (`exit 2`)** |
| **`INCONCLUSIVE`** | `failOnAborted: true` and run terminated `ABORTED_*` / `FAILED_INTERNAL`; OR `incompleteEvidence === true` (with `allowIncompleteEvidence: false` default); OR `traceTruncated === true` on trace-sensitive checks; OR insufficient denominator (`completedRequests === 0` for `latencyP95Ms`, `generatedRequests === 0` for `availabilityRatio`, `observationCount === 0`) | **Failed — fail-closed (`exit 2`)** *(unless explicit opt-in)* |
| **`NOT_APPLICABLE`** | Valid run succeeded (`COMPLETED_BY_CONDITION`), target subsystem absent (e.g., `REPLICATION_INVARIANT` on pure core `"1.0.0"` experiment with zero replication nodes, or `CONSENSUS_INVARIANT` `clusterId: "*"` with `consensusClusters.length === 0`) | **Failed if `failOnNotApplicable !== false` (strict CI default)** |
| **`ERROR`** | Unsupported metric name, invalid comparator operand for target type (e.g., string vs numeric `gt`), malformed assertion evaluation state | **Failed (`exit 2` runtime eval / `exit 5` pre-flight schema)** |

### 7.2 Termination vs Assertion Separation & Precedence
1. **Strict Separation:** `SdkRunResultV1.termination` ALWAYS reports simulation execution facts (`COMPLETED_BY_CONDITION`, `ABORTED_*`, `FAILED_INTERNAL`) independently of `SdkRunResultV1.assertions`. An aborted run never flips to `COMPLETED` if assertions pass, nor does a failed assertion alter `canonicalStateHash` or `termination.status`.
2. **Deterministic Outcome Rollup Precedence & Aggregate Checks:** When aggregating multiple assertions across a single run or across `AggregateBatchAssertion` rows:
   **`ERROR` > `FAIL` > `INCONCLUSIVE` > `NOT_APPLICABLE` > `PASS`**.
   Any summary with rollup !== `"PASS"` (or strict `NOT_APPLICABLE` with `failOnNotApplicable !== false`) sets `assertions.allPassed = false` and fails CI cleanly (`exit 2`, unless pre-empted by exit `5` / `1` / `4` / `3` precedence in §4.2!). For `PASS_RATE` aggregate assertions over metric/numeric/status targets, callers MUST supply an explicit `perRunComparator` separate from the `[0..1]` pass-rate `comparator`.

---

## 8. Versioned Result Formats & Reproducibility Contract (`Correction #6`)

`RESULT_FORMAT_VERSION = "1.0.0"` (`SdkRunResultV1`) and `BATCH_REPORT_VERSION = "1.0.0"` (`BatchReportV1`) version independently of `ExperimentSchemaVersion` (`"1.0.0"`–`"1.3.0"`).

### 8.1 Mandatory Provenance Fields on `SdkRunResultV1`
Every result contains:
- `resultFormatVersion: "1.0.0"`, `sdkVersion`, `engineVersion` (`"0.6.0"`), `snapshotFormatVersion` (`2`).
- `experimentId`, `experimentName`, `experimentSchemaVersion`.
- `reproducibility`:
  - `effectiveSeed`: `string | number` actually hydrated into the engine (reflecting `--seed` / `seedOverride`),
  - `configDigest`: SHA-256 of canonicalized normalized `ExperimentDefinitionV1`,
  - `appliedLimits`: concrete resolved `ResourceLimits`,
  - `terminationCondition`: resolved `TerminationCondition`,
  - `traceRetention`: `{ overflowPolicy, maxTraceEvents }`,
  - `recordedCommandsCount` & `recordedCommandsDigest`: SHA-256 of canonical `recordedCommands[]`,
  - `branchAncestry`: optional `{ branchId, parentBranchId, forkCheckpointId, forkVirtualTimeUs, forkAfterSeq }` when executed/replayed on a branched workspace (`null` on standalone runs),
  - `cliCommand`: exact reproducible CLI invocation template.
- `canonicalStateHash` & `traceDigest` (`traceEventCount`, `traceTruncated`, `traceEvictedCount`), flagged explicitly with `complete: boolean` (`true` ONLY for `COMPLETED_BY_CONDITION`; `false` for `ABORTED_*` and `FAILED_INTERNAL`, where `canonicalStateHash` MUST NOT be treated as equivalent or completed baseline).
- `executionTelemetry`: `{ deterministic: false, runtime: "node" | "web-worker" | "browser" | "unknown", wallDurationMs: number }`. **Strictly excluded from `batchDigest` and all cross-run canonical checks.**

### 8.2 Reproducibility Artifact Export & Equivalence Boundaries
- **Explicit Reproducibility Export Contract (`REPRODUCIBILITY_FORMAT_VERSION = "1.0.0"`):** `session.exportReproducibilityArtifact()` produces `SdkReproducibilityArtifactV1` capturing normalized `experiment` (including live `recordedCommands`), `configDigest`, `recordedCommandsDigest`, `traceOverflowPolicy`, `branchAncestry`, `status`, `complete`, `expectedCanonicalStateHash` (`null` on non-deterministic aborts/failures), and `expectedTraceDigest`. `reproduceFromArtifact()` and `reproduceFromArtifactAsync()` re-verify digests and deterministically re-execute standalone artifacts or branched artifacts (requiring the companion `SdkWorkspaceBundleV2` whenever `branchAncestry.forkAfterSeq > 0`).
- **No Reconstruction From Hashes Alone:** `configDigest`, `canonicalStateHash`, and `traceDigest` are cryptographic verification commitments — users CANNOT reconstruct topology, logs, or snapshots from digests alone; full normalized JSON (plus `WorkspaceBundleV2` for branched lineage) is required to replay.
- **Same-Engine Equivalence Only:** Deterministic equality holds **strictly** between executions running matching `engineVersion` (`"0.6.0"` verified across all `29` reference labs in `P6.5` across Direct Node Engine, SDK Sync, SDK Async `maxSliceEvents=7`/`2000`, Bundled SDK Chromium Web Worker under `connect-src 'none'`, Studio `simulation.worker` Chromium CSP, and CLI subprocess execution). Minor engine upgrades (`0.5.0 -> 0.6.0`) intentionally may alter internal snapshot/hash outputs and are NEVER claimed cross-version digest-equivalent.

---

## 9. Comparison Semantics: Counterfactual Branches vs Independent Experiments (`Correction #7`)

PARADOX explicitly distinguishes two fundamentally different comparison operations and NEVER fabricates shared ancestry between unrelated experiments:

1. **`session.compareBranches(...)` (`ComparisonKind = "COUNTERFACTUAL_BRANCH"`):**
   - Compares two branches (`branchIdA`, `branchIdB`) inside a single lineage workspace sharing verified `lcaCheckpointId`, immutable `ancestorTraceSegmentIds`, `forkTimeUs`, and `forkTraceSeq`.
   - Supports `SHARED_HORIZON` (replaying/truncating strictly to `min(endTimeAUs, endTimeBUs)`) and `FULL_RUN`, computing authentic `firstDivergence` / `firstOperationalDivergence` post-fork trace cursors, `timeSeriesOverlay`, and explicit metric denominators (`completedRequests`, `generatedRequests`, `resolvedFailureRate`).
2. **`compareIndependentExperiments(...)` (`ComparisonKind = "INDEPENDENT_EXPERIMENTS"`):**
   - Executes two arbitrary standalone experiments (`experimentA`, `experimentB`, e.g., two CLI file inputs `expA.json` vs `expB.json`).
   - Returns `IndependentExperimentComparisonReport` with:
     - `lcaCheckpointId: null` (ZERO fabricated fork timestamps or shared trace segments),
     - Exact per-experiment `durationUsA` & `durationUsB` (`durationsMatch: boolean`),
     - Explicit `durationMismatchWarning` whenever `durationUsA !== durationUsB` or `generatedRequestsA !== generatedRequestsB` so throughput/availability deltas carry transparent denominators,
     - Scalar deltas (`completedRequestsDelta`, `failedRequestsDelta`, `availabilityRatioDelta`, `throughputRpsDelta`, latency deltas, protocol summary deltas) WITHOUT synthetic trace-divergence diffing across incompatible event topologies.
