# PARADOX — Discrete-Event Simulation Engine Specification (`@paradox/core`)

**Last Updated:** 2026-12-09  
**Target Package:** `@paradox/core` (Zero external or internal dependencies; `"0.5.0"` on `release/v0.5.0`, `"0.4.0"` merged @ `5652f7e`)

---

## 1. Virtual Clock & Time Representation

### Canonical Unit: Integer Microseconds (`SimTimeUs`)
- **Type:** Branded integer `number` representing elapsed virtual microseconds since experiment start (`t = 0`).
- **Valid Range:** `[0, MAX_VIRTUAL_TIME_US]` where `MAX_VIRTUAL_TIME_US = 86_400_000_000` (24 virtual hours = `8.64 × 10^10 µs`).
- **Safety Margin:** `8.64 × 10^10` is over `100,000×` smaller than `Number.MAX_SAFE_INTEGER` (`9,007,199,254,740,991`), guaranteeing exact integer addition and comparison with zero IEEE-754 precision loss across arbitrary runs while serializing natively via `JSON.stringify` without `BigInt` overhead.
- **Millsecond Quantization (`msToUs`):** User inputs in milliseconds (e.g., `12.5 ms`) convert deterministically via `Math.round(ms * 1000)` with strict validation rejecting `NaN`, `Infinity`, negative values (`< 0`), or overflow (`> MAX_VIRTUAL_TIME_US`).

### Monotonicity Rule
- `currentTimeUs` advances monotonically (`nextEvent.timestampUs >= currentTimeUs`).
- Scheduling any event with `timestampUs < currentTimeUs` immediately throws `ParadoxError('CAUSAL_TIME_VIOLATION')`.

---

## 2. Event Priority & Total Ordering Policy

### Total Order Tuple: `(timestampUs, priority, seq)`
Every scheduled event in the Future Event List (FEL) is ordered strictly by:
1. **`timestampUs`** (ascending `SimTimeUs`) — earlier virtual time executes first.
2. **`priority`** (ascending integer tier) — deterministic tie-breaking among simultaneous events:
   ```ts
   export enum EventPriority {
     SYSTEM_FAULT = 0,          // Crash, recovery, link cut/restore, latency/loss shift
     EXTERNAL_COMMAND = 5,      // Recorded live user commands at exact boundary
     LIFECYCLE_HEALTHCHECK = 10,// Health check probes & status transitions
     NETWORK_DELIVERY = 20,     // Packet arrival over network link
     COMPONENT_WORK = 30,       // Service completion, DB operation completion, timeout expiry
     WORKLOAD_ARRIVAL = 40,     // Client generating a new request
     METRICS_SAMPLE = 50,       // Periodic deterministic gauge sampling
   }
   ```
   *Ordering rationale:* Placing `SYSTEM_FAULT (0)` ahead of `NETWORK_DELIVERY (20)` and `COMPONENT_WORK (30)` guarantees that a crash or link disconnect scheduled at `t = 5000 ms` takes effect **before** packets or work completions occurring at that exact instant.
3. **`seq`** (ascending uint53 counter starting at `1`) — strict FIFO tie-breaker by insertion order when both `timestampUs` and `priority` match.

### Data Structure: Indexed Binary Min-Heap
- Implemented via array-backed binary min-heap paired with `indexByEventId: Map<EventId, number>`.
- **Complexity:** `O(log N)` `push`, `O(log N)` `popMin`, `O(log N)` `cancel(eventId)`.
- **Why Indexed Instead of Lazy Tombstones:** Cancelling timeouts or in-flight deliveries occurs on almost every healthy request. Lazy tombstones would accumulate dead entries inside the heap array, distorting `maxPendingEvents` bounds and inflating snapshot sizes; swap-remove on an indexed heap guarantees `heap.length === activePendingEvents` at all times.

---

## 3. Same-Timestamp Semantics & Infinite Zero-Time Chain Protection

