# PARADOX — Verification & Testing Strategy

**Last Updated:** 2026-12-15

---

## 1. Verification Philosophy & Honesty Rule

1. **No Registry-Based Compatibility Claims:** Package metadata or search checks performed during `v0.0.1` do **not** constitute verified runtime compatibility. Actual compatibility must be proven in `v0.1.0` Phase P1.1 through clean `pnpm install --frozen-lockfile`, `typecheck`, `lint`, `build`, and test execution.
2. **Engine-First Verification:** Behavioral and determinism proofs run directly in Vitest against `@paradox/*` packages before UI integration, then execute identically inside Web Workers and Chromium via Playwright.

---

## 2. Automated Test Tiers

### Tier 1: Toolchain & Static Integrity Gate (Every Phase)
```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint
```

### Tier 2: Unit, Behavioral & Property Tests (`pnpm test` via Vitest)
- **DES Kernel (`@paradox/core`):**
  - Indexed binary min-heap total ordering across `(timestampUs, priority, seq)` and `O(log N)` cancellation without phantom heap growth.
  - `CAUSAL_TIME_VIOLATION` thrown on past-timestamp scheduling.
  - Zero-time cycle guard triggers deterministically at exact `maxSameTimestampEvents` boundary.
  - `SFC32` + `SplitMix32` stream isolation (altering stream B leaves stream A draws untouched) and `snapshot()`/`restore()` bit-exact PRNG state parity.
- **Components & Faults (`@paradox/components`, `@paradox/faults`):**
  - Single-attempt client timeout cancellation on timely completion vs `LATE_RESPONSE_IGNORED` on late arrival.
  - App Server holding concurrency slot across downstream DB latency spike -> FIFO queue saturation -> `QUEUE_FULL_503` rejection -> cascading timeout.
  - App Server `NODE_CRASH` drops volatile queues, aborts timers, and `generation` guard drops orphaned DB responses post-recovery.
  - LB active probes over real bidirectional links mark crashed/disconnected backends `UNHEALTHY` after `unhealthyThreshold` and restore after `healthyThreshold`.
  - Bidirectional link faults (`FORWARD`, `REVERSE`, `BOTH`): `FORWARD` cut drops requests silently while `REVERSE` cut allows server/DB processing yet drops responses silently!
- **Schema & Security (`@paradox/schema`):**
  - Rejects invalid JSON, `> 2 MiB` payloads, depth `> 32`, `__proto__`/`constructor`/`prototype` keys, self-loops, dangling targets, negative latencies, and unsupported schema versions.

### Tier 3: Determinism Equivalence Matrix (Mandatory Gate)
Every reference experiment in `@paradox/labs` must assert **byte-identical canonical trace & final state SHA-256 digests** across all 4 execution modes:
1. **Repeat Run Parity:** Run A === Run B (same definition + seed + recorded commands).
2. **Stepping Parity:** Continuous `runToCompletion()` === single-event `step()` loop.
3. **Checkpoint/Restore Parity:** `run(N steps) -> snapshot() -> restore() -> run(remaining)` === uninterrupted `runToCompletion()`.
4. **Live Command Replay Parity:** Interactive run injecting live faults at specific `(atTimeUs, afterSeq)` === fresh run replaying exported `recordedCommands[]`.
5. **Cross-Runtime Parity:** Headless Node.js execution === `@vitest/web-worker` execution === Chromium Web Worker execution.

*Explicit Rule:* Runs ending with nondeterministic `ABORTED_SAFETY_TIMEOUT` or `ABORTED_USER_CANCEL` are **never** compared for canonical digest equivalence and must assert explicit aborted status.

