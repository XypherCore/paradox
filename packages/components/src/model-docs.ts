export interface ComponentModelDoc {
  readonly kind: "client" | "load_balancer" | "app_server" | "database" | "network_link";
  readonly title: string;
  readonly summary: string;
  readonly whatIsModeled: readonly string[];
  readonly intentionalAbstractions: readonly string[];
  readonly failureSemantics: readonly string[];
}

export const COMPONENT_MODEL_DOCS: readonly ComponentModelDoc[] = [
  {
    kind: "client",
    title: "Client / Workload Generator",
    summary:
      "Emits deterministic READ/WRITE requests according to constant, Poisson, burst, or finite-batch arrival schedules, with optional retries, circuit breakers, and session consistency tracking.",
    whatIsModeled: [
      "Deterministic or SFC32-seeded inter-arrival intervals",
      "Unique sequential request identifiers and configurable READ/WRITE mix (readRatio)",
      "Exact overall and per-attempt timeout timers cancelled upon response arrival",
      "Configurable retries, backoff jitter, retry budgets, circuit-breaker recovery probes, and idempotency keys"
    ],
    intentionalAbstractions: [
      "TCP handshake, TLS negotiation, HTTP/2 multiplexing, and DNS resolution",
      "Client-side connection pools",
      "Transport-layer congestion control beyond link latency/loss"
    ],
    failureSemantics: [
      "Timeout fires independently if response does not arrive within requestTimeoutMs",
      "Late responses arriving after timeout emit LATE_RESPONSE_IGNORED without altering metrics"
    ]
  },
  {
    kind: "load_balancer",
    title: "Load Balancer",
    summary:
      "Routes incoming requests round-robin across healthy application servers using active network health probes.",
    whatIsModeled: [
      "Round-robin selection across backends currently marked HEALTHY",
      "Active periodic health-check probes transmitted over actual bidirectional network links",
      "Configurable unhealthyThreshold and healthyThreshold state transitions",
      "FAIL_FAST_503 immediate rejection when zero backends are healthy"
    ],
    intentionalAbstractions: [
      "Sticky sessions, least-connections/EWMA routing, and TLS termination CPU cost",
      "Kernel SYN queues and BGP/anycast routing"
    ],
    failureSemantics: [
      "When crashed, drops arriving traffic silently (callers detect failure via timeout) and clears active route correlations",
      "Link cuts between LB and a backend cause health probes to time out and automatically remove the backend from rotation"
    ]
  },
  {
    kind: "app_server",
    title: "Application Server",
    summary:
      "Processes requests using a bounded concurrency worker pool and bounded FIFO wait queue, optionally calling a downstream Database.",
    whatIsModeled: [
      "Finite worker pool (maxConcurrency) and bounded FIFO queue (maxQueueDepth)",
      "Configurable CPU serviceTimeMs plus optional deterministic seeded jitter",
      "Worker concurrency slot remains held while awaiting downstream Database response (modeling thread-pool exhaustion)",
      "Monotonic generation epoch counter isolating post-recovery workers from orphaned pre-crash DB responses"
    ],
    intentionalAbstractions: [
      "Garbage collection pauses, OS context switching, and CPU cache effects",
      "Heap memory OOM dynamics beyond bounded concurrency and queue depth"
    ],
    failureSemantics: [
      "Healthy overload (queue full) immediately returns QUEUE_FULL_503",
      "NODE_CRASH purges volatile queues, aborts active timers, drops arrivals silently, and increments generation upon NODE_RECOVER"
    ]
  },
  {
    kind: "database",
    title: "Database (Abstract Request Store)",
    summary:
      "Abstract single-node read/write store modeling connection concurrency limits and operation latency. Does NOT emulate any commercial DBMS.",
    whatIsModeled: [
      "Differentiated READ vs WRITE processing latency plus optional seeded jitter",
      "Bounded concurrent connection pool (maxConnections) and optional bounded wait queue",
      "Explicit HEALTHY and CRASHED availability states"
    ],
    intentionalAbstractions: [
      "B-tree/LSM page structures, MVCC snapshots, row/table locks, and query optimization",
      "Commercial DBMS specifics (PostgreSQL, MySQL, MongoDB, etc.)",
      "Stateful replication protocols live in dedicated replicated_primary and replicated_replica components"
    ],
    failureSemantics: [
      "When active connections and wait queue are full, immediately returns DB_SATURATED_503",
      "When crashed, drops volatile queued/active work and ignores incoming queries silently"
    ]
  },
  {
    kind: "network_link",
    title: "Bidirectional Network Link",
    summary:
      "Models virtual transport between two nodes with independently configurable forward and reverse channels.",
    whatIsModeled: [
      "Independent forward (source -> target) and reverse (target -> source) latency, jitter, packet loss, FIFO ordering, and connectivity",
      "Directional fault injection (BOTH, FORWARD, or REVERSE)",
      "Exact tracking of every in-flight message for telemetry and interruption handling"
    ],
    intentionalAbstractions: [
      "Packet fragmentation/MTU, TCP congestion control (CUBIC/BBR), switch bufferbloat, and multi-hop IP routing"
    ],
    failureSemantics: [
      "Disconnecting a direction cancels pending in-flight deliveries in that direction and logs MESSAGE_DROPPED_LINK_DOWN without alerting senders",
      "Dropped packets rely on caller timeouts rather than synthetic error callbacks"
    ]
  }
] as const;
