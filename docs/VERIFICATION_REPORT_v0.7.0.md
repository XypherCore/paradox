# PARADOX `v0.7.0` — Validation Verification & Release Readiness Report

**Release Branch:** `release/v0.7.0` (branched off synchronized `main` / tag `v0.6.1` @ `f1b0d2a56ba2b024bffa1dd027ec28e5713e7c7d`)  
**Engine & Product Version:** `PARADOX_CORE_VERSION = "0.7.0"` · `SDK_VERSION = "0.7.0"` · `CLI_VERSION = "0.7.0"`  
**Preserved Artifact Formats:** Declarative schemas `"1.0.0"`–`"1.3.0"` (`>=0.1.0 <0.8.0`, `"v0.6.0"` legacy rung) · `SimulationSnapshotV2` (`snapshotFormatVersion = 2`) · `WorkspaceBundleV2` (`"2.0.0"`) · `RESULT_FORMAT_VERSION = "1.0.0"` · `REPRODUCIBILITY_FORMAT_VERSION = "1.0.0"` · IndexedDB `v3`  
**Verification Date:** `2026-12-27` (Node.js `v24.12.0`, `darwin/x64`, `pnpm@12.23.0`)  
**Machine-Readable Evidence:** [`validation/evidence/v0.7.0-validation-evidence.json`](../validation/evidence/v0.7.0-validation-evidence.json)  
**License & Governance:** `Apache-2.0` (`LICENSE` & `NOTICE` byte-for-byte unchanged vs `v0.6.1`; `"private": true` across root + all `13` workspace manifests; `0` new external npm dependencies; `13` workspace packages — NO 14th package; `$0` mandatory additional expenditure; `0` npm packages published)

> [!NOTE]
> **Honesty & Scope Disclaimer:** All validation campaigns, mutation fixtures, and bounded state-space explorations reported below are finite checks generated and run inside this repository. They do **not** constitute formal mathematical proof, exhaustive state-space verification, universal reliability guarantees, or independent external human evaluation (`exhaustiveVerificationClaimed: false`, `externalHumanAuditClaimed: false`).

---

## 1. Verified `v0.6.1` Baseline

- **Git State Verified Locally:** `main === origin/main === tag v0.6.1 === f1b0d2a56ba2b024bffa1dd027ec28e5713e7c7d`; obsolete `origin/release/v0.6.1` pruned; remote branch: `origin/main` only.
- **Preserved `v0.6.1` Regressions:** All `packages/*/tests/v061-*.test.ts` suites preserved intact, including `D-01b` (`v061-integrity.test.ts:221`), `D-01c` (`v061-integrity.test.ts:392`), and `D-01d` (`v061-integrity.test.ts:562`).
- **Offline CI Note:** `gh` CLI is unavailable in this local shell, so published GitHub Actions run `#51978578778` was not API-queried; all counts and suites were independently re-executed locally, and a fresh local baseline benchmark ran directly on unmodified `f1b0d2a` prior to version bumps or optimization (`docs/BENCHMARK_METHODOLOGY.md`).
- **Historical Reports Preserved Verbatim:** `git diff --stat v0.6.1..HEAD -- docs/VERIFICATION_REPORT_*` is empty (`v0.1.0`–`v0.6.1` reports untouched).

---

## 2. Reconciled Defect Ledger (`D-01`–`D-15`, `M-01`–`M-08`)

Full line-level evidence is maintained in [`docs/VALIDATION_SPEC.md`](./VALIDATION_SPEC.md) §2. Summary dispositions on `release/v0.7.0`:

