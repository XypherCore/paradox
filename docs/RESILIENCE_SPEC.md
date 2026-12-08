# PARADOX `v0.4.0` — Resilience, Message Queues & Extended Faults Specification

**Last Updated:** 2026-12-08  
**Target Packages:** `@paradox/resilience`, `@paradox/faults`, `@paradox/components`, `@paradox/protocols`, `@paradox/schema`, `@paradox/branching`, `@paradox/labs`, `@paradox/studio`  
**Authoritative Decisions:** [docs/DECISIONS.md](./DECISIONS.md) (`DEC-029`, `UQ-012`–`UQ-016`)

---

## 1. Architectural Separation & Zero-Drift Baseline

- `@paradox/resilience` (`Layer 1.5`) provides framework-independent state machines, deterministic `BigInt` clock/bucket math, budgets, fault adapters, and `ResilienceMonitor` shared across `@paradox/components` and `@paradox/protocols` while keeping an acyclic dependency DAG.
- Experiments on schema `"1.0.0"` and `"1.1.0"` omit `ResilienceMonitor` and run with zero canonical-hash or PRNG-stream drift relative to `v0.3.1`.
- Resilience configurations (`message_queue`, retries, circuit breakers, token buckets, idempotency caches, and clock/disk faults) require `schemaVersion: "1.2.0"` and `engineCompatibility: ">=0.4.0 <0.5.0"`.

---

## 2. Message Queue Broker Semantics (`MessageQueueComponent`)

1. **Supported Guarantees (`UNVERIFIED_EXACTLY_ONCE_REJECTED`):**
   - Supports `"AT_MOST_ONCE"` (single fire-and-forget dispatch without lease redelivery) and `"AT_LEAST_ONCE"` (lease-tracked redelivery up to `maxDeliveries`).
   - Requests declaring `"EXACTLY_ONCE"` reject deterministically in Zod and semantic validation. Even under `"AT_LEAST_ONCE"`, delivery guarantees remain explicitly bounded by `messageTtlMs`, `maxDeliveries`, `overflowPolicy`, `maxDlqDepth`, and `durabilityMode`.
2. **Lifecycle & Delivery Identities:**
   - Strictly separates **broker admission** (`MQ_ENQUEUE_ACK`, default `producerAckMode: "ON_ENQUEUE"` or opt-in `"ON_CONSUMER_ACK"`), **consumer execution** (`MQ_DELIVER` with unique `deliveryAttemptId`), and **durable settlement** (`MQ_ACK` / `MQ_NACK`).
   - Late `MQ_ACK` / `MQ_NACK` frames carrying obsolete `deliveryAttemptId` tokens (after lease timeout or prior settlement) emit `MQ_STALE_ACK_IGNORED` and never corrupt active deliveries or requeued records.
3. **Capacity, Backpressure & Overflow Policies:**
   - Bounded by `maxQueueDepth` (`<= 10_000`), `maxInFlightDeliveries` (`<= 1_000`), `maxDlqDepth` (`<= 10_000`), and `highWatermarkRatio` (emitting `MQ_BACKPRESSURE_ACTIVE` / `MQ_BACKPRESSURE_CLEARED` edges cleanly).
   - Overflow behavior explicitly follows `REJECT_NEW`, `DROP_OLDEST` (`MQ_MESSAGE_EVICTED`), or `DEAD_LETTER_NEW` (`MQ_DLQ_MOVED`); DLQ saturation obeys `DROP_OLDEST_DLQ` or `REJECT_WHEN_FULL`.
4. **Crash Durability & Settlement Safety:**
   - `IN_MEMORY` queues clear queued/in-flight state upon `NODE_CRASH` (recorded cleanly via `messagesLostOnCrash`).
   - `DURABLE_LOG` queues persist accepted messages across `NODE_CRASH` / `NODE_RECOVER`; if `DISK_FAILURE` (`FAIL_WRITES` / `FAIL_ALL_IO`) interrupts durable `MQ_ENQUEUE` admission, `MQ_ENQUEUE_ACK` rejects (`DISK_IO_ERROR`), and if it interrupts durable `MQ_ACK` retirement (`MQ_SETTLEMENT_DISK_ERROR`), the unretired lease redelivers cleanly rather than silently losing an uncommitted retirement.

---

## 3. Retry Mechanisms, Jitter, Budgets & Safety Guards

1. **Logical Requests vs. Transport Attempts:**
   - `ResilienceMonitor` tracks `logicalRequestsStarted`, `logicalRequestsSucceeded`, and `logicalRequestsFailed` independently from `totalTransportAttempts`, `retryAttemptsSent`, `retrySuccesses`, and `retriesSuppressedByBudget`.
2. **Deterministic Backoff & Isolated PRNG Jitter:**
   - `FIXED` and `EXPONENTIAL` strategies compute base delays in microseconds (`SimTimeUs`) capped at `maxBackoffMs`, modulated deterministically by isolated per-component retry PRNG streams (`NONE`, `FULL`, `EQUAL`, `DECORRELATED`) and clamped against remaining logical `requestTimeoutMs` deadlines (`perAttemptTimeoutMs`).
   - Late replies matching timed-out attempts are suppressed cleanly (`staleAttemptResponsesIgnored`).
3. **Sliding `O(1)` Retry Budget:**
   - Fixed `10`-bucket sliding window (`maxRetryBudgetWindowMs = 60_000 ms`) limits retry amplification when live retries exceed `maxRetryRatio` above `minRetriesInWindow` (`RETRY_BUDGET_EXHAUSTED`).
