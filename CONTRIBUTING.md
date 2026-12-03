# Contributing & Engineering Standards

**Last Updated:** 2026-12-03  
These standards apply to all engineering work on **PARADOX** across all version branches.

---

## 1. Version-Driven Branching & Git Workflow

1. **Protected `main` branch:** Never commit directly to `main`.
2. **Version branches (`release/vX.Y.Z`):** All implementation for a product version occurs on its dedicated version branch:
   - `release/v0.0.1` — Foundation and documentation (merged & tagged)
   - `release/v0.1.0` — Public technical preview (merged & tagged)
   - `release/v0.2.0` — Checkpoints and timeline branching (merged & tagged)
   - `release/v0.3.0` — Replication and consistency (complete on branch; pending review)
   - `release/v0.4.0` — Advanced resilience
   - `release/v0.5.0` — Distributed coordination and consensus
3. **Subordinate branches:** Temporary feature/phase branches (e.g., `v0.3.0/p3-protocols`) may branch off the active `release/vX.Y.Z` branch where justified, merging back into `release/vX.Y.Z` after phase verification.
4. **Commits & CI:** Use focused, reviewable commits structured per implementation phase; all pushes/PRs to `main` or `release/**` run [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) (`pnpm install --frozen-lockfile`, `typecheck`, `lint`, `build`, `test`, `test:e2e`, and privacy/source-map guards).
5. **Merge & Tag Gate:** Merging `release/vX.Y.Z` into `main` and applying release tags requires explicit maintainer review and approval.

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

## 3. Dependency & License Policy

- **Exact pinning:** All dependencies in `package.json` must use exact version strings (no `^` or `~`).
- **License allowlist:** Only permissive open-source licenses (`MIT`, `Apache-2.0`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`) are permitted. Copyleft (`GPL`, `AGPL`), proprietary/Pro add-ons (such as xyflow Pro features), or unlicensed third-party packages are rejected.
- **Verified compatibility rule:** Never cite registry metadata alone as runtime proof. Every dependency added in `v0.1.0+` must pass clean `pnpm install --frozen-lockfile`, `typecheck`, `lint`, `build`, and `test`.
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
