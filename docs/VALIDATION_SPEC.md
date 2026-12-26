# PARADOX `v0.7.0` — Validation Specification

**Last Updated:** 2026-12-26  
**Active Branch:** `release/v0.7.0` (branched off synchronized `main` / tag `v0.6.1` @ `f1b0d2a56ba2b024bffa1dd027ec28e5713e7c7d`)  
**Engine & Product Version:** `0.7.0` (`PARADOX_CORE_VERSION = "0.7.0"`, `SDK_VERSION = "0.7.0"`, `CLI_VERSION = "0.7.0"`)  
**Compatibility Contract:** Declarative experiment schemas `"1.0.0"`–`"1.3.0"` preserved (`<0.8.0`, with `"v0.6.0"` legacy compatibility rung); `SimulationSnapshotV2` (`snapshotFormatVersion = 2`); `WorkspaceBundleV2` (`"2.0.0"`); IndexedDB `v3`.  
**Governance:** `13` workspace packages preserved (NO 14th package), `Apache-2.0` (`LICENSE` & `NOTICE` unmodified), `"private": true` on all source manifests, `$0` mandatory additional spend, zero new external npm dependencies, no schema `"1.4.0"`, no IndexedDB `v4`, no `npm` publishing, no `v0.8.0` work.

---

## 1. Verified `v0.6.1` Baseline Reconciliation

- **Expected & Observed Git Baseline:** `main === origin/main === tag v0.6.1 === f1b0d2a56ba2b024bffa1dd027ec28e5713e7c7d` (fast-forwarded from `0a93f2a`; obsolete `origin/release/v0.6.1` pruned; remote branches: `origin/main` only).
- **Local Toolchain & Counts Verified Independently (`2026-12-26`):** Node.js `v24.12.0` (`darwin/x64`), `pnpm@12.23.0`, `13` workspace packages (`10` zero-external-dep packages), `29` curated reference labs, `74` Vitest test files, `10` examples (`01`–`09` + `ci-gate`), `Apache-2.0` + `private: true` across all `14` manifests.
- **CI Run `#51978578778` Verification Note:** `gh` CLI is not installed in this local offline shell; local Git state matches `f1b0d2a56ba2b024bffa1dd027ec28e5713e7c7d`, and fresh local `pnpm build` + `scripts/benchmark-v060.mjs` baseline ran cleanly against `f1b0d2a`. Maintainer-reported CI `#51978578778` (`335/335` Vitest, `21/21` E2E) will be re-verified locally in full at `P7.0` / `P7.6` gates.
- **Preserved `v0.6.1` Regressions:** All `packages/*/tests/v061-*.test.ts` suites — specifically including **`D-01b`** (line 221), **`D-01c`** (line 392), and **`D-01d`** (line 562) in [`packages/protocols/tests/v061-integrity.test.ts`](../packages/protocols/tests/v061-integrity.test.ts) — are preserved intact without weakening.

---

## 2. Reconciled Defect Ledger (`v0.6.1` Audit vs `v0.7.0` Scope)

Every finding is classified strictly as **`FIXED`**, **`CONFIRMED`**, **`DISPROVEN`**, or **`DEFERRED`** with concrete file/line evidence.

