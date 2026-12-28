# PARADOX

**Last Updated:** 2026-12-29  
**PARADOX — Engineered by XypherCore**

A deterministic, local-first distributed systems simulation laboratory for modeling infrastructure topologies, injecting directional faults, inspecting causal execution traces, checkpointing and forking counterfactual timelines, studying replication and consistency, modeling resilience patterns, verifying fixed-membership Raft consensus, and running reproducible CI experiments via TypeScript SDK and CLI.

> **Release Status:** `v0.1.0` (`3d284eb`), `v0.2.0` (`497bac3`), `v0.3.0` (`97a42c0`), Apache-2.0 adoption (`7e1168f`), `v0.3.1` IndexedDB `v3` persistence patch (`8174797`), `v0.4.0` — Resilience (`5652f7e`), `v0.5.0` — Consensus (`f4e4885`), `v0.6.0` — Extensibility (`0a93f2a`), `v0.6.1` — Integrity (`f1b0d2a`), and `v0.7.0` — Validation (`6812215`) are merged on `main`. **`release/v0.8.0`** (**Hardening**) is complete locally and awaiting maintainer review (including `UQ-040` 2-hour wall-clock soak and `R-06` dev-only audit disposition) before merge, tagging, and release. All tracked source manifests keep `"private": true`, and provisional `@xyphercore/paradox` / `@xyphercore/paradox-cli` tarballs are verified strictly offline (`0` packages published to npm).
>
> **License:** Copyright 2026 XypherCore. Licensed under the **Apache License, Version 2.0** — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

---

## What Is PARADOX?

PARADOX is an **engineering simulation instrument** — not a diagramming tool, animation toy, or cloud service. It lets engineers, students, and systems teams construct declarative distributed architectures, run them deterministically in a browser or Node.js, inject repeatable failures, and compare competing designs against hard recorded evidence.

### Capabilities by Milestone

| Release | Theme | What You Can Model & Verify |
| :--- | :--- | :--- |
| **`v0.1.0`** | Genesis | `Client`, `LoadBalancer`, `ApplicationServer`, `Database`, directional `BidirectionalNetworkLink`, fault injection (`BOTH`/`FORWARD`/`REVERSE`), causal traces, Studio UI, and local IndexedDB persistence |
| **`v0.2.0`** | Divergence | Immutable `SimulationSnapshotV2` checkpoints, ancestry-shared trace segments, counterfactual branching, `20` allowlisted branch mutations, and timeline comparison |
| **`v0.3.0`** | Replication | Primary-replica replication (`ASYNC`, `SEMI_SYNC`, `SYNC_ALL`), epoch-based log recovery (`DURABLE_WAL` / `VOLATILE_TAIL_LOSS`), ack timeouts, and session consistency |
| **`v0.3.1`** | Persistence Patch | Scoped IndexedDB `v3` storage with bijective keys and rollback-safe `v2 -> v3` migration (incorporated into `v0.4.0`) |
| **`v0.4.0`** | Resilience | Bounded `MessageQueue` (`ON_ENQUEUE` default), retries/backoff/budgets, generation-aware `CircuitBreaker`, `BigInt` token-bucket rate limiting, idempotency caches, `LocalClockModel` skew, and disk I/O faults |
| **`v0.5.0`** | Consensus | Fixed-membership Ongaro/Ousterhout Raft (`{3,5,7}` nodes, `DURABLE_ATOMIC_FSYNC`, `READ_AS_LOG_ENTRY` / `STALE_LOCAL_READ`), independent 5-safety invariant checkers, and bounded state exploration |
| **`v0.6.0`** | Extensibility | `@paradox/sdk` (cooperative async execution, `SdkReproducibilityArtifactV1`), `@paradox/cli` (`5>1>4>3>2>0` exit codes), sequential batch sweeps, fail-closed 5-state assertions, `29` reference labs, and offline bundle staging |
| **`v0.6.1`** | Integrity | Confirmed `P0`/`P1` correctness fixes (`D-01`–`D-10`, `D-12a/b/c/d`, `D-13`, confirmed `D-14` items), non-destructive workspace recovery UX, and closed CI verification gaps (`f1b0d2a`) |
| **`v0.7.0`** | Validation | Independent non-circular `validation/` oracles (`59/59` mutation fixtures), `D-11` exact analytics, `D-12e`/`D-14c/d`/`D-15` fixes, `400`-seed Raft deep campaign, optimization (`< 5%` SDK E2E overhead, `58 ms` CLI cold start), deep CI gates, and `STABILITY_POLICY.md` Draft (`6812215`) |
| **`v0.8.0`** | Hardening *(RC)* | Threat model, `main` deep CI (`H-01`), `10,000`-case fuzzing (`F-01`–`F-04`), `R-01` bomb defense, bounded stress (`8/8`) & 2h soak harness, IDB `v3` (`H-05`–`H-08`, `R-02`) & CLI IO (`H-09`, `UQ-041`/`UQ-042`) hardening, CycloneDX SBOM (`H-14`), Studio `ErrorBoundary`/worker/import/a11y (`H-02`–`H-04`, `H-12`–`H-13`), and [`RECOVERY_RUNBOOK.md`](./docs/RECOVERY_RUNBOOK.md) |

