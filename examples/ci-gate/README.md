# PARADOX CI Architecture Verification Gate Example

Demonstrates automated deterministic verification using `@paradox/cli` (`paradox labs run --assert` and `paradox batch`).

## Included Files

- `resilience-assertions.json` — Declarative single-run assertions (`RUN_STATUS`, `completedRequests`, `dlqMessages`) for Reference Lab 12 (`lab-12-resil-queue-backpressure`).
- `consensus-sweep-gate.json` — Bounded `BatchExperimentSpecV1` sweeping `20-cons-healthy-consensus` across 3 deterministic seeds and 2 election timeout configurations (`6` sequential runs), verifying `ZERO_VIOLATIONS`, `HAS_ELECTED_LEADER`, committed entry progress, and `ALL_RUNS` / `PASS_RATE` aggregate gates.
- `ci-gate.mjs` — Zero-dependency Node verification runner executing passing single-run & batch gates (exit `0`) plus verifying fail-closed failure enforcement (exit `2`).

## Running Locally

```bash
pnpm build
node examples/ci-gate/ci-gate.mjs
```

Or run commands directly via the CLI binary:

```bash
# Single lab assertion gate
node packages/cli/dist/bin.js labs run lab-12-resil-queue-backpressure \
  --assert examples/ci-gate/resilience-assertions.json --json --quiet

# Bounded consensus sweep gate
node packages/cli/dist/bin.js batch examples/ci-gate/consensus-sweep-gate.json --json --quiet
```

## Example GitHub Actions Step

```yaml
- name: Run PARADOX Deterministic Architecture Gate
  run: |
    node packages/cli/dist/bin.js labs run lab-12-resil-queue-backpressure \
      --assert examples/ci-gate/resilience-assertions.json \
      --json --out resilience-gate-report.json --quiet
    node packages/cli/dist/bin.js batch examples/ci-gate/consensus-sweep-gate.json \
      --json --out consensus-sweep-report.json --quiet
```

## CLI Exit Codes Enforced in CI

- `0`: Simulation(s) and all required assertions passed.
- `2`: Assertion failure, inconclusive bounded evidence, strict `NOT_APPLICABLE`, or `--verify-hash` mismatch.
- `3`: Deterministic resource/budget limit reached (`ABORTED_LIMIT_EXCEEDED` / `PARTIAL_BUDGET_EXCEEDED`).
- `4`: Cancellation or wall-clock safety timeout.
- `5`: Invalid specification, oversized input, or schema incompatibility.
