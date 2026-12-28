# PARADOX — Persistence, Corruption & Upgrade Recovery Runbook

**Applies To:** `v0.8.0` (`release/v0.8.0`) — IndexedDB `v3`, `WorkspaceBundleV2` (`"2.0.0"`), `SimulationSnapshotV2` (`snapshotFormatVersion: 2`), Experiment Schemas `"1.0.0"`–`"1.3.0"`  
**Last Updated:** 2026-12-29

> [!IMPORTANT]
> PARADOX never performs destructive automatic migrations and **does not claim cross-engine snapshot restoration**. Runtime `SimulationSnapshotV2` checkpoints require exact `engineVersion` equality (`"0.8.0"`). Declarative `ExperimentDefinitionV1` configurations (`"1.0.0"`–`"1.3.0"`) remain portable across versions.

---

## 1. Incompatible Engine Snapshots After Upgrade (e.g., `v0.7.0` -> `v0.8.0`)

**Symptom:** Opening a previously saved multi-branch workspace displays:
> `Stored workspace "<id>" has an incompatible snapshot version (...). Existing IndexedDB workspace records were preserved untouched.`

**Safe Recovery Procedure (Non-Destructive):**
1. Click **Export Raw** on the workspace row in **Catalog & Labs -> Local Saved (IndexedDB)** (`exportRawWorkspaceJson(id)`). Store the downloaded `<id>.raw-backup.json` file safely outside the browser. It contains `rawExportVersion: 1` plus the untouched experiment row, checkpoints, branches, and trace segments.
2. Click **Open Def Only** (`loadExperimentDefinitionOnly(id)`) to load **only** the validated declarative experiment definition into Studio. Existing IndexedDB workspace rows remain untouched.
3. If you want to save new runs or branches in `v0.8.0`, **duplicate or change `metadata.id` first** (for example, `<id>-v080`). Do **not** overwrite the historical ID with a flat definition; `saveExperiment()` enforces a single-transaction `readwrite` guard refusing to overwrite rows with `hasWorkspaceTree: true`.
4. To reproduce historical checkpoints identically, re-open the exported `<id>.raw-backup.json` archive in the matching historical release (`v0.7.0`).

---

## 2. Corrupted, Non-Object, Missing-Definition, or Mismatched-Key Rows (`H-07`)

**Symptom:** A row appears in **Local Saved (IndexedDB)** flagged `invalid: true` with an `invalidReason` such as:
- `Corrupted record (expected object); raw row preserved`
- `Missing experiment definition; raw row preserved`
- `IndexedDB primary key "<k>" does not match metadata.id "<m>"`
- `Corrupted record with non-string IndexedDB primary key (<k>); raw row preserved`

**Safe Recovery Procedure:**
1. Click **Export Raw** to download the untouched row (and any linked checkpoints, branches, or trace segments) under its real IndexedDB primary key.
2. Startup orphan cleanup (`purgeOrphanedWorkspaceRecords()`) scans primary keys via `openCursor()`, so linked checkpoints/branches/segments belonging to a corrupt parent row are **preserved** rather than purged.
3. Only after backing up the raw JSON, click **Delete** if you wish to remove the corrupted record permanently.

---

## 3. Quota Exhaustion (`QUOTA_EXCEEDED`) or Interrupted Writes (`STORAGE_IO_ERROR`)

**Symptom:** Save fails with:
> `Browser local storage quota exceeded. Delete unused experiments or reduce workspace size.`  
or `Workspace transaction aborted`.

**Behavior & Recovery:**
- `saveWorkspace()` runs validation (`M-02` referential integrity, acyclicity, SHA-256 digest checks, duplicate-ID checks, and snapshot-version checks) **before** opening any write transaction, then updates `experiments`, `checkpoints_v3`, `branches_v3`, and `traceSegments_v3` inside a **single atomic IndexedDB `readwrite` transaction**.
- On `QuotaExceededError` or `AbortError`, IndexedDB rolls back the entire transaction; the previous valid workspace remains intact.
- **Action:** Export unwanted workspaces as JSON bundles, delete unused saved experiments (or lower auto-checkpoint frequency / disable trace retention), verify quota via **Local Saved -> Storage**, and retry Save.

---

## 4. Concurrent Tabs & Blocked Upgrades (`onblocked`)

**Symptom:** Opening Studio displays:
> `Database upgrade blocked by another open PARADOX Studio tab. Close other tabs and retry.`

**Action:**
1. Close other PARADOX Studio tabs on the same origin (especially tabs running an older build).
2. Reload the active tab.
3. `saveExperiment()` checks existing `hasWorkspaceTree` / corrupt state inside a single `readwrite` transaction to eliminate check-then-put races between tabs.

---

## 5. Legacy IndexedDB `v2 -> v3` Upgrade Rollback (`R-02`)

**Symptom:** Upgrade fails with:
> `Legacy IndexedDB v2 store "<name>" contains a non-object record ... upgrade aborted and rolled back to preserve legacy data untouched.`  
or `... missing valid experimentId/<entityField> ...`.

**Guarantee & Action:**
- PARADOX **never** silently drops malformed legacy `v2` rows before calling `deleteObjectStore()`. The upgrade transaction aborts and rolls back cleanly to `v2`, keeping all legacy stores and rows intact.
- Inspect the legacy object stores in browser DevTools (`Application -> IndexedDB -> paradox-studio-db`), export any recoverable JSON rows manually, and retain a backup before modifying or clearing browser storage.
- Note: Data overwritten prior to `v0.3.1` (by `v0.2.0`/`v0.3.0` unscoped primary-key collisions) cannot be reconstructed by PARADOX.

---

## 6. CLI Temporary & Partial Output Files

When `@paradox/cli` terminates abnormally (for example, `SIGKILL` or power loss) during atomic file output:
- Look in the target output directory for sibling temporary files written alongside the intended target path.
- Inspect any existing destination file before replacing it; atomic rename preserves either the complete previous file or the complete new file, never a half-written blend.
- Note: As of `v0.8.0` (`P8.4`), symlink output targets are explicitly rejected (`OUTPUT_IS_SYMLINK`), inputs use strict UTF-8 decoding (exit `5`), and temp files are created with mode `0o600`. `fsyncSync(fd)` flushes file contents; parent-directory `fsync` durability is not guaranteed portably across all filesystems.

---

## 7. Verification Status

Procedures in Sections 1–5 are exercised automatically in [`packages/studio/tests/v080-persistence-recovery.test.ts`](../packages/studio/tests/v080-persistence-recovery.test.ts) and [`packages/studio/tests/studio-store.test.ts`](../packages/studio/tests/studio-store.test.ts) using deterministic fake `IDBFactory` fault injection (`QuotaExceededError`, `AbortError`, `onblocked`, legacy `v2 -> v3` rollback, `0.7.0` incompatible snapshots, delimiter-key isolation, and corrupted primary-key rows). Browser DevTools manual inspection steps cannot be fully automated in unit tests.