| Disposition | IDs | Count | Key Evidence |
| :--- | :--- | :---: | :--- |
| **`FIXED` (Pre-`v0.7.0`, Preserved)** | `D-01`/`D-01b`/`D-01c`/`D-01d`, `D-02`, `D-03`, `D-04`, `D-05a`, `D-06a`, `D-07`, `D-08`, `D-09`, `D-10`, `D-12a/b/c/d`, `D-13`, `D-14a` | `16` rows | Verified by preserved `v0.6.1` regression suites and `P7.6` fresh-checkout `paradox-gate.yml` run (`D-13`). |
| **`DISPROVEN` (Pre-`v0.7.0`)** | `D-14b` (duplicate `replicaIds`) | `1` row | Already rejected by `validateExperiment()` with `INVALID_REPLICATION_CONFIG`. |
| **`FIXED` in `v0.7.0` (`P7.1`–`P7.5`)** | `D-14c` (`P7.1`), `D-11a/b/c/d` & `D-12e` (`P7.2`), `D-05b`, `D-06b` & newly caught **P0 `D-15`** (`P7.3`), `M-03`, `M-04`, `M-06` (`P7.4`), `D-14d`, `M-01`, `M-02`, `M-05`, `M-07` (`P7.5`) | `17` rows | Every fix landed with targeted regression tests and independent oracle verification. |
| **`DEFERRED` (Permanent Scope Boundary)** | `M-08` (formal proof / exhaustive exploration / external human audit) | `1` row | Disclosed permanently in `VALIDATION_SPEC.md`, `STABILITY_POLICY.md`, and this report. |

**Notable New Defect Discovered & Fixed (`D-15`, `P0`, `P7.3`):** The `P7.3` 300-seed deep raw-evidence Raft campaign uncovered `LEADER_COMPLETENESS_VIOLATED` on `p73-deep-seed-44`. `startElection()` omitted `this.volatileLog = deepCloneJson(this.durableState.log)`, and `broadcastRequestVotes()` / `isCandidateLogUpToDate()` / `RAFT_VOTE_DENIED_STALE_LOG` read unpersisted `volatileLog` instead of `durableState.log`. Fixed in `packages/protocols/src/raft/raft-node.ts` (`1fbcf67`) and promoted permanently into `packages/protocols/tests/v070-p73-monitor-explorer.test.ts`.

---

## 3. Independent Validation Harness & Mutation Detection (`validation/`)

Repository-local only (no 14th workspace package; zero new npm dependencies):

- **Dependency Boundary Auditor (`validation/audit-deps.mjs`):** `passed: true`, **`11` oracle files audited, `15` edges checked, `0` violations** (self-test `audit-deps.test.mjs` `8/8` passing — catches direct, relative, transitive, dynamic, re-export, and `createRequire` leaks into production state machines or invariant verdicts).
- **5-State Fail-Closed Outcome Rollup (`validation/oracles/outcomes.mjs`):** `PASS`, `FAIL`, `INCONCLUSIVE`, `NOT_APPLICABLE`, `ERROR`; mandatory safety and integrity checks fail closed on `INCONCLUSIVE` or `ERROR`.
- **Oracle Mutation / Defective Synthetic Fixtures:** **`59/59` detected (`100%`)** — `26/26` (`P7.1`) + `15/15` (`P7.2`) + `18/18` (`P7.3`).

### 3.1 `P7.1` Core Oracles (`12 PASS / 0 FAIL / 0 INCONCLUSIVE / 0 ERROR`)
- `digest-oracle`: `30/30` SHA-256 / RFC 3629 UTF-8 (incl. unpaired surrogate `U+FFFD` replacement and empty/chunked splits) matched `node:crypto` + `TextEncoder`; canonical JSON equivalence verified on `"mixed-object"` (`69` B).
- `des-ordering-oracle`: `3,280` (`maxSameTs=2`), `2,872` (`maxSameTs=2`), and `1,183` (`maxSameTs=3`) events verified for `SimTimeUs` monotonicity & `(timestampUs, priority, seq)` order; zero-time cycle guard halted deterministically at exact `25` events.
- `prng-oracle`: `SFC32` matched independent reference across `500` draws with stream isolation, restore parity, and `160,000`-draw `16`-bin uniformity (`chiSquare = 10.9034 < 37.70`).
- `trace-oracle`: healthy ledger (`6,184` events, `truncated=false`, `evicted=0`), truncated ledger (`50` retained, `truncated=true`, `evicted=14,698`, `missingEvictedParents=9`), anchor idempotence, and `1` stitched segment (`anySegTruncated: true`).
- `fault-resource-oracle`: `2` faults, `1` live command, `2` Lab `04` directional checks, auto-restore fencing, and resource ceilings.
- `checkpoint-branch-oracle`: `7` checkpoints and `4` branches verified for independent digest, immutability, and ancestry lineage.