4. **Uncertain Timeout Write Safety (`allowNonIdempotentWriteRetries` / `retryOnUncertainTimeout`):**
   - Ambiguous timeouts on writes after downstream dispatch never imply local rollback (`logicalRetriesSuppressedForSafety`) and are blocked from automated retry unless both `allowNonIdempotentWriteRetries: true` and `retryOnUncertainTimeout: true` are explicitly configured.

---

## 4. Generation-Aware Circuit Breakers (`CircuitBreaker`)

- Implements bounded circular sliding window (`slidingWindowSize <= 500`, `minimumNumberOfCalls`) + consecutive failure tracking, transitioning deterministically across `CLOSED -> OPEN -> HALF_OPEN -> CLOSED` (`CIRCUIT_BREAKER_STATE_CHANGED`).
- Every state transition advances a monotonic `generation` counter (`probe` permits and in-flight calls tag `breakerGeneration`), guaranteeing that stale failure/timeout replies from an obsolete `CLOSED` or previous `OPEN` epoch never falsely trip or close active recovery cycles (`CIRCUIT_BREAKER_STALE_OUTCOME_IGNORED`).
- Supports `CANONICAL` or `LOCAL_CLOCK` cooldown evaluation (`cooldownClockMode`) and optional `countRateLimitAsFailure`.

---

## 5. Exact `BigInt` Token-Bucket Rate Limiter (`TokenBucketRateLimiter`)

- Represents tokens in fixed-point `BigInt` micro-tokens (`1e6` sub-units per token) alongside `refillNumeratorRemainder` to preserve fractional division remainders across arbitrary `SimTimeUs` step intervals up to `24` virtual hours with zero cumulative truncation drift.
- Supports `REJECT_429` immediate rejection (`RATE_LIMITED_429`) and `QUEUE_UP_TO_CAPACITY` bounded FIFO admission queues where queued waiters **must acquire sufficient tokens upon dequeue before starting execution**.

---

## 6. Write Idempotency & Duplicate-Write Audit (`BoundedIdempotencyCache`)

- Validates composite idempotency keys paired with request operation fingerprints (rejecting fingerprint mismatches with `IDEMPOTENCY_CONFLICT_409`).
- Protects concurrent in-flight writes via `REJECT_IN_FLIGHT_409` or `COALESCE_WAITERS` (`maxWaitersPerKey <= 1_024`) and enforces atomic rollback (`abortInFlight`) whenever `DISK_FAILURE` or local errors prevent write commitment.
- Evaluates entry TTLs against component-local clocks (`LocalClockModel`), distinguishes `VOLATILE` crash loss from `PERSISTENT` committed replay retention, and records audited `duplicateMutationsExecuted` in a bounded LRU map disclosing `writeAuditTruncated` / `writeAuditEvictedCount` explicitly when exceeding configured caps.

---

## 7. Component-Local Clock Skew & Disk I/O Faults + Durability Matrix

1. **Canonical vs. Component-Local Clock (`LocalClockModel`):**
   - `SimTimeUs` in `SimulationEngine` remains strictly monotonic and immune to `CLOCK_SKEW` / `CLOCK_SKEW_RESET` faults.
   - Component-local offset (`[-3_600_000, +3_600_000] ms`) and drift (`[-50_000, +50_000] ppm`) use `BigInt` arithmetic, guard overlapping faults vs timed auto-restores cleanly by `activeAutoRestoreFaultId`, and reschedule active local timers cleanly (`clockSkewTimersRescheduled`, surfacing anomalies such as `MQ_LEASE_EXPIRED_PREMATURELY` via `clockSkewAnomalies`).
2. **Disk I/O Faults (`DiskIoFaultModel`) & Replication Coupling:**
   - `DISK_SLOW_IO` / `DISK_SLOW_IO_RESTORE` add deterministic storage latency across `WRITES_ONLY` or `ALL_IO`; `DISK_FAILURE` (`FAIL_WRITES` / `FAIL_ALL_IO`) / `DISK_RECOVER` abort disk writes cleanly with `DISK_IO_ERROR`.
   - On `ReplicatedPrimary`: `DURABLE_WAL` aborts failed writes atomically before advancing LSN or KV (`0` phantom acks), whereas `VOLATILE_TAIL_LOSS` permits committed RAM entries ahead of periodic `walFlushIntervalMs` and blocks background WAL flush (`REPL_PRIMARY_WAL_FLUSH_FAILED`, `diskWalFlushFailures`) so a subsequent `NODE_CRASH` creates observable `ACKED_WRITE_LOST`.
   - On `ReplicatedReplica`: `FAIL_WRITES` under `PERSISTENT_KV` returns `REPL_DISK_WRITE_FAILED` NACKs cleanly until recovery.

---

## 8. Aggregate Resource Safety & Non-Retroactive Branching

- Schema validation enforces both per-node bounds and workspace-wide aggregate ceilings via `assertAggregateResilienceBudget` (`maxAggregateQueuedMessages: 25_000`, `maxAggregateDlqMessages: 25_000`, `maxAggregateRateLimiterQueueDepth: 10_000`, `maxAggregateIdempotencyEntries: 50_000`, `4 MiB` estimated worst-case snapshot resilience footprint).
- Counterfactual mutations (`UPDATE_RETRY_POLICY`, `UPDATE_CIRCUIT_BREAKER`, `UPDATE_RATE_LIMITER`, `UPDATE_QUEUE_CONFIG`, `UPDATE_IDEMPOTENCY_POLICY`) preserve pre-fork attempts, leases, and historical counters untouched without fabricating retroactive delivery guarantees (`DEC-029`).
