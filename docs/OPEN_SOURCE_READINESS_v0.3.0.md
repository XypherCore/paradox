# PARADOX `v0.3.0` — Open-Source Readiness & Pre-Release Checklist

**Date:** 2026-12-03  
**Applies To:** `release/v0.3.0` (`PARADOX v0.3.0 — Replication`)  
**Repository Posture:** Currently **PRIVATE & UNLICENSED** (`"private": true` across root and all `10` workspace packages; zero `LICENSE*` files). Open-source publishing requires explicit maintainer approval per [`AGENTS.md`](../AGENTS.md) §2–§3.

---

## 1. Repository Readiness Scorecard (`v0.3.0`)

| Dimension | Current State | Verification Method | Action Before Future Public Release |
| :--- | :--- | :--- | :--- |
| **Workspace Package Isolation** | `"private": true` on root and all `10` packages (`core`..`studio`) | Checked across all `package.json` files + enforced by GitHub Actions CI guard | Deliberately select per-package publishing / license tiers only when approved. |
| **Third-Party Dependency Licenses** | Runtime browser closure 100% permissive (`MIT`); dev tooling `MIT` / `Apache-2.0` / `ISC` / `BSD-2-Clause` / `BSD-3-Clause` / `BlueOak-1.0.0`; zero copyleft runtime deps (dev-only `lightningcss` `MPL-2.0` and `caniuse-lite` `CC-BY-4.0` absent from runtime bundles) | Verified via `pnpm licenses list` & pinned `pnpm-lock.yaml` (`save-exact=true`) | Re-run license scan on every future dependency update. |
| **Licensing & Headers** | Zero `LICENSE*` files or OSS headers committed | Checked via `find . -maxdepth 2 -iname 'LICENSE*'` + CI guard | Add explicit chosen license (e.g., Apache-2.0 for open-core kernel / commercial terms as approved) only on maintainer instruction. |
| **Secret & Bundle Leak Protection** | Zero credentials, API keys, or internal URLs; `sourcemap: false` excludes `.js.map` files from `packages/studio/dist/` | `git diff` secret scan + CI guard (`*.js.map` absent) | Continue scanning imported JSON fixtures and lab scenarios. |
| **Security & Vulnerability Disclosure** | Root [`SECURITY.md`](../SECURITY.md) & [`docs/SECURITY.md`](./SECURITY.md) active | Inspectable offline + strict CSP (`connect-src 'none'`) verified in E2E | Add public disclosure contact email/PGP only when public OSS repo launches. |
| **CI Automation & Contributor Docs** | `.github/workflows/ci.yml` configured (`pnpm install --frozen-lockfile`, commit-SHA pinned actions, `permissions: contents: read`, `$0` runner footprint); [`CONTRIBUTING.md`](../CONTRIBUTING.md) & `README.md` current | Audited action SHAs, minimal permissions, non-paid runner budget | Add GitHub Issue/PR templates (`BUG_REPORT`, `FEATURE_REQUEST`) at public-launch gate if desired. |
| **Open-Core Kernel Readiness (`@paradox/core`)** | Zero runtime/external/Node/DOM dependencies; `"types": []` strict compilation | Layer-0 DAG enforced by `tsc` + ESLint + Vitest | Cleanly extractable whenever XypherCore approves OSS open-core split. |

---

## 2. Explicit Deferrals Until Maintainer Launch Decision
1. Choosing an open-source license (`MIT` / `Apache-2.0` / open-core split).
2. Creating root `LICENSE` and package-level license metadata.
3. Publishing npm packages under `@paradox/*` or switching repository visibility to public.
