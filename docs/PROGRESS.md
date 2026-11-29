# PARADOX — Implementation Progress Ledger

**Last Updated:** 2026-11-29  
**Active Version:** `v0.1.0` (Public Technical Preview — Phase P1.1 Complete)  
**Active Branch:** `release/v0.1.0`  
**Repository Baseline:** `v0.0.1` merged to `main` and tagged `v0.0.1` / `docs-v1`; `release/v0.1.0` branched from `main`.

---

## Version & Phase Overview

| Version | Branch | Target Nature | Status | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **`v0.0.1`** | `release/v0.0.1` | Internal documentation milestone | **Merged & Tagged (`v0.0.1`, `docs-v1`)** | 19 governance/spec documents merged to `main`. |
| **`v0.1.0`** | `release/v0.1.0` | Public Technical Preview | **In Progress (P1.1 Complete)** | P1.1 workspace scaffold & toolchain verification complete; awaiting approval for P1.2. |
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
- [x] **Known limitations / deviations at P1.1:** Only scaffold metadata & smoke tests exist; Playwright (`@playwright/test@1.65.1`) deferred until Phase P1.7; provisional `pnpm@12.24.0` / `eslint@10.11.0` adjusted to verified published `pnpm@12.23.0` / `eslint@10.16.0`.

### Next Gate
- Maintainer review of Phase P1.1 workspace before beginning Phase P1.2 (`@paradox/core`, `@paradox/trace`, `@paradox/metrics`).

---

## Session Handover Notes

### Session 1 (`2026-11-29`)
- **Inspected actual repo state:** Confirmed `main` @ `ab9e280` has no code, no packages, no `package.json`, no `LICENSE`; Node `v24.12.0`, npm `11.6.2`, Corepack `0.34.5`, Yarn present locally.
- **Confirmed technical decisions locked into specs:** `typescript@6.0.2`, `pnpm@12.24.0`, `eslint@10.11.0` (with documented `9.x` fallback) as provisional baselines pending clean install verification in `v0.1.0` Phase 1; bidirectional links with `BOTH | FORWARD | REVERSE` directional fault targeting; single-attempt `v0.1.0` client timeouts; structural mutations locked post-run until reset; protocol wave separation (`v0.3.0` replication/consistency, `v0.4.0` resilience/queues, `v0.5.0` consensus); Cloudflare Pages Free static hosting; CSP-primary network isolation.
- **Unresolved items carried forward:** See [docs/DECISIONS.md](./DECISIONS.md#4-unresolved-decisions--open-questions).
