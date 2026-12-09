# PARADOX — System Architecture Specification

**Last Updated:** 2026-12-09  
**Baseline Status:** `v0.4.0` Merged & Tagged (`main` @ `5652f7e`, incorporating `v0.3.1`) · Active `release/v0.5.0` (`P5.0` Complete; `P5.1` Spec & Invariant Harness)

---

## 1. Architectural Philosophy

PARADOX enforces a strict **three-plane separation**:
1. **Pure Simulation Plane (`@paradox/core`, `trace`, `metrics`, `faults`, `components`, `protocols`):** Framework-independent, deterministic TypeScript running identically in Node.js and Web Workers.
2. **Declarative Experiment & Lab Plane (`@paradox/schema`, `@paradox/labs`):** Versioned, sanitized JSON configuration contracts, validation rules, and experiment-to-engine hydration.
3. **Interactive Studio Plane (`@paradox/studio`):** React + React Flow + Zustand UI communicating asynchronously with the Simulation Web Worker and persisting experiments locally via IndexedDB.

```mermaid
flowchart TD
    subgraph "Studio Plane (Browser Main Thread)"
        UI["React UI + React Flow Canvas"]
        STORE["Zustand UI & Telemetry Store"]
        IDB["IndexedDB Persistence"]
        CLIENT["Worker RPC Client + Watchdog"]
    end

    subgraph "Isolated Execution Plane (Web Worker / Node CLI)"
        WORKER["simulation.worker.ts (CSP + API Lockdown)"]
        SCHEMA["@paradox/schema (Validation & Hydration)"]
        CORE["@paradox/core (Zero Deps DES Engine)"]
        TRACE["@paradox/trace (Causal DAG & Digest)"]
        METRICS["@paradox/metrics (Window & Percentiles)"]
        FAULTS["@paradox/faults (Command & Fault Scheduler)"]
        RESIL["@paradox/resilience (v0.4.0 Primitives & Budgets)"]
        COMPS["@paradox/components (Core + MessageQueue Models)"]
        BRANCHING["@paradox/branching (Checkpoints, Fork & Diff)"]
        PROTOS["@paradox/protocols (v0.3.0 Replication)"]
    end

    UI --> STORE
    STORE --> IDB
    STORE --> CLIENT
    CLIENT -- "Commands (INIT, RUN, PAUSE, STEP, FAULT, CKPT, FORK, COMPARE)" --> WORKER
    WORKER -- "Throttled Snapshots <=30Hz & Errors" --> CLIENT
    WORKER --> BRANCHING
    BRANCHING --> SCHEMA
    BRANCHING --> RESIL
    BRANCHING --> PROTOS
    WORKER --> SCHEMA
    WORKER --> PROTOS
    SCHEMA --> CORE
    SCHEMA --> COMPS
    SCHEMA --> PROTOS
    SCHEMA --> RESIL
    SCHEMA --> FAULTS
    COMPS --> CORE
    COMPS --> FAULTS
    COMPS --> TRACE
    COMPS --> RESIL
    RESIL --> CORE
    RESIL --> FAULTS
    RESIL --> TRACE
    FAULTS --> CORE
    METRICS --> CORE
    METRICS --> TRACE
    PROTOS --> CORE
    PROTOS --> FAULTS
    PROTOS --> TRACE
    PROTOS --> METRICS
    PROTOS --> COMPS
    PROTOS --> RESIL
```

---

## 2. Monorepo Package DAG (`11` Packages — Acyclic)

