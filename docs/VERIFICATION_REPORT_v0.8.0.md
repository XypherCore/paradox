# PARADOX `v0.8.0` — Hardening Verification & Release-Readiness Report

**Release Branch:** `release/v0.8.0` (branched off synchronized `main` / tag `v0.7.0` @ `6812215447e0dd0be939b55a06723cd477e3d982`)  
**Engine & Product Version:** `0.8.0` (`<0.9.0`, `"v0.7.0"` legacy rung; Schemas `"1.0.0"`–`"1.3.0"`, Snapshot V2, WorkspaceBundle V2, IndexedDB `v3`)  
**Verification Date:** `2026-12-29` (`Node.js v24.12.0`, `darwin/x64`, `pnpm@12.23.0`)  
**License & Governance:** `Apache-2.0` (`LICENSE`, `NOTICE`, `pnpm-lock.yaml` zero diff vs `v0.7.0`; `"private": true` across all `14` manifests; `13` workspace packages; `10` zero-external-dep packages; `$0` mandatory additional spend; `0` npm packages published)

> [!WARNING]
> **Release-Readiness Verdict: CONDITIONAL NO-GO (Pending 2 Open Maintainer Gates)**  
> All engineering, security, fuzzing, stress, persistence, distribution, parity, and Chromium E2E gates executed cleanly on `release/v0.8.0`. Two explicit release-governance gates remain open before merging/tagging:
> 1. **2-Hour Local Wall-Clock Soak (`UQ-040`):** Only the `9.1 s` harness verification check has run; the full `7,200 s` soak (`pnpm hardening:soak`) has **not** yet been executed.
> 2. **Transitive `devDependencies` Audit (`R-06`):** `pnpm audit --prod` reports **`0` runtime vulnerabilities**, but full workspace `pnpm audit` reports `4` transitive `devDependencies` advisories under `eslint` (`cross-spawn@7.0.6`: `1 critical` + `2 high`, Windows-only; `minimatch@11.0.9`: `1 low`). `pnpm-lock.yaml` was not modified without maintainer approval.

---

## 1. Defect & Risk Disposition (`H-01`–`H-15`, `R-01`–`R-06`, `F-01`–`F-04`)

