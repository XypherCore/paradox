# PARADOX — Product Specification Summary

**Last Updated:** 2026-12-12  
**Organization:** XypherCore  
**Product:** PARADOX (`PARADOX — Engineered by XypherCore`)  
**Classification:** Developer Infrastructure / Distributed Systems Simulation  
**Authoritative Source:** PARADOX Master Product Specification v1.0 & `v0.1.0`–`v0.5.0` Specs (`CONSENSUS_SPEC.md`)

---

## 1. Product Vision & Core Promise

PARADOX is a deterministic, interactive distributed systems simulation platform allowing engineers to construct virtual infrastructure, execute workloads, inject controlled failures, inspect causal behavior, reproduce experiments, and evaluate alternative architectural designs.

**Foundational Principle:** Complex system behavior must be **observable, reproducible, and experimentally testable**.

**Core Promise:**
- PARADOX is **not** an architecture diagramming tool with decorative animated lines.
- Every visual health indicator, edge message activity pulse, causal link, and metric chart originates strictly from actual simulation state or recorded simulation events.
- Technical correctness takes precedence over simplified presentation at every layer.

---

## 2. Target Audiences

### Primary Audience
- Distributed systems engineers
- Backend infrastructure engineers
- Site reliability engineers (SREs)
- Software architects

### Secondary Audiences (Progressive)
- Backend developers
- Computer science students
- System design interview candidates
- Engineering educators and technical organizations

---

## 3. Architectural & Execution Principles

1. **Engine-first development:** Simulation logic executes identically in headless Node.js test harnesses and browser Web Workers.
2. **Framework-independent core:** `@paradox/core` has zero UI, DOM, React, or network dependencies.
3. **Deterministic execution:** Identical experiment definitions, seeds, recorded commands, and engine versions produce identical canonical event traces and final states.
4. **Explicit, versioned definitions:** Experiments are declarative, portable JSON separated from large execution traces.
5. **Bounded execution:** Strict topology, queue, event, memory, and time bounds protect against runaway simulations.
6. **Local-first, zero paid infrastructure:** Technical preview (`v0.1.0`) executes 100% locally in the browser with IndexedDB persistence—no cloud DB, auth, backend API, payments, or AI features.

---

## 4. Scope Boundary: `v0.1.0` Public Technical Preview vs. Post-Preview

### Included in `v0.1.0` (Public Technical Preview)
1. Executable virtual infrastructure topology (`Client`, `LoadBalancer`, `ApplicationServer`, `Database`, `BidirectionalNetworkLink`).
2. Deterministic discrete-event simulation engine with pause, single-event step, reset, and reproducible rerun.
3. Single-attempt client workload patterns (`constant`, `poisson`, `burst`, `finite_batch`) with explicit timeouts.
4. Controlled faults (`NODE_CRASH`, `NODE_RECOVER`, `LINK_DISCONNECT`, `LINK_RECONNECT`, `LINK_LATENCY_SPIKE`, `LINK_PACKET_LOSS`) with `BOTH | FORWARD | REVERSE` directional targeting in schema/engine (Studio quick-fault default `BOTH`) plus capacity saturation.
5. Observable system state, causal trace chains, and explicitly defined simulated metrics.
6. Local persistence via IndexedDB + validated declarative JSON import/export.
7. Curated deterministic reference experiments (`@paradox/labs`).
8. Transparent in-app model documentation detailing what is modeled vs intentionally abstracted away.

### Explicitly Excluded / Beyond `v0.5.0`
- **Paxos, Pre-Vote, ReadIndex, clock-based leases, dynamic cluster membership (`ADD_NODE`/`REMOVE_NODE`), snapshot log compaction, and Byzantine consensus** (`CONSENSUS_SPEC.md`, `UQ-017`–`UQ-023`)
- **Cloud workspaces, multi-user collaboration, authentication, payments, AI assistants, real infrastructure connectors** (not planned; subject to explicit future product approval)

*Note:* `v0.2.0` (Divergence checkpoints, timeline branching & comparison), `v0.3.0` (Primary-replica replication, epoch log recovery & consistency guarantees), `v0.3.1` (IndexedDB `v3` scoped storage isolation), `v0.4.0` (Message queues, retries/budgets, circuit breakers, rate limits, idempotency, clock skew & disk faults), and `v0.5.0` (Canonical fixed-membership Ongaro/Ousterhout Raft consensus, 5-safety invariant verification, Consensus Studio workbench, bounded state exploration & labs `20`–`29` across `P5.0`–`P5.6`) are implemented cleanly in offline-local Studio + headless Node builds.

---

## 5. Visual Identity & Confidentiality Requirements

- **Instrument Aesthetic:** Near-black graphite backgrounds, industrial charcoal panels, crisp hairline borders, monospaced tabular telemetry, restrained sans-serif headings, cold electric-blue interaction accents, semantic operational green / degradation amber / failure red indicators.
- **Anti-Patterns Forbidden:** Decorative gradients, heavy glassmorphism, idle/fake traffic animations, generic SaaS dashboard widgets, or fabricated metrics.
- **Branding:** Subtle footer/header badge **`PARADOX — Engineered by XypherCore`**.
- **Confidentiality Warning:** Studio and JSON Import/Export surfaces must explicitly warn users **not** to enter confidential production configurations, internal hostnames, or credentials.

---

## 6. Definition of Success

- **Technical Success:** Engineers can design, run, pause, step, fault-inject, inspect, export, and deterministically reproduce meaningful distributed-system failure scenarios through a verifiable engine.
- **Commercial Readiness Foundation:** Independent engineers and technical teams demonstrate recurring utility without requiring server-side lock-in, preserving an optional future open-core model without premature licensing or monetization changes.
