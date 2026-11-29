# PARADOX — Architecture Decision Records & Open Questions

**Last Updated:** 2026-11-29  
This ledger explicitly separates **Confirmed Requirements & User Decisions**, **Architectural Recommendations**, **Explicit Assumptions**, and **Unresolved Decisions** requiring maintainer confirmation.

---

## 1. Confirmed Requirements & User Decisions

| ID | Decision | Source / Authority | Impact |
| :--- | :--- | :--- | :--- |
| **DEC-001** | **Version-driven development with SemVer & dedicated release branches** (`release/v0.0.1` .. `release/v0.5.0`); never commit directly to `main`; merge and tag only on approval. | User Directive (`2026-11-29`) | Enforces clean phase commits inside version branches and formal merge gates. |
| **DEC-002** | **`v0.0.1` is an internal documentation milestone** (internal tags `v0.0.1`, `docs-v1` post-merge; no public GitHub Release); `v0.1.0` is the first public technical preview. | User Directive (`2026-11-29`) | Keeps `release/v0.0.1` strictly free of code scaffolding and public releases. |
| **DEC-003** | **Private, unlicensed repository**: no OSS `LICENSE` file, `"private": true` workspaces, no payments, no paid infra, no GitHub Projects. | Master Spec §§5, 19 + User Directive (`2026-11-29`) | Third-party dependencies strictly restricted to permissive licenses (`MIT`, `Apache-2.0`, `ISC`, `BSD`). |
| **DEC-004** | **Provisional pinned toolchain**: `typescript@6.0.2`, `pnpm@12.24.0`, `eslint@10.11.0` (with documented `eslint@9.x` fallback if plugin peers require). Must be runtime-verified via clean install in `v0.1.0` Phase 1. | User Directive (`2026-11-29`) | Avoids TypeScript 7.0 `typescript-eslint` compiler-API incompatibility while keeping strict pnpm workspace isolation. |
| **DEC-005** | **Avoid TypeScript `baseUrl`**: Deprecated in TypeScript 6.0 with changed resolution behavior and removed in TypeScript 7.0. Use package `exports` and explicit `paths` / `types`. | User Directive + TS 6.0 Research (`2026-11-29`) | Prevents brittle module resolution and accidental Node/DOM `@types` leakage into `@paradox/core`. |
| **DEC-006** | **Protocol scope assigned by product version**: `v0.1.0` core 5 components + single-attempt client timeouts; `v0.2.0` checkpoints/branching; `v0.3.0` replication & consistency; `v0.4.0` message queues, retry/backoff, circuit breakers, rate limiting; `v0.5.0` coordination & consensus. | User Directive (`2026-11-29`) | Keeps `v0.1.0` focused and prevents speculative protocol dilution. |
| **DEC-007** | **Bidirectional network links with independent directional behavior** and `BOTH \| FORWARD \| REVERSE` directional fault targeting in `v0.1.0` schema/engine (Studio quick-fault UI defaults to `BOTH`). | User Directive (`2026-11-29`) | Enables faithful asymmetric delay, loss, and partition behavior cleanly from `v0.1.0`. |
| **DEC-008** | **Lock structural topology edits after simulation start until `RESET`**: Live fault injection remains enabled during `RUNNING`/`PAUSED` as recorded commands; branch-time topology mutations defer to `v0.2.0`. | User Directive (`2026-11-29`) | Preserves clean reproducibility in `v0.1.0` before checkpoint branching lands. |
| **DEC-009** | **Cloudflare Pages Free** selected as proposed static preview host ($0/mo, commercial static hosting allowed, zero Pages Functions / Workers backend / paid services in `v0.1.0`). | User Directive + ToS Check (`2026-11-29`) | Guarantees $0 infrastructure cost while remaining compliant with commercial open-core strategy. |
| **DEC-010** | **CSP as primary network isolation mechanism**, with Worker global network API restrictions (`fetch`, `XHR`, `WebSocket`, `EventSource`, `sendBeacon`) as defense in depth. | User Directive (`2026-11-29`) | Enforces browser-level guarantee of zero runtime simulation exfiltration. |
| **DEC-011** | **Deterministic simulation core**: Zero dependencies in `@paradox/core`, integer microsecond virtual clock (`SimTimeUs`), deterministic event ordering, seeded PRNG, and zero fabricated telemetry in Studio. | Master Spec §§3, 5, 7, 10 + User Approval | Core differentiator ensuring PARADOX is an engineering instrument, not an animation tool. |

