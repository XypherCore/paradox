# PARADOX `v0.6.1` — Integrity Patch Verification & Release Readiness Report

**Release Branch:** `release/v0.6.1` (branched off synchronized `main` / tag `v0.6.0` @ `0a93f2a3f9e14019e08a1fceb34d26dc56b52cd0`)  
**Engine & Product Baseline:** `PARADOX_CORE_VERSION = "0.6.1"` · `SDK_VERSION = "0.6.1"` · `CLI_VERSION = "0.6.1"` · Schemas `"1.0.0"`–`"1.3.0"` · `WorkspaceBundleV2 = "2.0.0"` · `snapshotFormatVersion = 2` · IndexedDB `v3`  
**Verification Date:** `2026-12-26` (Node.js `v24.12.0`, `darwin/x64`, `pnpm@12.23.0`)  
**License & Distribution Status:** `Apache-2.0` (`LICENSE` & `NOTICE` preserved unmodified; `"private": true` across root + all `13` workspace manifests; `$0` external expenditure; `0` npm packages published)

---

## 1. Purpose & Scope

`v0.6.1` (**Integrity**) is a narrowly scoped correctness, safety, persistence-recovery, and CI-assurance patch released ahead of `v0.7.0` (**Validation**). No new distributed protocols, approximate percentile algorithms, schema versions (`"1.4.0"`), database migrations (IndexedDB `v4`), new external dependencies, or speculative performance rewrites were introduced.

---

## 2. Complete Defect Reproduction & Remediation Ledger (`D-01`–`D-14`)

Every defect included in `v0.6.1` was reproduced against released `v0.6.0` (`0a93f2a`) with a failing-first regression test (or standalone repro) before applying minimal fixes:

