# `@paradox/cli`

Headless Node.js `>=22.12.0` command-line interface (`paradox`) for PARADOX deterministic distributed-systems simulation, consuming `@paradox/sdk` exclusively.

## Commands (`P6.2`)

- `paradox --version` / `-V` `[--json]`
- `paradox --help` / `-h` `[command]`
- `paradox labs list` `[--difficulty ...] [--schema ...] [--json] [--out <file>]`
- `paradox labs run <id-or-slug>` `[--seed ...] [--max-time-ms ...] [--max-events ...] [--wall-timeout-ms ...] [--verify-hash <sha256>] [--out <file>] [--bundle-out <file>] [--artifact-out <file>] [--trace-out <file>] [--json]`
- `paradox validate <file|->` `[--kind auto|experiment|bundle] [--strict] [--json] [--out <file>]`
- `paradox run <file|->` `[run options]`
- `paradox replay <file|->` `[--kind auto|artifact|bundle|experiment] [--bundle <file>] [--branch <id>] [--checkpoint <id>] [run options]`
- `paradox compare <expA|-> <expB|->` `[--seed | --seed-a --seed-b] [options]`
- `paradox compare <bundle|-> --branch-a <id> --branch-b <id>` `[--window FULL_RUN|SHARED_HORIZON] [options]`
- `paradox compare <bundle|-> --fork-from <ckptId> [--mutations <file>] [--name <branch>] [--bundle-out <file>] [options]`

## Exit Codes (`5 > 1 > 4 > 3 > 2 > 0`)

- `0`: Successful deterministic execution (simulated infrastructure failures inside valid completed runs exit `0`).
- `1`: Runtime, internal engine (`FAILED_INTERNAL`), or filesystem I/O failure.
- `2`: Hash verification mismatch (`--verify-hash`) or assertion failure (`P6.3`).
- `3`: Deterministic resource-limit termination (`ABORTED_LIMIT_EXCEEDED`).
- `4`: User cancellation (`SIGINT`/`SIGTERM`) or nondeterministic timeout (`--wall-timeout-ms` -> `ABORTED_SAFETY_TIMEOUT`).
- `5`: Invalid CLI flags/syntax, oversized/malformed input, missing companion bundle, or schema/snapshot incompatibility.
