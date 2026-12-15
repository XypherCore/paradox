# PARADOX

**Last Updated:** 2026-12-15  
**PARADOX — Engineered by XypherCore**

A deterministic, interactive distributed systems simulation laboratory for modeling virtual infrastructure, injecting controlled faults, inspecting causal execution traces, checkpointing/forking counterfactual timelines, simulating primary-replica replication & consistency guarantees, modeling bounded message queues, retries, circuit breakers, token-bucket rate limiters, clock skew & disk faults, verifying fixed-membership Ongaro/Ousterhout Raft consensus, reproducing experiments, running headless CI batches/assertions via TypeScript SDK & CLI, and comparing architectural behavior.

> **Repository Status:** `v0.1.0` (`3d284eb`), `v0.2.0` (`497bac3`), `v0.3.0` (`97a42c0`), Apache-2.0 open-source adoption (`7e1168f`), `v0.3.1` IndexedDB `v3` persistence patch (`8174797`), `v0.4.0` — Resilience (`5652f7e`), and **`v0.5.0` — Consensus** (`f4e4885`) are merged and tagged on `main`. Engineering for **`release/v0.6.0`** (**Extensibility** — `P6.0`–`P6.5`) is complete and awaiting final maintainer release review. Tracked source packages keep `"private": true`, and provisional `@xyphercore/paradox` / `@xyphercore/paradox-cli` tarballs are verified strictly offline (`0` packages published to npm).
>
> **License:** Copyright 2026 XypherCore. Licensed under the **Apache License, Version 2.0** — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE) (preserving third-party open-source attributions).

---

## Core Engineering Principles

- **Deterministic Discrete-Event Core:** Integer microsecond virtual clock (`SimTimeUs`), total `(timestampUs, priority, seq)` queue ordering, seeded `SFC32` pseudorandom generation, and canonical trace hashing.
- **No Fabricated Telemetry:** Every topology badge, message activity indicator, causal graph edge, and metric originates strictly from actual simulation state or recorded events.
- **Local-First & Zero Backend:** Runs entirely in the browser via isolated Web Workers and IndexedDB persistence, or headlessly in Node.js for automated testing and verification.
- **Version-Driven Delivery:** Governed by Semantic Versioning across dedicated release branches (`release/v0.0.1` -> `release/v0.6.0`).

---

## Documentation Index

