# PARADOX `v0.3.0` — Release Verification, Benchmark & Security Audit Report

**Release Candidate Branch:** `release/v0.3.0` (branched off `v0.2.0` on `main` @ `497bac3`)  
**Audit Date:** 2026-12-03  
**Target Scope:** `v0.3.0` — Replication (Phases `P3.1` Baseline Hardening & Digest Remediation through `P3.5` Labs, CI & Release Verification)

---

## 1. Automated Verification Summary

| Suite / Check | Command | Observed Outcome | Scope Covered |
| :--- | :--- | :--- | :--- |
| **Clean Workspace Install** | `pnpm install --frozen-lockfile --offline` | **Pass** | Verified all `11` workspace projects (`root` + `10` packages at version `0.3.0`) against `pnpm-lock.yaml` with `strict-peer-dependencies=true`. |
| **Full Production Build** | `pnpm build` | **Pass** | Built all `9` TypeScript libraries (`core`, `faults`, `trace`, `metrics`, `components`, `protocols`, `schema`, `branching`, `labs`) + Vite `8.4.0` Studio UI & ES module worker bundle (`packages/studio/dist/`). |
| **Clean TypeScript Check** | `pnpm typecheck` | **Pass** | Root configs + E2E specs, all `10` workspace packages (`typescript@6.0.2`, `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, zero `baseUrl`, explicit `"types"`), and isolated Worker `src/worker/tsconfig.json`. |
| **Static Linting & Determinism Rules** | `pnpm lint` | **Pass** (`0` errors, `0` warnings) | `eslint@10.16.0` + `typescript-eslint@8.74.0` enforcing zero DOM, network, `Math.random`, or clock APIs across `@paradox/core`..`@paradox/branching` (including `@paradox/protocols`) + React Hooks/Refresh rules in Studio. |
| **Unit, Protocol & Worker Parity Tests** | `pnpm test` | **Pass (`34/34` files, `105/105` tests, `0` skipped)** | `IncrementalSha256` NIST FIPS 180-4 & surrogate-split tests; `MetricsCollector.getSummary()` non-mutation parity; `@paradox/protocols` state machines, epoch fencing, crash recovery, consistency counters/violations, and `3x` snapshot parity; `@paradox/schema` `"1.0.0"` & `"1.1.0"` checks; `@paradox/branching` `14`-kind mutation suite & non-retroactive durability; all `11` reference labs (`01`–`11`), adversarial resource-exhaustion & asymmetric partition suites, `100k+` scale benchmarks, `@vitest/web-worker` canonical hash parity across all `11` labs, and `IndexedDB v2` + `studio-store` suites. |
| **Browser E2E & Security Tests** | `pnpm test:e2e` | **Pass (`14/14` tests, `0` skipped)** | Chromium Headless Shell against production `vite preview` (`127.0.0.1:4173`) enforcing strict CSP (`connect-src 'none'`), covering Genesis, Divergence branching/persistence, Lab 06 & Lab 09 live replication monitor/KV/SVG charts, Lab 11 counterfactual replication branching + `"1.1.0"` IndexedDB `v2` reload continuation parity, `ModelDocsModal` protocol docs, single Close control, and `1024x768` responsive check with `0` console errors, `0` CSP violations, and `0` outbound external network requests. |

---

## 2. Determinism, Replication & Isolation Proofs

1. **Digest Remediation (`P3.1`):**
   - `IncrementalSha256` verified byte-for-byte against NIST FIPS 180-4 short, multi-block, 1M-`a`, UTF-8 surrogate-split, and mid-stream `clone()` vectors.
   - `captureSnapshotV2()` eliminates redundant duplicate `engine.snapshot()` cloning via `computeCanonicalStateHashFromSnapshot()`.
   - `createBranchComparisonSession()` executes `REPLAYING`, `DIGESTING_A`, `DIGESTING_B`, `ANALYZING_STRUCTURAL`, and `ANALYZING_OPERATIONAL` cooperatively against an `8 ms` target slice budget (`median 8.084 ms`, `p95 8.441 ms`; cooperative target, not a hard OS real-time bound).
2. **Replication Safety & Consistency (`P3.2`–`P3.5`):**
   - Contradictory mode/ack pairings, `ABORT_UNAPPLIED` rollback schemes, `VOLATILE_TAIL_LOSS` paired with synchronous modes (`SEMI_SYNC`/`SYNC_ALL`), and consensus-dependent failover policies (`PROMOTE_REPLICA`/`AUTO_FAILOVER`) are rejected strictly (`INVALID_REPLICATION_CONFIG`, `CONSENSUS_REQUIRED_FOR_RECOVERY`).
   - Option A (`RETURN_TIMEOUT_KEEP_LOCAL`) surfaces uncertain client write ack timeouts cleanly (`REPL_WRITE_ACK_TIMEOUT_UNCERTAIN`) without fabricating rollback of locally committed primary state (`10-repl-sync-vs-async-tradeoffs`).
   - Primary crash recovery under `VOLATILE_TAIL_LOSS` advances monotonic `epoch` cleanly (`1 -> 2`), rejects stale epoch-1 frames, truncates divergent replica tails (`REPL_DIVERGENT_TAIL_TRUNCATED`), and surfaces orphaned `LEADER_ONLY` acknowledged writes via `ACKED_WRITE_LOST` (`09-repl-primary-crash-ack-loss`).
   - `ReplicationConsistencyMonitor` strictly isolates expected asynchronous staleness (`06-repl-async-stale-reads`) and weak-mode anomalies from contract-enforced violations (`08-repl-partition-catchup`).
   - Counterfactual replication branching (`11-repl-counterfactual-divergence`) cuts post-fork RYW anomalies or eliminates global stale reads cleanly without retroactively modifying pre-fork durability or history (`Correction #7`), and reproduces byte-identical terminal hashes across Chromium Web Worker & IndexedDB `v2` reloads.
3. **Node vs. Web Worker & Legacy Backward Compatibility:**
   - All `11` reference labs (`01`–`04` schema `"1.0.0"` and `05`–`11` schema `"1.1.0"`) match bit-for-bit between headless Node execution and Vite `?worker` Web Workers (`packages/studio/tests/worker-parity.test.ts`).
   - Legacy `"1.0.0"` (`>=0.1.0 <0.3.0`) definitions import cleanly via `assessExperimentEngineCompatibility()`, while incompatible persisted `v0.2.0` IndexedDB snapshot rows stay preserved untouched rather than silently purged (`packages/studio/tests/studio-store.test.ts`).

---

## 3. Empirical Performance & Resource Benchmarks

Measured locally on Node `v24.12.0` against compiled `packages/*/dist/` builds (`0.3.0`):

| Workload / Operation | Observed Measurement | Notes |
| :--- | :--- | :--- |
| **Schema `"1.0.0"` Snapshot V2 (`01-healthy-three-tier`, `3,280` events)** | **`11,983 B` (~`11.7 KiB`)** · Capture **`3.943 ms`** · Restore **`5.051 ms`** | Includes deep clone + SHA-256 integrity verification; exact hash match. |
| **Schema `"1.1.0"` Snapshot V2 (`05-repl-healthy-baseline`, `1,603` events)** | **`50,975 B` (~`49.8 KiB`)** · Capture **`10.651 ms`** · Restore **`8.902 ms`** | Preserves full `(epoch, lsn)` log, KV state, progress, pending acks, and session watermarks. |
| **Schema `"1.1.0"` Snapshot V2 (`07-repl-workload-lag-spike`, `3,651` events)** | **`128,771 B` (~`125.8 KiB`)** · Capture **`27.210 ms`** · Restore **`16.828 ms`** | Well within `4 MiB` warning / `8 MiB` hard per-snapshot cap. |
| **Ancestry-Shared Lineage (`20` checkpoints on `Lab 05`)** | **`932,109 B` (~`910 KiB`)** stored vs **`11,921,709 B` (~`11.37 MiB`)** naive duplication (**`92.18%` savings**) | Eliminates redundant full-trace duplication across multi-checkpoint branches. |
| **Sliced `BranchComparison` (`SHARED_HORIZON`, `1,000` reqs on `Lab 11` replication fork)** | **`610.36 ms`** total across **`62` slices** (**`median 8.084 ms`**, **`p95 8.441 ms`**, single **`106.882 ms`** peak setup/aggregation slice) | vs `v0.2.0` **`1,457.53 ms`** single-shot baseline (`2.39x` faster overall while keeping streaming hash/diff steps cooperatively ~`8 ms`). |
| **`100k+` Standard Benchmark (`Lab 01` scaled `14,000` reqs @ `400 rps`)** | **`126,175` events** (`COMPLETED_BY_CONDITION`) in **`932.47 ms`** (**`135,313 events/sec`**) | Deterministic completion within budget. |
| **`100k+` Replication Benchmark (`Lab 05` scaled `11,000` reqs @ `300 rps`)** | **`128,908` events** (`COMPLETED_BY_CONDITION`) in **`1,356.75 ms`** (**`95,013 events/sec`**) | Verified identical canonical state hashes across repeat runs. |

---

## 4. Security, CSP, CI, Licensing & Static Bundle Audit

1. **Content Security Policy (`_headers` + Vite `<meta>` fallback):**
   ```http
   Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';
   ```
   Verified in Playwright Chromium E2E across standard, branching, and replication journeys with **zero CSP violations**, **zero outbound non-origin network calls**, and **zero console errors**.
2. **GitHub Actions CI (`.github/workflows/ci.yml`) & `SECURITY.md`:**
   - Configured commit-SHA pinned third-party actions (`actions/checkout` `v4.4.0`, `actions/setup-node` `v4.4.0`, `pnpm/action-setup` `v6.1.1`), `permissions: { contents: read }`, concurrency cancellation, single-runner `$0` footprint, `pnpm install --frozen-lockfile`, fresh-checkout `build` -> `typecheck` -> `lint` -> `test` -> `test:e2e`, plus source-map/license/privacy/secret checks.
   - Root [`SECURITY.md`](../SECURITY.md) added with private pre-release disclosure rules and strict zero-credential policies.
3. **Dependency License Distribution (`pnpm licenses list`):**
   - `MIT` (`130`), `Apache-2.0` (`18`), `ISC` (`9`), `BSD-2-Clause` (`6`), `BSD-3-Clause` (`2`), `BlueOak-1.0.0` (`2`), plus dev/build-only `MPL-2.0` (`2`: `lightningcss` / `lightningcss-darwin-x64`) and `CC-BY-4.0` (`1`: `caniuse-lite`) which do not ship in runtime browser bundles.
   - Zero third-party dependencies were added across all of `v0.3.0`. All `11` workspace manifests (`root` + `10` packages) remain `"private": true` with zero `LICENSE*` files (`AGENTS.md` §3).
4. **Cloudflare Pages Free Static Hosting Check (`packages/studio/dist/`):**
   - **Total files:** `5` files (`<= 20,000` limit).
   - **Production Source Maps Excluded (`sourcemap: false`):** Zero `.js.map` files in `packages/studio/dist/`.
   - **Bundle asset sizes (`<= 25 MiB` per file):**
     - `_headers`: `399 B`
     - `index.html`: `832 B` (`0.44 kB` gzip)
     - `assets/index-*.css`: `34,438 B` (`34.44 kB` / `6.58 kB` gzip)
     - `assets/simulation.worker-*.js`: `399,723 B` (`399.72 kB`)
     - `assets/index-*.js`: `1,116,371 B` (`1,116.37 kB` / `302.05 kB` gzip)

---

## 5. Release Gate Status

- All phases `P3.1` through `P3.5` on `release/v0.3.0` satisfy every specification, architectural correction (`#1`–`#11`), determinism proof, E2E check, CI hygiene rule, and static bundle safety gate.
- **Pending Maintainer Approval:** Explicit user review and approval required before merging `release/v0.3.0` into `main`, tagging `v0.3.0`, creating a GitHub Release, or publishing builds (`AGENTS.md` §2).