| ID | Disposition | Reproduction Evidence on `v0.6.0` (`0a93f2a`) | Remediation & Regression Test | Commit |
| :--- | :---: | :--- | :--- | :--- |
| **D-01** (`P0` Raft Safety) | **FIXED** | `n2.getDurableLog().length === 0`, yet queued `TERM_FENCE` replied `success: true` after `DISK_FAILURE` rolled back `LOG_APPEND` | Reject queued `TERM_FENCE` ACKs beyond `durableState.log.length` during rollback and guard `executeDurableAction()` `REPLY_APPEND_ENTRIES` with `action.matchIndex <= this.durableState.log.length` (`packages/protocols/tests/v061-integrity.test.ts`) | `dd11864` |
| **D-02** (`P0` Branch Restore) | **FIXED** | Forking `lab-01` (`"1.0.0"`) with `UPDATE_RETRY_POLICY` produced `baseCkptSchema: "1.2.0"` vs `kernelSchema: "1.0.0"`, failing `verifyAndRestoreSnapshotV2()` with `INCOMPATIBLE_SNAPSHOT_VERSION` | Added `SimulationEngine.upgradeExperimentSchemaVersion()` + `registerUpgradeSystemComponent()` so `BranchManager.forkBranch()` updates kernel schema and registers missing `ResilienceMonitor` cleanly (`packages/branching/tests/v061-integrity.test.ts`) | `992ca86` |
| **D-03** (`P0` Branch Lineage) | **FIXED** | 4-level branch checkpoint `c3Manual.snapshot.branchMutationsApplied` had length `2` instead of `3` (dropped grandparent mutation) | Added cycle-guarded `BranchManager.collectAncestryMutations()` and reused across `recordCheckpointOnBranch()`, SDK `#saveOutgoingBranchState()`, and Studio worker `saveOutgoingBranchState()` | `992ca86` |
| **D-04** (`P0` Trace Anchor) | **FIXED** | `TraceStore.restoreAnchor(a1); getAnchor()` flipped `tracePrefixDigest` `80092303...` -> `faedd88c...` | Added `hasRestoredAnchor` / `hasMixedSinceRestore` guards in `TraceStore` so un-advanced `restoreAnchor()` -> `getAnchor()` is idempotent without altering normal runs | `992ca86` |
| **D-05** (`P1` Raft Checker) | **FIXED** | `RaftInvariantMonitor` missed `DOUBLE_VOTE_IN_TERM`, missed `UNCOMMITTED_ENTRY_APPLIED`, cleared `rec.log` length before `DURABLE_ACTION_EMITTED`, skipped `indirectViaIndex` anchor check, and reused production `computeSafeFollowerCommitIndex()` | Replaced shared helper with independent inline `matchedThrough` bound; added `votedForByTerm` double-vote detection, scalar `logLength` retention, `UNCOMMITTED_ENTRY_APPLIED`, applied `term` equality, and `indirectViaIndex` anchor validation; updated synthetic follower test (`raft-log-replication.test.ts`) to record authoritative mock commits | `dd11864` |
| **D-06** (`P1` Raft Explorer) | **FIXED** | `report.epochEventsTruncated` was `undefined`; `protocolSignature` omitted `commandDigest`, votes, pending persistence, RPCs & indices; Log Matching checked single index only | Added `epochEventsTruncated` + `epochEventsTruncatedCount`; expanded `protocolSignature`; fixed full-prefix Log Matching check in both `raft-explorer.ts` and `raft-adversarial.test.ts`; stopped pushing `depth === maxDepth` leaves onto frontier | `dd11864` |
| **D-07** (`P1` Batch Safety) | **FIXED** | Loop omitted `if (reportByteLimitReached)`; `utf8ByteLength` mishandled lone high surrogates; `PASS_RATE` divided by `NOT_APPLICABLE` runs when `failOnNotApplicable: false` | Added `reportByteLimitReached` check + `SKIPPED_*` byte accounting in both `runBatch` and `runBatchAsync`; fixed lone high-surrogate UTF-8 sizing; excluded `NOT_APPLICABLE` from `PASS_RATE` denominator when `!failOnNa` (`packages/sdk/tests/v061-integrity.test.ts`) | `97a472e` |
| **D-08** (`P1` Truncation Honesty) | **FIXED** | Ancestor `seg.traceTruncated === true (1)` yielded `collectedTruncated: false (0)` | Propagated ancestor segment truncation/overflow metadata in `collectRawBranchTrace()`, added optional prefix truncation args to `computeStitchedTraceDigest()`, and updated Studio worker `buildCombinedTraceStore()` | `992ca86` |
| **D-09** (`P1` Comparison) | **FIXED** | `tracesIdenticalPostFork` returned `true` when post-fork event `details.val` differed (`1` vs `2`); `SHARED_HORIZON` omitted cutoff filters | Filtered `prefixEvents` / `ancestorEvents` by `traceCutoffSeq` / `forkTraceSeq`; passed explicit `reachedHorizon` flag to `finalizeTask()` so early aborts report actual `virtualTimeUs`; set `tracesIdenticalPostFork` to `firstDivergence === null && entryA.traceDigest === entryB.traceDigest` | `992ca86` |
| **D-10** (`P1` Atomic Load) | **FIXED** | Failed `BranchManager.loadWorkspaceBundle()` wiped active branches (`1 -> 0`) | Staged validation in isolated temporary managers before mutating live `BranchManager` or worker globals (throwing on missing `activeBranchId` instead of silent `"trunk"` fallback); moved `studio-store.ts` state update strictly after worker ACK | `992ca86` |
| **D-11** (`P1` Metrics) | **ASSESSED / DEFERRED** | Reproduced `earlyCompleted: 8` on `getSummary(50_000)` after later completions; confirmed prefix-truncation percentile bias (`sampleTruncated` already exists) | Per `v0.6.1` patch constraint (**no approximate percentile algorithms**), deferred histogram/reservoir and `MetricsSnapshot` structural changes to `v0.7.0`; disclosed prefix bias, `timeSeries` decimation, and historical `getSummary(atTimeUs)` limitation explicitly in [`KNOWN_LIMITATIONS.md`](./KNOWN_LIMITATIONS.md) | — |
| **D-12a** (`P1` AppServer) | **FIXED** | Retry ran past `downstreamDeadlineUs` (`83 ms` vs `<= 65 ms`) | Clamped `dispatchDownstreamAttempt()` and `REJECTED_NOT_LEADER` redirects against `slot.downstreamDeadlineUs` (`packages/components/tests/v061-integrity.test.ts`) | `adc0363` |
| **D-12b** (`P1` MessageQueue) | **FIXED** | `DURABLE_LOG` crash recovery delivered `2` times with `maxDeliveries: 1`; `MQ_SETTLEMENT_DISK_ERROR` masked `DISK_IO_ERROR` as `MAX_DELIVERIES_EXCEEDED` | Checked `item.deliveryCount >= this.maxDeliveries` in `dispatchReadyDeliveries()` before redelivery; preserved `"DISK_IO_ERROR"` DLQ reason (`packages/components/tests/v061-integrity.test.ts`) | `adc0363` |
| **D-12c** (`P1` LocalClock) | **FIXED** | Two `+500 ms` jumps produced `nowUs = 2,000,000` (`+1000 ms`) while `getOffsetMs()` returned `500` | Updated `LocalClockModel.applySkew()` to compute cumulative effective `offsetMs = (newBaseLocalUs - Math.trunc(canonicalUs)) / 1000` (`packages/resilience/tests/v061-integrity.test.ts`) | `adc0363` |
| **D-12d** (`P1` Raft Liveness) | **FIXED** | Leader stayed `LEADER` without retrying Term 1 `NOOP` after transient `DISK_FAILURE` | Added heartbeat-tick retry for missing current-term `NOOP` when healthy leader has no current-term entry or pending NOOP (`packages/protocols/tests/v061-integrity.test.ts`) | `dd11864` |
| **D-13** (`P1` Example CI) | **FIXED** | `examples/08-github-actions/paradox-gate.yml:37` ran `pnpm --filter @paradox/sdk build` without workspace deps (`...`) | Changed to `pnpm build` (removed silent `--offline \|\|`); strengthened `scripts/verify-examples.mjs` to reject bare filtered builds | `074b2d5` |
| **D-14** (`P1` Mixed Validation/IO) | **PARTIAL / 1 FALSE POSITIVE** | **Confirmed & Fixed:** `<0.6.0-rc.1` legacy rung match, uncapped `recordedCommands[].action.params`, unquantized `LINK_LATENCY_SPIKE.addedLatencyMs`, `UNSUPPORTED_SCHEMA_VERSION` error code, UTF-8 byte check in `loadWorkspaceBundle()`, `maxArtifactBytes` check in `reproducibility.ts`, `compare.ts` `2× wallTimeoutMs` + abort JSON output, `cli.ts` `detectRawJsonMode` `--`/flag-value skip, `io.ts` non-regular file guard, `replay.ts` truncation/error diagnostics, `dist-staging.mjs` dynamic `zod` resolution. **FALSE POSITIVE:** duplicate `replicaIds` was already rejected by `validateExperiment()` with `INVALID_REPLICATION_CONFIG`. | Isolated fixes + failing-first tests in `packages/schema/tests/v061-integrity.test.ts` and `packages/sdk/tests/v061-integrity.test.ts` | `97a472e`, `074b2d5` |

