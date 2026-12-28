# PARADOX `v0.8.0` — Hardening Specification & Pre-Registered Criteria

**Last Updated:** 2026-12-29  
**Branch:** `release/v0.8.0` (branched from published `v0.7.0` @ `6812215447e0dd0be939b55a06723cd477e3d982`)  
**Engine & Product Version:** `0.8.0` (`<0.9.0`, `"v0.7.0"` legacy compatibility rung; schemas `"1.0.0"`–`"1.3.0"`, Snapshot V2, WorkspaceBundle V2, IndexedDB `v3` preserved)

---

## 1. Approved Architectural Decisions (`UQ-039`–`UQ-045`)

| ID | Decision |
| :--- | :--- |
| **`UQ-039`** | Option B architecture authorization — modified by maintainer stop directive to **stop after `P8.3` for human Code Review** before proceeding to `P8.4`–`P8.6`. |
| **`UQ-040`** | Option A — Bounded CI stress suite (`<= 3 min`) **plus** actual local 2-hour wall-clock soak (`pnpm hardening:soak`). A missing 2-hour soak remains an unresolved release gate at `P8.6`. |
| **`UQ-041`** | Option B — Explicitly reject symlink output targets in `@paradox/cli` (`OUTPUT_IS_SYMLINK`) while documenting residual POSIX TOCTOU limitations (`R-04`). |
| **`UQ-042`** | Modified Option A — Strict UTF-8 decoding (`TextDecoder("utf-8", { fatal: true })`) in `@paradox/cli`, returning **`INVALID_INPUT_OR_COMPATIBILITY` (exit code `5`)**, NOT exit code `2`. |
| **`UQ-043`** | Option A — Measure shallow JSON allocation amplification (`R-01`) empirically in `P8.1` before deciding whether structural complexity/node-count bounds are warranted. |
| **`UQ-044`** | Modified Option A — Ensure merged `main` commits execute **both** standard and deep CI validation; use per-commit/per-run concurrency groups on `main` pushes so pending release evidence is never cancelled by subsequent pushes. |
| **`UQ-045`** | Option A — Preserve historical verification reports verbatim; disclose `D-15`'s affected-version range (`v0.5.0`–`v0.6.1`, fixed prior to `v0.7.0` merge) inside `SECURITY.md` and `docs/KNOWN_LIMITATIONS.md`. |

---

## 2. Hardening Defect & Risk Ledger (`H-01`–`H-15`, `R-01`–`R-06`)

