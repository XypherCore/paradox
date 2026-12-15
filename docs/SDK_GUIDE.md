# PARADOX `v0.6.0` — SDK & CLI Developer Guide

**Last Updated:** 2026-12-15  
**Applies To:** `@paradox/sdk` / `@paradox/cli` on `release/v0.6.0` (`0.6.0`, Apache-2.0)  
**Distribution Notice:** Source workspace packages keep `"private": true` in Git. Offline distributable `.tgz` candidates (`@xyphercore/paradox`, `@xyphercore/paradox-cli`) are staged and verified via `pnpm stage:dist` / `pnpm verify:dist` and have **not** yet been published to public npm.

---

## 1. Quick Start Inside the Monorepo

Build all 13 workspace packages and verify the SDK, CLI, examples, and distribution artifacts locally:

```bash
pnpm install --frozen-lockfile --offline
pnpm build
pnpm verify:examples
```

Execute CLI commands directly against the compiled workspace binary:

```bash
node packages/cli/dist/bin.js --version --json
node packages/cli/dist/bin.js labs list
node packages/cli/dist/bin.js labs run lab-12-resil-queue-backpressure --json --quiet
```

To build offline installable tarballs into gitignored `.dist-staging/` for external project testing without altering source manifests:

```bash
pnpm stage:dist
pnpm verify:dist
```

---

## 2. Entrypoints & Stability Classification (`Pre-1.0.0`)

Because PARADOX is pre-`1.0.0`, minor releases (`0.x`) may adjust internal snapshot hashes across versions.

| Entrypoint / Distribution Target | Contents | Stability Tier |
| :--- | :--- | :--- |
| **`@paradox/sdk`** (`@xyphercore/paradox`) | Validation, `validateExperimentSpec`, `parseExperimentJson`, `parseWorkspaceBundleJson`, `assessEngineCompatibility`, `createSimulationSession`, `runExperiment`, `runExperimentAsync`, `reproduceFromArtifact`, `reproduceFromArtifactAsync` | **Core Preview (`0.6.x`)** |
| **`@paradox/sdk/labs`** (`@xyphercore/paradox/labs`) | Lazy reference catalog (`listLabs`, `getLab`, `runLab`, `runLabAsync`, `runLabBatch`, `runLabBatchAsync`) isolated from the root entrypoint bundle | **Core Preview (`0.6.x`)** |
| **`@paradox/sdk` (`Builder` / `Compare`)** | `createExperimentBuilder`, `compareIndependentExperiments`, `compareIndependentExperimentsAsync` | **`@beta`** |
| **`@paradox/sdk` (`Batch` / `Assertions`)** | `runBatch`, `runBatchAsync`, `validateBatchSpec`, `evaluateAssertions`, `evaluateCompareAssertions`, `BATCH_LIMIT_CEILINGS` | **`@experimental`** |

**Ownership & Encapsulation Contract:** Root `@paradox/sdk` compiles under strict TypeScript with `"types": []`, exports zero `@paradox/*` workspace specifiers in emitted `.d.ts` files, deep-clones inputs/outputs via `assertSafeJsonStructure` + `deepCloneJson`, and never exposes mutable `SimulationEngine`, PRNG streams, min-heaps, or protocol components.

---

## 3. Core Programmatic Workflows

### 3.1 Building, Validating & Running Custom Topologies

```js
import {
  createExperimentBuilder,
  runExperiment,
  validateExperimentSpec
} from "@xyphercore/paradox"; // or "../packages/sdk/dist/index.js" in monorepo

const definition = createExperimentBuilder({
  id: "custom-service-check",
  name: "Custom Service Check",
  seed: "seed-42",
  schemaVersion: "1.2.0"
})
  .withTermination({ maxVirtualTimeMs: 4_000, stopWhenIdle: true })
  .addNode(/* client / load_balancer / app_server / database / message_queue */)
  .addRaftCluster({ clusterId: "raft-cluster-1", nodeIds: ["raft-1", "raft-2", "raft-3"] })
  .build();

const check = validateExperimentSpec(definition);
const result = runExperiment(definition);
```

See runnable reference implementations in [examples/01-headless-lab.mjs](../examples/01-headless-lab.mjs) and [examples/02-custom-architecture.mjs](../examples/02-custom-architecture.mjs).

### 3.2 Cooperative Asynchronous Execution & Cancellation

Long simulations in UI threads or CLI handlers use genuine macrotask yielding (`createMacrotaskYieldScheduler`) or Node `setImmediate` slices so `AbortSignal`, timers, and `SIGINT`/`SIGTERM` handlers execute promptly between slices without changing `SimTimeUs`, event order, or `canonicalStateHash`:

```js
const controller = new AbortController();
const res = await session.runToCompletionAsync({
  maxSliceEvents: 2_000,
  maxSliceWallMs: 8,
  signal: controller.signal
});
```