| ID | Priority | Status | Evidence & Current State on `release/v0.7.0` (`f1b0d2a`) | Target Phase |
| :--- | :---: | :---: | :--- | :---: |
| **`D-01` / `D-01b` / `D-01c` / `D-01d`** | `P0` | **FIXED** | `TERM_FENCE` affirmative ACKs after `LOG_APPEND` rollback and equal-length conflicting durable suffixes are downgraded to `success: false` via `appendEntriesMatchesDurableLog()` / `computeDurableConflict()` while retaining durable fencing (`raft-node.ts:1546-1672, 1799-1832`). Verified by `v061-integrity.test.ts` (`D-01b/c/d`). | Preserved (`P7.3` campaign) |
| **`D-02`** | `P0` | **FIXED** | `BranchManager.forkBranch()` calls `upgradeExperimentSchemaVersion()` and `registerUpgradeSystemComponent()` for missing `ResilienceMonitor` (`branch-manager.ts:328-343`). Verified by `packages/branching/tests/v061-integrity.test.ts`. | Preserved |
| **`D-03`** | `P0` | **FIXED** | `BranchManager.collectAncestryMutations()` collects cycle-guarded full ancestry mutations (`branch-manager.ts:144-161`). | Preserved |
| **`D-04`** | `P0` | **FIXED** | `TraceStore` guards `hasRestoredAnchor` / `hasMixedSinceRestore` so un-advanced `restoreAnchor()` -> `getAnchor()` is idempotent (`trace-store.ts:212-220`). | Preserved |
| **`D-05a`** *(Core fixes)* | `P1` | **FIXED** | `RaftInvariantMonitor` detects `DOUBLE_VOTE_IN_TERM`, `UNCOMMITTED_ENTRY_APPLIED`, applied `term` mismatch, `indirectViaIndex` anchor check, inline `matchedThrough`, and scalar `logLength` retention (`raft-invariants.ts`). | Preserved |
| **`D-05b`** *(Self-reported evidence trust)* | `P1` | **CONFIRMED** | `RaftInvariantMonitor.checkQuorumVoters()` (`raft-invariants.ts:750-771`) trusts `obs.voterIds` / `obs.quorumSize` self-reported by `LEADERSHIP_ACQUIRED` without cross-checking each voter's durable `VOTE` record; `checkEntryCommitted()` (`raft-invariants.ts:942-960`) trusts `obs.matchedNodeIds` without checking each peer's durable log; `committedEntries` eviction can trigger false-positive `UNCOMMITTED_ENTRY_APPLIED` after cap exhaustion instead of `INCONCLUSIVE`. | **`P7.3`** (Independent raw-evidence oracle) |
| **`D-06a`** *(Core fixes)* | `P1` | **FIXED** | `raft-explorer.ts` reports `epochEventsTruncated` / `epochEventsTruncatedCount`, checks full-prefix Log Matching, avoids pushing `depth === maxDepth` leaves, and hashes expanded `protocolSignature` (`raft-explorer.ts:449-478, 800-884`). | Preserved |
| **`D-06b`** *(Residual explorer abstraction)* | `P1` | **CONFIRMED** | `protocolSignature` omits `appliedKv`, `pendingClientOps`, candidate `votesReceived`, `localClock` offset/drift, `diskSlowIo`, exact in-flight link envelope payloads (`kind`/`term`/`entries`/`leaderCommit`/`grant`), and `pendingEvents` timer order (`raft-explorer.ts:450-476`). `candidateActions` selects only one link/node per fault kind and excludes `READ_AS_LOG_ENTRY` / `STALE_LOCAL_READ`; `maxEventsPerStep = 80` truncates busy epochs. | **`P7.3`** (Signature enrichment & explicit disclosure) |
| **`D-07`** | `P1` | **FIXED** | `batch.ts` enforces `if (reportByteLimitReached)` + `SKIPPED_*` byte accounting (`batch.ts:1320-1324, 1476-1480`), accurate surrogate byte sizing (`utf8ByteLength`), and `NOT_APPLICABLE` exclusion in `PASS_RATE` when `failOnNotApplicable: false`. | Preserved |
| **`D-08`** | `P1` | **FIXED** | `TraceLineageStore.collectRawBranchTrace()` propagates ancestor `traceTruncated` / `truncatedCount` (`trace-lineage.ts:127-146`), and `computeStitchedTraceDigest()` accepts prefix truncation options (`digest.ts:126-138`). | Preserved |
| **`D-09`** | `P1` | **FIXED** | `SHARED_HORIZON` cutoff filtering and `tracesIdenticalPostFork` payload equality fixed in `packages/branching/src/comparison.ts`. | Preserved |
| **`D-10`** | `P1` | **FIXED** | `BranchManager.loadWorkspaceBundle()` stages validation in isolated managers before clearing live state (`branch-manager.ts:608-624`). *(See `M-02` for referential integrity follow-up.)* | Preserved |
| **`D-11a`** *(Prefix-truncation percentile bias)* | `P1` | **CONFIRMED** | `MetricsCollector.recordRequestCompleted()` stops appending past `maxTrackedRequestLatencies` (default `50,000`) while `count`/`minMs`/`meanMs`/`maxMs` span all completions (`metrics-collector.ts:136-147, 326-336`). Thus `p50Ms`/`p95Ms`/`p99Ms` reflect a biased early prefix (allowing `p99Ms < meanMs`). **No approximate histograms or reservoir sampling permitted.** | **`P7.2`** (Mark full-run percentiles unavailable/invalid when truncated; dependent required assertions -> `INCONCLUSIVE`) |
| **`D-11b`** *(Historical `getSummary(atTimeUs)`)* | `P1` | **CONFIRMED** | Calling `getSummary(atTimeUs)` with `atTimeUs < currentTimeUs` does **not** rewind cumulative counters, `failedByReason`, `completedLatenciesUs`, `recentCompletedUs`/`recentFailedUs` (`> atTimeUs` entries not excluded), or accrued `busySlotUs`/`capacitySlotUs`/`downtimeUs` (`metrics-collector.ts:306-380`). | **`P7.2`** (Correct historical query contract / fail-closed semantics) |
| **`D-11c`** *(`timeSeries` truncation disclosure)* | `P2` | **CONFIRMED** | `MetricsCollector.sample()` stride-decimates (`filter((_, idx) => idx % 2 === 0)`) at `maxTimeSeriesPoints` (`2,000`) with zero `timeSeriesTruncated` / `timeSeriesDecimated` metadata (`metrics-collector.ts:296-300`). | **`P7.2`** (Explicit truncation/decimation disclosure) |
| **`D-11d`** *(`MetricsCollector.restore` bounds)* | `P2` | **CONFIRMED** | `MetricsCollector.restore()` does not validate `completedLatenciesUs.length <= this.maxTrackedRequestLatencies`, `minLatencyUs`/`maxLatencyUs` non-negativity/finiteness, `windowUs`, or `timeSeries` element shapes (`metrics-collector.ts:439-567`), and `recordRequestCompleted()` silently clamps negative latency via `Math.max(0, completedAtUs - sentAtUs)` (`metrics-collector.ts:139`). | **`P7.2` / `P7.5`** |
| **`D-12a`** | `P1` | **FIXED** | `ApplicationServerComponent` clamps retries & redirects to `slot.downstreamDeadlineUs`. Verified by `packages/components/tests/v061-integrity.test.ts`. | Preserved |
| **`D-12b`** | `P1` | **FIXED** | `MessageQueueComponent` checks `item.deliveryCount >= this.maxDeliveries` after `DURABLE_LOG` crash recovery and preserves `"DISK_IO_ERROR"` DLQ reason (`message-queue.ts:1032-1037, 1237-1243`). | Preserved |
| **`D-12c`** | `P1` | **FIXED** | `LocalClockModel.applySkew()` computes cumulative `offsetMs = (newBaseLocalUs - Math.trunc(canonicalUs)) / 1000` (`clock.ts:165`). Verified by `packages/resilience/tests/v061-integrity.test.ts`. | Preserved |
| **`D-12d`** | `P1` | **FIXED** | Healthy Raft leader retries missing current-term `NOOP` on heartbeat ticks after transient `DISK_FAILURE`. Verified by `packages/protocols/tests/v061-integrity.test.ts`. | Preserved |
| **`D-12e`** *(Durable MQ ACK under `DISK_SLOW_IO`)* | `P1` | **CONFIRMED** | In `MessageQueueComponent.handleConsumerAckOrNack()` (`message-queue.ts:1149-1168`), `DURABLE_LOG` calls `this.diskModel.evaluateIoOperation("WRITE", ...)` and logs `this.monitor?.recordDiskSlowIo(settleIo.extraDelayUs)` **without scheduling a delayed settlement timer**. Item deletion, `MQ_MESSAGE_ACKED`, idempotency commit, and `ON_CONSUMER_ACK` producer reply happen instantaneously at `currentTimeUs`, ignoring slow disk I/O delay and mid-flush `DISK_FAILURE`/crash windows (unlike `database.ts:766`, `replicated-primary.ts:1135`, `replicated-replica.ts:917,1373`, and `message-queue.ts:865-875`). | **`P7.2`** (Async durable ACK settlement + crash/disk re-check) |
| **`D-13`** | `P1` | **FIXED** | `examples/08-github-actions/paradox-gate.yml:37` runs `pnpm build` with workspace deps (`paradox-gate.yml:37`), verified statically by `scripts/verify-examples.mjs`. *(Fresh-checkout real workflow execution still required in `P7.6`.)* | Preserved + **`P7.6`** fresh-checkout verification |
| **`D-14a`** *(Mixed validation/IO/staging fixes)* | `P1` | **FIXED** | Verified fixed in `v0.6.1` (`97a472e`, `074b2d5`): `<0.6.0-rc.1` legacy rung match, `recordedCommands[].action.params` cap, `LINK_LATENCY_SPIKE` quantization, `INCOMPATIBLE_SCHEMA` mapping, UTF-8 byte check in `loadWorkspaceBundle`, `maxArtifactBytes`, CLI `compare` abort JSON, `detectRawJsonMode` `--`/flag-value skip, `io.ts` non-regular file guard, `replay.ts` truncation diagnostics, and dynamic `zod` staging. | Preserved |
| **`D-14b`** *(Duplicate `replicaIds` claim)* | `P1` | **DISPROVEN** | Already rejected by `validateExperiment()` with `INVALID_REPLICATION_CONFIG` in `v0.6.0` and confirmed in `VERIFICATION_REPORT_v0.6.1.md`. | Closed |
| **`D-14c`** *(Unpaired UTF-16 surrogates in `IncrementalSha256`)* | `P1` | **FIXED (`P7.1`)** | `IncrementalSha256.flushPendingSurrogate()` and `updateUtf8()` (`packages/core/src/canonical.ts`) now emit standard RFC 3629 `U+FFFD` (`0xEF 0xBF 0xBD`) for unpaired high and low surrogates (`0xD800..0xDFFF`); empty `updateBytes(new Uint8Array(0))` preserves `pendingHighSurrogate`. Verified by `clock-prng-canonical.test.ts` and independent `validation/oracles/digest-oracle.mjs` (`30/30` samples matching `node:crypto` + `TextEncoder`). | Fixed (`P7.1`) |
| **`D-14d`** *(CLI output symlink target guard)* | `P2` | **CONFIRMED** | `resolveCanonicalTargetPath()` (`packages/cli/src/io.ts:144-152`) returns `realpathSync(abs)` for existing symlinks **without** verifying that the resolved target is a regular file (bypassing directory and FIFO/device rejection). | **`P7.5`** |
| **`M-01`** *(`cli.ts` `STRING_VALUE_FLAGS` missing `--max-runs`)* | `P2` | **CONFIRMED** | `packages/cli/src/cli.ts:26-52` omits `"--max-runs"` (defined in `commands/batch.ts:47`), so `detectRawJsonMode()` can treat a flag value position incorrectly if extended later (no impact on numeric `--max-runs`, still a minor hygiene gap). | **`P7.5`** |
| **`M-02`** *(`loadWorkspaceBundle` cross-entity referential integrity)* | `P2` | **CONFIRMED** | `BranchManager.loadWorkspaceBundle()` (`branch-manager.ts:608-624`) stages segment/checkpoint/branch loads independently and double-loads them (validation + live load), without verifying all `parentBranchId` / `forkCheckpointId` / `ancestorTraceSegmentIds` links cleanly before commit. | **`P7.4` / `P7.5`** |
| **`M-03`** *(Eager `syncBranchProgress` trace sealing)* | `P2` | **CONFIRMED** | `packages/sdk/src/session.ts` invokes `#syncBranchProgressSafe()` across 17 sites, eagerly sealing and hashing `100k+` trace events (`1,089.17 ms` in fresh `v0.6.1` baseline) even when no checkpoint/fork/bundle export is requested. | **`P7.4`** (Safe lazy sealing + immediate/deferred timing disclosure) |
| **`M-04`** *(Eager CLI subcommand & labs imports)* | `P2` | **CONFIRMED** | `packages/cli/src/cli.ts:1-6` statically imports all 6 command modules (pulling `@paradox/sdk/labs` ~125 kB even on `--version`), yielding `163.93 ms` bundled cold start vs `< 80 ms` target. | **`P7.4`** (Lazy dynamic `import()`) |
| **`M-05`** *(Duplicate `utf8ByteLength` helper)* | `P3` | **CONFIRMED** | `packages/sdk/src/reproducibility.ts:35-55` duplicates `utf8ByteLength()` from `packages/sdk/src/batch.ts:58-78` and calls `JSON.stringify(rawArtifact)` prior to `assertSafeJsonStructure()`. | **`P7.5`** |
| **`M-06`** *(Studio `paradox-protocols` chunk slightly > 320 kB SI)* | `P2` | **CONFIRMED** | Fresh `v0.6.1` Studio build emits `paradox-protocols-DZ9edbWo.js` = `322,824 B` (`322.82 kB` SI / `315.26 KiB` binary) — `2,824 B` above the decimal `320 kB` target (still well under Vite's `500 kB` and Cloudflare Pages' `25 MiB` limits). | **`P7.4`** |
| **`M-07`** *(Cross-version `0.6.1` -> `0.7.0` workspace recovery)* | `P2` | **DEFERRED** *(Verified in `P7.5`)* | Existing `v0.6.1` snapshots (`engineVersion: "0.6.1"`) are intentionally incompatible on `0.7.0`; non-destructive raw export and definition-only fallback load must be re-verified end-to-end against `0.6.1`-stamped fixtures. | **`P7.5`** |
| **`M-08`** *(Unbounded `v0.7.0` external human audit / formal proof)* | — | **DEFERRED** *(Permanent Scope Boundary)* | Finite validation campaigns, internal agent reviews, and bounded model checking do **not** constitute formal proof, exhaustive verification, or independent external human evaluation. | Documented permanently |