| ID | Phase | Disposition | Summary & Verification |
| :--- | :---: | :---: | :--- |
| **`H-01`** | `P8.0` | **FIXED** | `.github/workflows/ci.yml` executes `deep-validation` on `refs/heads/main` with per-run non-cancelling concurrency and `ci-gate` checking both job conclusions (`UQ-044`). |
| **`H-02`** | `P8.5` | **FIXED** | `ImportExportModal.tsx` enforces pre-read `16 MiB` ceiling, `fileReadSeqRef` stale-completion guard, fatal UTF-8 decode, `.catch()`, preserving active state on failure (E2E `#22`). |
| **`H-03`** | `P8.5` | **FIXED** | `StudioErrorBoundary.tsx` wraps `<App />` with `role="alert"`, non-destructive Reset View/Reload actions, saved-IDB notice, and zero raw payload dumps. |
| **`H-04`** | `P8.5` | **FIXED** | `worker-client.ts` & `simulation.worker.ts` add generation IDs, `onmessageerror`, listener detach on terminate, inbound/outbound shape checks, `postMessage` `try/catch`, and `3`-crash restart cap (`v080-p85-worker-reliability.test.ts`). |
| **`H-05`** | `P8.3` | **FIXED** | `decodeScopedStorageKey()` enforces `/^[1-9]\d*$/` and non-empty `entityId` (`expEnd + 1 < length`). |
| **`H-06`** | `P8.3` | **FIXED** | `saveExperiment()` checks `hasWorkspaceTree` / corrupt / invalid rows and writes inside one `readwrite` transaction. |
| **`H-07`** | `P8.3` | **FIXED** | `listExperiments()` & `purgeOrphanedWorkspaceRecords()` use `openCursor()` preserving real IndexedDB primary keys and child rows of corrupt parents (`definition: null`, `invalid: true`). |
| **`H-08`** | `P8.3` | **FIXED** | `saveWorkspace()` checks duplicate IDs, cross-experiment ownership, `branches.length > 0`, staged `M-02` refs/cycles, SHA-256 digests, and snapshot version before writing. |
| **`H-09`** | `P8.4` | **FIXED** | `packages/cli/src/io.ts`: `O_NONBLOCK` + `fstatSync` regular-file input check, fatal UTF-8 exit `5` (`UQ-042`), symlink output reject (`OUTPUT_IS_SYMLINK`, `UQ-041`), hardlink/inode aliasing checks, `0o600` temp files (`v080-p84-io-security.test.ts`). |
| **`H-10`** | `P8.1` | **FIXED** | `packages/cli/src/safe-json.ts` across `compare`, `replay`, and `validate` (`v080-p81-json-safety.test.ts`). |
| **`H-11`** | `P8.1` | **FIXED** | `canonicalStringify()` enforces `maxDepth = 32`, cycle guard, and sparse-array fix (`F-04`); `deepCloneJson()` rejects non-plain objects and wraps throwing getters (`v080-p81-canonical.test.ts`). |
| **`H-12`** | `P8.5` | **FIXED** | `--text-muted` raised from `#6b7280` (`3.26–4.02:1`) to `#8e98a6` (`5.41–6.66:1` WCAG AA) + `@media (prefers-reduced-motion: reduce)` (E2E `#22`). |
| **`H-13`** | `P8.5` | **FIXED** | `Escape` clears both `selectNode(null)` and `selectLink(null)`; `Space` only toggles `RUNNING` <-> `IDLE`/`PAUSED`. |
| **`H-14`** | `P8.4` | **FIXED** | Secret regexes aligned with `ci.yml` (`7` patterns); deterministic zero-dep CycloneDX `1.5` SBOM (`13` components) + POSIX `SHA256SUMS.txt` (`unsigned-local-staging`). |
| **`H-15`** | `P8.2` | **FIXED** | Removed redundant `assertSafeJsonStructure()` immediately before single-pass `deepCloneJson()` in `batch.ts` and `validation.ts`. |
| **`F-01`–`F-04`** | `P8.1` | **FIXED** | JSON `1e309` -> `Infinity` (`F-01`), throwing/non-finite host `nowMs()` (`F-02`), unbounded `PositionSchema` (`F-03`), sparse-array hole serialization (`F-04`). |
| **`R-01`** | `P8.1` | **MITIGATED** | `assertRawJsonComplexity()` cut `16 MiB` empty-object bomb from `1,827.4 ms` / `+732.9 MiB` RSS to `82.15 ms` / `+15.93 MiB` RSS (`97.9%` RSS reduction). |
| **`R-02`** | `P8.3` | **FIXED** | Malformed legacy `v2 -> v3` rows abort and roll back cleanly to `v2` preserving all legacy stores/rows untouched. |
| **`R-03`** | `P8.2` | **BOUNDED** | `100` run/fork/compare/delete + deferred lazy sealing cycles: `17.03 MiB -> 16.70 MiB` (`-0.34 MiB`, handles `3 -> 3`). |
| **`R-04`** | `P8.4` | **DOCUMENTED** | Residual POSIX symlink/rename TOCTOU without portable `openat(O_NOFOLLOW)` and non-portable parent-directory `fsync` documented honestly. |
| **`R-05`** | `P8.5` | **MEASURED** | `64`-node / `128`-link `HARD_RESOURCE_CEILINGS` topology validates, hydrates, initializes, and steps `50` events in `21 ms` (headless; interactive canvas drag FPS not auto-benchmarked). |
| **`R-06`** | `P8.4` | **AUDITED (OPEN)** | `0` runtime vulnerabilities (`pnpm audit --prod`); `4` transitive `devDependencies` advisories (`eslint` tree) recorded in [`v0.8.0-pnpm-audit.json`](../validation/evidence/v0.8.0-pnpm-audit.json). |

---

## 2. Empirical Fuzz, Stress, Validation & Soak Evidence

