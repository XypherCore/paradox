# PARADOX `v0.4.0` — Release Verification, Benchmark & Security Audit Report

**Release Candidate Branch:** `release/v0.4.0` (branched off synchronized `main` @ `8174797`)  
**Audit Date:** 2026-12-08  
**Target Scope:** `v0.4.0` — Resilience (Phases `P4.1` Baseline & Primitives through `P4.5` Labs, Adversarial/Scale Verification & Hardening)

---

## 1. Automated Verification Summary

| Suite / Check | Command | Observed Outcome | Scope Covered |
| :--- | :--- | :--- | :--- |
| **Clean Offline Install** | `pnpm install --frozen-lockfile --offline` | **Pass** | Verified all `12` workspace projects (`root` + `11` packages at `"0.4.0"`, adding zero external runtime deps) cleanly against `pnpm-lock.yaml` (`strict-peer-dependencies=true`). |
| **Full Monorepo & Studio Build** | `pnpm build` | **Pass** | Built all `10` TypeScript libraries (`core`, `faults`, `trace`, `metrics`, `resilience`, `components`, `protocols`, `schema`, `branching`, `labs`) + Vite `8.4.0` Rolldown split client chunks & ES module worker (`12` dist files, `0` `.js.map` files, `0` 500 kB chunk warnings). |
| **Clean TypeScript Check** | `pnpm typecheck` | **Pass** | Root configs + Playwright specs, all `11` workspace packages (`typescript@6.0.2`, `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, zero `baseUrl`, explicit `"types"`), plus `packages/studio/src/worker/tsconfig.json`. |
| **Static Linting & Determinism Rules** | `pnpm lint` | **Pass** (`0` errors, `0` warnings) | `eslint@10.16.0` + `typescript-eslint@8.74.0` enforcing zero DOM, network, `Math.random`, `Date.now`, or `performance.now` APIs across all `10` pure engine/model packages (`core`..`labs`, including `@paradox/resilience`) + React Hooks/Refresh rules in Studio. |
| **Unit, Property, Lab & Worker Parity Suites** | `pnpm test` | **Pass (`42/42` files, `147/147` tests, `0` skipped)** | `@paradox/resilience` exact `BigInt` remainder & probe generation invariants, `BoundedIdempotencyCache`, `LocalClockModel`, `DiskIoFaultModel`, aggregate `4 MiB` cap; `@paradox/faults` clock/disk scheduling & precedence; `@paradox/components` `MessageQueueComponent` & component resilience (`3x` restore); `@paradox/protocols` durability/WAL failure matrix; `@paradox/schema` `"1.0.0"`/`"1.1.0"`/`"1.2.0"` validation & `EXACTLY_ONCE` rejection; `@paradox/branching` `19`-kind mutation suite & `BranchResilienceComparison`; all `19` labs (`01`–`19`), `4`-way determinism equivalence across `12`–`19`, `1,200 RPS` adversarial storm containment, `100k+` scale benchmarks, `19/19` Node vs `@vitest/web-worker` canonical & trace SHA-256 parity, `"1.2.0"` worker simulation, and `IndexedDB v3` migration/store suites. |
| **Browser E2E & Security Tests** | `pnpm test:e2e` | **Pass (`18/18` specs, `0` skipped)** | Playwright Chromium Headless Shell against production `vite preview` (`127.0.0.1:4173`) enforcing strict CSP (`connect-src 'none'`), verifying Genesis (`01`–`04`), Divergence (`Fork & Compare`), Replication (`06`, `09`, `11`), IndexedDB `v3` multi-experiment isolation & `v2 -> v3` migration, Studio `"1.2.0"` resilience configuration & `ModelDocsModal` (`v0.4.0 — Resilience`), live `CLOCK_SKEW` / `DISK_FAILURE` injection, curated labs `12` / `16` / `17` / `19` execution + IndexedDB `v3` save/reload hash parity, and counterfactual resilience deltas (`0` console/page/CSP/outbound network errors). |

---

## 2. Resilience & Correctness Proofs (`DEC-029` Invariants `1`–`11`)

1. **Persistence Integrity & `v0.3.1` Baseline:** Synced `main` (`8174797`) carrying atomic IndexedDB `v3` bijective scoped keys (`${len}:${experimentId}:${entityId}`), rollback safety on quota errors, and preservation of incompatible prior saved snapshots untouched (`packages/studio/tests/studio-store.test.ts`, E2E tests `15`–`16`).
2. **Concurrent & Fingerprint-Verified Idempotency:** Concurrent overlapping requests targeting an active write coalesce (`COALESCE_WAITERS`) or return `IDEMPOTENCY_IN_FLIGHT_409`; reused keys with mismatched operation fingerprints fail deterministically with `IDEMPOTENCY_CONFLICT_409`; `DISK_FAILURE` atomically aborts `IN_FLIGHT` entries (`abortInFlight`) without committing false cached replays.
3. **Uncertain Timeout Retry Safety:** Ambiguous post-dispatch write timeouts block non-idempotent retries cleanly (`logicalRetriesSuppressedForSafety`) unless `allowNonIdempotentWriteRetries` and `retryOnUncertainTimeout` are both enabled (verified in `LAB_RESIL_RETRY_STORM_BACKOFF` vs counterfactual `LAB_RESIL_COUNTERFACTUAL_COMPARISON`).
4. **Queue Admission, Unique Delivery Leases & Crash Durability:** `MessageQueueComponent` strictly separates broker enqueue acceptance (`MQ_ENQUEUE_ACK`), `deliveryAttemptId`-correlated consumer leases (ignoring late/duplicate ACKs via `MQ_STALE_ACK_IGNORED`), and settlement retirement (`MQ_SETTLEMENT_DISK_ERROR` on ACK-path `DISK_FAILURE`), preserving unretired items under `AT_LEAST_ONCE` + `DURABLE_LOG`.
5. **Exact-Remainder Rate Limiting & Wait-Queue Gating:** `TokenBucketRateLimiter` retains sub-microsecond fixed-point `BigInt` remainder fractions across arbitrary steps (`<= 24h`) with zero cumulative drift and enforces token acquisition strictly prior to dequeued execution.
6. **Canonical Clock Invariance & Skew Rescheduling:** `LocalClockModel` never perturbs `SimulationEngine` canonical `SimTimeUs` event heap monotonicity while accurately rescheduling affected lease/TTL timers and enforcing auto-restore precedence (`LAB_RESIL_CLOCK_SKEW_ANOMALIES`).
7. **Generation-Aware Circuit Breakers:** Monotonic `generation` counters correlate probes and outcomes, isolating stale replies cleanly (`CIRCUIT_BREAKER_STALE_OUTCOME_IGNORED`) across `CLOSED <-> OPEN <-> HALF_OPEN` cycles (`LAB_RESIL_CIRCUIT_BREAKER_RECOVERY`).
8. **Disjoint Lifecycle Metrics, Non-Retroactive Mutations & Aggregate Budgets:** Logical request outcomes reconcile cleanly against generated arrivals (`generated === completed + failed + pending`), strictly separate transport attempts/duplicates/broker admissions, avoid retroactive fabrication across post-fork mutations, flag write-audit truncation explicitly (`writeAuditTruncated`), and bound memory below `4 MiB` aggregate budgets.

---

## 3. Empirical Performance & Resource Benchmarks

Measured locally on Node `v24.12.0` against compiled `packages/*/dist/` builds (`0.4.0`):

| Workload / Operation | Observed Measurement | Notes |
| :--- | :--- | :--- |
| **Schema `"1.0.0"` Snapshot V2 (`01-healthy-three-tier`, `3,280` events)** | **`11,983 B` (~`11.7 KiB`)** · Capture **`9.365 ms`** · Restore **`5.740 ms`** | Deep-clone + SHA-256 verification. |
| **Schema `"1.1.0"` Snapshot V2 (`05-repl-healthy-baseline`, `1,603` events)** | **`50,975 B` (~`49.8 KiB`)** · Capture **`9.494 ms`** · Restore **`10.774 ms`** | Preserves epoch/lsn WAL & consistency watermarks. |
| **Schema `"1.2.0"` Snapshot V2 (`12-resil-queue-backpressure`, `384` events)** | **`9,962 B` (~`9.7 KiB`)** · Capture **`1.842 ms`** · Restore **`3.036 ms`** | Full `MessageQueue`, delivery attempts, DLQ & `ResilienceMonitor`. |
| **Schema `"1.2.0"` Snapshot V2 (`13-resil-retry-storm-backoff`, `687` events)** | **`16,677 B` (~`16.3 KiB`)** · Capture **`2.234 ms`** · Restore **`2.619 ms`** | Retry budget buckets, idempotency cache & audit entries. |
| **Schema `"1.2.0"` Snapshot V2 (`18-resil-cascading-overload`, `1,859` events)** | **`47,520 B` (~`46.4 KiB`)** · Capture **`5.914 ms`** · Restore **`7.461 ms`** | Coordinated rate limiter + queue + DLQ + CB + disk slow IO. |
| **`100k+` Standard Benchmark (`Lab 01` `14k` reqs @ `400 rps`)** | **`126,175` events** (`COMPLETED_BY_CONDITION`) in **`1,042.96 ms`** (**`120,978 events/sec`**) | Deterministic completion. |
| **`100k+` Replication Benchmark (`Lab 05` `11k` reqs @ `300 rps`)** | **`128,908` events** (`COMPLETED_BY_CONDITION`) in **`1,279.06 ms`** (**`100,783 events/sec`**) | Bit-exact repeat hash. |
| **`100k+` Resilience Benchmark (`Lab 13` `16k` reqs @ `400 rps`)** | **`112,325` events** (`COMPLETED_BY_CONDITION`) in **`972.43 ms`** (**`115,509 events/sec`**) | Identical canonical state hashes across runs. |
| **Sliced `BranchComparison` (`Lab 19` Resilience Counterfactual)** | **`61.62 ms`** total across **`8` slices** (**`median 8.095 ms`**, **`p95 8.264 ms`**, **`max 8.264 ms`**) | Cooperative `8 ms` slicing across `REPLAYING`, streaming hash, and resilience delta analysis. |

---

## 4. Security, CSP, CI, Licensing & Static Bundle Audit

1. **Content Security Policy & Worker Isolation:** Strict production CSP (`connect-src 'none'`, `script-src 'self'`, `frame-ancestors 'none'`) verified across all `18` Playwright Chromium specs with **zero CSP violations** and **zero outbound non-origin requests**.
2. **GitHub Actions CI (`.github/workflows/ci.yml`):** Triggers on `push`/`pull_request` (`main`, `release/**`), uses `permissions: { contents: read }`, SHA-pinned actions (`persist-credentials: false`), `--frozen-lockfile`, zero secrets, full Vitest & Chromium E2E runs, plus automated license/zero-external-dep (`core`, `resilience`)/`.js.map`/secret audits (`$0` single-runner footprint).
3. **Apache-2.0 & Third-Party Licenses (`pnpm licenses list`):**
   - Root + all `11` workspace `package.json` manifests declare `"license": "Apache-2.0"` and `"private": true`. Unmodified [`LICENSE`](../LICENSE) and [`NOTICE`](../NOTICE) intact.
   - Workspace tooling & dependency distribution (`170` total resolved packages including dev-only build tools): `MIT` (`130`), `Apache-2.0` (`18`), `ISC` (`9`), `BSD-2-Clause` (`6`), `BSD-3-Clause` (`2`), `BlueOak-1.0.0` (`2`), plus dev/build-only `MPL-2.0` (`2`: `lightningcss` / `lightningcss-darwin-x64`) and `CC-BY-4.0` (`1`: `caniuse-lite`). Runtime browser dependencies in `@paradox/studio` (`MIT` / `ISC` / `BSD-3-Clause` `d3-ease`) added **zero new npm packages** during `v0.4.0`.
4. **Cloudflare Pages Free Static Hosting Check (`packages/studio/dist/`):**
   - **Total files:** `12` files (`<= 20,000` file ceiling; `0` `.js.map` files; `sourcemap: false`).
   - **Rolldown Split Assets (`<= 25 MiB` per file, every client chunk `< 500 kB`):**
     - `_headers`: `399 B`
     - `index.html`: `1,417 B` (`0.57 kB` gzip)
     - `assets/xyflow-vendor-*.css`: `15,990 B` (`15.99 kB` / `2.70 kB` gzip)
     - `assets/index-*.css`: `18,583 B` (`18.58 kB` / `4.20 kB` gzip)
     - `assets/rolldown-runtime-*.js`: `590 B` (`0.59 kB` / `0.35 kB` gzip)
     - `assets/paradox-engine-*.js`: `58,562 B` (`58.56 kB` / `13.36 kB` gzip)
     - `assets/zod-vendor-*.js`: `91,804 B` (`91.80 kB` / `25.93 kB` gzip)
     - `assets/react-vendor-*.js`: `218,235 B` (`218.23 kB` / `68.14 kB` gzip)
     - `assets/index-*.js`: `269,209 B` (`269.20 kB` / `55.70 kB` gzip)
     - `assets/xyflow-vendor-*.js`: `284,678 B` (`284.67 kB` / `95.68 kB` gzip)
     - `assets/paradox-labs-*.js`: `457,973 B` (`457.97 kB` / `98.22 kB` gzip)
     - `assets/simulation.worker-*.js`: `573,348 B` (`573.34 kB`)

---

## 5. Known Limitations & Release Gate Status

- All documented resilience and replication scope boundaries (rejection of `EXACTLY_ONCE`, fixed-primary crash reconciliation pending `v0.5.0` Raft consensus, sequential non-hedging retries, single-node token buckets, `MAX`-speed terminal sampling when `autoCheckpointPolicy === "OFF"`) are recorded explicitly in [docs/KNOWN_LIMITATIONS.md](./KNOWN_LIMITATIONS.md) and in-app `ModelDocsModal` (`v0.4.0 — Resilience`).
- **Pending Maintainer Approval:** Explicit user review and authorization required before merging `release/v0.4.0` into `main`, applying release tags (`v0.4.0`), or publishing any GitHub Release (`AGENTS.md` §2).
