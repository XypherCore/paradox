#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process, { stderr, stdout } from "node:process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const binPath = path.join(repoRoot, "packages", "cli", "dist", "bin.js");

if (!fs.existsSync(binPath)) {
  stderr.write(`Missing built CLI binary at ${binPath}. Run \`pnpm build\` first.\n`);
  process.exit(1);
}

function runCli(args, input) {
  return spawnSync(process.execPath, [binPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    input
  });
}

// 1. Single-lab resilience gate via --assert
const singleRes = runCli([
  "labs",
  "run",
  "lab-12-resil-queue-backpressure",
  "--assert",
  path.join(here, "resilience-assertions.json"),
  "--json",
  "--quiet"
]);
if (singleRes.status !== 0) {
  stderr.write(`Resilience CI gate failed unexpectedly: ${singleRes.stderr || singleRes.stdout}\n`);
  process.exit(singleRes.status ?? 1);
}
const singleJson = JSON.parse(singleRes.stdout);
stdout.write(
  `[PASS] Lab 12 single run gate: status=${singleJson.termination.status} assertions=${singleJson.assertions.passedCount}/${singleJson.assertions.total}\n`
);

// 2. Multi-seed Raft consensus batch sweep gate
const batchRes = runCli([
  "batch",
  path.join(here, "consensus-sweep-gate.json"),
  "--json",
  "--quiet"
]);
if (batchRes.status !== 0) {
  stderr.write(`Consensus sweep CI gate failed unexpectedly: ${batchRes.stderr || batchRes.stdout}\n`);
  process.exit(batchRes.status ?? 1);
}
const batchJson = JSON.parse(batchRes.stdout);
stdout.write(
  `[PASS] Consensus sweep gate: status=${batchJson.status} runs=${batchJson.completedRunCount}/${batchJson.scheduledRunCount} batchDigest=${batchJson.batchDigest.slice(0, 12)}\n`
);

// 3. Verify fail-closed assertion rejection produces Exit 2
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paradox-ci-gate-"));
try {
  const impossibleAssertPath = path.join(tmpDir, "impossible.json");
  fs.writeFileSync(
    impossibleAssertPath,
    JSON.stringify({
      assertions: [
        {
          id: "impossible-throughput-threshold",
          target: { "kind": "METRIC", "metric": "completedRequests" },
          when: { "op": "gt", "value": 999999999 }
        }
      ]
    }),
    "utf8"
  );
  const failRes = runCli([
    "labs",
    "run",
    "lab-01-healthy-three-tier",
    "--max-time-ms",
    "500",
    "--assert",
    impossibleAssertPath,
    "--json",
    "--quiet"
  ]);
  if (failRes.status !== 2) {
    stderr.write(`Expected fail-closed exit code 2, got ${String(failRes.status)}\n`);
    process.exit(1);
  }
  stdout.write("[PASS] Fail-closed gate returned expected Exit 2 on assertion failure.\n");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
