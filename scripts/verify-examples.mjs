import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process, { stdout } from "node:process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

const NODE_EXAMPLES = [
  "examples/01-headless-lab.mjs",
  "examples/02-custom-architecture.mjs",
  "examples/03-fault-and-replay.mjs",
  "examples/04-counterfactual-branching.mjs",
  "examples/05-consensus-batch-sweep.mjs",
  "examples/06-declarative-assertions.mjs",
  "examples/09-studio-cli-portability.mjs",
  "examples/ci-gate/ci-gate.mjs"
];

function runStep(cmd, args, label) {
  const res = spawnSync(cmd, args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  });
  if (res.status !== 0) {
    throw new Error(`Example failed (${label}, exit=${String(res.status)}):\n${res.stderr}\n${res.stdout}`);
  }
  return res.stdout.trim();
}

const results = [];
for (const rel of NODE_EXAMPLES) {
  const t0 = performance.now();
  const out = runStep(process.execPath, [join(repoRoot, rel)], rel);
  results.push({ example: rel, status: "PASS", wallMs: Number((performance.now() - t0).toFixed(2)), outputPreview: out.slice(0, 120) });
}

// Run POSIX shell workflow example
{
  const t0 = performance.now();
  runStep("sh", [join(repoRoot, "examples/07-cli-workflow.sh")], "examples/07-cli-workflow.sh");
  results.push({
    example: "examples/07-cli-workflow.sh",
    status: "PASS",
    wallMs: Number((performance.now() - t0).toFixed(2))
  });
}

// Validate GitHub Actions workflow example structure & security defaults
{
  const ghaPath = join(repoRoot, "examples/08-github-actions/paradox-gate.yml");
  if (!existsSync(ghaPath)) {
    throw new Error("Missing examples/08-github-actions/paradox-gate.yml");
  }
  const yml = readFileSync(ghaPath, "utf8");
  for (const requiredToken of [
    "permissions:",
    "contents: read",
    "persist-credentials: false",
    "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
    "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020",
    "pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115",
    "pnpm build",
    "examples/ci-gate/resilience-assertions.json",
    "examples/ci-gate/consensus-sweep-gate.json"
  ]) {
    if (!yml.includes(requiredToken)) {
      throw new Error(`GitHub Actions workflow missing expected token: ${requiredToken}`);
    }
  }
  if (/pnpm\s+--filter\s+@paradox\/(sdk|cli)\s+build(?!\.\.\.)/.test(yml)) {
    throw new Error("GitHub Actions workflow must not build @paradox/sdk or @paradox/cli without workspace dependencies");
  }
  results.push({ example: "examples/08-github-actions/paradox-gate.yml", status: "PASS" });
}

stdout.write(
  `${JSON.stringify(
    {
      verifyExamples: "PASS",
      verifiedCount: results.length,
      examples: results.map((r) => ({ example: r.example, status: r.status, wallMs: r.wallMs ?? null }))
    },
    null,
    2
  )}\n`
);