### Product, Architecture & Specifications
- [docs/PRODUCT.md](./docs/PRODUCT.md) — Product vision, target audiences, v0.1.0 scope boundaries, visual identity, and success criteria.
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — Package dependency DAG, Worker/UI isolation, state ownership, and confirmed vs recommended architecture.
- [docs/ENGINE_SPEC.md](./docs/ENGINE_SPEC.md) — Discrete-event engine specification: virtual clock, priority queue, same-timestamp cycle guard, PRNG, external command ordering, and snapshot contracts.
- [docs/BRANCHING_COMPARISON_SPEC.md](./docs/BRANCHING_COMPARISON_SPEC.md) — `v0.2.0`+ specification: `SimulationSnapshotV2`, immutable checkpoints, ancestry-shared trace segments, `20` allowlisted branch mutations, and comparative analytics (`BranchReplicationComparison`, `BranchResilienceComparison`, `BranchConsensusComparison`).
- [docs/REPLICATION_CONSISTENCY_SPEC.md](./docs/REPLICATION_CONSISTENCY_SPEC.md) — `v0.3.0` specification: primary-replica replication (`ASYNC`/`SEMI_SYNC`/`SYNC_ALL`), epoch log recovery, ack timeouts, session consistency models, and safety/liveness counterexamples.
- [docs/RESILIENCE_SPEC.md](./docs/RESILIENCE_SPEC.md) — `v0.4.0` specification: bounded `MessageQueue`, retries/backoff/budgets, generation-aware `CircuitBreaker`, `BigInt` token-bucket rate limiting, idempotency deduplication, local clock skew, and disk I/O + replication durability coupling.
- [docs/CONSENSUS_SPEC.md](./docs/CONSENSUS_SPEC.md) — `v0.5.0` specification: normative Ongaro/Ousterhout Figure 2 Raft consensus, `DURABLE_ATOMIC_FSYNC` serialized transitions, `matchedThrough` follower commit, `READ_AS_LOG_ENTRY`/`STALE_LOCAL_READ`, independent 5-safety invariant checkers, bounded search, and resource limits.
- [docs/SDK_CLI_SPEC.md](./docs/SDK_CLI_SPEC.md) — `v0.6.0` specification: `@paradox/sdk`, `@paradox/cli`, cooperative async yielding, `5>1>4>3>2>0` CLI exit precedence, `BATCH_LIMIT_CEILINGS`, zero-`eval` 5-state assertions, `SdkReproducibilityArtifactV1`, and offline `@xyphercore/*` bundle staging.
- [docs/SDK_GUIDE.md](./docs/SDK_GUIDE.md) — Practical developer guide for `@paradox/sdk`, `@paradox/cli`, fail-closed assertions, batch sweeps, and `WorkspaceBundleV2` portability.
- [examples/README.md](./examples/README.md) — Verified runnable SDK, CLI, GitHub Actions, and Studio-portability examples.
- [docs/COMPONENT_MODELS.md](./docs/COMPONENT_MODELS.md) — Behavioral models, concurrency semantics, modeled mechanics, and intentional abstractions for infrastructure components and protocol waves.
- [docs/FAULT_MODEL.md](./docs/FAULT_MODEL.md) — Deterministic fault catalog (`BOTH`/`FORWARD`/`REVERSE` link targeting, node crash/recovery, `CLOCK_SKEW*`, `DISK_SLOW_IO*`, `DISK_FAILURE*`, latency spikes, packet loss) and recovery semantics.
- [docs/EXPERIMENT_SCHEMA.md](./docs/EXPERIMENT_SCHEMA.md) — Versioned declarative JSON format (`"1.0.0"` / `"1.1.0"` / `"1.2.0"` / `"1.3.0"`), validation rules, and definition/trace separation.
- [docs/STUDIO_SPEC.md](./docs/STUDIO_SPEC.md) — PARADOX Studio workspace layout, React Flow telemetry rules, Worker RPC slicing, IndexedDB persistence, and metric definitions.
- [docs/SECURITY.md](./docs/SECURITY.md) — Threat model, CSP-first network isolation, Worker API defense in depth, resource bounds, and bundle disclosure risks.
- [docs/TESTING.md](./docs/TESTING.md) — Unit, determinism parity, fault invariant, resource-exhaustion, and Playwright E2E verification strategy.

