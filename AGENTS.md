# AGENTS.md — Persistent Engineering Instructions for PARADOX

This file defines mandatory rules for AI engineering agents (including AGY) working in the **PARADOX** repository (`XypherCore/paradox`).

## 1. Product Authority & Scope Discipline

- **Authoritative specification**: The PARADOX Master Product Specification v1.0, together with [docs/PRODUCT.md](./docs/PRODUCT.md), [docs/RELEASES.md](./docs/RELEASES.md), and [docs/DECISIONS.md](./docs/DECISIONS.md), governs all technical decisions.
- **No silent scope expansion**: Do not add cloud databases, authentication, backend APIs, payments, AI integrations, GitHub Projects, or unapproved features.
- **Version-bounded delivery**: Implement only deliverables assigned to the active product version branch. Protocol boundaries are strictly enforced:
  - `v0.1.0`: 5 core components (`Client`, `LoadBalancer`, `ApplicationServer`, `Database`, `BidirectionalNetworkLink`), core fault injection (`BOTH | FORWARD | REVERSE`), single-attempt client requests with timeouts, observability, local persistence, Studio UI, and reference labs.
  - `v0.2.0`: Checkpoints, full state restoration, experiment branching, explicit branch mutations, comparison.
  - `v0.3.0`: Replication and consistency models.
  - `v0.4.0`: Message queue infrastructure, retry/backoff policies, circuit breakers, rate limiting, and advanced faults.
  - `v0.5.0`: Distributed coordination and verifiable consensus algorithms.

## 2. Version-Driven Branch & Merge Policy

- **Never modify `main` directly.**
- All work must happen on the designated version branch (`release/vX.Y.Z`) using clean, reviewable per-phase commits (or approved temporary subordinate branches merged back into `release/vX.Y.Z`).
- Do **not** merge any `release/*` branch into `main`, create Git tags, or publish GitHub Releases without explicit user review and approval.
- After approved `v0.0.1` review and merge to `main`, internal Git tags (`v0.0.1`, `docs-v1`) may be applied only on explicit authorization; never create a public GitHub Release for `v0.0.1`.

## 3. Licensing, Security & Privacy Guardrails

- **Apache License 2.0 (`LICENSE` & `NOTICE`):** PARADOX (`XypherCore/paradox`, Copyright 2026 XypherCore) is licensed under the Apache License, Version 2.0 ([LICENSE](./LICENSE), [NOTICE](./NOTICE)). Keep `"license": "Apache-2.0"` across root and all workspace `package.json` manifests, preserve third-party attribution notices in [NOTICE](./NOTICE), keep `"private": true` / do not publish packages to npm or modify existing release tags without explicit maintainer authorization, and do not modify the official Apache 2.0 text in `LICENSE`.
- **Permissive dependency gate**: Every third-party dependency must use a verified permissive license (`MIT`, `Apache-2.0`, `ISC`, or `BSD`), be pinned to an exact version (no `^` or `~`), and be justified in [docs/INFRASTRUCTURE.md](./docs/INFRASTRUCTURE.md) and [NOTICE](./NOTICE).
- **Zero fabricated claims**: Never describe npm registry metadata or web searches as verified runtime compatibility. Runtime compatibility is established **only** by actual clean install, typecheck, lint, build, and test execution (starting in `v0.1.0` Phase 1).
- **Public bundle awareness**: Both this open-source repository and static browser deployments expose inspectable code. Never embed secrets, credentials, internal endpoints, or sensitive customer configuration in source code or reference labs.
- **Strict simulation isolation**: Simulation workers must run offline (`connect-src 'none'` CSP primary control + Worker network API restriction defense in depth) and never execute imported JSON/user code.

## 4. Non-Negotiable Engineering Invariants

1. **Engine-first separation**: `@paradox/core` must remain framework-independent with zero UI/DOM/Node/network dependencies.
2. **Deterministic execution**: Integer microseconds (`SimTimeUs`), deterministic `(timestampUs, priority, seq)` event ordering, seeded `SFC32` PRNG with serializable state, deterministic zero-time cycle guard (`maxSameTimestampEvents`), and recorded `(atTimeUs, afterSeq, commandSeq)` external commands.
3. **Never fabricate telemetry**: Every Studio visualization, active edge packet indicator, health badge, causal link, and chart point must derive exclusively from recorded simulation state or events.
4. **Honest termination vs safety abort**: Clearly separate deterministic termination (`COMPLETED_BY_CONDITION`) from nondeterministic wall-clock/user cancellation (`ABORTED_NON_DETERMINISTIC`).
5. **TypeScript discipline**: Follow [CONTRIBUTING.md](./CONTRIBUTING.md) (`typescript@6.0.2` baseline, no `baseUrl`, explicit `types` arrays, `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`).

## 5. Mandatory Phase & Session Hygiene

- At the start of any session, read [docs/PROGRESS.md](./docs/PROGRESS.md) and [docs/DECISIONS.md](./docs/DECISIONS.md).
- Update [docs/PROGRESS.md](./docs/PROGRESS.md) and [CHANGELOG.md](./CHANGELOG.md) as phases complete.
- Every implementation phase must conclude with passing automated checks, updated docs, reviewable git commits, documented known limitations, and an explicit summary of any specification deviations.
