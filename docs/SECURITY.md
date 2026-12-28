# PARADOX — Security & Resource Safety Specification

**Last Updated:** 2026-12-29  
**Applies To:** PARADOX `v0.8.0` — Hardening (`release/v0.8.0`; built on `v0.7.0` @ `6812215`)  
**Companion Docs:** [THREAT_MODEL.md](./THREAT_MODEL.md) · [HARDENING_SPEC.md](./HARDENING_SPEC.md) · [FUZZING_METHODOLOGY.md](./FUZZING_METHODOLOGY.md) · [SECURITY.md](../SECURITY.md)

---

## 1. Execution Model & Threat Boundaries

PARADOX executes simulations locally across **two** host planes:
1. **Browser Studio (`@paradox/studio`):** Static client bundle, isolated ES module Web Worker (`simulation.worker.ts`), and origin-scoped IndexedDB `v3`.
2. **Headless Node.js (`@paradox/sdk`, `@paradox/cli`):** Programmatic ES2022 library and local subprocess CLI with bounded streaming IO and atomic file replacement.

Threats are strictly separated between **untrusted declarative inputs** (in scope) and **arbitrary malicious code running inside the same Node.js process or browser origin** (out of scope — no sandbox claimed against compromised OS, browser, runtime, or hostile JS `Proxy` traps).

> **Integrity Consistency ≠ Authenticity:** SHA-256 digests (`snapshotDigest`, `segmentDigest`, `configDigest`, `recordedCommandsDigest`, `traceDigest`, `batchDigest`) check internal consistency only, not author authenticity. Correctly hashed but semantically invalid snapshots or bundles are still rejected.

---

## 2. Browser Network Isolation (CSP Primary + Worker Defense in Depth)

- **HTTP Header Policy (`packages/studio/public/_headers` + Vite preview):**
  ```http
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';
  ```
- **Build-Time `<meta>` Fallback:** `productionCspMetaPlugin()` in [`packages/studio/vite.config.ts`](../packages/studio/vite.config.ts) injects the `<meta http-equiv="Content-Security-Policy">` tag (excluding `frame-ancestors`, which browsers enforce strictly via HTTP headers) into `packages/studio/dist/index.html`.
- **Defense in Depth:** [`packages/studio/src/worker/network-lockdown.ts`](../packages/studio/src/worker/network-lockdown.ts) shadows `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, and `navigator.sendBeacon` before hydrating `@paradox/core`.
- **Zero Dynamic Code:** Zero `eval`, `new Function`, string `setTimeout`, or `innerHTML`; Zod v4 uses `z.config({ jitless: true })` in both `@paradox/schema` and `@paradox/branching`.

---

## 3. Input Validation, Serialization & CLI/SDK Safety

- **Declarative Schemas:** `"1.0.0"`–`"1.3.0"` accepted (`>=0.1.0 <0.9.0`, with legacy compatibility rungs `"v0.1.0"`–`"v0.7.0"`). No schema `"1.4.0"` exists in `v0.8.0`.
- **Payload Caps:** `2 MiB` (`2_097_152 B`) experiment/reproducibility artifact; `16 MiB` (`16_777_216 B`) `WorkspaceBundleV2`; `1 MiB` batch spec.
- **Structural Sanitization:** `MAX_JSON_DEPTH = 32`, recursive rejection of `__proto__`, `constructor`, `prototype`, non-finite numbers, circular references, and unsupported non-JSON types.
- **SDK Isolation:** Private `#` encapsulation, defensive ingress/egress cloning, single-flight async operation guards (`OPERATION_IN_PROGRESS`), cooperative slicing, and `FAILED_INTERNAL` separation from deterministic limit halts.
- **CLI Security (`P8.4` Hardening Targets):** Exit-code precedence `5 > 1 > 4 > 3 > 2 > 0`; strict JSON `stdout` isolation; streaming chunk byte-limit enforcement; regular-file input checks; strict UTF-8 rejection (`INVALID_INPUT_OR_COMPATIBILITY`, exit `5`, per `UQ-042`); symlink output target rejection (`UQ-041`); `0o600` temp files with cleanup & atomic rename; explicit disclosure of residual POSIX TOCTOU (`R-04`) and atomic visibility vs filesystem durability.

---

## 4. Concrete Resource Bounds

| Resource | Default / Hard Ceiling | Enforcement Mechanism |
| :--- | :--- | :--- |
| Import JSON Size | `2 MiB` exp/artifact · `16 MiB` bundle · `1 MiB` batch | Pre-parse UTF-8 & streaming byte checks |
| JSON Nesting Depth | `32` | `assertSafeParsedJson`, `deepCloneJson`, `canonicalStringify` (`P8.1`) |
| Topology Size | `32` nodes / `64` links default (`64` / `128` hard) | Validator + `HARD_RESOURCE_CEILINGS` |
| Event Heap & Total Events | `50k` / `100k` pending · `250k` / `1M` total | `RESOURCE_LIMIT_EXCEEDED` deterministic halt |
| Same-Timestamp Chain | `10,000` events | `ZERO_TIME_CYCLE_LIMIT_EXCEEDED` deterministic halt |
| Component Queue & Trace Buffer | `1k` / `10k` queue · `50k` / `100k` trace events | Bounded FIFO + `RING_BUFFER` (`traceTruncated`) or `HALT_ON_LIMIT` |
| Checkpoints & Branches | `100` ckpts (`maxAuto = 20`/branch) · `16` / `32` branches | FIFO unpinned eviction + `BranchManager` hard caps |
| Consensus Ceilings | `{3,5,7}` odd clusters · `<= 4` clusters · `2 MiB` snapshot cap | `CONSENSUS_SPEC.md` §7.2 + runtime snapshot budget |
| Batch Sweeps | `concurrency: 1` · `<= 4` axes · `<= 128` runs · `<= 10M` events · `8/16 MiB` report cutoffs | Pre-execution Cartesian guard + progressive cutoff |
| Worker CPU Slice | `8 ms` target slice + command timeout + heartbeat watchdog | Yielding + hard `terminate()` recovery |

---

## 5. Supply Chain, Privacy & Historical Vulnerability Notes

- **Dependencies:** `13` workspace packages (`10` zero-external-dep), exact pinned versions, `--frozen-lockfile`, `"private": true` on all `14` source manifests, `sourcemap: false` on Studio production builds, `0` npm packages published.
- **CI Controls:** SHA-pinned GitHub Actions (`permissions: contents: read`, `persist-credentials: false`), `verify` + `deep-validation` (including `main` pushes per `H-01` & `UQ-044`), license/pin/zero-ext-dep/secret checks. Local SBOM (`sbom.cdx.json`) and `SHA256SUMS.txt` (`P8.4`) are unsigned local inventory/checksums — **not** signed SLSA Level 3 provenance.
- **Historical `D-15` Notice (`UQ-045`):** Fixed before `v0.7.0` shipped (`1fbcf67`); historical releases `v0.5.0`–`v0.6.1` were affected. Upgrade to `>= v0.7.0`.
- **Static Bundle Visibility:** Public repositories and static deployments expose compiled JavaScript; never put credentials, tokens, or internal endpoints into code, fixtures, labs, or exported JSON.
