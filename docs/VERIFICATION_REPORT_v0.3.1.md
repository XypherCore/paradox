# PARADOX `v0.3.1` — Studio Persistence Patch Verification & Release Readiness Report

**Release Candidate Branch:** `release/v0.3.1` (branched off synchronized `main` @ `7e1168f`)  
**Audit Date:** 2026-12-04  
**Target Scope:** `v0.3.1` — Emergency IndexedDB `v3` Scoped Persistence & Metadata Repair Patch (`Option A`, remediating cross-experiment workspace overwrites prior to `v0.4.0`)

---

## 1. Defect Reproduction & Root Cause Summary

Reproduced empirically against `main` (`7e1168f`) in headless Chromium against production `vite preview`:

1. **Cross-Experiment IndexedDB `v2` Key Collision:** Legacy stores `checkpoints` (`keyPath: "checkpointId"`), `branches` (`keyPath: "branchId"`), and `traceSegments` (`keyPath: "segmentId"`) used unscoped entity identifiers. Because independent experiments legitimately generate `"trunk"`, `"ckpt-trunk-1"`, `"seg-trunk-1"`, saving `lab-06-repl-async-stale-reads` silently overwrote `lab-01-healthy-three-tier`'s child rows with `experimentId: "lab-06-repl-async-stale-reads"`, causing subsequent Lab 01 workspace reload to fail with `UNKNOWN_ERROR: INVALID_STATE: Branch "trunk" not found`.
2. **`schemaVersion` Metadata Hardcoding:** `buildValidatedRecord()` persisted top-level `schemaVersion: EXPERIMENT_SCHEMA_VERSION` (`"1.0.0"`) instead of `cleanDef.schemaVersion`, mis-labeling `"1.1.0"` replication experiments in `experiments`.

---

## 2. Architecture & Compatibility Changes

| Area | Implemented Behavior | Compatibility Impact |
| :--- | :--- | :--- |
| **IndexedDB `v3` Scoped Child Stores** ([`indexeddb.ts`](../packages/studio/src/storage/indexeddb.ts)) | Bumped `PARADOX_IDB_VERSION = 3`; introduced `checkpoints_v3`, `branches_v3`, and `traceSegments_v3` keyed by `storageKey`. | Prevents all cross-experiment overwrites deterministically. |
| **Collision-Free Key Codec** | Added bijective length-prefixed encoding `encodeScopedStorageKey(experimentId, entityId)` (`"${experimentId.length}:${experimentId}:${entityId}"`) & `decodeScopedStorageKey()`, plus `stripStorageKey()` before `WorkspaceBundleV2` (`z.strictObject`) hydration. | Safe against arbitrary `:`, `%`, or separator characters in IDs. |
| **Atomic Rollback-Safe `v2 -> v3` Upgrade** | Upgrades `experiments.schemaVersion` from `definition.schemaVersion`, migrates valid child rows into `_v3` stores, preserves legacy/incompatible records untouched, records `upgradeError` prior to `tx.abort()` for clean error propagation, and deletes legacy unscoped stores only after all scans and puts complete. | Mid-upgrade failures (`QuotaExceededError`, abort) preserve `v2` database & rows for safe retry. |
| **Post-Overwrite Integrity Guards** | `loadWorkspace()` verifies bundle/`experimentId` consistency and throws explicit `INVALID_EXPERIMENT` errors if a persisted `hasWorkspaceTree: true` workspace has empty/missing branch metadata rather than silently resetting to an empty trunk. | Surfaces prior data loss honestly while preserving remaining IndexedDB entries untouched. |
| **Versioning & Snapshot Parity** | Bumped root `package.json` and `packages/studio/package.json` to `"0.3.1"`; retained `PARADOX_CORE_VERSION = "0.3.0"` and engine/protocol packages at `"0.3.0"`. | Existing `v0.3.0` checkpoints (`SimulationSnapshotV2`), `WorkspaceBundleV2` files, `pnpm-lock.yaml`, and deterministic hashes remain 100% compatible. |

