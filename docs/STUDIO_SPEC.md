# PARADOX Studio — Workspace & Interface Specification

**Last Updated:** 2026-12-12  
**Target Packages:** `@paradox/studio`, `@paradox/resilience`, `@paradox/protocols`, `@paradox/branching` (`PARADOX — Engineered by XypherCore`)

---

## 1. Visual Design System & Engineering Instrument Identity

- **Palette (Graphite / Charcoal Industrial):**
  - Primary canvas background: `#0B0D10` with subtle precision `16px`/`24px` dot/grid lines (`#1A2029`)
  - Panel surfaces: `#111419` and `#161A21` with crisp `1px` borders (`#262D38`)
  - Primary text: `#E6EDF3` (WCAG AA+ contrast), secondary labels `#8B949E`
  - Focus / interactive electric blue: `#38BDF8`
  - Semantic states: Healthy `#22C55E`, Degraded / Saturated `#F59E0B`, Crashed / Disconnected / Failed `#EF4444`
- **Typography:** Restrained sans-serif headings (`system-ui`, `Inter`), monospaced telemetry (`ui-monospace`, `SFMono-Regular`, `JetBrains Mono`) with `font-variant-numeric: tabular-nums` everywhere numbers update live.
- **Zero Anti-Patterns:** No decorative gradients, no excessive glassmorphism, no generic marketing cards, and **no animations unless strictly derived from simulation state**.

---

## 2. Five-Zone Desktop-First Workspace Layout

### Zone 1: Top Toolbar
- Brand signature: `PARADOX — Engineered by XypherCore`
- Editable Experiment Name (on `trunk` in `IDLE`), Validation status pill (clickable for full issue list)
- Transport controls: `Run` / `Pause` / `Resume`, `Step (1 Event)`, `Reset`, plus manual `Checkpoint` (`C` shortcut) and `Auto` policy selector (`OFF` default, `ON_FAULT_INJECTION`, `1000ms`, `250ev`)
- Playback speed selector (`0.25x`, `0.5x`, `1x`, `2x`, `5x`, `MAX`)
- Live monospaced Virtual Clock + active branch indicator pill (`active-branch-pill`, clicking opens the Branch/Checkpoint Tree) + Run Status (`IDLE`, `RUNNING`, `PAUSED`, `COMPLETED_BY_CONDITION`, `ABORTED_LIMIT_EXCEEDED`, `ABORTED_SAFETY_TIMEOUT`, `ABORTED_USER_CANCEL`)
- Seed input/display (locked during active run until `Reset`)
- Actions: `Save`, `Import / Export` (supports `Experiment JSON v1.0.0 / v1.1.0 / v1.2.0 / v1.3.0`, `Workspace Bundle v2.0.0`, and `Active Branch as JSON`), `Model Docs` (`v0.5.0 — Consensus`), Confidentiality notice indicator

### Zone 2: Left Sidebar
- **Catalog & Labs Tab:** Searchable Infrastructure Component Library (`Client`, `LoadBalancer`, `ApplicationServer`, `Database`, `Primary DB` / `replicated_primary`, `Read Replica` / `replicated_replica`, `Message Queue` / `message_queue`, `Raft Consensus Node` / `raft_node` plus `+ 3-Node` / `+ 5-Node Raft Cluster` helpers — adding replication upgrades `IDLE` trunk to `"1.1.0"`, adding resilience/queue upgrades to `"1.2.0"`, and adding Raft consensus upgrades cleanly to `"1.3.0"`), Curated Reference Experiments (`29` labs in `@paradox/labs`), and Local Saved Experiments/Workspaces (IndexedDB preserving incompatible prior snapshots cleanly).
- **Branches Tab:** Interactive SVG Timeline & Fork Tree, active branch management (`Switch`, `Compare vs Trunk`, `Export` branch, `Delete` with cascade), and Checkpoint list (`Restore`, `Fork & Mutate` across `20` allowlisted mutations including replication policies, read consistency, retry/breaker/rate-limiter/idempotency/queue configs, `ADD_MESSAGE_QUEUE`, `UPDATE_CONSENSUS_CONFIG` while blocking dynamic Raft membership changes, and future clock/disk faults, `Pin`/`Unpin`, and `Delete` with dependent-branch cascade confirmation).