### Governance, Toolchain & Roadmap
- [docs/VERSIONING.md](./docs/VERSIONING.md) — Semantic Versioning, branch/merge policy, schema vs engine versioning, and tagging workflow.
- [docs/RELEASES.md](./docs/RELEASES.md) — Version charters (`v0.0.1` through `v0.6.0`) with scope, non-goals, and release gates.
- [docs/ROADMAP.md](./docs/ROADMAP.md) — Multi-phase breakdown for every planned product version (`v0.0.1`–`v0.6.0`).
- [docs/INFRASTRUCTURE.md](./docs/INFRASTRUCTURE.md) — Provisional pinned dependency baselines, license audit, and Cloudflare Pages Free hosting analysis.
- [docs/DECISIONS.md](./docs/DECISIONS.md) — Architecture Decision Records distinguishing confirmed requirements, recommendations, assumptions, and unresolved questions.
- [docs/PROGRESS.md](./docs/PROGRESS.md) — Cross-session milestone and phase tracking ledger.
- [docs/KNOWN_LIMITATIONS.md](./docs/KNOWN_LIMITATIONS.md) — Intentional `v0.1.0`–`v0.6.0` abstractions, safety bounds, replication/resilience/consensus/extensibility caveats, and overhead profile.
- [docs/VERIFICATION_REPORT_v0.6.0.md](./docs/VERIFICATION_REPORT_v0.6.0.md) — `v0.6.0` Extensibility release verification, 6-runtime 29-lab parity, 32-run batch peak RSS & performance benchmarks, isolated offline distribution checks, E2E, CSP & license audit report.
- [docs/VERIFICATION_REPORT_v0.5.0.md](./docs/VERIFICATION_REPORT_v0.5.0.md) — Archived `v0.5.0` Consensus release verification report (with post-release Lab 29 slicing addendum).
- [docs/VERIFICATION_REPORT_v0.4.0.md](./docs/VERIFICATION_REPORT_v0.4.0.md) — Archived `v0.4.0` Resilience verification report.
- [docs/VERIFICATION_REPORT_v0.3.1.md](./docs/VERIFICATION_REPORT_v0.3.1.md) — `v0.3.1` Studio IndexedDB `v3` persistence patch verification, migration rollback proof & release readiness report.
- [docs/VERIFICATION_REPORT_v0.3.0.md](./docs/VERIFICATION_REPORT_v0.3.0.md) — `v0.3.0` Replication verification, empirical benchmarks, CSP security, E2E, and CI readiness report.
- [docs/OPEN_SOURCE_READINESS_v0.3.0.md](./docs/OPEN_SOURCE_READINESS_v0.3.0.md) — `v0.3.0` open-source readiness checklist & pre-publication gate.
- [docs/VERIFICATION_REPORT_v0.2.0.md](./docs/VERIFICATION_REPORT_v0.2.0.md) — Archived `v0.2.0` Divergence verification report.
- [docs/VERIFICATION_REPORT_v0.1.0.md](./docs/VERIFICATION_REPORT_v0.1.0.md) — Archived `v0.1.0` Genesis verification report.

### Repository Standards
- [LICENSE](./LICENSE) — Official, unmodified Apache License, Version 2.0.
- [NOTICE](./NOTICE) — Copyright statement (`Copyright 2026 XypherCore`) and preserved third-party software & algorithmic attributions.
- [AGENTS.md](./AGENTS.md) — Persistent AI agent engineering instructions.
- [CONTRIBUTING.md](./CONTRIBUTING.md) — Development standards, TypeScript conventions, and Apache-2.0 contribution terms.
- [SECURITY.md](./SECURITY.md) — Security policy, offline CSP/worker isolation, and vulnerability disclosure rules.
- [CHANGELOG.md](./CHANGELOG.md) — Version and phase release history.

---

## Target Local Environment (`release/v0.6.0` Branched Off `main` @ `f4e4885`)

Active baseline (`release/v0.6.0` branched off `main` @ `f4e4885`, Apache-2.0):
- **Node.js:** `>=22.12.0` (verified locally on `v24.12.0`)
- **Package Manager:** `pnpm@12.23.0` (via Corepack `0.34.5`, using local `.pnpm-store`)
- **Workspace Packages (`13`):** `@paradox/core`, `@paradox/trace`, `@paradox/metrics`, `@paradox/faults`, `@paradox/resilience`, `@paradox/components`, `@paradox/protocols`, `@paradox/schema`, `@paradox/branching`, `@paradox/labs`, `@paradox/sdk`, `@paradox/cli`, `@paradox/studio` (`version: 0.6.0`, `"license": "Apache-2.0"`, `"private": true`)
- **Language Baseline:** TypeScript `6.0.2` (strict mode, zero `baseUrl`, explicit `"types"` arrays)
- **Verification Commands:** `pnpm verify:p1` (`build`, `typecheck`, `lint`, `test`), `pnpm test:e2e`, `pnpm verify:dist`, `pnpm verify:parity`, `pnpm verify:examples`, `pnpm benchmark:v060`