---

## 3. Automated Verification Results (`release/v0.6.1`)

| Gate / Command | Observed Result | Scope & Evidence |
| :--- | :--- | :--- |
| **`pnpm build`** | **PASSED** | All `13` workspace packages compiled cleanly (`0` `.js.map` files). |
| **`pnpm typecheck`** | **PASSED** | Root + all `13` workspace packages (`typescript@6.0.2`, strict mode). |
| **`pnpm lint`** | **PASSED (`0` errors, `0` warnings)** | `eslint .` across packages, worker, tests, `scripts/`, and `examples/`. |
| **`pnpm test` (Vitest)** | **PASSED (`74/74` files, `332/332` tests, `32.42 s`)** | Full regression baseline + new `v061-integrity` / `v061-recovery` suites + `100`-seed Raft adversarial matrix + fake-IDB recovery checks + `29/29` Studio worker parity. |
| **`pnpm verify:dist`** | **PASSED** | Staged offline `@xyphercore/paradox` (`247,861 B`, `19` entries, dynamic `zod`) + `@xyphercore/paradox-cli` (`33,681 B`, `34` entries); external strict `tsc --declaration` + ESM + `.bin/paradox` hash/batch/exit-`2` match. |
| **`pnpm verify:examples`** | **PASSED (`10/10`)** | All `examples/01`–`09` + `ci-gate/ci-gate.mjs`, including fixed `paradox-gate.yml` workflow check. |
| **`pnpm verify:parity`** | **PASSED (`29/29` labs × `6` runtimes)** | Direct Engine === SDK Sync === SDK Async (`7`/`2000`) === Bundled SDK Chromium Worker === Studio `simulation.worker` === CLI Subprocess under aligned CSP `worker-src 'self' blob:` with `console.error` check (`0` errors). |
| **`pnpm test:e2e` (Playwright Chromium)** | **PASSED (`21/21` specs, `50.9 s`)** | All Studio E2E tests including IDB `v3` isolation/migration and Test `#21` Studio <-> CLI bundle portability under `connect-src 'none'`. |
| **License / Metadata / Secret Audit** | **PASSED** | All `14` manifests: `"version": "0.6.1"`, `"license": "Apache-2.0"`, `"private": true`; **all `10`** zero-ext-dep packages verified; secret scan across `packages/`, `scripts/`, `examples/` clean (`xoxb-`, `AIza`, `npm_` included); `0` `.js.map` files. |

