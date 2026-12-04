# Contributing & Engineering Standards

**Last Updated:** 2026-12-04  
These standards apply to all engineering work and external contributions on **PARADOX** across all version branches.

---

## 1. Version-Driven Branching & Git Workflow

1. **Protected `main` branch:** Never commit directly to `main`.
2. **Version branches (`release/vX.Y.Z`):** All implementation for a product version occurs on its dedicated version branch:
   - `release/v0.0.1` — Foundation and documentation (merged & tagged)
   - `release/v0.1.0` — Public technical preview (merged & tagged)
   - `release/v0.2.0` — Checkpoints and timeline branching (merged & tagged)
   - `release/v0.3.0` — Replication and consistency (merged & tagged `@ 97a42c0`)
   - `release/v0.4.0` — Advanced resilience
   - `release/v0.5.0` — Distributed coordination and consensus
3. **Subordinate branches:** Temporary feature/phase branches (e.g., `chore/apache-2.0-license` or `v0.3.0/p3-protocols`) branch cleanly and merge only on explicit review.
4. **Commits & CI:** Use focused, reviewable commits; all pushes/PRs to `main` or `release/**` run [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) (`pnpm install --frozen-lockfile`, `build`, `typecheck`, `lint`, `test`, `test:e2e`, and Apache-2.0 / bundle-safety checks).
5. **Merge & Tag Gate:** Merging branches into `main`, modifying release tags, or publishing packages requires explicit maintainer review and approval.

---

## 2. TypeScript & Code Quality Standards

- **Compiler baseline (`v0.1.0+`):** TypeScript `6.0.2` (provisional pinned baseline; migration to TS 7 deferred until AST/compiler-API tooling compatibility is verified).
- **Mandatory compiler flags:**
  - `"strict": true`
  - `"noUncheckedIndexedAccess": true`
  - `"exactOptionalPropertyTypes": true`
  - `"noImplicitOverride": true`
  - `"isolatedModules": true`
- **TypeScript 6.0 rules:**
  - Do **not** use `"baseUrl"` (deprecated in TS 6.0 with changed resolution behavior; removed in TS 7.0). Use explicit `"paths"` or workspace `package.json` `exports`.
  - Declare explicit `"types"` arrays in every `tsconfig.json` (`"types": []` inside `@paradox/core`) so Node or DOM ambient types never leak into pure simulation code.
- **No non-deterministic APIs in simulation packages:** Never call `Date.now()`, `performance.now()`, `Math.random()`, `crypto.randomUUID()`, `fetch`, or DOM/window globals inside `@paradox/core`, `@paradox/trace`, `@paradox/metrics`, `@paradox/faults`, `@paradox/components`, or `@paradox/protocols`.

---

## 3. Licensing, Attributions & Dependency Policy

- **Project License (Apache-2.0):** Contributions intentionally submitted for inclusion in PARADOX are licensed under the **Apache License, Version 2.0** ([LICENSE](./LICENSE)) without any additional terms or conditions (Apache-2.0 Section 5). Preserve existing copyright notices and third-party software/algorithmic attributions in [NOTICE](./NOTICE).
- **Package Manifests:** Maintain `"license": "Apache-2.0"` across root and all workspace `package.json` manifests; retain `"private": true` until package publishing is explicitly approved.
- **Exact pinning:** All dependencies in `package.json` must use exact version strings (no `^` or `~`).
- **License allowlist:** Only permissive open-source licenses (`MIT`, `Apache-2.0`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`) are permitted in workspace source/runtime dependencies. Copyleft (`GPL`, `AGPL`), proprietary/Pro add-ons (such as xyflow Pro features), or unlicensed third-party packages are rejected. Document new third-party attributions in [NOTICE](./NOTICE).
- **Verified compatibility rule:** Never cite registry metadata alone as runtime proof. Every dependency added in `v0.1.0+` must pass clean `pnpm install --frozen-lockfile`, `build`, `typecheck`, `lint`, and `test`.
- **Workspace isolation:** Use `pnpm` workspaces (`workspace:*` internal protocol). Do not bypass workspace boundaries via relative cross-package `../` imports.

---

## 4. Testing, Determinism & Documentation Requirements

Every phase pull/merge step within a version branch must satisfy:
1. All unit, integration, and determinism parity tests pass (`pnpm test`).
2. Browser E2E checks pass once Studio exists (`pnpm test:e2e`).
3. New components or protocol behaviors update [docs/COMPONENT_MODELS.md](./docs/COMPONENT_MODELS.md), [docs/REPLICATION_CONSISTENCY_SPEC.md](./docs/REPLICATION_CONSISTENCY_SPEC.md) (for protocol changes), and Studio's in-app Model Documentation registry simultaneously.
4. Changes to state snapshots, schemas, or resource bounds update [docs/ENGINE_SPEC.md](./docs/ENGINE_SPEC.md), [docs/EXPERIMENT_SCHEMA.md](./docs/EXPERIMENT_SCHEMA.md), and [docs/SECURITY.md](./docs/SECURITY.md).
5. [docs/PROGRESS.md](./docs/PROGRESS.md) and [CHANGELOG.md](./CHANGELOG.md) record phase completion, known limitations, and any approved specification deviations.
6. Keep [SECURITY.md](./SECURITY.md) guidelines unbroken (`sourcemap: false`, `"private": true`, zero committed credentials or confidential hostnames).