### Same-Timestamp (`delayUs === 0`) Policy
- **Permitted Transitions:** Zero-delay scheduling (`scheduledAtUs === currentTimeUs`) is permitted ONLY for immediate causal handoffs that transition state monotonically (e.g., `SYSTEM_FAULT` triggering immediate queue drain / state emission, or `ExternalCommand` dispatch).
- **Prohibition on Unbounded Zero-Delay Loops:** Components must never reschedule self-loops at `delayUs === 0`.

### Deterministic Zero-Time Cycle Guard
To prevent misconfigurations or subtle component bugs from spinning infinitely at a fixed `virtualTimeUs`:
- The engine tracks `sameTimestampEventCount`:
  - When `event.timestampUs > currentTimeUs`, `sameTimestampEventCount` resets to `1`.
  - When `event.timestampUs === currentTimeUs`, `sameTimestampEventCount` increments by `1`.
- If `sameTimestampEventCount > limits.maxSameTimestampEvents` (default: **`10_000`**), the engine halts immediately with `ParadoxError('ZERO_TIME_CYCLE_LIMIT_EXCEEDED')`.
- **Determinism Guarantee:** Because `sameTimestampEventCount` depends solely on virtual-time progression and event ordering—never wall-clock time—infinite zero-time loop detection triggers at the exact same `(virtualTimeUs, seq)` across every platform.

---

## 4. Seeded Pseudorandom Number Generation (`SFC32` + `SplitMix32`)

### Algorithm Selection
- **PRNG Core:** **SFC32** (Small Fast Chaotic 32-bit, by Chris Doty-Humphrey / PractRand), maintaining a 128-bit state `[a, b, c, counter]` of four unsigned 32-bit integers (`>>> 0`).
- **Seed Initialization:** String or numeric experiment seeds hash deterministically via FNV-1a (`32-bit`) into **SplitMix32** (`fmix32`-style state diffusion) to populate all four 32-bit SFC32 state words without correlated zero-states.
- **Per-Entity Derived Streams:** `deriveStreamSeed(masterSeed, streamKey)` derives an isolated SFC32 stream per component/link/channel (e.g., `"client-1"`, `"link-1:forward"`, `"link-1:reverse"`).
  - *Benefit:* Modifying packet loss on `link-2` changes draws only on `link-2`'s stream without altering `client-1`'s Poisson arrival schedule.
- **Serialization:** Every active PRNG stream exposes `snapshot(): [number, number, number, number]` and `restore(state)` in JSON-serializable integers. `Math.random()` is strictly forbidden.

---

## 5. Reproducible Ordering & Recording of External Commands

Interactive user actions during a run (such as live Fault Injection while `RUNNING` or `PAUSED`) must reproduce identically on deterministic rerun:

1. **Command Anchor Tuple:** Every recorded external command stores:
   ```ts
   export interface RecordedCommand {
     readonly commandSeq: number;      // Monotonic 1..M order of external command capture
     readonly atTimeUs: SimTimeUs;     // Engine virtualTimeUs at command acceptance boundary
     readonly afterSeq: number;        // Last processed simulation event seq at capture
     readonly action: FaultAction;     // Declarative fault/command payload
   }
   ```
2. **Capture Rule:**
   - When `PAUSED` after event `seq = K` at `t = T`, any live command injected by the user is stamped `(atTimeUs: T, afterSeq: K, commandSeq++)` and executed/scheduled immediately at `(T, EventPriority.EXTERNAL_COMMAND)`.
   - When `RUNNING` inside the Web Worker, commands are applied **only between discrete event steps / slice boundaries** at the worker's actual current `(currentTimeUs, lastProcessedSeq)` and recorded with those exact coordinates.
3. **Deterministic Replay Rule:**
   - When replaying an experiment with `recordedCommands[]`, the engine indexes commands sorted by `(afterSeq, commandSeq)`.
   - Immediately after processing event `seq === cmd.afterSeq` (or before advancing `virtualTimeUs` past `cmd.atTimeUs`), the engine enqueues the command at `(cmd.atTimeUs, EventPriority.EXTERNAL_COMMAND)` with causal fidelity—guaranteeing identical trace digests even if multiple events existed at `cmd.atTimeUs`.

---

## 6. Simulation Termination vs. Nondeterministic Safety Cancellation

