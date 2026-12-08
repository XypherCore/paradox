# PARADOX — Infrastructure Component & Protocol Model Specifications

**Last Updated:** 2026-12-08  
**Principle:** Every component explicitly documents **What It Models**, **What It Intentionally Abstracts Away**, **Concurrency/State Semantics**, and **Failure Semantics**. Do not represent abstract component models as commercial database or broker products.

*`v0.2.0` / `v0.3.0` / `v0.4.0` Extensions & Branch Reconfiguration Support:* All 5 core components plus `v0.3.0` replication components and `v0.4.0` `MessageQueueComponent` support deterministic post-fork parameter mutations (`reconfigureWorkload`, `reconfigure` LB targets, `reconfigureCapacity` with FIFO scale-up backfill and non-destructive capacity scale-down, `reconfigureProcessing`, `reconfigureDirectionParams`, `reconfigureReplicationPolicy`, `reconfigureReadConsistency`, `reconfigureReadSplit`, plus `UPDATE_RETRY_POLICY`, `UPDATE_CIRCUIT_BREAKER`, `UPDATE_RATE_LIMITER`, `UPDATE_QUEUE_CONFIG`, and `UPDATE_IDEMPOTENCY_POLICY`) and safe `onRemoved` causal entity drain (`REMOVED` metrics/downtime freezing + `BRANCH_MUTATION_PACKET_DROPPED` handling in `LinkDirectory.sendOverLink` without fabricating historical or pre-fork retroactive state). `ClientWorkloadComponent` maintains per-session replication watermarks (`highestAckedWriteEpoch/Lsn`, `highestCompletedReadEpoch/Lsn`, optional `keySpaceSize`/`sessionCount`/`operationConsistency`) alongside resilient retry/circuit-breaker/idempotency tracking, and `ApplicationServerComponent` supports read/write target separation (`downstreamWriteTargetId`, `downstreamReadTargets[]`, `readRoutingPolicy`) and queue consumer delivery (`MQ_DELIVER`).

---

## 1. `v0.1.0` Core Infrastructure Components (`@paradox/components`)

### 1.1 Client / Workload Generator (`ClientWorkloadComponent`)

- **Configuration Parameters:**
  - `targetId`: ID of downstream node (`LoadBalancer` or `ApplicationServer`) connected via a `BidirectionalNetworkLink`.
  - `arrivalPattern`: `'constant' | 'poisson' | 'burst' | 'finite_batch'`.
  - `rateRps`: requests per second (`> 0`).
  - `burstConfig?`: `{ burstRateRps, burstDurationMs, quietDurationMs }` (for `'burst'`).
  - `maxRequests?`: integer limit (required for `'finite_batch'`, optional ceiling otherwise).
  - `requestTimeoutMs`: timeout duration (`> 0`) after emission.
  - `readRatio`: float in `[0, 1]` (default `0.8`), determining `READ` vs `WRITE` abstract operation tag via client PRNG stream.
  - **Retry Policy (`v0.1.0`):** Strictly **single-attempt** (no automatic retries in `v0.1.0`; retries arrive in `v0.4.0`).

- **What It Models:**
  - Deterministic/seeded inter-arrival times (`constant` fixed delta `1_000_000 / rateRps` rounded deterministically; `poisson` exponential variates `-ln(1 - u) / ratePerUs` drawn from component SFC32 stream).
  - Unique deterministic request IDs (`${clientId}-req-${counter}`).
  - Independent `REQUEST_TIMEOUT` timer scheduled at `sentAtUs + timeoutUs`.
  - Exact single terminal outcome per request: `COMPLETED`, `FAILED_TIMEOUT`, or `FAILED_REJECTED`.

- **What It Intentionally Abstracts Away:**
  - TCP handshake / TLS negotiation, HTTP/2 multiplexing, client-side connection pooling, DNS resolution, and client retries (`v0.4.0`).

- **Failure Semantics:**
  - If response arrives before timeout: cancels `REQUEST_TIMEOUT` event in `O(log N)`, transitions request to `COMPLETED`, records exact latency `now - sentAtUs`.
  - If error response (`503 Queue Full`, `503 No Healthy Backends`, `503 DB Saturated`) arrives before timeout: cancels `REQUEST_TIMEOUT`, transitions to `FAILED_REJECTED`.
  - If `REQUEST_TIMEOUT` fires first: marks request `FAILED_TIMEOUT`. Any delayed response arriving afterward emits `LATE_RESPONSE_IGNORED` in trace and never alters metrics or completion counts.

---

### 1.2 Load Balancer (`LoadBalancerComponent`)