---

## 4. Compatibility, Persistence Safety & Bundle Delta

- **Declarative Schemas Preserved:** `"1.0.0"`–`"1.3.0"` intact; all compatibility constants remain `<0.7.0`, so `v0.6.0` declarative JSON imports cleanly on `0.6.1` without migration.
- **Snapshot & Bundle Compatibility:** `SimulationSnapshotV2` (`snapshotFormatVersion: 2`) remains strictly bound to matching `engineVersion` (`"0.6.1"`). Prior `"0.6.0"` (and older) snapshots reject safely with `INCOMPATIBLE_SNAPSHOT_VERSION` while keeping all stored IndexedDB `v3` rows untouched.
- **Non-Destructive Recovery UX (`IndexedDbExperimentRepository` + `LeftSidebar`):**
  - Added `exportRawWorkspaceJson(id)` (`rawExportVersion: 1`, strips `storageKey`, skips snapshot validation) and `loadExperimentDefinitionOnly(id)` (preserves `*_v3` child rows untouched).
  - `listExperiments()` now retains invalid schema entries with `invalid: true` + `invalidReason` instead of silently hiding them.
  - `saveExperiment()` now refuses to overwrite an existing `hasWorkspaceTree` workspace record with a flat experiment definition (preventing orphaned `*_v3` rows).
  - Contextual **Open Def Only** and **Export Raw** buttons appear on incompatible/invalid saved entries in `LeftSidebar`.
- **Canonical Hash Impact:** Intentional minor fixes (`D-01`, `D-04`, `D-09`, `D-12a/b/c/d`) alter behavior strictly on previously defective execution paths; healthy parity holds across all `29/29` labs × `6` runtimes at `"0.6.1"` (e.g., `lab-01` `681109cf6d37`, `lab-06` `76d99e7574db`, `lab-12` `f30c97da7130`, `20-cons` `69599fd7d1bc`, `29-cons` `60e4ee77f5d4`).
- **Studio Bundle Delta (vs `v0.6.0`):** `paradox-protocols` moved from `316,019 B` to **`321,327 B`** (`+5.3 kB`, well under Vite's `500 kB` threshold and Cloudflare Pages' `25 MiB` cap); `index` `311,971 B`, `paradox-engine` `274,112 B`, `simulation.worker` `716,102 B`; `0` `.js.map` files.

---

## 5. Isolated Commit History on `release/v0.6.1`

