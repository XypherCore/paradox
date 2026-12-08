# PARADOX — Deterministic Fault Model Specification

**Last Updated:** 2026-12-08  
**Target Packages:** `@paradox/faults`, `@paradox/resilience`, `@paradox/components`, `@paradox/protocols`, `@paradox/branching`

---

## 1. Design Principles

1. **Strictly Virtual:** Faults mutate only in-memory simulation component/link state—never external systems or host processes.
2. **Deterministic Execution:** Every fault executes as an engine event at `EventPriority.SYSTEM_FAULT (0)` or `EventPriority.EXTERNAL_COMMAND (5)` so outcomes are 100% reproducible.
3. **Explicit Causality & State Disposition:** Every fault defines exact effects on queued requests, active operations, in-flight network packets, active timers, and subsequent recovery.

---

## 2. `v0.1.0` Supported Fault Catalog

### 2.1 Node Faults
| Fault Type | Target | Immediate Effect on Active / Queued State | Recovery Behavior |
| :--- | :--- | :--- | :--- |
| **`NODE_CRASH`** | `LoadBalancer`, `ApplicationServer`, `Database`, `ReplicatedPrimary`, `ReplicatedReplica` | Transitions availability to `CRASHED`. Volatile queues purge with `REQUEST_LOST_IN_CRASH`; active service/ack/waiter timers cancel. On `ReplicatedPrimary`, `DURABLE_WAL` retains flushed WAL+KV while `VOLATILE_TAIL_LOSS` discards unflushed entries ahead of `durableFlushedLsn`. On `ReplicatedReplica`, `PERSISTENT_KV` preserves applied KV while `VOLATILE_RESET` clears volatile state. Incoming packets drop silently (`NODE_UNAVAILABLE_DROPPED`). | Remains `CRASHED` until explicit `NODE_RECOVER`. |
| **`NODE_RECOVER`** | Crashed node | Transitions availability to `HEALTHY`. Increments `generation` (`ApplicationServer`) or monotonically increments Primary `epoch` (`epoch += 1`) under `FIXED_LEADER_LOG_RECONCILE` so stale pre-crash frames fail fencing (`REPL_STALE_MESSAGE_REJECTED`) and replicas truncate any divergent tails (`REPL_DIVERGENT_TAIL_TRUNCATED`). Surfaces any orphaned `LEADER_ONLY` acknowledged writes lost during crash via `ACKED_WRITE_LOST`. | LB probes re-validate `healthyThreshold`; replicas catch up via periodic `catchupIntervalMs` reconciliation even without new writes. |

### 2.2 Bidirectional Network Link Faults (`direction: 'BOTH' | 'FORWARD' | 'REVERSE'`)
Every link fault accepts `direction?: 'BOTH' | 'FORWARD' | 'REVERSE'` (schema & engine default `'BOTH'`; Studio quick-fault UI defaults to `'BOTH'` with an explicit directional selector for `'FORWARD'` and `'REVERSE'`).

| Fault Type | Parameter(s) | Effect on In-Flight & New Messages | Duration / Restoration |
| :--- | :--- | :--- | :--- |
| **`LINK_DISCONNECT`** | `linkId`, `direction` | Targeted direction(s) transition to `DISCONNECTED`. Existing in-flight `NETWORK_DELIVERY` events in the disconnected direction are cancelled immediately and logged as `MESSAGE_DROPPED_LINK_DOWN` **without notifying the sender** (callers hit authentic timeouts). New sends drop silently. | Persists until `LINK_RECONNECT` or optional `durationMs` auto-restore. |
| **`LINK_RECONNECT`** | `linkId`, `direction` | Targeted direction(s) transition back to `CONNECTED`. | Immediate restoration for subsequent sends. |
| **`LINK_LATENCY_SPIKE`** | `linkId`, `direction`, `addedLatencyMs` (or override), `durationMs?` | Subsequent messages on targeted direction(s) experience increased delay (subject to FIFO clamping if `preserveFifoOrder: true`). Already in-flight messages retain their scheduled delivery timestamp. | Reverts cleanly at `t + durationUs` if `durationMs` specified, or via explicit restore. |
| **`LINK_PACKET_LOSS`** | `linkId`, `direction`, `packetLossRate` (`0..1`), `durationMs?` | Subsequent sends draw from directional PRNG (`${linkId}:forward` or `${linkId}:reverse`); dropped packets emit `MESSAGE_DROPPED_PACKET_LOSS` without alerting sender. | Reverts cleanly at `t + durationUs` if `durationMs` specified. |

### 2.3 Resource Saturation (Workload & Capacity)
- Saturation is modeled emergently—not via synthetic "slow mode" flags—by configuring workload arrival rates exceeding downstream `maxConcurrency` / `maxConnections` and `maxQueueDepth`, or injecting `LINK_LATENCY_SPIKE` on DB links to induce worker-pool exhaustion.