### Tier 4: Browser E2E & Security Tests (`pnpm test:e2e` via Playwright)
Executed against production Vite static build (`vite preview` / static server enforcing production CSP `connect-src 'none'`):
1. **End-to-End Experiment Lifecycle:** Select reference lab (`03-node-crash-failover`), start run, observe live canvas health transitions & in-flight markers, pause, single-step, inject manual `NODE_CRASH`, verify red failure indicators, causal trace ancestor chain, and updated metrics.
2. **Structural Lock Guard:** Verify topology/capacity edits are disabled during `RUNNING`/`PAUSED` until `Reset`.
3. **IndexedDB Persistence:** Save modified experiment, reload browser page, verify saved experiment restores intact.
4. **Export / Import Round-Trip:** Export JSON, reset workspace, re-import JSON, rerun, verify identical final metrics and trace summary.
5. **Network Isolation Audit:** Playwright `page.on('request')` and `page.on('requestfailed')` assert **zero outbound non-origin network requests** and zero CSP violations during app usage, branching, comparison, and simulation execution.
6. **Accessibility & Viewport Checks:** Keyboard controls (`Space`, `.`, `C`, `R`, `Escape`), accessible native `<dialog>` modals (`ModelDocsModal`, `ImportExportModal`, `ForkMutateModal`), zero console errors, layout verified at `1440x900` and `1024x768`, plus continuous visibility smooth-drag test.
7. **`v0.2.0` Checkpointing, Branching & Workspace Bundle E2E (`tests 8–10`):**
   - Manual + `ON_FAULT_INJECTION` pre-fault auto-checkpoint capture, `Fork & Mutate` DB scale-up counterfactual, live `Branch Compare` deltas + SVG overlays + `firstDivergence`/`firstOperationalDivergence` + `SHARED_HORIZON`/`FULL_RUN` window toggle.
   - IndexedDB `v2` workspace save/reload restoration + `Resume` deterministic hash match, plus `Workspace Bundle v2.0.0` download/file-upload round-trip verification.
   - Lock-banner `"Fork & Mutate From Here"` workflow and checkpoint Pin/Unpin + dependent-branch Cascade Delete confirmation flow, plus `EventStreamTab` mutation filtering and `ImportExportModal` `IDLE` guard.
   - `v0.3.0` Replication E2E (`tests 12–14`): Lab 06 (`ASYNC` stale reads & session anomalies) and Lab 09 (`VOLATILE_TAIL_LOSS` primary crash + `ACKED_WRITE_LOST`) verification in live inspector KV/OOO/Monitor cards & `6` SVG charts, Lab 11 counterfactual replication branching (`UPDATE_REPLICATION_POLICY` + `UPDATE_READ_CONSISTENCY`) + `BranchCompareTab` replication deltas + `"1.1.0"` IndexedDB `v2`/`v3` reload continuation parity, `ModelDocsModal` protocol boundaries + single Close control + `1024x768` check.
   - `v0.3.1` Persistence Isolation & Migration E2E (`tests 15–16`): concurrent multi-experiment `Lab 01` (`"1.0.0"`) + `Lab 06` (`"1.1.0"`) IndexedDB `v3` save/reload/replay parity with bijective `storageKey` scoping, plus real Chromium `paradox-studio-db` `v2 -> v3` atomic upgrade, `schemaVersion` repair, and incompatible workspace row preservation.
   - `v0.4.0` Resilience E2E (`tests 17–18`): Adding `MessageQueue` (`"1.2.0"` upgrade), inspecting `ModelDocsModal` (`v0.4.0 — Resilience`), verifying target-scoped `DISK_FAILURE` / `CLOCK_SKEW` actions, configuring Client retry/breaker & DB idempotency, running cleanly in Chromium Worker, asserting `resilience-monitor-card`, `Transport Attempts & Retries` SVG chart, `Retry Policy` fork mutation, `compare-resilience-section` deltas, and executing curated `"1.2.0"` labs (`12`, `16`, `17`, `19`) with `SKEW` badges, `DISK_FAILURE` WAL durability checks, IDB `v3` save/reload hash parity, and counterfactual resilience comparisons.
   - `v0.5.0` Consensus E2E (`tests 19–20`): Importing/running a Schema `"1.3.0"` 3-node Raft workbench cleanly in Chromium Worker (`test 19`), inspecting grounded `consensus-monitor-card` (`5 SAFETY PASSING`), `consensus-observed-leader-row`, bounded `<= 24` log/KV inspector (`consensus-node-inspection-card`), Consensus Term/Elections & Commit vs Applied SVG charts, `ModelDocsModal` (`v0.5.0 — Consensus`), branching via `UPDATE_CONSENSUS_CONFIG` + `compare-consensus-section`, plus loading curated Consensus Reference Labs `20`, `25`, and `29` (`test 20`), lazy-loading `paradox-labs-cons` chunk cleanly offline, and matching IndexedDB `v3` reload canonical hash parity with zero network calls and zero console errors.

