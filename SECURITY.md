# Security Policy — PARADOX

**Status:** Private, unlicensed pre-public-release repository (`XypherCore/paradox`).

## Reporting Security Issues

Before public open-source release:

1. **Private repository testers and maintainers:** Report suspected vulnerabilities, determinism breaks that violate snapshot/digest integrity verification, CSP bypasses, or accidental secret exposures privately through your designated XypherCore engineering maintainer channel or private repository security advisory. Do **not** open public issues or commit proof-of-concept secrets.
2. **Never include secrets in reports or fixtures:** Never attach real production credentials, internal hostnames, tokens, or proprietary architectures in issue descriptions, test fixtures, `.json` bundles, or pull requests.

## Security & Isolation Controls

PARADOX runs simulations **100% locally in the browser** (`Web Worker` + `IndexedDB`) with zero backend APIs:

- **Strict CSP:** Production Studio builds enforce `connect-src 'none'`, `script-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, and `frame-ancestors 'none'` in [`packages/studio/public/_headers`](./packages/studio/public/_headers) (and `<meta http-equiv="Content-Security-Policy">` fallback).
- **Worker Network Lockdown:** Before hydrating `@paradox/core`, [`packages/studio/src/worker/simulation.worker.ts`](./packages/studio/src/worker/simulation.worker.ts) shadows browser network APIs (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`) as defense-in-depth.
- **Safe Untrusted JSON Parsing:** Experiment v1 (`<= 2 MiB`) and Workspace Bundle v2 (`<= 16 MiB`) imports block prototype pollution keys (`__proto__`, `constructor`, `prototype`), enforce `maxJsonDepth = 32`, validate against Zod `strictObject` schemas (`z.config({ jitless: true })`), and verify SHA-256 integrity digests before snapshot/segment restoration.
- **No Dynamic Code Execution:** `eval`, `new Function`, and unsafe HTML injection are disallowed across the codebase.
- **Public Bundle Awareness:** Static hosting serves compiled JS chunks in the browser even while source remains private. Production builds enforce `sourcemap: false` and disallow embedding credentials or internal endpoints.

For full architectural details, bounds, and threat matrices, see [docs/SECURITY.md](./docs/SECURITY.md).
