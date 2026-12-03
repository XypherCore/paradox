# PARADOX — Security & Resource Safety Specification

**Last Updated:** 2026-12-03

---

## 1. Threat Model & Core Security Guarantees

PARADOX runs client-side on untrusted experiment JSON files. Its primary threats are:
1. Arbitrary code execution or prototype pollution via imported JSON files.
2. Unauthorized data exfiltration or unexpected network requests during simulation runs.
3. Browser tab denial-of-service (OOM, infinite loops, UI freeze) caused by pathological topologies or zero-time event cycles.
4. Misunderstanding public static bundle visibility or accidentally entering confidential production secrets.

---

## 2. Network Isolation Architecture (CSP Primary + Worker Defense in Depth)

### Legitimate Static Asset Loading vs. Prohibited Simulation Network Activity
PARADOX strictly distinguishes:
- **Legitimate App Hydration:** The browser fetching static application HTML, compiled Vite JS/CSS chunks, and the static simulation worker script from `'self'` origin.
- **Prohibited Runtime / Simulation Network Activity:** Any `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`, external font/CDN load, user-supplied URL fetch, or hidden telemetry emitted during application runtime or simulation execution.

### Primary Isolation Mechanism: Content Security Policy (CSP)
Production builds enforce strict W3C CSP Level 3 headers (deployed via Cloudflare Pages `_headers`, plus `<meta http-equiv="Content-Security-Policy">` fallback for non-HTTP-header contexts—noting that browsers enforce `frame-ancestors` strictly via HTTP response headers rather than `<meta>` tags):

```http
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';
```

*Note on local development only:* Vite HMR development mode requires local dev-server WebSocket (`connect-src 'self' ws://localhost:* http://localhost:*`) strictly in dev mode, whereas **production builds and Playwright E2E security verification run with `connect-src 'none'`**.

### Defense in Depth: Web Worker API Lockdown
Before initializing `@paradox/core` inside `simulation.worker.ts`, bootstrap code shadows/disables network interfaces (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`) on `globalThis` so any unexpected call fails deterministically even if an execution environment lacks strict CSP headers.

---

## 3. Input Validation & Safe Parsing

- **Zero Dynamic Code Execution:** Never use `eval()`, `new Function()`, `setTimeout(string)`, `z.config({ jitless: true })` disabled probes, or `innerHTML` with unescaped experiment metadata.
- **Bounded Payload Ceilings:** Reject Experiment v1 JSON exceeding **`2 MiB` (`2_097_152` bytes)** and Workspace Bundle v2 JSON exceeding **`16 MiB` (`16_777_216` bytes)** prior to `JSON.parse`.
- **Prototype Pollution Guard:** Recursively reject keys `__proto__`, `constructor`, and `prototype` up to `maxJsonDepth = 32` via `assertSafeJsonStructure`.
- **Snapshot & Segment Integrity Verification:** Verify SHA-256 `snapshotDigest` and `segmentDigest` on bundle import and IndexedDB workspace load (`SNAPSHOT_INTEGRITY_FAILED` / `INVALID_STATE` on tampering).
- **Version Gate (`v0.3.0`):** Accept schema `"1.0.0"` and `"1.1.0"` only (explicitly enforcing `"1.1.0"` and `>=0.3.0` engine range for replication models; incompatible persisted workspaces stay intact in IndexedDB without silent erasure).
- **Primary Vulnerability Disclosure:** See root [`SECURITY.md`](../SECURITY.md) for pre-public-release vulnerability reporting and bundle hygiene rules.

---

## 4. Concrete Resource Bounds & Denial-of-Service Protection

| Resource | Ceiling | Protection Mechanism |
| :--- | :--- | :--- |
| Import JSON Size | `2 MiB` (Experiment v1) / `16 MiB` (Workspace Bundle v2) | Checked prior to parsing (`safeParseExperimentJson`). |
| Topology Size | `32` nodes, `64` links default (`64` nodes, `128` links max configurable) | `DEFAULT_RESOURCE_LIMITS` / `HARD_RESOURCE_CEILINGS` validator rejection. |
| Checkpoints & Branches | `100` checkpoints (`maxAuto = 20`/branch), `16` default / `32` hard branches/experiment, `4 MiB` warning / `8 MiB` hard max per snapshot | `CheckpointManager` FIFO unpinned eviction + `BranchManager` hard caps. |
| Event Heap | `50_000` default / `100_000` hard max pending events | Indexed min-heap check (`RESOURCE_LIMIT_EXCEEDED`). |
| Same-Timestamp Chain | `10_000` consecutive events at identical `virtualTimeUs` | Deterministic `ZERO_TIME_CYCLE_LIMIT_EXCEEDED` halt. |
| Total Simulation Events | `250_000` default / `1_000_000` hard max | Deterministic `RESOURCE_LIMIT_EXCEEDED` halt. |
| Component Queue Depth | `1_000` default / `10_000` hard max items/node | Bounded FIFO queue + schema validation ceiling. |
| Trace Buffer | `50_000` default / `100_000` hard max events | Bounded buffer/segments + explicit `traceTruncated` indicator. |
| Worker CPU Slice | `8 ms` per slice (execution & comparison) + watchdog abort | Yields cleanly for Pause/Cancel; watchdog kills hung worker and recreates fresh instance. |

---

## 5. Privacy, Telemetry & Public Bundle Disclosure Risk

- **Zero Telemetry / Zero Auth / Zero Payments:** `v0.1.0` collects zero analytics, zero PII, zero cookies, and makes zero backend API calls.
- **Private Repository vs. Publicly Deployed Browser Bundles:** Keeping the source repository private on GitHub does **NOT** hide client-side code once static bundles are deployed publicly (e.g., to Cloudflare Pages). Anyone loading PARADOX Studio in a browser can inspect and de-minify downloaded JavaScript bundles. Therefore:
  - **Never** embed proprietary secrets, API keys, internal XypherCore hostnames, or confidential customer data in source files, comments, or reference labs.
  - Display clear in-app warnings advising users **never** to enter confidential production architecture details or credentials into PARADOX Studio or exported JSON files.
