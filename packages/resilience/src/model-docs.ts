export interface ResilienceModelDocEntry {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly guaranteesAndSemantics: readonly string[];
  readonly intentionalAbstractions: readonly string[];
  readonly references: readonly string[];
}

export const RESILIENCE_MODEL_DOCS: readonly ResilienceModelDocEntry[] = [
  {
    id: "message_queue",
    title: "Message Queue Broker (AT_MOST_ONCE / AT_LEAST_ONCE)",
    summary:
      "Deterministic bounded FIFO queue supporting consumer capacity limits, high-watermark backpressure, explicit overflow policies, TTL expiration, dead-letter routing, and ON_ENQUEUE vs ON_CONSUMER_ACK producer acknowledgment.",
    guaranteesAndSemantics: [
      "Strictly separates broker acceptance (MQ_ENQUEUE_ACK) from downstream consumer execution and durable settlement (MQ_ACK / MQ_NACK).",
      "Assigns unique per-delivery-attempt identities so late ACKs from expired leases or prior deliveries are rejected cleanly (MQ_STALE_ACK_IGNORED).",
      "AT_LEAST_ONCE retries failed/timed-out consumer deliveries up to maxDeliveries and subject to TTL, overflow policy, and DURABLE_LOG vs IN_MEMORY crash recovery.",
      "Explicitly rejects unverified EXACTLY_ONCE claims."
    ],
    intentionalAbstractions: [
      "Does not model multi-partition Raft consensus, consumer group rebalancing, or cross-broker distributed transactions."
    ],
    references: [
      "M. Kleppmann, Designing Data-Intensive Applications, Ch. 11 (Stream Processing & Delivery Guarantees).",
      "E. Brewer / G. Hohpe & B. Woolf, Enterprise Integration Patterns (Dead Letter Channel, Competing Consumers)."
    ]
  },
  {
    id: "retry_policy",
    title: "Retry Mechanisms, Jitter & Sliding Retry Budgets",
    summary:
      "Separates logical client requests from individual transport attempts with fixed/exponential backoff, seeded deterministic jitter, per-attempt/logical deadline clamping, and O(1) retry budgets.",
    guaranteesAndSemantics: [
      "Request conservation tracks logical request outcomes strictly separately from attempt amplification.",
      "Uncertain write timeouts after local execution never assume rollback and block non-idempotent write retries unless explicitly enabled with allowNonIdempotentWriteRetries + retryOnUncertainTimeout."
    ],
    intentionalAbstractions: [
      "Hedging speculative fan-out is omitted in v0.4.0; retries are strictly sequential per logical request."
    ],
    references: [
      "M. Brooker, 'Exponential Backoff And Jitter', AWS Architecture Blog (2015).",
      "B. Beyer et al., Site Reliability Engineering, Ch. 21 & 22 (Handling Overload & Cascading Failures)."
    ]
  },
  {
    id: "circuit_breaker",
    title: "Generation-Aware Circuit Breaker (CLOSED / OPEN / HALF_OPEN)",
    summary:
      "Deterministic caller-side fail-fast breaker gating traffic via circular failure windows, timed cooldown transitions, bounded half-open probes, and generation-tagged outcome correlation.",
    guaranteesAndSemantics: [
      "Every state transition advances generation so stale in-flight timeouts or responses from obsolete breaker states cannot corrupt active recovery probes."
    ],
    intentionalAbstractions: [
      "Slow-call duration percentiles beyond timeout errors use failed/timeout classification rather than separate adaptive latency histograms."
    ],
    references: [
      "M. Nygard, Release It! Design and Deploy Production-Ready Software (2nd Ed., Circuit Breaker pattern)."
    ]
  },
  {
    id: "token_bucket",
    title: "Exact-Remainder Token Bucket Rate Limiter",
    summary:
      "Deterministic BigInt micro-token bucket preserving exact sub-microsecond refill remainders across arbitrary virtual time steps, supporting reject-429 and bounded wait queues.",
    guaranteesAndSemantics: [
      "Queued requests must acquire sufficient tokens upon dequeue before execution.",
      "Fractional division remainders stay preserved cleanly across arbitrary step sizes with zero cumulative drift."
    ],
    intentionalAbstractions: [
      "Per-tenant distributed Redis rate synchronization is intentionally out of scope for single-node token buckets."
    ],
    references: [
      "J. Turner, 'New directions in communications (or which way to the information age?)', IEEE Communications Magazine (1986) — Leaky/Token Bucket shaping."
    ]
  },
  {
    id: "idempotency_cache",
    title: "Bounded Idempotency Cache & Duplicate-Write Audit",
    summary:
      "Deduplicates retried and concurrent overlapping writes using request fingerprints, IN_FLIGHT waiter coalescing or 409 conflict rejection, local-clock TTL expiry, and crash durability.",
    guaranteesAndSemantics: [
      "Detects concurrent duplicate requests while the original operation stays IN_FLIGHT and validates request fingerprints against reused idempotency keys (IDEMPOTENCY_CONFLICT_409).",
      "Separates VOLATILE cache loss on crash from PERSISTENT committed replay retention."
    ],
    intentionalAbstractions: [
      "Logical write-key duplicate auditing uses a bounded LRU set with explicit truncation flags when configured caps are exceeded."
    ],
    references: [
      "P. Helland, 'Idempotence Is Not a Medical Condition', ACM Queue (2012)."
    ]
  },
  {
    id: "clock_skew_and_disk",
    title: "Component-Local Clock Skew & Disk I/O Faults",
    summary:
      "Injects deterministic per-node clock offset/drift (decoupled from canonical SimTimeUs), slow disk I/O latency, and fail-writes/fail-all-IO storage faults.",
    guaranteesAndSemantics: [
      "Engine canonical virtual clock SimTimeUs remains invariant under CLOCK_SKEW while affected node timers reschedule accurately.",
      "Disk failures preserve atomicity on DURABLE_WAL primaries while stalling background flushes cleanly under VOLATILE_TAIL_LOSS."
    ],
    intentionalAbstractions: [
      "Does not simulate TrueTime hardware uncertainty bounds, NTP stratum topology, or filesystem block bit-rot."
    ],
    references: [
      "L. Lamport, 'Time, Clocks, and the Ordering of Events in a Distributed System', CACM (1978).",
      "M. Zheng et al., 'Torturing Databases for Fun and Profit', OSDI (2014)."
    ]
  }
] as const;
