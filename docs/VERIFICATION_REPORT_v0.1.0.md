# PARADOX `v0.1.0` — Release Verification & Security Audit Report

**Release Candidate Branch:** `release/v0.1.0`  
**Audit Date:** 2026-12-01  
**Target Scope:** `v0.1.0` — Genesis (Public Technical Preview, Phases P1.1–P1.7)

---

## 1. Automated Verification Summary

| Suite / Check | Command | Observed Outcome | Scope Covered |
| :--- | :--- | :--- | :--- |
| **Clean TypeScript Check** | `pnpm typecheck` | **Pass** | Root (`vitest.config.ts`, `playwright.config.ts`, `packages/studio/e2e/**/*.ts`), all 8 workspace packages (`typescript@6.0.2`, zero `baseUrl`), and isolated Worker `src/worker/tsconfig.json`. |
| **Static Linting & Rules** | `pnpm lint` | **Pass** (`0` errors, `0` warnings) | `eslint@10.16.0` + `typescript-eslint@8.74.0`; enforces no DOM/network/nondeterministic APIs inside core simulation packages + React Hooks/Refresh rules in Studio. |
| **Full Production Build** | `pnpm build` | **Pass** | All workspace `dist/` packages + Vite `8.4.0` client & ES module worker production build (`packages/studio/dist/`). |
| **Unit, Behavioral & Worker Tests** | `pnpm test` | **Pass (`23/23` files, `53/53` tests)** | Engine min-heap/PRNG/determinism/replay, causal trace store, irregular-interval utilization/latency metrics, directional link faults, schema security guards, component saturation/crash/recovery, 100k-event lab benchmark, Node vs `@vitest/web-worker` parity, IndexedDB/Zustand store locks, Worker RPC & watchdog abort. |
| **Browser E2E & Security Tests** | `pnpm test:e2e` | **Pass (`7/7` tests)** | Real Chromium Headless Shell (`159.0.8154.6` / r1255) against `vite preview` (`127.0.0.1:4173`) enforcing HTTP & `<meta>` CSP, including smooth node drag visibility regression test. |

---

## 2. Determinism & Cross-Runtime Parity Findings

1. **Three-Runtime Hash Equivalence:** Executed `LAB_HEALTHY_THREE_TIER` (`01-healthy-three-tier`) across:
   - Headless Node.js `SimulationEngine`
   - Vitest `@vitest/web-worker` (`worker-parity.test.ts` + `worker-simulation.test.ts`)
   - Live Chromium Web Worker (`packages/studio/e2e/studio.spec.ts`)
   All three produced the exact identical SHA-256 `canonicalStateHash`.
2. **Real-Time Pacing Independence:** Worker `2x` speed vs `MAX` speed produces identical `eventsProcessed` and `canonicalStateHash`.
3. **Directional Fault & Replay Determinism:** Live `REVERSE` link disconnect injects cleanly at recorded `(atTimeUs, afterSeq, commandSeq)` boundary and replays identically in fresh runs.

---

## 3. Security, CSP & Network Isolation Verification

1. **HTTP CSP Headers ([`_headers`](../packages/studio/public/_headers)) & Production `<meta>` Fallback ([`vite.config.ts`](../packages/studio/vite.config.ts)):**
   ```http
   Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';
   ```
2. **CSP E2E Finding & Fix (`script-src:eval`):** Initial Playwright CSP listener caught two `securitypolicyviolation` (`script-src:eval`) reports from Zod v4 JIT compiler detection (`new Function("")`) inside both main and worker bundles. Setting `z.config({ jitless: true })` in `@paradox/schema` eliminated both probes completely — subsequent Chromium E2E confirmed **zero `securitypolicyviolation` events**, **zero outbound non-origin network requests**, and **zero console/page errors**.
3. **Worker Defense-in-Depth:** `network-lockdown.ts` shadows `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, and `navigator.sendBeacon` inside simulation workers (verified via `PING` lockdown test in `@vitest/web-worker`).
4. **Private Repository & Bundle Discipline:** All workspace packages remain `"private": true`, unlicensed (`MIT`/`Apache-2.0`/`ISC`/`BSD` dependencies only; Playwright `1.65.1` verified `Apache-2.0`), with zero secrets or internal endpoints shipped in source or labs.

---

## 4. Cloudflare Pages Free Packaging & Asset Limits Audit

| Limit | Cloudflare Pages Free Ceiling | Observed Studio `dist/` | Status |
| :--- | :--- | :--- | :--- |
| Max files per deployment | `20,000` files | **`7` files** | **Pass** |
| Max single asset file size | `25 MiB` | Largest JS chunk: `724.87 kB` (`221.29 kB` gzip); source map: `~2.8 MiB`; worker JS: `195.61 kB`; CSS: `31.17 kB`; `_headers`: `399 B`; `index.html`: `832 B` | **Pass** |
| Functions / Backend endpoints | Prohibited in `v0.1.0` | **0 Functions / 0 backend endpoints** (pure static + `_headers`) | **Pass** |

---

## 5. Release Gate Status

- Phases `P1.1` through `P1.7` on `release/v0.1.0` meet every engineering, determinism, UI usability (`1440x900` and `1024x768`, keyboard shortcuts, native `<dialog>` accessibility), security, and static hosting acceptance criterion.
- **Pending Maintainer Decision:** Explicit review and approval before merging `release/v0.1.0` into `main` or tagging `v0.1.0` (`AGENTS.md` §2).
