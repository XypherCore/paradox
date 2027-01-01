# Security Policy — PARADOX

**Status:** Public Open-Source Repository (`XypherCore/paradox` · Licensed under [Apache License 2.0](./LICENSE), Copyright 2026 XypherCore)  
**Last Updated:** 2026-12-29

---

## 1. Supported Versions

PARADOX is pre-`1.0.0` (see [docs/STABILITY_POLICY.md](./docs/STABILITY_POLICY.md) — `Draft — Pre-1.0.0`). Security and correctness fixes land on the active development branch targeting the latest minor release:

| Version | Status | Notes |
| :--- | :---: | :--- |
| **`v0.8.0` (`release/v0.8.0`)** | Active Hardening | Current development branch (not yet released). |
| **`v0.7.0`** | **Supported Published Baseline** | Includes `D-15` Raft election durable-log fix (`1fbcf67`), `D-14c` standard UTF-8 `U+FFFD` hashing, `D-11` metrics honesty, `D-12e`, and `M-01`–`M-07`. |
| **`v0.5.0`–`v0.6.1`** | Unsupported (Historical) | **Affected by `D-15`** (Raft `startElection()` / `RequestVote` could observe unpersisted `volatileLog` during in-flight disk writes under clock skew); upgrade to `>= v0.7.0`. |
| **`v0.1.0`–`v0.4.0`** | Unsupported (Historical) | Superseded; pre-`v0.3.1` IndexedDB `v2` had cross-experiment key collisions. |

*(No formal response-time SLA is promised for this volunteer/pre-`1.0.0` open-source project.)*

---

## 2. Reporting Security Issues

1. **Private Vulnerability Disclosure:** Report suspected vulnerabilities, validation/integrity bypasses, CSP bypasses, CLI filesystem hazards, or credential exposures via **GitHub Private Vulnerability Reporting / Security Advisories** on `XypherCore/paradox` (or a designated XypherCore maintainer contact) prior to public disclosure.
2. **Helpful Details:** Include PARADOX version/commit SHA, interface (`Studio`, `SDK`, `CLI`, or `validation/`), minimal declarative JSON reproduction (synthetic only), and expected vs observed behavior.
3. **Never Include Secrets:** Never attach real production credentials, API keys, internal hostnames, tokens, or confidential user data to reports, fixtures, `.json` bundles, or pull requests.

---

## 3. Security Scope & Controls

PARADOX runs **100% locally** (Browser Studio + Web Worker + IndexedDB `v3`, or local Node.js SDK/CLI) with zero backend APIs, zero auth, zero payments, and zero telemetry:

- **Primary Browser Isolation:** Strict CSP (`connect-src 'none'`, `script-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, `frame-ancestors 'none'`) delivered via HTTP headers ([`packages/studio/public/_headers`](./packages/studio/public/_headers)) **and** Vite build-injected `<meta http-equiv="Content-Security-Policy">` ([`packages/studio/vite.config.ts`](./packages/studio/vite.config.ts)), plus defense-in-depth Worker network API shadowing.
- **Safe Untrusted JSON Parsing:** Size caps (`2 MiB` experiment/artifact, `16 MiB` workspace bundle, `1 MiB` batch spec), `MAX_JSON_DEPTH = 32`, prototype-pollution key rejection, `z.config({ jitless: true })` Zod `strictObject` validation, and SHA-256 integrity checks paired with full semantic validation (**hashes verify consistency, not authenticity**).
- **Zero Dynamic Code Execution:** No `eval`, `new Function`, or unsafe HTML injection across `packages/`, `scripts/`, or `validation/`.
- **Supply Chain:** `13` workspace packages (`10` zero-external-dep), exact pinned versions, frozen lockfile, `"private": true` source manifests, SHA-pinned GitHub Actions (`permissions: contents: read`), and `sourcemap: false` production builds.
- **Out of Scope:** Compromised OS/browser/Node.js runtimes, malicious same-process JS / hostile `Proxy` objects, and arbitrary executable plugin sandboxing.

For the complete threat model and resource ceilings, see [docs/THREAT_MODEL.md](./docs/THREAT_MODEL.md) and [docs/SECURITY.md](./docs/SECURITY.md).
