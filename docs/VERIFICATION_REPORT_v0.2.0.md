# PARADOX `v0.2.0` — Release Verification, Benchmark & Security Audit Report

**Release Candidate Branch:** `release/v0.2.0` (branched off `v0.1.0` on `main` @ `3d284eb`)  
**Audit Date:** 2026-12-01  
**Target Scope:** `v0.2.0` — Divergence (Checkpoints, Historical Restoration, Branching & Comparison, Phases P2.1–P2.5)

---

## 1. Automated Verification Summary

| Suite / Check | Command | Observed Outcome | Scope Covered |
| :--- | :--- | :--- | :--- |
| **Clean Workspace Install** | `pnpm install --offline` | **Pass** | Verified all 10 workspace projects (`root` + 9 packages at version `0.2.0`) against lockfile and supply-chain policy. |
| **Full Production Build** | `pnpm build` | **Pass** | All 8 TypeScript library builds (`core`, `faults`, `trace`, `metrics`, `components`, `schema`, `branching`, `labs`) + Vite `8.4.0` Studio UI & ES module worker production build (`packages/studio/dist/`). |
| **Clean TypeScript Check** | `pnpm typecheck` | **Pass** | Root (`vitest.config.ts`, `playwright.config.ts`, `e2e/**/*.ts`), all 9 workspace packages (`typescript@6.0.2`, `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, zero `baseUrl`), and isolated Worker `src/worker/tsconfig.json`. |
| **Static Linting & Rules** | `pnpm lint` | **Pass** (`0` errors, `0` warnings) | `eslint@10.16.0` + `typescript-eslint@8.74.0`; enforces zero DOM/network/nondeterministic APIs across core simulation packages (including `@paradox/branching`) + React Hooks/Refresh rules in Studio. |
| **Unit, Behavioral & Worker Tests** | `pnpm test` | **Pass (`28/28` files, `71/71` tests, `0` skipped)** | DES kernel Snapshot v2 / digest / rollback, PRNG preservation, trace segment lineage & GC, fault scheduler timer tracking, 12-kind branch mutation suite + causal drain, counterfactual labs & `SHARED_HORIZON`/`FULL_RUN` comparisons, `@vitest/web-worker` parity & `ON_FAULT_INJECTION` / `COMPARE_BRANCHES`, IndexedDB `v1->v2` migration / quota rollback / orphan sweep / SHA-256 tamper rejection. |
| **Browser E2E & Security Tests** | `pnpm test:e2e` | **Pass (`10/10` tests, `0` skipped)** | Real Chromium Headless Shell against production `vite preview` (`127.0.0.1:4173`) enforcing HTTP & `<meta>` CSP (`connect-src 'none'`), covering all 7 Genesis flows + manual/pre-fault auto-checkpoints + `Fork & Mutate` DB scaling + `Branch Compare` deltas/divergence + IndexedDB `v2` reload + `Workspace Bundle v2` download/upload round-trip + Pin/Cascade-Delete protection. |

---

## 2. Determinism, Checkpointing & Branch Isolation Proofs

1. **Snapshot v2 (`snapshotFormatVersion: 2`) Non-Aliasing & Continuation Parity:**
   - Restoring any checkpoint 3 consecutive times into independent simulation instances and running diverged branches produces zero shared mutable references and matches uninterrupted execution bit-for-bit on `canonicalStateHash` and `computeTraceDigest`.
   - Manipulating any byte inside a serialized checkpoint or trace segment triggers deterministic `SNAPSHOT_INTEGRITY_FAILED` / SHA-256 verification errors; restoring checkpoints with wrong `engineVersion` or `snapshotFormatVersion` rejects with `INCOMPATIBLE_SNAPSHOT_VERSION`.
   - Same-timestamp mid-burst checkpoint restoration preserves `lastProcessedSeq`, `sameTimestampEventCount`, active PRNG cursor states, pending timer event IDs, and causal trace anchor digests identically.
2. **Nondeterministic Abort Exclusion (`DEC-014`):**
   - Runs terminating with `ABORTED_SAFETY_TIMEOUT` or `ABORTED_USER_CANCEL` are blocked from resumable checkpoint capture and branching (`INVALID_STATE`), while remaining inspectable read-only.
3. **Cross-Runtime & Continuation Digest Parity:**
   - Resuming a restored `BRANCH_BASE` checkpoint after IndexedDB `v2` browser reload AND after `Workspace Bundle v2.0.0` export/download/file-upload reproduces the exact terminal `canonicalStateHash` previously observed in Chromium Worker memory.
4. **Counterfactual Branching & Divergence Scenarios (`@paradox/labs`):**
   - Verified counterfactual interventions across `02-db-saturation-cascade`, `03-node-crash-failover`, and `04-network-partition-directional` (scaling DB pools, shifting scheduled faults forward, restoring directional links, adding warm app server standby nodes, and safely draining removed backends via `BRANCH_MUTATION_PACKET_DROPPED`).

---

## 3. Empirical Performance & Resource Benchmarks

Measured locally on Node `v24.12.0` against compiled `packages/*/dist/` modules (`0.2.0`):

| Workload / Operation | Observed Measurement | Notes |
| :--- | :--- | :--- |
| **3-Tier Baseline (`01-healthy-three-tier`, 5 nodes, 360 reqs)** | `3,280` events · `6,184` trace events | Complete deterministic run. |
| Single `SimulationSnapshotV2` capture (`Lab 01` mid-run) | **`12,546 B` (~`12.3 KiB`)** in **`10.68 ms`** | Includes deep clone + SHA-256 canonical digest. |
| Single `SimulationSnapshotV2` restore (`Lab 01` mid-run) | **`6.09 ms`** | Includes SHA-256 verification + staged component/heap restore. |
| Ancestry-Shared Lineage (`20` checkpoints on `Lab 01`) | **`2,184,116 B` (~`2.08 MiB`)** total vs **`37,842,740 B` (~`36.09 MiB`)** monolithic duplication (**`17.33x` savings**) | Eliminates redundant full trace copies across checkpoints (`DEC-016` / `BRANCHING_COMPARISON_SPEC.md`). |
| Max Default Topology (`32` nodes, `36` links) mid-run snapshot | **`53,681 B` (~`52.4 KiB`)** · Capture **`70.44 ms`** · Restore **`8.60 ms`** | Within `4 MiB` per-snapshot budget (`4,194,304 B`). |
| `100k+` Event Scale Benchmark (`12,000` reqs @ `400 rps`) | **`108,150` events** (`COMPLETED_BY_CONDITION`) in **`788.03 ms`** (`~137,240 events/sec`) | Exceeds `v0.1.0`/`v0.2.0` local interactive throughput budget. |
| Sliced `BranchComparison` (`SHARED_HORIZON`, 1,000 reqs vs forked rate) | Total compare: **`1,457.53 ms`** (`< 8 ms` simulation cutoff replay + synchronous `computeTraceEventsDigest` hashing once at report assembly) | Replay loop respects `<= 8 ms` worker slice budget; final stitched trace SHA-256 digest runs once synchronously (tracked as scheduled post-`v0.2.0` incremental-digest optimization task in [`ROADMAP.md`](./ROADMAP.md)). |

---

## 4. Security, CSP, Licensing & Static Bundle Audit

1. **Content Security Policy (`_headers` + Vite build `<meta>` fallback):**
   ```http
   Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';
   ```
   Playwright E2E verified **zero `securitypolicyviolation` errors**, **zero external network requests**, and **zero console errors** across checkpoint capture, branching, comparison, and bundle import/export.
2. **Dependency License Distribution (`pnpm licenses list`):**
   - `MIT` (`130`), `Apache-2.0` (`18`, including `@playwright/test@1.65.1` and `typescript@6.0.2`), `ISC` (`9`), `BSD-2-Clause` (`6`), `BSD-3-Clause` (`2`), `BlueOak-1.0.0` (`2`), plus dev/build-only `MPL-2.0` (`2`: `lightningcss` / `lightningcss-darwin-x64`) and `CC-BY-4.0` (`1`: `caniuse-lite`) which do not ship inside runtime browser bundles.
   - Zero new third-party dependencies were added for `v0.2.0`. All workspace packages remain `"private": true` without a `LICENSE` file (`AGENTS.md` §3).
3. **Cloudflare Pages Free Static Hosting Check (`packages/studio/dist/`):**
   - **Total files:** `5` files (`<= 20,000` limit).
   - **Production Source Maps Excluded (`sourcemap: false`):** Zero `.js.map` files emitted in `packages/studio/dist/`, keeping raw TypeScript sources out of public deployment artifacts while the Git repository remains private.
   - **Bundle asset sizes (`<= 25 MiB` per file):**
     - `index.html`: `832 B` (`0.44 kB` gzip)
     - `_headers`: `399 B`
     - `assets/index-*.css`: `33.60 kB` (`6.38 kB` gzip)
     - `assets/simulation.worker-*.js`: `296.53 kB`
     - `assets/index-*.js`: `938.17 kB` (`268.13 kB` gzip)
   - **Backend endpoints / Functions:** `0` (pure offline static client + Web Worker + IndexedDB `v2`).

---

## 5. Release Gate Status

- Phases `P2.1` through `P2.5` on `release/v0.2.0` satisfy all engineering, determinism, isolation, persistence, comparative accuracy, UI accessibility, CSP security, and static hosting requirements.
- **Pending Maintainer Approval:** Explicit user review and approval required before merging `release/v0.2.0` into `main`, tagging `v0.2.0`, creating a GitHub Release, or publishing builds (`AGENTS.md` §2).
