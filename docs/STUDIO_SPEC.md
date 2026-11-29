# PARADOX Studio — Workspace & Interface Specification

**Last Updated:** 2026-11-29  
**Target Package:** `@paradox/studio` (`PARADOX — Engineered by XypherCore`)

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
- Editable Experiment Name (in `IDLE`), Validation status pill (clickable for full issue list)
- Transport controls: `Run` / `Pause` / `Resume`, `Step (1 Event)`, `Reset`
- Playback speed selector (`0.25x`, `0.5x`, `1x`, `2x`, `5x`, `Max`)
- Live monospaced Virtual Clock (`00:00.000.000` or `ms`/`s` toggle) + Run Status (`IDLE`, `RUNNING`, `PAUSED`, `COMPLETED`, `ABORTED_LIMIT`, `ABORTED_SAFETY`)
- Seed input/display (locked during active run until `Reset`)
- Actions: `Save`, `Import JSON`, `Export JSON`, `Model Docs`, Confidentiality notice indicator

### Zone 2: Left Sidebar
- Searchable Infrastructure Component Library (`Client`, `LoadBalancer`, `ApplicationServer`, `Database` — drag or click-to-add onto canvas when `IDLE`)
- Curated Reference Experiments (`@paradox/labs`)
- Local Saved Experiments (from IndexedDB with delete/duplicate/load)

### Zone 3: Central React Flow Canvas
- Interactive nodes (`InfrastructureNode`) showing live health badge, active concurrency/connection bar (`busy / max`), queue depth (`queued / maxQueue`), and crash indicator.
- Directed bidirectional links (`NetworkLinkEdge`):
  - Displays independent directional summary (`→ 5ms | ← 5ms`, loss/disconnect badges per direction).
  - **Authentic In-Flight Packet Indicators:** Active markers positioned strictly by deterministic interpolation `(virtualTimeUs - msg.sentAtUs) / (msg.deliverAtUs - msg.sentAtUs)` along `forward` or `reverse` tracks from the latest worker snapshot! When paused, markers freeze at their exact virtual-time positions; when idle, zero markers appear.

### Zone 4: Right Inspector & Fault Panel
- **Configuration Tab:** Edits selected node or link (`forward` / `reverse` config). Locked cleanly once simulation enters `RUNNING`/`PAUSED` with an explicit *"Reset simulation to edit topology/capacity"* banner.
- **Live State & Metrics Tab:** Real-time queue depth, utilization, active slots, health-check target statuses.
- **Fault Injection Tab:**
  - Always accessible during `IDLE` (adds scheduled fault at `t`) and `RUNNING`/`PAUSED` (injects live deterministic recorded command immediately).
  - Node buttons: `Crash Node`, `Recover Node`.
  - Link quick-fault buttons default to **`BOTH`** directions, with an explicit directional selector (**`BOTH` | `FORWARD` | `REVERSE`**) for Disconnect, Reconnect, Latency Spike, and Packet Loss.

### Zone 5: Bottom Workbench (Resizable & Tabbed)
1. **Event Stream:** Virtualized list via `@tanstack/react-virtual` (handles 50k–100k trace events at 60fps); search + filters by event type, component ID, request ID, and failures-only.
2. **Event Details & Causal Trace:** Shows full event JSON state transition (`stateBefore` -> `stateAfter`, `failureReason`) plus clickable ancestor chain (root cause) and descendant chain.
3. **Simulation Timeline & Metrics Charts:** Deterministic SVG charts (Throughput RPS, Latency p50/p95/p99, Queue Depth, Utilization) annotated with vertical fault markers and explicit *"Simulated values — not measurements of real production infrastructure"* notice.

---

## 3. Worker Execution Slicing & Watchdog

- Simulation engine runs exclusively inside `simulation.worker.ts` (Vite `?worker` module worker).
- Worker executes discrete events in cooperative **`8 ms` wall-clock slices**, yielding via `setTimeout(0)` / `MessageChannel` so `PAUSE`, `STEP`, `INJECT_FAULT`, and `RESET` control commands execute immediately.
- Progress snapshots emit throttled at **`<= 30 Hz`** during continuous playback, and synchronously upon `PAUSED`, `STEP`, `FAULT`, `COMPLETED`, or `ABORTED`.
- If a worker slice fails to respond within the safety watchdog window (`e.g. 5_000 ms` unresponsive), Studio flags `ABORTED_SAFETY_TIMEOUT` (nondeterministic) and offers one-click Worker Terminate + Reset recovery.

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

- **Database:** `paradox-studio-db` (`v1`), object store `experiments` keyed by `metadata.id` storing lightweight `ExperimentDefinitionV1` JSON (never bulky traces).
- **Quota & Eviction Handling:** Queries `navigator.storage.estimate()` for local storage readout; catches `QuotaExceededError` gracefully with user prompt to delete old local runs or export JSON backups (noting MDN Best-Effort storage LRU eviction risk if browser disk space runs critically low).
- **Keyboard Controls:** `Space` (Run/Pause), `.` (Single-Event Step), `R` (Reset), `Delete`/`Backspace` (Remove selected node/link in `IDLE`), `Escape` (Deselect / close modal).
- **Confidentiality Warning:** Persistent subtle warning in Import/Export & Settings reminding engineers never to input confidential production topology details or credentials.