### 3.3 Checkpointing, Branching & Counterfactual Comparison

1. Capture checkpoints on healthy/paused timelines (`session.captureCheckpoint({ label, pinned: true })`), fork isolated counterfactual children (`session.forkBranch({ fromCheckpointId, name, mutations })`), and run `await session.compareBranchesAsync({ branchIdA, branchIdB, windowMode: "SHARED_HORIZON" })` — producing genuine `lcaCheckpointId` ancestry and `firstOperationalDivergence` diagnostics.
2. Comparing two unrelated definitions runs `compareIndependentExperiments({ baseline, candidate })`, which sets `lcaCheckpointId: null` and surfaces `durationMismatchWarning` explicitly when horizons differ.

See [examples/04-counterfactual-branching.mjs](../examples/04-counterfactual-branching.mjs).

### 3.4 Fail-Closed Assertions & Sequential Batch Sweeps

- Zero-`eval` declarative assertions evaluate strictly over typed targets (`RUN_STATUS`, `METRIC`, `CONSENSUS_INVARIANT`, `REPLICATION_INVARIANT`, `CANONICAL_HASH`, `TRACE_TRUNCATED`, `COMPARE_DELTA`) returning **`PASS`**, **`FAIL`**, **`INCONCLUSIVE`**, **`NOT_APPLICABLE`**, or **`ERROR`** (`rollupOutcome` precedence: `ERROR > FAIL > INCONCLUSIVE > NOT_APPLICABLE > PASS`).
- `runBatch` / `runBatchAsync` execute sequentially (`concurrency: 1`) across allowlisted seed ranges/lists and `<= 4` sweep axes within `BATCH_LIMIT_CEILINGS` (`128` max runs verified pre-execution, `10M` max total events, `0` retained raw trace arrays, `16` max retained consensus violations per run, `8 MiB`/`16 MiB` progressive report cutoffs), computing a telemetry-free `batchDigest`.

See [examples/05-consensus-batch-sweep.mjs](../examples/05-consensus-batch-sweep.mjs) and [examples/06-declarative-assertions.mjs](../examples/06-declarative-assertions.mjs).

### 3.5 Reproducibility Artifacts & Studio Bundle Portability

- **Standalone & Live-Command Runs:** Call `session.exportReproducibilityArtifact()` (`REPRODUCIBILITY_FORMAT_VERSION = "1.0.0"`) and verify reproducibly via `reproduceFromArtifactAsync(artifact)` or `paradox replay artifact.json --verify-hash <sha256>`.
- **Branched Workspaces (`WorkspaceBundleV2`):** Bundles exported from Studio's IndexedDB `v3` persistence or SDK `session.exportWorkspaceBundle()` validate cleanly via `paradox validate <bundle> --kind bundle --json`, fork cleanly via `paradox compare <bundle> --fork-from <ckptId> --mutations <file> --bundle-out <out>`, and reload into both Studio and SDK with exact `branchAncestry` preservation. Prior-engine checkpoints (e.g., `"0.5.0"`) reject safely with Exit `5` (`INCOMPATIBLE_SNAPSHOT_VERSION`) without altering files or IndexedDB state.

See [examples/03-fault-and-replay.mjs](../examples/03-fault-and-replay.mjs), [examples/07-cli-workflow.sh](../examples/07-cli-workflow.sh), and [examples/09-studio-cli-portability.mjs](../examples/09-studio-cli-portability.mjs).

---

## 4. Authoritative CLI Exit-Code Precedence (`5 > 1 > 4 > 3 > 2 > 0`)

| Exit Code | Meaning |
| :---: | :--- |
| **`0`** | Deterministic execution passed (including intentional simulated faults) and all required assertions passed (`PASS`). |
| **`1`** | Runtime error, internal failure (`FAILED_INTERNAL`), or host filesystem I/O failure. |
| **`2`** | Hash mismatch (`--verify-hash`) or assertion failure (`FAIL`, `INCONCLUSIVE`, `ERROR`, or strict `NOT_APPLICABLE`). |
| **`3`** | Deterministic resource limit reached (`ABORTED_LIMIT_EXCEEDED`, `PARTIAL_BUDGET_EXCEEDED`, `PARTIAL_REPORT_LIMIT`). |
| **`4`** | Operator signal (`SIGINT`/`SIGTERM`), `AbortSignal`, or wall timeout (`ABORTED_SAFETY_TIMEOUT`). |
| **`5`** | Invalid CLI arguments, oversized input, invalid schema, or incompatible snapshot (`INCOMPATIBLE_SNAPSHOT_VERSION`). |

Further normative details reside in [docs/SDK_CLI_SPEC.md](./SDK_CLI_SPEC.md) and [examples/ci-gate/README.md](../examples/ci-gate/README.md).
