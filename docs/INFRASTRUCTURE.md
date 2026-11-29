# PARADOX — Infrastructure, Toolchain, Dependencies & Hosting Analysis

**Last Updated:** 2026-11-29  
**Verification Basis:** Documentation & npm registry metadata surveyed `2026-11-29`. **Runtime compatibility is NOT verified until `v0.1.0` Phase P1.1 executes clean install, typecheck, lint, build, and tests.**

---

## 1. Provisional Pinned Toolchain & Dependency Baseline

All versions below are **provisional pinned baselines** (exact semver, zero `^` or `~`). No third-party dependency may introduce copyleft (`GPL`/`AGPL`) or paid/Pro licensing.

| Package | Provisional Pinned Version | Role | License | Compatibility & Technical Notes (Verified `2026-11-29`) |
| :--- | :--- | :--- | :--- | :--- |
| **Node.js** | `>=22.12.0` (`24.12.0` local) | Runtime / tooling | MIT | Satisfies Vitest 5 (`>=22.12.0`) and ESLint 10 (`>=24` / `22.13` / `20.19`). Includes Corepack `0.34.5`. |
| **`pnpm`** | `12.24.0` | Monorepo package manager | MIT | Pinned via root `"packageManager": "pnpm@12.24.0"`. Strict workspace isolation prevents phantom imports. |
| **`typescript`** | `6.0.2` | Language & compiler | Apache-2.0 | **Avoid `baseUrl`** (deprecated in TS 6.0 with changed resolution behavior; removed in TS 7.0). Use explicit `"types"` arrays. TS 7.0 (`7.0.2` Go-native) deferred because it drops Node Compiler API required by `typescript-eslint`. |
| **`eslint`** | `10.11.0` *(fallback: `9.x`)* | Static linting | MIT | ESLint 10 uses flat config (`eslint.config.mjs`) exclusively. Requires Node `>=24` (matches local `24.12.0`). **Documented fallback:** pin `eslint@9.x` if React/Vitest ESLint plugins block clean peer resolution in Phase P1.1. |
| **`typescript-eslint`** | `8.71.2` | TS ESLint integration | MIT | Supports ESLint `8.57/9/10` and TypeScript `<6.1.0` (compatible with `6.0.2`). |
| **`zod`** | `4.6.7` | Schema validation (`@paradox/schema`) | MIT | Requires TS `>=5.5`. Zero external dependencies; clean structured validation error paths. |
| **`react`** / **`react-dom`** | `19.3.1` | Studio UI framework | MIT | Compatible with `@xyflow/react@13.0.2` and `@tanstack/react-virtual@3.14.28`. |
| **`@xyflow/react`** | `13.0.2` | Topology canvas | MIT | Full React 19 support. **Strict boundary:** use MIT core only; never include xyflow Pro examples/add-ons (separate Pro License). |
| **`zustand`** | `5.1.0` | Studio UI state | MIT | Minimal React state store; simulation state remains isolated in Web Worker. |
| **`@tanstack/react-virtual`** | `3.14.28` | Event log virtualization | MIT | Prevents DOM stalls for 50k–100k trace rows. |
| **`vite`** | `8.4.0` | Studio bundler / preview | MIT | Rolldown-based bundler. Supports `?worker` module workers; required as explicit peer dependency by Vitest 5. |
| **`@vitejs/plugin-react`** | `6.3.0` | Vite React integration | MIT | Fast Refresh + automatic JSX runtime. |
| **`vitest`** | `5.1.2` | Unit & integration tests | MIT | Requires Node `>=22.12.0` and `vite` peer dependency. |
| **`@vitest/web-worker`** | `5.1.1` | Worker testing in Node | MIT | Executes Vite `?worker` modules inside Vitest Node tests for fast CI parity checks. |
| **`playwright`** | `1.65.1` | Browser E2E tests | Apache-2.0 | Verifies real Chromium Web Workers, IndexedDB persistence, and zero outbound network requests. |

---

## 2. Hosting & Cost Analysis (Zero Paid Infrastructure)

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
| **GitHub Pages (Free)** | **No** (prohibited for commercial SaaS/businesses) | Terms disallow commercial business hosting; free tier also requires public repositories (violates private repo rule). |
| **Netlify (Free Starter)** | Yes | Hard **300 credits/month** pool (15 credits/prod deploy, 20 credits/GB bandwidth) that **automatically pauses all sites** upon exhaustion. Cloudflare Pages Free offers unlimited static bandwidth without pause-risk. |

---

## 3. Public Bundle Security Reminder

Deploying static bundles to Cloudflare Pages makes every compiled JavaScript asset publicly downloadable and readable in browser DevTools, regardless of the GitHub repository remaining private. All source code, comments, and reference labs must remain strictly free of credentials, internal endpoints, and proprietary secrets.
