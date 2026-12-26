# PARADOX Developer Examples (`v0.6.1`)

Runnable examples demonstrating programmatic SDK usage (`@paradox/sdk`, `@paradox/sdk/labs`), headless `@paradox/cli` commands, fail-closed assertions, sequential batch sweeps, GitHub Actions gates, and `WorkspaceBundleV2` portability with PARADOX Studio.

> **Package Note:** Within the monorepo, examples import compiled workspace targets (`../packages/sdk/dist/*.js`) and invoke `packages/cli/dist/bin.js` after `pnpm build`. Outside the monorepo, once/if `@xyphercore/paradox` and `@xyphercore/paradox-cli` release tarballs are installed from offline `.tgz` builds (not currently published on npm), replace the relative paths with `"@xyphercore/paradox"` / `"@xyphercore/paradox/labs"` and `"paradox"`.

## Prerequisites

```bash
pnpm build
```

## Example Matrix

| Example | Scope | Run Command |
| :--- | :--- | :--- |
| [01-headless-lab.mjs](./01-headless-lab.mjs) | Reference lab catalog discovery (`listLabs`/`getLab`) & sync/async deterministic parity (`runLab`/`runLabAsync`) | `node examples/01-headless-lab.mjs` |
| [02-custom-architecture.mjs](./02-custom-architecture.mjs) | Building & validating a custom resilient 3-tier topology via `createExperimentBuilder` | `node examples/02-custom-architecture.mjs` |
| [03-fault-and-replay.mjs](./03-fault-and-replay.mjs) | Live directional fault injection (`LINK_DISCONNECT`/`LINK_RECONNECT`) & deterministic `SdkReproducibilityArtifactV1` replay | `node examples/03-fault-and-replay.mjs` |
| [04-counterfactual-branching.mjs](./04-counterfactual-branching.mjs) | Checkpointing, `UPDATE_NODE_CAPACITY` counterfactual fork (`lcaCheckpointId !== null`), vs independent comparisons (`lcaCheckpointId: null`) | `node examples/04-counterfactual-branching.mjs` |
| [05-consensus-batch-sweep.mjs](./05-consensus-batch-sweep.mjs) | Bounded sequential 8-run multi-seed Raft consensus sweep (`runLabBatchAsync`) with `ALL_RUNS` & `PASS_RATE` gates | `node examples/05-consensus-batch-sweep.mjs` |
| [06-declarative-assertions.mjs](./06-declarative-assertions.mjs) | Zero-`eval` 5-state assertion engine (`PASS`, `FAIL`, `INCONCLUSIVE`, and strict `NOT_APPLICABLE`) | `node examples/06-declarative-assertions.mjs` |
| [07-cli-workflow.sh](./07-cli-workflow.sh) | End-to-end POSIX CLI workflow (`--version`, `labs list`, `labs run --assert --artifact-out`, `validate`, `replay --verify-hash`, `batch`) | `sh examples/07-cli-workflow.sh` |
| [08-github-actions/paradox-gate.yml](./08-github-actions/paradox-gate.yml) | Pinned `$0` GitHub Actions workflow template enforcing exit-code verification gates (`permissions: contents: read`) | Inspect / verify via `pnpm verify:examples` |
| [09-studio-cli-portability.mjs](./09-studio-cli-portability.mjs) | Bi-directional `WorkspaceBundleV2` round-trip (`SDK export -> CLI validate & compare --fork-from --bundle-out -> SDK reload & hash parity`) | `node examples/09-studio-cli-portability.mjs` |
| [ci-gate/](./ci-gate/README.md) | Executable CI gate runner (`ci-gate.mjs`), resilience assertions & 6-run consensus sweep spec | `node examples/ci-gate/ci-gate.mjs` |

## Automated Verification

Execute every runnable example and structural workflow check at once:

```bash
pnpm verify:examples
```