- **Configuration Parameters:**
  - `targets`: ordered array of backend `ApplicationServer` node IDs.
  - `routingPolicy`: `'round_robin'` (v0.1.0).
  - `healthCheck`: `{ enabled: boolean, intervalMs: number, timeoutMs: number, unhealthyThreshold: number, healthyThreshold: number }`.
  - `noHealthyBackendPolicy`: `'FAIL_FAST_503'` (default; immediate rejection when all targets are `UNHEALTHY`).

- **What It Models:**
  - Stateless L7-style request forwarding over configured bidirectional links to selected healthy backend, plus correlation mapping `(requestId -> clientSourceId, ingressLinkId)` to route returning responses back to the originating client.
  - **Active health checks over real network links:** Every `intervalMs`, LB sends a `HEALTH_PROBE` message over the actual `BidirectionalNetworkLink` to each backend and schedules a probe timeout (`timeoutMs`).
    - Consequently, a network link cut (`FORWARD` or `REVERSE` disconnected) or backend crash causes consecutive probes to fail, flipping the backend from `HEALTHY` -> `UNHEALTHY` after `unhealthyThreshold` consecutive misses.
    - Recovery requires `healthyThreshold` consecutive successful probes after the backend or link recovers.

- **What It Intentionally Abstracts Away:**
  - Sticky sessions, least-connections/EWMA adaptive routing, TLS termination CPU cost, BGP anycast, and kernel SYN backlogs.

- **Failure Semantics:**
  - If LB is `CRASHED`: incoming messages delivered by ingress links drop silently (`NODE_UNAVAILABLE_DROPPED`); health probes pause; active correlation table wipes; callers fail via their own timeouts.
  - On `NODE_RECOVER`: LB starts clean (`HEALTHY` node state, empty correlation table, targets re-initialized for fresh health probing).
  - When all targets are `UNHEALTHY`: LB immediately returns `NO_HEALTHY_BACKENDS_503` to caller.

---

### 1.3 Application Server (`ApplicationServerComponent`)

- **Configuration Parameters:**
  - `serviceTimeMs`: base local CPU/processing time (`>= 0`).
  - `serviceJitterMs?`: optional deterministic seeded uniform/clamped jitter (`>= 0`).
  - `maxConcurrency`: positive integer (`>= 1`) worker/thread slots.
  - `maxQueueDepth`: non-negative integer (`>= 0`) bounded FIFO queue capacity.
  - `downstreamTargetId?`: optional `Database` node ID.

- **What It Models:**
  - **Worker Pool + Bounded FIFO Queue:**
    - If `activeWorkers < maxConcurrency`: request acquires 1 slot immediately (`utilized = activeWorkers / maxConcurrency`).
    - Else if `queue.length < maxQueueDepth`: request enters bounded FIFO queue (`REQUEST_QUEUED`).
    - Else (`queue.length >= maxQueueDepth`): server actively rejects immediately with `QUEUE_FULL_503`.
  - **Realistic Downstream Blocking (Thread-Pool Exhaustion):**
    - If `downstreamTargetId` is configured, server executes local pre-processing (`serviceTimeUs`), then sends a `DB_OP` over the link to the Database **while continuing to hold its concurrency slot** until the DB response arrives (or the server crashes, or an optional server-side downstream timeout fires if configured). This authentically models cascading thread-pool exhaustion when downstream DB latency spikes!
    - On slot release (completion or downstream failure), server immediately dequeues the head of the FIFO queue (`nextReq`) and acquires the slot for it.

- **What It Intentionally Abstracts Away:**
  - Garbage collection pauses, OS context switching, CPU cache effects, non-blocking event-loop vs thread-per-request internals, memory heap exhaustion (modeled via bounded concurrency + queue limits).

- **Failure Semantics (`generation` Epoch Guard):**
  - Server maintains a monotonic `generation` integer (incremented on every `NODE_RECOVER`).
  - On `NODE_CRASH`:
    - All queued requests in volatile RAM are discarded (`REQUEST_LOST_IN_CRASH`).
    - All active processing timers (`SERVICE_COMPLETE`) are cancelled in the event heap.
    - Active worker slots reset to `0`; server stops accepting new requests (arrivals drop silently so callers hit real timeouts).
  - On `NODE_RECOVER`:
    - `generation += 1`; state returns `HEALTHY` with `activeWorkers = 0`, `queue = []`.
    - Any stale downstream DB response carrying an older `generation < currentGeneration` is discarded safely as `ORPHANED_RESPONSE_IGNORED` without corrupting post-recovery worker slot counts!

---

### 1.4 Database (`DatabaseComponent`)