### Active Workspace Packages (`11` Packages — `0.5.0` on `release/v0.5.0`)
| Package | Internal Dependencies | External Runtime Dependencies | Responsibility |
| :--- | :--- | :--- | :--- |
| **`@paradox/core`** | *(none)* | *(none)* | Virtual clock, indexed binary min-heap, SFC32 PRNG, `canonicalStringify`/`sha256Hex`/`IncrementalSha256`, engine loop, snapshots, error types |
| **`@paradox/trace`** | `@paradox/core` | *(none)* | Bounded causal event ledger, ancestor/descendant queries, cooperative incremental SHA-256 trace digest |
| **`@paradox/metrics`** | `@paradox/core`, `@paradox/trace` | *(none)* | Windowed throughput, terminal request latency percentiles, queue/utilization/downtime time series, read-only `ResilienceSummaryView` hook |
| **`@paradox/faults`** | `@paradox/core` | *(none)* | Fault definitions, directional targeting (`BOTH`/`FORWARD`/`REVERSE`), extended `CLOCK_SKEW*`/`DISK_*` payloads & auto-restore scheduling, `classifyFaultTargetScope`, command log recording |
| **`@paradox/resilience`** *(v0.4.0)* | `@paradox/core`, `@paradox/faults`, `@paradox/trace` | *(none)* | `TokenBucketRateLimiter`, generation-aware `CircuitBreaker`, `RetryPolicyEngine` + `RetryBudgetTracker`, `BoundedIdempotencyCache`, `LocalClockModel`, `DiskIoFaultModel`, `applyNodeResilienceFault`, `ResilienceMonitor`, `assessAggregateResilienceBudget`, `RESILIENCE_MODEL_DOCS` |
| **`@paradox/components`** | `@paradox/core`, `@paradox/faults`, `@paradox/trace`, `@paradox/resilience` | *(none)* | `Client` (retries/CB/idempotency/session watermarks), `LoadBalancer`, `ApplicationServer` (read-write split, rate limiting, downstream CB/retries, `MQ_DELIVER`), `Database` (rate limiting, idempotency, disk faults, `MQ_DELIVER`), `MessageQueueComponent`, `BidirectionalNetworkLink`, `ModelDocs` |
| **`@paradox/protocols`** *(v0.3.0+)* | `@paradox/core`, `@paradox/faults`, `@paradox/trace`, `@paradox/metrics`, `@paradox/components`, `@paradox/resilience` | *(none)* | Primary-replica replication (`ASYNC`/`SEMI_SYNC`/`SYNC_ALL`), epoch recovery, consistency models, disk durability & clock-skew interactions, rate-limiting/idempotency/queue consumption, `PROTOCOL_MODEL_DOCS` |
| **`@paradox/schema`** | `@paradox/core`, `@paradox/trace`, `@paradox/metrics`, `@paradox/faults`, `@paradox/resilience`, `@paradox/components`, `@paradox/protocols` | `zod` | Versioned JSON schema (`"1.0.0"` / `"1.1.0"` / `"1.2.0"`), security sanitization, semantic topology/fault/command/aggregate-budget validation, shared hydrator & conditional `ResilienceMonitor` |
| **`@paradox/branching`** *(v0.2.0+)* | `@paradox/core`, `@paradox/trace`, `@paradox/metrics`, `@paradox/faults`, `@paradox/resilience`, `@paradox/components`, `@paradox/protocols`, `@paradox/schema` | `zod` | `CheckpointManager`, `BranchManager`, immutable trace segments, allowlisted mutations (`19` kinds including resilience policies & `MessageQueue`), cooperative sliced comparative analytics (`BranchReplicationComparison` & `BranchResilienceComparison`) |
| **`@paradox/labs`** | `@paradox/core`, `@paradox/trace`, `@paradox/metrics`, `@paradox/faults`, `@paradox/resilience`, `@paradox/components`, `@paradox/protocols`, `@paradox/schema`, `@paradox/branching` | *(none)* | `19` deterministic reference experiments (`01`–`04` core, `05`–`11` replication & Divergence, `12`–`19` resilience) |
| **`@paradox/studio`** | `@paradox/core`..`@paradox/labs` | `react`, `react-dom`, `@xyflow/react`, `zustand`, `@tanstack/react-virtual` | Web Worker runtime, IndexedDB `v3` scoped adapter, React Flow canvas, inspectors, replication, resilience/queue UI & charts, branching workbench, Rolldown split bundles |

