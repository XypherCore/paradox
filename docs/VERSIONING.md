# Versioning, Branching & Release Policy

**Last Updated:** 2026-12-29  
PARADOX follows **Semantic Versioning (`MAJOR.MINOR.PATCH`)** combined with a strict **version-driven branch workflow**.

---

## 1. Product Version Semantics

During `0.x.y` pre-1.0 development:
- **`0.0.1`**: Internal foundation and technical documentation milestone. **Not** a public software release.
- **`0.1.0`**: First **Public Technical Preview** (no mandatory backend, local-first simulation engine + Studio).
- **`0.MINOR.0`**: Planned capability milestones (`0.2.0` Checkpoints/Branching, `0.3.0` Replication/Consistency, `0.4.0` Advanced Resilience, `0.5.0` Coordination/Consensus, `0.6.0` Extensibility/SDK/CLI). Minor bumps in `0.x` may introduce additive schema versions or breaking internal engine snapshot formats.
- **`0.x.PATCH`**: Bug fixes, security patches, or determinism fixes without breaking experiment definitions.

---

## 2. Independent Version Axes

PARADOX distinguishes **three** separate version numbers so experiment definitions remain portable without promising brittle binary/state compatibility:

| Identifier | Example | Compatibility Contract |
| :--- | :--- | :--- |
| **Product / Package Version** (`productVersion`) | `0.7.0` (`main` @ `6812215`) / `0.8.0` (`release/v0.8.0`) | Tracks overall workspace release milestone (`v0.3.0` -> `v0.4.0` -> `v0.5.0` -> `v0.6.0` -> `v0.6.1` -> `v0.7.0` -> `release/v0.8.0`). Staged `.tgz` candidates use `"0.8.0"` (`0` published npm artifacts). |
| **Experiment Schema Version** (`schemaVersion`) | `"1.0.0"` / `"1.1.0"` / `"1.2.0"` / `"1.3.0"` | Versioned declarative JSON contract (`"1.0.0"` Genesis/Divergence, `"1.1.0"` replication, `"1.2.0"` resilience, `"1.3.0"` consensus; unchanged in `v0.7.0` / `v0.8.0`). |
| **Workspace Bundle Version** (`bundleVersion`) | `"2.0.0"` | Portable multi-branch checkpoint + trace segment JSON bundle introduced in `v0.2.0` (`<= 16 MiB`, SHA-256 verified). |
| **Engine & Snapshot Version** (`engineVersion`, `snapshotFormatVersion`) | `"0.7.0"` (`main`) / `"0.8.0"` (`release/v0.8.0`) / `2` | Tracks simulation core semantics and serialized checkpoint format (`PARADOX_CORE_VERSION === "0.8.0"` on `release/v0.8.0`). **Cross-version `SimulationSnapshot` compatibility is explicitly NOT guaranteed**: restoring a checkpoint created under an older engine version is rejected cleanly (`INCOMPATIBLE_SNAPSHOT_VERSION`). |

---

## 3. Branching & Merging Rules

1. **Protected `main` Branch:** Direct commits to `main` are prohibited. `main` represents reviewed, approved version milestones only.
2. **Version Branches (`release/vX.Y.Z`):**
   - `release/v0.0.1` — Foundation and documentation
   - `release/v0.1.0` — Public technical preview
   - `release/v0.2.0` — Checkpoints and timeline branching
   - `release/v0.3.0` — Replication and consistency
   - `release/v0.4.0` — Advanced resilience
   - `release/v0.5.0` — Distributed coordination and consensus
   - `release/v0.6.0` — Extensibility (SDK & CLI)
   - `release/v0.6.1` — Integrity patch
   - `release/v0.7.0` — Validation
   - `release/v0.8.0` — Hardening
3. **Subordinate Phase Branches (Optional):** Within an active version branch, temporary subordinate branches (e.g., `v0.1.0/p1-core-engine`) may be created where justified for isolation and merged back into `release/vX.Y.Z` via reviewable commits.
4. **Phase Commits:** Every phase within a version branch concludes with clean, reviewable commits, passing verification checks, and updated `docs/PROGRESS.md` / `CHANGELOG.md`.
5. **Merge & Tag Gate:** Merging `release/vX.Y.Z` into `main` happens **only** after explicit maintainer review and approval.

---

## 4. Tagging & Public Release Rules

- **Internal Milestone `v0.0.1`:** Internal documentation baseline (`v0.0.1`, `docs-v1`); zero public GitHub Release.
- **Technical Previews & Releases (`v0.1.0`–`v0.7.0`):** Tagged `v0.1.0` (`3d284eb`), `v0.2.0` (`497bac3`), `v0.3.0` (`97a42c0`), `v0.4.0` (`5652f7e`, incorporating `v0.3.1` IndexedDB `v3`), `v0.5.0` (`f4e4885`), `v0.6.0` (`0a93f2a`), `v0.6.1` (`f1b0d2a`), and `v0.7.0` (`6812215`) cleanly on `main`.
- **Open-Source License:** Codebase is licensed under **Apache License, Version 2.0** ([LICENSE](../LICENSE), [NOTICE](../NOTICE)). Workspace packages declare `"license": "Apache-2.0"` while keeping `"private": true` until explicit package publishing approval.
