# PARADOX — System Architecture Specification

**Last Updated:** 2026-12-02  
**Baseline Status:** `v0.2.0` Divergence Merged (`main` @ `497bac3`) · `v0.3.0` Active (`release/v0.3.0`)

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
        COMPS["@paradox/components (5 Core Models)"]
        BRANCHING["@paradox/branching (v0.2.0 Checkpoints & Diff)"]
        PROTOS["@paradox/protocols (v0.3.0+)"]
    end

    UI --> STORE
    STORE --> IDB
    STORE --> CLIENT
    CLIENT -- "Commands (INIT, RUN, PAUSE, STEP, FAULT, CKPT, FORK, COMPARE)" --> WORKER
    WORKER -- "Throttled Snapshots <=30Hz & Errors" --> CLIENT
    WORKER --> BRANCHING
    BRANCHING --> SCHEMA
    WORKER --> SCHEMA
    SCHEMA --> CORE
    SCHEMA --> COMPS
    SCHEMA --> FAULTS
    COMPS --> CORE
    COMPS --> FAULTS
    COMPS --> TRACE
    FAULTS --> CORE
    METRICS --> CORE
    METRICS --> TRACE
    PROTOS --> CORE
    PROTOS --> COMPS
```

---

## 2. Monorepo Package DAG

### Packages Introduced in `v0.1.0` & `v0.2.0`
| Package | Internal Dependencies | External Runtime Dependencies | Responsibility |
| :--- | :--- | :--- | :--- |
| **`@paradox/core`** | *(none)* | *(none)* | Virtual clock, indexed binary min-heap, SFC32 PRNG, `canonicalStringify`/`sha256Hex`, engine loop, snapshots, error types |
| **`@paradox/trace`** | `@paradox/core` | *(none)* | Bounded causal event ledger, ancestor/descendant queries, canonical SHA-256 trace digest |
| **`@paradox/metrics`** | `@paradox/core`, `@paradox/trace` | *(none)* | Windowed throughput, terminal request latency percentiles, queue/utilization/downtime time series |
| **`@paradox/faults`** | `@paradox/core` | *(none)* | Fault definitions, directional targeting (`BOTH`/`FORWARD`/`REVERSE`), command log recording |
| **`@paradox/components`** | `@paradox/core`, `@paradox/faults`, `@paradox/trace` | *(none)* | Client, LoadBalancer, ApplicationServer, Database, BidirectionalNetworkLink, ModelDocs |
| **`@paradox/schema`** | `@paradox/core`, `@paradox/trace`, `@paradox/metrics`, `@paradox/faults`, `@paradox/components` | `zod` | Versioned JSON schema, security sanitization, semantic topology checks, engine hydrator |
| **`@paradox/branching`** *(v0.2.0)* | `@paradox/core`, `@paradox/trace`, `@paradox/metrics`, `@paradox/faults`, `@paradox/components`, `@paradox/schema` | `zod` | `CheckpointManager`, `BranchManager`, immutable trace segments, allowlisted mutations, comparative analytics |
| **`@paradox/labs`** | `@paradox/core`, `@paradox/trace`, `@paradox/metrics`, `@paradox/faults`, `@paradox/components`, `@paradox/schema`, `@paradox/branching` *(v0.2.0)* | *(none)* | Deterministic reference experiments and programmatic assertion expectations |
| **`@paradox/studio`** | All workspace packages | `react`, `react-dom`, `@xyflow/react`, `zustand`, `@tanstack/react-virtual` | Web Worker runtime, IndexedDB v2 adapter, React Flow canvas, inspectors, branching workbench |

### Packages Deferred to `v0.3.0+`
- **`@paradox/protocols`** *(introduced in `v0.3.0`)*: Primary-replica replication & consistency (`v0.3.0`), message queue / retry / circuit breaker / rate limiter (`v0.4.0`), leader election & consensus (`v0.5.0`).

*Note on DAG cleanliness:* Keeping `@paradox/core` at Layer 0 with zero workspace or npm dependencies ensures the core simulation kernel can run in any ECMAScript runtime and prepares cleanly for potential future open-core extraction without touching UI dependencies.

---

## 3. Execution, Mutability & State Ownership Boundaries

### Authoritative State Ownership
- **Simulation state** (`virtualTimeUs`, event heap, PRNG streams, component queues/slots, link in-flight packets, trace events, computed metrics) lives **exclusively inside the Simulation Engine** (hosted in the Web Worker in Studio or in-process in headless Node tests).
- **UI state** (panel collapse, search filters, canvas pan/zoom, selected node/link/event IDs, draft experiment edits in `IDLE` state) lives in Zustand and never alters simulation semantics.

### Run Lifecycle & Structural Mutability Rule
- **`IDLE` (Reset State):** Structural topology editing (adding/removing nodes or links, changing concurrency, latencies, workload rate, or seed) is permitted. Every edit re-runs `@paradox/schema` validation synchronously or via lightweight validation call.
- **`RUNNING` / `PAUSED`:** Live topology edits on `trunk` are **locked** after `IDLE`. Live **Fault Injection** commands (`NODE_CRASH`, `NODE_RECOVER`, `LINK_DISCONNECT`, `LINK_RECONNECT`, `LINK_LATENCY_SPIKE`, `LINK_PACKET_LOSS`) remain available on `recordedCommands[]`, and as of `v0.2.0`, engineers can capture immutable checkpoints (`SimulationSnapshotV2`) and apply allowlisted `BranchMutation` edits into isolated child branches (`@paradox/branching`).
- **Rationale:** Preventing implicit mid-run trunk edits preserves exact baseline determinism while `v0.2.0` checkpoint-anchored branching makes counterfactual architecture/parameter experiments explicit and comparable.

### Worker-to-UI Data Contract
- Worker runs cooperative CPU slices (`8 ms` default budget) and yields to the event loop between slices so `PAUSE`, `STEP`, `INJECT_FAULT`, and `RESET` messages process promptly.
- Playback speed (`0.25x` .. `5x`, `Max`) controls **only real-time sleep pacing between virtual-time advances** and **never modifies event timestamps, delays, or PRNG draws**.
- UI snapshots emit at throttled cadence (`34 ms` interval in [`simulation.worker.ts`](../packages/studio/src/worker/simulation.worker.ts), `<= 30 Hz`) during continuous execution, plus immediate emission on `PAUSED`, `STEP`, `FAULT`, `COMPLETED`, `ABORTED`, or `RESET`.

---

## 4. Confirmed vs. Recommended Architecture Summary

- **Confirmed:** Zero-dep `@paradox/core`, `pnpm` workspaces, `typescript@6.0.2`, Web Worker simulation execution, IndexedDB local storage, bidirectional network links, single-attempt `v0.1.0` client semantics, version-gated protocol isolation (`v0.3.0`–`v0.5.0`), CSP-first security isolation, structural lock during active runs.
- **Recommended (see [docs/DECISIONS.md](./DECISIONS.md)):** Integer microsecond clock (`SimTimeUs`), `SFC32`+`SplitMix32` derived RNG streams, `O(log N)` indexed min-heap, `10_000` same-timestamp chain guard, CSS Modules + Custom Properties over Tailwind, native typed IndexedDB wrapper.