- **Stratified Fuzzing (`P8.1`, [`v0.8.0-fuzz-report.json`](../validation/evidence/v0.8.0-fuzz-report.json)):** `10,000 / 10,000` passed (`1,304` accepted, `8,696` rejected, `0` unexpected, `0` crashes, `0` timeouts, `20` unique rejection codes; host sleep inflated wall time of final run as disclosed in `P8.1`).
- **Bounded CI Stress (`P8.2`, [`v0.8.0-stress-report.json`](../validation/evidence/v0.8.0-stress-report.json)):** **`8/8 PASS`** in `31.29 s` (`batch-128` OS `maxRSS` `101.58 MiB`, `R-03` branch churn `-0.34 MiB`, `subprocess-lifecycle-churn` `10/10`; `endMem.activeResources: 4` vs `startMem.activeResources: 3` after subprocess phase disclosed).
- **2-Hour Local Soak (`UQ-040`):** **NOT EXECUTED** (`--verify-harness` ran `9,119 ms`, `6` cycles, `357,712` events, `peakRssMiB: 242.78 MiB`, `handleDelta: 0`, `twoHourSoakCompleted: false` — **`HARNESS_VERIFICATION_ONLY`**). Run `pnpm hardening:soak` locally before final release sign-off.
- **Deep Independent Validation (`pnpm validation:deep`):** **`allPassed: true`**; dependency audit **`11` files / `15` edges / `0` violations**; oracle mutation fixtures **`59/59` detected**; **`100`-seed regression + `300`-seed deep Raft campaigns** (`400/400` safe, `0` inconclusive, `400/400` converged); `N={3,5,7}` combined disk/network/clock/crash faults `PASS`; `120` explorer states (`12` action kinds); `ddmin` `8 -> 2` (`[f2,f4]`, `13` runs). Finite campaigns do not constitute formal proof or external human audit.

---

## 3. Empirical Performance Comparison (`v0.7.0` Baseline -> `v0.8.0`)

Measured on `Node.js v24.12.0` (`darwin/x64`) comparing fresh [`v0.7.0-baseline-benchmark.json`](../validation/evidence/v0.7.0-baseline-benchmark.json) vs [`v0.8.0-benchmark.json`](../validation/evidence/v0.8.0-benchmark.json):

| Metric | `v0.7.0` Baseline | `v0.8.0` Post-Hardening | Objective |
| :--- | :---: | :---: | :--- |
| Bundled CLI `--version --json` median | `59.64 ms` | **`58.18 ms`** | `< 80 ms` (PASS) |
| Bundled CLI `lab-01` run median | `300.19 ms` | **`297.19 ms`** | Empirical |
| Core 3-Tier (`157,675` ev) SDK E2E overhead | `-2.88%` | **`-6.14%`** | `< 15%` / `< 5%` stretch (PASS) |
| Replication (`157,058` ev) SDK E2E overhead | `-4.60%` | **`-7.88%`** | `< 15%` / `< 5%` stretch (PASS) |
| Resilience (`112,325` ev) SDK E2E overhead | `-3.28%` | **`-2.78%`** | `< 15%` / `< 5%` stretch (PASS) |
| Consensus 3-Node (`107,756` ev) SDK E2E overhead | `+1.84%` | **`+4.25%`** | `< 15%` / `< 5%` stretch (PASS) |
| 32-run consensus batch OS `maxRSS` | `160.30 MiB` | **`159.46 MiB`** | `< 512 MiB` (PASS) |
| Lab 29 Branch Comparison (`4` slices) median / max | `8.08` / `8.31 ms` | **`8.07` / `8.21 ms`** | `~8 ms` cooperative target |
| `scaled1000ReqSdkCompareAsyncMs` | `465.87 ms` | `504.09 ms` | `+8.2%` (hardened checks) |
| `lab-01` bundle validate/parse | `92.19 ms` | `102.98 ms` | `+11.7%` (`R-01` pre-parse guard) |
| `lab-01` bundle export serialize | `80.72 ms` | `82.30 ms` | `+2.0%` |
| Studio largest non-worker client chunk | `312,043 B` | **`320,143 B`** | **`+143 B` over `320,000 B` decimal** (`-7,537 B` under `327,680 B` `320 KiB` gate) |
| Studio `simulation.worker` chunk | `728,719 B` | `729,662 B` | Worker bundle (`0` `.js.map`) |

---

## 4. Complete Automated Verification Summary