---

## 3. Independent Validation Harness Architecture (`validation/` — `P7.1`)

- **Repository-Local Only:** All validation oracles, statistical checks, campaign runners, defective synthetic oracle fixtures, and dependency-audit scripts live under **`validation/`** at the repository root — **no 14th workspace package** is added, and `@paradox/core` remains zero-dependency.
- **Strict Non-Circular Separation:** Oracles under `validation/oracles/` MUST NOT import production state-machine implementations, transition helpers, or production invariant verdicts (`@paradox/components`, `@paradox/protocols`, `@paradox/resilience`, `RaftInvariantMonitor`, `computeSafeFollowerCommitIndex`, `MetricsCollector`, etc.) via **direct, relative, or transitive** imports. `validation/audit-deps.mjs` enforces this mechanically over the import graph in `P7.1` and CI.
- **Allowed Oracle Inputs:** Pure JSON/raw event traces, raw experiment definitions, raw PRNG output arrays, raw durable storage/RPC logs, and cryptographic reference primitives (e.g., Node `node:crypto` SHA-256 and standard `TextEncoder` UTF-8 solely inside `validation/` — never inside `@paradox/core`).
- **Required Oracle Domains (`P7.1`):**
  1. Discrete-event total ordering `(timestampUs, priority, seq)` & virtual-time monotonicity + zero-time cycle guard.
  2. Deterministic `SFC32` + `SplitMix32` PRNG reference generator & stream-isolation check.
  3. Trace integrity, causal parent validity, sequence contiguity, truncation disclosure, and restoration anchor idempotence.
  4. Standard FIPS 180-4 SHA-256 + RFC 3629 UTF-8 digest verification (incl. unpaired surrogate `U+FFFD` replacement and arbitrary chunk splits).
  5. Fault scheduling (`BOTH | FORWARD | REVERSE`), auto-restore supersession, and resource accounting ceilings.
  6. Checkpoint integrity (`snapshotDigest` vs `canonicalStateHash` separation), branch isolation, and ancestry mutation lineage.
