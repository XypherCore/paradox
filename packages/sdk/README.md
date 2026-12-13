# `@paradox/sdk`

Environment-neutral ES2022 programmatic SDK for PARADOX deterministic distributed-systems simulation.

- **Primary entrypoint (`@paradox/sdk`):** Validation, strict SemVer 2.0.0 compatibility inspection, fluent `ExperimentBuilder`, lifecycle-locked `SimulationSession`, cooperative `CooperativeYieldScheduler` async execution, counterfactual branch & independent experiment comparisons, reproducibility artifact export/replay, and `WorkspaceBundleV2` portability.
- **Lazy catalog entrypoint (`@paradox/sdk/labs`):** Reference laboratory discovery and execution (`listLabs`, `getLab`, `runLab`, `runLabAsync`) kept strictly separate from the primary entrypoint.
- **Pre-`1.0.0` API notice:** Marked `Core Preview` / `@beta` under [docs/SDK_CLI_SPEC.md](../../docs/SDK_CLI_SPEC.md). Does not expose mutable internal `SimulationEngine`, `PrngRegistry`, event queues, or protocol state.
