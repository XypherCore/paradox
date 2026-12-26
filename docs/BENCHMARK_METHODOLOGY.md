# PARADOX `v0.7.0` — Benchmark Methodology & Fresh `v0.6.1` Baseline

**Last Updated:** 2026-12-26  
**Baseline Commit:** `f1b0d2a56ba2b024bffa1dd027ec28e5713e7c7d` (published `v0.6.1` — Integrity)  
**Benchmark Script:** [`scripts/benchmark-v060.mjs`](../scripts/benchmark-v060.mjs) (extended in `P7.4` with equivalent output-obligation & deferred-work measurements)  
**Host Environment:** Node.js `v24.12.0` · `darwin/x64` · `pnpm@12.23.0` · local single-host run

---

## 1. Measurement Rules & Fairness Guarantees

1. **Same Baseline & Output Obligations:** Before/after comparisons execute against identical workloads, seeds, event counts, and required outputs (canonical state hash, trace digest, metrics summary, and batch report digest).
2. **Immediate vs. Deferred Work Accounting:** If `P7.4` introduces lazy trace-lineage sealing (`OPT` in `BranchManager` / `SimulationSession`), benchmarks MUST report **both**:
   - **Immediate run path** (`runExperiment()` / `runExperimentAsync()` returning verified `canonicalStateHash` + `traceDigest`), AND
   - **Deferred branch/export path** (`captureCheckpoint()`, `forkBranch()`, `exportWorkspaceBundle()`), so moving work later is measured transparently rather than hidden.
3. **Never Conflate Digests:** `snapshotDigest` (integrity commitment over serialized `SimulationSnapshotV2`) and `canonicalStateHash` (simulation state equality hash) are distinct invariants and may NEVER be substituted for one another.
4. **Repeated Runs & Statistics:** Report `count`, `minMs`, `medianMs`, `meanMs`, `p95Ms`, and `maxMs` across isolated invocations (fresh subprocesses for CLI cold-start and batch RSS). Record raw `process.memoryUsage().rss`, `heapUsed`, and OS `process.resourceUsage().maxRSS`.
5. **No Fragile CI Timing Assertions:** Shared GitHub Actions runners exhibit noisy wall-clock variance. Provisional targets below govern local comparative benchmarking and engineering review — CI asserts correctness, determinism parity, bundle/report size bounds, and zero leaks rather than brittle millisecond thresholds.
6. **Exact Unit Reporting:** Report exact bytes alongside decimal SI **`kB` (`1,000 B`)** and binary **`KiB` (`1,024 B`)** so chunk budgets cannot be obscured by unit ambiguity.

---

## 2. Provisional `v0.7.0` Performance Objectives (`P7.4`)

| Metric | Provisional Target | Stretch Target | Fresh `v0.6.1` Baseline (`f1b0d2a`) | Baseline Gap |
| :--- | :--- | :--- | :--- | :--- |
| **SDK End-to-End Overhead** (`100k+` workloads vs direct hydrate + run + digest + metrics) | `< 15%` | `< 5%` | Core **`+43.84%`**, Repl **`+38.15%`**, Resil **`+59.83%`**, Cons **`+37.96%`** | **Over target** (root cause: `branchSyncSealSegmentMs = 1,089.17 ms` eager sealing + redundant digest/clone work) |
| **Bundled Installed CLI Cold Start** (`--version --json`) | `< 80 ms` median | — | **`163.93 ms`** median (`min 162.56`, `max 166.20`) | **Over target** (root cause: eager static imports of all 6 commands + `@paradox/sdk/labs`) |
| **32-Run Consensus Batch Peak RSS** (isolated subprocess) | `< 512 MiB` | — | **`221.11 MiB`** sampled RSS / **`221.41 MiB`** OS `maxRSS` | **Met** (`290+ MiB` headroom) |
| **Studio Client JS Chunks** (largest non-worker chunk) | `< 320 kB` (`320,000 B` SI) | `< 315 KiB` | `paradox-protocols` = **`322,824 B`** (`322.82 kB` SI / `315.26 KiB`) | **Slightly over decimal `320 kB`** (`+2,824 B`) |
| **Cooperative Comparison Responsiveness** | Improved vs `v0.6.1` | `<= 8 ms` target slices | Lab 29: `5` slices, median `8.14 ms`, max `8.30 ms`; 1000-req async: `324.79 ms` | Baseline captured; re-measure slice distribution & peak in `P7.4` |