PARADOX strictly separates **deterministic simulation outcomes** from **nondeterministic runtime safety aborts**:

| Run Status | Category | Trigger Condition | Deterministic Equivalence? |
| :--- | :--- | :--- | :--- |
| **`COMPLETED_BY_CONDITION`** | Deterministic | `maxVirtualTimeUs`, `maxEventsProcessed`, `maxGeneratedRequests`, or `stopWhenIdle` reached cleanly. | **Yes.** Identical inputs produce identical trace & state digest. |
| **`ABORTED_LIMIT_EXCEEDED`** | Deterministic | Hard engine limit hit (`ZERO_TIME_CYCLE_LIMIT_EXCEEDED`, `MAX_PENDING_EVENTS_EXCEEDED`, `MAX_SIMULATION_EVENTS_EXCEEDED`). | **Yes.** Halts at exact deterministic `(virtualTimeUs, seq)`. |
| **`ABORTED_SAFETY_TIMEOUT`** | **Nondeterministic** | Worker wall-clock execution watchdog exceeded per-slice/run safety cap. | **No.** Depends on host CPU speed; flagged clearly as aborted/incomplete in UI & results; excluded from determinism assertions. |
| **`ABORTED_USER_CANCEL`** | **Nondeterministic** | User clicked Reset / Force Terminate Worker mid-slice. | **No.** Explicit user cancellation; discards active run state cleanly. |

---

## 7. Checkpoint State Contract (`SimulationSnapshot`)

Although timeline branching arrives in `v0.2.0` ([`BRANCHING_COMPARISON_SPEC.md`](./BRANCHING_COMPARISON_SPEC.md)), `@paradox/core` designed full serializable state into `v0.1.0` from Day 1 (`snapshotFormatVersion: 1`, capturing links inside `componentsState`):

```ts
// v0.1.0 baseline (snapshotFormatVersion: 1); superseded in v0.2.0 by SimulationSnapshotV2
export interface SimulationSnapshot {
  readonly snapshotFormatVersion: 1;
  readonly engineVersion: string;
  readonly experimentSchemaVersion: string;
  readonly masterSeed: string | number;
  readonly virtualTimeUs: SimTimeUs;
  readonly lastProcessedSeq: number;
  readonly nextEventSeq: number;
  readonly nextEntitySeq: number;
  readonly nextCommandSeq: number;
  readonly eventsProcessed: number;
  readonly sameTimestampEventCount: number;
  readonly runStatus: RunStatus;
  readonly prngStates: Readonly<Record<string, readonly [number, number, number, number]>>;
  readonly pendingEvents: readonly SimulationEvent[];
  readonly componentsState: Readonly<Record<string, unknown>>; // includes BidirectionalNetworkLink components
  readonly recordedCommands: readonly RecordedCommand[];
  readonly replayCursor: number;
  readonly traceState: unknown;
  readonly metricsState: unknown;
}
```

> **Note (`v0.2.0`–`v0.5.0`):** `v0.2.0` upgraded snapshots to `SimulationSnapshotV2` (`snapshotFormatVersion: 2`, strict match against active `PARADOX_CORE_VERSION`, i.e., `"0.5.0"` on `release/v0.5.0`), adding SHA-256 `snapshotDigest` integrity verification (computed cleanly via streaming `IncrementalSha256`), self-contained `effectiveConfig`, `branchMutationsApplied`, and decoupled `traceAnchor` metadata while excluding bulk trace logs (`v0.5.0` `P5.0` also fixed `TraceStore.restore` `(inheritedPrefixDigest, mixWords)` double-mixing and `enqueueLiveCommand` mid-event guards). See [`docs/BRANCHING_COMPARISON_SPEC.md`](./BRANCHING_COMPARISON_SPEC.md).

### Cross-Version Snapshot Compatibility Policy
- **Explicit Non-Promise:** `SimulationSnapshot` instances are strictly bound to exact matching `engineVersion` and `snapshotFormatVersion`. **No cross-version snapshot compatibility is promised** across different engine releases (`v0.1.0` -> `v0.2.0` -> `v0.3.0`). Restoring an incompatible snapshot throws `ParadoxError('INCOMPATIBLE_SNAPSHOT_VERSION')`.
- Cross-version portability applies to **declarative `ExperimentDefinition` JSON** (replayed deterministically), not serialized live VM/queue snapshots.