---

## 3. Scheduled vs. Interactive Fault Delivery

1. **Scheduled Faults (`faultSchedule[]`):** Declared in experiment JSON with `atTimeMs` (`>= 0`). Hydrator schedules each at `msToUs(atTimeMs)` with `EventPriority.SYSTEM_FAULT (0)`.
2. **Interactive Live Faults (`recordedCommands[]`):** Triggered by the engineer while `RUNNING` or `PAUSED` in Studio.
   - Stamped at exact engine boundary `(atTimeUs, afterSeq, commandSeq)`.
   - Exported/saved with the experiment definition (or run record) so deterministic replay injects the exact fault at the exact same `(afterSeq, atTimeUs)` point.

---

## 4. Pre-Fault Auto-Checkpointing & Future Fault Branch Mutations (`v0.2.0`)

1. **Strict Pre-Fault Auto-Checkpointing (`ON_FAULT_INJECTION`):** When enabled (`OFF` by default per `DEC-015`), the worker runtime evaluates `peekNextEventSummary()` / `shouldTriggerAutoCheckpoint()` **strictly before** applying an impending `SYSTEM_FAULT` or live injected command so engineers can fork cleanly immediately prior to impact. Repeatedly resuming from that boundary never duplicates the auto-checkpoint for the same fault event.
2. **Counterfactual Fault Schedule Mutations (`@paradox/branching`):**
   - `ADD_FUTURE_FAULT`, `REMOVE_FUTURE_FAULT`, and `MODIFY_FUTURE_FAULT` allow forked branches to modify scheduled faults **strictly at or after** the fork checkpoint timestamp (`atTimeUs >= forkTimeUs`); past fault edits are rejected with `PAST_MUTATION_REJECTED`.

---

## 5. `v0.4.0` Extended Clock & Storage Fault Models (`CLOCK_SKEW*`, `DISK_*`)

Implemented across `@paradox/faults` (`FaultSchedulerComponent` + live `RecordedCommand`s), `@paradox/resilience` (`LocalClockModel`, `DiskIoFaultModel`, `applyNodeResilienceFault`), `@paradox/components`, and `@paradox/protocols` (see [`docs/RESILIENCE_SPEC.md`](./RESILIENCE_SPEC.md)):

| Fault Type | Eligible Targets | Immediate Effect & Canonical Isolation | Restoration & Auto-Restore Precedence |
| :--- | :--- | :--- | :--- |
| **`CLOCK_SKEW`** | `app_server`, `database`, `replicated_primary`, `replicated_replica`, `message_queue` | Adjusts `LocalClockModel` offset (`[-3_600_000, +3_600_000] ms`) and `driftPpm` (`[-50_000, +50_000]`) using exact `BigInt` math and reschedules affected node-local lease/TTL timers (`clockSkewTimersRescheduled`). Engine `SimTimeUs` remains strictly monotonic and invariant. | Persists until `CLOCK_SKEW_RESET` or matching `durationMs` auto-restore (`activeAutoRestoreFaultId` prevents obsolete timers from overwriting newer skew edits). |
| **`CLOCK_SKEW_RESET`** | Same non-client/non-LB node targets | Resets component local clock offset & drift to `0` and reschedules affected active local timers cleanly. | Immediate or duration auto-restore dispatch. |
| **`DISK_SLOW_IO`** | `database`, `replicated_primary`, `replicated_replica`, `message_queue` | Adds deterministic `addedLatencyMs` + seeded `jitterMs` across `ioScope` (`"WRITES_ONLY"` or `"ALL_IO"`) recorded via `diskSlowIoOps`. | Reverts cleanly at `t + durationUs` (guarded by slow-I/O generation) or `DISK_SLOW_IO_RESTORE`. |
| **`DISK_SLOW_IO_RESTORE`** | Storage targets (`database`, `replicated_primary`, `replicated_replica`, `message_queue`) | Clears active slow-disk latency injections. | Immediate or timed auto-restore dispatch. |
| **`DISK_FAILURE`** | Storage targets (`database`, `replicated_primary`, `replicated_replica`, `message_queue`) | Enters `"FAIL_WRITES"` or `"FAIL_ALL_IO"`: aborts matching writes/IO cleanly with `DISK_IO_ERROR`, atomically aborts `IN_FLIGHT` idempotency keys, fails durable `MQ_ACK` retirement safely without dropping leases, fails `VOLATILE_TAIL_LOSS` periodic WAL flushes (`REPL_PRIMARY_WAL_FLUSH_FAILED`), and fails `DURABLE_WAL` primary writes atomically without phantom acks. | Persists until `DISK_RECOVER` or optional `durationMs` auto-restore. |
| **`DISK_RECOVER`** | Storage targets | Restores healthy disk I/O availability. | Immediate or timed auto-restore dispatch. |