### 3.2 `P7.2` Infrastructure, Replication & Resilience Oracles (`11 PASS / 0 FAIL / 0 INCONCLUSIVE / 1 NOT_APPLICABLE / 0 ERROR`)
- `metrics-queueing-oracle`:
  - Conservation & metrics honesty passed on `360/360` (Lab `01`) and `6/6` requests.
  - Truncated latency percentile assertion returned `INCONCLUSIVE` (`LATENCY_SAMPLE_TRUNCATED`, no histograms or reservoir sampling introduced).
  - Poisson arrivals (`n=20,000`): `meanUs=9,861.26` vs expected `10,000` (`err=1.39%` within `±3%`), `CV=0.9935` within `[0.95, 1.05]`.
  - `D/D/1` exact queue (`n=200`): `expectedUs=15,000`, `maxDiff=0 µs` (`±1 µs`).
  - Little's Law (non-circular occupancy integral): `observedL=0.7623048138732372`, `expectedL=0.7623048138732371`, `relErr=1.11e-16`.
  - `M/D/1` Pollaczek-Khinchine (`rho=0.500`): `observedW=0.0151997717`, `expectedW=0.015`, `relErr=1.33%` (within `±10%`).
  - `M/M/1` (`mandatory: false`): **`NOT_APPLICABLE`** (`DISTRIBUTION_ASSUMPTION_MISMATCH` — deterministic service times violate exponential assumption).
- `network-replication-oracle`: `200` link latency samples, `2` directional cuts (Lab `04`), `3` Binomial `4σ` loss checks (`p ∈ {0.05, 0.25, 0.50}`), and `3` replication/consistency scenarios (Labs `05`, `06`, `09`).
- `resilience-oracle`: exact `BigInt` token-bucket conservation across `9` steps, `5` breaker transitions (Lab `14`), retry/idempotency checks (Lab `13`), `D-12e` durable MQ slow-disk ACK check, and `D-12c` cumulative clock-offset check.

### 3.3 `P7.3` Raw-Evidence Raft Consensus Validation (`--deep`: `5 PASS / 0 FAIL / 0 INCONCLUSIVE / 0 ERROR`)
- **`raft-history-oracle.mjs`:** Independently verifies Election Safety, Leader Append-Only, Log Matching (complete prefixes), Figure 8 current-term commitment, Leader Completeness, Durable Voting, Persistence Boundaries, Ordered Apply, and State Machine Safety strictly from raw node/RPC/disk logs (Ongaro & Ousterhout 2014 + `ongardie/raft.tla`).
- **100-seed regression campaign:** `0` safety failures, `0` inconclusive (`100/100` conditional liveness converged).
- **300-seed deep campaign (`--deep`):** `0` safety failures, `0` inconclusive (`300/300` conditional liveness converged) — *after* fixing `D-15` caught on `p73-deep-seed-44` (now a permanent regression test, so `p73-deep-seed-44` is no longer held-out).
- **Fixed `N ∈ {3, 5, 7}` combined disk/network/clock/crash scenarios:** `N=3` (`PASS`, `conv=true`, `leaderCount=1`, `maxCommit=6`), `N=5` (`PASS`, `conv=true`, `leaderCount=1`, `maxCommit=4`), `N=7` (`PASS`, `conv=true`, `leaderCount=1`, `maxCommit=3`).
- **Enriched bounded explorer (`D-06b`):** `120` states visited / `120` unique protocol states, `epochEventsTruncatedCount=0`, all `12` distinct action kinds exercised (`CLIENT_READ_LOG`, `CLIENT_READ_STALE`, `CLIENT_WRITE`, `CRASH_NODE`, `DISCONNECT_LINK_BOTH`, `DISCONNECT_LINK_FORWARD`, `DISK_FAILURE_NODE`, `DISK_RECOVER_NODE`, `RECONNECT_LINK`, `RECOVER_NODE`, `STEP_NATURAL`, `TRIGGER_SPLIT_SKEW`), with `4` explicit abstractions disclosed.
- **Real counterexample minimization (`ddmin`):** shrunk `8`-fault schedule to `2` minimal faults `[f2, f4]` in `13` real engine runs.

