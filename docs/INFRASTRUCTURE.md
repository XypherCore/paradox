# PARADOX — Infrastructure, Toolchain, Dependencies & Hosting Analysis

**Last Updated:** 2026-12-08  
**Verification Basis:** Verified across `release/v0.4.0` (`2026-12-08`) incorporating `Apache-2.0` (`7e1168f`) and `v0.3.1` (`8174797`) via clean `pnpm install --frozen-lockfile --offline`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:e2e`, and local `pnpm licenses list` scans.

---

## 1. Runtime-Verified Toolchain & Dependency Baseline

All installed packages below are pinned to exact semver versions (zero `^` or `~`). No runtime browser dependency uses copyleft or paid/Pro licensing.

| Package | Verified Pinned Version | Role | License | Compatibility & Technical Notes (`2026-11-29`) |
| :--- | :--- | :--- | :--- | :--- |
| **Node.js** | `>=22.12.0` (`24.12.0` local) | Runtime / tooling | MIT | Satisfies Vitest 5 (`>=22.12.0`) and ESLint 10 (`>=24`). Includes Corepack `0.34.5`. |
| **`pnpm`** | `12.23.0` | Monorepo package manager | MIT | Pinned via `"packageManager": "pnpm@12.23.0"` (updated from provisional `12.24.0` to actual published latest). Uses local `.pnpm-store` and `verifyDepsBeforeRun: false` for offline sandbox script reliability. |
| **`typescript`** | `6.0.2` | Language & compiler | Apache-2.0 | Verified clean compilation across all `11` `v0.4.0` workspace packages + `src/worker/tsconfig.json`. Avoids `baseUrl` (deprecated in TS 6.0, removed in TS 7.0); explicit `"types"` arrays enforced. |
| **`eslint`** | `10.16.0` | Static linting | MIT | Verified compatible with `typescript-eslint@8.74.0`, `eslint-plugin-react-hooks@7.1.1`, `eslint-plugin-react-refresh@0.5.8`, and `typescript@6.0.2`. Fallback to `9.x` not needed. |
| **`@eslint/js`** | `10.0.1` | ESLint core rules | MIT | Flat config (`eslint.config.mjs`). |
| **`typescript-eslint`** | `8.74.0` | TS ESLint integration | MIT | Peer-verified (`eslint ^8.57 \|\| ^9 \|\| ^10`, `typescript >=4.8.4 <6.1.0`). |
| **`eslint-plugin-react-hooks`** | `7.1.1` | React hooks linting | MIT | Peer-verified with ESLint `10.16.0`. |
| **`eslint-plugin-react-refresh`** | `0.5.8` | React Fast Refresh lint | MIT | Peer-verified with ESLint `10.16.0`. |
| **`zod`** | `4.6.7` | Schema validation (`@paradox/schema`) | MIT | Verified in `@paradox/schema` smoke tests under TS `6.0.2`. |
| **`react`** / **`react-dom`** | `19.3.1` | Studio UI framework | MIT | Verified with `@types/react@19.3.3`, `@types/react-dom@19.3.0`. |
| **`@xyflow/react`** | `13.0.3` | Topology canvas | MIT | MIT core only; never include xyflow Pro add-ons (separate Pro License). |
| **`zustand`** | `5.1.0` | Studio UI state | MIT | UI state only; simulation state isolated in Web Worker. |
| **`@tanstack/react-virtual`** | `3.14.29` | Event log virtualization | MIT | `minimumReleaseAgeExclude` entry logged in `pnpm-workspace.yaml`. |
| **`vite`** | `8.4.0` | Studio bundler / preview | MIT | Verified `v0.4.0` Rolldown split build (`sourcemap: false`, `12` dist files: `paradox-labs` `457.97 kB`, `xyflow-vendor` `284.67 kB`, `index` `269.20 kB`, `react-vendor` `218.23 kB`, `zod-vendor` `91.80 kB`, `paradox-engine` `58.56 kB`, `simulation.worker` `573.34 kB`, well within Cloudflare `25 MiB` ceiling). |
| **`@vitejs/plugin-react`** | `6.3.0` | Vite React integration | MIT | Peer-verified with Vite `8.4.0`. |
| **`vitest`** | `5.1.2` | Unit & integration tests | MIT | Verified `9/9` smoke tests passing. |
| **`@vitest/web-worker`** | `5.1.2` | Worker testing in Node | MIT | Verified Vite `?worker` module worker execution in `packages/studio/tests/worker-smoke.test.ts`. |
| **`@types/node`** | `26.6.11` | Root config TS types | MIT | Scoped strictly to root `vitest.config.ts`; excluded from `@paradox/core` (`"types": []`). |
| **`@playwright/test`** | `1.65.1` | Browser E2E tests | Apache-2.0 | Runtime-verified in Phase P1.7 (`playwright@1.65.1`, `playwright-core@1.65.1`, Chromium Headless Shell `159.0.8154.6` / r1255) against production `vite preview` + strict CSP. |

### Transitive License Audit Summary (`node_modules/.pnpm`, `2026-12-04`)
- **Runtime browser dependencies (`@paradox/*` transitive closure):** 100% Apache-2.0-compatible permissive licenses (`MIT` (`react`, `react-dom`, `scheduler`, `react-compiler-runtime`, `@xyflow/react`, `@xyflow/system`, `zod`, `zustand`, `@tanstack/react-virtual`, `@tanstack/virtual-core`, `classcat`), `ISC` (`d3-*`), and `BSD-3-Clause` (`d3-ease@3.0.2`)); zero external runtime deps inside `@paradox/core`, `trace`, `metrics`, `faults`, `resilience`, `components`, `protocols`, and `labs`. Zero external dependencies were added during `v0.4.0`. All required third-party attributions are preserved in [NOTICE](../NOTICE).
- **Build/dev-only tooling breakdown (`pnpm licenses list`):** `MIT` (`130`), `Apache-2.0` (`18`), `ISC` (`9`), `BSD-2-Clause` (`6`), `BSD-3-Clause` (`2`), `BlueOak-1.0.0` (`2`), plus two Vite build-time dev-only transitive packages: `lightningcss` / `lightningcss-darwin-x64` (`1.33.0`, `MPL-2.0`) and `caniuse-lite` (`1.0.30001829`, `CC-BY-4.0`). Neither `lightningcss` nor `caniuse-lite` ships in runtime application bundles.

---

## 2. Hosting & CI Cost Analysis (Zero Paid Infrastructure)

### CI Verification (`$0` Cost Guardrails)
- **Workflow:** [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, Chromium `pnpm test:e2e`, official Apache-2.0 `LICENSE` & `NOTICE` presence, `"license": "Apache-2.0"` + `"private": true` manifest checks, source-map absence, and secret scans using commit-SHA pinned GitHub Actions (`actions/checkout`, `actions/setup-node`, `pnpm/action-setup`), `permissions: { contents: read }`, concurrency cancellation, single-runner execution, and zero paid external services.

### Local Execution (`v0.1.0`)
- **Cost:** **$0**. Runs locally via Vite preview or static files with IndexedDB storage.

### Proposed Public Static Host: **Cloudflare Pages Free**
Verified terms & technical limits (`2026-11-29`):
- **Commercial Eligibility:** Cloudflare's Self-Serve Subscription Agreement **permits commercial static sites and startup/business applications** on the Free plan.
- **Cost & Quotas:** **$0/month**, unlimited static requests and static bandwidth, **500 builds/month** (1 concurrent build, 20-minute build timeout), up to **100 custom domains** with TLS.
- **Hard Technical Limits:**
  - **25 MiB max single asset file size** (PARADOX target JS/CSS chunks `< 2 MiB`).
  - **20,000 max files per deployment** (PARADOX static bundle ~10–30 files).
- **Mandatory `v0.1.0` Architecture Constraint:** Do **NOT** deploy Cloudflare Pages Functions or Cloudflare Workers backend endpoints in `v0.1.0` (Pages Functions invoke Workers Free limits of 100,000 req/day and 10 ms CPU time and contradict the local-first zero-backend preview specification). Use pure static assets + `_headers` file for strict HTTP CSP headers.

### Evaluated Alternative Hosts (Rejected for Preview)
| Provider | Commercial Use on Free Tier? | Limits / Reason Rejected |
| :--- | :--- | :--- |
| **Vercel (Hobby)** | **No** (personal/non-commercial only) | Prohibited by Vercel Fair Use / Terms for business or startup use (`Pro` costs $20/mo). |
| **GitHub Pages (Free)** | **No** (prohibited for commercial SaaS/businesses) | Terms disallow commercial business or startup product hosting. |
| **Netlify (Free Starter)** | Yes | Hard **300 credits/month** pool (15 credits/prod deploy, 20 credits/GB bandwidth) that **automatically pauses all sites** upon exhaustion. Cloudflare Pages Free offers unlimited static bandwidth without pause-risk. |

---

## 3. Public Bundle Security Reminder

Deploying static bundles to Cloudflare Pages makes every compiled JavaScript asset publicly downloadable and readable in browser DevTools. Production Vite builds keep `sourcemap: false` in [`packages/studio/vite.config.ts`](../packages/studio/vite.config.ts) so static hosting deploys compact production assets (`<= 25 MiB` file limits). All source code, comments, and reference labs must remain strictly free of credentials, internal endpoints, and proprietary secrets.