### What PARADOX Is Not

- Not a production traffic generator, chaos agent, or replacement for real-cluster benchmarking.
- Not a cloud platform — there is no backend API, database, authentication, telemetry phone-home, or paid hosting requirement.
- Not an arbitrary code sandbox — imported experiment JSON is validated strictly as declarative data and never executed.

---

## Core Engineering Principles

- **Deterministic Discrete-Event Core:** Integer microsecond virtual time (`SimTimeUs`), total `(timestampUs, priority, seq)` queue ordering, seeded `SFC32` PRNG streams, zero-time cycle guard (`maxSameTimestampEvents`), and canonical SHA-256 trace/state hashing.
- **Zero Fabricated Telemetry:** Every Studio badge, edge activity indicator, causal graph edge, invariant verdict, and metric originates strictly from recorded simulation state or events.
- **Local-First & Offline Isolation:** Browser simulations execute inside isolated Web Workers protected by `connect-src 'none'` CSP and restricted Worker network APIs; headless runs execute locally in Node.js.
- **Honest Failure & Compatibility Boundaries:** Deterministic completion (`COMPLETED_BY_CONDITION`) is strictly separated from nondeterministic aborts (`ABORTED_NON_DETERMINISTIC`), and incompatible historical snapshots reject safely without deleting stored data.

---

## How It Works

PARADOX separates pure simulation logic from orchestration and host runtimes across three strictly acyclic planes:

```mermaid
flowchart TD
  subgraph Kernel["Simulation Kernel & Models (Pure ES2022)"]
    Core["@paradox/core (Discrete-Event Engine)"]
    Support["@paradox/trace, @paradox/metrics, @paradox/faults"]
    Res["@paradox/resilience"]
    Comp["@paradox/components & @paradox/protocols (Raft, Replication)"]
    Core --> Support
    Core --> Res
    Support --> Comp
    Res --> Comp
  end

  subgraph Orchestration["Validation, Branching & Headless API"]
    Schema["@paradox/schema (Schemas 1.0.0–1.3.0)"]
    Branch["@paradox/branching (SnapshotV2 & Comparison)"]
    Labs["@paradox/labs (29 Reference Labs)"]
    SDK["@paradox/sdk (Cooperative Async, Batch, Assertions)"]
    CLI["@paradox/cli (Node.js Subprocess & JSON CI Mode)"]
    Comp --> Schema
    Schema --> Branch
    Branch --> Labs
    Labs --> SDK
    SDK --> CLI
  end

  subgraph Hosts["Host Runtimes"]
    Studio["@paradox/studio (React UI + Web Worker + IndexedDB v3)"]
    CI["Local Shell / GitHub Actions CI"]
    Labs --> Studio
    CLI --> CI
  end
```

1. **Declarative Experiment Input:** Experiments conform to JSON schemas `"1.0.0"`–`"1.3.0"` (validated via `@paradox/schema`) or are built programmatically using `ExperimentBuilder` in `@paradox/sdk`.
2. **Discrete-Event Execution:** `@paradox/core` advances virtual time in exact integer microseconds using an indexed binary min-heap ordered by `(timestampUs, priority, seq)`. All randomness draws from isolated per-component `SFC32` streams, so the same experiment + seed + recorded live commands reproduce identical results across Node.js, SDK async slices, CLI subprocesses, and Chromium Web Workers.
3. **Immutable Checkpoints & Counterfactual Branching:** `@paradox/branching` captures `SimulationSnapshotV2` snapshots paired with ancestry-shared trace segments. Forking a branch applies allowlisted mutations (capacity, latency, policies, faults) without mutating ancestor history, enabling honest counterfactual comparisons.
4. **Portable Workspaces & Reproducibility:** Both Studio and SDK/CLI read and write `WorkspaceBundleV2` (`"2.0.0"`) JSON bundles and `SdkReproducibilityArtifactV1` artifacts, while Studio persists workspaces locally in scoped IndexedDB `v3` (`checkpoints_v3`, `branches_v3`, `traceSegments_v3`).

