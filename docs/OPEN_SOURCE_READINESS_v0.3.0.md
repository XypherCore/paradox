# PARADOX `v0.3.0` — Open-Source Readiness & Apache-2.0 Adoption Report

**Date:** 2026-12-04  
**Applies To:** `main` (`v0.3.0`, `@ 97a42c0`) & `chore/apache-2.0-license`  
**Repository Posture:** **Public Open-Source Codebase under Apache License, Version 2.0** ([`LICENSE`](../LICENSE), [`NOTICE`](../NOTICE), `Copyright 2026 XypherCore`). Workspace packages declare `"license": "Apache-2.0"` while retaining `"private": true` until package publishing (`npm publish`) is explicitly requested.

---

## 1. Repository Readiness Scorecard (`Apache-2.0` Adopted)

| Dimension | Current State | Verification Method | Notes |
| :--- | :--- | :--- | :--- |
| **Root License (`LICENSE`)** | Official, unmodified Apache License, Version 2.0 (`201` lines) | Byte-for-byte match verified + asserted by CI (`grep -q "Version 2.0, January 2004" LICENSE`) | Never alter license body boilerplate. |
| **Copyright & Attributions (`NOTICE`)** | `Copyright 2026 XypherCore` + preserved third-party software & algorithmic notices | Verified against git authorship (`100% XypherCore`) + `pnpm licenses list --prod` | Preserves React, Zod, xyflow, Zustand, TanStack Virtual, D3 (`ISC` & `d3-ease` `BSD-3-Clause`), Playwright/TypeScript dev notices, SFC32/SplitMix32, and academic citations. |
| **Package Metadata (`package.json`)** | Root and all `10` workspace packages declare `"license": "Apache-2.0"` and `"private": true` | Enforced cleanly in `.github/workflows/ci.yml` | `"private": true` prevents unintended `npm publish` until maintainer authorization. |
| **Third-Party Dependency Licenses** | Runtime Studio closure is 100% Apache-2.0-compatible permissive (`MIT`, `ISC`, `BSD-3-Clause` for `d3-ease@3.0.2`); `core`, `trace`, `metrics`, `faults`, `components`, `protocols`, `labs` have zero external runtime deps; zero copyleft runtime deps (dev-only `lightningcss` `MPL-2.0` and `caniuse-lite` `CC-BY-4.0` do not ship in runtime bundles) | Verified via `pnpm licenses list` & `pnpm-lock.yaml` (`save-exact=true`) | Re-run license scan on every future dependency update and update `NOTICE` cleanly. |
| **Secret & Bundle Hygiene** | Zero credentials, API keys, or internal URLs; `sourcemap: false` excludes `.js.map` files from `packages/studio/dist/` | `git diff` secret scan + CI guard (`*.js.map` absent) | Continue scanning imported JSON fixtures and lab scenarios. |
| **Security & Vulnerability Disclosure** | Root [`SECURITY.md`](../SECURITY.md) & [`docs/SECURITY.md`](./SECURITY.md) updated for public OSS disclosure | Inspectable offline + strict CSP (`connect-src 'none'`) verified in E2E | Encourages private GitHub security advisory reporting prior to public disclosure. |
| **CI Automation & Contributor Docs** | `.github/workflows/ci.yml` configured (`pnpm install --frozen-lockfile`, commit-SHA pinned actions, `permissions: contents: read`, `$0` runner footprint); [`CONTRIBUTING.md`](../CONTRIBUTING.md) & [`README.md`](../README.md) reflect Apache-2.0 Section 5 contributions | Verified cleanly on clean-dist builds, unit tests, and Chromium E2E | Non-paid runner budget preserved. |
| **Open-Core Kernel Readiness (`@paradox/core`)** | Zero runtime/external/Node/DOM dependencies; `"types": []` strict compilation | Layer-0 DAG enforced by `tsc` + ESLint + Vitest | Cleanly portable across browsers, Web Workers, and Node.js. |

---

## 2. Explicit Scope Deferrals (Out of Scope on This Branch)
1. Automatic branch merge into `main` (requires maintainer PR review).
2. Modifying existing release tags (`v0.0.1`, `docs-v1`, `v0.1.0`, `v0.2.0`, `v0.3.0`).
3. Removing `"private": true` or publishing packages to npm (`@paradox/*`).
4. Starting `v0.4.0` implementation.