### Capabilities Staged in `v0.5.0` (`P5.1`–`P5.6`)
- `v0.5.0` (`P5.1` Complete Spec + Invariants; `P5.2`–`P5.6` Pending Approval): Normative Figure 2 Raft consensus (`RaftNodeComponent`), independent 5-safety + persistence invariant verification, Schema `"1.3.0"`, Consensus Studio & labs `20`–`29` inside `@paradox/protocols` (preserving the `11`-package DAG per `UQ-017`).

*Note on DAG cleanliness:* Keeping `@paradox/core` at Layer 0 with zero workspace or npm dependencies ensures the core simulation kernel can run in any ECMAScript runtime and prepares cleanly for potential future open-core extraction without touching UI dependencies.

---

## 3. Execution, Mutability & State Ownership Boundaries

### Authoritative State Ownership
- **Simulation state** (`virtualTimeUs`, event heap, PRNG streams, component queues/slots, link in-flight packets, trace events, computed metrics) lives **exclusively inside the Simulation Engine** (hosted in the Web Worker in Studio or in-process in headless Node tests).
- **UI state** (panel collapse, search filters, canvas pan/zoom, selected node/link/event IDs, draft experiment edits in `IDLE` state) lives in Zustand and never alters simulation semantics.

### Run Lifecycle & Structural Mutability Rule
- **`IDLE` (Reset State):** Structural topology editing (adding/removing nodes or links, changing concurrency, latencies, workload rate, or seed) is permitted. Every edit re-runs `@paradox/schema` validation synchronously or via lightweight validation call.
- **`RUNNING` / `PAUSED`:** Live topology edits on `trunk` are **locked** after `IDLE`. Live **Fault Injection** commands (`NODE_CRASH`, `NODE_RECOVER`, `CLOCK_SKEW*`, `DISK_*`, `LINK_DISCONNECT`, `LINK_RECONNECT`, `LINK_LATENCY_SPIKE`, `LINK_PACKET_LOSS`) remain available on `recordedCommands[]`, and as of `v0.2.0`, engineers can capture immutable checkpoints (`SimulationSnapshotV2`) and apply allowlisted `BranchMutation` edits (`19` kinds in `v0.4.0` `P4.3`) into isolated child branches (`@paradox/branching`).
- **Rationale:** Preventing implicit mid-run trunk edits preserves exact baseline determinism while `v0.2.0` checkpoint-anchored branching makes counterfactual architecture/parameter experiments explicit and comparable.

### Worker-to-UI Data Contract
- Worker runs cooperative CPU slices (`8 ms` default budget) and yields to the event loop between slices so `PAUSE`, `STEP`, `INJECT_FAULT`, and `RESET` messages process promptly.
- Playback speed (`0.25x` .. `5x`, `Max`) controls **only real-time sleep pacing between virtual-time advances** and **never modifies event timestamps, delays, or PRNG draws**.
- UI snapshots emit at throttled cadence (`34 ms` interval in [`simulation.worker.ts`](../packages/studio/src/worker/simulation.worker.ts), `<= 30 Hz`) during continuous execution, plus immediate emission on `PAUSED`, `STEP`, `FAULT`, `COMPLETED`, `ABORTED`, or `RESET`.

---

## 4. Confirmed vs. Recommended Architecture Summary

- **Confirmed:** Zero-dep `@paradox/core`, `pnpm` workspaces, `typescript@6.0.2`, Web Worker simulation execution, IndexedDB local storage, bidirectional network links, single-attempt `v0.1.0` client semantics, version-gated protocol isolation (`v0.3.0`–`v0.5.0`), CSP-first security isolation, structural lock during active runs.
- **Recommended (see [docs/DECISIONS.md](./DECISIONS.md)):** Integer microsecond clock (`SimTimeUs`), `SFC32`+`SplitMix32` derived RNG streams, `O(log N)` indexed min-heap, `10_000` same-timestamp chain guard, CSS Modules + Custom Properties over Tailwind, native typed IndexedDB wrapper.