---

## Guides & Tutorials

Start here to use or extend PARADOX:

- **[docs/SDK_GUIDE.md](./docs/SDK_GUIDE.md)** — Practical developer guide for `@paradox/sdk`, `@paradox/cli`, cooperative async execution, fail-closed assertions, sequential batch sweeps, and `WorkspaceBundleV2` portability.
- **[examples/README.md](./examples/README.md)** — Matrix of verified runnable examples covering headless labs, custom topologies, fault replay, counterfactual branching, consensus sweeps, assertions, CLI workflows, and Studio/CLI round-trips.
- **[examples/ci-gate/README.md](./examples/ci-gate/README.md)** — Executable CI verification gate runner with resilience assertions and a multi-seed Raft sweep spec.
- **[examples/08-github-actions/paradox-gate.yml](./examples/08-github-actions/paradox-gate.yml)** — Pinned `$0` GitHub Actions workflow template enforcing PARADOX exit codes (`permissions: contents: read`).
- **[CONTRIBUTING.md](./CONTRIBUTING.md)** — Development workflow, strict TypeScript 6.0 rules, PR expectations, and Apache-2.0 contribution terms.
- **[SECURITY.md](./SECURITY.md)** — Threat model, offline CSP isolation guarantees, and vulnerability reporting.

---

## Setup & Quick Start

### Prerequisites

- **Node.js:** `>=22.12.0` (verified locally on `v24.12.0`)
- **pnpm:** `12.23.0` (via Corepack or standalone install)

### 1. Clone, Install & Build

```bash
git clone https://github.com/XypherCore/paradox.git
cd paradox
corepack enable
pnpm install --frozen-lockfile
pnpm build
```

> **Note:** Tracked source packages keep `"private": true` and are not published on npm. Run examples and the CLI from your local build output inside this repository.

### 2. Launch PARADOX Studio (Browser UI)

```bash
# Development server with HMR
pnpm --filter @paradox/studio dev

# Or serve the production bundle locally
pnpm --filter @paradox/studio preview
```

Open the local URL printed by Vite in a modern Chromium/Firefox/Safari browser. Everything runs offline inside your browser — experiments and branches are saved in IndexedDB `v3`.

### 3. Run the Headless CLI (`@paradox/cli`)

```bash
node packages/cli/dist/bin.js --version
node packages/cli/dist/bin.js --help
node packages/cli/dist/bin.js labs list
node packages/cli/dist/bin.js labs run <id-or-slug> --json
```

See [examples/07-cli-workflow.sh](./examples/07-cli-workflow.sh) for validation, `--assert`, `--artifact-out`, `replay --verify-hash`, and `batch` workflows, and [docs/SDK_CLI_SPEC.md](./docs/SDK_CLI_SPEC.md) for the `5 > 1 > 4 > 3 > 2 > 0` exit-code contract.

### 4. Run Programmatic SDK Examples

```bash
node examples/01-headless-lab.mjs
node examples/02-custom-architecture.mjs
node examples/03-fault-and-replay.mjs
node examples/04-counterfactual-branching.mjs
node examples/05-consensus-batch-sweep.mjs
node examples/06-declarative-assertions.mjs
node examples/09-studio-cli-portability.mjs
node examples/ci-gate/ci-gate.mjs
```

### 5. Run Verification Suites

```bash
# Build, strict TypeScript typecheck, ESLint, and Vitest unit/integration suite
pnpm verify:p1

# Offline @xyphercore/paradox & @xyphercore/paradox-cli tarball packaging + isolated consumer checks
pnpm verify:dist

# All runnable examples + GitHub Actions workflow template validation
pnpm verify:examples

# 29 reference labs across 6 execution paths (requires Playwright Chromium)
pnpm verify:parity

# Studio Playwright Chromium end-to-end suite
pnpm test:e2e

# Reproducible performance & batch RSS benchmark harness
pnpm benchmark:v060

# Standard independent validation suite (dependency audit + P7.1–P7.3 + 100-seed Raft campaign)
pnpm validation:all

# Deep independent validation suite (adds 300-seed deep Raft campaign -> 400 seeds total)
pnpm validation:deep
```

---

## Workspace Package Architecture (`13` Packages)