- **Configuration Parameters:**
  - `readLatencyMs`: deterministic base read execution latency (`>= 0`).
  - `writeLatencyMs`: deterministic base write execution latency (`>= 0`).
  - `latencyJitterMs?`: optional seeded jitter (`>= 0`).
  - `maxConnections`: positive integer (`>= 1`) concurrent operation limit.
  - `maxQueueDepth`: non-negative integer (`>= 0`) waiting connection/query queue (default `0` or configurable bounded queue).

- **Explicit Non-Commercial Disclaimer:**
  - Models an **abstract single-node request-processing store**. It does **NOT** represent PostgreSQL, MySQL, MongoDB, Cassandra, or any specific commercial database product.

- **What It Models:**
  - Differentiated read vs write processing latency, bounded concurrent connections (`maxConnections`), optional bounded wait queue, and explicit `HEALTHY` / `CRASHED` availability states.

- **What It Intentionally Abstracts Away:**
  - B-tree/LSM storage layouts, WAL/fsync durability, MVCC snapshots, row/table lock contention, query optimizer plans, buffer cache hit ratios, and replication (`v0.3.0`).

- **Failure Semantics:**
  - If `activeConnections >= maxConnections` and `queue.length >= maxQueueDepth`: immediately returns `DB_SATURATED_503` to caller.
  - If `CRASHED`: drops volatile queue and active ops, ignores incoming queries (dropping silently so App Server holds slot until timeout or caller timeout fires).

---

### 1.5 Bidirectional Network Link (`BidirectionalNetworkLinkComponent`)

- **Configuration Parameters (`endpointA = sourceId`, `endpointB = targetId`):**
  - `forward` (`sourceId -> targetId`) and `reverse` (`targetId -> sourceId`), each independently configured with `LinkDirectionConfig`:
    - `baseLatencyMs`: propagation/serialization delay (`>= 0`).
    - `jitterMs`: seeded non-negative jitter (`>= 0`).
    - `packetLossRate`: probability in `[0, 1]` evaluated via directional PRNG stream (`${linkId}:forward` or `${linkId}:reverse`).
    - `connectivity`: `'CONNECTED' | 'DISCONNECTED'`.
    - `preserveFifoOrder`: boolean (default `true`; enforces `deliverAtUs = Math.max(lastScheduledDeliverAtUsForDirection, now + delayUs)` so jitter never reorders packets within a TCP-like stream unless disabled).

- **What It Models:**
  - Independent directional latency, jitter, packet drop probability, FIFO ordering, and asymmetric or symmetric link cuts (`BOTH | FORWARD | REVERSE`).
  - In-flight message registry per direction tracking `{ messageId, sentAtUs, deliverAtUs, eventId }`.

- **What It Intentionally Abstracts Away:**
  - Packet fragmentation/MTU, congestion control (CUBIC/BBR), switch buffer bloat, BGP convergence, and multi-hop routing tables.

- **Failure Semantics (In-Flight Handling on Interruption):**
  - When a direction transitions to `DISCONNECTED` at time `t`:
    - All currently in-flight messages in that direction are removed from the registry, their `NETWORK_DELIVERY` events are cancelled in the event queue, and `MESSAGE_DROPPED_LINK_DOWN` is recorded in `@paradox/trace` **without sending any notification back to the sender** (callers detect loss authentically via request timeouts!).
  - When `LINK_LATENCY_SPIKE` alters latency on a direction:
    - Existing in-flight messages retain their already-scheduled `deliverAtUs` (or advance only if FIFO clamping pushes newly sent packets behind them); newly dispatched messages use the updated latency immediately.

---

## 2. `v0.3.0` Replication & Consistency Models (`@paradox/protocols`)