---

## 8. Causal Tracing, Canonical Hashing & Resource Limits

### Causal Event Propagation
- Every engine scheduling call accepts an optional `causalParentEventId: string | null`.
- Outbound `Message` envelopes and component timers carry `causalParentEventId` across hops (`Client generate -> Link forward -> LB receive -> Link forward -> App receive -> Link forward -> DB receive -> ... -> Client complete`).
- `@paradox/trace` maintains bidirectional indices enabling instant root-cause ancestor walks and downstream impact trees.

### Canonical Trace & State Digest
- Serializes keys sorted lexicographically (`canonicalStringify`) and hashes via deterministic pure-TS FIPS 180-4 SHA-256 (`sha256Hex` in zero-dep [`@paradox/core/src/canonical.ts`](../packages/core/src/canonical.ts), reused by `@paradox/trace/src/digest.ts`) so Node and browser workers execute identical synchronous hashing code.

### Concrete Resource Limits & Engineering Justifications

| Limit Name | Default | Hard Ceiling | Justification |
| :--- | :--- | :--- | :--- |
| `maxNodes` | `32` | `64` | Maintains legible topology layout and sub-ms graph validation (`MAX_SYSTEM_COMPONENTS = 16` internal monitors/schedulers register separately via `registerSystemComponent`). |
| `maxLinks` | `64` | `128` | Prevents `O(N²)` edge explosion and canvas SVG/DOM degradation. |
| `maxVirtualTimeUs` | `300_000_000` (5 min) | `86_400_000_000` (24 hr) | Safe integer bounds; prevents accidental infinite virtual-time loops. |
| `maxPendingEvents` | `50_000` | `100_000` | Bounds binary min-heap + index map RAM to ~12–20 MB. |
| `maxSimulationEvents` | `250_000` | `1_000_000` | Bounds total CPU execution time per simulation run to a few seconds in JS. |
| `maxSameTimestampEvents` | `10_000` | `10_000` | Deterministic protection against infinite zero-delay self-rescheduling loops. |
| `maxQueueDepthPerComponent` | `1_000` | `10_000` | Bounds per-node FIFO queue snapshot memory and structured clone overhead. |
| `maxTraceEvents` | `50_000` | `100_000` | Bounds trace array + causal index memory (~50–80 MB) and worker transfer cost. |
| `maxTrackedRequestLatencies` | `50_000` | `100_000` | Bounds sorted latency array for exact percentiles (~800 KB `Float64` / `Int32`). |

---

## 9. Structured `ParadoxError` Taxonomy

| Error Code | Category | Meaning |
| :--- | :--- | :--- |
| `INVALID_EXPERIMENT_SCHEMA` | Validation | JSON syntax, size (`>2 MiB`), depth (`>32`), prototype key, or Zod failure |
| `INVALID_TOPOLOGY` | Validation | Dangling link target, self-loop, missing node reference, invalid capacity/latency |
| `CAUSAL_TIME_VIOLATION` | Engine Invariant | Attempt to schedule event in the past (`timestampUs < currentTimeUs`) |
| `ZERO_TIME_CYCLE_LIMIT_EXCEEDED` | Engine Guard | Same-timestamp events exceeded `maxSameTimestampEvents` |
| `RESOURCE_LIMIT_EXCEEDED` | Engine Guard | Heap, trace, queue, node, link, or total event ceiling reached |
| `INCOMPATIBLE_SNAPSHOT_VERSION` | Checkpoint | Snapshot `engineVersion` or `snapshotFormatVersion` mismatch |
| `UNKNOWN_COMPONENT` / `UNKNOWN_LINK` | Runtime / Fault | Fault or route targeted nonexistent entity ID |
| `WORKER_SAFETY_ABORT` | Safety Watchdog | Nondeterministic wall-clock slice watchdog or user termination |