| Package | Purpose | External Runtime Deps |
| :--- | :--- | :--- |
| `@paradox/core` | Deterministic discrete-event kernel, `SimTimeUs`, min-heap queue, `SFC32` PRNG | None |
| `@paradox/trace` | Causal trace storage, anchoring, truncation accounting, incremental SHA-256 | None |
| `@paradox/metrics` | Latency, throughput, error, saturation, and conservation collectors | None |
| `@paradox/faults` | Directional link/node faults, clock skew, disk slow/failure models | None |
| `@paradox/resilience` | Retries/backoff/budgets, `CircuitBreaker`, `BigInt` token bucket, idempotency, `LocalClockModel` | None |
| `@paradox/components` | `Client`, `LoadBalancer`, `ApplicationServer`, `Database`, `MessageQueue`, network links | None |
| `@paradox/protocols` | Primary-replica replication, session consistency, Raft consensus, invariant checkers, bounded explorer | None |
| `@paradox/schema` | Declarative experiment schemas `"1.0.0"`–`"1.3.0"`, validators, SemVer compatibility | `zod` |
| `@paradox/branching` | `SimulationSnapshotV2`, branch lineage, mutations, `WorkspaceBundleV2`, comparison | `zod` |
| `@paradox/labs` | `29` curated deterministic reference laboratories | None |
| `@paradox/sdk` | Environment-neutral programmatic API, cooperative async execution, batch sweeps, assertions | None |
| `@paradox/cli` | Node.js CLI consuming `@paradox/sdk` exclusively (`paradox` binary) | None |
| `@paradox/studio` | Local-first React + React Flow + Zustand + isolated Web Worker + IndexedDB `v3` UI | `react`, `react-dom`, `@xyflow/react`, `@tanstack/react-virtual`, `zustand` |

---

## Documentation Index

### Specifications & Design
- [docs/PRODUCT.md](./docs/PRODUCT.md) — Product vision, target audiences, scope boundaries, and visual identity.
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — Package dependency DAG, Worker/UI isolation, and state ownership.
- [docs/ENGINE_SPEC.md](./docs/ENGINE_SPEC.md) — Discrete-event engine contract: virtual clock, priority queue, cycle guard, PRNG, command ordering, and snapshots.
- [docs/BRANCHING_COMPARISON_SPEC.md](./docs/BRANCHING_COMPARISON_SPEC.md) — `SimulationSnapshotV2`, immutable checkpoints, ancestry-shared trace segments, `20` allowlisted mutations, and comparisons.
- [docs/REPLICATION_CONSISTENCY_SPEC.md](./docs/REPLICATION_CONSISTENCY_SPEC.md) — Primary-replica replication, epoch log recovery, ack timeouts, and session consistency.
- [docs/RESILIENCE_SPEC.md](./docs/RESILIENCE_SPEC.md) — Bounded queues, retries/backoff, circuit breakers, `BigInt` rate limiting, idempotency, clock skew, and disk durability coupling.
- [docs/CONSENSUS_SPEC.md](./docs/CONSENSUS_SPEC.md) — Normative Raft specification, `DURABLE_ATOMIC_FSYNC`, `matchedThrough` follower commit, invariant checkers, and bounded search.
- [docs/SDK_CLI_SPEC.md](./docs/SDK_CLI_SPEC.md) — `@paradox/sdk`, `@paradox/cli`, cooperative yielding, exit-code precedence, `BATCH_LIMIT_CEILINGS`, and offline staging.
- [docs/COMPONENT_MODELS.md](./docs/COMPONENT_MODELS.md) — Component concurrency semantics, modeled mechanics, and intentional abstractions.
- [docs/FAULT_MODEL.md](./docs/FAULT_MODEL.md) — Directional link faults, crash/recovery, clock skew, and disk failure catalog.
- [docs/EXPERIMENT_SCHEMA.md](./docs/EXPERIMENT_SCHEMA.md) — Declarative schemas (`"1.0.0"`–`"1.3.0"`), validation rules, and definition/trace separation.
- [docs/STUDIO_SPEC.md](./docs/STUDIO_SPEC.md) — Studio layout, React Flow telemetry rules, Worker slicing, IndexedDB `v3`, and metric definitions.
- [docs/SECURITY.md](./docs/SECURITY.md) — Threat model, CSP-first isolation, Worker API restrictions, and resource bounds.
- [docs/TESTING.md](./docs/TESTING.md) — Unit, determinism parity, fault invariant, resource-limit, and Playwright E2E strategy.