---

## 3. Fresh `v0.6.1` Baseline Snapshot (`f1b0d2a56ba2b024bffa1dd027ec28e5713e7c7d`)

Captured `2026-12-26` after clean `pnpm build` on unmodified `v0.6.1` (`release/v0.7.0` initial commit before version bump):

### 3.1 CLI Cold-Start & Lab Execution (`spawnSync`)
| Binary & Invocation | Count | Min (ms) | Median (ms) | Mean (ms) | p95 (ms) | Max (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Workspace CLI `--version --json` | `5` | `216.86` | `222.08` | `224.25` | `233.36` | `233.36` |
| Workspace CLI `labs run lab-01 --json --quiet` | `3` | `444.69` | `450.56` | `453.85` | `466.29` | `466.29` |
| Bundled Installed CLI `--version --json` | `5` | `162.56` | **`163.93`** | `163.96` | `166.20` | `166.20` |
| Bundled Installed CLI `labs run lab-01 --json --quiet` | `3` | `391.57` | `396.61` | `411.83` | `447.32` | `447.32` |

### 3.2 Direct Engine vs. SDK Execution (`100k+`-Event Scale & Phase Breakdown)
| Workload | Events | Direct (ms) | Direct ev/s | SDK E2E (ms) | SDK ev/s | E2E Overhead | SDK Exec Phase (ms) | SDK Async (ms / slices) | Async vs Sync |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Lab 01 Standard *(un-warmed JIT first call)* | `3,280` | `254.22` | `12,902` | `175.75` | `18,663` | `-30.87%` | `167.46` | `168.78` (`2`) | `-3.97%` |
| Core 3-Tier (`100k+`) | `157,675` | `2,294.73` | `68,712` | `3,300.81` | `47,769` | **`+43.84%`** | `3,200.55` (`+39.47%`) | `3,342.97` (`126`) | `+1.28%` |
| Replication (`100k+`) | `157,058` | `2,799.78` | `56,097` | `3,867.76` | `40,607` | **`+38.15%`** | `3,929.39` (`+40.35%`) | `3,890.23` (`141`) | `+0.58%` |
| Resilience (`100k+`) | `112,325` | `1,983.49` | `56,630` | `3,170.15` | `35,432` | **`+59.83%`** | `3,046.71` (`+53.60%`) | `3,141.77` (`103`) | `-0.90%` |
| Consensus 3-Node (`100k+`) | `107,756` | `5,942.44` | `18,133` | `8,198.19` | `13,144` | **`+37.96%`** | `8,199.81` (`+37.99%`) | `8,341.08` (`477`) | `+1.74%` |

**Core `100k+` Phase Breakdown (`157,675` events):**
- `hydrateMs`: `0.33 ms`
- `directSimMs`: `1,133.05 ms`
- `directTraceDigestMs`: `1,017.80 ms`
- `directMetricsMs`: `4.02 ms`
- `sdkStepBatchLoopMs`: `1,138.01 ms` (**`+0.44%`** loop-only overhead!)
- `branchSyncSealSegmentMs`: **`1,089.17 ms`** (primary optimization target!)
- Fine-slice async (`maxSliceEvents=200, maxSliceWallMs=2`, `794` slices): `3,327.73 ms` vs sync `3,332.85 ms` (`-0.15%`).

### 3.3 Cooperative Comparison, 32-Run Consensus Batch & Snapshot/Bundle I/O
- **Lab 29 `BranchComparisonSession`:** `initMs = 15.76 ms`; `5` slices (`min 1.35 ms`, `median 8.14 ms`, `mean 6.82 ms`, `p95 8.30 ms`, `max 8.30 ms`, total `34.09 ms`).
- **Scaled 1,000-req SDK `compareBranchesAsync`:** `324.79 ms`.
- **Isolated 32-Run Consensus Batch (`batchDigest: ca748b312b7251acc265e792edec6ddaa0663cdd92fc8ed8b955b485e7a2ad44`):** `32/32 COMPLETED`, `30,670` total events, `2,232.66 ms` (`14.33 runs/s`, `13,737 ev/s`), baseline RSS `56.53 MiB`, **peak sampled RSS `221.11 MiB`**, peak heap used `78.86 MiB`, **OS `maxRSS` `221.41 MiB`**, serialized report `155,008 B`.
- **Snapshot & Bundle Round-Trips:**
  - `lab-01-healthy-three-tier`: snapshot `10,842 B` (cap `1.75 ms`, rest `1.53 ms`, raw `1.07 ms`); bundle `1,897,694 B` (export `52.87 ms`, parse `110.43 ms`, load `287.89 ms`).
  - `lab-19-resil-counterfactual-comparison`: snapshot `11,445 B` (cap `1.61 ms`, rest `1.34 ms`, raw `1.73 ms`); bundle `1,320,626 B` (export `35.81 ms`, parse `74.35 ms`, load `208.81 ms`).
  - `29-cons-counterfactual-comparison`: snapshot `27,223 B` (cap `3.82 ms`, rest `3.15 ms`, raw `2.05 ms`); bundle `376,623 B` (export `16.93 ms`, parse `21.46 ms`, load `68.12 ms`).

### 3.4 Bundled Artifacts & Studio Assets (`f1b0d2a`)
- `@xyphercore/paradox`: `index.js` `24,461 B`, `labs.js` `125,289 B`, `.tgz` `248,393 B` (`19` entries).
- `@xyphercore/paradox-cli`: `bin.js` `442 B`, `.tgz` `33,681 B` (`34` entries).
- Studio largest worker asset: `simulation.worker-DG-wkERW.js` = `717,599 B` (`717.60 kB` SI / `700.78 KiB`).
- Studio client JS chunks (`0` `.js.map` files): `paradox-protocols` **`322,824 B`** (`322.82 kB` SI / `315.26 KiB`), `index` `311,997 B`, `xyflow-vendor` `284,678 B`, `paradox-engine` `274,112 B`, `react-vendor` `218,235 B`, `zod-vendor` `91,804 B`, `paradox-labs-cons` `28,462 B`, `paradox-labs-repl` `26,614 B`, `paradox-labs-resil` `23,614 B`, `paradox-labs-core` `12,923 B`, `rolldown-runtime` `590 B`.

---

## 4. Planned `P7.4` Optimization Sequence (Profile First, Incremental Commits)

1. Single-pass validated defensive cloning (combining `assertSafeJsonStructure` + `deepCloneJson` without double traversal).
2. Safe lazy trace-lineage sealing (deferring `TraceLineageStore.sealSegmentFromStore()` until checkpoint/fork/bundle export/comparison requires immutable segments, with immediate + deferred timings reported!).
3. Verified digest reuse (avoiding re-hashing unchanged trace segments and snapshot bodies; **never** conflating `snapshotDigest` with `canonicalStateHash`).
4. Elimination of redundant result/summary extraction in `session.ts` & `branch-manager.ts`.
5. Cooperative comparison preparation & analysis slicing refinements (plus avoiding double `loadWorkspaceBundle` deserialization where safe).
6. Reduced unnecessary session retention (`batch.ts` & `session.ts`).
7. Lazy CLI subcommand & `@paradox/sdk/labs` dynamic imports in `packages/cli/src/cli.ts`.
8. Bounded metrics and batch result retention checks.
9. Studio client chunk review (bring `paradox-protocols` cleanly below `320,000 B` SI if achievable without weakening code clarity or CSP).
