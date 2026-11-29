# Changelog

All notable documentation milestones, architectural baselines, and product releases for **PARADOX** are documented in this file.

Format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) adapted for PARADOX's version-driven engineering workflow ([docs/VERSIONING.md](./docs/VERSIONING.md)).

---

## [Unreleased]

### Planned Next
- `v0.1.0` — Public Technical Preview (`release/v0.1.0`, awaiting `release/v0.0.1` review and merge).

---

## [0.0.1] — 2026-11-29 (Internal Documentation Milestone)

### Added
- Governance and workflow suite: `AGENTS.md`, `README.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, `docs/PROGRESS.md`, `docs/VERSIONING.md`, and `docs/RELEASES.md`.
- Core technical and architectural specifications:
  - `docs/PRODUCT.md` — Master Product Specification v1.0 product positioning and scope boundaries.
  - `docs/ARCHITECTURE.md` — Framework-independent monorepo DAG, Web Worker isolation, and state ownership.
  - `docs/ENGINE_SPEC.md` — Deterministic DES core specification (integer `SimTimeUs`, total event order, same-timestamp cycle guard, SFC32/SplitMix32 PRNG, command sequencing, and snapshot contract).
  - `docs/COMPONENT_MODELS.md` — Behavioral models, concurrency semantics, and intentional abstractions for `v0.1.0` components and `v0.3.0`–`v0.5.0` protocol waves.
  - `docs/FAULT_MODEL.md` — Deterministic fault definitions (`BOTH`/`FORWARD`/`REVERSE` directional targeting) and recovery semantics.
  - `docs/EXPERIMENT_SCHEMA.md` — Versioned declarative JSON format (`ExperimentDefinitionV1`) and validation security boundaries.
  - `docs/STUDIO_SPEC.md` — PARADOX Studio layout, Worker slicing, IndexedDB persistence, and metric specifications.
  - `docs/SECURITY.md` — Threat model, CSP-primary network lockdown, resource bounds, and bundle disclosure policy.
  - `docs/TESTING.md` — Determinism equivalence matrix, protocol/fault invariants, and Playwright E2E test plan.
  - `docs/ROADMAP.md` — Multi-phase execution breakdown across `v0.0.1` through `v0.5.0`.
  - `docs/INFRASTRUCTURE.md` — Provisional pinned toolchain (`typescript@6.0.2`, `pnpm@12.24.0`, `eslint@10.11.0`), license review, and Cloudflare Pages Free hosting analysis.
  - `docs/DECISIONS.md` — ADR registry separating confirmed requirements, architectural recommendations, assumptions, and unresolved questions.

> **Note:** `v0.0.1` is an internal documentation milestone (not a public software release). No production code or OSS license is included.
