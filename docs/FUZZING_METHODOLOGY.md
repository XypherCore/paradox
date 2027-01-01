# PARADOX `v0.8.0` — Deterministic Fuzzing Methodology

**Last Updated:** 2026-12-29  
**Harness Location:** `validation/fuzz/` (repository-local; zero new workspace packages, zero external dependencies)  
**Minimum Meaningful Case Target:** **`>= 10,000` stratified, property-checked cases** (positive valid controls + malformed negative controls; reproducible `SFC32` master seed)

---

## 1. Design Principles

1. **No Trivial Syntax Inflation:** Random ASCII blobs that 95% fail at `JSON.parse` do not test schema, topology, digest, snapshot, CLI, or worker code paths. Every surface uses **structure-aware mutation** starting from valid baseline seeds alongside targeted edge-case generators.
2. **Explicit Expected Outcome per Case:** Every generated case declares an expected property/outcome class (`ACCEPT_VALID` positive control or `REJECT_EXPECTED` negative control with allowed error code categories).
3. **Failure Detection Classes:**
   - `unexpectedAcceptance` — malformed/invalid input accepted.
   - `unexpectedRejection` — valid positive control rejected.
   - `crashed` — uncaught non-`ParadoxError`/non-`ParadoxSdkError`/non-`CliFailureError` exception (e.g., `TypeError`, `RangeError`, `SyntaxError` escaping parser boundary).
   - `timedOut` — case exceeded externally enforceable per-batch/per-case wall deadline inside an isolated worker/subprocess (`child_process` killable timer).
   - Silent input mutation (caller object mutated across boundary) or resource-ceiling violation.
   - Canonicalization inconsistency (`canonicalStringify` / `sha256Hex` mismatch across clone or chunk boundaries).
4. **Object-Semantics Boundary Audit:** Explicitly fuzz getters/accessors, sparse arrays, `Object.create(null)`, class instances / `Date` / `Map` / `Set` / `BigInt` / `Symbol` / functions, `-0` / `NaN` / `Infinity`, and cyclic graphs at SDK boundaries. *(Explicit boundary: arbitrary hostile JS `Proxy` objects in the same process are outside the threat model and are not claimed sandboxed.)*
5. **External Timeout Enforcement:** Synchronous blocking risks (e.g., deeply nested / shallow JSON bombs `R-01`, cyclic traversal, oversized regex probes) execute inside a bounded child Node.js subprocess with hard `SIGKILL` wall-clock deadlines.

---

## 2. Stratified Input Surfaces (`10,000` Cases Default)

| # | Surface | Cases | Positive Controls | Key Mutations / Properties |
| :---: | :--- | :---: | :---: | :--- |
| `1` | JSON, UTF-8, Unicode & Canonicalizer | `1,500` | `>= 50` | Unpaired surrogates, invalid UTF-8 bytes, depth `30–45`, shallow object bombs (`R-01`), `-0`/`NaN`/`Infinity`, `__proto__`/`constructor`/`prototype`, cyclic `canonicalStringify` (`H-11`), getters, sparse arrays, non-plain objects |
| `2` | Experiment Schema & Topology (`1.0.0`–`1.3.0`) | `2,000` | `>= 100` | Duplicate IDs, self-loops, dangling links, even/oversized Raft clusters, missing mesh links, invalid `engineCompatibility`, extreme numeric ranges, extra keys |
| `3` | Faults & Recorded Commands | `1,200` | `>= 60` | Out-of-order `commandSeq`/`afterSeq`, negative `atTimeUs`, invalid `direction`, unknown target scope, oversized `params`, client targets |
| `4` | Snapshots & Workspace Bundles | `1,500` | `>= 60` | Bit-flipped SHA-256 digests, valid-hash-but-semantically-invalid snapshots, wrong `engineVersion`, missing segments, cyclic `parentBranchId`, orphan `forkCheckpointId`/`headCheckpointId`, mutated `traceTruncated` |
| `5` | Reproducibility Artifacts & Batch Specs | `1,000` | `>= 50` | Tampered digests, missing companion bundle on `forkAfterSeq > 0`, `> 128` Cartesian runs, `PASS_RATE` comparator edge cases, invalid assertion targets |
| `6` | CLI Arguments, Flags & Validation IO | `1,000` | `>= 50` | Unknown/duplicate/conflicting flags, `--`, empty values, non-integer seeds/limits, Unicode filenames, path collisions, malformed `--verify-hash`, unsanitized JSON payloads (`H-10`) |
| `7` | SDK Lifecycle & Ownership | `800` | `>= 40` | Post-dispose calls, concurrent async calls (`OPERATION_IN_PROGRESS`), mutating returned DTOs / builder inputs, pre-aborted signals, throwing `nowMs`/`onProgress`/`scheduler` |
| `8` | Worker RPC Messages | `1,000` | `>= 50` | Unknown `type`, missing/wrong `requestId`, malformed nested payloads, out-of-order `PONG`/`TELEMETRY`/`ERROR`/`COMPARE_PROGRESS` |
| **Total** | **8 Surfaces** | **`10,000`** | **`>= 460`** | Seeded deterministically; zero trivial duplicate spam |

