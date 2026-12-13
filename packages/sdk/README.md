# `@paradox/sdk` (Candidate Distribution Target: `@xyphercore/paradox`)

Environment-neutral ES2022 programmatic SDK for PARADOX deterministic distributed-systems simulation.

> **Publication Status Notice (`v0.6.0`):** Tracked workspace manifests retain `"private": true` (`Apache-2.0`). Bundled distribution artifacts under provisional name **`@xyphercore/paradox`** are staged and verified offline via `pnpm stage:dist` / `pnpm verify:dist` (`vite@8.4.0` Rolldown + `tsc`), and have **NOT** been published to public npm (`@xyphercore` namespace ownership remains unverified until explicit release authorization).

- **Primary entrypoint (`.`):** Experiment validation (`validateExperimentSpec`, `parseExperimentJson`, `parseWorkspaceBundleJson`), strict SemVer 2.0.0 compatibility inspection (`parseSemverString`, `compareSemverVersions`, `assessEngineCompatibility`), fluent `ExperimentBuilder`, lifecycle-locked `SimulationSession`, cooperative `CooperativeYieldScheduler` async execution, counterfactual `compareBranches` & independent `compareIndependentExperiments`, `SdkReproducibilityArtifactV1`, fail-closed 5-state declarative assertions (`evaluateAssertions`, `evaluateCompareAssertions`), bounded sequential batch execution (`runBatch`, `runBatchAsync`, `BATCH_LIMIT_CEILINGS`), and `WorkspaceBundleV2` portability.
- **Lazy catalog entrypoint (`./labs`):** Reference laboratory discovery and execution (`listLabs`, `getLab`, `runLab`, `runLabAsync`, `runLabBatch`, `runLabBatchAsync`) kept strictly excluded from the root entrypoint bundle.
- **Pre-`1.0.0` API notice:** Marked `Core Preview` / `@beta` / `@experimental` under [docs/SDK_CLI_SPEC.md](../../docs/SDK_CLI_SPEC.md). Does not expose mutable internal `SimulationEngine`, `PrngRegistry`, event queues, or protocol state.