---

## 3. Data Recovery Limitation Disclosure

> [!IMPORTANT]
> **Previously overwritten rows cannot be recovered by `v0.3.1`.**  
> Where IndexedDB `v2` under `v0.2.0` or `v0.3.0` already replaced Experiment A's `"trunk"`, `"ckpt-*"`, or `"seg-*"` rows with Experiment B's save, the original bytes of A's overwritten child records no longer exist in browser storage. Applying `v0.3.1` prevents all future cross-experiment overwrites, migrates intact `v2` rows safely to `v3`, preserves incompatible `v0.1.0`/`v0.2.0`/future workspaces untouched, and raises clear diagnostics when loading an already-corrupted workspace.

---

## 4. Automated Verification Ledger

Verified cleanly on `release/v0.3.1` after the final repository edits:

| Suite / Check | Command | Outcome | Coverage Verified |
| :--- | :--- | :--- | :--- |
| **Frozen Lockfile Check** | `pnpm install --frozen-lockfile --offline` | **Pass** | Confirmed `root@0.3.1`, `@paradox/studio@0.3.1`, and core packages `@0.3.0` require zero `pnpm-lock.yaml` mutations. |
| **Production Monorepo Build** | `pnpm build` | **Pass** | All 9 libraries + `@paradox/studio` Vite `8.4.0` build (`5` dist files, `0` `.js.map` files, UI JS `1,120.19 kB` / `303.18 kB` gzip, worker `399.72 kB`). |
| **Monorepo TypeScript Check** | `pnpm typecheck` | **Pass** | Root + all 10 packages + isolated Web Worker `src/worker/tsconfig.json` (`typescript@6.0.2`). |
| **ESLint & Determinism Rules** | `pnpm lint` | **Pass** (`0` errors, `0` warnings) | Enforces offline/no-DOM/no-random rules across engine packages and React/TypeScript rules in Studio & E2E tests. |
| **Unit, Parity & Migration Suites** | `pnpm test` | **Pass (`34/34` files, `107/107` tests)** | All core, fault, trace, metrics, component, protocol (`0.3.0`), schema (`1.0.0`/`1.1.0`), branching, lab (`01`–`11`), worker parity (`11/11`), and `studio-store.test.ts` (`9/9`: key bijectivity, multi-experiment isolation, `0.3.0` snapshot parity, `QuotaExceededError` mid-upgrade rollback & retry, `schemaVersion` repair, and unrecoverable overwrite detection). |
| **Chromium E2E & CSP Security** | `pnpm test:e2e` | **Pass (`16/16` tests)** | Real Chromium Headless + strict `connect-src 'none'` CSP covering `tests 1–14` plus `test 15` (concurrent `Lab 01` `"1.0.0"` + `Lab 06` `"1.1.0"` IDB `v3` save/reload/hash replay isolation) and `test 16` (genuine Chromium `v2 -> v3` migration, `schemaVersion` `"1.0.0" -> "1.1.0"` repair, incompatible `"9.9.0"` preservation, and zero console/network errors). |
| **CI Metadata & Bundle Audit** | CI shell & node checks | **Pass** | Verified `LICENSE` (`Apache-2.0`), `NOTICE`, `"license": "Apache-2.0"` & `"private": true` across root + all 10 manifests, `0` `.js.map` files in `dist/`, and clean secret regex scan. |

---

## 5. Known Limitations & Maintenance Gate

- Pre-patch overwritten rows from `v0.2.0`/`v0.3.0` IndexedDB `v2` cannot be restored retroactively.
- UI JS chunk remains `1,120.19 kB` (`303.18 kB` gzipped); conditional Studio bundle splitting (`UQ-016`) is scheduled cleanly in `v0.4.0`.
- **Gate Status (`release/v0.3.1`):** All verification gates pass. **Stopped before merging `release/v0.3.1` into `main`, tagging `v0.3.1`, publishing releases, or creating `release/v0.4.0`** awaiting explicit maintainer approval (`AGENTS.md` §2).
