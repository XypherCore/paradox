# PARADOX — Stability & Compatibility Policy

**Status:** **`Draft — Pre-1.0.0`**  
**Last Updated:** 2026-12-26  
**Applies To:** `v0.7.0` (`release/v0.7.0`) and pre-`1.0.0` releases (`0.x.y`).  
**License:** Apache License, Version 2.0 (`LICENSE`, `NOTICE`).

> [!IMPORTANT]
> **Pre-`1.0.0` Draft Notice:** PARADOX is pre-`1.0.0`. While engineering discipline prioritizes backward compatibility and non-destructive user-data preservation, breaking changes MAY still occur in minor releases (`0.x.0`) when required for correctness, security, or sound distributed-systems semantics. A binding SemVer stability contract begins only upon an explicitly approved `v1.0.0` release.

---

## 1. Semantic Versioning Rules (`0.x.y`)

- **Patch (`0.x.Z`):** Correctness, integrity, security, and CI/doc fixes. No new protocol families or schema format versions.
- **Minor (`0.X.0`):** Planned milestone themes (e.g., `v0.7.0 — Validation`). Declarative experiment schemas remain importable where documented; runtime snapshots strictly bind to matching `engineVersion`.
- **Major (`1.0.0`):** Future stable public contract (not yet scheduled or approved).

---

## 2. Compatibility Matrix by Artifact Surface

| Artifact / Surface | Current Version (`v0.7.0`) | Compatibility Policy | Notes |
| :--- | :---: | :--- | :--- |
| **Declarative Experiment Definitions** | Schemas `"1.0.0"`–`"1.3.0"` | **Forward-importable** across `>=0.1.0 <0.8.0` | Prior versions (`v0.1.0`–`v0.6.x`) trigger honest non-cross-version-digest advisories; no schema `"1.4.0"` added in `v0.7.0`. |
| **Runtime Snapshots (`SimulationSnapshotV2`)** | `snapshotFormatVersion = 2`, `engineVersion = "0.7.0"` | **Exact `engineVersion` match only** | Snapshots stamped `"0.6.1"` or earlier are explicitly rejected (`INCOMPATIBLE_SNAPSHOT_VERSION`). No cross-engine binary snapshot restore is claimed. |
| **Workspace Bundles (`WorkspaceBundleV2`)** | `"2.0.0"` | **Container portable; embedded snapshots engine-bound** | Raw JSON export (`exportRawWorkspaceJson`) and definition-only fallback (`loadExperimentDefinitionOnly`) preserve historical user records non-destructively. |
| **IndexedDB Browser Storage** | `PARADOX_IDB_VERSION = 3` | **Non-destructive** | Upgrading from `v0.6.1` to `v0.7.0` retains saved rows; incompatible snapshots offer **Open Def Only** and **Export Raw**. |
| **SDK Result & Reproducibility Formats** | `RESULT_FORMAT_VERSION = "1.0.0"`, `REPRODUCIBILITY_FORMAT_VERSION = "1.0.0"` | **Additive optional fields preferred** | `v0.7.0` added optional `percentilesValid?`, `timeSeriesTruncated?`, and `timeSeriesDecimatedCount?` (backward-compatible). |
| **SDK Public Package (`@paradox/sdk` / staged `@xyphercore/paradox`)** | `"0.7.0"` (`private: true`) | **Pre-`1.0.0` evolving** | Self-contained DTOs (no `@paradox/*` `.d.ts` leaks), lazy `./labs` subpath. Not published to npm. |
| **CLI (`@paradox/cli` / staged `@xyphercore/paradox-cli`)** | `"0.7.0"` (`private: true`) | **Command/exit precedence preserved** | Precedence `5 > 1 > 4 > 3 > 2 > 0`, JSON `stdout` isolation, atomic writes, and flag contracts preserved. Not published to npm. |
| **Validation Harness (`validation/`)** | Repository-local | **Internal engineering tool** | Not a published package or public API stability surface (no 14th workspace package). |

---

## 3. Deprecation & Breaking-Change Guidance (Pre-`1.0.0`)

1. **Correctness Overrides Bit-for-Bit Bug Preservation:** When validation discovers a confirmed correctness defect (e.g., `D-14c` unpaired surrogate hashing, `D-15` Raft election durable-log divergence, `D-11` truncated percentile bias), fixing the bug takes precedence over preserving buggy legacy digests.
2. **Explicit Disclosure:** Every intentional breaking change, digest shift, or compatibility restriction is documented in `CHANGELOG.md`, `docs/VALIDATION_SPEC.md`, and release verification reports.
3. **No Silent Data Destruction:** Incompatible historical snapshots or corrupted workspace bundles MUST fail closed without silently overwriting or deleting stored user data.
4. **Target `v1.0.0` Graduation Criteria (Draft):** Public API stabilization will require external human review, settled DTO contracts, finalized deprecation windows (minimum one minor cycle for deprecated exports), and explicit maintainer authorization.

---

## 4. Non-Guarantees

- This document does **not** establish SLAs, long-term support (LTS) windows, npm publication commitments, hosted service availability, or formal verification guarantees.
- Internal agent-generated validation suites are **not** independent external human audits.
