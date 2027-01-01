import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process, { stderr, stdout } from "node:process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

function runJsonScript(relPath, extraArgs = []) {
  const fullPath = join(repoRoot, relPath);
  const res = spawnSync(process.execPath, [fullPath, ...extraArgs], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  });
  if (res.status !== 0) {
    stderr.write(`FAILED ${relPath} ${extraArgs.join(" ")} (exit ${String(res.status)}):\n${res.stderr}\n${res.stdout}\n`);
    return { ok: false, exitCode: res.status ?? 1, parsed: null };
  }
  const text = res.stdout.trim();
  const jsonStart = text.indexOf("{");
  const parsed = jsonStart >= 0 ? JSON.parse(text.slice(jsonStart)) : null;
  return { ok: true, exitCode: 0, parsed };
}

function main() {
  const deep = process.argv.includes("--deep");
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx >= 0 && process.argv[outIdx + 1] ? resolve(repoRoot, process.argv[outIdx + 1]) : null;

  const auditTest = spawnSync(process.execPath, [join(here, "audit-deps.test.mjs")], {
    cwd: repoRoot,
    encoding: "utf8"
  });
  if (auditTest.status !== 0) {
    stderr.write(`audit-deps.test.mjs failed:\n${auditTest.stderr}\n`);
    process.exitCode = 1;
    return;
  }

  const depAudit = runJsonScript("validation/audit-deps.mjs");
  const p71 = runJsonScript("validation/run-p71.mjs");
  const p72 = runJsonScript("validation/run-p72.mjs");
  const p73 = runJsonScript("validation/run-p73.mjs", deep ? ["--deep"] : []);

  const allPassed = depAudit.ok && p71.ok && p72.ok && p73.ok;
  const totalFixtures =
    (p71.parsed?.defectiveFixtures?.totalFixtures ?? 0) +
    (p72.parsed?.defectiveFixtures?.totalFixtures ?? 0) +
    (p73.parsed?.defectiveFixtures?.totalFixtures ?? 0);
  const detectedFixtures =
    (p71.parsed?.defectiveFixtures?.detectedCount ?? 0) +
    (p72.parsed?.defectiveFixtures?.detectedCount ?? 0) +
    (p73.parsed?.defectiveFixtures?.detectedCount ?? 0);

  const summary = {
    schemaVersion: "1.0.0",
    release: "v0.8.0",
    mode: deep ? "deep" : "standard",
    allPassed,
    exhaustiveVerificationClaimed: false,
    externalHumanAuditClaimed: false,
    dependencyAudit: depAudit.parsed,
    oracleMutationFixtures: {
      totalFixtures,
      detectedCount: detectedFixtures,
      allDetected: totalFixtures > 0 && detectedFixtures === totalFixtures
    },
    phases: {
      p71: p71.parsed,
      p72: p72.parsed,
      p73: p73.parsed
    }
  };

  const jsonText = `${JSON.stringify(summary, null, 2)}\n`;
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, jsonText, "utf8");
  }
  stdout.write(jsonText);

  if (!allPassed) {
    process.exitCode = 1;
  }
}

main();
