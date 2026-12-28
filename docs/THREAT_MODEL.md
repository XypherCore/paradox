# PARADOX — Threat Model & Trust Boundaries

**Last Updated:** 2026-12-29  
**Applies To:** PARADOX `v0.8.0` — Hardening (`release/v0.8.0`)  
**Scope:** Studio Web App, isolated Web Worker, IndexedDB `v3`, `@paradox/sdk`, `@paradox/cli`, repository-local `validation/`, offline staging artifacts, and GitHub Actions CI.

---

## 1. Fundamental Security Boundary Statement

PARADOX distinguishes **untrusted declarative inputs** from **arbitrary code executing in the same trust domain**:

- **In Scope:** Untrusted declarative JSON inputs (experiments, workspace bundles, reproducibility artifacts, batch specs, mutations, CLI flags/stdin, corrupted IndexedDB rows, malformed worker RPC messages), host caller object mutation / lifecycle misuse, resource-exhaustion topologies, filesystem symlink/collision hazards, and supply-chain dependency/workflow hygiene.
- **Explicitly Out of Scope (No Protection Claimed):**
  - Compromised operating systems, kernels, browsers, browser extensions, or Node.js runtimes.
  - Arbitrary hostile JavaScript code executing inside the **same Node.js process** or **same browser origin** (including hostile JS `Proxy` traps, prototype mutation of `globalThis`, or direct reflection against private fields).
  - Real-world production infrastructure security, authentication, TLS, or network transport attacks (PARADOX runs simulations locally with no backend API).

> [!IMPORTANT]
> **Integrity Consistency ≠ Authenticity:** SHA-256 digests (`snapshotDigest`, `segmentDigest`, `configDigest`, `recordedCommandsDigest`, `traceDigest`, `batchDigest`) detect accidental corruption and tampering *consistency* only. They are **not** cryptographic signatures or publisher authentication. A correctly hashed but semantically invalid snapshot, bundle, or experiment MUST still be rejected by full semantic validation.

---

## 2. Protected Assets

| Asset ID | Asset | Security / Reliability Properties |
| :--- | :--- | :--- |
| **`A-1`** | Deterministic simulation state & trace integrity | Byte-identical canonical hashes, non-aliased snapshots, strict `(timestampUs, priority, seq)` ordering, honest truncation flags. |
| **`A-2`** | User saved workspaces & local output files | Non-destructive persistence (IndexedDB `v3`), atomic CLI writes, zero silent overwrite/loss on corrupt or incompatible inputs. |
| **`A-3`** | Host process / browser tab availability | Bounded CPU slices, event/queue/trace/batch/payload ceilings, deterministic halts, watchdog recovery. |
| **`A-4`** | Local-first privacy & zero secrets | Zero outbound runtime network calls (`connect-src 'none'`), zero telemetry/cookies, zero embedded credentials. |
| **`A-5`** | Release & distribution supply-chain integrity | Frozen lockfile, pinned exact dependencies, Apache-2.0/`NOTICE`, SHA-pinned Actions, verified staged `.tgz` + SBOM/checksums. |

---

## 3. Trust Boundaries Diagram

```mermaid
flowchart LR
  subgraph Untrusted["Untrusted / External Surfaces"]
    U1["Experiment JSON (<= 2 MiB)"]
    U2["WorkspaceBundleV2 (<= 16 MiB)"]
    U3["Repro Artifacts (<= 2 MiB) & Batch Specs (<= 1 MiB)"]
    U4["CLI argv, stdin, symlinks, output paths"]
    U5["Tampered IndexedDB v3 rows / quota errors"]
    U6["Host SDK caller mutable objects & lifecycle misuse"]
    U7["Upstream npm dependencies & GitHub Actions"]
  end

  subgraph Controls["Validation & Isolation Boundaries"]
    B1["Byte limits + Safe JSON + jitless Zod + SHA-256 + semantic checks"]
    B2["Single-pass deepCloneJson + Resource Ceilings + private #fields"]
    B3["CLI pre-flight + fd/mode checks + fatal UTF-8 + atomic temp rename"]
    B4["CSP connect-src 'none' + Worker Lockdown + RPC generation guard"]
    B5["IDB v3 bijective keys + single-tx check/write + non-destructive recovery"]
    B6["Exact pins + frozen lockfile + SHA-pinned Actions + SBOM/SHA-256"]
  end

  U1 & U2 & U3 --> B1 --> A1["A-1 Integrity"]
  U6 --> B2 --> A1
  U4 --> B3 --> A2["A-2 User Data"] & A3["A-3 Availability"]
  U1 & U2 --> B4 --> A3 & A4["A-4 Privacy"]
  U5 --> B5 --> A2
  U7 --> B6 --> A5["A-5 Supply Chain"]
```

---

## 4. Entrypoints, Threats & Mapped Controls

