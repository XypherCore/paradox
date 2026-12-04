# Security Policy — PARADOX

**Status:** Public Open-Source Repository (`XypherCore/paradox` · Licensed under [Apache License 2.0](./LICENSE), Copyright 2026 XypherCore).

## Reporting Security Issues

1. **Private Vulnerability Disclosure:** Report suspected vulnerabilities, determinism breaks that violate snapshot/digest integrity verification, CSP bypasses, or accidental credential exposures via GitHub Private Vulnerability Reporting / Security Advisories on `XypherCore/paradox` or through your designated XypherCore maintainer contact before public disclosure.
2. **Never include secrets in reports or fixtures:** Never attach real production credentials, internal hostnames, tokens, or confidential user data in issue descriptions, test fixtures, `.json` bundles, or pull requests.

## Security & Isolation Controls

PARADOX runs simulations **100% locally in the browser** (`Web Worker` + `IndexedDB`) with zero backend APIs:

- **Strict CSP:** Production Studio builds enforce `connect-src 'none'`, `script-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `form-action 'none'`, and `frame-ancestors 'none'` in [`packages/studio/public/_headers`](./packages/studio/public/_headers) (and `<meta http-equiv="Content-Security-Policy">` fallback).
- **Worker Network Lockdown:** Before hydrating `@paradox/core`, [`packages/studio/src/worker/simulation.worker.ts`](./packages/studio/src/worker/simulation.worker.ts) shadows browser network APIs (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`) as defense-in-depth.
- **Safe Untrusted JSON Parsing:** Experiment v1 (`<= 2 MiB`) and Workspace Bundle v2 (`<= 16 MiB`) imports block prototype pollution keys (`__proto__`, `constructor`, `prototype`), enforce `maxJsonDepth = 32`, validate against Zod `strictObject` schemas (`z.config({ jitless: true })`), and verify SHA-256 integrity digests before snapshot/segment restoration.
- **No Dynamic Code Execution:** `eval`, `new Function`, and unsafe HTML injection are disallowed across the codebase.
- **Static Bundle Hygiene:** Production Vite builds enforce `sourcemap: false` and disallow embedding credentials or internal endpoints in bundles or reference labs.

For full architectural details, bounds, and threat matrices, see [docs/SECURITY.md](./docs/SECURITY.md).