---

## 2. Architectural Recommendations

| ID | Recommendation | Options Evaluated | Trade-offs & Rationale |
| :--- | :--- | :--- | :--- |
| **REC-001** | **64-bit IEEE-safe integer microseconds (`SimTimeUs`)** capped at `86_400_000_000 µs` (24 virtual hours) | (A) Float ms `number` <br> (B) `bigint` nanoseconds <br> (C) Safe-integer microseconds `number` | (A) drifts on `0.1 + 0.2`; (B) fails native `JSON.stringify` and adds GC pressure; (C) gives exact integer arithmetic well within `Number.MAX_SAFE_INTEGER` (~285 yrs) and serializes directly to JSON. |
| **REC-002** | **SFC32 PRNG seeded via SplitMix32** with per-component derived streams (`derivePrngStream`) | (A) Single shared `Mulberry32` <br> (B) `SFC32` + `SplitMix32` per-stream | (A) has only 32-bit state and perturbs unrelated components when one component's RNG call count changes; (B) gives 128-bit PractRand-verified state (`[a,b,c,d]`), pure 32-bit bitwise ops, and localized stream determinism. |
| **REC-003** | **Indexed binary min-heap (`Map<EventId, index>`)** ordering `(timestampUs, priority, seq)` | (A) Lazy tombstone `Set` <br> (B) Indexed min-heap | (A) leaks cancelled events inside heap array, skewing `maxPendingEvents` bounds under heavy timeout cancellations; (B) preserves exact `O(log N)` cancellation and strict bounded heap memory. |
| **REC-004** | **Same-timestamp chain guard (`maxSameTimestampEvents = 10_000`)** | (A) Wall-clock loop abort only <br> (B) Deterministic zero-time counter | (A) is nondeterministic across machines; (B) halts infinite zero-delay loops deterministically at the exact same `(virtualTimeUs, seq)` on every runtime. |
| **REC-005** | **Command anchoring tuple `(atTimeUs, afterSeq, commandSeq)`** for live faults | (A) Timestamp-only scheduling <br> (B) `(atTimeUs, afterSeq, commandSeq)` | (A) can interleave differently if multiple events share `atTimeUs`; (B) pins live paused/slice-boundary commands to the exact sequence boundary for 100% faithful replay. |
| **REC-006** | **CSS Custom Properties + CSS Modules** (instead of Tailwind CSS) for `v0.1.0` Studio | (A) Tailwind CSS v4 <br> (B) Pure CSS Custom Properties + Modules | (B) eliminates extra build/plugin dependencies (`tailwindcss`, `@tailwindcss/postcss`), avoids Vite CSS peer churn, and delivers exact graphite/charcoal engineering tokens. |
| **REC-007** | **Native typed IndexedDB wrapper** (instead of external IDB helper library) | (A) `idb` library <br> (B) Focused ~120-line typed wrapper | (B) minimizes external dependency footprint while cleanly handling transactions, `QuotaExceededError`, and `navigator.storage.estimate()`. |

---

## 3. Explicit Assumptions

- **ASM-001 (Local Runtime):** Developers and CI runners provide Node.js `>=22.12.0` (matches Vitest 5 minimum and ESLint 10 requirement of Node `>=24` when running ESLint 10 on local `v24.12.0`) and Corepack access to activate `pnpm@12.24.0` during `v0.1.0` Phase 1.
- **ASM-002 (Desktop-First Viewport):** Engineers primarily inspect topologies and trace tables at `>= 1280x800` desktop viewports, with usable responsive fallback down to `1024x768`.
- **ASM-003 (Offline Local Fonts / System Stack):** Studio avoids external CDN font requests (such as Google Fonts) to honor strict `connect-src 'none'` / offline operation, using high-legibility local monospace/sans stacks (`ui-monospace`, `SFMono-Regular`, `JetBrains Mono` local if installed, `Inter` / `system-ui`) unless self-hosted WOFF2 assets are bundled explicitly later.
- **ASM-004 (No Cross-Version Snapshot Compatibility):** `SimulationSnapshot` restores are strictly bound to matching `engineVersion` and `snapshotFormatVersion`; only declarative `ExperimentDefinition` JSON aims for versioned migration across releases.

