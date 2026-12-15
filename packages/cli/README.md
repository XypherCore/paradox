# `@paradox/cli` (Candidate Distribution Target: `@xyphercore/paradox-cli`)

Headless Node.js `>=22.12.0` command-line interface (`paradox`) for PARADOX deterministic distributed-systems simulation, consuming `@paradox/sdk` exclusively (and rewritten cleanly to depend on external `@xyphercore/paradox` when staged offline via `pnpm stage:dist` / `pnpm verify:cli-dist` without duplicating simulation internals).

> **Publication Status Notice (`v0.6.0`):** Tracked workspace manifests retain `"private": true` (`Apache-2.0`). Staged `.tgz` candidates have **NOT** been published to npm.

## Commands (`P6.2` + `P6.3`)

- `paradox --version` / `-V` `[--json]`
- `paradox --help` / `-h` `[command]`
- `paradox labs list` `[--difficulty ...] [--schema ...] [--json] [--out <file>]`
- `paradox labs run <id-or-slug>` `[--seed ...] [--max-time-ms ...] [--max-events ...] [--wall-timeout-ms ...] [--verify-hash <sha256>] [--assert <file>] [--fail-on-not-applicable true|false] [--out <file>] [--bundle-out <file>] [--artifact-out <file>] [--trace-out <file>] [--json]`
- `paradox validate <file|->` `[--kind auto|experiment|bundle] [--strict] [--json] [--out <file>]`
- `paradox run <file|->` `[run options incl. --assert / --fail-on-not-applicable]`
- `paradox replay <file|->` `[--kind auto|artifact|bundle|experiment] [--bundle <file>] [--branch <id>] [--checkpoint <id>] [run options incl. --assert]`
- `paradox compare <expA|-> <expB|->` `[--seed | --seed-a --seed-b] [--assert <file>] [--fail-on-not-applicable true|false] [options]`
- `paradox compare <bundle|-> --branch-a <id> --branch-b <id>` `[--window FULL_RUN|SHARED_HORIZON] [--assert <file>] [options]`
- `paradox compare <bundle|-> --fork-from <ckptId> [--mutations <file>] [--name <branch>] [--bundle-out <file>] [--assert <file>] [options]`
- `paradox batch <spec.json|->` `[--max-runs <n>] [--assert <file>] [--fail-on-not-applicable true|false] [--fail-fast] [--wall-timeout-ms <ms>] [--trace-policy RING_BUFFER|HALT_ON_LIMIT] [--slice-events <n>] [--slice-wall-ms <ms>] [--out <file>] [--json]`

## Exit Codes (`5 > 1 > 4 > 3 > 2 > 0`)

- `0`: Successful deterministic execution and passing assertions (including intentional `RUN_STATUS === "ABORTED_LIMIT_EXCEEDED"` assertions; simulated infrastructure faults inside valid completed runs exit `0`).
- `1`: Runtime, internal engine (`FAILED_INTERNAL`), or filesystem I/O failure.
- `2`: Hash verification mismatch (`--verify-hash`) or fail-closed assertion failure (`FAIL`, `INCONCLUSIVE`, `ERROR`, or strict `NOT_APPLICABLE`).
- `3`: Deterministic resource-limit termination (`ABORTED_LIMIT_EXCEEDED` or `PARTIAL_BUDGET_EXCEEDED` / `PARTIAL_REPORT_LIMIT`).
- `4`: User cancellation (`SIGINT`/`SIGTERM`) or nondeterministic timeout (`--wall-timeout-ms` -> `ABORTED_SAFETY_TIMEOUT`).
- `5`: Invalid CLI flags/syntax, oversized/malformed input (`> 1 MiB` batch spec, `> 2 MiB` experiment, `> 16 MiB` bundle), missing companion bundle, or schema/snapshot incompatibility.

See [docs/SDK_GUIDE.md](../../docs/SDK_GUIDE.md) and [examples/07-cli-workflow.sh](../../examples/07-cli-workflow.sh) for runnable CLI and GitHub Actions examples.