Implemented in full inside `@paradox/protocols` (see detailed behavioral rules, assumptions, safety/liveness proofs, and counterexamples in [`docs/REPLICATION_CONSISTENCY_SPEC.md`](./REPLICATION_CONSISTENCY_SPEC.md) and Studio's `PROTOCOL_MODEL_DOCS` registry):

- **`ReplicatedPrimaryComponent` (`kind: "replicated_primary"`):** Fixed-primary versioned KV store + monotonic `(epoch, lsn)` WAL supporting `ASYNC` (`LEADER_ONLY`), `SEMI_SYNC` (`SYNC_QUORUM`), and `SYNC_ALL` (`SYNC_ALL`) across explicit `LOG_RECEIVED` vs `APPLIED` standby stages, `DURABLE_WAL` vs `walFlushIntervalMs`-periodic `VOLATILE_TAIL_LOSS`, Option A `RETURN_TIMEOUT_KEEP_LOCAL` uncertain write ack timeouts without synthetic rollback, stale-epoch ACK/NACK fencing, and periodic batched replica catch-up reconciliation (`FIXED_LEADER_LOG_RECONCILE`).
- **`ReplicatedReplicaComponent` (`kind: "replicated_replica"`):** Asynchronous log receiver & applier separating `receivedLsn` from `appliedLsn`, handling duplicate ignore, bounded `maxOutOfOrderBuffer` buffering + `REPL_NACK_GAP` recovery, divergent tail truncation/replay, `PERSISTENT_KV` vs `VOLATILE_RESET` crash behavior, read-only write rejection (`READ_ONLY_REPLICA`), and explicit read consistency enforcement (`EVENTUAL`, `MONOTONIC_READS`, `READ_YOUR_WRITES`, `PRIMARY_LOCAL_READ` via `SERVE_ANYWAY`, `FAIL_UNMET_503`, `WAIT_FOR_LSN`, or `FORWARD_TO_PRIMARY`).
- **`ReplicationConsistencyMonitor` (`__paradox_repl_monitor__`):** Separates `expectedStaleReads`, weak-mode `observedSessionAnomalies`, enforced contract violations, and `ACKED_WRITE_LOST` with full deterministic snapshot/restore support.

---

## 3. `v0.4.0` Resilience & Queue Models (`@paradox/resilience`, `@paradox/components`, `@paradox/protocols`)

*(Full normative behavioral specification in [docs/RESILIENCE_SPEC.md](./RESILIENCE_SPEC.md) governed by `DEC-029`.)*

- **Shared Layer 1.5 Primitives (`@paradox/resilience`):**
  - `TokenBucketRateLimiter`: Exact `BigInt` micro-token arithmetic (`refillNumeratorRemainder`) preventing cumulative truncation drift across arbitrary intervals up to `24h`, paired with bounded admission queues enforcing token acquisition strictly prior to execution.
  - `CircuitBreaker`: Deterministic `CLOSED`/`OPEN`/`HALF_OPEN` state machine with monotonic `generation` probe correlation rejecting obsolete stale outcomes (`CIRCUIT_BREAKER_STALE_OUTCOME_IGNORED`).
  - `RetryPolicyEngine` & `RetryBudgetTracker`: Logical-request vs transport-attempt separation, isolated PRNG jitter streams (`NONE`/`FULL`/`EQUAL`/`DECORRELATED`), `10`-bucket `O(1)` sliding retry budget, and explicit blocking of non-idempotent/uncertain-timeout retries (`logicalRetriesSuppressedForSafety`) unless explicitly enabled.
  - `BoundedIdempotencyCache`: Fingerprint-validated composite keys, concurrent `IN_FLIGHT` protection (`COALESCE_WAITERS` or `IDEMPOTENCY_IN_FLIGHT_409`), atomic abort on storage error, `PERSISTENT` vs `VOLATILE` crash durability, and bounded duplicate-write audit LRU disclosing truncation explicitly.
  - `LocalClockModel` & `DiskIoFaultModel`: Canonical-clock-decoupled `BigInt` node-local skew/drift (`CLOCK_SKEW*`), timer rescheduling, auto-restore precedence, and explicit slow/failing storage faults (`DISK_SLOW_IO*`, `DISK_FAILURE`, `DISK_RECOVER`).
  - `ResilienceMonitor` & `assertAggregateResilienceBudget`: Disjoint lifecycle metrics (`RESILIENCE_MONITOR_ID`) and workspace-wide aggregate memory ceiling enforcement (`4 MiB`).
- **`MessageQueueComponent` (`@paradox/components`):** Bounded FIFO broker supporting `AT_MOST_ONCE` and lease-bounded `AT_LEAST_ONCE` (explicitly rejecting unverified `EXACTLY_ONCE`), `ON_ENQUEUE` / `ON_CONSUMER_ACK` modes, unique `deliveryAttemptId` lease correlation, `REJECT_NEW`/`DROP_OLDEST`/`DEAD_LETTER_NEW` overflow, bounded DLQ, high-watermark backpressure, local-clock lease rescheduling, and `IN_MEMORY` vs `DURABLE_LOG` crash/disk settlement behavior.

---

## 4. Post-`v0.4.0` Protocol Roadmap (`v0.5.0`)

*(Interfaces deferred strictly to `release/v0.5.0` per [docs/RELEASES.md](./RELEASES.md).)*

- **`v0.5.0` — Coordination & Consensus (`@paradox/protocols`):**
  - `RaftNodeComponent`: explicit terms, persistent `currentTerm`/`votedFor`/`log[]` preserved across crashes, `RequestVote`/`AppendEntries` RPCs over bidirectional links, Election Safety / Log Matching / Leader Completeness / State Machine Safety property checks. Never misrepresent simplified voting as Raft or Paxos.