| ID | Severity | Location | Status (`P8.0`) | Summary & Planned Resolution | Target Phase |
| :--- | :---: | :--- | :---: | :--- | :---: |
| **`H-01`** | High | `.github/workflows/ci.yml` | **FIXED (`P8.0`)** | `deep-validation` runs on `refs/heads/main`; per-run concurrency prevents cancellations; `ci-gate` checks both job conclusions. | `P8.0` |
| **`H-02`** | High | `packages/studio/src/components/modals/ImportExportModal.tsx` | **FIXED (`P8.5`)** | Enforced pre-read `file.size <= 16 MiB` ceiling, `fileReadSeqRef` stale-completion guard, fatal UTF-8 decode, `.catch()`, preserving active state on failure. | `P8.5` |
| **`H-03`** | High | `packages/studio/src/components/StudioErrorBoundary.tsx`, `main.tsx` | **FIXED (`P8.5`)** | Accessible React `ErrorBoundary` (`role="alert"`) with non-destructive Reset View / Reload Studio, saved-IDB preservation notice, zero raw payload dumps. | `P8.5` |
| **`H-04`** | High | `packages/studio/src/worker/{worker-client,simulation.worker}.ts` | **FIXED (`P8.5`)** | `workerGeneration`, `onmessageerror`, listener detach on terminate, inbound/outbound shape validation, `postMessage` `try/catch` (incl. heartbeat `PING`), `3`-crash restart cap, honest recovery wording. | `P8.5` |
| **`H-05`** | Medium | `packages/studio/src/storage/indexeddb.ts:39-52` | **FIXED (`P8.3`)** | `decodeScopedStorageKey()` enforces canonical `/^[1-9]\d*$/` length and non-empty `entityId` (`expEnd + 1 < length`). | `P8.3` |
| **`H-06`** | Medium | `packages/studio/src/storage/indexeddb.ts:497-560` | **FIXED (`P8.3`)** | `saveExperiment()` checks existing `hasWorkspaceTree` / corrupt / invalid rows and writes inside **one** `readwrite` transaction (eliminates TOCTOU). | `P8.3` |
| **`H-07`** | Medium | `packages/studio/src/storage/indexeddb.ts:630+` | **FIXED (`P8.3`)** | `listExperiments()` & `purgeOrphanedWorkspaceRecords()` iterate via `openCursor()` preserving actual IDB primary keys, surfacing corrupt/null/missing-def/mismatched/numeric-key rows (`invalid: true`, `definition: null`), and protecting children of corrupt parents. | `P8.3` |
| **`H-08`** | Medium | `packages/studio/src/storage/indexeddb.ts:565+` | **FIXED (`P8.3`)** | `saveWorkspace()` verifies duplicate IDs, cross-experiment ownership, `M-02` refs/cycles, SHA-256 digests, and snapshot version via staged `BranchManager.loadWorkspaceBundle()` before writing. | `P8.3` |
| **`H-09`** | Medium | `packages/cli/src/io.ts` | **FIXED (`P8.4`)** | FD-based non-regular input reject (`O_NONBLOCK`+`fstatSync`), strict UTF-8 exit `5` (`UQ-042`), symlink output reject (`OUTPUT_IS_SYMLINK`, `UQ-041`), hardlink/inode aliasing checks, `0o600` temp files, `maxBytes` guard. | `P8.4` |
| **`H-10`** | Medium | `packages/cli/src/commands/{compare,replay,validate}.ts` | **FIXED (`P8.1`)** | Added `packages/cli/src/safe-json.ts` (pre-parse complexity/depth + prototype + non-finite check) and `Object.hasOwn()` guards. | `P8.1` |
| **`H-11`** | Medium | `packages/core/src/canonical.ts` | **FIXED (`P8.1`)** | Added `maxDepth = 32` + cycle `seen` guard + sparse-array fix (`F-04`) to `canonicalStringify()`, and plain-object + throwing-getter guards to `deepCloneJson()`. | `P8.1` |
| **`H-12`** | Medium | `packages/studio/src/styles/{tokens,studio}.css` | **FIXED (`P8.5`)** | Raised `--text-muted` from `#6b7280` (`3.26–4.02:1`) to `#8e98a6` (`5.41–6.66:1` WCAG AA) + defensive `@media (prefers-reduced-motion: reduce)`. | `P8.5` |
| **`H-13`** | Low-Med | `packages/studio/src/App.tsx` | **FIXED (`P8.5`)** | `Escape` clears both `selectNode(null)` and `selectLink(null)`; `Space` only toggles between `RUNNING` and `IDLE`/`PAUSED` (never terminal states). | `P8.5` |
| **`H-14`** | Low-Med | `scripts/lib/dist-staging.mjs:55-60` | **FIXED (`P8.4`)** | Aligned all 7 secret regexes with `ci.yml`; added zero-dep CycloneDX `1.5` SBOM (`13` components) + POSIX `SHA256SUMS.txt` (`unsigned-local-staging`). | `P8.4` |
| **`H-15`** | Low | `packages/sdk/src/{batch,validation}.ts` | **FIXED (`P8.2`)** | Removed redundant `assertSafeJsonStructure()` immediately before single-pass `deepCloneJson()`. | `P8.2` |
| **`R-01`** | Confirmed & Mitigated | `packages/schema/src/security.ts`, `canonical.ts` | **MITIGATED (`P8.1`)** | `16 MiB` empty-object bomb spiked `+732.9 MiB` RSS / `1,827 ms`; `assertRawJsonComplexity()` cut it to `+15.93 MiB` RSS / `82 ms` (`maxContainers = max(100k, floor(maxBytes/32))`). | `P8.1` |
| **`R-02`** | Confirmed & Fixed | `packages/studio/src/storage/indexeddb.ts:265-295` | **FIXED (`P8.3`)** | Reproduced silent skip before `deleteObjectStore`; malformed legacy `v2` rows now abort and roll back cleanly to `v2` preserving all legacy stores/rows intact. | `P8.3` |
| **`R-03`** | Measured (Bounded) | `packages/sdk/src/session.ts` | **BOUNDED (`P8.2`)** | `100` run/fork/compare/delete + deferred lazy trace-sealing cycles: `warmupHeapMiB 17.03` -> `endHeapMiB 16.70` (`-0.34 MiB`, handles `3 -> 3`). Full 2h soak (`UQ-040`) remains an open `P8.6` gate. | `P8.2` |
| **`R-04`** | Residual | `packages/cli/src/io.ts` | **DOCUMENTED (`P8.4`)** | Pre-rename `lstatSync` + FD checks reduce races; POSIX symlink/rename TOCTOU without portable `openat(O_NOFOLLOW)` and parent-dir `fsync` remain honestly documented. | `P8.4` |
| **`R-05`** | Measured (Headless) | `@paradox/studio` | **MEASURED (`P8.5`)** | `64`-node / `128`-link `HARD_RESOURCE_CEILINGS` topology validates, hydrates, initializes, and steps `50` events in `21 ms` (`v080-p85-worker-reliability.test.ts`); interactive canvas drag framerate not benchmarked automatically. | `P8.5` |
| **`R-06`** | Audited (Dev-Only) | `pnpm-lock.yaml` | **AUDITED (`P8.4`)** | `pnpm audit --prod`: **`0` runtime vulnerabilities**. Full audit (`246` deps): `4` transitive `devDependencies` advisories (`eslint` -> `cross-spawn@7.0.6` `1 critical` + `2 high` Windows-only; `minimatch@11.0.9` `1 low`). Lockfile untouched pending maintainer approval (`v0.8.0-pnpm-audit.json`). | `P8.4` |