---

## 3. Version-Specific Verification Additions

- **`v0.2.0` (Complete):** `SimulationSnapshotV2` deep-clone non-aliasing (3x repeat restore), SHA-256 tamper & wrong-`engineVersion` rejection, `ABORTED_SAFETY_TIMEOUT`/`ABORTED_USER_CANCEL` checkpoint/fork rejection, `maxAuto = 20` FIFO eviction & pin/child protection, 12-kind `BranchMutation` suite + causal entity removal drain, sliced `SHARED_HORIZON` / `FULL_RUN` comparison & divergence detection, IndexedDB `v1 -> v2` migration / quota rollback / orphan sweep, and Chromium E2E suites.
- **`v0.3.0` (Implemented & Passing):** `IncrementalSha256` NIST FIPS 180-4 & surrogate-split vectors, sliced `createBranchComparisonSession` hashing & divergence scanning, `@paradox/protocols` replication policy rejection (`CONSENSUS_REQUIRED_FOR_RECOVERY`, `ABORT_UNAPPLIED`), `(epoch, lsn)` fencing & divergent-tail truncation, Option A `RETURN_TIMEOUT_KEEP_LOCAL`, WAL durability vs volatile tail loss, asymmetric partitions, OOO buffer & WAL log exhaustion, Schema `"1.0.0"`/`"1.1.0"` validation, `14`-kind branch mutation suite, `11/11` Node vs `@vitest/web-worker` parity across all labs, `14/14` Playwright Chromium E2E checks, and `.github/workflows/ci.yml`.
- **`v0.3.1` (Merged on `main` @ `8174797`):** Length-prefixed `storageKey` bijectivity against delimiter collisions, concurrent multi-experiment workspace save/reload isolation, `WorkspaceBundleV2` & `PARADOX_CORE_VERSION === "0.3.0"` snapshot preservation, mid-upgrade `QuotaExceededError` rollback to `v2` & clean retry to `v3`, `experiments.schemaVersion` metadata repair, incompatible/corrupted pre-patch workspace preservation & honest unrecoverability errors, and `16/16` Playwright Chromium E2E specs.
- **`v0.4.0` (Merged & Tagged on `main` @ `5652f7e`):** `@paradox/resilience` invariant/property suites (`10` tests covering fractional `BigInt` token-bucket remainder conservation & queued token gating, generation-aware circuit-breaker stale-probe isolation, uncertain-write retry blocking & `O(1)` retry budgets, concurrent `IN_FLIGHT` idempotency coalescing/conflicts/crash durability, `LocalClockModel` generation precedence & timer rescheduling, bounded write-audit truncation disclosures, aggregate `4 MiB` budget caps); `P4.2` extended clock/disk fault scheduling & auto-restore tests (`fault-scheduler.test.ts`), read-only resilience metrics attachment (`metrics-collector.test.ts`), `MessageQueueComponent` / client / app-server / DB integration & 3x snapshot parity (`resilience-integration.test.ts`), and replication durability/clock-skew matrix (`resilience-durability.test.ts`); `P4.3` schema `"1.2.0"` validation/gating/`EXACTLY_ONCE` rejection/combined replication+resilience hydration (`resilience-schema.test.ts`), 3x `"1.2.0"` snapshot restore parity, 5 counterfactual resilience `BranchMutation` kinds, non-retroactive historical preservation, `WorkspaceBundleV2` round-trip, and `BranchResilienceComparison` delta verification (`resilience-branching.test.ts`); `P4.4` Studio `"1.2.0"` schema auto-upgrade & `consumerIds` delete cleanup (`studio-store.test.ts`), `@vitest/web-worker` resilience telemetry/queue-preview/live-disk-failure replay/branch-comparison parity (`worker-simulation.test.ts`); and `P4.5` curated reference labs `12`–`19` (`resilience-labs.test.ts`: behavioral invariants, counterfactual divergence, 4-way determinism parity, `1,200 RPS` adversarial storm containment, `100k+`-event scale benchmarks, `19/19` Node vs `@vitest/web-worker` hash & trace digest parity in `worker-parity.test.ts`, `42/42` Vitest files / `147/147` tests, and `18/18` Chromium E2E specs; see [`VERIFICATION_REPORT_v0.4.0.md`](./VERIFICATION_REPORT_v0.4.0.md)).
- **`v0.5.0` (Merged & Tagged @ `f4e4885`):** `P5.0` baseline defect remediation (`B1`–`B12`) + parameterized `it.each` worker-parity (`worker-parity.test.ts`) and `15s` scale-benchmark budgets; `P5.1` independent Raft 5-safety (`ElectionSafety`, `LeaderAppendOnly`, `LogMatching`, event-and-tenure `LeaderCompleteness`, `StateMachineSafety`) + `PersistenceBoundary` checkers (`raft-invariants.test.ts`); `P5.2`–`P5.3` `RaftNodeComponent` serialized persistence, higher-term fencing, `matchedThrough` follower commit, Figure 8 indirect commit, `READ_AS_LOG_ENTRY`/`STALE_LOCAL_READ` (`raft-elections-persistence.test.ts`, `raft-log-replication.test.ts`); `P5.4` Schema `"1.3.0"`, consensus snapshots/branching (`UPDATE_CONSENSUS_CONFIG`, `DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE`, `maxConsensusSnapshotBytes`), and `BranchConsensusComparison` (`consensus-schema.test.ts`, `consensus-branching.test.ts`); `P5.5` Studio Consensus Workbench & chunk split (`studio-store.test.ts`, `worker-simulation.test.ts`); and `P5.6` `raft-explorer.ts` real-transition bounded state search + 1-minimal ddmin minimizer + `100`-seed `N ∈ {3,5,7}` adversarial fault matrix (`raft-adversarial.test.ts`), curated Labs `20`–`29` (`consensus-labs.test.ts`), `29/29` Node vs `@vitest/web-worker` canonical parity, `20/20` Playwright Chromium E2E specs, empirical `100k+`-event benchmarks & license audit ([`VERIFICATION_REPORT_v0.5.0.md`](./VERIFICATION_REPORT_v0.5.0.md)).
- **`v0.6.0` (Extensibility — `release/v0.6.0`):** `P6.0` baseline remediation (`FAILED_INTERNAL`, restore/rollback guards, isolated cluster views, cloned getters, `stepSlice` budget guards); `P6.1` `@paradox/sdk` strict SemVer 2.0.0 checks, defensive cloning, macrotask cooperative async/cancellation/disposal tests, comparison separation, `SdkReproducibilityArtifactV1` round-trips, and `type-parity.test.ts`; `P6.2` `@paradox/cli` subprocess, stdin byte-limit, path-collision, atomic-write, POSIX `SIGINT`/`SIGTERM`, and `5>1>4>3>2>0` precedence suites; `P6.3` zero-`eval` 5-state assertion evaluator, `BATCH_LIMIT_CEILINGS` progressive serialization/memory guards, sequential `paradox batch`, and `examples/ci-gate/`; `P6.4` shared offline `@xyphercore/paradox` + `@xyphercore/paradox-cli` tarball staging, external offline consumer strict `tsc --declaration` + runtime execution (`pnpm verify:dist`), Studio<->SDK<->CLI `WorkspaceBundleV2` contract tests, and Chromium E2E Test `#21`; and `P6.5` `6`-path `29`-lab cross-runtime parity (`pnpm verify:parity` covering Direct Engine, SDK Sync, SDK Async slice=`7`/`2000`, Bundled SDK Chromium Web Worker CSP, Studio `simulation.worker` Chromium CSP, and CLI Subprocess + checkpoint/restore + live-command reproducibility), `9+1` runnable examples (`pnpm verify:examples`), and reproducible empirical performance & 32-run consensus batch peak RSS benchmarks ([`VERIFICATION_REPORT_v0.6.0.md`](./VERIFICATION_REPORT_v0.6.0.md)).