- `dd11864` — `fix(protocols): guard Raft TERM_FENCE ACKs, retry failed NOOP, harden invariants & explorer`
- `992ca86` — `fix(core,trace,branching,sdk,studio): fix schema auto-upgrade, 3+ level mutations, restoreAnchor, truncation, comparison & atomic load`
- `adc0363` — `fix(components,resilience): clamp AppServer retry deadlines, enforce MQ crash maxDeliveries & DISK_IO_ERROR, fix cumulative clock offset`
- `97a472e` — `fix(schema,sdk,cli,studio): fix batch byte cap, D-14 validation/error/timeout edge cases & non-destructive IDB recovery`
- `074b2d5` — `chore(release,ci): bump to 0.6.1, fix example workflow & dist-staging, close CI verification gaps`
- *(Followed by final documentation commit updating `README.md`, `CHANGELOG.md`, `PROGRESS.md`, `DECISIONS.md`, `RELEASES.md`, `ROADMAP.md`, `KNOWN_LIMITATIONS.md`, historical report addenda, and this report.)*

---

## 6. Explicit Release-Readiness Verdict

**Verdict: `GO` for `v0.6.1` — Integrity release candidate.** All confirmed `P0`/`P1` defects (`D-01`–`D-10`, `D-12a/b/c/d`, `D-13`, confirmed `D-14` items) are remediated with failing-first regression evidence, all mandatory CI verification gaps are closed, non-destructive workspace recovery is verified, and all `8` automated verification gates pass cleanly.

**Execution is STOPPED on `release/v0.6.1` prior to merging into `main`, creating tag `v0.6.1`, publishing a GitHub Release, publishing npm packages, or beginning `v0.7.0`.**

---

## 7. Post-Audit Follow-Up Addendum (`2026-12-26` — CI `#51975893333` & `D-01` Equal-Length Conflict Hardening)

- **CI `#51975893333` ESLint fix (`packages/studio/tests/studio-store.test.ts`):** Replaced unsafe `JSON.parse(rawBackup!).rawExportVersion` (`@typescript-eslint/no-unsafe-member-access`) with `unknown` assignment and explicit runtime property narrowing (zero ESLint suppressions).
- **`D-01` equal-length conflicting durable suffix hardening (`packages/protocols/src/raft/raft-node.ts`, `packages/protocols/tests/v061-integrity.test.ts`):**
  - Reproduced with failing-first tests `D-01b` (empty heartbeat at `prevLogIndex=1, prevLogTerm=2` over durable Term-1 entry) and `D-01c` (duplicate non-empty `AppendEntries` at `prevLogIndex=0` over durable Term-1 entry): both previously left `TERM_FENCE` queued past rollback and committed conflicting Term-1 data (`commitIndex: 0 -> 1`).
  - Added `appendEntriesMatchesDurableLog()` and `computeDurableConflict()`. In `rollbackVolatileLogAndDependentQueue()`, downgraded offending `TERM_FENCE` `REPLY_APPEND_ENTRIES(success: true)` actions (`matchIndex > durable.length`, `matchIndex >= firstDivergentIndex`, or `!appendEntriesMatchesDurableLog()`) to `success: false` **while retaining the `TERM_FENCE` item** so higher-term fencing remains durable-before-response; also added `D-01d` regression coverage and enforced `appendEntriesMatchesDurableLog()` in `executeDurableAction()`.
- **Updated full verification results:**
  - `pnpm build`, `pnpm typecheck`, `pnpm lint` (`0` errors, `0` warnings) — **PASSED**
  - `pnpm test` — **PASSED (`74/74` files, `335/335` tests, `30.36 s`)**
  - `pnpm verify:dist` — **PASSED (`@xyphercore/paradox` `248,393 B`, `@xyphercore/paradox-cli` `33,681 B`; Studio `paradox-protocols` `322,824 B`)**
  - `pnpm verify:examples` — **PASSED (`10/10`)**
  - `pnpm test:e2e` — **PASSED (`21/21`, `52.8 s`)**
  - `pnpm verify:parity` — **PASSED (`29/29` labs × `6` runtimes)**
  - License / metadata / zero-ext-dep / secret audit — **PASSED (`14` manifests, `10` zero-ext-dep packages, clean secret scan, `0` `.js.map`)**