| Entrypoint | Credible Threat | Preventive Control | Detection | Recovery | Verification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Experiment JSON (`2 MiB`) | Prototype pollution, deep nesting, non-finite numbers, duplicate IDs, dangling refs | `MAX_IMPORT_BYTES`, `MAX_JSON_DEPTH = 32`, `FORBIDDEN_KEYS`, `z.config({ jitless: true })`, `strictObject`, semantic validator | `INVALID_EXPERIMENT_SCHEMA` / `ValidationIssue[]` | Fail closed; active state preserved | `P8.1` fuzz (`10,000+` cases) |
| WorkspaceBundleV2 (`16 MiB`) | Forged digests, semantically invalid hashed snapshot, cyclic ancestry, missing segments | Digest check **plus** full snapshot/config/reference/cycle validation inside staging managers (`M-02`, `H-08`) | `SNAPSHOT_INTEGRITY_FAILED`, `INVALID_EXPERIMENT_SCHEMA` | Atomic rejection; no live state cleared | `P8.1`, `P8.3` |
| Reproducibility Artifact (`2 MiB`) | Tampered `configDigest`/`recordedCommandsDigest`, missing bundle for `forkAfterSeq > 0`, oversized input | Single-pass `deepCloneJson`, `maxArtifactBytes`, digest recomputation, exact `engineVersion` gate | `SNAPSHOT_INTEGRITY_FAILED`, `INCOMPATIBLE_SNAPSHOT` | Fail closed | `P8.1`, `P8.4` |
| SDK public APIs | Caller mutating inputs/outputs, post-dispose calls, concurrent async calls, throwing callbacks/getters | Defensive cloning, `#` encapsulation, single-flight lock, `try/finally` lock release, `FAILED_INTERNAL` | `OPERATION_IN_PROGRESS`, `INTERNAL_ERROR`, `INVALID_ARGUMENT` | Session cleanly pausable/disposable | `P8.1`, `P8.4` |
| CLI flags, `stdin`, files | Non-regular/FIFO hang, malformed UTF-8, symlink/hardlink overwrite, path collision, partial write, Exit confusion | Regular-file check, fatal UTF-8 (`Exit 5`), reject symlink outputs (`UQ-041`), `0o600` temps, atomic rename, `5 > 1 > 4 > 3 > 2 > 0` | Structured stderr JSON in `--json` mode; deterministic exit code | Temp cleanup; existing file preserved | `P8.4` |
| Browser Storage (IndexedDB `v3`) | Corrupt records, quota exhaustion, multi-tab race, `v2 -> v3` malformed legacy row, delimiter ID collision | Bijective length-prefixed keys (`H-05` rejects `0` len), single-tx read-check-write (`H-06`), `invalid: true` listing (`H-07`), rollback | `QUOTA_EXCEEDED`, `invalidReason` banner | **Export Raw** / **Open Def Only**; zero auto-deletion | `P8.3`, `RECOVERY_RUNBOOK.md` |
| Web Worker RPC & Studio UI | Massive file OOM (`H-02`), worker crash/hang, stale post-restart messages, `messageerror`, React render throw | Pre-read `file.size` guard, `ErrorBoundary`, generation IDs, `onmessageerror`, `postMessage` try/catch, CSP + API lockdown | `WORKER_CRASH`, `WORKER_SAFETY_ABORT`, `ErrorBoundary` fallback | `terminate()` + clean reset; unsaved RAM loss disclosed | `P8.5` |
| Engine / Trace / Batch | Heap blowup, zero-time loop, unbounded batch expansion, memory retention | `HARD_RESOURCE_CEILINGS`, `maxSameTimestampEvents`, `BATCH_LIMIT_CEILINGS`, `8 ms` slices, progressive `8/16 MiB` cutoffs | `RESOURCE_LIMIT_EXCEEDED`, `ZERO_TIME_CYCLE_LIMIT_EXCEEDED` | Deterministic halt or explicit abort | `P8.2` stress + 2h soak |
| Distribution & CI | Compromised transitive dep, secret leak, skipped `main` deep CI, unsigned artifact confusion | Frozen lockfile, exact pins, SHA-pinned Actions, `permissions: contents: read`, `main` `deep-validation` (`H-01`), CycloneDX SBOM + `SHA256SUMS.txt` | `pnpm audit`, license/pin/zero-ext-dep/secret CI checks | Block merge/release on high/critical advisory | `P8.0`, `P8.4`, `P8.6` |

---

## 5. Residual Risks Explicitly Accepted

1. **POSIX Filesystem TOCTOU (`R-04`):** Node.js `fs` lacks portable `openat(dirfd, ..., O_NOFOLLOW)` and `RENAME_NOREPLACE`; a same-UID local attacker racing the filesystem between validation and `renameSync` cannot be completely eliminated in pure Node.js.
2. **Unsigned Local SBOM & Checksums:** Generated `sbom.cdx.json` and `SHA256SUMS.txt` provide reproducible local inventory and consistency checking — **not** signed SLSA Level 3 provenance, Sigstore attestation, or npm Trusted Publishing.
3. **Finite Testing:** Fuzzing (`10,000+` cases), stress, 2-hour soak, `400`-seed Raft campaigns, and internal agent reviews do **not** constitute formal proof or an independent external human security audit (`M-08`).
