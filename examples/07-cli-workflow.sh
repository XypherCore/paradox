#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
CLI_BIN="$REPO_ROOT/packages/cli/dist/bin.js"

if [ ! -f "$CLI_BIN" ]; then
  echo "Missing built CLI at $CLI_BIN. Run 'pnpm build' first." >&2
  exit 1
fi

TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/paradox-example-cli.XXXXXX")"
trap 'rm -rf "$TMP_WORK"' EXIT

echo "1) Version metadata:"
node "$CLI_BIN" --version --json

echo "2) Consensus labs catalog:"
node "$CLI_BIN" labs list --schema 1.3.0 --json --quiet > "$TMP_WORK/labs-1.3.json"

echo "3) Run Lab 12 with declarative assertions (--assert) and artifact capture (--artifact-out):"
node "$CLI_BIN" labs run lab-12-resil-queue-backpressure \
  --assert "$REPO_ROOT/examples/ci-gate/resilience-assertions.json" \
  --artifact-out "$TMP_WORK/lab12.artifact.json" \
  --json --quiet > "$TMP_WORK/lab12.result.json"

EXPECTED_HASH="$(node -e 'const d = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(d.canonicalStateHash);' "$TMP_WORK/lab12.result.json")"

echo "4) Validate exported artifact's normalized experiment:"
node -e 'const a = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); require("node:fs").writeFileSync(process.argv[2], JSON.stringify(a.experiment, null, 2));' "$TMP_WORK/lab12.artifact.json" "$TMP_WORK/lab12.exp.json"
node "$CLI_BIN" validate "$TMP_WORK/lab12.exp.json" --json --quiet > "$TMP_WORK/lab12.val.json"

echo "5) Deterministic artifact replay with --verify-hash:"
node "$CLI_BIN" replay "$TMP_WORK/lab12.artifact.json" \
  --verify-hash "$EXPECTED_HASH" \
  --json --quiet > "$TMP_WORK/lab12.replay.json"

echo "6) Bounded sequential consensus batch gate:"
node "$CLI_BIN" batch "$REPO_ROOT/examples/ci-gate/consensus-sweep-gate.json" \
  --out "$TMP_WORK/batch.report.json" \
  --json --quiet

echo "[PASS] 07-cli-workflow completed cleanly (verified hash=$EXPECTED_HASH)."