---

## 4. `P7.4` Empirical Before/After Performance & Memory Summary

Measured against a fresh pre-optimization `v0.6.1` (`f1b0d2a`) baseline (full details & deferred-work breakdown in [`docs/BENCHMARK_METHODOLOGY.md`](./BENCHMARK_METHODOLOGY.md) §5):

| Metric | Provisional Target | Fresh `v0.6.1` (`f1b0d2a`) | `v0.7.0` (`P7.4` Final) | Result |
| :--- | :--- | :---: | :---: | :--- |
| Core `100k+` SDK E2E overhead (`157,675` ev) | `< 15%` (`< 5%` stretch) | `+43.84%` (`3,300.81 ms`) | **`-4.70%`** (`1,964.61 ms`) | **Beats stretch** |
| Repl `100k+` SDK E2E overhead (`157,058` ev) | `< 15%` (`< 5%` stretch) | `+38.15%` (`3,867.76 ms`) | **`-0.56%`** (`2,405.78 ms`) | **Beats stretch** |
| Resil `100k+` SDK E2E overhead (`112,325` ev) | `< 15%` (`< 5%` stretch) | `+59.83%` (`3,170.15 ms`) | **`-3.87%`** (`1,731.39 ms`) | **Beats stretch** |
| Cons `100k+` SDK E2E overhead (`107,756` ev) | `< 15%` (`< 5%` stretch) | `+37.96%` (`8,198.19 ms`) | **`+1.65%`** (`5,673.42 ms`) | **Beats stretch** |
| Bundled CLI `--version --json` (`5` runs) | `< 80 ms` median | `163.93 ms` | **`58.01 ms`** (`57.27–58.78`) | **Met** (`-64.6%`) |
| 32-run Consensus batch peak RSS / OS `maxRSS` | `< 512 MiB` | `221.11 / 221.41 MiB` (`2,232.66 ms`) | **`156.72 / 156.87 MiB`** (`1,159.13 ms`) | **Met** (`-29.1%` RSS) |
| Studio largest non-worker client JS chunk | `< 320 kB` SI (`320,000 B`) | `paradox-protocols` `322,824 B` | **`index` `312,043 B`** (`312.04 kB` SI / `304.73 KiB`) | **Met** (`paradox-protocols` `194,175 B`, `paradox-branching` `132,649 B` post-`P7.5` `M-02`) |
| Lab 29 `BranchComparisonSession` (`8 ms` target) | Improved | `5` slices, med `8.14`, max `8.30 ms` | **`4` slices, med `8.10`, max `8.27 ms`** (`initMs` `15.76 -> 13.34 ms`) | **Improved** |

**Transparent Deferred-Work & Trade-off Disclosure:** Lazy trace-lineage sealing shifts segment creation out of `runToCompletion()` onto the first checkpoint/fork/compare/export call (`Core 100k+`: `immediateRunMs = 2,121.02 ms`, `deferredCaptureCheckpointMs = 1,005.13 ms`, `combined = 3,126.15 ms`; `lab-01` `bundleExportSerializeMs`: `52.87 -> 80.58 ms` while `bundleSessionLoadMs`: `287.89 -> 227.01 ms`; `scaled1000ReqSdkCompareAsyncMs`: `324.79 -> 477.25 ms`).

---

## 5. Compatibility, Recovery & CI Deep Gates (`P7.5`–`P7.6`)

