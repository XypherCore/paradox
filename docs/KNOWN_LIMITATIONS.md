# PARADOX `v0.1.0` — Known Limitations & Scope Boundaries

**Applies To:** `release/v0.1.0` (Public Technical Preview)  
**Last Updated:** 2026-11-30

---

## 1. Intentional Simulation Model Abstractions (`v0.1.0`)

1. **Single-Attempt Client Semantics:** Clients emit independent `READ` and `WRITE` operations with exact timeout tracking (`requestTimeoutMs`). Client retries, backoff/jitter, and retry budgets are intentionally excluded until `v0.4.0`.
2. **No Circuit Breakers, Rate Limiters, or Message Queues:** Resilient backoff/circuit-breaking policies and asynchronous broker queues (`MessageQueue`) arrive in `v0.4.0`. Internal bounded FIFO wait queues exist inside `ApplicationServer` and `Database` only.
3. **Abstract Single-Node Database:** `DatabaseComponent` models concurrent connection slots, wait queue depth, and differentiated `readLatencyMs`/`writeLatencyMs` latencies. It does **not** simulate PostgreSQL/MySQL/MongoDB storage engines, B-trees, WAL durability, MVCC snapshots, locks, or query planners. Primary-replica replication and consistency protocols defer to `v0.3.0`, and consensus (`Raft`) defers to `v0.5.0`.
4. **Transport Abstractions:** `BidirectionalNetworkLinkComponent` models independent forward/reverse propagation delay, seeded jitter, packet loss, FIFO option, and directional disconnections. TCP congestion windows, SYN backlogs, DNS, TLS handshakes, and packet fragmentation are intentionally omitted.
5. **Structural Edit Lock During Active Runs:** Structural edits (adding/removing/reconnecting nodes or editing node/link capacities and latencies) are disabled while `runStatus !== "IDLE"`. Fault injection remains active during `RUNNING` and `PAUSED` via deterministically anchored `RecordedCommand`s. Timeline checkpoints and explicit branch mutations arrive in `v0.2.0`.

---

## 2. Deterministic vs. Nondeterministic Termination

1. **Deterministic Completions & Limits (`COMPLETED_BY_CONDITION`, `ABORTED_LIMIT_EXCEEDED`):** Depend exclusively on virtual time, sequence numbers, zero-time cycle guard (`maxSameTimestampEvents`), and event limits (`maxSimulationEvents`, `maxPendingEvents`).
2. **Nondeterministic Safety Interruptions (`ABORTED_SAFETY_TIMEOUT`, `ABORTED_USER_CANCEL`):** Wall-clock worker watchdogs and operator cancellations depend on host execution speed and timing. Aborted runs are flagged explicitly and must never be compared for cross-run hash equivalence.
3. **Telemetry Frame Throttling:** Studio updates the React UI at most once every `34 ms` (`<= 30 Hz`) during fast/continuous runs while executing simulation slices (`8 ms`) inside the Web Worker. UI frame sampling never affects engine progression or final canonical hashes.

---

## 3. Persistence, Privacy & Browser Runtime Notes

1. **Local Browser Storage Only (`IndexedDB`):** Saved experiments persist strictly inside `paradox-studio-db` on the active browser origin and store declarative `ExperimentDefinitionV1` JSON only (never raw traces or time-series arrays). Private/incognito browsing or browser storage eviction clears local entries cleanly; export critical scenarios via **Import / Export**.
2. **Telemetry & Network Guarantee:** Simulation workers enforce defense-in-depth global API restrictions (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `navigator.sendBeacon`) alongside production HTTP Content Security Policy (`connect-src 'none'`).
3. **Static Hosting Visibility:** Because Studio executes as a static client bundle (target host: Cloudflare Pages Free), compiled JavaScript assets are browser-inspectable even while the Git repository remains private. Never paste confidential production configs, internal endpoints, or credentials into experiments.
4. **Build Chunk Size Advisory:** Studio's primary UI JS chunk (`~725 kB` uncompressed / `~221 kB` gzipped) includes React, React Flow (`@xyflow/react`), and TanStack Virtual. All assets stay well under Cloudflare Pages' `25 MiB` per-file ceiling; code splitting remains an optional post-preview refinement.
5. **Cross-Version Snapshot Compatibility:** Simulation state snapshots are not guaranteed portable across future engine versions; only declarative `ExperimentDefinitionV1` JSON carries semantic versioning.