---

## 3. Required Outcome Accounting

Machine-readable report (`validation/evidence/v0.8.0-fuzz-report.json`) reports **all** counters separately:
- `attempted`, `completed`, `acceptedAsExpected`, `rejectedAsExpected`, `unexpectedAcceptance`, `unexpectedRejection`, `crashed`, `timedOut`, `skipped`.
- `uniqueRejectionCodes`: frequency map proving broad deep-validator coverage rather than single-path syntax errors.
- Any `unexpectedAcceptance`, `unexpectedRejection`, `crashed`, or `timedOut` fails the campaign (exit `1`), triggers delta-debugging minimization, and must be promoted to a permanent regression test.

---

## 4. `P8.1` Execution Findings (`validation/evidence/v0.8.0-fuzz-report.json`)

- **Campaign Result:** **`10,000 / 10,000` passed** (`masterSeed = 0x50415244`):
  - `attempted: 10000`, `completed: 10000`, `acceptedAsExpected: 1304`, `rejectedAsExpected: 8696`, `unexpectedAcceptance: 0`, `unexpectedRejection: 0`, `crashed: 0`, `timedOut: 0`, `skipped: 0`.
  - **`20` unique rejection codes** exercised across all 8 surfaces (e.g., `INVALID_EXPERIMENT_SCHEMA`, `INVALID_STATE`, `DUPLICATE_ID`, `SELF_LOOP_LINK`, `DANGLING_LINK_ENDPOINT`, `UNSUPPORTED_ENGINE_COMPATIBILITY`, `INCOMPATIBLE_SCHEMA`, `NON_MONOTONIC_COMMAND_SEQ`, `SNAPSHOT_INTEGRITY_FAILED`, `INCOMPATIBLE_SNAPSHOT_VERSION`, `INCOMPATIBLE_SNAPSHOT`, `INVALID_ARGUMENT`, `INVALID_JSON`, `INTERNAL_ERROR`).
  - *Wall-clock note:* Run `task-1071` reported `durationMs = 704,057 ms` (host sleep/pause occurred mid-run; active execution on the immediately preceding run over `9,975/10,000` cases completed in `8.53 s`).
- **`R-01` Shallow JSON Allocation Amplification (Before vs After `assertRawJsonComplexity`):**
  - `2 MiB` empty-object array (`699,001` objects): `304.25 ms` / `+193.44 MiB` RSS / `+85.69 MiB` heap -> **`12.29 ms` / `+2.35 MiB` RSS / `+2.03 MiB` heap** (`98.8%` RSS drop).
  - `16 MiB` empty-object array (`5,590,001` objects): `1,827.4 ms` / `+732.9 MiB` RSS / `+391.1 MiB` heap -> **`82.15 ms` / `+15.93 MiB` RSS / `+13.28 MiB` heap** (`97.9%` RSS drop).
  - Legitimate bundle baseline (`lab-01` `1.88 MiB`): `12,068` containers (`156.2 B/container`), so `maxContainers = Math.max(100_000, Math.floor(maxBytes / 32))` (`524,288` at `16 MiB`) retains ~`5×` headroom.
- **Four Genuine Defects Caught & Promoted to Regression Tests:**
  - **`F-01`:** `assertSafeParsedJson()` and `safeParseCliJson()` accepted `1e309` (`Infinity` from `JSON.parse`). Fixed to reject non-finite numbers cleanly.
  - **`F-02`:** Throwing/non-finite host `nowMs()` in `SimulationSession` escaped as raw `Error`. Wrapped into `ParadoxSdkError("INTERNAL_ERROR")`.
  - **`F-03`:** `PositionSchema` accepted `1e20` canvas coordinates. Bounded to `[-1_000_000, 1_000_000]`.
  - **`F-04`:** `canonicalStringify([1, , 3])` emitted invalid JSON `"[1,,3]"` because `Array.prototype.map` skips sparse holes. Fixed via indexed `for` loop (`"[1,null,3]"`).
- **Non-Sandboxed Proxy Boundary:** Arbitrary hostile JS `Proxy` objects in the same process remain explicitly outside the threat model.