---

## 4. Unresolved Decisions & Open Questions

| ID | Question | Options | Trade-offs | Recommended Default |
| :--- | :--- | :--- | :--- | :--- |
| **UQ-001** | **ESLint 10 vs ESLint 9 Fallback Confirmation** | (A) Target `eslint@10.11.0` in `v0.1.0` Phase 1 <br> (B) Target `eslint@9.x` directly | ESLint 10 dropped legacy configs and requires Node `>=24`; some React/Vitest ESLint plugins may still cap peers at `^9.0.0`. | Verify `eslint@10.11.0` peer compatibility cleanly during `v0.1.0` Phase 1 `pnpm install`; fall back to pinned `eslint@9.x` if any required React hook lint plugin blocks clean resolution. |
| **UQ-002** | **Trace Overflow Policy Default** | (A) Halt simulation cleanly at `maxTraceEvents` (`100_000`) <br> (B) Switch to bounded ring buffer flagging truncation | (A) preserves complete unbroken causal chain up to limit; (B) allows longer metric-only runs up to `maxSimulationEvents` (`1_000_000`) while losing earliest trace details. | Default to **(B) ring buffer for trace with explicit `traceTruncated: true` + `truncatedCount` UI badge**, configurable to strict halt (`haltOnTraceLimit: true`) in schema for audit/CI runs. |
| **UQ-003** | **Client Request Operation Mix in `v0.1.0`** | (A) Configurable `readRatio` (`0.0`–`1.0`) per Client <br> (B) Uniform abstract request type | Database explicitly models distinct `readLatencyMs` and `writeLatencyMs`; without `readRatio`, `writeLatencyMs` cannot be exercised organically. | Support **`readRatio`** (default `0.8` = 80% READ, 20% WRITE) on Client Workload Generator so Database read/write latency differences are observable in `v0.1.0`. |
| **UQ-004** | **Self-Hosted Monospace Font Assets vs System Stack** | (A) System monospace/sans font stack <br> (B) Bundle self-hosted open-font WOFF2 | System stack adds 0 KB and zero license file complexity; self-hosted WOFF2 guarantees identical cross-OS tabular numbers at ~150 KB bundle cost. | Start with **(A) system UI/monospace stack with `font-variant-numeric: tabular-nums`** in `v0.1.0`; re-evaluate self-hosted font bundling only if cross-platform metrics alignment needs it. |
| **UQ-005** | **Internal Git Tag Naming Post-`v0.0.1` Merge** | Apply both `v0.0.1` and `docs-v1` vs single tag | Confirmed by user (`2026-11-29`): apply internal Git tags `v0.0.1` and `docs-v1` only after approved review and merge to `main`, with zero public GitHub Release. | Resolved for execution upon post-review approval. |

---

## 5. Authoritative References (Verified `2026-11-29`)

1. **SFC32 & PractRand:** Chris Doty-Humphrey, *PractRand (Practically Random)* — SFC32 128-bit Small Fast Chaotic PRNG specification & statistical passing notes (verified `2026-11-29`).
2. **SplitMix Seeding:** Steele, Lea, & Flood, *Fast Splittable Pseudorandom Number Generators* (OOPSLA 2014) / SplitMix32 `fmix32` seed expansion pattern (verified `2026-11-29`).
3. **W3C Content Security Policy Level 3:** MDN & W3C CSP3 `worker-src`, `connect-src`, and `frame-ancestors` interaction rules (verified `2026-11-29`).
4. **WHATWG / MDN Storage Standard:** IndexedDB Storage Quota, `navigator.storage.estimate()`, `persist()`, `QuotaExceededError`, and Best-Effort LRU eviction behavior (verified `2026-11-29`).
5. **Toolchain & Hosting Docs:** npm & vendor release references for TypeScript 6.0 / 7.0 (`@typescript/typescript6`, `baseUrl` deprecation), Vite 8 (Rolldown), Vitest 5 (Node `>=22.12.0` & `vite` peer requirement), `@xyflow/react` 13.0.2 (MIT core vs Pro License), ESLint 10 (Node `>=24`), `pnpm` v12 / Corepack `0.34.5`, and Cloudflare Pages Free limits & Self-Serve Subscription terms (verified `2026-11-29`).