- **`0.6.1 -> 0.7.0` Non-Destructive Recovery (`M-07`):** Verified incompatible `"0.6.1"` snapshots and artifacts reject explicitly without mutating historical records; raw JSON export and definition-only fallback preserve declarative data cleanly. No cross-engine snapshot restoration is claimed.
- **DTO & Policy Hygiene:** Reverse `MetricsSnapshot -> SdkMetricsSnapshot` parity verified in `packages/sdk/tests/type-parity.test.ts`; [`docs/STABILITY_POLICY.md`](./STABILITY_POLICY.md) published with explicit **`Draft — Pre-1.0.0`** status.
- **CI Deep Gate Additions (`.github/workflows/ci.yml`):** Preserved all `v0.6.1` checks, added `schedule` (`cron: "17 3 * * 0"`) + `workflow_dispatch`, added `pnpm validation:all` in `verify`, extended secret scan to `validation/`, and added `deep-validation` job (`pnpm validation:deep`) reusing the exact 3 existing pinned action SHAs (`actions/checkout`, `actions/setup-node`, `pnpm/action-setup`; `permissions: contents: read`; `$0` budget).
- **Fresh-Checkout Workflow Execution (`D-13` Real Verification):** Cloned `release/v0.7.0` into an isolated temp directory (`git clone --no-hardlinks`), ran `pnpm install --frozen-lockfile --store-dir "$(pnpm store path)" --offline` (`203` packages in `1.1s`), `pnpm build`, and the exact CLI commands from `examples/08-github-actions/paradox-gate.yml`: `FRESH_CHECKOUT_GATE_PASS` (`lab12Complete: true`, `lab12AssertionsPassed: true`, `artifactEngine: "0.7.0"`, `sweepStatus: "COMPLETED"`, `sweepCompleted: 6`, `sweepAssertionsPassed: true`).

---

## 6. Complete `P7.6` Automated Verification Suite

| Gate / Command | Observed Result | Notes |
| :--- | :--- | :--- |
| `pnpm install --frozen-lockfile --offline` | **PASS** | `Scope: all 14 workspace projects`, lockfile up to date (`3 s`). |
| `pnpm build` | **PASS** | `13` packages + Studio Vite `8.4.0` build; `0` `.js.map` files; largest client chunk `index-BwzYnR6F.js` = `312,043 B` (`simulation.worker` = `728,719 B`). Benign Rolldown warning: `react-compiler-runtime` `"use no memo"` directive may not be preserved. |
| `pnpm typecheck` | **PASS** | `0` errors across root + `13` packages (`typescript@6.0.2`, strict). |
| `pnpm lint` | **PASS** | `0` errors, `0` warnings. |
| `pnpm test` (Vitest) | **PASS (`81/81` files, `355/355` tests, `26.87 s`)** | Full regression + `v061-*` + `v070-p72/p73/p74/p75` + `100`-seed matrix + worker parity. |
| `pnpm validation:deep` (`validation/run-all.mjs --deep`) | **PASS (`VALIDATION_DEEP_OK`)** | `11` oracle files / `15` edges / `0` violations; `59/59` mutation fixtures; `P7.1` `12/12 PASS`; `P7.2` `11 PASS` + `1` expected `NOT_APPLICABLE`; `P7.3` `5/5 PASS` (`400/400` Raft seeds `0` safety fails). |
| `pnpm verify:dist` | **PASS** | `sourceManifestsVerified: 14`, `downstreamDtsEmitted: true`, `hasSdkLicense/Notice: true`, `hasCliLicense/Notice: true`, `sdkTarballBytes: 251,276` (`20` entries, `index.js` `23,964 B`, `labs.js` `125,289 B`), `cliTarballBytes: 34,637` (`38` entries, `bin.js` `447 B`), `cliRunHashMatchesSdk: true`, `cliBatchDigestMatchesSdk: true`, `cliFailClosedExitCode: 2`, `labCount: 29`. |
| `pnpm verify:examples` | **PASS (`10/10`)** | All `examples/01`–`09` + `ci-gate`. |
| `pnpm verify:parity` | **PASS (`29/29` labs × `6` runtimes)** | Direct, SDK Sync, SDK Async (`7`/`2000`), Bundled SDK Chromium Worker CSP, Studio `simulation.worker` CSP, CLI Subprocess. Sample prefixes: `lab-01` `422785b06406`, `lab-06` `668835368bf8`, `lab-12` `6e14b9e4ff51`, `20-cons` `61c7d6901aba`, `29-cons` `46ed9356b268`. |
| `pnpm test:e2e` (Playwright Chromium) | **PASS (`21/21` specs, `48.6 s`)** | Strict CSP (`connect-src 'none'`), IDB `v3` isolation & recovery, Test `#21` Studio <-> CLI bundle portability. |
| Fresh-Checkout `paradox-gate.yml` | **PASS (`FRESH_CHECKOUT_GATE_PASS`)** | Isolated temp clone offline execution verified. |
| License / Dep / Pin / Secret Audit | **PASS** | `LICENSE` SHA-256 `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4`; `NOTICE` SHA-256 `75690a0d6ca6df6cc175da5685957d54068c4082c6d3a06e72a61923eac6795c`; `LICENSE`/`NOTICE`/`pnpm-lock.yaml` diff = `0` lines vs `v0.6.1`; `13` workspace packages, `14` pinned `Apache-2.0` + `private: true` manifests, `10` zero-ext-dep packages; secret scan clean across `packages/`, `scripts/`, `examples/`, `validation/`. |