### Zone 3: Central React Flow Canvas
- Interactive nodes (`InfrastructureNode`: `PRIMARY DB` / `READ REPLICA` / `MESSAGE QUEUE` role badges, live `(epoch, lsn)`, `InFlight`/`Depth`/`DLQ`, plus telemetry-driven `CB`, `RL`, `SKEW`, `DISK`, `BACKPRESSURE` pills) and edges (`NetworkLinkEdge`: including replication link mode/lag indicators and color-coded `REPL_*` / `MQ_*` in-flight packets) rendered from active branch `activeEffectiveConfig` with `MOD` indicators on mutated branch entities.
- Smooth drag state preserves React Flow `measured` dimensions and object identity during node repositioning.
- **Authentic In-Flight Packet Indicators:** Active markers positioned strictly by deterministic interpolation `(virtualTimeUs - msg.sentAtUs) / (msg.deliverAtUs - msg.sentAtUs)` along `forward` or `reverse` tracks from the latest worker snapshot! When paused, markers freeze at their exact virtual-time positions; when idle, zero markers appear.

### Zone 4: Right Inspector & Fault Panel
- **Configuration Tab:** Edits selected node or link (`forward` / `reverse` config) including reusable Retry Policy / Budget, Circuit Breaker, Token Bucket Rate Limiter, Write Idempotency, and `Message Queue` sections. Locked cleanly once simulation enters `RUNNING`/`PAUSED`/`COMPLETED` with a `"Fork & Mutate From Here"` action (capturing/opening `ForkMutateModal` from non-aborted runs) beside *"Reset simulation to edit topology/capacity"*.
- **Live State & Metrics Tab:** Real-time queue depth, utilization, active slots, health-check target statuses, `Resilience Monitor Summary` & `MessageQueue` buffer/DLQ preview tables (`resilienceNodeDetails` capped at `24` items), plus `Replication & Consistency Monitor` table (`Writes Committed / Acked`, `Write Ack Timeouts`, `Expected Stale Reads`, session anomalies, enforced violations, `Acked Writes Lost`), per-replica `(epoch, lsn)` lag table, and scrollable KV store / out-of-order buffer views (`replicationNodeDetails`).
- **Fault Injection Tab:**
  - Always accessible during `IDLE` (adds scheduled fault at `t`) and `RUNNING`/`PAUSED` (injects live deterministic recorded command immediately).
  - Node buttons: `NODE_CRASH`, `NODE_RECOVER`, `CLOCK_SKEW` (`offsetMs`/`driftPpm`), `CLOCK_SKEW_RESET` (non-client/non-LB targets), plus `DISK_SLOW_IO*`, `DISK_FAILURE`, and `DISK_RECOVER` (storage targets: DB, Primary, Replica, Message Queue).
  - Link quick-fault buttons default to **`BOTH`** directions, with an explicit directional selector (**`BOTH` | `FORWARD` | `REVERSE`**) for Disconnect, Reconnect, Latency Spike, and Packet Loss.

### Zone 5: Bottom Workbench (Resizable & Tabbed)
1. **Event Stream:** Virtualized list via `@tanstack/react-virtual` (handles 50k–100k trace events stitched across fork boundaries); search + filters by event type, component ID, request ID, and failures-only.
2. **Event Details & Causal Trace:** Shows full event JSON state transition (`stateBefore` -> `stateAfter`, `failureReason`) plus clickable ancestor chain (crossing fork boundaries seamlessly) and descendant chain.
3. **Simulation Timeline & Metrics Charts:** Deterministic SVG charts (Throughput RPS, Latency p50/p95, Queue Depth, Utilization, conditional `Replication Lag (Max)` and `Consistency & Ack Loss`, and conditional `Transport Attempts & Retries`, `Resilience Drops & Queue Depth`, and `Clock & Disk Fault Signals` sampled deterministically every `50 ms` virtual time) annotated with vertical fault markers (amber dashed) and branch checkpoint markers (cyan/slate dotted) plus explicit *"Simulated values — not measurements of real production infrastructure"* notice.
4. **Branch Compare (`BranchCompareTab`):** Side-by-side comparison of any two branches under `SHARED_HORIZON` (default) or `FULL_RUN`, computing explicit `Resolved Failure Rate` (`failed / (completed + failed)`), `Generated Failure Rate` (`failed / generated`), latency quantiles (`mean`/`p50`/`p95`/`p99`), component deltas, failure reason deltas, `Replication & Consistency Comparison` deltas, conditional `Resilience & Fault Tolerance Comparison` deltas (logical outcomes, transport/retry attempts, attempt amplification, budget suppressions, broker accepts/full rejects/DLQ, duplicates vs replays, CB/429 rejections, clock skew anomalies, disk I/O errors), dual-series SVG overlays, `firstDivergence` + `firstOperationalDivergence` inspector, and explicit methodology/window warnings (`NON_PRODUCTION_ESTIMATE`, `PRNG_PATH_DIVERGENCE`, `WINDOW_MISMATCH_WARNING`).