---

## 3. Pre-Registered Stress & 2-Hour Local Soak Methodology (`P8.2`, `UQ-040`)

Fixed **before** executing `P8.2` stress/soak workloads:

### 3.1 Bounded CI Stress Suite (`validation/stress/run-stress.mjs`, target `<= 3 min`)
1. **Event-queue & zero-time cycle ceilings:** Verify deterministic `RESOURCE_LIMIT_EXCEEDED` at `maxPendingEvents` / `maxSimulationEvents` and `ZERO_TIME_CYCLE_LIMIT_EXCEEDED` at `maxSameTimestampEvents`.
2. **Trace retention & eviction:** Verify both `RING_BUFFER` (exact `traceTruncated` / `truncatedCount` accounting) and `HALT_ON_LIMIT` (deterministic limit halt).
3. **Checkpoint & workspace limits:** Verify `maxAuto = 20` FIFO eviction protecting pinned/manual/branch-base checkpoints, `hardMaxCheckpointsPerExperiment`, and `hardMaxBranchesPerExperiment = 32`.
4. **Batch expansion & progressive report cutoffs:** Reject `> 128` Cartesian runs pre-execution; verify `8 MiB`/`16 MiB` progressive serialization bounds and `0` retained trace arrays.
5. **Async single-flight, cancellation, timeout & disposal:** Verify `OPERATION_IN_PROGRESS` lock, `ABORTED_USER_CANCEL` vs `ABORTED_SAFETY_TIMEOUT` vs `FAILED_INTERNAL`, lock release on throwing callbacks, and zero lingering timers/handles.
6. **Repeated run/fork/compare/delete + deferred sealing churn (`R-03`):** `100` consecutive cycles measuring post-warmup heap delta and verifying deleted branches release references cleanly.
7. **Worker-like subprocess lifecycle churn:** Repeated spawn/message/abort/terminate verifying zero zombie handles.

### 3.2 Two-Hour Local Wall-Clock Soak (`validation/stress/run-soak.mjs --duration-ms 7200000`)
- **Workload Mix (continuous sequential loop):**
  - Core 3-Tier (`100k+` events), Replication (`100k+`), Resilience (`100k+`), Consensus 3-Node (`100k+`), Lab `29` checkpoint -> fork -> mutate -> compare -> delete cycle, `WorkspaceBundleV2` export/parse/load round-trip, and `16`-run consensus batch sweep.
- **Sampling Cadence:** Every `60 s` wall-clock (and after optional `global.gc()` when launched with `--expose-gc`), emit JSONL sample containing `elapsedMs`, `cycle`, `rssBytes`, `heapUsedBytes`, `heapTotalBytes`, `externalBytes`, `arrayBuffersBytes`, `maxRssBytes`, `activeResources` (`process.getActiveResourcesInfo()`), and cumulative `throughputEvPerSec`.
- **Pre-Registered Acceptance Criteria (Post-Warmup = after first `15 min`):**
  - **Zero** uncaught errors, assertion failures, integrity mismatches, or hung cycles.
  - **Active handle stability:** Final handle count `<= warmupHandleCount + 2` (no unbounded timer/stream/worker leaks).
  - **RSS / Heap Plateau:** Post-warmup linear regression slope on `heapUsed` `<= 0.25 MiB / min` (and total post-warmup `heapUsed` growth `<= 64 MiB` across the remaining `105 min`), distinguishing JIT/allocator warmup plateaus from sustained retention leaks.
  - **Peak RSS:** `< 768 MiB` throughout local soak.
- **Honesty Rule:** Short smoke runs verify harness mechanics only and are **never** substituted for the actual 2-hour wall-clock soak (`elapsedMs >= 7_200_000`). Finite soak results never prove universal absence of memory leaks.