---

## 7. Known Limitations & Ongoing Disclosures

1. **No Formal Proof / Exhaustive Verification / External Audit:** `400`-seed Raft campaigns and `120`-state bounded explorer runs test finite scenarios only (`exhaustiveVerificationClaimed: false`, `externalHumanAuditClaimed: false`).
2. **`RaftInvariantObservation.eventSeq` Ordering:** Records event-creation `seq` rather than execution order; `validation/run-p73.mjs`'s passive tap stamps monotonic `obsSeq` for execution-order history checking.
3. **Bounded Explorer Abstractions (`4` Disclosed):** Fixed-horizon `stepEpochMs` / `maxEventsPerStep` cap, summarized pending timer timestamp (no full priority-heap serialization inside `protocolSignature`), representative fault target selection, and fixed odd `{3,5}` `DURABLE_ATOMIC_FSYNC` clusters.
4. **Deferred Sealing Cost & Non-Target CI Timing:** Lazy trace-lineage sealing moves segment creation time into first checkpoint/fork/compare/export (`BENCHMARK_METHODOLOGY.md` §5.2); CI does not enforce fragile wall-clock millisecond assertions.
5. **Pre-`1.0.0` & Offline Notes:** `docs/STABILITY_POLICY.md` is **`Draft — Pre-1.0.0`**; `@xyphercore` npm scope remains unpublished/unverified; `gh` CLI was unavailable locally to API-query `v0.6.1` CI `#51978578778`.
6. **Rolldown Build Notice:** Benign build notice from `react-compiler-runtime` (`"use no memo"` directive may not be preserved); E2E and parity unaffected.
7. **Post-`P7.4` `paradox-branching` Growth:** Added `M-02` bundle referential-integrity checks grew `paradox-branching` from `131,236 B` (`P7.4`) to `132,649 B` (`P7.6`), still well under `320 kB` SI (`index` remains largest at `312,043 B`).

---

## 8. Release-Readiness Verdict

**Verdict: `GO` — Ready for Maintainer Review & Merge Authorization on `release/v0.7.0`.**

All mandatory acceptance gates pass cleanly: zero unresolved critical or high-priority defects, zero dependency-audit violations, `59/59` oracle mutation fixtures detected, `400/400` Raft seeds free of safety violations (`D-15` fixed & promoted), `81/81` Vitest (`355/355`), `21/21` E2E, `29/29 × 6` parity, offline `verify:dist`, `10/10` examples, fresh-checkout `paradox-gate.yml`, byte-identical `LICENSE`/`NOTICE`/`pnpm-lock.yaml`, and machine-readable validation evidence captured.

**Execution is STOPPED on `release/v0.7.0`.** Do not merge to `main`, create tags, publish GitHub Releases, publish npm packages, or begin `v0.8.0` without explicit maintainer approval.