---

## 3. Worker Execution Slicing & Watchdog

- Simulation engine runs exclusively inside `simulation.worker.ts` (Vite `?worker` module worker).
- Worker executes discrete events in cooperative **`8 ms` target wall-clock slices**, yielding via `setTimeout(0)` so `PAUSE`, `STEP`, `INJECT_FAULT`, and `RESET` control commands execute promptly.
- Progress snapshots emit throttled at **`<= 30 Hz`** during continuous playback, and synchronously upon `PAUSED`, `STEP`, `FAULT`, `COMPLETED`, or `ABORTED`.
- If the worker fails to respond within the safety watchdog bounds (`DEFAULT_HEARTBEAT_TIMEOUT_MS = 6_000 ms` heartbeat / `DEFAULT_COMMAND_TIMEOUT_MS = 10_000 ms` command timeout), Studio flags `ABORTED_SAFETY_TIMEOUT` (nondeterministic) and offers one-click Worker Terminate + Reset recovery.

---

## 4. Metric Definitions (Strict Explicit Rules)

Every metric exposed in Studio publishes its exact mathematical definition:
- **Generated Requests:** Count of emitted requests in `[0, t]`.
- **Completed Requests:** Count of requests reaching terminal `COMPLETED` in `[0, t]`.
- **Failed Requests:** Count of terminal failures in `[0, t]` broken down by `FAILED_TIMEOUT`, `QUEUE_FULL_503`, `NO_HEALTHY_BACKENDS_503`, `DB_SATURATED_503`.
- **Pending Requests:** `generated - completed - failed` (in-flight/queued/awaiting timeout at `t`; **explicitly excluded from latency percentiles**).
- **Rolling Throughput (`windowMs = 1000`):** `(completed in (t - 1s, t]) / 1.0 s`.
- **Latency (`min`, `mean`, `p50`, `p95`, `p99`, `max`):** Calculated strictly over terminal `COMPLETED` requests (failed timeouts excluded from success latency and reported separately so timeout thresholds don't mask true service latency).
- **Utilization:** Time-weighted `(busySlotsUs) / (maxConcurrency * windowUs)` over the sample interval.

---

## 5. IndexedDB Local Persistence & Keyboard Shortcuts

- **Database:** `paradox-studio-db` (`v3` since `v0.3.1`), four object stores: `experiments` (`v1` compatible metadata/definitions, preserving accurate per-experiment `schemaVersion`), `checkpoints_v3` (`storageKey` = `"${experimentId.length}:${experimentId}:${checkpointId}"`, index `by_experiment`, `by_branch`), `branches_v3` (`storageKey`, index `by_experiment`), and `traceSegments_v3` (`storageKey`, index `by_experiment`). Uses synchronous IDB callback chaining across multi-store `readwrite` transactions with SHA-256 verification on workspace load, atomic rollback-safe `v2 -> v3` migration (without recovering pre-patch overwritten `v2` rows), startup orphan reclamation (`purgeOrphanedWorkspaceRecords`), and `QuotaExceededError` atomic rollback.
- **Quota & Eviction Handling:** Queries `navigator.storage.estimate()` for local storage readout; catches `QuotaExceededError` gracefully with user prompt to delete old local runs or export Workspace Bundle v2 backups.
- **Keyboard Controls:** `Space` (Run/Pause), `.` (Single-Event Step), `C` (Capture Checkpoint), `R` (Reset), `Delete`/`Backspace` (Remove selected node/link in `IDLE` on `trunk`), `Escape` (Deselect / close modal).
- **Confidentiality Warning & Large-Bundle Handling:** Persistent warning in `ImportExportModal` reminding engineers never to enter confidential topologies/credentials, plus `64 KiB` preview truncation and file-buffer uploads (up to `16 MiB`) to prevent DOM freeze on multi-branch workspaces.