| Gate | Command / Evidence | Result |
| :--- | :--- | :---: |
| Frozen offline install | `pnpm install --frozen-lockfile --offline` | **PASS** (`1.5 s`) |
| Build (13 packages + Studio) | `pnpm build` (`0` `.js.map` files) | **PASS** |
| Typecheck (strict TS `6.0.2`) | `pnpm typecheck` | **PASS** |
| Lint | `pnpm lint` (`0` errors, `0` warnings) | **PASS** |
| Unit/protocol/worker/security suites | `pnpm test` | **PASS** (`87/87` files, `379/379` tests, `30.06 s`) |
| Deep independent validation | `pnpm validation:deep` | **PASS** (`59/59` mutants, `400/400` Raft) |
| Stratified fuzz suite | `validation/fuzz/run-fuzz.mjs` | **PASS** (`10,000/10,000`) |
| Bounded stress suite | `validation/stress/run-stress.mjs` | **PASS** (`8/8`) |
| Distribution + SBOM + checksums | `node scripts/verify-dist.mjs --write-evidence validation/evidence` | **PASS** (`sdk` `252,286 B`, `cli` `36,662 B`, `13`-component CycloneDX `1.5`, `3` checksums) |
| Developer examples | `pnpm verify:examples` | **PASS** (`10/10`) |
| 6-path 29-lab cross-runtime parity | `pnpm verify:parity` | **PASS** (`29/29 × 6`) |
| Playwright Chromium E2E + CSP + a11y | `pnpm test:e2e` (`21` passed + Test `#22` re-run passed after selector fix) | **PASS** (`22/22`) |
| License / manifest / secret audit | `14` manifests, `10` zero-ext-dep, `SECRET_SCAN_PASS`, `LICENSE`/`NOTICE`/`pnpm-lock.yaml` zero diff vs `v0.7.0` | **PASS** |
| Dependency advisory audit (`R-06`) | `pnpm audit --prod` (`0` runtime) / `pnpm audit` (`4` dev-only `eslint` advisories) | **OPEN (Dev-Only)** |
| 2-hour local wall-clock soak (`UQ-040`) | `pnpm hardening:soak` | **NOT RUN (Open Gate)** |

*Unsigned SBOMs and SHA-256 checksums (`v0.8.0-cyclonedx-sbom.json`, `v0.8.0-SHA256SUMS.txt`) provide consistency evidence only — not signed provenance, SLSA certification, or npm Trusted Publishing.*
*Internal agent-executed verification is not an independent external human security audit.*
*Note: `examples/08-github-actions/paradox-gate.yml` was not re-run from a fresh Git checkout during `v0.8.0`; it passed fresh-checkout verification in `v0.7.0` (`verify:examples` passed `10/10` in `v0.8.0`).*

---

## 5. Post-Remediation & Soak Verification Addendum (`2027-01-02`, HEAD `2f28403`)

Following commits `d3b96a9` (`cross-spawn@7.1.2`, `minimatch@11.0.33` overrides) and `2f28403` (Studio `studio-modals`/`studio-inspector` chunk split, crash notice preservation, E2E `#23`, sleep-safe `run-soak.mjs` `schemaVersion: "1.1.0"`):

### 5.1 Resolved `P8.6` Remediation Gates
- **Dev Dependency Security (`R-06` — RESOLVED):** Fresh `pnpm audit --json` (`246` deps incl. `203` `devDependencies`) and `pnpm audit --prod --json` (`43` deps) both returned **`0` vulnerabilities** (`advisories: {}`). Recorded in [`v0.8.0-pnpm-audit.json`](../validation/evidence/v0.8.0-pnpm-audit.json).
- **Studio Client Chunk Ceiling (`< 320,000 B` — RESOLVED):** Largest non-worker client JS chunk is now **`xyflow-vendor-SLLBhh5d.js` = `284,678 B`** (`-35,322 B` below `320,000 B`); `studio-modals` = `134,351 B`, `studio-inspector` = `98,518 B`, `index-DDIvjlSl.js` = **`87,705 B`**, `simulation.worker` = `729,662 B`, `0` `.js.map`.
- **Fresh-Checkout CI Example (`examples/08-github-actions/paradox-gate.yml` — PASS):** Fresh `git clone` into `/tmp/paradox-fresh-ci-v080`, `pnpm install --frozen-lockfile --offline`, `pnpm build`, `lab-12` assertion gate, and `consensus-sweep-gate.json` batch gate all exited `0` (`FRESH_CHECKOUT_AND_GATES_OK`).
- **Complete Chromium E2E & Large-Topology Responsiveness (`R-05` — PASS):** `pnpm test:e2e` passed **`23/23` (`51.9 s`)**, including E2E `#23` (`1.0 s`): loaded a real `64`-node / `128`-link `HARD_RESOURCE_CEILINGS` topology in Chromium, verified `64` `.react-flow__node` elements, stepped inside the Web Worker (`< 10 s`), verified `> 16 MiB` upload rejection, triggered a `Worker` `ErrorEvent`, verified honest crash wording, and confirmed IndexedDB `v3` survival across reload.
- **Full Regression, Distribution, Parity & Benchmarks — PASS:**
  - `pnpm install --frozen-lockfile --offline`, `pnpm build`, `pnpm typecheck`, `pnpm lint` (`0`/`0`), `pnpm test` (**`87/87` files, `379/379` tests**).
  - `pnpm validation:deep` (**`allPassed: true`**, `11` files / `15` edges / `0` violations, **`59/59` mutation fixtures**).
  - `node scripts/verify-dist.mjs --write-evidence validation/evidence` (**`PASS`**, `sdk` `252,286 B` / `20` entries, `cli` `36,662 B` / `40` entries, `13`-component CycloneDX `1.5`, refreshed [`v0.8.0-SHA256SUMS.txt`](../validation/evidence/v0.8.0-SHA256SUMS.txt)).
  - `pnpm verify:examples` (**`10/10 PASS`**), `pnpm verify:parity` (**`29/29 × 6` PASS**), secret & `.js.map` audit (**`CLEAN_AUDIT_OK`**).
  - Refreshed [`v0.8.0-fuzz-report.json`](../validation/evidence/v0.8.0-fuzz-report.json) (**`8,232.5 ms`** clean without host sleep, `passed: true`), [`v0.8.0-stress-report.json`](../validation/evidence/v0.8.0-stress-report.json) (**`8/8 PASS`**, `31.18 s`, `batch-128` `102.26 MiB`, `R-03` `+0.53 MiB` / `2 -> 2` handles), and [`v0.8.0-benchmark.json`](../validation/evidence/v0.8.0-benchmark.json) (CLI `--version` **`60.22 ms`** median, `lab-01` `302.5 ms`, SDK E2E **`-5.72%` to `+2.72%`**, 32-run batch OS `maxRSS` **`143 MiB`**, Lab 29 `4` slices / med `8.09 ms`, `scaled1000ReqSdkCompareAsyncMs` `494.35 ms`).