### Governance, Toolchain & Roadmap
- [docs/VERSIONING.md](./docs/VERSIONING.md) — Semantic Versioning, branch/merge policy, schema vs engine compatibility, and tagging workflow.
- [docs/STABILITY_POLICY.md](./docs/STABILITY_POLICY.md) — Pre-`1.0.0` stability & compatibility policy (**Draft — Pre-1.0.0**).
- [docs/VALIDATION_SPEC.md](./docs/VALIDATION_SPEC.md) — `v0.7.0` independent validation spec, reconciled defect ledger (`D-01`–`D-15`, `M-01`–`M-08`), and pre-registered tolerances.
- [docs/BENCHMARK_METHODOLOGY.md](./docs/BENCHMARK_METHODOLOGY.md) — Fresh `v0.6.1` baseline vs `v0.7.0` empirical before/after benchmarks and deferred-work disclosure.
- [docs/MODEL_VALIDITY_MATRIX.md](./docs/MODEL_VALIDITY_MATRIX.md) — Model-by-model assumptions, abstractions, and independent oracle status.
- [docs/RELEASES.md](./docs/RELEASES.md) — Version charters (`v0.0.1` through `v0.7.0`) with scope and gates.
- [docs/ROADMAP.md](./docs/ROADMAP.md) — Multi-phase roadmap across product milestones.
- [docs/INFRASTRUCTURE.md](./docs/INFRASTRUCTURE.md) — Pinned dependencies, license audit, and Cloudflare Pages Free hosting posture.
- [docs/DECISIONS.md](./docs/DECISIONS.md) — Architecture Decision Records (`DEC-001`–`DEC-038`).
- [docs/PROGRESS.md](./docs/PROGRESS.md) — Cross-session milestone and phase tracking ledger.
- [docs/KNOWN_LIMITATIONS.md](./docs/KNOWN_LIMITATIONS.md) — Intentional abstractions, safety bounds, resolved `v0.7.0` items, and ongoing disclosures.

### Verification Reports
- [docs/VERIFICATION_REPORT_v0.7.0.md](./docs/VERIFICATION_REPORT_v0.7.0.md) — **`v0.7.0` Validation** release-readiness report, oracle & `400`-seed Raft results, benchmarks, deep CI gates, and verdict.
- [docs/VERIFICATION_REPORT_v0.6.1.md](./docs/VERIFICATION_REPORT_v0.6.1.md) — `v0.6.1` Integrity defect ledger (`D-01`–`D-14`), recovery UX, CI gap closure, and addendum.
- [docs/VERIFICATION_REPORT_v0.6.0.md](./docs/VERIFICATION_REPORT_v0.6.0.md) — `v0.6.0` Extensibility report (with `2026-12-26` dated addendum).
- [docs/VERIFICATION_REPORT_v0.5.0.md](./docs/VERIFICATION_REPORT_v0.5.0.md) — `v0.5.0` Consensus report (with Lab 29 slicing & `2026-12-26` dated addenda).
- [docs/VERIFICATION_REPORT_v0.4.0.md](./docs/VERIFICATION_REPORT_v0.4.0.md) — `v0.4.0` Resilience verification report.
- [docs/VERIFICATION_REPORT_v0.3.1.md](./docs/VERIFICATION_REPORT_v0.3.1.md) — `v0.3.1` IndexedDB `v3` persistence patch verification report.
- [docs/VERIFICATION_REPORT_v0.3.0.md](./docs/VERIFICATION_REPORT_v0.3.0.md) — `v0.3.0` Replication verification report.
- [docs/OPEN_SOURCE_READINESS_v0.3.0.md](./docs/OPEN_SOURCE_READINESS_v0.3.0.md) — Open-source readiness checklist & pre-publication gate.
- [docs/VERIFICATION_REPORT_v0.2.0.md](./docs/VERIFICATION_REPORT_v0.2.0.md) — `v0.2.0` Divergence verification report.
- [docs/VERIFICATION_REPORT_v0.1.0.md](./docs/VERIFICATION_REPORT_v0.1.0.md) — `v0.1.0` Genesis verification report.

### Repository Standards
- [LICENSE](./LICENSE) — Official, unmodified Apache License, Version 2.0.
- [NOTICE](./NOTICE) — Copyright statement (`Copyright 2026 XypherCore`) and third-party attributions.
- [AGENTS.md](./AGENTS.md) — Persistent engineering instructions for AI agents working in this repository.
- [CONTRIBUTING.md](./CONTRIBUTING.md) — Contribution guidelines and TypeScript discipline.
- [SECURITY.md](./SECURITY.md) — Security policy and vulnerability disclosure.
- [CHANGELOG.md](./CHANGELOG.md) — Release history.

---

## License

Copyright 2026 XypherCore. Licensed under the **Apache License, Version 2.0** ([LICENSE](./LICENSE), [NOTICE](./NOTICE)).  
Source workspace packages remain `"private": true` (`0` npm packages published). All CI and local tooling targets `$0` additional infrastructure expenditure.