- **Structured 5-State Outcome Taxonomy:** Every oracle emits strictly one of:
  - **`PASS`**: Evidence complete, assumptions satisfied, invariant/tolerance holds.
  - **`FAIL`**: Evidence demonstrates a concrete defect or violation.
  - **`INCONCLUSIVE`**: Missing/truncated/biased evidence (e.g., truncated latency percentiles, capped invariant history, aborted run, zero denominator) or unmet precondition. **Mandatory safety & integrity checks FAIL CLOSED on `INCONCLUSIVE`.**
  - **`NOT_APPLICABLE`**: Subsystem/assumption absent cleanly on valid completed run (never silently treated as `PASS` when explicitly required).
  - **`ERROR`**: Oracle harness failure, malformed fixture, or import-boundary breach.
- **Oracle Mutation / Defective Fixture Protocol:** Every oracle ships paired deliberately defective synthetic fixtures proving it catches real defects (false `PASS` / silent swallow triggers a mandatory test failure).

---

## 4. Infrastructure, Replication & Resilience Validation (`P7.2`)

- **Conservation Laws (Exact):** `generated === completed + failed + pending`, unique request IDs, non-negative queue/slot counts, zero duplicate terminal accounting, token-bucket `BigInt` conservation (refill − consumed − overflow == remainder), idempotency replay vs mutation accounting, and clock monotonicity (`SimTimeUs` independent of `LocalClockModel`).
- **Queueing Formula Applicability Guards:** Analytical formulas (e.g., Little's Law `L = λW` over steady-state finite windows, M/M/1 / M/M/c bounds) execute **only** when their documented assumptions hold (stationary arrival rate, non-saturated utilization `ρ < 1`, exponential/Markovian service vs deterministic D/D/c, zero drops/crashes, adequate warmup/observation window). Otherwise return `NOT_APPLICABLE` or `INCONCLUSIVE` — never fabricate formula agreement.
- **Pre-Registered Statistical Tolerances (Fixed Before `P7.2` Execution):**
  - **PRNG uniformity (chi-square, `16` bins, `N = 160,000` draws):** `α = 0.001` (`χ² < 37.70`), zero failed runs across `10` pre-registered seeds.
  - **Poisson arrival inter-arrival KS / mean-variance check (`N = 20,000` arrivals, `rateRps = 100`):** sample mean within `±3%` of `1 / λ`, CV (`σ / μ`) within `[0.95, 1.05]`.
  - **Little's Law (`L = λ_eff * W`, steady-state window after warmup, non-saturated `ρ <= 0.7`, `N >= 5,000` completed requests):** relative error `|L_obs - λ_eff * W_obs| / max(1, L_obs) <= 5%` (noting edge-effect end-of-window truncation bound!).
  - **M/M/1 / M/D/1 bounds:** only where configured service distribution matches formula assumptions; `±10%` on mean response time over `N >= 10,000` completed steady-state requests across `5` seeds; deterministic `D/D/c` checked exactly (`±1 µs` quantization).
  - **Packet-loss empirical ratio (`p ∈ {0.05, 0.25, 0.50}`, `N = 10,000` packets):** exact Binomial `4σ` Wilson/normal margin `|p_obs - p| <= 4 * sqrt(p(1-p)/N)`.
  - *Note:* Finite sample margins test statistical consistency, not absolute mathematical proof.
- **`D-11` Exact Percentile Policy:** When `completedLatency.sampleTruncated === true`, full-run `p50Ms`/`p95Ms`/`p99Ms` MUST be marked unavailable/invalid (e.g., `null` or explicit invalid status) — **never** silently report biased prefix quantiles as full-run percentiles, and **no** approximate histograms / reservoir sampling without separate maintainer approval. Dependent required assertions MUST evaluate to **`INCONCLUSIVE`**.

---

## 5. Consensus & Adversarial Validation (`P7.3`)

- **Normative References:**
  - Ongaro & Ousterhout (2014), *In Search of an Understandable Consensus Algorithm* ([`https://raft.github.io/`](https://raft.github.io/)).
  - Formal Raft TLA+ specification ([`https://github.com/ongardie/raft.tla`](https://github.com/ongardie/raft.tla)).
- **Independent Raw-Evidence Verification:** Reconstructs leadership, unique durable votes (`(term, voterId -> candidateId)`), quorum intersection, committed entries, Figure 8 current-term commitment anchors, prefix-wide Log Matching, Leader Append-Only, Leader Completeness, durable-before-response persistence boundaries, and sequential State Machine Safety directly from **raw node/RPC/disk logs** — never trusting self-reported `voterIds`, `matchedNodeIds`, `quorumSize`, or `RaftInvariantMonitor` verdicts.
- **Required Campaigns:**
  1. Existing `100`-seed adversarial regression campaign (`N ∈ {3, 5, 7}`).
  2. Additional **`300`-seed deep validation campaign** (new fixed seed range, disclosed explicitly as non-held-out once used for any defect fix — any held-out scenario that triggers remediation converts permanently into a regression case!).
  3. Fixed 3-, 5-, and 7-node cluster scenarios with combined disk, network (`BOTH`/`FORWARD`/`REVERSE`), clock skew, and crash/restart faults.
  4. Deliberately corrupted oracle fixtures for every safety invariant + real counterexample ddmin minimization tests.
- **Safety vs. Conditional Liveness Separation:** Safety findings are unconditional release blockers; liveness checks evaluate strictly under documented timing/quorum/fault-recovery hypotheses and report non-converged seeds honestly.
- **Honesty Disclaimer:** Finite bounded exploration and `400`-seed campaigns do **not** establish formal proof, exhaustive state-space coverage, or universal reliability.

---

## 6. Compatibility, Release Gates & Non-Goals (`P7.5`–`P7.6`)

- **Preserved Contracts:** Public SDK contracts (where practical), CLI commands/flags/`5 > 1 > 4 > 3 > 2 > 0` exit precedence, schemas `"1.0.0"`–`"1.3.0"`, result/reproducibility format provenance, IndexedDB `v3`, Studio worker architecture, and non-destructive `0.6.1 -> 0.7.0` workspace recovery (raw export + definition-only fallback; NO cross-engine snapshot restore claimed).
- **New `P7.5` Doc:** `docs/STABILITY_POLICY.md` explicitly marked **`Draft — Pre-1.0.0`**.
- **CI Gates (`P7.6`):** Preserve all `v0.6.1` standard CI checks (`build`, `typecheck`, `lint`, `test`, `verify:dist`, `verify:examples`, `test:e2e`, `verify:parity`, license/metadata/zero-ext-dep/secret audits) + add mandatory deep validation for release candidates and scheduled/manual runs + fresh-checkout execution test of `examples/08-github-actions/paradox-gate.yml` + machine-readable validation artifacts + `docs/VERIFICATION_REPORT_v0.7.0.md`.
- **Phase Execution Note:** Per maintainer instruction in this session, execution **stops after each phase (`P7.0`, `P7.1`, ..., `P7.6`) for human Code Review**.