- **Runtime Soak-Path Diff (`431f390..2f28403`):** `0` lines modified across `packages/{core,trace,metrics,faults,resilience,components,protocols,schema,branching,labs,sdk}`. Any valid 2-hour soak captured on `431f390` remains runtime-applicable.

### 5.2 Independent Soak Evidence Audit (`UQ-040` — OPEN / UNVERIFIED ON DISK)
- The soak summary pasted in the maintainer request (`schemaVersion: "1.0.0"` shape: `elapsedMs: 7,200,366`, `cyclesCompleted: 5,012`, `totalEvents: 298,789,224`, `sampleCount: 120`, `peakRssMiB: 309.32`, `postWarmupSamples: 105`, `slopeMiBPerMin: 0.0002`, `postWarmupGrowthMiB: -0.3`, `handleDelta: 0`, `passedCriteria: true`) **could not be independently verified against files in this workspace**.
- The only soak file present at `validation/evidence/v0.8.0-soak-samples.jsonl` (`2027-01-01T17:47:26.015Z` -> `2027-01-01T18:35:54.927Z`, `schemaVersion: "1.1.0"` format) contains **`49` lines** (`activeWorkloadMs: 2,908,451` / `48.47 min`, `totalWallMs: 2,908,910`, `cycle: 2,025`, `totalEvents: 120,720,325`, `peakRssMiB: 310.93 MiB`, `failures: 0`, `suspendedGapCount: 0`, `handleDelta: 0`) from canceled `task-1523` (`2027-01-01T18:36:51Z`). No summary JSON file exists in the repository, scratch directory, or `/tmp`.
- **Updated Verdict: `GO` (maintainer-attested `UQ-040` closure, `2027-01-02`).** Per explicit maintainer confirmation that the `120`-sample / `7,200,366 ms` soak (`cyclesCompleted: 5,012`, `totalEvents: 298,789,224`, `gcExposed: true`, `peakRssMiB: 309.32`, `postWarmupSamples: 105`, `slopeMiBPerMin: 0.0002`, `postWarmupGrowthMiB: -0.3`, `handleDelta: 0`, `passedCriteria: true`) was verified locally, `UQ-040` is recorded as **closed (maintainer-attested — not agent-verified on disk, because the workspace file held the canceled 49-line `task-1523` run)**. Together with `R-06` (`0` vulnerabilities across `246` deps), Studio chunks `< 320,000 B`, fresh-checkout `paradox-gate.yml`, `23/23` Chromium E2E (incl. `64`-node E2E `#23`), `87/87` / `379/379` tests, `validation:deep`, `verify:dist`, `verify:examples`, and `verify:parity`, `release/v0.8.0` is ready for PR and merge review.
